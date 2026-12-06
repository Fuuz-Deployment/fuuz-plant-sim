/*
 * live.mjs — the live simulator: one active plant, the sim clock, persistence, live ILP (sim_truth,
 * plc_command) and backfill jobs.
 *
 * Ported from plant-sim (sim/src/live.mjs). Changes for the modular simulator (apps/coil-line):
 *   - No timer of its own. The core ticks the device model every 50 ms of real time and passes the
 *     simulated time that passed (real dt × device.timeFactor, nothing while the device is stopped);
 *     advance(dtMs) steps the engine by that much (bounded per call, so a slow host lags instead of
 *     freezing; the lag is reported in /health). Run / stop and the time factor are the core's
 *     (device.run, device.timeFactor): /params `paused` and `timeFactor` read and write them through
 *     `clock` hooks.
 *   - No OPC UA object. `hooks.onApply(engine, prev)` runs after a plant is built and before it is
 *     announced (the bridge syncs core tags and the OPC UA server rebuilds its address space); if it
 *     throws, the previous plant stays active.
 *   - startup(desired) takes the selection from the core config (settings.plant) and resumes from the
 *     plant state file only when that file holds the same selection.
 */
import { Worker } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import { Engine, seqBaseFor } from './engine.mjs';
import { loadPlant, previewOf, readState, writeState } from './plant.mjs';
import { IlpQueue, truthLine, commandLine } from './ilp.mjs';
import { iso } from './util.mjs';
import { applyDdl } from './backfill.mjs';

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const httpError = (status, msg) => Object.assign(new Error(msg), { status });

/* a stand-alone clock (tests, or a LiveSim without the core) */
export function ownClock(timeFactor = 1) {
  const c = { tf: clamp(Number(timeFactor) || 1, 0.1, 600), p: false };
  return { timeFactor: () => c.tf, setTimeFactor: x => { c.tf = x; }, paused: () => c.p, setPaused: b => { c.p = !!b; } };
}

export class LiveSim {
  constructor({ plantRoot, stateFile, qdbHttp = null, defaults = {}, autoMes = false, log = console.log, clock = null, hooks = {} }) {
    this.root = plantRoot;
    this.stateFile = stateFile;
    this.qdbHttp = qdbHttp || null;
    this.defaults = defaults;
    this.autoMes = autoMes;
    this.log = log;
    this.clock = clock || ownClock(defaults.timeFactor);
    this.hooks = hooks;
    this.engine = null;
    this.loaded = null;
    this.sel = null;                 /* {type, size, seed, appliedAt, startSimTime} */
    this.tun = { faultRate: 1, noise: 1 };
    this.target = Date.now();        /* sim time the engine is stepped up to */
    this.lagMs = 0;
    this.listeners = new Set();     /* SSE subscribers: fn(type, data) */
    this.ilp = new IlpQueue(this.qdbHttp, { log });
    /* E3: no live write before contracts/questdb.sql is applied (see ensureDdl) */
    if (this.qdbHttp) { this.ilp.ready = false; }
    this.ddlRetryMs = 5000;
    this.ddlTimer = null;
    this.jobs = new Map();
    this.lastPersist = 0;
    this.tickCpuMs = 0; this.tickWallStart = Date.now();
  }

  /* ── clock ── */
  get timeFactor() { return this.clock.timeFactor(); }
  get paused() { return this.clock.paused(); }
  simNow() { return this.engine ? this.engine.now : this.target; }

  start() { this.ensureDdl(); }

  /* Apply contracts/questdb.sql (idempotent) before the first live ILP write, retrying until QuestDB
     answers. Until then sim_truth / plc_command rows wait in the bounded queue. */
  async ensureDdl() {
    if (!this.qdbHttp || this.ilp.ready) { return true; }
    try {
      const n = await applyDdl(this.qdbHttp);
      this.ilp.ready = true;
      this.log('[ilp] QuestDB DDL applied (' + n + ' statements); live sim_truth / plc_command writes enabled');
      this.ilp.flush();
      return true;
    } catch (e) {
      this.log('[ilp] QuestDB DDL not applied yet (' + (e.cause?.code || e.message) + '); retry in ' + this.ddlRetryMs + ' ms');
      this.ddlTimer = setTimeout(() => this.ensureDdl(), this.ddlRetryMs);
      if (this.ddlTimer.unref) { this.ddlTimer.unref(); }
      return false;
    }
  }

