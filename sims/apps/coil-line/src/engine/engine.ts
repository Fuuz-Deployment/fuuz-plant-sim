/*
 * engine.ts — the simulator core. Pure: no I/O, no timers. The live server (main.ts) drives it
 * from a wall clock; the backfill worker drives it headless as fast as it can. Both step the SAME
 * fixed sim-time grid from the plant's start time, so a run is a function of
 * (plant type, size, seed, start time) — plus any commands written from outside.
 *
 * Tick loop (Engine.step), per stepMs of sim time:
 *   environment (hour, shift, planned down, ambient) → line coupling → machines (process + state)
 *   → buffers → expression contexts → sensor-fault process → due signals (per-sampleMs buckets)
 *   → due standard tags → commit sig.* (previous-tick values for the next step)
 * Nothing in the loop allocates per signal: buckets are arrays, values live in flat arrays.
 */
import { Rng } from './rng.ts';
import { Machine } from './machine.ts';
import { buildLines, couplingBefore, buffersAfter } from './coupling.ts';
import { Q, LocalTime, hhmm, iso, SENSOR_FAULTS } from './util.ts';
import type { Line } from './coupling.ts';
import type { FailureRt, InjectOptions, TruthRow } from './failures.ts';
import type { CmdRec, EventRec, FactRec, Hold, WriteResult } from './machine.ts';
import type { RoofAction } from './roofing.ts';
import type { SignalRt } from './signals.ts';
import type { ResumeSeqs } from '../schemas.ts';
import type { EngineValue, Profile, ResolvedPlant, ResolvedTag } from './types.ts';

/* what a headless run collects (backfill.ts BackfillSink) */
export interface Sink {
  sample(i: number, t: number, v: EngineValue, q: number): void;
  truth(row: TruthRow): void;
  event(m: Machine, rec: EventRec): void;
  fact(m: Machine, rec: FactRec): void;
  command(m: Machine, rec: CmdRec): void;
}
export interface EngineOptions {
  seed?: unknown; startMs?: number; faultRate?: number; noise?: number; irregularity?: number; modes?: Record<string, string>; autoMes?: boolean;
  sink?: Sink | null; keepRings?: boolean; seqBase?: number; resumeSeqs?: ResumeSeqs | null; profile?: Profile | null;
  randomSensorFaults?: boolean; wallNow?: (() => number) | null;
}
type Listeners = {
  event: Array<(m: Machine, rec: EventRec) => void>;
  fact: Array<(m: Machine, rec: FactRec) => void>;
  command: Array<(m: Machine, rec: CmdRec) => void>;
  truth: Array<(row: TruthRow, fm: FailureRt) => void>;
  warn: Array<(msg: string) => void>;
};
type Listener<K extends keyof Listeners> = Listeners[K][number];
export interface SensorFaultRequest { path?: unknown; machine?: unknown; fault?: unknown; holdSec?: unknown }

const SEQ_EPOCH = Date.UTC(2020, 0, 1);
/* Fact/event seq base for a fresh run: seconds since 2020-01-01 of the start sim time. A re-applied
   plant or a backfill over an earlier window therefore never reuses a <WorkUnit>:<seq> id the MES
   may already have applied (consumers dedupe on it); a restart that resumes persisted seqs keeps
   counting from where it stopped. */
export const seqBaseFor = (startMs: number): number => Math.max(0, Math.floor((startMs - SEQ_EPOCH) / 1000));

/* Random sensor faults (engine-level). Base rates are per hour and scaled by the faultRate tunable. */
const SENSOR_RATE_PER_TAG_H = 1 / 3000;
const MACHINE_COMMS_RATE_PER_H = 1 / 4000;
const SENSOR_MIX: Array<{ fault: string; w: number; min: [number, number]; counterOnly?: boolean }> = [
  { fault: 'COMMS', w: 30, min: [1, 20] },
  { fault: 'STALE', w: 20, min: [2, 30] },
  { fault: 'FLATLINE', w: 15, min: [10, 120] },
  { fault: 'DRIFT', w: 10, min: [30, 240] },
  { fault: 'SPIKE', w: 20, min: [0, 0] },
  { fault: 'COUNTER_RESET', w: 5, min: [0, 0], counterOnly: true }
];

const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);

