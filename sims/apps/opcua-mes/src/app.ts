/*
 * app.ts — ties the core (tags, faults, alarms, UI), the MES engine and the OPC UA server together.
 *
 *  - engine clock: every second, advance the MES by the core's simulated time (frozen in STOP)
 *  - mirror: write work center, job slot, shift, info and dispatch variables into the core's tags
 *    (source 'model'), which the OPC UA server and the UI read
 *  - dispatch path: writes to MES/Dispatch/* (OPC UA clients, the UI's Write, scenarios) become
 *    MES commands; the ReturnStatus and text land in Dispatch/ReturnStatus + ResultText
 *  - alarms: DB_OFFLINE, MATERIAL_SHORTAGE_<wc> drive the engine; WC_DOWN_<wc> follow breakdowns
 *  - persistence: jobs are saved next to the core's config (opcua-mes-jobs.json) every 10 s
 */
import fs from 'node:fs';
import path from 'node:path';
import { Rng } from '@fuuz-sims/sdk';
import type { Alarm, Link, Repeating, Simulator, Tag, ValueChange } from '@fuuz-sims/sdk';
import { Mes, RS, rsText, joFromJson, STATE } from './mes.ts';
import type { CmdResult, Job, MesConfig, MesEventInfo, MesEventKind } from './mes.ts';
import { MesServer } from './opcua.ts';
import type { StructureEvent } from './opcua.ts';
import { decodeDispatchRequest, decodeSavedJobs } from './schemas.ts';

const keyOf = (wcId: string): string => wcId.replace(/^WC-/, '');
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const pathOf = (t: Tag | undefined): string | undefined => { const p = t?.address?.['path']; return typeof p === 'string' ? p : undefined; };

export interface MesAppOptions { port: number; altHosts: string[]; advertisedUrls: string[]; applicationUri: string; dataDir: string }
/* the core's events this app listens to (payload shapes of @fuuz-sims/sdk) */
interface AlarmEvent { op: string; alarm?: Alarm }
interface DeviceEvent { changed: string[] }
interface SettingsEvent { settings: Record<string, unknown>; prev?: Record<string, unknown> }

export class MesApp {
  sim: Simulator;
  dataDir: string;
  jobsFile: string;
  slotOf = new Map<string, number>();       /* jobId -> slot number */
  lastSim: number;
  byId = new Map<string, Tag>();
  byPath = new Map<string, string>();
  slots: number[] = [];
  mes!: Mes;
  server: MesServer;
  timer: Repeating | undefined;
  saveTimer: NodeJS.Timeout | undefined;

  constructor(sim: Simulator, { port, altHosts, advertisedUrls, applicationUri, dataDir }: MesAppOptions) {
    this.sim = sim;
    this.dataDir = dataDir;
    this.jobsFile = path.join(dataDir, 'opcua-mes-jobs.json');
    this.lastSim = sim.simT;
    this._index();
    this._newEngine(true);
    this.server = new MesServer(sim, this.mes, { port, altHosts, advertisedUrls, applicationUri, pkiDir: path.join(dataDir, 'pki') });
    this.server.onMesChange = () => this.sync();

    sim.on('values', (b: ValueChange[]) => this._onValues(b));
    sim.on('alarm', (e: AlarmEvent) => this._onAlarm(e));
    sim.on('link', (l: Link) => this.server.onLink(l));
    sim.on('device', (e: DeviceEvent) => { this.server.onDevice(e.changed); this.sync(); });
    sim.on('structure', (e: StructureEvent) => { this._index(); if (e.op === 'reload') { this._newEngine(false); } this.server.onStructure(e); this.sync(); });
    sim.on('settings', (e: SettingsEvent) => this._onSettings(e));
  }

  async start(): Promise<this> {
    if (this.sim.link().powered) { await this.server.start(); }
    this.timer = this.sim.every(1000, () => { try { this.tick(); } catch (e) { this.sim.log.add({ dir: 'error', summary: 'MES tick failed: ' + errText(e) }); } });
    this.saveTimer = setInterval(() => this.save(), 10000);
    this.sync();
    return this;
  }

  async stop(): Promise<void> { this.timer?.stop(); clearInterval(this.saveTimer); this.save(); await this.server.stop(); }

  /* ── engine ──────────────────────────────────────────────────────────────────────────── */

