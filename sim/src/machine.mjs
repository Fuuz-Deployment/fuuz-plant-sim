/*
 * machine.mjs — one WorkUnit: state machine, process model, unit of work, PLC mailboxes.
 *
 * Specs: contracts/profile.md (process models, availability, quality, failure modes),
 *        contracts/plc-interface.md (commands, facts), contracts/data-classes.md (event ring).
 *
 * Structure of a step (Machine.step):
 *   1. expire stops (repairs), evaluate alarms
 *   2. hold?  Fault stop > PlannedDown > Pause (Idle/OPERATOR) > line coupling (Starved/Blocked)
 *   3. no hold → advance the current ACTIVITY (timer, thread, run, phase …); the activity produces
 *   4. derive state (+ Slow overlay), emit state event + Stop/Resume facts on producing edges
 *   5. failure progress on running time, random onsets, minor stops, Count batch timer
 * Activities are chosen by _nextAuto() (autonomous) or _nextMes() (MES-driven) whenever one ends.
 */
import { compileValue, compile } from '../../contracts/lib/expr.mjs';
import { STATES } from '../../contracts/lib/resolve.mjs';
import { SignalRt } from './signals.mjs';
import { FailureRt } from './failures.mjs';
import { iso } from './util.mjs';
import { Pace, ScanTiming } from './irregular.mjs';
import { RoofingPlc } from './roofing.mjs';

export const EVENT_RING = 128;
export const FACT_RING = 64;
/* in-memory retention per machine (contracts/control-api.md); QuestDB is the long-term record */
const EVENT_HISTORY = 2000;
const FACT_HISTORY = 2000;
const CMD_HISTORY = 500;
const SLOW_FACTOR = 0.5;           /* speed while a failure mode's atFailure.state is Slow */
const THREAD_LENGTH_M = 6;         /* head end fed through the mill at threadSpeed */
/* limits on what a command may ask for: a tiny piece length or a huge slit count would keep one step busy for hours */
const MIN_PIECE_M = 0.01;
const MAX_MULTS = 64;
const MAX_SEQ = 0xFFFFFFFF;        /* PLC/Cmd/LastSeq is a UInt32, and starts at 0 */
const isSeq = x => (typeof x === 'number' || typeof x === 'string') && Number.isInteger(Number(x)) && Number(x) >= 1 && Number(x) <= MAX_SEQ;
const validPieceLength = len => len >= MIN_PIECE_M && Number.isFinite(len);
const PRODUCING = new Set(['Running', 'Slow', 'Starting']);
const STATE_INDEX = Object.fromEntries(STATES.map((s, i) => [s, i]));

const num = v => (v === undefined || v === null || v === '' ? 0 : (typeof v === 'number' ? v : (typeof v === 'boolean' ? (v ? 1 : 0) : (Number.isFinite(+v) ? +v : 0))));
const r6 = x => Math.round(x * 1e6) / 1e6;

/* engine reason roles (profile.md § reasonRoles, v1.2). Internal role key → contract role name. */
const ROLE = {
  planned: 'BREAK', operator: 'OPERATOR', upstream: 'STARVED', downstream: 'BLOCKED', minorStop: 'MINOR_STOP',
  waitJob: 'WAIT_JOB', setup: 'SETUP', turnaround: 'SETUP', changeover: 'CHANGEOVER', starved: 'WAIT_MATERIAL',
  plannedRepair: 'PLANNED_REPAIR', breakdown: 'BREAKDOWN'
};
/* Precedence: explicit per-machine/per-mode reason → profile reasonRoles → coil-line default
   (v1.1: COIL_CHANGE / WAIT_COIL) → the role name. */
export function reasonResolver({ proc = {}, avail = {}, roles = {}, coil = false }) {
  const explicit = { setup: proc.setupReason, changeover: proc.changeoverReason, turnaround: proc.turnaroundReason, starved: avail.starvedReason };
  const coilDefault = coil ? { setup: 'COIL_CHANGE', starved: 'WAIT_COIL' } : {};
  const cache = {};
  return role => {
    if (role in cache) { return cache[role]; }
    const r = ROLE[role] || role;
    return (cache[role] = explicit[role] ?? roles[r] ?? coilDefault[role] ?? r);
  };
}

export class Machine {
  constructor(engine, m, rng) {
    this.engine = engine;
    this.m = m;
    this.code = m.code; this.name = m.name; this.key = m.key; this.path = m.path;
    this.siteCode = m.siteCode; this.areaCode = m.areaCode; this.lineCode = m.lineCode;
    this.archetype = m.archetype; this.archetypeName = m.archetypeName;
    this.proc = m.process;
    this.ptype = m.process.type;
    this.mode = engine.opts.modes?.[m.code] || m.mode;
    this.plc = m.plc;
    this.avail = m.availability || {};
    this.qual = m.quality || {};
    this.rng = rng;
    this.rProc = rng.fork('process');
    this.rAvail = rng.fork('availability');
    this.rQual = rng.fork('quality');
    this.rMes = rng.fork('mes');
    /* its process clock and its sampling (irregular), exact while the irregularity tunable is 0 */
    const level = () => engine.tun.irregularity;
    this.pace = new Pace(rng.fork('pace'), this.ptype === 'cyclic' ? 'machine' : 'strip', level);
    this.scan = new ScanTiming(rng.fork('scan'), level);
    const rf = { rand: this.rProc.rand, gauss: this.rProc.gauss };
    this.reasons = engine.plant.reasons || {};
    const coil = engine.plant.unitOfWork?.kind === 'coil';
    this.reasonFor = reasonResolver({ proc: this.proc, avail: this.avail, roles: engine.reasonRoles, coil });
    this.followsShifts = m.followsShifts !== false;
    /* coil-fed: strip lines, and cyclic presses with pitchM (v1.2). Their uow is a coil that depletes. */
    this.coilFed = this.ptype === 'continuousStrip' || (this.ptype === 'cyclic' && this.proc.pitchM > 0);
    this.slitting = this.ptype === 'continuousStrip' && this.proc.slitting ? this.proc.slitting : null;

    /* ── expression scopes ── */
    /* roofing state for module expressions (`roof.*`; contracts/roll-former-hmi.md), shared by every scope */
    this.roofCtx = { bundlePieces: 0, bundleFull: 0, bundleKg: 0, bundlerState: 0, printerStatus: 0, labelsRemaining: 0, printedSeq: 0 };
    this.wuObj = {};
    this.ctx = this._newCtx(m.params, {}, this.wuObj);
    this.scope = { key: m.key, code: m.code, moduleCode: '', ctx: this.ctx, sig: this.ctx.sig, machine: this, engine, signals: [] };
    this.scopes = [this.scope];
    this.moduleScopes = new Map();
    for (const mod of m.modules) {
      const ctx = this._newCtx(mod.params, {}, this.wuObj);
      const sc = { key: mod.key, code: mod.code, moduleCode: mod.code, ctx, sig: ctx.sig, machine: this, engine, signals: [], mod };
      this.scopes.push(sc);
      this.moduleScopes.set(mod.key, sc);
    }

    /* ── signals ── */
    this.signals = [];
    const addSig = (def, sc, parentPath) => {
      const path = parentPath + '/' + def.name;
      const i = engine.tagIndex.get(path);
      if (i === undefined) { throw new Error('no resolved tag for ' + path); }
      const s = new SignalRt(def, sc, engine.tags[i], i, rng.fork('sig:' + path), engine.stepMs);
      s.machine = this;
      sc.signals.push(s);
      this.signals.push(s);
      return s;
    };
    for (const def of m.signals) { addSig(def, this.scope, m.path); }
    for (const mod of m.modules) { const sc = this.moduleScopes.get(mod.key); for (const def of mod.signals) { addSig(def, sc, mod.path); } }
    this.signalByScopeName = new Map();
    for (const s of this.signals) { this.signalByScopeName.set(s.scope.key + '|' + s.name, s); }

    /* ── event subscriptions ── */
    this.subs = new Map();
    const sub = (ev, fn) => { if (!ev) { return; } if (!this.subs.has(ev)) { this.subs.set(ev, []); } this.subs.get(ev).push(fn); };
    for (const s of this.signals) {
      if (s.on) { sub(s.on, n => s.onEvent(n)); }
      if (s.resetOn) { sub(s.resetOn, () => s.onReset()); }
    }

    /* ── failure modes ── */
    this.failures = m.failureModes.map(f => {
      const sc = f.moduleKey ? this.moduleScopes.get(f.moduleKey) : this.scope;
      const fm = new FailureRt(f, this, sc, rng.fork('fm:' + (f.moduleKey || '') + ':' + f.id));
      for (const e of f.effects) {
        const s = this._resolveSignalRef(sc, e.signal);
        if (!s) { engine.warn(this.code + ': failure ' + f.id + ' effect on unknown signal ' + e.signal); continue; }
        const eff = { fm, mode: e.mode === 'add' ? 0 : 1, shape: e.shape, fMag: compileValue(e.magnitude, { rand: fm.rng.rand, gauss: fm.rng.gauss }), signal: s };
        if (e.shape === 'noise') { eff.mode = 2; }
        /* applyTo 'target' only means something for a behaviour with a target (follow/thermal/integrate) */
        if (e.applyTo === 'target' && eff.mode !== 2 && ['follow', 'thermal', 'integrate'].includes(s.def.behavior.type)) { s.targetEffects.push(eff); }
        else { s.effects.push(eff); }
        fm.effects.push(eff);
      }
      if (f.usageDriven) { fm.usageSignal = this._resolveSignalRef(sc, f.usageDriven.signal); }
      return fm;
    });
    this.failureById = new Map(this.failures.map(f => [f.id, f]));

    /* ── alarms ── */
    this.alarms = m.alarms.map(a => {
      const sc = a.moduleKey ? this.moduleScopes.get(a.moduleKey) : this.scope;
      return { def: a, scope: sc, fWhen: a.when ? compile(a.when, rf) : null, whenActive: false, fmActive: 0, active: false, since: null };
    });

    /* ── quality characteristics ── */
    this.chars = (this.qual.characteristics || []).map(c => ({
      def: c, name: c.name, fTarget: compileValue(c.target, rf),
      fLsl: c.lsl === undefined ? null : compileValue(c.lsl, rf), fUsl: c.usl === undefined ? null : compileValue(c.usl, rf),
      every: c.sampleEvery || 1, everyMs: (c.everyMin || 60) * 60000, nextMs: 0
    }));
    this.hasIntervalChars = this.chars.some(c => c.def.per === 'interval');

    /* ── standard tags ── */
    const std = name => engine.tagIndex.get(m.path + '/' + name);
    this.std = {
      State: std('Status/State'), StateName: std('Status/StateName'), Reason: std('Status/Reason'), Mode: std('Status/Mode'),
      UowId: std('Status/UowId'), JobId: std('Status/JobId'), CutLineSeq: std('Status/CutLineSeq'), Speed: std('Status/Speed'),
      GoodCount: std('Status/GoodCount'), ScrapCount: std('Status/ScrapCount'), RunHours: std('Status/RunHours'), Phase: std('Status/Phase'),
      EventsSeq: std('Events/Seq'), EventsRing: std('Events/Ring'),
      FactsSeq: std('PLC/Facts/Seq'), FactsRing: std('PLC/Facts/Ring'),
      CmdRequest: std('PLC/Cmd/Request'), CmdLastSeq: std('PLC/Cmd/LastSeq'), CmdLastResult: std('PLC/Cmd/LastResult')
    };
    const stdMs = engine.tags[this.std.State].sampleMs || 1000;
    this.stdSteps = Math.max(1, Math.round(stdMs / engine.stepMs));

    /* ── catalogue for this machine ── */
    const prods = engine.plant.products || [];
    this.products = prods.filter(p => !p.workUnits || !p.workUnits.length || p.workUnits.includes(m.key));
    this.materials = engine.plant.materials || [];
    this.materialByCode = new Map(this.materials.map(x => [x.code, x]));

    /* process compiled fields */
    this.fNominal = compileValue(this.proc.nominalSpeed ?? this.proc.nominalCpm ?? this.proc.nominalRate ?? 1, rf);
    this.phaseSp = this.ptype === 'batch' ? this.proc.phases.map(ph => Object.entries(ph.setpoints || {}).map(([k, v]) => [k, compileValue(v, rf)])) : [];
    this.curSp = null;

    /* ── runtime state ── */
    const seq0 = engine.opts.seqBase ?? 0;
    /* After a restart: continue from the persisted seqs. If the last persist was not a clean shutdown,
       facts emitted after it were lost — skip a margin so ids are never reused (a visible gap instead). */
    const resume = engine.opts.resumeSeqs?.[m.code] || null;
    const margin = resume && !resume.clean ? 1 : 0;
    this.eventsSeq = Math.max(seq0, resume ? (resume.events || 0) + margin * 1000 : 0);
    this.factsSeq = Math.max(seq0, resume ? (resume.facts || 0) + margin * 100 : 0);
    this.cmdLastSeq = isSeq(resume?.cmdLastSeq) ? resume.cmdLastSeq : 0;   /* an older version could save one no command can pass */
    this.cmdLastResult = '';
    this.cmdRequest = '';
    this.eventRing = []; this.eventHist = []; this._eventsJson = '[]';
    this.factRing = []; this.factHist = []; this._factsJson = '[]';
    this.cmdHist = [];
    this.stateName = 'Idle'; this.reason = null; this.stateSince = engine.now;
    this.producing = false;
    this.speed = 0; this.targetSpeed = 0; this.speedLimit = Infinity; this.paceLimit = Infinity;
    this.nominal = 0;
    this.goodCount = 0; this.scrapCount = 0;
    this.runHours = 0;
    this.stops = [];                /* { kind, state, reason, until, fm?, alarm? } */
    this.paused = false;
    this.coupling = null;           /* { state, reason } set by the engine from line coupling */
    this.uow = null;
    this.uowCount = 0;
    this.job = null;                /* MES job */
    this.cutLine = null;            /* { workOrderNumber, sequence, lengthM, quantity, done, scrap, packing } */
    this.interrupted = null;
    this.cutSeqAuto = 0;
    this.sinceCut = 0;
    this.cycleAcc = 0; this.flowAcc = 0;
    this.pieceIdx = 0; this.cycleIdx = 0; this.uowPieces = 0;
    this.bundleCount = 0; this.stackCount = 0;
    this.countBatch = { pieces: 0, scrap: 0, firstT: null, key: null, wo: null, seq: null, len: null, packing: false };
    this.tooling = null; this.pendingTooling = null;
    this.product = null;
    this.uowSinceChangeover = 0;
    this.nextChangeoverEvery = this.rProc.intRange(this.proc.changeoverEveryUow, Infinity);
    this.starveChecked = false;
    this.activity = null;
    this.batch = null;
    this.minorStopCountdownMin = this.avail.minorStopMtbfMin ? this.rAvail.exp(this.avail.minorStopMtbfMin) : Infinity;
    this.mesPending = null;          /* autoMes: next command time */
    this.autoMesJobs = 0;
    this.lastAlarmEvalMs = -Infinity;
    /* roofing PLC (plc.roofing): permissive, job download, bundles, pause, PackState (sim/src/roofing.mjs) */
    this.roof = m.plc.roofing ? new RoofingPlc(this, m.plc.roofing) : null;
  }

