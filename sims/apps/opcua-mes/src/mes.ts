/*
 * mes.ts — the MES "engine": job orders, the ISA-95 Job Control state machine, work centers,
 * production, downtime, quality results, lot genealogy and OEE inputs. No OPC UA here: the
 * server (opcua.ts) calls the commands below and renders what they return.
 *
 * States (OPC 10031-4 §3.4 in PROTOCOL.md): NotAllowedToStart 1, AllowedToStart 2, Running 3,
 * Interrupted 4 (Held 1 = constraint, Suspended 2 = Pause), Ended 5 (Completed 1, Closed 2),
 * Aborted 6. The server itself moves AllowedToStart → Running when the work center is free
 * (settings.autoStart). Every command returns { rs, text } where rs is the UInt64 ReturnStatus
 * bitmap as a JS number (bit 32+ fit in a double: all values here are < 2^53).
 *
 * Time: production runs on SIMULATED seconds (dt from the core). Job datetimes use the MES clock,
 * mesNow() = start epoch + simulated ms, so durations stay consistent under time acceleration
 * (at timeFactor 1 it is real time).
 */
import type { Pace, Rng } from '@fuuz-sims/sdk';
import type { SavedJobs } from './schemas.ts';

export const STATE = { NotAllowedToStart: 1, AllowedToStart: 2, Running: 3, Interrupted: 4, Ended: 5, Aborted: 6 } as const;
export const SUBSTATE = { Held: 1, Suspended: 2, Completed: 1, Closed: 2 } as const;
export type JobState = keyof typeof STATE;
export type JobSub = keyof typeof SUBSTATE;

/* ReturnStatus bits (Annex B.2, Table 95; 33+ are this simulator's own, documented in README) */
const B = (n: number): number => 2 ** n;
export const RS = {
  OK: B(0),
  UNKNOWN_ID: B(1),
  INVALID_STATE: B(3),
  UNABLE_TO_ACCEPT: B(4),
  INVALID_REQUEST: B(32),
  UNKNOWN_EQUIPMENT_OR_MATERIAL: B(33),
  MATERIAL_SHORTAGE: B(34),
  DATABASE_OFFLINE: B(35)
};
export const rsText = (rs: number): string => {
  if (rs === RS.OK) { return 'OK'; }
  const names: Record<number, string> = { 1: 'Unknown Job Order ID', 3: 'Invalid Job Order Status', 4: 'Unable to accept Job Order', 32: 'Invalid request', 33: 'Unknown work center or material', 34: 'Material shortage', 35: 'Database offline' };
  const out: string[] = [];
  for (const [b, t] of Object.entries(names)) { if (Math.floor(rs / B(+b)) % 2 === 1) { out.push(t); } }
  return out.join('; ') || 'Error';
};

const num = (v: unknown, d = 0): number => (Number.isFinite(Number(v)) && v !== '' && v !== null && v !== undefined ? Number(v) : d);

/* ── master data (settings, checked by validateSettings) ── */

export interface WorkCenterCfg { id: string; name?: string; kind?: string; idealRatePerMin?: number | string; scrapRate?: number | string; items?: string[]; mtbfMin?: number | string; mttrMin?: number | string }
export interface ItemCfg { id: string; description?: string; workMaster?: string; uom?: string; materialClass?: string }
export interface MaterialCfg { materialDefinitionID: string; perUnit: number; uom?: string }
export interface ShiftCfg { name: string; startHour: number; crew?: string }
export interface MesConfig { workCenters: WorkCenterCfg[]; items: ItemCfg[]; materials: Record<string, MaterialCfg[]>; operators: string[]; shifts?: ShiftCfg[] | undefined }

/* ── runtime objects ── */