  _newEngine(first: boolean): void {
    /* the settings have passed validateSettings (workCenters / items shapes checked there) */
    const s = (this.sim.cfg.settings || {}) as Partial<MesConfig> & Record<string, unknown>;
    const cfg: MesConfig = { workCenters: s.workCenters || [], items: s.items || [], materials: s.materials || {}, operators: s.operators || [], shifts: s.shifts };
    if (!cfg.workCenters.length || !cfg.items.length) { throw new Error('settings.workCenters and settings.items are required'); }
    const sim = this.sim;
    const startEpoch = Date.now() - sim.simT * 1000;
    const mes = new Mes(cfg, {
      rng: new Rng(sim.cfg.device.seed, 'mes'), settings: () => sim.cfg.settings || {}, now: () => sim.simT, startEpoch, pace: wc => sim.pace(wc, 'assembly'),
      onEvent: (kind, job, info) => this._onMesEvent(kind, job, info)
    });
    this.slotOf.clear();
    if (this.server) { this.server.mes = mes; }
    this.mes = mes;
    let restored = false;
    if (first) { try { restored = mes.restore(decodeSavedJobs(JSON.parse(fs.readFileSync(this.jobsFile, 'utf8')))); } catch { /* no saved jobs */ } }
    if (!restored) { mes.seed(); }
    for (const j of mes.list()) { this._slot(j); }
    for (const a of sim.alarms.list().filter(x => x.active)) {
      if (a.id.startsWith('WC_DOWN_')) { sim.clearAlarm(a.id); sim.ackAlarm(a.id); } else { this._onAlarm({ op: 'raised', alarm: a }); }     /* the new engine's work centers all run */
    }
  }

  tick(): void {
    const dt = this.sim.simT - this.lastSim;
    this.lastSim = this.sim.simT;
    if (this.sim.isRunning()) { this.mes.tick(dt); }
    this.sync();
  }

  save(): void {
    try { fs.mkdirSync(this.dataDir, { recursive: true }); fs.writeFileSync(this.jobsFile, JSON.stringify(this.mes.toJSON())); } catch (e) { this.sim.log.add({ dir: 'error', summary: 'saving jobs failed: ' + errText(e) }); }
  }

  _onMesEvent(kind: MesEventKind, job: Job | null, info: MesEventInfo = {}): void {
    if ((kind === 'state' || kind === 'stored') && job) {
      this._slot(job);
      if (kind === 'state') { this.server?.raiseJobEvent(job, info.why); }
      if (this.sim.log.on && kind === 'state') { this.sim.log.add({ dir: 'info', summary: `job ${job.id}: ${info.prev} → ${job.state}${job.sub ? '.' + job.sub : ''}${info.why ? ' (' + info.why + ')' : ''}` }); }
    }
    if (kind === 'removed' && job) {
      this.slotOf.delete(job.id);
      if (this.sim.log.on) { this.sim.log.add({ dir: 'info', summary: `job ${job.id} removed (${info.why})` }); }
    }
    if (kind === 'wc' && info.wc) {
      const id = 'WC_DOWN_' + keyOf(info.wc);
      if ((this.sim.cfg.alarms || []).some(a => (a as { id?: unknown } | null)?.id === id)) {
        try { if (info.state === 'Down') { this.sim.raiseAlarm(id); } else { this.sim.clearAlarm(id); this.sim.ackAlarm(id); } } catch { /* catalog edited */ }
      }
    }
  }

  _onAlarm(e: AlarmEvent): void {
    const a = e.alarm;
    if (!a || a['kind'] !== 'catalog' || (e.op !== 'raised' && e.op !== 'cleared')) { return; }
    const on = e.op === 'raised';
    if (a.id === 'DB_OFFLINE') { this.mes.dbOffline = on; this.sync(); return; }
    const m = /^MATERIAL_SHORTAGE_(.+)$/.exec(a.id);
    if (m) { const wc = 'WC-' + m[1]; if (on) { this.mes.shortage.add(wc); } else { this.mes.shortage.delete(wc); } this.mes.tick(0.001); this.sync(); }
  }

