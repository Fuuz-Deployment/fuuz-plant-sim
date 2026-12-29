/*
 * live.ts — the live simulator: one active plant, the sim clock, persistence, live ILP (sim_truth,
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
import { extname } from 'node:path';
import { Engine, seqBaseFor } from './engine.ts';
import { loadPlant, previewOf, readState, writeState } from './plant.ts';
import { IlpQueue, truthLine, commandLine } from './ilp.ts';
import { iso } from './util.ts';
import { ScanTiming } from '@fuuz-sims/sdk';
import { applyDdl } from './backfill.ts';
import type { BackfillStatus } from './backfill.ts';
import type { LoadedPlant } from './plant.ts';
import type { Machine } from './machine.ts';
import { decodePlantState } from '../schemas.ts';
import type { Body, ResumeSeqs } from '../schemas.ts';
import { httpError, messageOf, statusOf } from './types.ts';

const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));
/* the tunables a request body gives, clamped to their range; one that is not a number is refused */
const TUNABLES = [['timeFactor', 0.1, 600], ['faultRate', 0, 5], ['noise', 0, 5]] as const;
function tunablesOf(body: { timeFactor?: unknown; faultRate?: unknown; noise?: unknown }): { timeFactor?: number; faultRate?: number; noise?: number } {
  const tun: ReturnType<typeof tunablesOf> = {};
  for (const [k, min, max] of TUNABLES) {
    const x = body[k];
    if (x === undefined || x === null) { continue; }
    if (x === '' || !Number.isFinite(Number(x))) { throw httpError(400, `${k} must be a number from ${min} to ${max}`); }
    tun[k] = clamp(Number(x), min, max);
  }
  return tun;
}

/* the sim clock and how evenly it runs: the core's device.timeFactor / run / irregularity (bridge.ts), or ownClock() */
export interface Clock { irregularity(): number; timeFactor(): number; setTimeFactor(x: number): void; paused(): boolean; setPaused(b: boolean): void }
export interface LiveHooks { onApply?: (engine: Engine, prev: Engine | null) => void; endpointUrl?: () => string | null }
/* the plant the core config asks for (and the first-boot defaults) */
export interface Selection { type?: string; size?: string; seed?: unknown; timeFactor?: unknown }
export interface LiveOptions {
  plantRoot: string; stateFile: string | null; qdbHttp?: string | null; defaults?: Selection; autoMes?: boolean;
  log?: (...a: unknown[]) => void; clock?: Clock | null; hooks?: LiveHooks;
}
interface Sel { type: string; size: string; seed: unknown; appliedAt: string; startSimTime: string; modes: Record<string, string> }
type Job = Partial<BackfillStatus> & { jobId: string; status: string; startedAt: string; finishedAt?: string };
type PlantBody = Body<'plant'> & { modes?: unknown };

/* a stand-alone clock (tests, or a LiveSim without the core) */
export function ownClock(timeFactor: unknown = 1): Clock {
  const c = { tf: clamp(Number(timeFactor) || 1, 0.1, 600), p: false };
  return { irregularity: () => 0, timeFactor: () => c.tf, setTimeFactor: x => { c.tf = x; }, paused: () => c.p, setPaused: b => { c.p = !!b; } };
}