export type DateIn = string | number | Date;
export interface JobParam { id?: unknown; ID?: unknown; value?: unknown }
/* a normalized job order (from the ISA-95 structure or the JSON dispatch path) */
export interface JobOrderInput {
  jobOrderID?: unknown;
  description?: string | undefined;
  workMasterID?: string | undefined;
  workCenter?: string | undefined;
  item?: string | undefined;
  quantity?: unknown;
  uom?: string | undefined;
  priority?: unknown;
  startTime?: DateIn | undefined;
  endTime?: DateIn | undefined;
  parameters?: unknown;
}
export interface Consumed { materialDefinitionID: string; materialLotID: string; quantity: number; perUnit: number; uom: string | undefined }
export interface QualityResult { id: string; value: number; uom: string; result: 'Pass' | 'Fail' }
export interface Job {
  id: string; description: string; item: string; workCenter: string; workMasterID: string; uom: string;
  qtyPlanned: number; qtyGood: number; qtyScrap: number; priority: number;
  scheduledStart: Date | null; scheduledEnd: Date | null; parameters: JobParam[];
  state: JobState; sub: JobSub | null; actualStart: Date | null; actualEnd: Date | null; closeAt: number | null;
  lotId: string | null; consumed: Consumed[]; quality: QualityResult[]; runS: number; downS: number; operator: string | null;
  comments: string[]; source: string; storedAt: Date; seq: number;
  _acc?: number;
}
export interface ShiftStats { plannedS: number; runS: number; downS: number; total: number; good: number }
export interface WorkCenter extends WorkCenterCfg { state: 'Idle' | 'Running' | 'Down'; jobId: string | null; operator: string | null; downUntil: number; nextDownAt: number; shift: ShiftStats }
export interface Shift extends ShiftCfg { startedAt: Date }
export interface CmdResult { rs: number; text: string; job?: Job }
export interface Oee { availability: number; performance: number; quality: number; oee: number; runS: number; downS: number }

export type MesEventKind = 'stored' | 'state' | 'removed' | 'wc' | 'shift';
export interface MesEventInfo { prev?: string; why?: string; wc?: string; state?: string; shift?: Shift }
export interface MesOptions {
  rng: Rng;
  settings: () => Record<string, unknown>;
  now: () => number;
  startEpoch?: number;
  /* the process clock of a work center; none = exact */
  pace?: (wc: string) => Pace;
  onEvent?: (kind: MesEventKind, job: Job | null, info?: MesEventInfo) => void;
}

const isJob = (x: Job | CmdResult): x is Job => !('rs' in x);

export class Mes {
  cfg: MesConfig;
  rng: Rng;
  settings: () => Record<string, unknown>;
  simNow: () => number;
  startEpoch: number;
  onEvent: (kind: MesEventKind, job: Job | null, info?: MesEventInfo) => void;
  jobs = new Map<string, Job>();          /* id -> job, insertion order = storage order */
  seq = 0;
  lotSeq = 0;
  wc: Map<string, WorkCenter>;
  shift: Shift | null = null;
  shortage = new Set<string>();            /* work center ids with a material shortage */
  dbOffline = false;
  pace: Map<string, Pace>;                 /* each work center's process clock (core irregular.ts) */

  /*
   * cfg = { workCenters: [{ id, name, kind, idealRatePerMin, scrapRate, items: [itemIds], mtbfMin, mttrMin }],
   *         items: [{ id, description, workMaster, uom }], operators: [ids], shifts: [{ name, startHour, crew }],
   *         materials: { <itemId>: [{ materialDefinitionID, perUnit, uom }] } }
   * opts = { rng, settings: () => settings, now: () => simT seconds, startEpoch, onEvent(kind, job) }
   */
  constructor(cfg: MesConfig, opts: MesOptions) {
    this.cfg = cfg;
    this.rng = opts.rng;
    this.settings = opts.settings;
    this.pace = new Map(opts.pace ? cfg.workCenters.map(w => [w.id, opts.pace!(w.id)]) : []);
    this.simNow = opts.now;
    this.startEpoch = opts.startEpoch ?? Date.now();
    this.onEvent = opts.onEvent || (() => {});
    this.wc = new Map(cfg.workCenters.map((w): [string, WorkCenter] => [w.id, {
      ...w, state: 'Idle', jobId: null, operator: null, downUntil: 0, nextDownAt: 0,
      shift: { plannedS: 0, runS: 0, downS: 0, total: 0, good: 0 }
    }]));
    for (const w of this.wc.values()) { w.nextDownAt = this.simNow() + this._exp(num(w.mtbfMin, 45) * 60); }
    this._shiftCheck();
  }

