/*
 * engine.mjs — the simulator core. Pure: no I/O, no timers. The live server (main.mjs) drives it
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
import { Rng } from './rng.mjs';
import { Machine } from './machine.mjs';
import { buildLines, couplingBefore, buffersAfter } from './coupling.mjs';
import { LocalTime, hhmm, iso, SENSOR_FAULTS } from './util.mjs';
import { EFFECTS, makeEffect, addEffect, clearEffects, runChain, applicable } from './sensor.mjs';

const SEQ_EPOCH = Date.UTC(2020, 0, 1);
/* Fact/event seq base for a fresh run: seconds since 2020-01-01 of the start sim time. A re-applied
   plant or a backfill over an earlier window therefore never reuses a <WorkUnit>:<seq> id the MES
   may already have applied (consumers dedupe on it); a restart that resumes persisted seqs keeps
   counting from where it stopped. */
export const seqBaseFor = startMs => Math.max(0, Math.floor((startMs - SEQ_EPOCH) / 1000));

/* Random sensor faults (engine-level). Base rates are per hour and scaled by the faultRate tunable. */
const SENSOR_RATE_PER_TAG_H = 1 / 3000;
const MACHINE_COMMS_RATE_PER_H = 1 / 4000;
const SENSOR_MIX = [
  { fault: 'COMMS', w: 30, min: [1, 20] },
  { fault: 'STALE', w: 20, min: [2, 30] },
  { fault: 'FLATLINE', w: 15, min: [10, 120] },
  { fault: 'DRIFT', w: 10, min: [30, 240] },
  { fault: 'SPIKE', w: 20, min: [0, 0] },
  { fault: 'COUNTER_RESET', w: 5, min: [0, 0], counterOnly: true }
];

const MAX_HOLD_SEC = 365 * 86400;   /* an injected sensor fault */

const gcd = (a, b) => (b ? gcd(b, a % b) : a);

export class Engine {
  /*
   * plant: resolvePlant() result. opts:
   *   seed, startMs, faultRate=1, noise=1, irregularity=0 (exact time; the live sim starts at 1), modes={code:mode},
   *   autoMes=false, sink=null, keepRings=true, seqBase, resumeSeqs, profile (for line coupling), randomSensorFaults=true
   */
  constructor(plant, opts = {}) {
    this.plant = plant;
    /* reason roles (profile.md v1.2): resolve.mjs does not carry them (yet), so read the profile */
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
    this.val = new Array(n).fill(0);
    this.q = new Int32Array(n);
    this.ts = new Float64Array(n);
    for (let i = 0; i < n; i++) { if (this.tags[i].dataType === 'String') { this.val[i] = ''; } else if (this.tags[i].dataType === 'Boolean') { this.val[i] = false; } }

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
    for (const m of this.machines) { if (m.std.CmdRequest !== undefined) { this.requestTag.set(this.tags[m.std.CmdRequest].path, m); } }
    /* roofing: PLC/Cmd/MesWatchdog is the other writable node (Fuuz alive; contracts/roll-former-hmi.md § D6) */
    this.watchdogTag = new Map();
    for (const m of this.machines) { if (m.roof) { this.watchdogTag.set(this.tags[m.roof.tag.Watchdog].path, m); } }

    /* sampling buckets */
    const byStep = new Map();
    this.signals = [];
    for (const m of this.machines) {
      for (const s of m.signals) {
        this.signals.push(s);
        if (!byStep.has(s.sampleSteps)) { byStep.set(s.sampleSteps, []); }
        byStep.get(s.sampleSteps).push(s);
      }
    }
    this.buckets = [...byStep.entries()].sort((a, b) => a[0] - b[0]).map(([steps, signals]) => ({ steps, signals }));
    this.updated = new Array(this.signals.length);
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
    /* per-signal sensor effects from the profile (signal.sensor: the instrument model), after the first sample */
    this._st = { v: 0, q: 0, holdTs: false, skip: false };
    for (const s of this.signals) {
      for (const e of Array.isArray(s.def?.sensor) ? s.def.sensor : []) {
        const type = String(e.type || '').toUpperCase();
        if (!applicable(type, s)) { this.warn(s.tag.path + ': sensor effect ' + type + ' does not apply to a ' + s.tag.dataType + ' signal'); continue; }
        addEffect(s, makeEffect(this, s, type, { by: 'profile', params: e }));
      }
    }
  }