export class Engine {
  plant: ResolvedPlant;
  reasonRoles: Record<string, string>;
  opts: EngineOptions;
  seed: string;
  rng: Rng;
  tun: { faultRate: number; noise: number; irregularity: number };
  autoMes: boolean;
  sink: Sink | null;
  keepRings: boolean;
  randomSensorFaults: boolean;
  listeners: Listeners;
  wallNow: (() => number) | null;
  warnings: string[];
  nanCount: number;
  tags: ResolvedTag[];
  tagIndex: Map<string, number>;
  val: EngineValue[];
  q: Int32Array;
  ts: Float64Array;
  stepMs: number;
  startMs: number;
  now: number;
  stepIdx: number;
  local: LocalTime;
  shiftStarts: number[];
  plannedMin: number;
  weekendsOff: boolean;
  ambientMean: number;
  ambientSwing: number;
  plannedDownNow: Hold | null; ambientNow: number; hourNow: number; shiftNow: number;
  hourFracNow = 0;
  _plannedHold: Hold | undefined;
  uowIds: Set<string>; uowMonth: string | null;
  peerObj: Record<string, Record<string, unknown>>;
  machines: Machine[];
  machineByCode: Map<string, Machine>;
  machineByKey: Map<string, Machine>;
  requestTag: Map<string, Machine>;
  watchdogTag: Map<string, Machine>;
  signals: SignalRt[];
  buckets: Array<{ steps: number; signals: SignalRt[] }>;
  updated: SignalRt[];
  signalByPath: Map<string, SignalRt>;
  lines: Line[];
  rSensor: Rng;
  sensorCountdown: number;
  machineCommsCountdown: number;
  manualSensor: unknown[];
  /*
   * plant: resolvePlant() result. opts:
   *   seed, startMs, faultRate=1, noise=1, irregularity=0 (exact time; the live sim follows the device's setting), modes={code:mode},
   *   autoMes=false, sink=null, keepRings=true, seqBase, resumeSeqs, profile (for line coupling), randomSensorFaults=true
   */
  constructor(plant: ResolvedPlant, opts: EngineOptions = {}) {
    this.plant = plant;
    /* reason roles (profile.md v1.2): resolve.ts does not carry them (yet), so read the profile */
    this.reasonRoles = plant.reasonRoles || opts.profile?.reasonRoles || {};
    this.opts = opts;
    this.seed = String(opts.seed ?? 1);
    this.rng = new Rng(this.seed, plant.plantType + '/' + plant.size);
    this.tun = { faultRate: opts.faultRate ?? 1, noise: opts.noise ?? 1, irregularity: opts.irregularity ?? 0 };
    this.autoMes = !!opts.autoMes;
    this.sink = opts.sink || null;
    this.keepRings = opts.keepRings !== false;
    this.randomSensorFaults = opts.randomSensorFaults !== false;
    this.listeners = { event: [], fact: [], command: [], truth: [], warn: [] };
    /* wall clock for the roofing heartbeat and Fuuz watchdog (live: Date.now; headless/backfill/tests: sim time) */
    this.wallNow = opts.wallNow || null;
    this.warnings = [];
    this.nanCount = 0;

    /* tag store */
    this.tags = plant.tags;
    this.tagIndex = new Map(this.tags.map((t, i) => [t.path, i]));
    const n = this.tags.length;
    this.val = new Array<EngineValue>(n).fill(0);
    this.q = new Int32Array(n);
    this.ts = new Float64Array(n);
    for (let i = 0; i < n; i++) { if (this.tags[i]!.dataType === 'String') { this.val[i] = ''; } else if (this.tags[i]!.dataType === 'Boolean') { this.val[i] = false; } }

    /* fixed step: gcd of every sampleMs, clamped to [100, 1000] ms */
    let g = 0;
    for (const t of this.tags) { g = gcd(g, Math.max(100, t.sampleMs || 1000)); }
    this.stepMs = Math.min(1000, Math.max(100, g || 1000));
    this.startMs = Math.ceil((opts.startMs ?? Date.now()) / this.stepMs) * this.stepMs;
    this.now = this.startMs;
    this.stepIdx = 0;
    if (opts.seqBase === undefined) { this.opts = { ...opts, seqBase: seqBaseFor(this.startMs) }; }

    /* environment */
    this.local = new LocalTime(plant.shifts?.timeZone);
    this.shiftStarts = (plant.shifts?.starts || []).map(hhmm).sort((a, b) => a - b);
    this.plannedMin = plant.shifts?.plannedDownMinPerShift || 0;
    this.weekendsOff = !!plant.shifts?.weekendsOff;
    this.ambientMean = plant.ambient?.meanC ?? 20;
    this.ambientSwing = plant.ambient?.dailySwingC ?? 0;
    this.plannedDownNow = null; this.ambientNow = this.ambientMean; this.hourNow = 0; this.shiftNow = 0;
    this.uowIds = new Set(); this.uowMonth = null;

    /* machines */
    this._envUpdate(this.now);
    /* peer.<KEY with - as _>.<Signal>: previous-tick WorkUnit-level + standard values of other machines */
    this.peerObj = {};
    this.machines = plant.machines.map(m => new Machine(this, m, this.rng.fork('machine:' + m.code)));
    for (const m of this.machines) { this.peerObj[m.key.replace(/-/g, '_')] = m.wuObj; }
    this.machineByCode = new Map(this.machines.map(m => [m.code, m]));
    this.machineByKey = new Map(this.machines.map(m => [m.key, m]));
    this.requestTag = new Map();
    for (const m of this.machines) { if (m.std.CmdRequest !== undefined) { this.requestTag.set(this.tags[m.std.CmdRequest]!.path, m); } }
    /* roofing: PLC/Cmd/MesWatchdog is the other writable node (Fuuz alive; contracts/roll-former-hmi.md § D6) */
    this.watchdogTag = new Map();
    for (const m of this.machines) { if (m.roof) { this.watchdogTag.set(this.tags[m.roof.tag.Watchdog]!.path, m); } }

    /* sampling buckets */
    const byStep = new Map<number, SignalRt[]>();
    this.signals = [];
    for (const m of this.machines) {
      for (const s of m.signals) {
        this.signals.push(s);
        if (!byStep.has(s.sampleSteps)) { byStep.set(s.sampleSteps, []); }
        byStep.get(s.sampleSteps)!.push(s);
      }
    }
    this.buckets = [...byStep.entries()].sort((a, b) => a[0] - b[0]).map(([steps, signals]) => ({ steps, signals }));
    this.updated = new Array<SignalRt>(this.signals.length);
    this.signalByPath = new Map(this.signals.map(s => [s.tag.path, s]));

    /* line coupling (profile line.sequence / line.buffers) */
    this.lines = this._buildLines(opts.profile);

    /* sensor fault process */
    this.rSensor = this.rng.fork('sensor');
    this.sensorCountdown = this.rSensor.exp(1);
    this.machineCommsCountdown = this.rSensor.exp(1);
    this.manualSensor = [];

    for (const m of this.machines) { m.init(this.now); }
    for (const m of this.machines) { m._refreshCtx(this.now); m.publishStd(this.now); }
    for (const s of this.signals) { this._publish(s, s.out, this.now); }
  }