  _onSettings(e: SettingsEvent): void {
    const s = e.settings, p = e.prev || {};
    const changed = (k: string) => JSON.stringify(s[k]) !== JSON.stringify(p[k]);
    if (['workCenters', 'items', 'materials', 'operators', 'shifts'].some(changed)) { this._newEngine(false); }
    if (['resourcePath', 'security', 'allowAnonymous', 'username', 'password'].some(changed)) { this.server.restart('settings changed').catch((err: unknown) => this.sim.log.add({ dir: 'error', summary: errText(err) })); }
    this.sync();
  }

  /* ── dispatch path ───────────────────────────────────────────────────────────────────── */

  _onValues(batch: Array<ValueChange & { source?: string }>): void {
    for (const v of batch) {
      if (!v.source || v.source === 'model') { continue; }
      const p = pathOf(this.byId.get(v.id));
      if (!p?.startsWith('MES/Dispatch/')) { continue; }
      const field = p.slice('MES/Dispatch/'.length);
      const val = typeof v.value === 'string' ? v.value.trim() : v.value;
      if (val === '' || val === null || val === undefined) { continue; }
      let r: CmdResult, id: unknown = '';
      switch (field) {
        case 'Request': ({ r, id } = this._request(val)); break;
        case 'StartJobOrderID': id = val; r = this.mes.start(val); break;
        case 'StopJobOrderID': id = val; r = this.mes.stop(val); break;
        case 'CancelJobOrderID': id = val; r = this.mes.cancel(val); break;
        default: continue;
      }
      this._result(r, id, field);
    }
  }

  _request(text: unknown): { r: CmdResult; id: string } {
    const d = decodeDispatchRequest(text);
    if (!d.ok) { return d.error === 'json' ? { r: { rs: RS.INVALID_REQUEST, text: 'Invalid request: not JSON' }, id: '' } : { r: { rs: RS.INVALID_REQUEST, text: rsText(RS.INVALID_REQUEST) }, id: '' }; }
    const o = d.value;
    const jo = joFromJson(o['jobOrder'] || (o['command'] ? null : o));
    const cmd = String(o['command'] || (jo ? 'StoreAndStart' : '')).toLowerCase();
    const id = String(o['jobOrderID'] ?? o['JobOrderID'] ?? jo?.jobOrderID ?? '');
    const comment = o['comment'] ? String(o['comment']) : undefined;   /* stored with the job when given */
    const m = this.mes;
    const table: Record<string, () => CmdResult | null> = {
      store: () => (jo ? m.store(jo, { comment }) : null), storeandstart: () => (jo ? m.storeAndStart(jo, { comment }) : null), update: () => (jo ? m.update(jo) : null),
      start: () => m.start(id), stop: () => m.stop(id), pause: () => m.pause(id), resume: () => m.resume(id), abort: () => m.abort(id),
      cancel: () => m.cancel(id), clear: () => m.clear(id), revokestart: () => m.revokeStart(id)
    };
    const r = table[cmd]?.() || { rs: RS.INVALID_REQUEST, text: 'Invalid request: command must be one of Store, StoreAndStart, Update, Start, Stop, Pause, Resume, Abort, Cancel, Clear, RevokeStart' + (jo ? '' : ' (and job commands need a jobOrder)') };
    return { r, id };
  }

  _result(r: CmdResult, id: unknown, field: string): void {
    const w = (tid: string, v: unknown) => { if (this.byId.has(tid)) { this.sim.write(tid, v, 'model'); } };
    const seq = (Number(this.sim.get('Dispatch_Seq')?.value) || 0) + 1;
    w('Dispatch_ReturnStatus', r.rs);
    w('Dispatch_ResultText', r.text || rsText(r.rs));
    w('Dispatch_LastJobOrderID', id);
    w('Dispatch_Seq', seq);
    if (this.sim.log.on) { this.sim.log.add({ dir: r.rs === RS.OK ? 'out' : 'error', summary: `Dispatch/${field} ${String(id)} → ReturnStatus ${r.rs} ${r.text || ''}` }); }
    this.sync();
  }

  /* ── mirror ──────────────────────────────────────────────────────────────────────────── */