  mesNow(): Date { return new Date(this.startEpoch + this.simNow() * 1000); }
  _exp(mean: number): number { return -Math.log(1 - this.rng.next()) * mean; }
  maxJobs(): number { return Math.max(1, Math.min(65535, num(this.settings()['maxJobOrders'], 20))); }

  /* ── reading ─────────────────────────────────────────────────────────────────────────── */

  list(): Job[] { return [...this.jobs.values()]; }
  get(id: string): Job | null { return this.jobs.get(id) || null; }
  workCenters(): WorkCenter[] { return [...this.wc.values()]; }

  stateOf(job: Job): { state: JobState; number: number; sub: JobSub | null; subNumber: number } {
    return { state: job.state, number: STATE[job.state], sub: job.sub || null, subNumber: job.sub ? SUBSTATE[job.sub] : 0 };
  }

  /* ── commands (the method set) ───────────────────────────────────────────────────────── */

  _guard(): CmdResult | null { return this.dbOffline ? { rs: RS.UNABLE_TO_ACCEPT + RS.DATABASE_OFFLINE, text: rsText(RS.UNABLE_TO_ACCEPT + RS.DATABASE_OFFLINE) } : null; }
  _ok(job: Job, text = 'OK'): CmdResult { return { rs: RS.OK, text, job }; }
  _err(rs: number): CmdResult { return { rs, text: rsText(rs) }; }

  /*
   * jo: { jobOrderID, description, workMasterID, workCenter, item, quantity, uom, priority,
   *       startTime, endTime, parameters: [{ id, value }] } (normalized from the ISA-95 structure
   *       or from the JSON dispatch path by the caller)
   */
  _validate(jo: JobOrderInput | null): number {
    if (!jo || typeof jo.jobOrderID !== 'string' || !jo.jobOrderID.trim()) { return RS.INVALID_REQUEST; }
    if (jo.quantity !== undefined && !(Math.round(num(jo.quantity, NaN)) >= 1)) { return RS.INVALID_REQUEST; }
    for (const t of [jo.startTime, jo.endTime]) { if (t && Number.isNaN(+new Date(t))) { return RS.INVALID_REQUEST; } }
    if (jo.workCenter && !this.wc.has(jo.workCenter)) { return RS.UNKNOWN_EQUIPMENT_OR_MATERIAL; }
    if (jo.item && !this.cfg.items.some(i => i.id === jo.item)) { return RS.UNKNOWN_EQUIPMENT_OR_MATERIAL; }
    return 0;
  }

  /* jo has passed _validate: jobOrderID is a non-empty string */
  _fill(jo: JobOrderInput & { jobOrderID: string }, source: string): Job {
    const item = jo.item || this.cfg.items[0]!.id;
    const wc = jo.workCenter || this.cfg.workCenters.find(w => (w.items || []).includes(item))?.id || this.cfg.workCenters[0]!.id;
    const it: Partial<ItemCfg> = this.cfg.items.find(i => i.id === item) || {};
    return {
      id: jo.jobOrderID.trim(), description: jo.description || it.description || '', item, workCenter: wc,
      workMasterID: jo.workMasterID || it.workMaster || ('WM-' + item), uom: jo.uom || it.uom || 'ea',
      qtyPlanned: Math.round(num(jo.quantity, 100)), qtyGood: 0, qtyScrap: 0, priority: Math.round(num(jo.priority, 5)),
      scheduledStart: jo.startTime ? new Date(jo.startTime) : null, scheduledEnd: jo.endTime ? new Date(jo.endTime) : null,
      parameters: Array.isArray(jo.parameters) ? jo.parameters as JobParam[] : [],
      state: 'NotAllowedToStart', sub: null, actualStart: null, actualEnd: null, closeAt: null,
      lotId: null, consumed: [], quality: [], runS: 0, downS: 0, operator: null, comments: [], source,
      storedAt: this.mesNow(), seq: ++this.seq
    };
  }