  /* step the engine by dtMs of simulated time (called by the core's model tick) */
  advance(dtMs) {
    if (!this.engine) { return 0; }
    const c0 = performance.now();
    this.target += Math.max(0, dtMs);
    /* bounded catch-up: at most ~40 ms of stepping per call */
    const e = this.engine;
    let steps = 0;
    while (e.now + e.stepMs <= this.target) {
      e.step(); steps++;
      if ((steps & 63) === 0 && performance.now() - c0 > 40) { break; }
    }
    this.lagMs = Math.max(0, this.target - e.now);
    if (this.lagMs > 60000 * Math.max(1, this.timeFactor)) {
      /* hopelessly behind (host suspended): skip ahead rather than replay hours */
      this.log('[sim] engine ' + Math.round(this.lagMs / 1000) + ' sim-s behind; skipping ahead');
      this.target = e.now;
      this.lagMs = 0;
    }
    this.tickCpuMs += performance.now() - c0;
    if (Date.now() - this.lastPersist > 5000) { this.persist(); }
    return steps;
  }

  /* ── plant selection ── */
  /* desired: { type, size, seed } from the core config; the state file resumes it when it matches */
  async startup(desired = null) {
    const st = readState(this.stateFile);
    const d = desired || this.defaults;
    if (st && st.type && d && d.type && st.type === d.type && (st.size || 'M') === (d.size || 'S') && String(st.seed) === String(d.seed ?? 1)) {
      Object.assign(this.tun, { faultRate: clamp(Number(st.faultRate ?? 1), 0, 5), noise: clamp(Number(st.noise ?? 1), 0, 5) });
      try {
        const resumeAt = Math.max(Date.now(), (st.simTime || 0) + 1000);
        await this.apply({ type: st.type, size: st.size, seed: st.seed, modes: st.modes || {} }, { resumeAt, resumeSeqs: st.seqs || null, appliedAt: st.appliedAt });
        this.log('[sim] resumed ' + st.type + '/' + st.size + ' seed ' + st.seed + ' from ' + this.stateFile);
        return;
      } catch (e) { this.log('[sim] could not resume ' + st.type + ': ' + e.message); }
    }
    if (d && d.type) {
      try { await this.apply({ type: d.type, size: d.size || 'S', seed: d.seed ?? 1 }); this.log('[sim] started plant ' + d.type + '/' + (d.size || 'S') + ' seed ' + (d.seed ?? 1)); }
      catch (e) { this.log('[sim] plant ' + d.type + ' not available (' + e.message + '); waiting for POST /plant'); }
    } else { this.log('[sim] no plant selected; waiting for POST /plant'); }
  }