  _newCtx(params, sig, wu) {
    return {
      speed: 0, speedPct: 0, running: 0, load: 0, state: 'Idle', ambient: 20, t: 0, hour: 0, shift: 0,
      phase: '', sp: {}, uow: {}, job: {}, cutLength: 0, param: { ...params }, sig, wu, peer: this.engine.peerObj, product: {}, roof: this.roofCtx
    };
  }

  /* uow / job / cutLength / phase / sp change inside a step (mount, cut line, phase): write them to
     the machine AND every module context at once, so module behaviours reacting to the events fired
     right after (uowStart, …) see the new values, not last tick's (bug E2). */
  _ctxSet(k, v) {
    this.ctx[k] = v;
    for (let i = 1; i < this.scopes.length; i++) { this.scopes[i].ctx[k] = v; }
  }

  /* product.<attr>: the MES job's product, else the product the machine is running autonomously */
  _setProductCtx() {
    const code = this.job?.productCode ?? null;
    const p = code !== null ? (this.products.find(x => x.code === code) || (this.engine.plant.products || []).find(x => x.code === code) || { code }) : this.product;
    this.ctx.product = p ? { ...(p.attributes || {}), code: p.code, ...(p.toolingCode !== undefined ? { toolingCode: p.toolingCode } : {}) } : {};
    for (let k = 1; k < this.scopes.length; k++) { this.scopes[k].ctx.product = this.ctx.product; }
  }

  /* "Name" in the same scope, or "<ModuleKey>/<Name>" from the machine scope */
  _resolveSignalRef(sc, ref) {
    if (ref.includes('/')) {
      const [modKey, name] = ref.split('/');
      return this.signalByScopeName.get(modKey + '|' + name) || null;
    }
    return this.signalByScopeName.get(sc.key + '|' + ref) || null;
  }

  /* ───────────────────────────── init ───────────────────────────── */
  init(t) {
    this.stateSince = t;
    this._refreshCtx(t);
    for (const s of this.signals) { s.init(); }
    this.runHours = Math.round(this.rAvail.uniform(1000, 8000) * 10) / 10;
    for (const sc of this.scopes) { for (const s of sc.signals) { sc.sig[s.name] = s.out; } }
    for (const s of this.scope.signals) { this.wuObj[s.name] = s.out; }
    this._commitStd();
    this.product = this.products.length ? this.rProc.pick(this.products) : null;
    this._setProductCtx();
    this.tooling = this.product?.toolingCode || null;
    if (this.mode === 'mesDriven') { this._setActivity(this._waitActivity(), t); }
    else { this._setActivity({ type: 'timer', state: 'Idle', reason: null, remaining: Math.round(this.rProc.uniform(0, 10) * 60000), next: tt => this._nextAuto(tt) }, t); }
    this._applyState(t);
  }

  /* ───────────────────────────── step ───────────────────────────── */
  step(tPrev, t, dt) {
    const eng = this.engine;
    /* 1. stops & alarms */
    if (this.stops.length) { this._expireStops(t); }
    if (this.alarms.length && t - this.lastAlarmEvalMs >= 1000) { this.lastAlarmEvalMs = t; this._evalAlarms(t); }
    /* 2. hold */
    let hold = null, slow = false;
    for (let k = 0; k < this.stops.length; k++) {
      const s = this.stops[k];
      if (s.state === 'Fault' || s.state === 'Maintenance') { hold = s; break; }
      if (s.state === 'Slow') { slow = true; }
    }
    if (!hold) {
      const pd = this.followsShifts ? eng.plannedDownNow : null;
      if (pd) { hold = pd; }
      else if (this.paused) { hold = { state: 'Idle', reason: this.reasonFor('operator') }; }
      else if (this.coupling && this.activity && this.activity.producing) { hold = this.coupling; }
    }
    if (this.roof) { const rh = this.roof.holdFor(t); if (rh && (!hold || rh.state === 'Fault')) { hold = rh; } }
    this.slow = slow;
    /* 3. advance */
    if (!hold) { this._advance(tPrev, t, dt); }
    else { this.speed = 0; }
    /* 4. state */
    let st, reason;
    if (hold) { st = hold.state; reason = hold.reason ?? null; }
    else {
      st = this.activity.state; reason = this.activity.reason ?? null;
      if (slow && st === 'Running') { st = 'Slow'; }
    }
    this._setState(st, reason, t);
    /* 5. usage, failures, minor stops, count timer */
    const running = st === 'Running' || st === 'Slow';
    const runH = running ? dt / 3600 : 0;
    if (running) { this.runHours += runH; }
    const fr = eng.tun.faultRate;
    for (let k = 0; k < this.failures.length; k++) { this.failures[k].advance(t, runH, fr); }
    if (running && this.minorStopCountdownMin !== Infinity && fr > 0) {
      this.minorStopCountdownMin -= dt / 60 * fr;
      if (this.minorStopCountdownMin <= 0) {
        this.minorStopCountdownMin = this.rAvail.exp(this.avail.minorStopMtbfMin);
        const reasons = this.avail.minorStopReasons && this.avail.minorStopReasons.length ? this.avail.minorStopReasons : [this.reasonFor('minorStop')];
        const dur = this.rAvail.range(this.avail.minorStopDurationMin, 3) * 60000;
        this.stops.push({ kind: 'minor', state: 'Fault', reason: this.rAvail.pick(reasons), until: t + dur });
      }
    }
    if (running && this.hasIntervalChars) {
      for (const c of this.chars) { if (c.def.per === 'interval' && t >= c.nextMs) { c.nextMs = t + c.everyMs; this._measure(c, t); } }
    }
    const cb = this.countBatch;
    if (cb.firstT !== null && t - cb.firstT >= this.plc.countBatchSec * 1000) { this._flushCount(t); }
    if (eng.autoMes && this.mode === 'mesDriven') { this._autoMes(t); }
    if (this.roof) { this.roof.tick(t); }
  }

  /* when this step's samples were taken, and whether they get through at all */
  scanAt(t) { this.silent = this.scan.gap(t); this.sampledAt = Math.round(t - this.scan.lateBy(t, this.engine.stepMs)); }

  /* ───────────────────────────── activities ───────────────────────────── */
  _setActivity(a, t) {
    this.activity = a;
    if (a.onStart) { a.onStart(t); }
  }

  _advance(tPrev, t, dt) {
    const a = this.activity;
    const dtMs = t - tPrev;
    switch (a.type) {
      case 'timer':
        this.speed = 0;
        a.remaining -= dtMs;
        if (a.remaining <= 0) { this._endActivity(a, t); }
        return;
      case 'wait':           /* indefinite (MES): re-plan every step */
        this.speed = 0;
        if (this.mode === 'mesDriven') { const n = this._nextMes(t, true); if (n) { this._setActivity(n, t); } }
        else { this._nextAuto(t); }
        return;
      case 'thread': {
        this.speed = this.proc.threadSpeed || 10;
        const d = this.speed * dt / 60;
        a.remainingM -= d;
        if (this.uow) { this._consume(d); }
        if (a.remainingM <= 0) { if (this.uow) { this.uow.threaded = true; } this._endActivity(a, t); }
        return;
      }
      case 'run':
        if (this.ptype === 'continuousStrip') { this._runStrip(tPrev, t, dt); }
        else if (this.ptype === 'cyclic') { this._runCyclic(tPrev, t, dt); }
        else if (this.ptype === 'continuousFlow') { this._runFlow(tPrev, t, dt); }
        return;
      case 'phase':
        a.remaining -= dtMs;
        this.speed = a.producing ? 1 : 0;   /* batch: speed = speedPct = 1 in a producing phase */
        if (a.remaining <= 0) { this._endActivity(a, t); }
        return;
    }
  }