  on(type, fn) { this.listeners[type].push(fn); return () => { this.listeners[type] = this.listeners[type].filter(f => f !== fn); }; }
  warn(msg) { if (this.warnings.length < 200) { this.warnings.push(msg); } for (const f of this.listeners.warn) { f(msg); } }

  /* ───────────────────────────── stepping ───────────────────────────── */
  advanceTo(targetMs, maxSteps = Infinity) {
    let k = 0;
    while (this.now + this.stepMs <= targetMs && k < maxSteps) { this.step(); k++; }
    return k;
  }

  /* move the clock forward without simulating the time between (the host was suspended); never back */
  skipTo(ms) { this.now = Math.max(this.now, Math.ceil(ms / this.stepMs) * this.stepMs); }

  step() {
    const tPrev = this.now;
    const t = tPrev + this.stepMs;
    const dt = this.stepMs / 1000;
    const idx = ++this.stepIdx;
    this._envUpdate(t);
    if (this.lines.length) { this._couplingBefore(); }
    const ms = this.machines;
    for (let k = 0; k < ms.length; k++) { ms[k].step(tPrev, t, dt); }
    if (this.lines.length) { this._buffersAfter(dt); }
    for (let k = 0; k < ms.length; k++) { ms[k]._refreshCtx(t); }
    if (this.randomSensorFaults) { this._sensorProcess(t, dt); }
    for (let k = 0; k < ms.length; k++) { ms[k].scanAt(t); }
    let nu = 0;
    const upd = this.updated;
    for (let b = 0; b < this.buckets.length; b++) {
      const bk = this.buckets[b];
      if (idx % bk.steps !== 0) { continue; }
      const sigs = bk.signals;
      for (let k = 0; k < sigs.length; k++) {
        const s = sigs[k];
        const v = s.sample();   /* also in a gap: counters and lags go on */
        if (!s.machine.silent) { this._publish(s, v, s.machine.sampledAt); }
        upd[nu++] = s;
      }
    }
    for (let k = 0; k < ms.length; k++) { if (idx % ms[k].stdSteps === 0) { ms[k].publishStd(t); } }
    for (let k = 0; k < nu; k++) {
      const s = upd[k];
      s.scope.sig[s.name] = s.out;
      if (s.scope.moduleCode === '') { s.machine.wuObj[s.name] = s.out; }
    }
    this.now = t;
  }

