/*
 * bridge.ts — the plant-sim engine (src/engine, ported unchanged in behaviour) on the shared core.
 *
 * The engine stays the source of truth for the process; the core holds every published signal as a
 * tag, so the config UI, tag faults, device faults, run / stop, clients and the protocol log work as
 * in every other app. The OPC UA server reads values ONLY from the core (sim.get).
 *
 *   clock      PlantModel is the core's device model (modelFactory). The core ticks it every 50 ms
 *              with the simulated time that passed (real dt × device.timeFactor), and not at all while
 *              the device is stopped (device.run = stop, a notRunning or powerOff fault): the engine
 *              freezes exactly like a PLC in STOP. LiveSim.advance() steps the engine by that time.
 *   values     after each advance, publish() pushes every engine value that changed into its core tag
 *              (joined on address.path, see tags.ts). Normally sim.write(id, v, 'model') (the pattern
 *              of the other model-driven apps). While a core tag fault is active on the tag, the value
 *              is fed to the tag's manual generator instead and the tag is updated in the same core
 *              tick, so the fault layer (stuck, drift, flatline, quality …) is applied before any
 *              client can read it. Ring strings (Events/Ring, PLC/Facts/Ring) are serialized only when
 *              a new record arrived.
 *   quality    the core's tag quality when a core tag fault sets one, else the engine's own OPC UA
 *              StatusCode (its random / injected sensor faults: BadNotConnected, Uncertain… ).
 *   timestamp  the engine's sample time (SIM time, as plant-sim served it), or the core's when a core
 *              tag fault is active on the tag.
 *   writes     OPC UA client → clientWrite(): the engine processes it (command mailbox / watchdog, same
 *              result codes as plant-sim), then sim.write(id, v, 'client') records it in the core.
 *              UI / scenario writes to the two writable tags → the 'values' event → the engine.
 *              Writes to engine-driven read-only tags from the UI are overwritten at the next sample.
 *   plant      settings.plant { type, size, seed? } selects the plant (seed defaults to device.seed).
 *              POST /plant, a preset reset, an import or a seed change re-applies it; the core tag list
 *              is replaced by the new plant's (tags a user added that are not engine tags are kept).
 */
import { EventEmitter } from 'node:events';
import type { DeviceModel, FaultEvent, Sim, StructureEvent, Tag, ValueChange } from '@fuuz-sims/sdk';
import { LiveSim } from './engine/live.ts';
import type { Selection } from './engine/live.ts';
import type { Engine } from './engine/engine.ts';
import type { Machine } from './engine/machine.ts';
import { messageOf, statusOf } from './engine/types.ts';
import type { EngineValue } from './engine/types.ts';
import { plantSelectionOf } from './schemas.ts';
import { coreTagsFor } from './tags.ts';

/* the address.path of a core tag (a string on every plant tag) */
const pathOf = (t: Tag): string | undefined => t.address?.['path'] as string | undefined;
interface RingRef { m: Machine; ring: 'events' | 'facts' }
interface TagMap { ids: Array<string | null>; rings: Array<RingRef | null>; last: unknown[] }
export interface WriteStatus { ok: boolean; status: string; error?: string | undefined }
export interface BridgeOptions {
  plantRoot: string; plantStateFile: string | null; qdbHttp?: string | null; autoMes?: boolean;
  log?: (...a: unknown[]) => void; defaults?: Selection;
}

export class PlantModel implements DeviceModel {
  bridge: PlantBridge;
  state: string;
  auto: boolean;
  constructor(bridge: PlantBridge) { this.bridge = bridge; this.state = 'Running'; this.auto = true; }
  states(): string[] { return ['Running']; }
  alarmFor(): string | null { return null; }
  set(state: string): string | null { if (state !== 'Running') { throw Object.assign(new Error('unknown state ' + state + ' (the plant has one device state; machines have their own)'), { status: 400 }); } return null; }
  release(): void { this.auto = true; }
  tick(dtS: number): string | null { this.bridge.advance(dtS * 1000); return null; }
}