  async apply(body, { resumeAt = null, resumeSeqs = null, appliedAt = null } = {}) {
    if (!body || !body.type) { throw httpError(400, 'type is required'); }
    const size = body.size || 'M';
    const seed = body.seed ?? Math.floor(Math.random() * 1e9);
    const loaded = loadPlant(this.root, String(body.type), size);
    if (body.faultRate !== undefined) { this.tun.faultRate = clamp(Number(body.faultRate), 0, 5); }
    if (body.noise !== undefined) { this.tun.noise = clamp(Number(body.noise), 0, 5); }
    const modes = {};
    for (const [code, mode] of Object.entries(body.modes || {})) {
      if (!loaded.plant.machines.some(m => m.code === code)) { throw httpError(400, 'modes: unknown machine ' + code); }
      if (mode !== 'autonomous' && mode !== 'mesDriven') { throw httpError(400, 'modes.' + code + ': must be autonomous or mesDriven'); }
      modes[code] = mode;
    }
    const startMs = resumeAt ?? Date.now();
    /* seqs: time-based for a fresh apply; persisted (+ margin after a crash) when resuming (machine.mjs) */
    const engine = new Engine(loaded.plant, {
      seed, startMs, profile: loaded.profile, faultRate: this.tun.faultRate, noise: this.tun.noise, modes,
      autoMes: this.autoMes, keepRings: true, resumeSeqs: resumeSeqs || null, wallNow: () => Date.now()
    });
    const prev = { engine: this.engine, loaded: this.loaded, sel: this.sel, target: this.target };
    const sel = { type: loaded.plant.plantType, size, seed, appliedAt: appliedAt || iso(Date.now()), startSimTime: iso(engine.startMs), modes };
    this.engine = engine; this.loaded = loaded; this.sel = sel; this.target = engine.now;
    /* core tags and the OPC UA address space first: if they cannot be built, the previous plant stays active */
    try { this.hooks.onApply?.(engine, prev.engine); }
    catch (e) {
      Object.assign(this, { engine: prev.engine, loaded: prev.loaded, sel: prev.sel, target: prev.target });
      if (prev.engine) { try { this.hooks.onApply?.(prev.engine, engine); } catch { /* leave it */ } }
      throw httpError(e.status || 500, 'plant apply failed: ' + e.message);
    }
    this._wire(engine);
    if (prev.engine) { prev.engine.listeners = { event: [], fact: [], command: [], truth: [], warn: [] }; }
    this.persist();
    this.emit('plant', { type: sel.type, size, seed });   /* sent once the swap has completed */
    return { type: sel.type, size, seed, counts: loaded.plant.counts };
  }

  sameSelection(type, size, seed) { return this.sel && this.sel.type === type && this.sel.size === size && String(this.sel.seed) === String(seed); }

  _wire(engine) {
    engine.on('event', (m, rec) => this.emit('event', rec));
    engine.on('fact', (m, rec) => this.emit('fact', rec));
    engine.on('command', (m, rec) => { this.emit('command', rec); this.ilp.push(commandLine(m, rec, Date.now())); });
    engine.on('truth', row => this.ilp.push(truthLine(row, 'live')));
    engine.on('warn', msg => this.log('[engine] ' + msg));
  }

  persist(clean = false) {
    this.lastPersist = Date.now();
    if (!this.stateFile) { return; }
    const e = this.engine;
    const seqs = e ? Object.fromEntries(Object.entries(e.seqs()).map(([k, v]) => [k, { ...v, clean }])) : null;
    writeState(this.stateFile, this.sel ? {
      type: this.sel.type, size: this.sel.size, seed: this.sel.seed, appliedAt: this.sel.appliedAt, startSimTime: this.sel.startSimTime,
      timeFactor: this.timeFactor, paused: this.paused, faultRate: this.tun.faultRate, noise: this.tun.noise,
      modes: e ? Object.fromEntries(e.machines.map(m => [m.code, m.mode])) : {},
      simTime: e ? e.now : null, seqs
    } : { timeFactor: this.timeFactor, paused: this.paused, faultRate: this.tun.faultRate, noise: this.tun.noise });
  }

  /* ── tunables ── */
  params() { return { timeFactor: this.timeFactor, paused: this.paused, faultRate: this.tun.faultRate, noise: this.tun.noise }; }
  setParams(p = {}) {
    if (p.timeFactor !== undefined) { this.clock.setTimeFactor(clamp(Number(p.timeFactor) || 0.1, 0.1, 600)); }
    if (p.paused !== undefined) { this.clock.setPaused(!!p.paused); }
    if (p.faultRate !== undefined) { this.tun.faultRate = clamp(Number(p.faultRate) || 0, 0, 5); }
    if (p.noise !== undefined) { this.tun.noise = clamp(Number(p.noise) || 0, 0, 5); }
    if (this.engine) { this.engine.tun.faultRate = this.tun.faultRate; this.engine.tun.noise = this.tun.noise; }
    this.persist();
    return this.params();
  }