  on<K extends keyof Listeners>(type: K, fn: Listener<K>): () => void {
    (this.listeners[type] as Array<Listener<K>>).push(fn);
    return () => { (this.listeners[type] as Array<Listener<K>>) = (this.listeners[type] as Array<Listener<K>>).filter(f => f !== fn); };
  }
  warn(msg: string): void { if (this.warnings.length < 200) { this.warnings.push(msg); } for (const f of this.listeners.warn) { f(msg); } }

  /* ───────────────────────────── stepping ───────────────────────────── */
  advanceTo(targetMs: number, maxSteps = Infinity): number {
    let k = 0;
    while (this.now + this.stepMs <= targetMs && k < maxSteps) { this.step(); k++; }
    return k;
  }

  step(): void {
    const tPrev = this.now;
    const t = tPrev + this.stepMs;
    const dt = this.stepMs / 1000;
    const idx = ++this.stepIdx;
    this._envUpdate(t);
    if (this.lines.length) { this._couplingBefore(); }
    const ms = this.machines;
    for (let k = 0; k < ms.length; k++) { ms[k]!.step(tPrev, t, dt); }
    if (this.lines.length) { this._buffersAfter(dt); }
    for (let k = 0; k < ms.length; k++) { ms[k]!._refreshCtx(t); }
    if (this.randomSensorFaults) { this._sensorProcess(t, dt); }
    for (let k = 0; k < ms.length; k++) { ms[k]!.scanAt(t); }
    let nu = 0;
    const upd = this.updated;
    for (let b = 0; b < this.buckets.length; b++) {
      const bk = this.buckets[b]!;
      if (idx % bk.steps !== 0) { continue; }
      const sigs = bk.signals;
      for (let k = 0; k < sigs.length; k++) {
        const s = sigs[k]!;
        const v = s.sample();   /* also in a gap: counters and lags go on */
        if (!s.machine.silent) { this._publish(s, v, s.machine.sampledAt); }
        upd[nu++] = s;
      }
    }
    for (let k = 0; k < ms.length; k++) { if (idx % ms[k]!.stdSteps === 0) { ms[k]!.publishStd(t); } }
    for (let k = 0; k < nu; k++) {
      const s = upd[k]!;
      s.scope.sig[s.name] = s.out;
      if (s.scope.moduleCode === '') { s.machine.wuObj[s.name] = s.out; }
    }
    this.now = t;
  }

