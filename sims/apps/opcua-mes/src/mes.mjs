/*
 * mes.mjs — the MES "engine": job orders, the ISA-95 Job Control state machine, work centers,
 * production, downtime, quality results, lot genealogy and OEE inputs. No OPC UA here: the
 * server (opcua.mjs) calls the commands below and renders what they return.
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

export const STATE = { NotAllowedToStart: 1, AllowedToStart: 2, Running: 3, Interrupted: 4, Ended: 5, Aborted: 6 };
export const SUBSTATE = { Held: 1, Suspended: 2, Completed: 1, Closed: 2 };

/* ReturnStatus bits (Annex B.2, Table 95; 33+ are this simulator's own, documented in README) */
const B = n => 2 ** n;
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
export const rsText = rs => {
  if (rs === RS.OK) { return 'OK'; }
  const names = { 1: 'Unknown Job Order ID', 3: 'Invalid Job Order Status', 4: 'Unable to accept Job Order', 32: 'Invalid request', 33: 'Unknown work center or material', 34: 'Material shortage', 35: 'Database offline' };
  const out = [];
  for (const [b, t] of Object.entries(names)) { if (Math.floor(rs / B(+b)) % 2 === 1) { out.push(t); } }
  return out.join('; ') || 'Error';
};

const num = (v, d = 0) => (Number.isFinite(+v) && v !== '' && v !== null && v !== undefined ? +v : d);

export class Mes {
  /*
   * cfg = { workCenters: [{ id, name, kind, idealRatePerMin, scrapRate, items: [itemIds], mtbfMin, mttrMin }],
   *         items: [{ id, description, workMaster, uom }], operators: [ids], shifts: [{ name, startHour, crew }],
   *         materials: { <itemId>: [{ materialDefinitionID, perUnit, uom }] } }
   * opts = { rng, settings: () => settings, now: () => simT seconds, startEpoch, onEvent(kind, job) }
   */
  constructor(cfg, opts) {
    this.cfg = cfg;
    this.rng = opts.rng;
    this.settings = opts.settings;
    this.simNow = opts.now;
    this.startEpoch = opts.startEpoch ?? Date.now();
    this.onEvent = opts.onEvent || (() => {});
    this.jobs = new Map();                 /* id -> job, insertion order = storage order */
    this.seq = 0;
    this.lotSeq = 0;
    this.wc = new Map(cfg.workCenters.map(w => [w.id, {
      ...w, state: 'Idle', jobId: null, operator: null, downUntil: 0, nextDownAt: 0,
      shift: { plannedS: 0, runS: 0, downS: 0, total: 0, good: 0 }
    }]));
    this.shift = null;
    this.shortage = new Set();             /* work center ids with a material shortage */
    this.dbOffline = false;
    for (const w of this.wc.values()) { w.nextDownAt = this.simNow() + this._exp(num(w.mtbfMin, 45) * 60); }
    this._shiftCheck();
  }

  mesNow() { return new Date(this.startEpoch + this.simNow() * 1000); }
  _exp(mean) { return -Math.log(1 - this.rng.next()) * mean; }
  maxJobs() { return Math.max(1, Math.min(65535, num(this.settings().maxJobOrders, 20))); }

  /* ── reading ─────────────────────────────────────────────────────────────────────────── */

  list() { return [...this.jobs.values()]; }
  get(id) { return this.jobs.get(id) || null; }
  workCenters() { return [...this.wc.values()]; }

  stateOf(job) { return { state: job.state, number: STATE[job.state], sub: job.sub || null, subNumber: job.sub ? SUBSTATE[job.sub] : 0 }; }

  /* ── commands (the method set) ───────────────────────────────────────────────────────── */

  _guard() { return this.dbOffline ? { rs: RS.UNABLE_TO_ACCEPT + RS.DATABASE_OFFLINE, text: rsText(RS.UNABLE_TO_ACCEPT + RS.DATABASE_OFFLINE) } : null; }
  _ok(job, text = 'OK') { return { rs: RS.OK, text, job }; }
  _err(rs) { return { rs, text: rsText(rs) }; }