  _endActivity(a, t) {
    if (a.onEnd) { a.onEnd(t); }
    if (this.activity !== a) { return; }   /* onEnd already chose the next activity */
    if (a.next) { a.next(t); }
    else if (this.mode === 'mesDriven') { this._setActivity(this._nextMes(t, false) || this._waitActivity(), t); }
    else { this._nextAuto(t); }
  }

  _waitActivity() {
    const reason = this.cutLine && !this.cutLine.finished && !this.uow ? this.reasonFor('starved') : this.reasonFor('waitJob');
    return { type: 'wait', state: 'Starved', reason };
  }

  _timer(state, reason, ms, extra = {}) { return { type: 'timer', state, reason, remaining: Math.max(0, ms), ...extra }; }

  /* ── autonomous controller ── */
  _nextAuto(t) {
    const p = this.ptype;
    if (p === 'batch') { return this._nextBatch(t); }
    if (!this.uow) {
      if (!this.starveChecked) {
        this.starveChecked = true;
        if (this.uowCount > 0 && this.rAvail.chance(this.avail.starvedProb || 0)) {
          return this._setActivity(this._timer('Starved', this.reasonFor('starved'), this.rAvail.range({ min: 5, max: 30 }) * 60000), t);
        }
      }
      /* every changeoverEveryUow units of work (all process types, incl. continuousFlow v1.2); without it
         an autonomous machine keeps its product and never changes over */
      if (this.uowSinceChangeover >= this.nextChangeoverEvery && this.proc.changeoverMin) {
        return this._setActivity(this._changeoverActivity(this._pickProduct(), t), t);
      }
      this._mount(this._newUow(t), t);
      this.starveChecked = false;
    }
    const u = this.uow;
    /* an autonomous slitter plans its own slit run for each master, before threading */
    if (this.slitting && !this.cutLine?.slit) { this._loadSlitRun(this._planSlitPattern(t, this.rProc), t); }
    if (!u.setupDone) {
      const setupMs = (p === 'continuousFlow' ? 0 : this.rProc.range(this.proc.setupMin, 0) * 60000);
      return this._setActivity(this._timer('Changeover', this.reasonFor('setup'), setupMs, { onEnd: () => { u.setupDone = true; } }), t);
    }
    if (p === 'continuousStrip' && !u.threaded) { return this._setActivity(this._threadActivity(), t); }
    if (p === 'continuousStrip' || p === 'cyclic') { if (!this.cutLine || this.cutLine.finished) { this._newAutoCutLine(t); } }
    this._setActivity({ type: 'run', state: 'Running', reason: null, producing: true }, t);
  }

  _threadActivity() { return { type: 'thread', state: 'Starting', reason: null, producing: true, remainingM: THREAD_LENGTH_M }; }

  _changeoverActivity(product, t) {
    const newTooling = product?.toolingCode || this.pendingTooling?.toolingCode || null;
    return this._timer('Changeover', this.reasonFor('changeover'), this.rProc.range(this.proc.changeoverMin, 30) * 60000, {
      onStart: tt => { this._fire('changeoverStart', 1); this._prod(tt, 'changeover_start', { detail: JSON.stringify({ from: this.tooling, to: newTooling, product: product?.code ?? null }) }); },
      onEnd: tt => {
        this.uowSinceChangeover = 0;
        this.nextChangeoverEvery = this.rProc.intRange(this.proc.changeoverEveryUow, Infinity);
        if (product) { this.product = product; this._setProductCtx(); }
        if (newTooling !== null) { this.tooling = newTooling; }
        this._fire('changeoverEnd', 1);
        this._prod(tt, 'changeover_end', { detail: JSON.stringify({ tooling: this.tooling, product: this.product?.code ?? null }) });
        /* changeovers do not fire toolChange (profile.md v1.1); SelectTooling does */
        if (this.pendingTooling) {
          const pt = this.pendingTooling; this.pendingTooling = null;
          this._fact(tt, 'ToolingChanged', { toolingCode: pt.toolingCode });
          this._toolChange(tt);
        }
      }
    });
  }

  _toolChange(t) { this._fire('toolChange', 1); this._prod(t, 'tool_change', { detail: JSON.stringify({ tooling: this.tooling }) }); }

  _pickProduct() {
    if (!this.products.length) { return null; }
    if (this.products.length === 1) { return this.products[0]; }
    let p = this.rProc.pick(this.products);
    if (p === this.product) { p = this.rProc.pick(this.products); }
    return p;
  }

  _pickMaterial() {
    const codes = this.product?.materialCodes;
    const pool = codes && codes.length ? this.materials.filter(x => codes.includes(x.code)) : this.materials;
    return pool.length ? this.rProc.weighted(pool) : null;
  }

  /* a new unit of work (autonomous) — ids from the engine (deterministic) */
  _newUow(t, over = null) {
    const mat = over?.materialCode ? (this.materialByCode.get(over.materialCode) || { code: over.materialCode, attributes: {} }) : this._pickMaterial();
    const attrs = { ...(mat?.attributes || {}) };
    const u = { id: over?.lotNumber || this.engine.newUowId(t, this), materialCode: mat?.code || '', attrs, setupDone: false, threaded: false, startMs: t, mults: 0 };
    const dens = this.proc.densityKgM3 || 7850;
    const coilGeometry = () => {
      const th = over?.thicknessMm ?? attrs.thicknessMm ?? 0.5;
      const wd = over?.widthMm ?? attrs.widthMm ?? 1000;
      attrs.thicknessMm = th; attrs.widthMm = wd;
      return dens * (th / 1000) * (wd / 1000);          /* kg per metre of strip */
    };
    if (this.ptype === 'continuousStrip') {
      const kgPerM = coilGeometry();
      const w = over?.weightKg ?? Math.round(this.rProc.range(this.proc.uowWeightKg, 5000));
      u.lengthM = over?.lengthM ?? w / kgPerM;
      u.weightKg = w;
      u.mults = over?.mults ?? (this.proc.multsPerPass && !this.slitting ? this.rProc.intRange(this.proc.multsPerPass, 1) : 0);
    } else if (this.ptype === 'cyclic') {
      if (this.coilFed) {
        /* pitchM (v1.2): a coil-fed press consumes pitchM per cycle; the coil runs length / pitch cycles */
        const kgPerM = coilGeometry();
        const pitch = this.proc.pitchM;
        if (over) { u.lengthM = over.lengthM ?? over.weightKg / kgPerM; u.weightKg = over.weightKg ?? u.lengthM * kgPerM; }
        else { u.lengthM = this.rProc.intRange(this.proc.uowCycles, 500) * pitch; u.weightKg = u.lengthM * kgPerM; }
        u.cycles = Math.max(1, Math.floor(u.lengthM / pitch + 1e-9));
      } else {
        u.cycles = over ? Infinity : this.rProc.intRange(this.proc.uowCycles, 500);
      }
      u.cyclesDone = 0;
    } else if (this.ptype === 'continuousFlow') {
      u.remainingMs = this.rProc.range(this.proc.uowDurationMin, 60) * 60000;
      u.durationMs = u.remainingMs; u.qty = 0;
    }
    if (u.lengthM !== undefined) { u.remainingM = u.lengthM; u.runM = 0; u.kgPerM = u.weightKg / u.lengthM; }
    for (const [k, v] of Object.entries(over || {})) { if (!(k in attrs) && k !== 'lotNumber' && v !== undefined) { attrs[k] = v; } }
    /* engine-provided uow fields (v1.2): lengthM / weightKg are what is left on the coil (full at uowStart) */
    attrs.mults = u.mults;
    if (u.lengthM !== undefined) { attrs.lengthM = r6(u.lengthM); attrs.weightKg = Math.round(u.weightKg * 10) / 10; }
    return u;
  }

  _mount(u, t) {
    this.uow = u;
    this.uowCount++;
    this.uowSinceChangeover++;
    this.uowPieces = 0;
    this.sinceCut = 0;
    this.cycleAcc = 0;
    this._ctxSet('uow', { id: u.id, materialCode: u.materialCode, ...u.attrs });
    this._fire('uowStart', 1);
    this._prod(t, this.ptype === 'batch' ? 'batch_start' : 'uow_start', { qty: u.cycles ?? null, lengthM: u.lengthM ?? null, weightKg: u.weightKg ?? null, detail: JSON.stringify({ materialCode: u.materialCode, ...u.attrs }) });
    if (this.roof) { this.roof.onCoilMount(t); }
  }

  _unmount(t) {
    const u = this.uow;
    if (!u) { return; }
    this._flushCount(t);
    this._fire('uowEnd', 1);
    if (this.onUowEnd) { for (const f of this.onUowEnd) { f(); } }   /* line buffers fed by a batch upstream */
    if (!this._uowMeasured) { for (const c of this.chars) { if (c.def.per === 'uow') { this._measure(c, t); } } }
    this._uowMeasured = false;
    const payload = { qty: this.uowPieces, lengthM: u.runM ?? null, weightKg: u.weightKg ?? null, detail: JSON.stringify({ materialCode: u.materialCode, remainingM: u.remainingM !== undefined ? r6(Math.max(0, u.remainingM)) : undefined }) };
    this._prod(t, this.ptype === 'batch' ? 'batch_end' : 'uow_end', payload);
    if (this.mode === 'mesDriven' && this.coilFed) {
      const remKg = u.lengthM ? Math.max(0, u.remainingM) / u.lengthM * u.weightKg : 0;
      this._fact(t, 'CoilEnd', { lotNumber: u.id, remainingKg: Math.round(remKg * 10) / 10, lengthRunM: Math.round(u.runM * 100) / 100 });
    }
    this.uow = null;
    this._ctxSet('uow', {});
  }

  /* strip (or pitch) consumed from the coil; uow.lengthM / uow.weightKg in the context deplete with it */
  _consume(d) {
    const u = this.uow;
    u.runM += d; u.remainingM -= d;
    const c = this.ctx.uow;     /* the same object is shared with every module context */
    const rem = u.remainingM > 0 ? u.remainingM : 0;
    c.lengthM = Math.round(rem * 1000) / 1000;
    c.weightKg = Math.round(rem * u.kgPerM * 10) / 10;
  }