export class PlantBridge extends EventEmitter {
  sim: Sim | null;
  log: (...a: unknown[]) => void;
  defaults: Selection;
  applying: boolean;
  started: boolean;
  endpointUrl: () => string | null;
  live: LiveSim;
  map: TagMap;
  idx: Map<string, number> = new Map();
  idByPath: Map<string, string> = new Map();
  _onValues: (batch: ValueChange[]) => void;
  _onFault: (e: FaultEvent) => void;
  constructor({ plantRoot, plantStateFile, qdbHttp = null, autoMes = false, log = console.log, defaults = {} }: BridgeOptions) {
    super();
    this.sim = null;
    this.log = log;
    this.defaults = defaults;
    this.applying = false;
    this.started = false;
    this.endpointUrl = () => null;
    this.live = new LiveSim({
      plantRoot, stateFile: plantStateFile, qdbHttp, autoMes, log, defaults,
      clock: {
        irregularity: () => this.sim?.irregularity() ?? 0,
        timeFactor: () => +(this.sim?.cfg.device.timeFactor ?? 1),
        setTimeFactor: x => { this.sim!.setDevice({ timeFactor: x }); },
        paused: () => this.sim ? this.sim.cfg.device.run !== 'run' : false,
        setPaused: b => { this.sim!.setDevice({ run: b ? 'stop' : 'run' }); }
      },
      hooks: { onApply: (engine, prev) => this._onApply(engine, prev), endpointUrl: () => this.endpointUrl() }
    });
    this.map = { ids: [], rings: [], last: [] };
    this._onValues = batch => this._coreWrites(batch);
    /* a tag fault starts or ends: update that tag in the next core tick, not at its next interval */
    this._onFault = e => { const rt = e.fault?.target !== 'device' && this.sim?.rts.get(e.fault?.target); if (rt) { rt.nextDue = 0; } };
  }

  get engine(): Engine | null { return this.live.engine; }

  /* modelFactory: called on every core load (start, reset, import, seed change) */
  modelFactory(sim: Sim): PlantModel {
    this.sim = sim;
    this._remap();
    /* a reload starts every tag from its preset value: re-send the engine's values (also while stopped) */
    setImmediate(() => { if (this.sim === sim) { this.publish(true); } });
    if (this.started && !this.applying) { setImmediate(() => this._reconcile()); }
    return new PlantModel(this);
  }

  /* the selection the core config asks for */
  desired(): { type: string; size: string; seed: unknown } {
    const sim = this.sim!;
    const s = plantSelectionOf(sim.cfg.settings);
    return { type: s.type || this.defaults.type || 'steel-processing', size: s.size || this.defaults.size || 'S', seed: s.seed ?? sim.cfg.device.seed ?? this.defaults.seed ?? 1 };
  }

  async start(): Promise<void> {
    const sim = this.sim!;
    sim.on('values', this._onValues);
    sim.on('fault', this._onFault);
    sim.on('structure', (e: StructureEvent) => { if (e.op !== 'reload') { this._remap(); } });
    await this.live.startup(this.desired());
    this.live.start();
    this.started = true;
  }

  async stop(): Promise<void> {
    this.sim?.off('values', this._onValues);
    this.sim?.off('fault', this._onFault);
    await this.live.shutdown();
  }

  /* a core load changed settings.plant or the seed: apply that plant */
  async _reconcile(): Promise<void> {
    const d = this.desired();
    if (this.live.sameSelection(d.type, d.size, d.seed)) {
      this.applying = true;
      try { this._syncTags(this.engine); } finally { this.applying = false; }
      this._remap();
      this.publish(true);
      this.emit('plant', { engine: this.engine, rebuild: false });
      return;
    }
    try { await this.live.apply({ type: d.type, size: d.size, seed: d.seed }); }
    catch (e) { this.sim!.log.add({ dir: 'error', summary: `plant ${d.type}/${d.size}: ${messageOf(e)}` }); }
  }