  store(jo: JobOrderInput | null, { source = 'client', comment }: { source?: string; comment?: string | undefined } = {}): CmdResult {
    const g = this._guard(); if (g) { return g; }
    const bad = this._validate(jo); if (bad || !jo || typeof jo.jobOrderID !== 'string') { return this._err(bad); }
    const valid = jo as JobOrderInput & { jobOrderID: string };
    if (this.jobs.has(valid.jobOrderID.trim())) { return this._err(RS.UNABLE_TO_ACCEPT); }
    if (this.jobs.size >= this.maxJobs()) { this._housekeep(true); }
    if (this.jobs.size >= this.maxJobs()) { return this._err(RS.UNABLE_TO_ACCEPT); }
    const job = this._fill(valid, source);
    if (comment) { job.comments.push(comment); }
    this.jobs.set(job.id, job);
    this.onEvent('stored', job);
    return this._ok(job);
  }

  storeAndStart(jo: JobOrderInput | null, opts?: { source?: string; comment?: string | undefined }): CmdResult {
    const r = this.store(jo, opts);
    if (r.rs !== RS.OK || !r.job) { return r; }
    return this.start(r.job.id);
  }

  _need(id: unknown, states: JobState[]): Job | CmdResult {
    const g = this._guard(); if (g) { return g; }
    const job = this.jobs.get(String(id || '').trim());
    if (!job) { return this._err(RS.UNKNOWN_ID); }
    if (!states.includes(job.state)) { return this._err(RS.INVALID_STATE); }
    return job;
  }

  _to(job: Job, state: JobState, sub: JobSub | null = null, why = ''): void {
    const prev = job.state + (job.sub ? '.' + job.sub : '');
    job.state = state; job.sub = sub;
    this.onEvent('state', job, { prev, why });
  }

  start(id: unknown): CmdResult {
    const job = this._need(id, ['NotAllowedToStart']); if (!isJob(job)) { return job; }
    this._to(job, 'AllowedToStart', null, 'Start');
    this._dispatch();
    return this._ok(job);
  }

  revokeStart(id: unknown): CmdResult {
    const job = this._need(id, ['AllowedToStart']); if (!isJob(job)) { return job; }
    this._to(job, 'NotAllowedToStart', null, 'RevokeStart');
    return this._ok(job);
  }

  update(jo: JobOrderInput | null): CmdResult {
    const g = this._guard(); if (g) { return g; }
    const bad = this._validate(jo); if (bad || !jo) { return this._err(bad); }
    const job = this._need(jo.jobOrderID, ['NotAllowedToStart', 'AllowedToStart']); if (!isJob(job)) { return job; }
    if (jo.description !== undefined) { job.description = jo.description; }
    if (jo.quantity !== undefined) { job.qtyPlanned = Math.round(num(jo.quantity, job.qtyPlanned)); }
    if (jo.priority !== undefined) { job.priority = Math.round(num(jo.priority, job.priority)); }
    if (jo.workCenter) { job.workCenter = jo.workCenter; }
    const it = jo.item && jo.item !== job.item ? this.cfg.items.find(i => i.id === jo.item) : undefined;
    if (it) { job.item = it.id; job.workMasterID = it.workMaster || ('WM-' + it.id); job.uom = it.uom || 'ea'; }
    if (jo.workMasterID) { job.workMasterID = jo.workMasterID; }
    if (jo.uom) { job.uom = jo.uom; }
    if (jo.startTime) { job.scheduledStart = new Date(jo.startTime); }
    if (jo.endTime) { job.scheduledEnd = new Date(jo.endTime); }
    if (Array.isArray(jo.parameters)) { job.parameters = jo.parameters as JobParam[]; }
    this.onEvent('state', job, { prev: job.state, why: 'Update' });
    return this._ok(job);
  }