  /* ── autonomous cut lines (strip/cyclic) ── */
  _newAutoCutLine(t) {
    if (this.cutLine && !this.cutLine.finished) { return; }
    const len = this.ptype === 'continuousStrip' && this.proc.pieceLengthM ? Math.round(this.rProc.range(this.proc.pieceLengthM) * 1000) / 1000 : null;
    const qty = this.rProc.intRange(this.proc.piecesPerCutLine, this.ptype === 'cyclic' ? 1e9 : 100);
    this.cutLine = { workOrderNumber: null, sequence: ++this.cutSeqAuto, lengthM: len, quantity: qty, done: 0, scrap: 0, packing: false, finished: false, auto: true };
    this._ctxSet('cutLength', len ?? 0);
    this._ctxSet('job', {});
    if (this.ptype === 'continuousStrip') { this._prod(t, 'cut_line_start', { seq: this.cutLine.sequence, qty, lengthM: len }); }
  }

  /* strip speed this step: ramp toward nominal (× Slow, capped by line coupling) */
  _stripSpeed(dt) {
    this.nominal = num(this.fNominal(this.ctx));
    let target = this.nominal * (this.slow ? SLOW_FACTOR : 1);
    if (target > this.speedLimit) { target = this.speedLimit; }
    this.targetSpeed = target;
    target *= Math.min(this.pace.advance(dt) / dt, this.paceLimit);
    const accel = this.nominal / Math.max(0.001, this.proc.accelSec || 0.001);
    let sp = this.speed + accel * dt;
    if (sp > target) { sp = target; }
    this.speed = sp;
    return sp;
  }

  /* ───────────── slit runs (plc-interface.md § Slit runs, v1.2) ─────────────
   * A run slits the mounted master into strands = Σ coilsAcross. The master is cut in drops of
   * dropLengthM: floor(remaining / drop) drops, the last one absorbing the remainder, so every metre
   * after the run is loaded lands in a drop and the slit + trim weights add up to the master's. */

  /* autonomous / autoMes: a pattern from slitting.lanesPerRun and the product catalogue */
  _planSlitPattern(t, rng) {
    const s = this.slitting;
    const u = this.uow;
    const master = u.attrs.widthMm;
    const usable = master - 2 * (s.minEdgeTrimMm || 0);
    const maxStrands = Math.max(1, (s.maxKnives || 16) - 1);
    const nl = Math.max(1, Math.min(maxStrands, rng.intRange(s.lanesPerRun, 1)));
    const lanes = [];
    let used = 0;
    for (let k = 0; k < nl; k++) {
      const prod = this.products.length ? rng.pick(this.products) : null;
      let w = num(prod?.attributes?.slitWidthMm ?? prod?.attributes?.widthMm);
      if (!(w > 0 && w < master)) { w = Math.round(rng.uniform(60, 400)); }
      if (used + w > usable) { break; }
      lanes.push({ sequence: k + 1, workOrderNumber: 'SIM-WO-' + this.code + '-' + Math.floor(t / 60000) + '-' + (k + 1), productCode: prod?.code ?? null, widthMm: w, coilsAcross: 1 });
      used += w;
    }
    if (!lanes.length) { const w = Math.max(1, Math.floor(usable)); lanes.push({ sequence: 1, workOrderNumber: 'SIM-WO-' + this.code + '-' + Math.floor(t / 60000) + '-1', productCode: null, widthMm: w, coilsAcross: 1 }); used = w; }
    /* add coils across, round robin, while knives and width allow */
    let strands = lanes.length;
    for (let grew = true; grew;) {
      grew = false;
      for (const l of lanes) { if (strands < maxStrands && used + l.widthMm <= usable) { l.coilsAcross++; strands++; used += l.widthMm; grew = true; } }
    }
    return { runCode: 'SR-' + this.code + '-' + Math.floor(t / 60000), masterWidthMm: master, usedWidthMm: used, trimWidthMm: master - used, lanes };
  }

  _loadSlitRun(p, t) {
    const u = this.uow;
    const strandList = [];
    for (const l of p.lanes) { for (let k = 0; k < l.coilsAcross; k++) { strandList.push({ laneSequence: l.sequence, workOrderNumber: l.workOrderNumber, widthMm: l.widthMm, strand: strandList.length + 1 }); } }
    const total = Math.max(0, u.remainingM);
    const dropLen = Math.max(1, this.rProc.range(this.slitting?.dropLengthM, total || 1));
    const run = {
      runCode: String(p.runCode), masterWidthMm: p.masterWidthMm, usedWidthMm: p.usedWidthMm, trimWidthMm: p.trimWidthMm,
      lanes: p.lanes.map(l => ({ sequence: l.sequence, workOrderNumber: l.workOrderNumber, widthMm: l.widthMm, coilsAcross: l.coilsAcross, producedCoils: 0, producedKg: 0 })),
      strands: strandList.length, strandList, dropLen, nDrops: Math.max(1, Math.floor(total / dropLen + 1e-9)), dropsDone: 0,
      startRunM: u.runM, cutM: 0, kgPerM: u.kgPerM, trimKg: 0
    };
    u.mults = run.strands;
    this.ctx.uow.mults = run.strands;
    this.cutLine = { slit: run, workOrderNumber: null, sequence: null, lengthM: dropLen, quantity: Infinity, done: 0, scrap: 0, packing: false, finished: false, auto: this.mode !== 'mesDriven' };
    this.sinceCut = 0;
    this._ctxSet('cutLength', dropLen);
    this._prod(t, 'cut_line_start', { qty: run.nDrops * run.strands, lengthM: dropLen, detail: JSON.stringify({ runCode: run.runCode, strands: run.strands, drops: run.nDrops, lanes: run.lanes.map(l => ({ sequence: l.sequence, workOrderNumber: l.workOrderNumber, widthMm: l.widthMm, coilsAcross: l.coilsAcross })) }) });
    if (this.activity.type === 'wait') { this._setActivity(this._nextMes(t, false) || this._waitActivity(), t); }
    return run;
  }

  _runSlit(tPrev, t, dt) {
    const u = this.uow;
    const run = this.cutLine.slit;
    const sp = this._stripSpeed(dt);
    let d = sp * dt / 60;
    if (d <= 0) { return; }
    if (d >= u.remainingM) { d = Math.max(0, u.remainingM); }
    this._consume(d);
    const pos = u.runM - run.startRunM;
    while (run.dropsDone < run.nDrops - 1 && pos - run.cutM >= run.dropLen - 1e-9) {
      run.cutM += run.dropLen;
      this._slitDrop(run.dropLen, t);
    }
    if (u.remainingM <= 1e-9) {
      this._slitDrop(Math.max(0, pos - run.cutM), t);   /* the last drop takes the remainder */
      run.cutM = pos;
      this._slitRunDone(t);
      this._unmount(t);
      if (this.activity.type === 'run') { this._endActivity(this.activity, t); }
      else if (this.activity.type === 'wait') { this._setActivity(this._waitActivity(), t); }
    }
  }

  _slitDrop(len, t) {
    const run = this.cutLine.slit;
    run.dropsDone++;
    const lengthM = Math.round(len * 1000) / 1000;
    const bad = this._produce(run.strands, t, lengthM);
    const byLane = new Map(run.lanes.map(l => [l.sequence, l]));
    for (const s of run.strandList) {
      const kg = Math.round(run.kgPerM * s.widthMm / run.masterWidthMm * len * 1000) / 1000;
      const lane = byLane.get(s.laneSequence);
      lane.producedCoils++; lane.producedKg += kg;
      this._fact(t, 'SlitCoil', { runCode: run.runCode, laneSequence: s.laneSequence, workOrderNumber: s.workOrderNumber, strand: s.strand, widthMm: s.widthMm, lengthM, weightKg: kg, postingKey: this.code + ':' + (this.factsSeq + 1), good: bad === 0 });
    }
    const trimKg = Math.round(run.kgPerM * run.trimWidthMm / run.masterWidthMm * len * 1000) / 1000;
    run.trimKg += trimKg;
    this._fact(t, 'SlitTrim', { runCode: run.runCode, weightKg: trimKg, postingKey: this.code + ':' + (this.factsSeq + 1) });
  }

  _slitRunDone(t) {
    const run = this.cutLine.slit;
    this._flushCount(t);
    this._fact(t, 'SlitRunDone', { runCode: run.runCode, lanes: run.lanes.map(l => ({ sequence: l.sequence, producedCoils: l.producedCoils, producedKg: Math.round(l.producedKg * 1000) / 1000 })) });
    this._prod(t, 'cut_line_done', { qty: run.dropsDone * run.strands, detail: JSON.stringify({ runCode: run.runCode, drops: run.dropsDone, trimKg: Math.round(run.trimKg * 1000) / 1000 }) });
    this.cutLine = null;
    this._ctxSet('cutLength', 0);
  }

  /* ── strip run ── */
  _runStrip(tPrev, t, dt) {
    const u = this.uow;
    const cl = this.cutLine;
    if (!u || !cl || cl.finished) { this.speed = 0; this._endActivity(this.activity, t); return; }
    if (cl.slit) { this._runSlit(tPrev, t, dt); return; }
    const sp = this._stripSpeed(dt);
    let d = sp * dt / 60;
    if (d <= 0) { return; }
    const total = d;
    const cutLen = cl.lengthM || 0;
    let coilEnd = false;
    if (d >= u.remainingM) { d = u.remainingM; coilEnd = true; }
    let used = 0;
    if (cutLen > 0) {
      while (d > 0) {
        const need = cutLen - this.sinceCut;
        if (d >= need) {
          d -= need; used += need; this.sinceCut = 0;
          const tp = tPrev + (used / total) * (t - tPrev);
          this._produce(u.mults || 1, Math.round(tp), cutLen);
          if (cl.finished) { coilEnd = coilEnd && d <= 1e-9; break; }
        } else { this.sinceCut += d; used += d; d = 0; }
      }
    } else { used = d; }
    this._consume(used);
    const coilOut = u.remainingM <= 1e-9;
    if (coilOut && cutLen <= 0 && u.mults && !cl.finished) { this._produce(u.mults, t, u.lengthM); }   /* slitter: one pass per coil */
    if (cl.finished) { this._cutLineFinished(t); }
    if (coilOut) {
      this._unmount(t);
      if (this.activity.type === 'run') { this._endActivity(this.activity, t); }
      else if (this.activity.type === 'wait') { this._setActivity(this._waitActivity(), t); }
    }
  }

  /* ── cyclic run ── */
  _runCyclic(tPrev, t, dt) {
    const u = this.uow;
    const cl = this.cutLine;
    if (!u || !cl || cl.finished) { this.speed = 0; this._endActivity(this.activity, t); return; }
    this.nominal = num(this.fNominal(this.ctx));
    let cpm = this.nominal * (this.slow ? SLOW_FACTOR : 1);
    if (cpm > this.speedLimit) { cpm = this.speedLimit; }
    this.targetSpeed = cpm;
    /* in a short wait for the next part the machine keeps its speed but does no work */
    const add = cpm * Math.min(this.pace.advance(dt), this.paceLimit * dt) / 60;
    this.speed = cpm * Math.min(this.pace.runRate, this.paceLimit);
    const start = this.cycleAcc;
    this.cycleAcc += add;
    const ppc = this.proc.partsPerCycle || 1;
    let k = 0;
    while (this.cycleAcc >= 1) {
      this.cycleAcc -= 1; k++;
      const tp = Math.round(tPrev + ((k - start) / add) * (t - tPrev));
      this.cycleIdx++;
      u.cyclesDone++;
      this._fire('cycle', 1);
      /* per:'cycle' measurements: an out-of-spec cycle scraps its parts (bug E1) */
      let oos = 0;
      for (const c of this.chars) { if (c.def.per === 'cycle' && this.cycleIdx % c.every === 0 && !this._measure(c, tp)) { oos = ppc; } }
      this._produce(ppc, tp, null, false, oos);
      if (this.proc.pitchM > 0 && u.lengthM) { this._consume(this.proc.pitchM); }
      if (cl.finished || u.cyclesDone >= u.cycles) { this.cycleAcc = 0; break; }
    }
    if (u.cyclesDone >= u.cycles) { this._unmount(t); this._endActivity(this.activity, t); return; }
    if (cl.finished) { this._cutLineFinished(t); }
  }