  _envUpdate(t: number): void {
    const L = this.local;
    const mod = L.msOfDay(t);
    const hourF = mod / 3600000;
    this.hourNow = Math.floor(hourF);
    this.hourFracNow = hourF;
    this.ambientNow = this.ambientMean + (this.ambientSwing / 2) * Math.sin(2 * Math.PI * (hourF - 9) / 24);
    this.plannedDownNow = null;
    if (this.weekendsOff) {
      const dow = L.dayOfWeek(t);
      if (dow === 0 || dow === 6) { this.plannedDownNow = this._plannedHold || (this._plannedHold = { state: 'PlannedDown', reason: this._plannedReason() }); }
    }
    const S = this.shiftStarts;
    if (S.length) {
      const m = mod / 60000;
      let i = S.length - 1;
      for (let k = 0; k < S.length; k++) { if (S[k]! <= m) { i = k; } }
      this.shiftNow = i;
      if (this.plannedMin > 0 && !this.plannedDownNow) {
        const len = ((S[(i + 1) % S.length]! - S[i]! + 1440) % 1440) || 1440;
        const into = (m - S[i]! + 1440) % 1440;
        const a = len / 2 - this.plannedMin / 2;
        if (into >= a && into < a + this.plannedMin) { this.plannedDownNow = this._plannedHold || (this._plannedHold = { state: 'PlannedDown', reason: this._plannedReason() }); }
      }
    }
  }

  _plannedReason(): string { return this.reasonRoles.BREAK ?? 'BREAK'; }

  /* ───────────────────────────── line coupling (coupling.ts) ───────────────────────────── */
  _buildLines(profile: Profile | null | undefined): Line[] { return buildLines(this, profile); }
  _couplingBefore(): void { couplingBefore(this.lines, this.stepIdx); }
  _buffersAfter(dt: number): void { buffersAfter(this.lines, dt); }
  lineView() {
    return this.lines.map(l => ({ key: l.key, sequence: l.seq.map(m => m.code), buffers: l.bufs.map((b, k) => (b ? { after: l.seq[k]!.code, capacity: b.capacity, unit: b.unit, basis: b.basis, minutes: Math.round(b.minutes * 10) / 10, levelPct: b.minutes ? Math.round(b.level / b.minutes * 100) : 0 } : null)) }));
  }