  pause(id: unknown): CmdResult {
    const job = this._need(id, ['Running']); if (!isJob(job)) { return job; }
    this._to(job, 'Interrupted', 'Suspended', 'Pause');
    return this._ok(job);
  }

  resume(id: unknown): CmdResult {
    const job = this._need(id, ['Interrupted']); if (!isJob(job)) { return job; }
    if (this.shortage.has(job.workCenter)) { return this._err(RS.INVALID_STATE + RS.MATERIAL_SHORTAGE); }
    this._to(job, 'Running', null, 'Resume');
    return this._ok(job);
  }

  stop(id: unknown): CmdResult {
    const job = this._need(id, ['Running', 'Interrupted']); if (!isJob(job)) { return job; }
    this._end(job, 'Stop');
    return this._ok(job);
  }

  abort(id: unknown): CmdResult {
    const job = this._need(id, ['NotAllowedToStart', 'AllowedToStart', 'Running', 'Interrupted']); if (!isJob(job)) { return job; }
    if (job.actualStart && !job.actualEnd) { job.actualEnd = this.mesNow(); }
    this._release(job);
    this._to(job, 'Aborted', null, 'Abort');
    return this._ok(job);
  }

  cancel(id: unknown): CmdResult {
    const job = this._need(id, ['NotAllowedToStart', 'AllowedToStart']); if (!isJob(job)) { return job; }
    this.jobs.delete(job.id);
    this.onEvent('removed', job, { why: 'Cancel' });
    return this._ok(job);
  }

  clear(id: unknown): CmdResult {
    const job = this._need(id, ['Ended', 'Aborted']); if (!isJob(job)) { return job; }
    this.jobs.delete(job.id);
    this.onEvent('removed', job, { why: 'Clear' });
    return this._ok(job);
  }

  /* RequestJobResponseByJobOrderState: top-state numbers to match */
  byStates(numbers: number[]): Job[] { const s = new Set(numbers); return this.list().filter(j => s.has(STATE[j.state])); }

  /* ── running ─────────────────────────────────────────────────────────────────────────── */

  _release(job: Job): void {
    const w = this.wc.get(job.workCenter);
    if (w && w.jobId === job.id) { w.jobId = null; if (w.state !== 'Down') { w.state = 'Idle'; } }     /* a broken machine stays Down until it is repaired */
  }

  _end(job: Job, why: string): void {
    job.actualEnd = this.mesNow();
    job.closeAt = this.simNow() + 300;   /* post-processing: Completed → Closed after 5 simulated minutes */
    this._quality(job);
    this._release(job);
    this._to(job, 'Ended', 'Completed', why);
  }

  _quality(job: Job): void {
    const r = this.rng;
    const g = (mu: number, sd: number) => mu + sd * r.normal();
    const specs = [
      { id: 'NetWeight', target: 500, sd: 1.8, lo: 495, hi: 505, uom: 'g' },
      { id: 'SealStrength', target: 12, sd: 0.6, lo: 10, hi: 14, uom: 'N' },
      { id: 'VisualDefects', target: 0.2, sd: 0.3, lo: 0, hi: 1, uom: 'count' }
    ];
    job.quality = specs.map(s => { const v = Math.max(0, +g(s.target, s.sd).toFixed(2)); return { id: s.id, value: v, uom: s.uom, result: v >= s.lo && v <= s.hi ? 'Pass' : 'Fail' }; });
  }