  /* ── continuous flow ── */
  _runFlow(tPrev, t, dt) {
    const u = this.uow;
    if (!u) { this._endActivity(this.activity, t); return; }
    this.nominal = num(this.fNominal(this.ctx));
    let rate = this.nominal * (this.slow ? SLOW_FACTOR : 1);
    if (rate > this.speedLimit) { rate = this.speedLimit; }
    this.targetSpeed = rate;
    rate *= Math.min(this.pace.advance(dt) / dt, this.paceLimit);
    this.speed = rate;
    this.flowAcc += rate * dt / 60;
    const n = Math.floor(this.flowAcc);
    if (n > 0) { this.flowAcc -= n; this._produce(n, t, null); }
    u.remainingMs -= (t - tPrev);
    if (u.remainingMs <= 0) { this._unmount(t); this._endActivity(this.activity, t); }
  }

  /* ── batch ── */
  _nextBatch(t) {
    const pr = this.proc;
    if (!this.batch) {
      if (!this.starveChecked) {
        this.starveChecked = true;
        if (this.uowCount > 0) {
          if (this.rAvail.chance(this.avail.starvedProb || 0)) {
            return this._setActivity(this._timer('Starved', this.reasonFor('starved'), this.rAvail.range({ min: 5, max: 30 }) * 60000), t);
          }
          const ta = this.rProc.range(pr.turnaroundMin, 0) * 60000;
          if (ta > 0) { return this._setActivity(this._timer(pr.turnaroundState || 'Changeover', this.reasonFor('turnaround'), ta), t); }
        }
      }
      this.starveChecked = false;
      const u = this._newUow(t);
      u.setupDone = true;
      const qty = this.rProc.range(pr.batchQty, 1);
      const durs = pr.phases.map(ph => this.rProc.range(ph.durationMin, 10));
      const prodMin = pr.phases.reduce((a, ph, i) => a + (ph.producing ? durs[i] : 0), 0);
      this.batch = { qty, durs, idx: -1, rate: prodMin > 0 ? qty / prodMin : 0 };
      this.nominal = 1;
      this._mount(u, t);
    }
    const b = this.batch;
    b.idx++;
    if (b.idx >= pr.phases.length) {
      const qty = Math.round(b.qty);
      /* per:'uow' characteristics are measured before the batch is counted: out of spec scraps the batch */
      let oos = 0;
      for (const c of this.chars) { if (c.def.per === 'uow' && !this._measure(c, t)) { oos = qty; } }
      this._uowMeasured = true;
      this._produce(qty, t, null, true, oos);
      this._unmount(t);
      this.batch = null;
      this._ctxSet('phase', ''); this._ctxSet('sp', {}); this.curSp = null;
      return this._nextBatch(t);
    }
    const ph = pr.phases[b.idx];
    const sp = {};
    this.curSp = this.phaseSp[b.idx];
    for (const [k, f] of this.curSp) { sp[k] = num(f(this.ctx)); }
    this._ctxSet('phase', ph.name); this._ctxSet('sp', sp);
    const phState = ph.state || (ph.producing ? 'Running' : 'Changeover');
    this._fire('phaseStart:' + ph.name, 1);
    this._prod(t, 'phase_start', { detail: JSON.stringify({ phase: ph.name, setpoints: sp }) });
    this._setActivity({
      type: 'phase', state: phState, reason: phState === 'Running' || phState === 'Starting' ? null : ph.name.toUpperCase(),
      producing: !!ph.producing, remaining: b.durs[b.idx] * 60000, phase: ph.name,
      onEnd: tt => { this._fire('phaseEnd:' + ph.name, 1); this._prod(tt, 'phase_end', { detail: JSON.stringify({ phase: ph.name }) }); },
      next: tt => this._nextBatch(tt)
    }, t);
  }

  /* ───────────────────────────── production ───────────────────────────── */
  /* n pieces (or mults, or flow units, or a batch) at time t. Decides good/scrap, counts, events. */
  _produce(n, t, lengthM, wholeUnit = false, forcedOutOfSpec = 0) {
    const cl = this.cutLine;
    const q = this.qual;
    let scrap = 0, startup = 0, outOfSpec = Math.min(n, forcedOutOfSpec);
    const isMult = this.ptype === 'continuousStrip' && this.uow?.mults > 0;
    if (wholeUnit) {
      if (this.rQual.chance(q.scrapRate || 0)) { scrap = n; }
    } else if (n > 50) {
      const lam = n * (q.scrapRate || 0);
      scrap = Math.min(n, Math.max(0, Math.round(lam + Math.sqrt(lam) * this.rQual.normal())));
    } else if (isMult) {
      if (this.uowPieces < (q.startupScrapPieces || 0)) { startup = n; }
      else if (this.rQual.chance(q.scrapRate || 0)) { scrap = n; }
    } else {
      for (let k = 0; k < n; k++) {
        if (this.uowPieces + k < (q.startupScrapPieces || 0)) { startup++; }
        else if (this.rQual.chance(q.scrapRate || 0)) { scrap++; }
      }
    }
    /* per-piece measurements (out of spec → scrap) */
    const before = this.pieceIdx;
    this.pieceIdx += isMult ? 1 : n;
    for (let c = 0; c < this.chars.length; c++) {
      const ch = this.chars[c];
      if (ch.def.per !== 'piece') { continue; }
      const crossings = Math.floor(this.pieceIdx / ch.every) - Math.floor(before / ch.every);
      for (let k = 0; k < Math.min(crossings, 2); k++) {
        const inSpec = this._measure(ch, t);
        if (!inSpec && scrap + startup + outOfSpec < n) { outOfSpec += isMult ? n : 1; }
      }
    }
    if (wholeUnit && outOfSpec) { scrap = 0; outOfSpec = n; }
    const bad = Math.min(n, scrap + startup + outOfSpec);
    const good = n - bad;
    this.uowPieces += isMult ? 1 : n;
    this.goodCount += good;
    this.scrapCount += bad;
    this._fire('piece', n);
    if (isMult) {
      for (let k = 0; k < n; k++) { this._prod(t, 'mult', { qty: 1, lengthM, seq: cl?.sequence ?? null, good: bad === 0, detail: JSON.stringify({ strand: k + 1, of: n }) }); }
    }
    if (bad > 0) {
      const reason = outOfSpec ? 'OUT_OF_SPEC' : (startup ? 'STARTUP' : 'DEFECT');
      this._prod(t, 'scrap', { qty: bad, lengthM, seq: cl?.sequence ?? null, good: false, scrapReason: reason });
    }
    if (cl && !cl.finished) {
      cl.done += good; cl.scrap += bad;
      if (cl.done >= cl.quantity) { cl.finished = true; }
    }
    this._countAdd(good, bad, t, lengthM);
    /* stack / bundle */
    if (this.roof) { this.roof.onPieces(good, bad, t, lengthM); }
    if (good > 0) {
      if (this.proc.bundlePieces && !this.roof) {
        this.bundleCount += good;
        while (this.bundleCount >= this.proc.bundlePieces) { this.bundleCount -= this.proc.bundlePieces; this._fire('bundle', 1); this._prod(t, 'bundle', { qty: this.proc.bundlePieces, lengthM, seq: cl?.sequence ?? null }); }
      }
      if (this.proc.stackParts) {
        this.stackCount += good;
        while (this.stackCount >= this.proc.stackParts) { this.stackCount -= this.proc.stackParts; this._fire('stack', 1); this._prod(t, 'stack', { qty: this.proc.stackParts, seq: cl?.sequence ?? null }); }
      }
    }
    return bad;
  }

  _cutLineFinished(t) {
    const cl = this.cutLine;
    this._flushCount(t);
    if (cl.packing) {
      this.cutLine = null;
      this._ctxSet('cutLength', 0);
      this.speed = 0;
      this._setActivity(this._waitActivity(), t);
      return;
    }
    this._fire('cutLineDone', 1);
    if (this.ptype === 'continuousStrip') { this._prod(t, 'cut_line_done', { seq: cl.sequence, qty: cl.done, lengthM: cl.lengthM, detail: JSON.stringify({ scrap: cl.scrap, quantity: cl.quantity }) }); }
    if (this.mode === 'mesDriven') {
      this._fact(t, 'CutLineDone', { workOrderNumber: cl.workOrderNumber, sequence: cl.sequence, pieces: cl.done });
      if (this.roof) { this.roof.onCutLineDone(t); }
      this.speed = 0;
      this._setActivity(this._waitActivity(), t);
    } else {
      this._newAutoCutLine(t);
    }
  }

  /* quality measurement → event ring; returns inSpec */
  _measure(ch, t) {
    const c = this.ctx;
    let v = num(ch.fTarget(c)) + this.rQual.normal() * ch.def.sigma;
    for (const fm of this.failures) { if (fm.active && fm.qualityShifts.length) { v += fm.qualityShift(ch.name); } }
    v = Math.round(v * 1e4) / 1e4;
    const lsl = ch.fLsl ? num(ch.fLsl(c)) : null;
    const usl = ch.fUsl ? num(ch.fUsl(c)) : null;
    const inSpec = (lsl === null || v >= lsl) && (usl === null || v <= usl);
    this._event(t, 'quality', { characteristic: ch.name, value: v, target: num(ch.fTarget(c)), lsl, usl, inSpec, uow: this.uow?.id ?? null, job: this.job?.workOrderNumber ?? null });
    return inSpec;
  }

  /* ───────────────────────────── Count batching ───────────────────────────── */
  _countAdd(good, scrap, t, lengthM) {
    if (!this.plc.facts) { return; }
    const cl = this.cutLine;
    const wo = cl && !cl.auto ? cl.workOrderNumber : null;
    const seq = cl && !cl.auto ? cl.sequence : null;
    const packing = !!cl?.packing;
    const slitRun = cl?.slit ? cl.slit.runCode : null;
    const key = (wo ?? '') + '|' + (seq ?? '') + '|' + (lengthM ?? '') + '|' + packing + '|' + (slitRun ?? '');
    const b = this.countBatch;
    if (b.key !== null && b.key !== key) { this._flushCount(t); }
    b.key = key; b.wo = wo; b.seq = seq; b.len = lengthM; b.packing = packing; b.slitRun = slitRun;
    b.pieces += good; b.scrap += scrap;
    if (b.firstT === null) { b.firstT = t; }
    if (b.pieces + b.scrap >= this.plc.countBatchPieces) { this._flushCount(t); }
  }