  /* ───────────────────────────── tag store ───────────────────────────── */
  _publish(s: SignalRt, v: EngineValue, t: number): void {
    let q = 0;
    const f = s.fault;
    if (f) {
      if (t >= f.until) { s.fault = null; }
      else {
        switch (f.type) {
          case 'COMMS': if (f.frozen === undefined) { f.frozen = this.val[s.i]!; } v = f.frozen!; q = Q.BadNotConnected | 0; break;
          case 'STALE': if (f.frozen === undefined) { f.frozen = this.val[s.i]!; } v = f.frozen!; q = Q.UncertainLastUsableValue | 0; break;
          case 'FLATLINE': if (f.frozen === undefined) { f.frozen = this.val[s.i]!; } v = f.frozen!; q = Q.Uncertain | 0; break;
          case 'DRIFT':
            if (typeof v === 'number') {
              f.drift = (f.drift || 0) + s.span * 0.01 * (s.dt / 60) * (f.dir || 1);
              v = v + f.drift;
              if (s.quant) { v = Math.round(v * s.quant) / s.quant; }
              if (v < s.lo || v > s.hi) { q = Q.BadOutOfRange | 0; }
            } else { s.fault = null; }
            break;
          case 'SPIKE':
            if (typeof v === 'number') { v = (f.dir || 1) > 0 ? s.hi + s.span * (0.2 + 0.8 * this.rSensor.next()) : s.lo - s.span * (0.2 + 0.8 * this.rSensor.next()); if (s.quant) { v = Math.round(v * s.quant) / s.quant; } if (s.isInt) { v = Math.max(0, Math.round(v)); } }
            s.fault = null;
            break;
          case 'COUNTER_RESET':
            if (typeof v === 'number') { s.counterOffset = s.out as number; }
            s.fault = null;
            break;
        }
      }
    }
    if (s.counterOffset && q === 0 && typeof v === 'number' && (!f || f.type === 'COUNTER_RESET')) { v -= s.counterOffset; }
    this.val[s.i] = v;
    this.q[s.i] = q;
    this.ts[s.i] = t;
    if (this.sink) { this.sink.sample(s.i, t, v, q); }
  }

  setStd(i: number, v: EngineValue, t: number): void {
    this.val[i] = v;
    this.ts[i] = t;
    if (this.sink) { this.sink.sample(i, t, v, 0); }
  }

  /* ───────────────────────────── sensor faults ───────────────────────────── */
  _sensorProcess(t: number, dt: number): void {
    const fr = this.tun.faultRate;
    if (fr <= 0 || !this.signals.length) { return; }
    const h = dt / 3600 * fr;
    this.sensorCountdown -= h * this.signals.length * SENSOR_RATE_PER_TAG_H;
    if (this.sensorCountdown <= 0) {
      this.sensorCountdown = this.rSensor.exp(1);
      const s = this.rSensor.pick(this.signals);
      const pool = SENSOR_MIX.filter(x => (!x.counterOnly || s.isCounter) && (s.isString || s.isBool ? ['COMMS', 'STALE', 'FLATLINE'].includes(x.fault) : true));
      const mix = this.rSensor.weighted(pool, x => x.w);
      const holdMs = this.rSensor.uniform(mix.min[0], mix.min[1]) * 60000;
      this._startSensorFault(s, mix.fault, holdMs, t, 'random');
    }
    this.machineCommsCountdown -= h * this.machines.length * MACHINE_COMMS_RATE_PER_H;
    if (this.machineCommsCountdown <= 0) {
      this.machineCommsCountdown = this.rSensor.exp(1);
      const m = this.rSensor.pick(this.machines);
      const holdMs = this.rSensor.uniform(2, 15) * 60000;
      for (const s of m.signals) { this._startSensorFault(s, 'COMMS', holdMs, t, 'random'); }
    }
  }

  _startSensorFault(s: SignalRt, fault: string, holdMs: number, t: number, by: string): void {
    if (fault === 'NONE') { s.fault = null; return; }
    s.fault = { type: fault, since: t, until: fault === 'SPIKE' || fault === 'COUNTER_RESET' ? Infinity : t + Math.max(holdMs, this.stepMs), dir: this.rSensor.next() < 0.5 ? -1 : 1, by };
  }

  /* control API: { path? | machine?, fault, holdSec } → affected paths */
  injectSensorFault({ path, machine, fault, holdSec = 300 }: SensorFaultRequest): string[] {
    const f = String(fault || '').toUpperCase();
    if (f !== 'NONE' && !SENSOR_FAULTS.includes(f)) { throw Object.assign(new Error('fault must be one of ' + SENSOR_FAULTS.join(', ') + ', NONE'), { status: 400 }); }
    let targets: SignalRt[];
    if (path) {
      const s = this.signalByPath.get(path as string);
      if (!s) {
        if (this.tagIndex.has(path as string)) { throw Object.assign(new Error('sensor faults apply to profile signals, not standard Status/Events/PLC nodes: ' + path), { status: 400 }); }
        throw Object.assign(new Error('unknown tag path ' + String(path)), { status: 404 });
      }
      targets = [s];
    } else if (machine) {
      const m = this.machineByCode.get(machine as string);
      if (!m) { throw Object.assign(new Error('unknown machine ' + String(machine)), { status: 404 }); }
      targets = m.signals;
    } else { throw Object.assign(new Error('path or machine is required'), { status: 400 }); }
    const holdMs = Math.max(0, Number(holdSec) || 0) * 1000;
    const out: string[] = [];
    for (const s of targets) {
      if (f === 'DRIFT' || f === 'SPIKE') { if (s.isString || s.isBool) { continue; } }
      if (f === 'COUNTER_RESET' && (s.isString || s.isBool)) { continue; }
      this._startSensorFault(s, f, holdMs, this.now, 'manual');
      out.push(s.tag.path);
    }
    return out;
  }