  /*
   * jo: { jobOrderID, description, workMasterID, workCenter, item, quantity, uom, priority,
   *       startTime, endTime, parameters: [{ id, value }] } (normalized from the ISA-95 structure
   *       or from the JSON dispatch path by the caller)
   */
  _validate(jo) {
    if (!jo || typeof jo.jobOrderID !== 'string' || !jo.jobOrderID.trim()) { return RS.INVALID_REQUEST; }
    if (jo.quantity !== undefined && !(num(jo.quantity, NaN) > 0)) { return RS.INVALID_REQUEST; }
    if (jo.workCenter && !this.wc.has(jo.workCenter)) { return RS.UNKNOWN_EQUIPMENT_OR_MATERIAL; }
    if (jo.item && !this.cfg.items.some(i => i.id === jo.item)) { return RS.UNKNOWN_EQUIPMENT_OR_MATERIAL; }
    return 0;
  }

  _fill(jo, source) {
    const item = jo.item || this.cfg.items[0].id;
    const wc = jo.workCenter || this.cfg.workCenters.find(w => (w.items || []).includes(item))?.id || this.cfg.workCenters[0].id;
    const it = this.cfg.items.find(i => i.id === item) || {};
    return {
      id: jo.jobOrderID.trim(), description: jo.description || it.description || '', item, workCenter: wc,
      workMasterID: jo.workMasterID || it.workMaster || ('WM-' + item), uom: jo.uom || it.uom || 'ea',
      qtyPlanned: Math.round(num(jo.quantity, 100)), qtyGood: 0, qtyScrap: 0, priority: Math.round(num(jo.priority, 5)),
      scheduledStart: jo.startTime ? new Date(jo.startTime) : null, scheduledEnd: jo.endTime ? new Date(jo.endTime) : null,
      parameters: Array.isArray(jo.parameters) ? jo.parameters : [],
      state: 'NotAllowedToStart', sub: null, actualStart: null, actualEnd: null, closeAt: null,
      lotId: null, consumed: [], quality: [], runS: 0, downS: 0, operator: null, comments: [], source,
      storedAt: this.mesNow(), seq: ++this.seq
    };
  }

  store(jo, { source = 'client', comment } = {}) {
    const g = this._guard(); if (g) { return g; }
    const bad = this._validate(jo); if (bad) { return this._err(bad); }
    if (this.jobs.has(jo.jobOrderID.trim())) { return this._err(RS.UNABLE_TO_ACCEPT); }
    if (this.jobs.size >= this.maxJobs()) { this._housekeep(true); }
    if (this.jobs.size >= this.maxJobs()) { return this._err(RS.UNABLE_TO_ACCEPT); }
    const job = this._fill(jo, source);
    if (comment) { job.comments.push(comment); }
    this.jobs.set(job.id, job);
    this.onEvent('stored', job);
    return this._ok(job);
  }

  storeAndStart(jo, opts) {
    const r = this.store(jo, opts);
    if (r.rs !== RS.OK) { return r; }
    return this.start(r.job.id, opts);
  }

  _need(id, states) {
    const g = this._guard(); if (g) { return g; }
    const job = this.jobs.get(String(id || '').trim());
    if (!job) { return this._err(RS.UNKNOWN_ID); }
    if (!states.includes(job.state)) { return this._err(RS.INVALID_STATE); }
    return { job };
  }

  _to(job, state, sub = null, why = '') {
    const prev = job.state + (job.sub ? '.' + job.sub : '');
    job.state = state; job.sub = sub;
    this.onEvent('state', job, { prev, why });
  }

  start(id) {
    const r = this._need(id, ['NotAllowedToStart']); if (!r.job) { return r; }
    this._to(r.job, 'AllowedToStart', null, 'Start');
    this._dispatch();
    return this._ok(r.job);
  }

  revokeStart(id) {
    const r = this._need(id, ['AllowedToStart']); if (!r.job) { return r; }
    this._to(r.job, 'NotAllowedToStart', null, 'RevokeStart');
    return this._ok(r.job);
  }

  update(jo) {
    const g = this._guard(); if (g) { return g; }
    const bad = this._validate(jo); if (bad) { return this._err(bad); }
    const r = this._need(jo.jobOrderID, ['NotAllowedToStart', 'AllowedToStart']); if (!r.job) { return r; }
    const job = r.job;
    if (jo.description !== undefined) { job.description = jo.description; }
    if (jo.quantity !== undefined) { job.qtyPlanned = Math.round(num(jo.quantity, job.qtyPlanned)); }
    if (jo.priority !== undefined) { job.priority = Math.round(num(jo.priority, job.priority)); }
    if (jo.workCenter) { job.workCenter = jo.workCenter; }
    if (jo.item) { job.item = jo.item; }
    if (jo.startTime) { job.scheduledStart = new Date(jo.startTime); }
    if (jo.endTime) { job.scheduledEnd = new Date(jo.endTime); }
    if (Array.isArray(jo.parameters)) { job.parameters = jo.parameters; }
    this.onEvent('state', job, { prev: job.state, why: 'Update' });
    return this._ok(job);
  }

