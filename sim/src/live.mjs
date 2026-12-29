/*
 * live.mjs — the live simulator: one active plant, a wall-clock-driven sim clock, the OPC UA
 * address space, persistence, live ILP (sim_truth, plc_command) and backfill jobs.
 *
 * Clock: simNow = anchorSim + (wallNow − anchorWall) × timeFactor while not paused; changing the
 * factor or pausing re-anchors. A 50 ms timer steps the engine up to simNow (bounded per tick, so a
 * slow host lags instead of freezing; the lag is reported in /health).
 */
import { Worker } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import { Engine } from './engine.mjs';
import { loadPlant, plantProblems, previewOf, readState, writeState } from './plant.mjs';
import { IlpQueue, truthLine, commandLine } from './ilp.mjs';
import { ScanTiming } from './irregular.mjs';
import { iso } from './util.mjs';
import { applyDdl } from './backfill.mjs';

const MAX_JOBS = 20;   /* finished backfill jobs kept for GET /backfill/:jobId */
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const httpError = (status, msg) => Object.assign(new Error(msg), { status });

/* the tunables given in a request body as numbers, clamped to their range; absent or null = not given, not a number = 400 */
const TUNABLES = [['timeFactor', 0.1, 600], ['faultRate', 0, 5], ['noise', 0, 5], ['irregularity', 0, 2]];
function tunablesOf(body) {
  const tun = {};
  for (const [k, min, max] of TUNABLES) {
    if (body[k] === undefined || body[k] === null) { continue; }
    if (body[k] === '' || !Number.isFinite(Number(body[k]))) { throw httpError(400, k + ' must be a number from ' + min + ' to ' + max); }
    tun[k] = clamp(Number(body[k]), min, max);
  }
  return tun;
}

export class LiveSim {
  constructor({ plantRoot, stateFile, opcua = null, qdbHttp = null, defaults = {}, autoMes = false, log = console.log, tickMs = 50 }) {
    this.root = plantRoot;
    this.stateFile = stateFile;
    this.opcua = opcua;
    this.qdbHttp = qdbHttp || null;
    this.defaults = defaults;
    this.autoMes = autoMes;
    this.log = log;
    this.tickMs = tickMs;
    this.engine = null;
    this.plantError = null;          /* why the last plant is not running (tick, startup) */
    this.unresumed = null;           /* the saved selection that could not be resumed: kept, so a corrected plant resumes */
    this.loaded = null;
    this.sel = null;                 /* {type, size, seed, appliedAt, startSimTime} */
    this.tun = { timeFactor: clamp(Number(defaults.timeFactor) || 1, 0.1, 600), paused: false, faultRate: 1, noise: 1, irregularity: 1 };
    this.anchorWall = Date.now(); this.anchorSim = Date.now();
    this.lagMs = 0;
    this.listeners = new Set();     /* SSE subscribers: fn(type, data) */
    this.ilp = new IlpQueue(this.qdbHttp, { log });
    /* E3: no live write before contracts/questdb.sql is applied (see ensureDdl) */
    if (this.qdbHttp) { this.ilp.ready = false; }
    this.ddlRetryMs = 5000;
    this.ddlTimer = null;
    this.jobs = new Map();
    this.worker = null;              /* the running backfill */
    this.lastPersist = 0;
    this.timer = null;
    this.tickCpuMs = 0; this.tickWallStart = Date.now();
  }

  /* ── clock ── */
  simNow() { return this.tun.paused ? this.anchorSim : this.anchorSim + (Date.now() - this.anchorWall) * this.tun.timeFactor; }
  reanchor(simMs = this.simNow()) { this.anchorSim = simMs; this.anchorWall = Date.now(); }

  start() {
    this.timer = setInterval(() => this.tick(), this.tickMs);
    this.ensureDdl();
  }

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