  sensorFaultsFor(m: Machine): Array<{ path: string; fault: string; until: string | null }> {
    const out: Array<{ path: string; fault: string; until: string | null }> = [];
    for (const s of m.signals) { if (s.fault) { out.push({ path: s.tag.path, fault: s.fault.type, until: Number.isFinite(s.fault.until) ? iso(s.fault.until) : null }); } }
    return out;
  }

  /* ───────────────────────────── ids, emitters ───────────────────────────── */
  /* <idPrefix><YYMM>-<minute of month, 5 digits>, unique within the run (bumped on collision).
     Time-derived so a backfill window and the live run that follows it never share an id. */
  newUowId(t: number, _machine?: Machine): string {
    const off = this.local.offsetMs(t);
    const d = new Date(t + off);
    const yymm = String(d.getUTCFullYear() % 100).padStart(2, '0') + String(d.getUTCMonth() + 1).padStart(2, '0');
    if (yymm !== this.uowMonth) { this.uowMonth = yymm; this.uowIds.clear(); }
    let n = (d.getUTCDate() - 1) * 1440 + d.getUTCHours() * 60 + d.getUTCMinutes();
    let id: string;
    do { id = (this.plant.unitOfWork?.idPrefix || 'U-') + yymm + '-' + String(n).padStart(5, '0'); n++; } while (this.uowIds.has(id));
    this.uowIds.add(id);
    return id;
  }

  emitTruth(fm: FailureRt): void {
    const row = fm.truthRow();
    if (this.sink) { this.sink.truth(row); }
    for (const f of this.listeners.truth) { f(row, fm); }
  }
  onEvent(m: Machine, rec: EventRec): void { if (this.sink) { this.sink.event(m, rec); } for (const f of this.listeners.event) { f(m, rec); } }
  onFact(m: Machine, rec: FactRec): void { if (this.sink) { this.sink.fact(m, rec); } for (const f of this.listeners.fact) { f(m, rec); } }
  onCommand(m: Machine, rec: CmdRec): void { if (this.sink) { this.sink.command(m, rec); } for (const f of this.listeners.command) { f(m, rec); } }

  /* ───────────────────────────── commands & scenarios ───────────────────────────── */
  /* the PLC/Cmd/Request write (OPC UA) */
  writeRequestByPath(path: string, raw: unknown): WriteResult {
    const m = this.requestTag.get(path);
    if (!m) { return { processed: false, error: 'not a command mailbox: ' + path }; }
    return m.writeRequest(raw, this.now, 'opcua');
  }

  /* the PLC/Cmd/MesWatchdog write (OPC UA): any changed value proves Fuuz is alive */
  writeWatchdogByPath(path: string, value: unknown): { ok: boolean; error?: string } {
    const m = this.watchdogTag.get(path);
    if (!m) { return { ok: false, error: 'not a watchdog node: ' + path }; }
    const roof = m.roof!;
    const r = roof.writeWatchdog(value);
    if (r.ok) { this.setStd(roof.tag.Watchdog, Number(value), this.now); }
    return r;
  }

  /* control API: the machine side of a roofing line (start / stop / e-stop / key switches / scenarios) */
  roofAction(code: string, body: RoofAction | null | undefined) {
    const m = this.machineByCode.get(code);
    if (!m) { throw Object.assign(new Error('unknown machine ' + code), { status: 404 }); }
    if (!m.roof) { throw Object.assign(new Error(code + ' is not a roofing line (plc.roofing)'), { status: 409 }); }
    const r = m.roof.scenario(body || {}, this.now);
    m.publishStd(this.now);
    return { code, ...r, roof: m.roof.summary() };
  }