  /* Pick AllowedToStart jobs for free work centers (transition 5, made by the server). */
  _dispatch(): void {
    if (this.settings()['autoStart'] === false || this.dbOffline) { return; }
    for (const w of this.wc.values()) {
      if (w.jobId || w.state === 'Down') { continue; }
      if (this.shortage.has(w.id)) { continue; }
      const next = this.list().filter(j => j.workCenter === w.id && j.state === 'AllowedToStart')
        .sort((a, b) => (b.priority - a.priority) || (a.seq - b.seq))[0];
      if (!next) { continue; }
      w.jobId = next.id; w.state = 'Running';
      next.actualStart = next.actualStart || this.mesNow();
      next.operator = w.operator;
      next.lotId = next.lotId || this._lotId(w);
      next.consumed = (this.cfg.materials?.[next.item] || []).map(m => ({ materialDefinitionID: m.materialDefinitionID, materialLotID: 'L' + m.materialDefinitionID.replace(/\W/g, '').slice(-4) + '-' + String(1000 + this.rng.int(0, 8999)), quantity: 0, perUnit: m.perUnit, uom: m.uom }));
      this._to(next, 'Running', null, 'auto start (work center free)');
    }
  }

  _lotId(w: WorkCenter): string { const d = this.mesNow(); return `LOT-${w.id.replace(/^WC-/, '')}-${String(d.getUTCFullYear()).slice(2)}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}-${String(++this.lotSeq).padStart(4, '0')}`; }

  _shiftCheck(): boolean {
    const shifts = this.cfg.shifts || [{ name: 'Day', startHour: 6, crew: 'A' }];
    const h = this.mesNow().getUTCHours();
    const sorted = [...shifts].sort((a, b) => a.startHour - b.startHour);
    let cur = sorted[sorted.length - 1];
    for (const s of sorted) { if (h >= s.startHour) { cur = s; } }
    if (!cur) { return false; }   /* shifts: [] — no shift (it used to throw here) */
    if (!this.shift || this.shift.name !== cur.name) {
      this.shift = { ...cur, startedAt: this.mesNow() };
      const ops = [...(this.cfg.operators || [])];
      for (const w of this.wc.values()) {
        w.operator = ops.length ? ops.splice(this.rng.int(0, ops.length - 1), 1)[0] ?? null : null;
        w.shift = { plannedS: 0, runS: 0, downS: 0, total: 0, good: 0 };
      }
      this.onEvent('shift', null, { shift: this.shift });
      return true;
    }
    return false;
  }

  /* Advance dt simulated seconds. */
  tick(dt: number): void {
    if (dt <= 0) { return; }
    this._shiftCheck();
    const now = this.simNow();
    for (const w of this.wc.values()) {
      w.shift.plannedS += dt;
      const job = w.jobId ? this.jobs.get(w.jobId) : null;
      /* breakdowns: only while producing */
      if (w.state === 'Down' && now >= w.downUntil) { w.state = job ? 'Running' : 'Idle'; this.onEvent('wc', null, { wc: w.id, state: w.state }); }
      if (w.state === 'Running' && job && now >= w.nextDownAt) {
        w.state = 'Down';
        w.downUntil = now + this._exp(num(w.mttrMin, 4) * 60);
        w.nextDownAt = w.downUntil + this._exp(num(w.mtbfMin, 45) * 60);
        this.onEvent('wc', null, { wc: w.id, state: 'Down' });
      }
      /* material shortage holds the running job (Interrupted.Held: a constraint) */
      if (job && job.state === 'Running' && this.shortage.has(w.id)) { this._to(job, 'Interrupted', 'Held', 'material shortage'); }
      if (job && job.state === 'Interrupted' && job.sub === 'Held' && !this.shortage.has(w.id)) { this._to(job, 'Running', null, 'shortage cleared'); }

      if (!job) { if (w.state !== 'Down') { w.state = 'Idle'; } continue; }
      if (w.state === 'Down' || job.state !== 'Running') { w.shift.downS += dt; job.downS += dt; continue; }
      /* producing */
      w.shift.runS += dt; job.runS += dt;
      const perf = Math.min(1.05, Math.max(0.5, 0.9 + 0.05 * this.rng.normal()));
      const made = (num(w.idealRatePerMin, 60) / 60) * (this.pace.get(w.id)?.advance(dt) ?? dt) * perf;
      job._acc = (job._acc || 0) + made;
      const n = Math.floor(job._acc);
      if (n > 0) {
        job._acc -= n;
        let scrap = 0;
        for (let i = 0; i < n; i++) { if (this.rng.next() < num(w.scrapRate, 0.02)) { scrap++; } }
        job.qtyGood += n - scrap; job.qtyScrap += scrap;
        w.shift.total += n; w.shift.good += n - scrap;
        for (const c of job.consumed) { c.quantity = +(c.perUnit * (job.qtyGood + job.qtyScrap)).toFixed(3); }
      }
      if (job.qtyGood >= job.qtyPlanned) { job.qtyGood = job.qtyPlanned; this._end(job, 'completed'); }
    }
    /* post-processing done: Completed → Closed */
    for (const j of this.jobs.values()) { if (j.state === 'Ended' && j.sub === 'Completed' && j.closeAt !== null && now >= j.closeAt) { this._to(j, 'Ended', 'Closed', 'post-processing done'); } }
    this._dispatch();
    if (this.settings()['autoSchedule'] !== false) { this._housekeep(false); this._schedule(); }
  }