  /* a plant that breaks the engine is stopped, never the process: the dashboard and the simulators run in it too.
     health().plantError says why, until a plant is started. */
  tick() {
    if (!this.engine) { return; }
    try { this._tick(); }
    catch (e) {
      const { type, size } = this.sel;
      this.plantError = 'Plant ' + type + ' (size ' + size + ') was stopped: the engine failed on it (' + e.message + ').' + (this.loaded.profile._custom ? ' Correct it and start it again.' : '');
      this.log('[sim] ' + this.plantError + '\n' + e.stack);
      this._unwire();
      this.engine = null; this.loaded = null; this.sel = null; this.lagMs = 0;
      try { this.opcua?.clear(); } catch (x) { this.log('[opcua] could not clear the address space: ' + x.message); }
      this.persist();
      this.emit('plant', { type: null, size: null, seed: null });
    }
  }

  _tick() {
    const c0 = performance.now();
    const target = this.simNow();
    /* bounded catch-up: at most ~40 ms of stepping per tick */
    const e = this.engine;
    let steps = 0;
    while (e.now + e.stepMs + this.scan.lateBy(e.now, e.stepMs) <= target) {   /* values never reach a gateway on the dot */
      e.step(); steps++;
      if ((steps & 63) === 0 && performance.now() - c0 > 40) { break; }
    }
    this.lagMs = Math.max(0, target - e.now);
    if (this.lagMs > 60000 * Math.max(1, this.tun.timeFactor)) {
      /* hopelessly behind (host suspended): skip ahead to the wall clock rather than replay hours */
      e.skipTo(Date.now());
      this.log('[sim] engine was ' + Math.round(this.lagMs / 1000) + ' sim-s behind (computer asleep or overloaded); continuing at ' + iso(e.now));
      this.reanchor(e.now);
      this.lagMs = 0;
    }
    this.tickCpuMs += performance.now() - c0;
    if (Date.now() - this.lastPersist > 5000) { this.persist(); }
  }

  /* ── plant selection ── */
  async startup() {
    for (const p of plantProblems(this.root)) { this.log('[sim] cannot be used: ' + (p.file ? p.file + ': ' : '') + p.message); }
    const st = readState(this.stateFile);
    const d = this.defaults;
    if (st && st.type) {
      Object.assign(this.tun, { timeFactor: clamp(Number(st.timeFactor) || 1, 0.1, 600), paused: !!st.paused, faultRate: clamp(Number(st.faultRate ?? 1), 0, 5), noise: clamp(Number(st.noise ?? 1), 0, 5), irregularity: clamp(Number(st.irregularity ?? 1), 0, 2) });
      try {
        const resumeAt = Math.max(Date.now(), (st.simTime || 0) + 1000);
        await this.apply({ type: st.type, size: st.size, seed: st.seed, modes: st.modes || {} }, { resumeAt, resumeSeqs: st.seqs || null, appliedAt: st.appliedAt });
        this.log('[sim] resumed ' + st.type + '/' + st.size + ' seed ' + st.seed + ' from ' + this.stateFile);
        return;
      } catch (e) { this.unresumed = st; this.plantError = 'Not resumed: ' + e.message; this.log('[sim] ' + this.plantError); }
    }
    if (d.type) {
      try { await this.apply({ type: d.type, size: d.size || 'S', seed: d.seed ?? 1, timeFactor: d.timeFactor }); this.log('[sim] started default plant ' + d.type + '/' + (d.size || 'S')); }
      catch (e) { this.log('[sim] default plant ' + d.type + ' not available (' + e.message + '); waiting for POST /plant'); }
    } else { this.log('[sim] no plant selected; waiting for POST /plant'); }
  }