  /* LiveSim hook: a plant was built. Make the core tags match, then let the OPC UA server rebuild. */
  _onApply(engine: Engine, prev: Engine | null): void {
    const sim = this.sim;
    if (!sim) { return; }
    const sel = this.live.sel!;
    const cur = plantSelectionOf(sim.cfg.settings);
    this.applying = true;
    try {
      if (cur.type !== sel.type || cur.size !== sel.size || (cur.seed !== undefined ? String(cur.seed) : String(sim.cfg.device.seed)) !== String(sel.seed)) {
        const plant: { type: string; size: string; seed?: unknown } = { type: sel.type, size: sel.size };
        if (String(sim.cfg.device.seed) !== String(sel.seed)) { plant.seed = sel.seed; }
        sim.setSettings({ plant });
      }
      this._syncTags(engine, prev);
    } finally { this.applying = false; }
    this._remap();
    this.publish(true);
    this.emit('plant', { engine, rebuild: engine !== prev });
  }

  /* replace the core tag list when it does not hold this plant's tags (keep user-added tags) */
  _syncTags(engine: Engine | null, prev: Engine | null = null): void {
    if (!engine) { return; }
    const sim = this.sim!;
    const want = coreTagsFor(engine.plant);
    const have = new Map(sim.tags().map(t => [pathOf(t), t]));
    if (want.every(t => have.has(t.address.path))) { return; }
    const enginePaths = new Set<string | undefined>([...want, ...(prev ? coreTagsFor(prev.plant) : [])].map(t => t.address.path));
    const extra = sim.cfg.tags.filter(t => !enginePaths.has(pathOf(t)) && !want.some(w => w.id === t.id));
    sim.importTags([...want, ...extra], 'replace');
  }

  /* core tag id per engine tag index (join on address.path) */
  _remap(): void {
    const e = this.engine;
    const byPath = new Map<string, string>();
    if (this.sim) { for (const t of this.sim.tags()) { const p = pathOf(t); if (p) { byPath.set(p, t.id); } } }
    this.idByPath = byPath;
    if (!e || !this.sim) { this.map = { ids: [], rings: [], last: [] }; this.idx = new Map(); return; }
    const ringOf = new Map<number, RingRef>();
    for (const m of e.machines) {
      if (m.std.EventsRing !== undefined) { ringOf.set(m.std.EventsRing, { m, ring: 'events' }); }
      if (m.std.FactsRing !== undefined) { ringOf.set(m.std.FactsRing, { m, ring: 'facts' }); }
    }
    const n = e.tags.length;
    this.map = {
      ids: e.tags.map(t => byPath.get(t.path) || null),
      rings: e.tags.map((t, i) => ringOf.get(i) || null),
      last: new Array<unknown>(n).fill(undefined)
    };
    this.idx = new Map();
    this.map.ids.forEach((id, i) => { if (id) { this.idx.set(id, i); } });
  }

  advance(dtMs: number): void {
    this.live.advance(dtMs);
    this.publish(false);
  }