export class LiveSim {
  root: string;
  stateFile: string | null;
  qdbHttp: string | null;
  defaults: Selection;
  autoMes: boolean;
  log: (...a: unknown[]) => void;
  clock: Clock;
  hooks: LiveHooks;
  engine: Engine | null;
  scan: ScanTiming | null = null;
  loaded: LoadedPlant | null;
  sel: Sel | null;
  tun: { faultRate: number; noise: number };
  target: number;
  lagMs: number;
  listeners: Set<(type: string, data: unknown) => void>;
  ilp: IlpQueue;
  ddlRetryMs: number;
  ddlTimer: NodeJS.Timeout | null;
  jobs: Map<string, Job>;
  lastPersist: number;
  tickCpuMs: number; tickWallStart: number;
  constructor({ plantRoot, stateFile, qdbHttp = null, defaults = {}, autoMes = false, log = console.log, clock = null, hooks = {} }: LiveOptions) {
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
  get timeFactor(): number { return this.clock.timeFactor(); }
  get paused(): boolean { return this.clock.paused(); }
  simNow(): number { return this.engine ? this.engine.now : this.target; }

  start(): void { this.ensureDdl(); }

  /* Apply contracts/questdb.sql (idempotent) before the first live ILP write, retrying until QuestDB
     answers. Until then sim_truth / plc_command rows wait in the bounded queue. */
  async ensureDdl(): Promise<boolean> {
    if (!this.qdbHttp || this.ilp.ready) { return true; }
    try {
      const n = await applyDdl(this.qdbHttp);
      this.ilp.ready = true;
      this.log('[ilp] QuestDB DDL applied (' + n + ' statements); live sim_truth / plc_command writes enabled');
      this.ilp.flush();
      return true;
    } catch (e) {
      this.log('[ilp] QuestDB DDL not applied yet (' + ((e as { cause?: { code?: string } }).cause?.code || messageOf(e)) + '); retry in ' + this.ddlRetryMs + ' ms');
      this.ddlTimer = setTimeout(() => this.ensureDdl(), this.ddlRetryMs);
      if (this.ddlTimer.unref) { this.ddlTimer.unref(); }
      return false;
    }
  }

  /* step the engine by dtMs of simulated time (called by the core's model tick) */
  advance(dtMs: number): number {
    if (!this.engine) { return 0; }
    const c0 = performance.now();
    this.target += Math.max(0, dtMs);
    /* bounded catch-up: at most ~40 ms of stepping per call */
    const e = this.engine;
    let steps = 0;
    e.tun.irregularity = this.clock.irregularity();
    while (e.now + e.stepMs + this.scan!.lateBy(e.now, e.stepMs) <= this.target) {   /* values never reach a gateway on the dot */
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
  async startup(desired: Selection | null = null): Promise<void> {
    const st = decodePlantState(readState(this.stateFile));
    const d = desired || this.defaults;
    if (st && st.type && d && d.type && st.type === d.type && (st.size || 'M') === (d.size || 'S') && String(st.seed) === String(d.seed ?? 1)) {
      Object.assign(this.tun, { faultRate: clamp(Number(st.faultRate ?? 1), 0, 5), noise: clamp(Number(st.noise ?? 1), 0, 5) });
      try {
        const resumeAt = Math.max(Date.now(), (st.simTime || 0) + 1000);
        await this.apply({ type: st.type, size: st.size, seed: st.seed, modes: st.modes || {} }, { resumeAt, resumeSeqs: st.seqs || null, appliedAt: st.appliedAt ?? null });
        this.log('[sim] resumed ' + st.type + '/' + st.size + ' seed ' + st.seed + ' from ' + this.stateFile);
        return;
      } catch (e) { this.log('[sim] could not resume ' + st.type + ': ' + messageOf(e)); }
    }
    if (d && d.type) {
      try { await this.apply({ type: d.type, size: d.size || 'S', seed: d.seed ?? 1 }); this.log('[sim] started plant ' + d.type + '/' + (d.size || 'S') + ' seed ' + (d.seed ?? 1)); }
      catch (e) { this.log('[sim] plant ' + d.type + ' not available (' + messageOf(e) + '); waiting for POST /plant'); }
    } else { this.log('[sim] no plant selected; waiting for POST /plant'); }
  }

  /* POST /plant (decoded by schemas.ts), a resume or the core's selection */
  async apply(body: PlantBody | null | undefined, { resumeAt = null, resumeSeqs = null, appliedAt = null }: { resumeAt?: number | null; resumeSeqs?: ResumeSeqs | null; appliedAt?: string | null } = {}) {
    if (!body || !body.type) { throw httpError(400, 'type is required'); }
    const size = (body.size || 'M') as string;
    const seed = body.seed ?? Math.floor(Math.random() * 1e9);
    const loaded = loadPlant(this.root, String(body.type), size);
    const { faultRate = this.tun.faultRate, noise = this.tun.noise } = tunablesOf({ faultRate: body.faultRate, noise: body.noise });
    const modes: Record<string, string> = {};
    for (const [code, mode] of Object.entries((body.modes || {}) as Record<string, unknown>)) {
      if (!loaded.plant.machines.some(m => m.code === code)) { throw httpError(400, 'modes: unknown machine ' + code); }
      if (mode !== 'autonomous' && mode !== 'mesDriven') { throw httpError(400, 'modes.' + code + ': must be autonomous or mesDriven'); }
      modes[code] = mode;
    }
    this.tun = { faultRate, noise };   /* once the whole body is checked */
    const startMs = resumeAt ?? Date.now();
    /* seqs: time-based for a fresh apply; persisted (+ margin after a crash) when resuming (machine.ts) */
    const engine = new Engine(loaded.plant, {
      seed, startMs, profile: loaded.profile, faultRate: this.tun.faultRate, noise: this.tun.noise, irregularity: this.clock.irregularity(), modes,
      autoMes: this.autoMes, keepRings: true, resumeSeqs: resumeSeqs || null, wallNow: () => Date.now()
    });
    const prev = { engine: this.engine, loaded: this.loaded, sel: this.sel, target: this.target };
    const sel: Sel = { type: loaded.plant.plantType, size, seed, appliedAt: appliedAt || iso(Date.now()), startSimTime: iso(engine.startMs), modes };
    this.engine = engine; this.loaded = loaded; this.sel = sel; this.target = engine.now;
    this.scan = new ScanTiming(engine.rng.fork('live'), () => this.clock.irregularity());
    /* core tags and the OPC UA address space first: if they cannot be built, the previous plant stays active */
    try { this.hooks.onApply?.(engine, prev.engine); }
    catch (e) {
      Object.assign(this, { engine: prev.engine, loaded: prev.loaded, sel: prev.sel, target: prev.target });
      if (prev.engine) { try { this.hooks.onApply?.(prev.engine, engine); } catch { /* leave it */ } }
      throw httpError(statusOf(e) || 500, 'plant apply failed: ' + messageOf(e));
    }
    this._wire(engine);
    if (prev.engine) { prev.engine.listeners = { event: [], fact: [], command: [], truth: [], warn: [] }; }
    this.persist();
    this.emit('plant', { type: sel.type, size, seed });   /* sent once the swap has completed */
    return { type: sel.type, size, seed, counts: loaded.plant.counts };
  }

  sameSelection(type: string, size: string, seed: unknown): boolean { return !!this.sel && this.sel.type === type && this.sel.size === size && String(this.sel.seed) === String(seed); }

  _wire(engine: Engine): void {
    engine.on('event', (m, rec) => this.emit('event', rec));
    engine.on('fact', (m, rec) => this.emit('fact', rec));
    engine.on('command', (m, rec) => { this.emit('command', rec); this.ilp.push(commandLine(m, rec, Date.now())); });
    engine.on('truth', row => this.ilp.push(truthLine(row, 'live')));
    engine.on('warn', msg => this.log('[engine] ' + msg));
  }

  persist(clean = false): void {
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
  setParams(p: Body<'params'> = {}) {
    const { timeFactor, ...tun } = tunablesOf(p);
    if (timeFactor !== undefined) { this.clock.setTimeFactor(timeFactor); }
    if (p.paused !== undefined) { this.clock.setPaused(!!p.paused); }
    Object.assign(this.tun, tun);
    if (this.engine) { this.engine.tun.faultRate = this.tun.faultRate; this.engine.tun.noise = this.tun.noise; }
    this.persist();
    return this.params();
  }

  /* ── views ── */
  health() {
    const elapsed = (Date.now() - this.tickWallStart) / 1000;
    /* measured now: a step that fails leaves lagMs as it was */
    const lagMs = this.engine ? Math.max(0, this.target - this.engine.now) : 0;
    return {
      ok: lagMs <= 60000 * Math.max(1, this.timeFactor), service: 'plant-sim', opcuaEndpoint: this.hooks.endpointUrl ? this.hooks.endpointUrl() : null,
      plant: this.sel ? { type: this.sel.type, size: this.sel.size, seed: this.sel.seed } : null,
      simTime: iso(this.simNow()), timeFactor: this.timeFactor, paused: this.paused,
      lagMs: Math.round(lagMs), engineCpuPct: elapsed > 0 ? Math.round(this.tickCpuMs / 10 / elapsed * 10) / 10 : 0,
      questdb: this.ilp.status()
    };
  }

  requireEngine(): Engine { if (!this.engine) { throw httpError(409, 'no active plant (POST /plant first)'); } return this.engine; }

  plantView() {
    const e = this.engine;
    if (!e) { return null; }
    const sel = this.sel!;
    const pv = previewOf(e.plant);
    return { type: sel.type, size: sel.size, seed: sel.seed, appliedAt: sel.appliedAt, startSimTime: sel.startSimTime, counts: pv.counts, enterprise: pv.enterprise, site: pv.site, nodes: pv.nodes, machines: pv.machines.map(m => ({ ...m, mode: e.machineByCode.get(m.code)!.mode })) };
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

  machine(code: string) {
    const e = this.requireEngine();
    const m = e.machineByCode.get(code);
    if (!m) { throw httpError(404, 'unknown machine ' + code); }
    const signals: Array<Record<string, unknown>> = [];
    for (let i = 0; i < e.tags.length; i++) {
      const t = e.tags[i]!;
      if (t.workunit !== code) { continue; }
      const ring = t.signal === 'Events/Ring' || t.signal === 'PLC/Facts/Ring';
      signals.push({ path: t.path, name: t.signal, module: t.module, value: ring ? undefined : e.val[i], quality: e.q[i]! >>> 0, qualityName: (e.q[i]! >>> 0) === 0 ? 'Good' : ((e.q[i]! >>> 30) === 1 ? 'Uncertain' : 'Bad'), unit: t.unit, class: t.class, sourceTimestamp: iso(e.ts[i] || e.startMs) });
    }
    return { ...m.summary(), signals, events: m.eventHist.slice(-50), facts: m.factHist.slice(-20), commands: m.cmdHist.slice(-20) };
  }

  tree(withTags = true) {
    const e = this.requireEngine();
    const p = e.plant;
    interface TreeNode { code: string; key: string; level: string; name: string; status: string; path: string; children: TreeNode[]; tags?: Array<Record<string, unknown>> }
    const byCode = new Map<string, TreeNode>();
    const roots: TreeNode[] = [];
    for (const n of p.nodes) {
      const x: TreeNode = { code: n.code, key: n.key, level: n.level, name: n.name, status: n.status, path: n.path, children: [] };
      byCode.set(n.path, x);
      const parent = byCode.get(n.pathParts.slice(0, -1).join('/'));
      (parent ? parent.children : roots).push(x);
    }
    if (withTags) {
      for (let i = 0; i < e.tags.length; i++) {
        const t = e.tags[i]!;
        const owner = byCode.get(t.path.slice(0, t.path.length - t.signal.length - 1));
        if (!owner) { continue; }
        const ring = t.signal === 'Events/Ring' || t.signal === 'PLC/Facts/Ring';
        (owner.tags || (owner.tags = [])).push({ name: t.signal, path: t.path, nodeId: t.nodeId, dataType: t.dataType, unit: t.unit, class: t.class, value: ring ? undefined : e.val[i], quality: e.q[i]! >>> 0 });
      }
    }
    return { enterprise: p.enterprise, site: p.site, nodes: roots };
  }

  records(kind: 'events' | 'facts' | 'commands', { machine, sinceSeq, limit }: { machine?: string | null; sinceSeq?: string | null | undefined; limit?: string | null }) {
    const e = this.requireEngine();
    const lim = clamp(Number(limit) || (kind === 'commands' ? 50 : 200), 1, 2000);
    const since = sinceSeq !== undefined && sinceSeq !== '' ? Number(sinceSeq) : null;
    const ms = machine ? [e.machineByCode.get(machine)] : e.machines;
    if (machine && !ms[0]) { throw httpError(404, 'unknown machine ' + machine); }
    const field = kind === 'events' ? 'eventHist' : (kind === 'facts' ? 'factHist' : 'cmdHist');
    type Rec = { seq: number; _t: number; occurredAt?: string; receivedAt?: string };
    let out: Rec[] = [];
    for (const m of ms as Machine[]) {
      let list: Rec[] = m[field];
      if (since !== null && kind !== 'commands') { list = list.filter(r => r.seq > since); }
      out.push(...list);   /* every record carries workUnit */
    }
    if (ms.length > 1) { out.sort((a, b) => (a._t ?? Date.parse((a.occurredAt || a.receivedAt)!)) - (b._t ?? Date.parse((b.occurredAt || b.receivedAt)!))); }
    if (since !== null && kind !== 'commands') { return out.slice(0, lim); }
    return out.slice(-lim);
  }

  /* ── SSE ── */
  subscribe(fn: (type: string, data: unknown) => void): () => boolean { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(type: string, data: unknown): void { for (const fn of this.listeners) { try { fn(type, data); } catch { /* a dead client */ } } }

  /* ── backfill jobs ── */
  startBackfill(body: Body<'backfill'> = {}) {
    const e = this.requireEngine();
    const sel = this.sel!;
    if (!this.qdbHttp) { throw httpError(409, 'QDB_HTTP is not configured'); }
    for (const j of this.jobs.values()) { if (j.status === 'running') { throw httpError(409, 'backfill ' + j.jobId + ' is still running'); } }
    const to = body.to ? Date.parse(body.to as string) : e.startMs;
    const days = body.days !== undefined ? Number(body.days) : 7;
    const from = body.from ? Date.parse(body.from as string) : to - days * 86400000;
    if (!Number.isFinite(from) || !Number.isFinite(to) || !(to > from)) { throw httpError(400, 'need from < to (ISO times) or days > 0'); }
    if (to - from > 400 * 86400000) { throw httpError(400, 'backfill window over 400 days'); }
    const jobId = randomUUID();
    const job: Job = { jobId, status: 'running', simFrom: iso(from), simTo: iso(to), simCursor: iso(from), progress: 0, rows: {}, rowsPerSec: 0, startedAt: iso(Date.now()) };
    this.jobs.set(jobId, job);
    /* this file's own extension: .ts from a checkout, .js in a release build (install/build-sims.mjs) */
    const w = new Worker(new URL('./backfill-worker' + extname(import.meta.url), import.meta.url), {
      workerData: {
        plantRoot: this.root, type: sel.type, size: sel.size, seed: sel.seed,
        faultRate: this.tun.faultRate, noise: this.tun.noise, irregularity: this.clock.irregularity(), modes: Object.fromEntries(e.machines.map(m => [m.code, m.mode])),
        from, to, truth: body.truth !== false, chunkHours: body.chunkHours ?? 6, qdb: this.qdbHttp, scenarios: Array.isArray(body.scenarios) ? body.scenarios : []
      }
    });
    w.on('message', (msg: { type: string; status: BackfillStatus }) => { Object.assign(job, msg.status, { jobId }); if (msg.type === 'done') { job.finishedAt = iso(Date.now()); this.log('[backfill] ' + jobId + ' ' + job.status + ': ' + JSON.stringify(job.rows) + ' at ' + job.rowsPerSec + ' rows/s, ' + job.simDaysPerWallMin + ' sim-days/min' + (job.error ? ' error ' + job.error : '')); } });
    w.on('error', (err: Error) => { job.status = 'failed'; job.error = err.message; });
    w.on('exit', (code: number) => { if (job.status === 'running') { job.status = 'failed'; job.error = 'worker exited ' + code; } });
    return { jobId };
  }

  job(id: string): Job {
    const j = this.jobs.get(id);
    if (!j) { throw httpError(404, 'unknown backfill job ' + id); }
    return j;
  }

  async shutdown(): Promise<void> {
    if (this.ddlTimer) { clearTimeout(this.ddlTimer); }
    this.persist(true);
    await this.ilp.flush();
    this.ilp.close();
  }
}

export { seqBaseFor };