  async apply(body, { resumeAt = null, resumeSeqs = null, appliedAt = null } = {}) {
    if (!body || !body.type) { throw httpError(400, 'type is required'); }
    const size = body.size || 'M';
    const seed = body.seed ?? Math.floor(Math.random() * 1e9);
    const loaded = loadPlant(this.root, String(body.type), size);
    /* everything is checked before anything changes */
    const tun = { ...this.tun, ...tunablesOf(body) };
    const modes = {};
    for (const [code, mode] of Object.entries(body.modes || {})) {
      if (!loaded.plant.machines.some(m => m.code === code)) { throw httpError(400, 'modes: unknown machine ' + code); }
      if (mode !== 'autonomous' && mode !== 'mesDriven') { throw httpError(400, 'modes.' + code + ': must be autonomous or mesDriven'); }
      modes[code] = mode;
    }
    const startMs = resumeAt ?? Date.now();
    /* seqs: time-based for a fresh apply; persisted (+ margin after a crash) when resuming (machine.mjs) */
    let engine;
    try {
      engine = new Engine(loaded.plant, {
        seed, startMs, profile: loaded.profile, faultRate: tun.faultRate, noise: tun.noise, irregularity: tun.irregularity, modes,
        autoMes: this.autoMes, keepRings: true, resumeSeqs: resumeSeqs || null, wallNow: () => Date.now()
      });
    } catch (e) { throw httpError(400, 'plant ' + body.type + ' cannot be used: the engine failed on it (' + e.message + ')'); }
    /* address space first: if it cannot be built, the previous plant stays active and served */
    if (this.opcua) {
      try { this.opcua.build(engine); }
      catch (e) {
        if (this.engine) { try { this.opcua.build(this.engine); } catch { /* leave it empty */ } }
        throw httpError(500, 'OPC UA address space build failed: ' + e.message);
      }
    }
    Object.assign(this.tun, tun);
    this._wire(engine);
    this._unwire();
    this.engine = engine;
    this.scan = new ScanTiming(engine.rng.fork('live'), () => this.tun.irregularity);
    this.plantError = this.unresumed = null;
    this.loaded = loaded;
    this.sel = { type: loaded.plant.plantType, size, seed, appliedAt: appliedAt || iso(Date.now()), startSimTime: iso(engine.startMs), modes };
    this.reanchor(engine.now);
    this.persist();
    this.emit('plant', { type: this.sel.type, size, seed });   /* sent once the swap has completed */
    return { type: this.sel.type, size, seed, counts: loaded.plant.counts };
  }

  _wire(engine) {
    engine.on('event', (m, rec) => this.emit('event', rec));
    engine.on('fact', (m, rec) => this.emit('fact', rec));
    engine.on('command', (m, rec) => { this.emit('command', rec); this.ilp.push(commandLine(m, rec, Date.now())); });
    engine.on('truth', row => this.ilp.push(truthLine(row, 'live')));
    engine.on('warn', msg => this.log('[engine] ' + msg));
  }

  _unwire() { if (this.engine) { this.engine.listeners = { event: [], fact: [], command: [], truth: [], warn: [] }; } }

  persist(clean = false) {
    this.lastPersist = Date.now();
    if (!this.stateFile) { return; }
    const e = this.engine;
    const seqs = e ? Object.fromEntries(Object.entries(e.seqs()).map(([k, v]) => [k, { ...v, clean }])) : null;
    writeState(this.stateFile, this.sel ? {
      type: this.sel.type, size: this.sel.size, seed: this.sel.seed, appliedAt: this.sel.appliedAt, startSimTime: this.sel.startSimTime,
      timeFactor: this.tun.timeFactor, paused: this.tun.paused, faultRate: this.tun.faultRate, noise: this.tun.noise, irregularity: this.tun.irregularity,
      modes: e ? Object.fromEntries(e.machines.map(m => [m.code, m.mode])) : {},
      simTime: e ? e.now : null, seqs
    } : { ...this.unresumed, timeFactor: this.tun.timeFactor, paused: this.tun.paused, faultRate: this.tun.faultRate, noise: this.tun.noise, irregularity: this.tun.irregularity });
  }