  _index(): void {
    this.byId = new Map(this.sim.tags().map(t => [t.id, t]));
    this.byPath = new Map();
    for (const t of this.sim.tags()) { const p = pathOf(t); if (p) { this.byPath.set(p, t.id); } }
    const slots = new Set<number>();
    for (const p of this.byPath.keys()) { const m = /^MES\/JobOrders\/Slot(\d+)\//.exec(p); if (m) { slots.add(+(m[1] ?? 0)); } }
    this.slots = [...slots].sort((a, b) => a - b);
  }

  _slot(job: Job | null): void {
    if (!job || this.slotOf.has(job.id)) { return; }
    const used = new Set(this.slotOf.values());
    const free = this.slots.find(n => !used.has(n));
    if (free !== undefined) { this.slotOf.set(job.id, free); }
  }

  _w(p: string, v: unknown): void {
    const id = this.byPath.get(p);
    if (!id) { return; }
    const cur = this.sim.get(id);
    if (cur && (cur.value === v || (v instanceof Date && cur.value === v.getTime()))) { return; }
    this.sim.write(id, v instanceof Date ? v.getTime() : v, 'model');
  }

  sync(): void {
    const m = this.mes;
    const jobs = m.list();
    this._w('MES/Info/SystemName', this.sim.cfg.device.name);
    this._w('MES/Info/DatabaseOnline', !m.dbOffline);
    this._w('MES/Info/MesTime', m.mesNow());
    this._w('MES/Info/JobOrderCount', jobs.length);
    this._w('MES/Info/RunningJobs', jobs.filter(j => j.state === 'Running').length);
    if (m.shift) { this._w('MES/Shift/Name', m.shift.name); this._w('MES/Shift/Crew', m.shift.crew || ''); this._w('MES/Shift/StartedAt', m.shift.startedAt); }
    for (const w of m.workCenters()) {
      const p = `MES/WorkCenters/${w.id}/`;
      const job = w.jobId ? m.get(w.jobId) : null;
      const o = m.oee(w);
      this._w(p + 'State', w.state);
      this._w(p + 'Running', w.state === 'Running' && job?.state === 'Running');
      this._w(p + 'CurrentJobOrderID', job?.id || '');
      this._w(p + 'CurrentItem', job?.item || '');
      this._w(p + 'CurrentLot', job?.lotId || '');
      this._w(p + 'CurrentOperator', w.operator || '');
      this._w(p + 'QtyPlanned', job?.qtyPlanned || 0);
      this._w(p + 'QtyGood', job?.qtyGood || 0);
      this._w(p + 'QtyScrap', job?.qtyScrap || 0);
      this._w(p + 'RunTime', Math.round(o.runS));
      this._w(p + 'DownTime', Math.round(o.downS));
      this._w(p + 'Availability', +o.availability.toFixed(1));
      this._w(p + 'Performance', +o.performance.toFixed(1));
      this._w(p + 'Quality', +o.quality.toFixed(1));
      this._w(p + 'OEE', +o.oee.toFixed(1));
    }
    const bySlot = new Map<number, Job>();
    for (const [id, n] of this.slotOf) { const j = m.get(id); if (j) { bySlot.set(n, j); } }
    for (const n of this.slots) {
      const j = bySlot.get(n);
      const p = `MES/JobOrders/Slot${String(n).padStart(2, '0')}/`;
      this._w(p + 'JobOrderID', j?.id || '');
      this._w(p + 'ItemID', j?.item || '');
      this._w(p + 'Description', j?.description || '');
      this._w(p + 'WorkCenter', j?.workCenter || '');
      this._w(p + 'State', j ? j.state + (j.sub ? '.' + j.sub : '') : '');
      this._w(p + 'StateNumber', j ? STATE[j.state] : 0);
      this._w(p + 'Priority', j?.priority || 0);
      this._w(p + 'QtyPlanned', j?.qtyPlanned || 0);
      this._w(p + 'QtyGood', j?.qtyGood || 0);
      this._w(p + 'QtyScrap', j?.qtyScrap || 0);
      this._w(p + 'Progress', j && j.qtyPlanned ? +Math.min(100, j.qtyGood / j.qtyPlanned * 100).toFixed(1) : 0);
      this._w(p + 'ScheduledStart', j?.scheduledStart || new Date(0));
      this._w(p + 'ScheduledEnd', j?.scheduledEnd || new Date(0));
      this._w(p + 'ActualStart', j?.actualStart || new Date(0));
      this._w(p + 'ActualEnd', j?.actualEnd || new Date(0));
      this._w(p + 'LotID', j?.lotId || '');
    }
  }
}