  pause(id) {
    const r = this._need(id, ['Running']); if (!r.job) { return r; }
    this._to(r.job, 'Interrupted', 'Suspended', 'Pause');
    return this._ok(r.job);
  }

  resume(id) {
    const r = this._need(id, ['Interrupted']); if (!r.job) { return r; }
    if (this.shortage.has(r.job.workCenter)) { return this._err(RS.INVALID_STATE + RS.MATERIAL_SHORTAGE); }
    this._to(r.job, 'Running', null, 'Resume');
    return this._ok(r.job);
  }

  stop(id) {
    const r = this._need(id, ['Running', 'Interrupted']); if (!r.job) { return r; }
    this._end(r.job, 'Stop');
    return this._ok(r.job);
  }

  abort(id) {
    const r = this._need(id, ['NotAllowedToStart', 'AllowedToStart', 'Running', 'Interrupted']); if (!r.job) { return r; }
    const job = r.job;
    if (job.actualStart && !job.actualEnd) { job.actualEnd = this.mesNow(); }
    this._release(job);
    this._to(job, 'Aborted', null, 'Abort');
    return this._ok(job);
  }

  cancel(id) {
    const r = this._need(id, ['NotAllowedToStart', 'AllowedToStart']); if (!r.job) { return r; }
    this.jobs.delete(r.job.id);
    this.onEvent('removed', r.job, { why: 'Cancel' });
    return this._ok(r.job);
  }

  clear(id) {
    const r = this._need(id, ['Ended', 'Aborted']); if (!r.job) { return r; }
    this.jobs.delete(r.job.id);
    this.onEvent('removed', r.job, { why: 'Clear' });
    return this._ok(r.job);
  }

  /* RequestJobResponseByJobOrderState: top-state numbers to match */
  byStates(numbers) { const s = new Set(numbers); return this.list().filter(j => s.has(STATE[j.state])); }

  /* ── running ─────────────────────────────────────────────────────────────────────────── */

  _release(job) {
    const w = this.wc.get(job.workCenter);
    if (w && w.jobId === job.id) { w.jobId = null; w.state = 'Idle'; }
  }

  _end(job, why) {
    job.actualEnd = this.mesNow();
    job.closeAt = this.simNow() + 300;   /* post-processing: Completed → Closed after 5 simulated minutes */
    this._quality(job);
    this._release(job);
    this._to(job, 'Ended', 'Completed', why);
  }

  _quality(job) {
    const r = this.rng;
    const g = (mu, sd) => mu + sd * r.normal();
    const specs = [
      { id: 'NetWeight', target: 500, sd: 1.8, lo: 495, hi: 505, uom: 'g' },
      { id: 'SealStrength', target: 12, sd: 0.6, lo: 10, hi: 14, uom: 'N' },
      { id: 'VisualDefects', target: 0.2, sd: 0.3, lo: 0, hi: 1, uom: 'count' }
    ];
    job.quality = specs.map(s => { const v = Math.max(0, +g(s.target, s.sd).toFixed(2)); return { id: s.id, value: v, uom: s.uom, result: v >= s.lo && v <= s.hi ? 'Pass' : 'Fail' }; });
  }

