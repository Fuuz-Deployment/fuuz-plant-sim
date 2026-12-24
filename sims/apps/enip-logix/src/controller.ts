/*
 * controller.ts — the Logix controller between the core and the wire.
 *
 *   core tag values ──encode──▶ controller memory (image.ts) ──▶ CIP reads
 *   CIP writes ──▶ memory ──decode──▶ sim.write(id, v, 'client') for writable core tags;
 *                                     read-only core tags are re-encoded at once (the logic wins)
 *
 * Also: identity and the status word (run / program / faulted, keyswitch, fault bits), the
 * controller name (the device name), the 0xAC change counters (bumped on every tag / UDT change
 * so Ignition and other browsing clients rebrowse), the wall-clock offset, and the simulator-control tags
 * (address { internal: true, control: 'slot' | 'maxConnections' | 'download' }).
 */
import type { AlarmChange, Settings, Simulator, StructureEvent, ValueChange } from '@fuuz-sims/sdk';
import { buildImage } from './logix/image.ts';
import type { Base, Image } from './logix/image.ts';

export const SETTINGS_DEFAULTS = {
  slot: 0,                    /* the controller's backplane slot */
  chassisSize: 10,            /* slots in the chassis; a route past it gets 0x01/0x0312 */
  emptySlotDelayMs: 2000,     /* cap on the Unconnected Send timeout before 0x01/0x0204 */
  maxConnectionSize: 4002,    /* Large Forward Open limit; larger requests get 0x01/0x0109 + this */
  largeForwardOpen: true,     /* false models pre-v20 firmware: 0x5B answers 0x08 */
  maxConnections: 256,        /* CIP connections; beyond: Forward Open rejected with connLimitCode */
  connLimitCode: 0x0113,      /* 0x0113 out of connections, or 0x011A application out of connections */
  maxSessions: 128,           /* TCP connections; beyond: closed at once */
  keyswitch: 'remote',        /* run | prog | remote (status bits 12-13) */
  minorFault: false,          /* status bit 8, as on many real controllers */
  notRunningMode: 'program',  /* what the core's "not running" fault looks like: program | faulted */
  protocolErrorStatus: 0x02,  /* the general status a protocolError fault answers with */
  advertiseIp: '',            /* the IP ListIdentity reports (default: the socket's local address) */
  systemEntries: true,        /* Program: / Task: / Map: / __ entries in the tag list */
  programs: ['MainProgram'],
  udts: {},
  tags: {}
};
/* the defaults with the saved settings over them; a saved value can be anything JSON holds (validateSettings checked it) */
export type LogixSettings = Settings & { [K in keyof typeof SETTINGS_DEFAULTS]: unknown };

/* the Identity object's attributes (minor is undefined for a one-part revision; it goes on the wire as 0) */
export interface Identity {
  vendorId: number; deviceType: number; productCode: number; major: number | undefined; minor: number | undefined;
  status: number; serial: number; productName: string;
}
export interface ChangeCounters { edits: number; downloadStarted: number; downloadFinished: number; created: number }

const same = (a: unknown, b: unknown): boolean => (Array.isArray(a) || Array.isArray(b) ? JSON.stringify(a) === JSON.stringify(b) : Object.is(a, b) || (typeof a === 'number' && typeof b === 'number' && Math.fround(a) === Math.fround(b)));
const KEYSWITCH: Readonly<Record<string, number>> = { run: 1, prog: 2, remote: 3 };
const MODE_TEXT: Readonly<Record<number, string>> = { 5: 'Faulted', 6: 'Run', 7: 'Program' };

export class Controller {
  sim: Simulator;
  image!: Image;
  errors: string[];
  clockOffsetMs: number;
  changeCounters: ChangeCounters;
  majorFaultIds: Map<string, string>;
  onValues: (batch: ValueChange[]) => void;
  onStructure: (e: StructureEvent) => void;
  onSettings: () => void;
  onAlarm: (e: AlarmChange) => void;
  downloading = false;

  constructor(sim: Simulator) {
    this.sim = sim;
    this.errors = [];
    this.clockOffsetMs = 0;
    const t = Math.floor(Date.now() / 1000);
    this.changeCounters = { edits: 1, downloadStarted: t - 120, downloadFinished: t - 60, created: t - 86400 * 30 };
    this.majorFaultIds = new Map();   /* catalog alarm id -> injected notRunning fault id */
    this.rebuild(true);

    this.onValues = batch => {
      if (!this.image) { return; }
      for (const v of batch) { const m = this.image.byCore.get(v.id); if (m) { this.image.encode(m, v.value); } }
      this.trackDownload();
    };
    this.onStructure = e => {
      if (e.op === 'reload') { this.majorFaultIds.clear(); }   /* a loaded config starts without faults */
      this.rebuild();
    };
    this.onSettings = () => this.rebuild();
    this.onAlarm = e => this.alarmChanged(e);
    sim.on('values', this.onValues);
    sim.on('structure', this.onStructure);
    sim.on('settings', this.onSettings);
    sim.on('alarm', this.onAlarm);
  }

  detach(): void {
    this.sim.off('values', this.onValues); this.sim.off('structure', this.onStructure);
    this.sim.off('settings', this.onSettings); this.sim.off('alarm', this.onAlarm);
  }