  /* engine → core tags (changed values only) */
  publish(force = false): void {
    const e = this.engine, sim = this.sim;
    if (!e || !sim) { return; }
    const { ids, rings, last } = this.map;
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      if (!id) { continue; }
      const r = rings[i];
      /* ring JSON is cached by the machine until a record arrives, so this is a pointer compare */
      const v: EngineValue | undefined = r ? (r.ring === 'events' ? r.m.eventsJson() : r.m.factsJson()) : e.val[i];
      if (!force && Object.is(v, last[i])) { continue; }
      last[i] = v;
      this._set(id, v);
    }
  }

  _set(id: string, v: unknown): void {
    const sim = this.sim!;
    try {
      if (sim.faults.forTarget(id).length) {
        /* feed the generator and update the tag in this core tick, so the fault applies before a read */
        const rt = sim.rts.get(id);
        if (!rt) { return; }
        rt.gens[0]!.set(v);
        rt.nextDue = 0;
      } else {
        sim.write(id, v, 'model');
      }
    } catch { /* tag edited to an incompatible type */ }
  }

  /* ── reads for the OPC UA server ── */
  engineIndex(id: string): number { return this.idx?.get(id) ?? -1; }
  engineQuality(i: number): number { return i >= 0 && this.engine ? this.engine.q[i]! >>> 0 : 0; }
  engineTs(i: number): number | null {
    const e = this.engine;
    if (i < 0 || !e) { return null; }
    const r = this.map.rings[i];
    if (r) { const list = r.ring === 'events' ? r.m.eventRing : r.m.factRing; return list.length ? list[list.length - 1]!._t : e.startMs; }
    return e.ts[i] || e.startMs;
  }

  /* ── writes ── */
  /* an OPC UA client wrote a writable engine tag. Returns { ok, status: 'Good'|'BadTypeMismatch'|'BadInvalidArgument'|… } */
  clientWrite(id: string, value: unknown, uaType: string): WriteStatus {
    const e = this.engine;
    const i = this.engineIndex(id);
    if (!e || i < 0) { return this._plainWrite(id, value); }
    const tag = e.tags[i]!;
    if (!this.sim!.tag(id)?.writable) { return { ok: false, status: 'BadNotWritable' }; }   /* before the engine acts on it */
    let r: WriteStatus;
    if (tag.signal === 'PLC/Cmd/MesWatchdog') {
      if (typeof value !== 'number') { return { ok: false, status: 'BadTypeMismatch' }; }
      const w = e.writeWatchdogByPath(tag.path, value);
      r = w.ok ? { ok: true, status: 'Good' } : { ok: false, status: 'BadInvalidArgument', error: w.error };
    } else if (tag.signal === 'PLC/Cmd/Request') {
      if (uaType !== 'String') { return { ok: false, status: 'BadTypeMismatch' }; }
      const x = e.writeRequestByPath(tag.path, value);
      if (x.ignored) { this.sim!.log.add({ dir: 'info', summary: `${tag.path}: ignored, ${x.message}` }); }
      r = x.error ? { ok: false, status: 'BadInvalidArgument', error: x.error } : { ok: true, status: 'Good' };
    } else {
      return this._plainWrite(id, value);
    }
    /* record the write in the core (client log, value) with the engine's view of the tag */
    if (r.ok) { r = this._plainWrite(id, tag.signal === 'PLC/Cmd/Request' ? e.val[i] : value); }
    this.publish(false);
    return r;
  }

  _plainWrite(id: string, value: unknown): WriteStatus {
    try { this.sim!.write(id, value, 'client'); return { ok: true, status: 'Good' }; }
    catch (e) { const s = statusOf(e); return { ok: false, status: s === 403 ? 'BadNotWritable' : s === 404 ? 'BadNodeIdUnknown' : 'BadTypeMismatch', error: messageOf(e) }; }
  }

  /* UI / scenario / API writes to the engine's writable tags reach the engine */
  _coreWrites(batch: ValueChange[]): void {
    const e = this.engine;
    if (!e) { return; }
    let any = false;
    for (const w of batch) {
      if (!w.source || w.source === 'model' || w.source === 'client' || w.source === 'alarmAck') { continue; }
      const i = this.engineIndex(w.id);
      if (i < 0) { continue; }
      const tag = e.tags[i]!;
      if (tag.signal === 'PLC/Cmd/Request') {
        const r = e.writeRequestByPath(tag.path, String(w.value));
        this.sim!.log.add({ dir: r.error ? 'error' : 'in', summary: `${w.source} write ${tag.path}: ${r.error || (r.ignored ? 'ignored, ' + r.message : 'accepted')}` });
        any = true;
      } else if (tag.signal === 'PLC/Cmd/MesWatchdog') {
        e.writeWatchdogByPath(tag.path, Number(w.value));
        any = true;
      }
      /* the next publish overwrites any other engine-driven tag: force it to be re-sent */
      this.map.last[i] = undefined;
    }
    if (any) { this.publish(false); }
  }
}