  _flushCount(t) {
    const b = this.countBatch;
    if (b.pieces + b.scrap > 0) {
      const id = this.code + ':' + (this.factsSeq + 1);
      const payload = { workOrderNumber: b.wo, sequence: b.seq, pieces: b.pieces, pieceLengthM: b.len, scrapPieces: b.scrap, postingKey: id };
      if (b.packing) { payload.packingRun = true; }
      /* pieces of a slit run are posted per strand by SlitCoil (352); this Count keeps GoodCount reconciled */
      if (b.slitRun) { payload.slitRunCode = b.slitRun; }
      this._fact(t, 'Count', payload);
    }
    b.pieces = 0; b.scrap = 0; b.firstT = null; b.key = null;
  }

  /* ───────────────────────────── state ───────────────────────────── */
  _setState(st, reason, t) {
    if (st === this.stateName && reason === this.reason) { return; }
    const prev = this.stateName;
    const wasProducing = this.producing;
    this.stateName = st;
    this.reason = reason;
    this.stateSince = t;
    this.producing = PRODUCING.has(st);
    this._event(t, 'state', { state: st, prevState: prev, reason, uow: this.uow?.id ?? null, job: this.job?.workOrderNumber ?? null });
    this._fire('stateChange', 1);
    if (wasProducing !== this.producing) { this._stopResumeFact(t); }
  }

  /* Stop on a producing → non-producing edge (and once at start when not producing), Resume on the
     way back. Changes between two non-producing states are state events only (not facts). */
  _stopResumeFact(t) {
    if (!this.producing && !this.factStopped) { this.factStopped = true; this._fact(t, 'Stop', { reasonHint: this.reason, state: this.stateName }); }
    else if (this.producing && this.factStopped) { this.factStopped = false; this._fact(t, 'Resume', {}); }
  }

  _applyState(t) {
    const a = this.activity;
    this.stateName = a.state; this.reason = a.reason ?? null; this.stateSince = t;
    this.producing = PRODUCING.has(a.state);
    this.factStopped = false;
    this._event(t, 'state', { state: this.stateName, prevState: null, reason: this.reason, uow: null, job: null });
    this._stopResumeFact(t);
  }

  /* ───────────────────────────── stops / failures / alarms ───────────────────────────── */
  onFailure(fm, t) {
    const af = fm.def.atFailure || {};
    const dur = this.rAvail.range(af.durationMin, 90) * 60000;
    this.stops.push({ kind: 'failure', state: af.state || 'Fault', reason: af.reason || this.reasonFor('breakdown'), until: t + dur, fm });
    if (af.alarm) {
      const al = this.alarms.find(x => x.def.id === af.alarm && x.def.moduleKey === fm.moduleKey) || this.alarms.find(x => x.def.id === af.alarm);
      if (al) { al.fmActive++; this._alarmEdge(al, t); fm._alarm = al; }
    }
  }

  /* planned (condition-based) repair, v1.2: Maintenance / PLANNED_REPAIR for atFailure.durationMin × 0.5;
     the stop's expiry repairs the mode (truth: cleared_ts, no f_ts) */
  onPlannedRepair(fm, t) {
    const af = fm.def.atFailure || {};
    const dur = this.rAvail.range(af.durationMin, 90) * 0.5 * 60000;
    this.stops.push({ kind: 'planned', state: 'Maintenance', reason: this.reasonFor('plannedRepair'), until: t + dur, fm });
  }

  _expireStops(t) {
    let expired = null;
    for (const s of this.stops) { if (s.until <= t) { (expired || (expired = [])).push(s); } }
    if (!expired) { return; }
    this.stops = this.stops.filter(s => s.until > t);
    for (const s of expired) { if (s.fm) { this.repair(s.fm, t); } }
  }

  repair(fm, t) {
    if (!fm.clear(t)) { return false; }
    const rep = fm.def.repair || {};
    for (const name of rep.resetsSignals || []) {
      const s = this._resolveSignalRef(fm.scope, name);
      if (s) { s.onReset(); }
    }
    if (rep.event) { this._fireNamed(rep.event, t); }
    this._fire('repair:' + fm.id, 1);
    if (fm._alarm) { fm._alarm.fmActive = Math.max(0, fm._alarm.fmActive - 1); this._alarmEdge(fm._alarm, t); fm._alarm = null; }
    /* a failure stop still pending for this mode ends with the repair */
    for (let k = this.stops.length - 1; k >= 0; k--) { if (this.stops[k].fm === fm) { this.stops.splice(k, 1); } }
    return true;
  }

  _fireNamed(ev, t) {
    if (ev === 'toolChange') { this._toolChange(t); }
    else { this._fire(ev, 1); }
  }

  _evalAlarms(t) {
    for (const al of this.alarms) {
      if (!al.fWhen) { continue; }
      al.whenActive = !!num(al.fWhen(al.scope.ctx));
      this._alarmEdge(al, t);
    }
  }

  _alarmEdge(al, t) {
    const active = al.whenActive || al.fmActive > 0;
    if (active === al.active) { return; }
    al.active = active;
    al.since = active ? t : null;
    const d = al.def;
    this._event(t, 'alarm', { module: d.moduleCode || '', code: d.code, severity: d.severity, active, text: d.text });
    if (d.severity === 5) { this._fact(t, 'CriticalAlarm', { code: d.code, severity: d.severity, text: d.text, active, module: d.moduleCode || '' }); }
    if (d.trips && al.whenActive && active) { this.stops.push({ kind: 'alarm', state: 'Fault', reason: d.code, until: Infinity, alarm: al }); }
    if (!active) { for (let k = this.stops.length - 1; k >= 0; k--) { if (this.stops[k].alarm === al) { this.stops.splice(k, 1); } } }
  }

  /* ───────────────────────────── events & facts ───────────────────────────── */
  _fire(ev, n) {
    const l = this.subs.get(ev);
    if (l) { for (let k = 0; k < l.length; k++) { l[k](n); } }
  }

  _prod(t, kind, f = {}) {
    this._event(t, 'production', {
      kind, uow: this.uow?.id ?? null, job: this.job?.workOrderNumber ?? null, seq: f.seq ?? null, qty: f.qty ?? null,
      lengthM: f.lengthM ?? null, weightKg: f.weightKg ?? null, good: f.good ?? true, scrapReason: f.scrapReason ?? null, detail: f.detail ?? null
    });
  }

  _event(t, kind, data) {
    const seq = ++this.eventsSeq;
    const rec = { id: this.code + ':E' + seq, seq, kind, occurredAt: iso(t), workUnit: this.code, data };
    Object.defineProperty(rec, '_t', { value: t, enumerable: false });
    if (this.engine.keepRings) {
      this.eventRing.push(rec); if (this.eventRing.length > EVENT_RING) { this.eventRing.shift(); }
      this.eventHist.push(rec); if (this.eventHist.length > EVENT_HISTORY) { this.eventHist.splice(0, this.eventHist.length - EVENT_HISTORY); }
      this._eventsJson = null;
    }
    this.engine.onEvent(this, rec);
  }

  _fact(t, type, payload) {
    if (!this.plc.facts) { return null; }
    const seq = ++this.factsSeq;
    const rec = { id: this.code + ':' + seq, seq, type, occurredAt: iso(t), workUnit: this.code, payload };
    Object.defineProperty(rec, '_t', { value: t, enumerable: false });
    if (this.engine.keepRings) {
      this.factRing.push(rec); if (this.factRing.length > FACT_RING) { this.factRing.shift(); }
      this.factHist.push(rec); if (this.factHist.length > FACT_HISTORY) { this.factHist.splice(0, this.factHist.length - FACT_HISTORY); }
      this._factsJson = null;
    }
    this.engine.onFact(this, rec);
    return rec;
  }

  eventsJson() {
    if (this._eventsJson === null) { this._eventsJson = JSON.stringify(this.eventRing); }
    return this._eventsJson;
  }
  factsJson() {
    if (this._factsJson === null) { this._factsJson = JSON.stringify(this.factRing); }
    return this._factsJson;
  }

  /* ───────────────────────────── context & standard tags ───────────────────────────── */
  _refreshCtx(t) {
    const e = this.engine;
    const c = this.ctx;
    const running = this.stateName === 'Running' || this.stateName === 'Slow' ? 1 : 0;
    const nominal = this.ptype === 'batch' ? 1 : (this.nominal || num(this.fNominal(c)) || 1);
    c.speed = this.speed; c.speedPct = this.speed / nominal; c.running = running; c.load = c.speedPct;
    c.state = this.stateName; c.ambient = e.ambientNow; c.t = Math.floor(t / 1000); c.hour = e.hourFracNow; c.shift = e.shiftNow;
    if (this.curSp) { const sp = c.sp; for (let k = 0; k < this.curSp.length; k++) { sp[this.curSp[k][0]] = num(this.curSp[k][1](c)); } }
    for (let k = 1; k < this.scopes.length; k++) {
      const m = this.scopes[k].ctx;
      m.speed = c.speed; m.speedPct = c.speedPct; m.running = c.running; m.load = c.load; m.state = c.state;
      m.ambient = c.ambient; m.t = c.t; m.hour = c.hour; m.shift = c.shift; m.phase = c.phase; m.sp = c.sp;
      m.uow = c.uow; m.job = c.job; m.cutLength = c.cutLength; m.product = c.product;
    }
  }

  _commitStd() {
    const w = this.wuObj;
    w.State = STATE_INDEX[this.stateName]; w.StateName = this.stateName; w.Speed = this.speed; w.GoodCount = this.goodCount;
    w.ScrapCount = this.scrapCount; w.RunHours = this.runHours; w.CutLineSeq = this.cutLine?.sequence ?? 0;
    w.Reason = this.reason ?? ''; w.Mode = this.modeLabel(); w.UowId = this.uow?.id ?? ''; w.JobId = this.job?.workOrderNumber ?? '';
  }

  modeLabel() { return this.mode === 'mesDriven' ? 'MesDriven' : 'Autonomous'; }

  /* write standard tags into the engine tag store (one sample) */
  publishStd(t) {
    const e = this.engine, s = this.std;
    e.setStd(s.State, STATE_INDEX[this.stateName], t);
    e.setStd(s.StateName, this.stateName, t);
    e.setStd(s.Reason, this.reason ?? '', t);
    e.setStd(s.Mode, this.modeLabel(), t);
    e.setStd(s.UowId, this.uow?.id ?? '', t);
    e.setStd(s.JobId, this.job?.workOrderNumber ?? '', t);
    e.setStd(s.CutLineSeq, this.cutLine?.sequence ?? 0, t);
    e.setStd(s.Speed, Math.round(this.speed * 1000) / 1000, t);
    e.setStd(s.GoodCount, this.goodCount, t);
    e.setStd(s.ScrapCount, this.scrapCount, t);
    e.setStd(s.RunHours, Math.round(this.runHours * 10000) / 10000, t);
    if (s.Phase !== undefined) { e.setStd(s.Phase, this.ctx.phase || '', t); }
    e.setStd(s.EventsSeq, this.eventsSeq, t);
    if (s.FactsSeq !== undefined) { e.setStd(s.FactsSeq, this.factsSeq, t); }
    if (s.CmdLastSeq !== undefined) { e.setStd(s.CmdLastSeq, this.cmdLastSeq, t); e.setStd(s.CmdLastResult, this.cmdLastResult, t); e.setStd(s.CmdRequest, this.cmdRequest, t); }
    if (this.roof) { this.roof.publish(t); }
    this._commitStd();
  }