  /* Keep room for the rolling schedule (it stops at limit - 1): clear finished jobs, the oldest first (as an MES
     archive job would). A client's go last, after the schedule's own that are completed but not closed yet. */
  _housekeep(force: boolean): void {
    const limit = this.maxJobs();
    const closed = (j: Job) => j.state === 'Aborted' || (j.state === 'Ended' && j.sub === 'Closed');
    const rank = (j: Job) => j.source !== 'mes' ? 2 : closed(j) ? 0 : 1;
    const finished = this.list().filter(j => closed(j) || (j.source === 'mes' && j.state === 'Ended'))
      .sort((a, b) => rank(a) - rank(b) || a.seq - b.seq);
    const keep = force ? limit - 1 : limit - 2;
    while (this.jobs.size > keep) {
      const j = finished.shift();
      if (!j) { break; }
      this.jobs.delete(j.id); this.onEvent('removed', j, { why: 'archived' });
    }
  }

  /* Rolling schedule: keep two released jobs and one planned job per work center. */
  _schedule(): void {
    for (const w of this.wc.values()) {
      const mine = this.list().filter(j => j.workCenter === w.id);
      const released = mine.filter(j => j.state === 'AllowedToStart').length;
      const planned = mine.filter(j => j.state === 'NotAllowedToStart').length;
      if (this.jobs.size >= this.maxJobs() - 1) { return; }
      if (planned < 1) { this.store(this.newOrder(w), { source: 'mes' }); }
      if (released < 2) {
        const p = this.list().filter(j => j.workCenter === w.id && j.state === 'NotAllowedToStart' && j.source === 'mes').sort((a, b) => a.seq - b.seq)[0];
        if (p) { this.start(p.id); }
      }
    }
  }

  newOrder(w: WorkCenter): JobOrderInput & { jobOrderID: string } {
    const items = (w.items && w.items.length ? w.items : this.cfg.items.map(i => i.id));
    const item = items[this.rng.int(0, items.length - 1)];
    const lastEnd = this.list().filter(j => j.workCenter === w.id).reduce((m, j) => Math.max(m, j.scheduledEnd ? +j.scheduledEnd : 0), +this.mesNow());
    const qty = Math.round(this.rng.uniform(0.5, 1.5) * num(w.idealRatePerMin, 60) * 45 / 10) * 10;
    const durMs = qty / num(w.idealRatePerMin, 60) * 60000 / 0.85;
    const d = this.mesNow();
    const id = `WO-${String(d.getUTCFullYear()).slice(2)}-${String(this.seq + 1 + 100000).slice(1)}`;
    return { jobOrderID: this.jobs.has(id) ? id + '-' + this.rng.int(10, 99) : id, item, workCenter: w.id, quantity: qty, priority: this.rng.int(3, 7), startTime: new Date(lastEnd), endTime: new Date(lastEnd + durMs) };
  }