  /* Pick AllowedToStart jobs for free work centers (transition 5, made by the server). */
  _dispatch() {
    if (this.settings().autoStart === false || this.dbOffline) { return; }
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

  _lotId(w) { const d = this.mesNow(); return `LOT-${w.id.replace(/^WC-/, '')}-${String(d.getUTCFullYear()).slice(2)}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}-${String(++this.lotSeq).padStart(4, '0')}`; }

  _shiftCheck() {
    const shifts = this.cfg.shifts || [{ name: 'Day', startHour: 6, crew: 'A' }];
    const h = this.mesNow().getUTCHours();
    const sorted = [...shifts].sort((a, b) => a.startHour - b.startHour);
    let cur = sorted[sorted.length - 1];
    for (const s of sorted) { if (h >= s.startHour) { cur = s; } }
    if (!this.shift || this.shift.name !== cur.name) {
      this.shift = { ...cur, startedAt: this.mesNow() };
      const ops = [...(this.cfg.operators || [])];
      for (const w of this.wc.values()) {
        w.operator = ops.length ? ops.splice(this.rng.int(0, ops.length - 1), 1)[0] : null;
        w.shift = { plannedS: 0, runS: 0, downS: 0, total: 0, good: 0 };
      }
      this.onEvent('shift', null, { shift: this.shift });
      return true;
    }
    return false;
  }

  /* Advance dt simulated seconds. */
  tick(dt) {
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
      const made = (num(w.idealRatePerMin, 60) / 60) * dt * perf;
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
    if (this.settings().autoSchedule !== false) { this._housekeep(false); this._schedule(); }
  }

  /* Keep room: clear the oldest Closed / Aborted jobs (as an MES archive job would). */
  _housekeep(force) {
    const limit = this.maxJobs();
    const finished = this.list().filter(j => (j.state === 'Ended' && j.sub === 'Closed') || j.state === 'Aborted').sort((a, b) => a.seq - b.seq);
    const keep = force ? limit - 1 : Math.floor(limit * 0.75);
    while (this.jobs.size > keep && finished.length) { const j = finished.shift(); this.jobs.delete(j.id); this.onEvent('removed', j, { why: 'archived' }); }
  }

  /* Rolling schedule: keep two released jobs and one planned job per work center. */
  _schedule() {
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

  newOrder(w) {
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
  seed() {
    if (this.settings().autoSchedule === false) { return; }
    for (let i = 0; i < 3; i++) { this._schedule(); }
    this._dispatch();
  }

  /* OEE inputs for a work center over the current shift. */
  oee(w) {
    const s = w.shift;
    const avail = s.plannedS > 0 ? s.runS / s.plannedS : 0;
    const ideal = num(w.idealRatePerMin, 60) / 60;
    const perf = s.runS > 0 ? Math.min(1, s.total / (ideal * s.runS)) : 0;
    const qual = s.total > 0 ? s.good / s.total : 1;
    return { availability: avail * 100, performance: perf * 100, quality: qual * 100, oee: avail * perf * qual * 100, runS: s.runS, downS: s.downS };
  }

  /* persistence (jobs only; the device config lives in the core) */
  toJSON() { return { seq: this.seq, lotSeq: this.lotSeq, jobs: this.list(), wc: this.workCenters().map(w => ({ id: w.id, jobId: w.jobId, state: w.state })) }; }

  restore(data) {
    if (!data?.jobs) { return false; }
    this.jobs.clear();
    this.seq = num(data.seq, 0); this.lotSeq = num(data.lotSeq, 0);
    const dates = ['scheduledStart', 'scheduledEnd', 'actualStart', 'actualEnd', 'storedAt'];
    for (const j of data.jobs) { for (const k of dates) { if (j[k]) { j[k] = new Date(j[k]); } } j.closeAt = j.state === 'Ended' && j.sub === 'Completed' ? this.simNow() + 60 : null; this.jobs.set(j.id, j); }
    for (const s of data.wc || []) { const w = this.wc.get(s.id); if (w && s.jobId && this.jobs.get(s.jobId)?.state !== undefined) { const j = this.jobs.get(s.jobId); if (j.state === 'Running' || j.state === 'Interrupted') { w.jobId = j.id; w.state = 'Running'; } } }
    return true;
  }
}

/* Plain JSON (dispatch path / UI) → the normalized job order the engine takes. */
export function joFromJson(o) {
  if (!o || typeof o !== 'object') { return null; }
  const pick = (...ks) => { for (const k of ks) { if (o[k] !== undefined && o[k] !== null && o[k] !== '') { return o[k]; } } return undefined; };
  return {
    jobOrderID: pick('jobOrderID', 'JobOrderID', 'id', 'jobOrderId'),
    description: pick('description', 'Description'),
    workMasterID: pick('workMasterID', 'WorkMasterID'),
    workCenter: pick('workCenter', 'WorkCenter', 'equipmentID', 'EquipmentID'),
    item: pick('item', 'Item', 'materialDefinitionID', 'MaterialDefinitionID'),
    quantity: pick('quantity', 'Quantity', 'qty'),
    uom: pick('uom', 'UoM', 'engineeringUnits'),
    priority: pick('priority', 'Priority'),
    startTime: pick('startTime', 'StartTime'),
    endTime: pick('endTime', 'EndTime'),
    parameters: pick('parameters', 'JobOrderParameters')
  };
}