  /* control API helper: as if PLC/Cmd/Request had been written with the next seq */
  command(code: string, { type, payload = {}, code: cmdCode }: { type?: unknown; payload?: unknown; code?: unknown } = {}): WriteResult {
    const m = this.machineByCode.get(code);
    if (!m) { throw Object.assign(new Error('unknown machine ' + code), { status: 404 }); }
    if (!m.plc.commands) { throw Object.assign(new Error(code + ' has no command mailbox'), { status: 409 }); }
    const seq = m.cmdLastSeq + 1;
    return m.writeRequest({ seq, code: cmdCode ?? ('API-' + code + '-' + seq), type, payload }, this.now, 'api');
  }

  inject({ machine, failureMode, startP = 0, pfHours = null, hold = false, injectedBy = 'manual' }: { machine: string; failureMode: string; startP?: unknown; pfHours?: unknown; hold?: unknown; injectedBy?: string }): string | null {
    const m = this.machineByCode.get(machine);
    if (!m) { throw Object.assign(new Error('unknown machine ' + machine), { status: 404 }); }
    const fm = m.failureById.get(failureMode);
    if (!fm) { throw Object.assign(new Error('unknown failure mode ' + failureMode + ' on ' + machine), { status: 404 }); }
    const sp = Math.max(0, Math.min(1, Number(startP) || 0));
    const o: InjectOptions = { startP: sp, pfHours: pfHours === null || pfHours === undefined ? null : Number(pfHours), hold: !!hold, injectedBy };
    return fm.inject(this.now, o);
  }

  clearFailures({ machine, failureMode }: { machine: string; failureMode?: string | null | undefined }): string[] {
    const m = this.machineByCode.get(machine);
    if (!m) { throw Object.assign(new Error('unknown machine ' + machine), { status: 404 }); }
    const list = failureMode ? [m.failureById.get(failureMode)] : m.failures;
    if (failureMode && !list[0]) { throw Object.assign(new Error('unknown failure mode ' + failureMode + ' on ' + machine), { status: 404 }); }
    const cleared: string[] = [];
    for (const fm of list as FailureRt[]) { if (fm.active && m.repair(fm, this.now)) { cleared.push(fm.id); } }
    return cleared;
  }

  scenarios() {
    const out: Array<Record<string, unknown>> = [];
    for (const m of this.machines) {
      for (const f of m.failures) {
        out.push({ machine: m.code, moduleCode: f.moduleCode, failureMode: f.id, name: f.name, category: f.category, usageDriven: !!f.usage, active: f.active, p: Math.round(f.p * 1000) / 1000, phase: f.phase, truthId: f.active ? f.truthId : null, hold: f.hold });
      }
    }
    return out;
  }

  setMode(code: string, mode: unknown): string {
    const m = this.machineByCode.get(code);
    if (!m) { throw Object.assign(new Error('unknown machine ' + code), { status: 404 }); }
    if (mode !== 'autonomous' && mode !== 'mesDriven') { throw Object.assign(new Error("mode must be 'autonomous' or 'mesDriven'"), { status: 400 }); }
    if (mode === 'mesDriven' && !m.plc.commands && !['continuousStrip', 'cyclic'].includes(m.ptype)) { throw Object.assign(new Error(code + ': mesDriven needs a command mailbox (plc.commands)'), { status: 409 }); }
    if (mode === 'mesDriven' && !m.plc.commands) { throw Object.assign(new Error(code + ' has no command mailbox (plc.commands is false)'), { status: 409 }); }
    m.setMode(mode, this.now);
    return m.mode;
  }

  speedUnit(m: Machine): string {
    const t = this.tags[m.std.Speed!];
    return t ? t.unit : '';
  }

  seqs(): Record<string, { facts: number; events: number; cmdLastSeq: number }> {
    const out: Record<string, { facts: number; events: number; cmdLastSeq: number }> = {};
    for (const m of this.machines) { out[m.code] = { facts: m.factsSeq, events: m.eventsSeq, cmdLastSeq: m.cmdLastSeq }; }
    return out;
  }

  qualityOf(i: number): number { return this.q[i]! >>> 0; }
}