  _envUpdate(t) {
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
      for (let k = 0; k < S.length; k++) { if (S[k] <= m) { i = k; } }
      this.shiftNow = i;
      if (this.plannedMin > 0 && !this.plannedDownNow) {
        const len = ((S[(i + 1) % S.length] - S[i] + 1440) % 1440) || 1440;
        const into = (m - S[i] + 1440) % 1440;
        const a = len / 2 - this.plannedMin / 2;
        if (into >= a && into < a + this.plannedMin) { this.plannedDownNow = this._plannedHold || (this._plannedHold = { state: 'PlannedDown', reason: this._plannedReason() }); }
      }
    }
  }

  _plannedReason() { return this.reasonRoles.BREAK ?? 'BREAK'; }

  /* ───────────────────────────── line coupling (coupling.mjs) ───────────────────────────── */
  _buildLines(profile) { return buildLines(this, profile); }
  _couplingBefore() { couplingBefore(this.lines, this.stepIdx); }
  _buffersAfter(dt) { buffersAfter(this.lines, dt); }

  /* ───────────────────────────── tag store ───────────────────────────── */
  /* one sample of a profile signal → the tag store, through the sensor-effect chain when it has one (sensor.mjs) */
  _publish(s, v, t) {
    if (s.counterOffset && typeof v === 'number') { v -= s.counterOffset; }   /* COUNTER_RESET: published = x − offset */
    if (s.fx === null) {
      this.val[s.i] = v;
      this.q[s.i] = 0;
      this.ts[s.i] = t;
      if (this.sink) { this.sink.sample(s.i, t, v, 0); }
      return;
    }
    const st = this._st || (this._st = { v: 0, q: 0, holdTs: false, skip: false });
    st.v = v; st.q = 0; st.holdTs = false; st.skip = false;
    runChain(this, s, st, t);
    if (st.skip) { return; }   /* GAP / DEADBAND: no new sample; value, quality and timestamp stay */
    this.val[s.i] = st.v;
    this.q[s.i] = st.q;
    if (!st.holdTs) { this.ts[s.i] = t; }   /* STALE / COMMS: the source timestamp stays at the last good sample */
    if (this.sink) { this.sink.sample(s.i, t, st.v, st.q); }
  }

  setStd(i, v, t) {
    this.val[i] = v;
    this.ts[i] = t;
    if (this.sink) { this.sink.sample(i, t, v, 0); }
  }

  /* ───────────────────────────── sensor faults ───────────────────────────── */
  _sensorProcess(t, dt) {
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

  /* one fault on one signal; replaces its injected effects (add = true keeps them: the chain composes) */
  _startSensorFault(s, fault, holdMs, t, by, { add = false, params = {} } = {}) {
    if (fault === 'NONE') { clearEffects(s); return; }
    const fx = makeEffect(this, s, fault, { holdMs, t, by, params });
    if (!add) { clearEffects(s); }
    addEffect(s, fx);
  }

  /*
   * control API: { path? | machine?, fault, holdSec, params?, add? } or { path? | machine?, effects: [{fault, holdSec?,
   * params?}], add? } → affected paths. Without add, the new effects replace the tag's injected ones (as the single
   * fault always did); with add they join its chain. NONE clears every injected effect (profile effects stay).
   */
  injectSensorFault({ path, machine, fault, holdSec = 300, params, add = false, effects }) {
    const bad = msg => Object.assign(new Error(msg), { status: 400 });
    const list = Array.isArray(effects) ? effects : [{ fault, holdSec, params }];
    if (!list.length) { throw bad('effects is empty'); }
    const want = list.map(x => {
      const f = String(x?.fault ?? x?.type ?? '').toUpperCase();
      if (f !== 'NONE' && !SENSOR_FAULTS.includes(f)) { throw bad('fault must be one of ' + SENSOR_FAULTS.join(', ') + ', NONE'); }
      const p = x?.params && typeof x.params === 'object' ? x.params : {};
      if (f !== 'NONE' && EFFECTS[f].params) { EFFECTS[f].params(p, { span: 1 }); }   /* throws 400 on a bad parameter, before anything changes */
      const sec = Number(x?.holdSec ?? holdSec);
      if (!(sec >= 0 && sec <= MAX_HOLD_SEC)) { throw bad('holdSec must be a number from 0 to ' + MAX_HOLD_SEC + ' (a year)'); }
      return { f, holdMs: sec * 1000, params: p };
    });
    if (want.length > 1 && want.some(x => x.f === 'NONE')) { throw bad('NONE cannot be combined with other effects'); }
    let targets;
    if (path) {
      const s = this.signalByPath.get(path);
      if (!s) {
        if (this.tagIndex.has(path)) { throw Object.assign(new Error('sensor faults apply to profile signals, not standard Status/Events/PLC nodes: ' + path), { status: 400 }); }
        throw Object.assign(new Error('unknown tag path ' + path), { status: 404 });
      }
      targets = [s];
    } else if (machine) {
      const m = this.machineByCode.get(machine);
      if (!m) { throw Object.assign(new Error('unknown machine ' + machine), { status: 404 }); }
      targets = m.signals;
    } else { throw Object.assign(new Error('path or machine is required'), { status: 400 }); }
    const out = [];
    for (const s of targets) {
      const fit = want.filter(x => x.f === 'NONE' || applicable(x.f, s));   /* numeric effects skip String/Boolean signals */
      if (!fit.length) { continue; }
      fit.forEach((x, k) => this._startSensorFault(s, x.f, x.holdMs, this.now, 'manual', { add: add || k > 0, params: x.params }));
      out.push(s.tag.path);
    }
    return out;
  }

  /* MachineSummary.sensorFaults: the injected / random effects (not the profile's instrument model) */
  sensorFaultsFor(m) {
    const out = [];
    for (const s of m.signals) {
      if (!s.fx) { continue; }
      for (const fx of s.fx) { if (fx.by !== 'profile') { out.push({ path: s.tag.path, fault: fx.type, until: Number.isFinite(fx.until) ? iso(fx.until) : null }); } }
    }
    return out;
  }

  /* ───────────────────────────── ids, emitters ───────────────────────────── */
  /* <idPrefix><YYMM>-<minute of month, 5 digits>, unique within the run (bumped on collision).
     Time-derived so a backfill window and the live run that follows it never share an id. */
  newUowId(t, machine) {
    const off = this.local.offsetMs(t);
    const d = new Date(t + off);
    const yymm = String(d.getUTCFullYear() % 100).padStart(2, '0') + String(d.getUTCMonth() + 1).padStart(2, '0');
    if (yymm !== this.uowMonth) { this.uowMonth = yymm; this.uowIds.clear(); }
    let n = (d.getUTCDate() - 1) * 1440 + d.getUTCHours() * 60 + d.getUTCMinutes();
    let id;
    do { id = (this.plant.unitOfWork?.idPrefix || 'U-') + yymm + '-' + String(n).padStart(5, '0'); n++; } while (this.uowIds.has(id));
    this.uowIds.add(id);
    return id;
  }

  emitTruth(fm) {
    const row = fm.truthRow();
    if (this.sink) { this.sink.truth(row); }
    for (const f of this.listeners.truth) { f(row, fm); }
  }
  onEvent(m, rec) { if (this.sink) { this.sink.event(m, rec); } for (const f of this.listeners.event) { f(m, rec); } }
  onFact(m, rec) { if (this.sink) { this.sink.fact(m, rec); } for (const f of this.listeners.fact) { f(m, rec); } }
  onCommand(m, rec) { if (this.sink) { this.sink.command(m, rec); } for (const f of this.listeners.command) { f(m, rec); } }

  /* ───────────────────────────── commands & scenarios ───────────────────────────── */
  /* the PLC/Cmd/Request write (OPC UA) */
  writeRequestByPath(path, raw) {
    const m = this.requestTag.get(path);
    if (!m) { return { processed: false, error: 'not a command mailbox: ' + path }; }
    return m.writeRequest(raw, this.now, 'opcua');
  }

  /* the PLC/Cmd/MesWatchdog write (OPC UA): any changed value proves Fuuz is alive */
  writeWatchdogByPath(path, value) {
    const m = this.watchdogTag.get(path);
    if (!m) { return { ok: false, error: 'not a watchdog node: ' + path }; }
    const r = m.roof.writeWatchdog(value);
    if (r.ok) { this.setStd(m.roof.tag.Watchdog, Number(value), this.now); }
    return r;
  }

  /* control API: the machine side of a roofing line (start / stop / e-stop / key switches / scenarios) */
  roofAction(code, body) {
    const m = this.machineByCode.get(code);
    if (!m) { throw Object.assign(new Error('unknown machine ' + code), { status: 404 }); }
    if (!m.roof) { throw Object.assign(new Error(code + ' is not a roofing line (plc.roofing)'), { status: 409 }); }
    const r = m.roof.scenario(body || {}, this.now);
    m.publishStd(this.now);
    return { code, ...r, roof: m.roof.summary() };
  }

  /* control API helper: as if PLC/Cmd/Request had been written with the next seq */
  command(code, { type, payload = {}, code: cmdCode } = {}) {
    const m = this.machineByCode.get(code);
    if (!m) { throw Object.assign(new Error('unknown machine ' + code), { status: 404 }); }
    if (!m.plc.commands) { throw Object.assign(new Error(code + ' has no command mailbox'), { status: 409 }); }
    const seq = m.cmdLastSeq + 1;
    return m.writeRequest({ seq, code: cmdCode ?? ('API-' + code + '-' + seq), type, payload }, this.now, 'api');
  }

  inject({ machine, failureMode, startP = 0, pfHours = null, hold = false, injectedBy = 'manual' }) {
    const m = this.machineByCode.get(machine);
    if (!m) { throw Object.assign(new Error('unknown machine ' + machine), { status: 404 }); }
    const fm = m.failureById.get(failureMode);
    if (!fm) { throw Object.assign(new Error('unknown failure mode ' + failureMode + ' on ' + machine), { status: 404 }); }
    const bad = msg => Object.assign(new Error(msg), { status: 400 });
    if (!Number.isFinite(Number(startP))) { throw bad('startP must be a number from 0 to 1'); }
    const pf = pfHours === null || pfHours === undefined ? null : Number(pfHours);
    if (pf !== null && !(pf > 0 && Number.isFinite(pf))) { throw bad('pfHours must be a number of hours above 0'); }
    return fm.inject(this.now, { startP: Math.max(0, Math.min(1, Number(startP))), pfHours: pf, hold: !!hold, injectedBy });
  }

  clearFailures({ machine, failureMode }) {
    const m = this.machineByCode.get(machine);
    if (!m) { throw Object.assign(new Error('unknown machine ' + machine), { status: 404 }); }
    const list = failureMode ? [m.failureById.get(failureMode)] : m.failures;
    if (failureMode && !list[0]) { throw Object.assign(new Error('unknown failure mode ' + failureMode + ' on ' + machine), { status: 404 }); }
    const cleared = [];
    for (const fm of list) { if (fm.active && m.repair(fm, this.now)) { cleared.push(fm.id); } }
    return cleared;
  }

  scenarios() {
    const out = [];
    for (const m of this.machines) {
      for (const f of m.failures) {
        out.push({ machine: m.code, moduleCode: f.moduleCode, failureMode: f.id, name: f.name, category: f.category, usageDriven: !!f.usage, active: f.active, p: Math.round(f.p * 1000) / 1000, phase: f.phase, truthId: f.active ? f.truthId : null, hold: f.hold });
      }
    }
    return out;
  }

  setMode(code, mode) {
    const m = this.machineByCode.get(code);
    if (!m) { throw Object.assign(new Error('unknown machine ' + code), { status: 404 }); }
    if (mode !== 'autonomous' && mode !== 'mesDriven') { throw Object.assign(new Error("mode must be 'autonomous' or 'mesDriven'"), { status: 400 }); }
    if (mode === 'mesDriven' && !m.plc.commands && !['continuousStrip', 'cyclic'].includes(m.ptype)) { throw Object.assign(new Error(code + ': mesDriven needs a command mailbox (plc.commands)'), { status: 409 }); }
    if (mode === 'mesDriven' && !m.plc.commands) { throw Object.assign(new Error(code + ' has no command mailbox (plc.commands is false)'), { status: 409 }); }
    m.setMode(mode, this.now);
    return m.mode;
  }

  speedUnit(m) {
    const t = this.tags[m.std.Speed];
    return t ? t.unit : '';
  }

  seqs() {
    const out = {};
    for (const m of this.machines) { out[m.code] = { facts: m.factsSeq, events: m.eventsSeq, cmdLastSeq: m.cmdLastSeq }; }
    return out;
  }
}