  settings(): LogixSettings { return { ...SETTINGS_DEFAULTS, ...(this.sim.cfg.settings || {}) }; }

  rebuild(first = false): void {
    const { image, errors } = buildImage(this.sim.tags(), this.settings(), first ? null : this.image);
    this.image = image;
    this.errors = errors;
    for (const e of errors) { this.sim.log.add({ dir: 'error', summary: 'tag database: ' + e }); }
    for (const [id, m] of image.byCore) { const v = this.sim.get(id); if (v) { image.encode(m, v.value); } }
    if (!first) { this.changeCounters.edits = (this.changeCounters.edits + 1) & 0xFFFF; }
    this.trackDownload();
  }

  /* a client wrote [a, b) of a base tag's memory; false: the core refused a writable tag's value (the old one is back) */
  memoryWritten(base: Base, a: number, b: number): boolean {
    let ok = true;
    for (const m of base.mappings) {
      const [x, y] = this.image.range(m);
      if (y <= a || x >= b) { continue; }
      const cur = this.sim.get(m.id);
      if (!cur) { continue; }
      const v = this.image.decode(m);
      if (same(v, cur.value)) { continue; }
      if (cur.tag.writable) {
        try { this.sim.write(m.id, v, 'client'); continue; } catch { ok = false; }
      }
      this.image.encode(m, cur.value);   /* read-only in the core: the logic overwrites the client's value */
    }
    return ok;
  }

  control(name: string): unknown {
    for (const t of this.sim.tags()) { if (t.address?.['internal'] && t.address['control'] === name) { return this.sim.get(t.id)?.value; } }
    return undefined;
  }

  effectiveSlot(): number { const c = this.control('slot'); return Number.isFinite(Number(c)) && c !== undefined && c !== null ? Number(c) : Number(this.settings().slot); }
  effectiveMaxConnections(): number { const c = this.control('maxConnections'); const s = Number(this.settings().maxConnections); return c !== undefined && c !== null && Number.isFinite(Number(c)) ? Math.min(s, Number(c)) : s; }
  /* follows the download control tag, so the change counters move when it does, not at the next request */
  trackDownload(): void {
    const d = !!this.control('download');
    if (d === this.downloading) { return; }
    this.downloading = d;
    const t = Math.floor(Date.now() / 1000);
    if (d) { this.changeCounters.downloadStarted = t; return; }
    this.changeCounters.downloadFinished = t;
    this.changeCounters.edits = (this.changeCounters.edits + 1) & 0xFFFF;
  }

  controllerName(): string { return String(this.sim.cfg.device.name || 'Controller').slice(0, 40); }

  majorFaultActive(): boolean { return this.sim.alarms.list().some(a => a.active && a.kind === 'catalog' && a.category === 'majorFault'); }
  minorFaultActive(): boolean { return this.sim.alarms.list().some(a => a.active && a.kind === 'catalog' && a.category === 'minorFault'); }

  /* Identity status word [PROTOCOL.md §8] */
  statusWord(): number {
    const s = this.settings();
    const key = KEYSWITCH[String(s.keyswitch)] ?? 3;
    let mode = 6, faults = 0;
    if (this.majorFaultActive()) { mode = 5; faults |= 0x0400; }
    else if (!this.sim.isRunning()) {
      if (this.sim.faults.device('notRunning') && s.notRunningMode === 'faulted') { mode = 5; faults |= 0x0400; } else { mode = 7; }
    }
    if (s.minorFault || this.minorFaultActive()) { faults |= 0x0100; }
    return (key << 12) | faults | (mode << 4);
  }

  modeText(): string {
    const m = (this.statusWord() >> 4) & 0xF;
    return MODE_TEXT[m] || 'Unknown';
  }

  identity(): Identity {
    const id = this.sim.cfg.device.identity || {};
    const [major, minor] = String(id['revision'] || '33.11').split('.').map(x => parseInt(x, 10) || 0);
    return {
      vendorId: Number(id['vendorId'] ?? 1), deviceType: Number(id['deviceType'] ?? 14), productCode: Number(id['productCode'] ?? 166),
      major, minor, status: this.statusWord(), serial: parseInt(String(id['serial'] || '00C8FFBD'), 16) >>> 0,
      productName: String(id['productName'] || '1756-L83E/B').slice(0, 32)
    };
  }

  /* A major-fault catalog alarm stops the logic (values freeze) until it clears. */
  alarmChanged(e: AlarmChange): void {
    const a = e.alarm;
    if (!a || a.kind !== 'catalog' || a.category !== 'majorFault') { return; }
    if (e.op === 'raised' && !this.majorFaultIds.has(a.id)) {
      const f = this.sim.injectFault({ target: 'device', type: 'notRunning' }, 'major-fault:' + a.id);
      this.majorFaultIds.set(a.id, f.id);
    }
    const faultId = this.majorFaultIds.get(a.id);
    if (e.op === 'cleared' && faultId !== undefined) {
      try { this.sim.clearFault(faultId); } catch { /* already cleared */ }
      this.majorFaultIds.delete(a.id);
    }
  }
}