  /* ── views ── */
  health() {
    const elapsed = (Date.now() - this.tickWallStart) / 1000;
    return {
      ok: true, service: 'plant-sim', opcuaEndpoint: this.hooks.endpointUrl ? this.hooks.endpointUrl() : null,
      plant: this.sel ? { type: this.sel.type, size: this.sel.size, seed: this.sel.seed } : null,
      simTime: iso(this.simNow()), timeFactor: this.timeFactor, paused: this.paused,
      lagMs: Math.round(this.lagMs), engineCpuPct: elapsed > 0 ? Math.round(this.tickCpuMs / 10 / elapsed * 10) / 10 : 0,
      questdb: this.ilp.status()
    };
  }

  requireEngine() { if (!this.engine) { throw httpError(409, 'no active plant (POST /plant first)'); } return this.engine; }

  plantView() {
    if (!this.engine) { return null; }
    const pv = previewOf(this.engine.plant);
    return { type: this.sel.type, size: this.sel.size, seed: this.sel.seed, appliedAt: this.sel.appliedAt, startSimTime: this.sel.startSimTime, counts: pv.counts, enterprise: pv.enterprise, site: pv.site, nodes: pv.nodes, machines: pv.machines.map(m => ({ ...m, mode: this.engine.machineByCode.get(m.code).mode })) };
  }

  /* GET /state and the SSE `state` event (exactly the same body) */
  state() {
    const e = this.engine;
    return {
      plant: this.sel ? { type: this.sel.type, size: this.sel.size, seed: this.sel.seed } : null,
      simTime: iso(this.simNow()), timeFactor: this.timeFactor, paused: this.paused,
      machines: e ? e.machines.map(m => m.summary()) : []
    };
  }

  machine(code) {
    const e = this.requireEngine();
    const m = e.machineByCode.get(code);
    if (!m) { throw httpError(404, 'unknown machine ' + code); }
    const signals = [];
    for (let i = 0; i < e.tags.length; i++) {
      const t = e.tags[i];
      if (t.workunit !== code) { continue; }
      const ring = t.signal === 'Events/Ring' || t.signal === 'PLC/Facts/Ring';
      signals.push({ path: t.path, name: t.signal, module: t.module, value: ring ? undefined : e.val[i], quality: e.q[i] >>> 0, qualityName: (e.q[i] >>> 0) === 0 ? 'Good' : ((e.q[i] >>> 30) === 1 ? 'Uncertain' : 'Bad'), unit: t.unit, class: t.class, sourceTimestamp: iso(e.ts[i] || e.startMs) });
    }
    return { ...m.summary(), signals, events: m.eventHist.slice(-50), facts: m.factHist.slice(-20), commands: m.cmdHist.slice(-20) };
  }

  tree(withTags = true) {
    const e = this.requireEngine();
    const p = e.plant;
    const byCode = new Map();
    const roots = [];
    for (const n of p.nodes) {
      const x = { code: n.code, key: n.key, level: n.level, name: n.name, status: n.status, path: n.path, children: [] };
      byCode.set(n.path, x);
      const parent = byCode.get(n.pathParts.slice(0, -1).join('/'));
      (parent ? parent.children : roots).push(x);
    }
    if (withTags) {
      for (let i = 0; i < e.tags.length; i++) {
        const t = e.tags[i];
        const owner = byCode.get(t.path.slice(0, t.path.length - t.signal.length - 1));
        if (!owner) { continue; }
        const ring = t.signal === 'Events/Ring' || t.signal === 'PLC/Facts/Ring';
        (owner.tags || (owner.tags = [])).push({ name: t.signal, path: t.path, nodeId: t.nodeId, dataType: t.dataType, unit: t.unit, class: t.class, value: ring ? undefined : e.val[i], quality: e.q[i] >>> 0 });
      }
    }
    return { enterprise: p.enterprise, site: p.site, nodes: roots };
  }