  /* ───────────────────────────── PLC commands (contracts/plc-interface.md) ───────────────────────────── */
  /* The mailbox write: raw JSON string. Returns { processed, status, message } */
  writeRequest(raw, t, source = 'opcua') {
    let req;
    try { req = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (e) { return { processed: false, error: 'request is not JSON: ' + e.message }; }
    if (!req || typeof req !== 'object' || !isSeq(req.seq)) { return { processed: false, error: 'request needs a whole number seq (1 to ' + MAX_SEQ + ')' }; }
    /* a refused write leaves the mailbox as it was; an accepted one (even an ignored repeat) is what the PLC holds */
    this.cmdRequest = typeof raw === 'string' ? raw : JSON.stringify(raw);
    const seq = Number(req.seq);
    if (seq <= this.cmdLastSeq) { return { processed: false, ignored: true, seq, message: 'repeat (seq ' + seq + ' <= LastSeq ' + this.cmdLastSeq + ')' }; }
    const type = String(req.type || '');
    const payload = req.payload && typeof req.payload === 'object' ? req.payload : {};
    const code = req.code ?? null;
    let res;
    try { res = this._command(type, payload, t, seq); } catch (e) { res = { ok: false, message: 'error: ' + e.message }; }
    const status = res.ok ? 'Acknowledged' : 'Failed';
    const message = res.message || (res.ok ? 'ok' : 'refused');
    this.cmdLastSeq = seq;
    /* reasonCode (v1.4, HMI-SPEC §3.3): the machine-readable NACK reason, next to the message */
    const rc = res.reasonCode ? { reasonCode: res.reasonCode } : {};
    this.cmdLastResult = JSON.stringify({ seq, code, status, message, ...rc });
    this._fact(t, res.ok ? 'CommandAck' : 'CommandFailed', { commandCode: code, commandSeq: seq, message, ...rc });
    const rec = { workUnit: this.code, seq, code, type, payload, receivedAt: iso(t), status, message, source, ...rc };
    Object.defineProperty(rec, '_t', { value: t, enumerable: false });
    this.cmdHist.push(rec); if (this.cmdHist.length > CMD_HISTORY) { this.cmdHist.shift(); }
    this.engine.onCommand(this, rec);
    /* the PLC updates its mailbox (LastSeq/LastResult, state, job) at once, not at the next sample */
    this.publishStd(t);
    return { processed: true, seq, code, status, message, ...rc };
  }

  _command(type, p, t, seq) {
    if (this.mode !== 'mesDriven') { return { ok: false, reasonCode: 'NOT_IN_PRODUCTION_MODE', message: this.code + ' is autonomous: commands need mesDriven mode' }; }
    if (this.roof) { const r = this.roof.command(type, p, t, seq); if (r) { return r; } }
    const strip = this.ptype === 'continuousStrip';
    const cl = this.cutLine;
    const running = cl && !cl.finished;
    switch (type) {
      case 'SelectTooling': {
        if (!p.toolingCode) { return { ok: false, message: 'missing toolingCode' }; }
        if (this.uow) { return { ok: false, message: 'a coil is mounted (' + this.uow.id + ')' }; }
        this.pendingTooling = { toolingCode: String(p.toolingCode) };
        if (this.activity.type === 'wait') { this._setActivity(this._changeoverActivity(null, t), t); }
        return { ok: true, message: 'tooling change to ' + p.toolingCode };
      }
      case 'CoilOn': {
        if (this.uow) { return { ok: false, message: 'a coil is already mounted (' + this.uow.id + ')' }; }
        if (!p.lotNumber) { return { ok: false, message: 'missing lotNumber' }; }
        if (this.coilFed) {
          for (const f of ['weightKg', 'thicknessMm', 'widthMm']) { if (!(Number(p[f]) > 0 && Number.isFinite(Number(p[f])))) { return { ok: false, message: 'missing or invalid ' + f }; } }
        }
        if (p.mults !== undefined && !(strip && Number.isInteger(Number(p.mults)) && Number(p.mults) >= 1 && Number(p.mults) <= MAX_MULTS)) { return { ok: false, message: 'mults must be an integer from 1 to ' + MAX_MULTS + ' on a strip line' }; }
        const over = { lotNumber: String(p.lotNumber), materialCode: p.materialCode ? String(p.materialCode) : undefined };
        for (const f of ['weightKg', 'thicknessMm', 'widthMm', 'lengthM']) { if (Number(p[f]) > 0 && Number.isFinite(Number(p[f]))) { over[f] = Number(p[f]); } }
        if (p.mults !== undefined) { over.mults = Number(p.mults); }   /* single-job slit (v1.2): N mults per cut */
        const u = this._newUow(t, over);
        this._mount(u, t);
        if (this.activity.type === 'wait') { this._setActivity(this._nextMes(t, false) || this._waitActivity(), t); }
        return { ok: true, message: 'coil ' + u.id + ' mounted' };
      }
      case 'CoilOff': {
        if (running) { return { ok: false, message: 'a job is running (cut line ' + (cl.slit ? 'slit run ' + cl.slit.runCode : (cl.packing ? 'packing run' : cl.sequence)) + ' in progress)' }; }
        if (!this.uow) { return { ok: true, message: 'no coil mounted (no-op)' }; }
        const id = this.uow.id;
        this._unmount(t);
        this.speed = 0;
        this._setActivity(this._waitActivity(), t);
        return { ok: true, message: 'coil ' + id + ' off' };
      }
      case 'LoadJob': {
        if (!p.workOrderNumber) { return { ok: false, message: 'missing workOrderNumber' }; }
        if (this.job && this.job.workOrderNumber !== String(p.workOrderNumber)) { return { ok: false, message: 'another job is loaded (' + this.job.workOrderNumber + ')' }; }
        if (this.job) { return { ok: true, message: 'job ' + this.job.workOrderNumber + ' already loaded' }; }
        this.job = { workOrderNumber: String(p.workOrderNumber), productCode: p.productCode ?? null, productionExecutionCode: p.productionExecutionCode ?? null };
        this._ctxSet('job', { workOrderNumber: this.job.workOrderNumber, productCode: this.job.productCode ?? '' }); this._setProductCtx();
        this._fire('jobStart', 1);
        return { ok: true, message: 'job ' + this.job.workOrderNumber + ' loaded' };
      }
      case 'LoadCutLine': {
        if (!this.job) { return { ok: false, message: 'no job loaded' }; }
        if (String(p.workOrderNumber) !== this.job.workOrderNumber) { return { ok: false, message: 'wrong job: loaded ' + this.job.workOrderNumber + ', got ' + p.workOrderNumber }; }
        if (!this.uow) { return { ok: false, message: 'no coil mounted' }; }
        if (running) { return { ok: false, message: 'cut line ' + (cl.slit ? 'slit run ' + cl.slit.runCode : (cl.packing ? 'packing run' : cl.sequence)) + ' in progress' }; }
        const qty = Math.round(Number(p.quantity));
        const len = Number(p.lengthM);
        if (!(qty >= 1 && Number.isSafeInteger(qty))) { return { ok: false, message: 'invalid quantity' }; }
        if (strip && !validPieceLength(len)) { return { ok: false, message: 'invalid lengthM (at least ' + MIN_PIECE_M + ' m)' }; }
        if (this.roof) { const bad = this.roof.checkCutLine(p); if (bad) { return bad; } }
        this._loadCutLine({ workOrderNumber: this.job.workOrderNumber, sequence: Number(p.sequence) || 0, lengthM: strip ? len : (len > 0 ? len : null), quantity: qty, done: 0, scrap: 0, packing: false, finished: false }, t);
        return { ok: true, message: 'cut line ' + p.sequence + ': ' + qty + ' × ' + (strip ? len + ' m' : 'pcs') };
      }
      case 'CompleteJob': {
        if (!this.job) { return { ok: false, message: 'no job loaded' }; }
        if (String(p.workOrderNumber) !== this.job.workOrderNumber) { return { ok: false, message: 'not the loaded job (' + this.job.workOrderNumber + ')' }; }
        this._flushCount(t);
        const wo = this.job.workOrderNumber;
        if (cl && !cl.packing) { this.cutLine = null; this._ctxSet('cutLength', 0); }
        this.interrupted = null;
        this.job = null;
        this._ctxSet('job', {}); this._setProductCtx();
        this._fire('jobEnd', 1);
        if (this.roof) { this.roof.onJobComplete(t); }
        if (this.activity.type === 'run' || this.activity.type === 'thread') { this.speed = 0; this._setActivity(this._waitActivity(), t); }
        return { ok: true, message: 'job ' + wo + ' complete' };
      }
      case 'Pause':
        this.paused = true;
        return { ok: true, message: 'paused' };
      case 'Resume':
        if (!this.paused) { return { ok: false, message: 'not paused' }; }
        this.paused = false;
        return { ok: true, message: 'resumed' };
      case 'LoadPackingRun': {
        const n = Math.round(Number(p.pieces));
        const len = Number(p.pieceLengthM);
        if (!(n >= 1 && Number.isSafeInteger(n))) { return { ok: false, message: 'invalid pieces' }; }
        if (strip && !validPieceLength(len)) { return { ok: false, message: 'invalid pieceLengthM (at least ' + MIN_PIECE_M + ' m)' }; }
        this._flushCount(t);
        if (running && !cl.packing) { this.interrupted = cl; }
        this._loadCutLine({ workOrderNumber: null, sequence: null, lengthM: strip ? len : null, quantity: n, done: 0, scrap: 0, packing: true, finished: false }, t);
        return { ok: true, message: 'packing run ' + n + (strip ? ' × ' + len + ' m' : '') + (this.interrupted ? ' (interrupts cut line ' + this.interrupted.sequence + ')' : '') };
      }
      case 'RestoreJob': {
        const it = this.interrupted;
        if (!it) { return { ok: false, message: 'nothing interrupted' }; }
        if (p.workOrderNumber !== undefined && String(p.workOrderNumber) !== it.workOrderNumber) { return { ok: false, message: 'wrong job: interrupted ' + it.workOrderNumber }; }
        if (p.sequence !== undefined && Number(p.sequence) !== it.sequence) { return { ok: false, message: 'wrong sequence: interrupted ' + it.sequence }; }
        if (running) { return { ok: false, message: 'packing run in progress' }; }
        this.interrupted = null;
        this._loadCutLine(it, t, true);
        return { ok: true, message: 'restored cut line ' + it.sequence };
      }
      case 'LoadSlitPattern': {
        const s = this.slitting;
        if (!s) { return { ok: false, message: this.code + ' is not a slitter (no process.slitting)' }; }
        if (!this.uow) { return { ok: false, message: 'no coil mounted' }; }
        if (running) { return { ok: false, message: cl.slit ? 'another run active (' + cl.slit.runCode + ')' : 'cut line ' + (cl.packing ? 'packing run' : cl.sequence) + ' in progress' }; }
        if (!p.runCode) { return { ok: false, message: 'missing runCode' }; }
        const lanes = Array.isArray(p.lanes) ? p.lanes : [];
        if (!lanes.length) { return { ok: false, message: 'no lanes' }; }
        for (const l of lanes) {
          if (!(Number(l.widthMm) > 0)) { return { ok: false, message: 'lane ' + l.sequence + ': invalid widthMm' }; }
          if (!(Number.isInteger(Number(l.coilsAcross)) && Number(l.coilsAcross) >= 1)) { return { ok: false, message: 'lane ' + l.sequence + ': coilsAcross must be an integer ≥ 1' }; }
        }
        const master = Number(p.masterWidthMm) > 0 ? Number(p.masterWidthMm) : this.uow.attrs.widthMm;
        const strands = lanes.reduce((a, l) => a + Number(l.coilsAcross), 0);
        const knives = s.maxKnives ?? 16;
        if (strands > knives - 1) { return { ok: false, message: strands + ' strands need ' + (strands + 1) + ' knives; the head has ' + knives }; }
        const used = Number(p.usedWidthMm) > 0 ? Number(p.usedWidthMm) : lanes.reduce((a, l) => a + Number(l.widthMm) * Number(l.coilsAcross), 0);
        const edge = s.minEdgeTrimMm ?? 0;
        if (used + 2 * edge > master + 1e-9) { return { ok: false, message: 'used width ' + used + ' mm + 2 × ' + edge + ' mm edge trim exceeds the master width ' + master + ' mm' }; }
        const trim = Number(p.trimWidthMm) >= 0 && p.trimWidthMm !== undefined && p.trimWidthMm !== null ? Number(p.trimWidthMm) : master - used;
        const run = this._loadSlitRun({
          runCode: p.runCode, masterWidthMm: master, usedWidthMm: used, trimWidthMm: trim,
          lanes: lanes.map((l, k) => ({ sequence: l.sequence ?? k + 1, workOrderNumber: l.workOrderNumber ?? null, widthMm: Number(l.widthMm), coilsAcross: Number(l.coilsAcross) }))
        }, t);
        return { ok: true, message: 'slit run ' + run.runCode + ': ' + strands + ' strands, ' + run.nDrops + ' drop(s) of ' + Math.round(run.dropLen) + ' m' };
      }
      default:
        return { ok: false, message: 'unknown command type ' + JSON.stringify(type) };
    }
  }

  _loadCutLine(cl, t, restored = false) {
    this.cutLine = cl;
    this.sinceCut = 0;
    this._ctxSet('cutLength', cl.lengthM ?? 0);
    this._ctxSet('job', this.job ? { workOrderNumber: this.job.workOrderNumber, productCode: this.job.productCode ?? '', cutLineSeq: cl.sequence ?? 0, lengthM: cl.lengthM ?? 0, quantity: cl.quantity } : {});
    if (!cl.packing && !restored && this.ptype === 'continuousStrip') { this._prod(t, 'cut_line_start', { seq: cl.sequence, qty: cl.quantity, lengthM: cl.lengthM }); }
    if (this.activity.type === 'wait') { this._setActivity(this._nextMes(t, false) || this._waitActivity(), t); }
  }

  /* ── MES-driven controller: what to do next ── */
  _nextMes(t, fromWait) {
    if (this.pendingTooling && !this.uow) { return this._changeoverActivity(null, t); }
    const u = this.uow;
    const cl = this.cutLine;
    if (u && !u.setupDone) {
      const ms = this.rProc.range(this.proc.setupMin, 0) * 60000;
      return this._timer('Changeover', this.reasonFor('setup'), ms, { onEnd: () => { u.setupDone = true; } });
    }
    if (u && cl && !cl.finished) {
      if (this.roof) {
        /* roofing: no thread / run without the permissive and the start button (contracts/roll-former-hmi.md) */
        const g = this.roof.runGate(t);
        if (g) { return fromWait && this.activity.type === 'wait' && this.activity.state === g.state && this.activity.reason === g.reason ? null : g; }
      }
      if (this.ptype === 'continuousStrip' && !u.threaded) { return this._threadActivity(); }
      return { type: 'run', state: 'Running', reason: null, producing: true };
    }
    if (fromWait) {
      const w = this._waitActivity();
      if (w.reason !== this.activity.reason) { return w; }
      return null;
    }
    return this._waitActivity();
  }

  /* ── mode switch at runtime ── */
  setMode(mode, t) {
    if (mode === this.mode) { return; }
    this._flushCount(t);
    this.mode = mode;
    if (mode === 'mesDriven') {
      this.cutLine = null; this._ctxSet('cutLength', 0);
      if (['run', 'thread', 'wait'].includes(this.activity.type) || this.activity.type === 'timer' && this.activity.state === 'Idle') { this.speed = 0; this._setActivity(this._waitActivity(), t); }
    } else {
      this.job = null; this._ctxSet('job', {}); this.interrupted = null; this.paused = false; this._setProductCtx();
      if (this.cutLine && !this.cutLine.auto) { this.cutLine = null; }
      if (this.activity.type === 'wait') { this._nextAuto(t); }
    }
    this.publishStd(t);   /* Status/Mode (and job/state) change now, not at the next sample (bug E4) */
  }

  /* ───────────────────────────── autoMes (headless/backfill MES stand-in) ───────────────────────────── */
  _autoMes(t) {
    if (this.roof) { this.roof.autoMes(t); return; }   /* roofing: DownloadJob / permissive / bundles (roofing.mjs) */
    if (this.activity.type !== 'wait' || this.paused) { this.mesPending = null; return; }
    if (this.mesPending === null) { this.mesPending = t + this.rMes.range({ min: 1, max: 6 }) * 60000; return; }
    if (t < this.mesPending) { return; }
    this.mesPending = null;
    const send = (type, payload) => {
      const seq = this.cmdLastSeq + 1;
      this.writeRequest({ seq, code: 'AUTO-' + this.code + '-' + seq, type, payload }, t, 'autoMes');
    };
    const pick = () => this.products.length ? this.rMes.pick(this.products) : null;
    const coilOn = (product) => {
      const codes = product?.materialCodes;
      const pool = codes && codes.length ? this.materials.filter(x => codes.includes(x.code)) : this.materials;
      const mat = pool.length ? this.rMes.weighted(pool) : { code: 'MAT', attributes: {} };
      const w = Math.round(this.rMes.range(this.proc.uowWeightKg, this.proc.pitchM ? this.rMes.intRange(this.proc.uowCycles, 500) * this.proc.pitchM * 7850 * (mat.attributes.thicknessMm ?? 0.5) / 1000 * (mat.attributes.widthMm ?? 1000) / 1000 : 5000));
      return send('CoilOn', { lotNumber: this.engine.newUowId(t, this), materialCode: mat.code, weightKg: w, thicknessMm: mat.attributes.thicknessMm ?? 0.5, widthMm: mat.attributes.widthMm ?? 1000 });
    };
    /* slitters: master coil → slit pattern (several jobs per run), no LoadJob / LoadCutLine */
    if (this.slitting) {
      if (!this.uow) { return coilOn(pick()); }
      if (!this.cutLine || this.cutLine.finished) { const pat = this._planSlitPattern(t, this.rMes); return send('LoadSlitPattern', pat); }
      return;
    }
    if (!this.job) {
      const prod = pick();
      this.autoMesJobs++;
      this._autoJob = { cutLines: this.rMes.int(1, 4), done: 0, product: prod };
      return send('LoadJob', { workOrderNumber: 'SIM-WO-' + this.code + '-' + Math.floor(t / 60000), productCode: prod?.code ?? null });
    }
    const aj = this._autoJob || (this._autoJob = { cutLines: 1, done: 0, product: null });
    if (!this.uow) { return coilOn(aj.product); }
    if (this.cutLine && !this.cutLine.finished) { return; }
    if (aj.done >= aj.cutLines) { this._autoJob = null; return send('CompleteJob', { workOrderNumber: this.job.workOrderNumber }); }
    aj.done++;
    const len = this.proc.pieceLengthM ? Math.round(this.rMes.range(this.proc.pieceLengthM) * 100) / 100 : 1;
    const qty = this.rMes.intRange(this.proc.piecesPerCutLine, 100);
    return send('LoadCutLine', { workOrderNumber: this.job.workOrderNumber, sequence: aj.done, lengthM: len, quantity: qty });
  }

  /* ───────────────────────────── summaries ───────────────────────────── */
  /* nominal process speed now (expressions may depend on the uow); batch is 1 (speed = speedPct) */
  nominalSpeed() {
    if (this.ptype === 'batch') { return 1; }
    const v = num(this.fNominal(this.ctx));
    return Math.round(v * 1000) / 1000;
  }

  summary() {
    const u = this.uow;
    let remainingPct = null;
    if (u) {
      if (u.lengthM) { remainingPct = Math.round(Math.max(0, u.remainingM) / u.lengthM * 100); }
      else if (Number.isFinite(u.cycles)) { remainingPct = Math.round(Math.max(0, 1 - u.cyclesDone / u.cycles) * 100); }
      else if (u.durationMs) { remainingPct = Math.round(Math.max(0, u.remainingMs) / u.durationMs * 100); }
    }
    const cl = this.cutLine;
    const e = this.engine;
    return {
      code: this.code, name: this.name, path: this.path, areaCode: this.areaCode, lineCode: this.lineCode,
      archetype: this.archetype, mode: this.mode, state: this.stateName, stateIndex: STATE_INDEX[this.stateName], reason: this.reason,
      stateSince: iso(this.stateSince), speed: Math.round(this.speed * 100) / 100, nominalSpeed: this.nominalSpeed(), speedUnit: e.speedUnit(this), phase: this.ptype === 'batch' ? (this.ctx.phase || null) : null,
      uow: u ? { id: u.id, materialCode: u.materialCode, remainingPct } : null,
      job: this.job ? { workOrderNumber: this.job.workOrderNumber, cutLineSeq: cl && !cl.packing ? cl.sequence : null, lengthM: cl?.lengthM ?? null, quantity: cl?.quantity ?? null, done: cl?.done ?? null } : null,
      goodCount: this.goodCount, scrapCount: this.scrapCount, runHours: Math.round(this.runHours * 10) / 10,
      activeFailures: this.failures.filter(f => f.active).map(f => ({ truthId: f.truthId, id: f.id, name: f.name, moduleCode: f.moduleCode, p: Math.round(f.p * 1000) / 1000, phase: f.phase })),
      alarms: this.alarms.filter(a => a.active).map(a => ({ code: a.def.code, severity: a.def.severity, since: iso(a.since), text: a.def.text, moduleCode: a.def.moduleCode || '' })),
      sensorFaults: e.sensorFaultsFor(this),
      factsSeq: this.factsSeq, eventsSeq: this.eventsSeq, cmdLastSeq: this.cmdLastSeq,
      paused: this.paused, tooling: this.tooling,
      ...(this.roof ? { roof: this.roof.summary() } : {})
    };
  }
}