  /* Seed the first schedule (called once at start and after a reset). */
  seed(): void {
    if (this.settings()['autoSchedule'] === false) { return; }
    for (let i = 0; i < 3; i++) { this._schedule(); }
    this._dispatch();
  }

  /* OEE inputs for a work center over the current shift. */
  oee(w: WorkCenter): Oee {
    const s = w.shift;
    const avail = s.plannedS > 0 ? s.runS / s.plannedS : 0;
    const ideal = num(w.idealRatePerMin, 60) / 60;
    const perf = s.runS > 0 ? Math.min(1, s.total / (ideal * s.runS)) : 0;
    const qual = s.total > 0 ? s.good / s.total : 1;
    return { availability: avail * 100, performance: perf * 100, quality: qual * 100, oee: avail * perf * qual * 100, runS: s.runS, downS: s.downS };
  }

  /* persistence (jobs only; the device config lives in the core) */
  toJSON(): { seq: number; lotSeq: number; jobs: Job[]; wc: Array<{ id: string; jobId: string | null; state: string }> } {
    return { seq: this.seq, lotSeq: this.lotSeq, jobs: this.list(), wc: this.workCenters().map(w => ({ id: w.id, jobId: w.jobId, state: w.state })) };
  }

  /* data: the saved jobs file, already checked by decodeSavedJobs (null = none or unusable) */
  restore(data: SavedJobs | null): boolean {
    if (!data) { return false; }
    this.jobs.clear();
    this.seq = num(data.seq, 0); this.lotSeq = num(data.lotSeq, 0);
    const dates = ['scheduledStart', 'scheduledEnd', 'actualStart', 'actualEnd', 'storedAt'] as const;
    for (const saved of data.jobs) {
      const j = saved as unknown as Job & Record<(typeof dates)[number], unknown>;
      for (const k of dates) { if (j[k]) { j[k] = new Date(j[k] as DateIn); } }
      j.closeAt = j.state === 'Ended' && j.sub === 'Completed' ? this.simNow() + 60 : null;
      this.jobs.set(j.id, j);
    }
    for (const s of data.wc || []) {
      const w = this.wc.get(s.id);
      const j = s.jobId ? this.jobs.get(s.jobId) : undefined;
      if (w && j) { if (j.state === 'Running' || j.state === 'Interrupted') { w.jobId = j.id; w.state = 'Running'; } }
    }
    return true;
  }
}

/* a JSON value used as a string field: kept when it is a string, otherwise its text (numbers from hand-written JSON) */
const str = (v: unknown): string | undefined => (v === undefined ? undefined : typeof v === 'string' ? v : String(v));
const dateIn = (v: unknown): DateIn | undefined => (typeof v === 'string' || typeof v === 'number' || v instanceof Date ? v : undefined);

/* Plain JSON (dispatch path / UI) → the normalized job order the engine takes. */
export function joFromJson(o: unknown): JobOrderInput | null {
  if (!o || typeof o !== 'object') { return null; }
  const r = o as Record<string, unknown>;
  const pick = (...ks: string[]): unknown => { for (const k of ks) { if (r[k] !== undefined && r[k] !== null && r[k] !== '') { return r[k]; } } return undefined; };
  return {
    jobOrderID: pick('jobOrderID', 'JobOrderID', 'id', 'jobOrderId'),
    description: str(pick('description', 'Description')),
    workMasterID: str(pick('workMasterID', 'WorkMasterID')),
    workCenter: str(pick('workCenter', 'WorkCenter', 'equipmentID', 'EquipmentID')),
    item: str(pick('item', 'Item', 'materialDefinitionID', 'MaterialDefinitionID')),
    quantity: pick('quantity', 'Quantity', 'qty'),
    uom: str(pick('uom', 'UoM', 'engineeringUnits')),
    priority: pick('priority', 'Priority'),
    startTime: dateIn(pick('startTime', 'StartTime')),
    endTime: dateIn(pick('endTime', 'EndTime')),
    parameters: pick('parameters', 'JobOrderParameters')
  };
}