  records(kind, { machine, sinceSeq, limit }) {
    const e = this.requireEngine();
    const lim = clamp(Number(limit) || (kind === 'commands' ? 50 : 200), 1, 2000);
    const since = sinceSeq !== undefined && sinceSeq !== '' ? Number(sinceSeq) : null;
    const ms = machine ? [e.machineByCode.get(machine)] : e.machines;
    if (machine && !ms[0]) { throw httpError(404, 'unknown machine ' + machine); }
    const field = kind === 'events' ? 'eventHist' : (kind === 'facts' ? 'factHist' : 'cmdHist');
    let out = [];
    for (const m of ms) {
      let list = m[field];
      if (since !== null && kind !== 'commands') { list = list.filter(r => r.seq > since); }
      out.push(...list);   /* every record carries workUnit */
    }
    if (ms.length > 1) { out.sort((a, b) => (a._t ?? Date.parse(a.occurredAt || a.receivedAt)) - (b._t ?? Date.parse(b.occurredAt || b.receivedAt))); }
    if (since !== null && kind !== 'commands') { return out.slice(0, lim); }
    return out.slice(-lim);
  }

  /* ── SSE ── */
  subscribe(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(type, data) { for (const fn of this.listeners) { try { fn(type, data); } catch { /* a dead client */ } } }

  /* ── backfill jobs ── */
  startBackfill(body = {}) {
    const e = this.requireEngine();
    if (!this.qdbHttp) { throw httpError(409, 'QDB_HTTP is not configured'); }
    for (const j of this.jobs.values()) { if (j.status === 'running') { throw httpError(409, 'backfill ' + j.jobId + ' is still running'); } }
    const to = body.to ? Date.parse(body.to) : e.startMs;
    const days = body.days !== undefined ? Number(body.days) : 7;
    const from = body.from ? Date.parse(body.from) : to - days * 86400000;
    if (!Number.isFinite(from) || !Number.isFinite(to) || !(to > from)) { throw httpError(400, 'need from < to (ISO times) or days > 0'); }
    if (to - from > 400 * 86400000) { throw httpError(400, 'backfill window over 400 days'); }
    const jobId = randomUUID();
    const job = { jobId, status: 'running', simFrom: iso(from), simTo: iso(to), simCursor: iso(from), progress: 0, rows: {}, rowsPerSec: 0, startedAt: iso(Date.now()) };
    this.jobs.set(jobId, job);
    const w = new Worker(new URL('./backfill-worker.mjs', import.meta.url), {
      workerData: {
        plantRoot: this.root, type: this.sel.type, size: this.sel.size, seed: this.sel.seed,
        faultRate: this.tun.faultRate, noise: this.tun.noise, modes: Object.fromEntries(e.machines.map(m => [m.code, m.mode])),
        from, to, truth: body.truth !== false, chunkHours: body.chunkHours ?? 6, qdb: this.qdbHttp, scenarios: Array.isArray(body.scenarios) ? body.scenarios : []
      }
    });
    w.on('message', msg => { Object.assign(job, msg.status, { jobId }); if (msg.type === 'done') { job.finishedAt = iso(Date.now()); this.log('[backfill] ' + jobId + ' ' + job.status + ': ' + JSON.stringify(job.rows) + ' at ' + job.rowsPerSec + ' rows/s, ' + job.simDaysPerWallMin + ' sim-days/min' + (job.error ? ' error ' + job.error : '')); } });
    w.on('error', err => { job.status = 'failed'; job.error = err.message; });
    w.on('exit', code => { if (job.status === 'running') { job.status = 'failed'; job.error = 'worker exited ' + code; } });
    return { jobId };
  }

  job(id) {
    const j = this.jobs.get(id);
    if (!j) { throw httpError(404, 'unknown backfill job ' + id); }
    return j;
  }

  async shutdown() {
    if (this.ddlTimer) { clearTimeout(this.ddlTimer); }
    this.persist(true);
    await this.ilp.flush();
    this.ilp.close();
  }
}

export { seqBaseFor };