  /* ── tunables ── */
  params() { return { ...this.tun }; }
  setParams(p = {}) {
    const tun = tunablesOf(p);   /* before anything changes */
    const now = this.simNow();
    Object.assign(this.tun, tun);
    if (p.paused !== undefined) { this.tun.paused = !!p.paused; }
    this.reanchor(now);
    if (this.engine) { const { faultRate, noise, irregularity } = this.tun; Object.assign(this.engine.tun, { faultRate, noise, irregularity }); }
    this.persist();
    return this.params();
  }

  /* ── views ── */
  health() {
    const elapsed = (Date.now() - this.tickWallStart) / 1000;
    /* measured now: a step that fails leaves lagMs as it was */
    const lagMs = this.engine ? Math.max(0, this.simNow() - this.engine.now) : 0;
    return {
      ok: lagMs <= 60000 * Math.max(1, this.tun.timeFactor), service: 'plant-sim', opcuaEndpoint: this.opcua ? this.opcua.endpointUrl : null,
      plant: this.sel ? { type: this.sel.type, size: this.sel.size, seed: this.sel.seed } : null,
      simTime: iso(this.engine ? this.engine.now : this.simNow()), timeFactor: this.tun.timeFactor, paused: this.tun.paused,
      lagMs: Math.round(lagMs), engineCpuPct: elapsed > 0 ? Math.round(this.tickCpuMs / 10 / elapsed * 10) / 10 : 0,
      questdb: this.ilp.status(), ...(this.plantError ? { plantError: this.plantError } : {})
    };
  }

  /* GET /opcua: sessions, subscriptions, monitored items, address-space sync stats, rejected writes (contracts/control-api.md) */
  opcuaStatus() { return this.opcua ? this.opcua.status() : null; }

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
      simTime: iso(e ? e.now : this.simNow()), timeFactor: this.tun.timeFactor, paused: this.tun.paused,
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
    /* keep the last finished jobs only (Map order: oldest first) */
    for (const id of [...this.jobs.keys()].slice(0, -MAX_JOBS)) { this.jobs.delete(id); }
    const jobId = randomUUID();
    const job = { jobId, status: 'running', simFrom: iso(from), simTo: iso(to), simCursor: iso(from), progress: 0, rows: {}, rowsPerSec: 0, startedAt: iso(Date.now()) };
    this.jobs.set(jobId, job);
    const w = new Worker(new URL('./backfill-worker.mjs', import.meta.url), {
      workerData: {
        plantRoot: this.root, type: this.sel.type, size: this.sel.size, seed: this.sel.seed,
        faultRate: this.tun.faultRate, noise: this.tun.noise, irregularity: this.tun.irregularity, modes: Object.fromEntries(e.machines.map(m => [m.code, m.mode])),
        from, to, truth: body.truth !== false, chunkHours: body.chunkHours ?? 6, qdb: this.qdbHttp, scenarios: Array.isArray(body.scenarios) ? body.scenarios : []
      }
    });
    this.worker = w;
    w.on('message', msg => { Object.assign(job, msg.status, { jobId }); if (msg.type === 'done') { job.finishedAt = iso(Date.now()); this.log('[backfill] ' + jobId + ' ' + job.status + ': ' + JSON.stringify(job.rows) + ' at ' + job.rowsPerSec + ' rows/s, ' + job.simDaysPerWallMin + ' sim-days/min' + (job.error ? ' error ' + job.error : '')); } });
    w.on('error', err => { job.status = 'failed'; job.error = err.message; });
    w.on('exit', code => { this.worker = null; if (job.status === 'running') { job.status = 'failed'; job.error = 'worker exited ' + code; } });
    return { jobId };
  }

  job(id) {
    const j = this.jobs.get(id);
    if (!j) { throw httpError(404, 'unknown backfill job ' + id); }
    return j;
  }

  async shutdown() {
    if (this.timer) { clearInterval(this.timer); }
    if (this.ddlTimer) { clearTimeout(this.ddlTimer); }
    this.persist(true);
    if (this.worker) { await this.worker.terminate(); }
    await this.ilp.flush();
    this.ilp.close();
  }
}
