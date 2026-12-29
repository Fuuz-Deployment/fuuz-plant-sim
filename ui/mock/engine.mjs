/*
 * A deliberately small moving plant for the console mock. It is NOT the simulator: no expression
 * engine, no line coupling, no physics. It produces the control-api.md shapes with values that move
 * the way a plant does (states change, counts climb, coils deplete, faults and alarms come and go,
 * MES-driven lines run cut lines and wait for the next one) so every console view can be built and
 * screenshot-tested before agent A's sim exists.
 *
 * Durations are compressed (minutes, not hours) so state changes are visible within a minute of
 * wall time at the default time factor.
 */
import { STATES } from '../../contracts/lib/resolve.mjs';

/* deterministic per seed, so a screenshot run is repeatable */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const RING_EVENTS = 128;
const RING_FACTS = 64;
const MIN = 60_000;
const PRODUCING = new Set(['Running', 'Slow']);
const STOPPED = new Set(['Fault', 'Starved', 'Blocked', 'Maintenance', 'PlannedDown', 'Idle', 'Changeover']);

const NOMINAL = m => {
  const p = m.process || {};
  const n = p.type === 'continuousStrip' ? p.nominalSpeed : p.type === 'cyclic' ? p.nominalCpm : p.type === 'continuousFlow' ? p.nominalRate : 1;
  return typeof n === 'number' ? n : Number(m.params?.nominalMpm) || 60;
};
const SPEED_UNIT = m => ({ continuousStrip: 'm/min', cyclic: 'cpm', batch: '', continuousFlow: (m.process?.rateUnit || 'unit') + '/min' }[m.process?.type] ?? '');

export class MockPlant {
  constructor({ plant, type, size, seed = 20261004, timeFactor = 10, startSimTime = Date.now(), unitOfWork, materials = [] }) {
    this.plant = plant;
    this.type = type;
    this.size = size;
    this.seed = seed;
    this.rand = mulberry32(seed);
    this.timeFactor = timeFactor;
    this.paused = false;
    this.faultRate = 1;
    this.irregularity = 1;   /* kept and reported only: the mock's values are not a process */
    this.noise = 1;
    this.simMs = startSimTime;
    this.appliedAt = new Date().toISOString();
    this.startSimTime = new Date(startSimTime).toISOString();
    this.uowKind = unitOfWork || { kind: 'coil', label: 'Coil', idPrefix: 'C-' };
    this.materials = materials.length ? materials.map(x => x.code) : ['COIL-048-PM-CHAR', 'COIL-060-GALV', 'COIL-070-HR-PO', 'COIL-048-PM-WHITE'];
    this.uowCounter = 40;
    this.woCounter = 2100;
    this.listeners = new Set();
    this.globalEvents = [];
    this.globalFacts = [];
    this.globalCommands = [];
    this.backfills = new Map();
    this.machines = plant.machines.map((m, i) => this.initMachine(m, i));
  }

  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(kind, rec) { this.listeners.forEach(fn => { try { fn(kind, rec); } catch { /* a dead SSE client must not stop the plant */ } }); }

  r(min, max) { return min + (max - min) * this.rand(); }
  pick(list) { return list[Math.floor(this.rand() * list.length)]; }
  iso(ms = this.simMs) { return new Date(ms).toISOString(); }

  initMachine(m, i) {
    const flow = m.process?.type === 'continuousFlow';
    const x = {
      def: m, code: m.code, mode: m.mode,
      state: 'Running', reason: null, stateSince: this.simMs - this.r(2, 40) * MIN, stateUntil: 0,
      speed: 0, nominal: NOMINAL(m), speedUnit: SPEED_UNIT(m),
      uow: null, job: null, pausedByMes: false,
      goodCount: flow ? 0 : Math.floor(this.r(4000, 40000)), scrapCount: 0, runHours: this.r(800, 9000),
      pieceAcc: 0, batchPieces: 0, batchStart: this.simMs,
      activeFailures: [], alarms: [], sensorFaults: [],
      factsSeq: Math.floor(this.r(200, 1500)), eventsSeq: Math.floor(this.r(2000, 6000)), cmdLastSeq: 0,
      events: [], facts: [], commands: [],
      flow, cycleMode: m.process?.type === 'cyclic',
      tooling: m.archetype === 'rollFormer' ? 'T-TRIM' : null
    };
    x.scrapCount = Math.floor(x.goodCount * this.r(0.004, 0.02));
    if (!flow && this.uowKind) { this.newUow(x, true); }
    if (x.mode === 'mesDriven') { this.newJob(x); x.job.done = Math.floor(x.job.quantity * this.r(0.1, 0.8)); }
    /* a realistic opening mix so the exception view has something to say on first load */
    const opening = ['Running', 'Running', 'Fault', 'Running', 'Starved', 'Running', 'Slow', 'Changeover', 'Running', 'Blocked', 'Running', 'Maintenance'];
    const s = opening[i % opening.length];
    this.setState(x, s, s === 'Fault' ? 'JAM' : s === 'Starved' ? (x.mode === 'mesDriven' ? 'WAIT_JOB' : 'WAIT_COIL') : s === 'Changeover' ? 'COIL_CHANGE' : s === 'Blocked' ? 'DOWNSTREAM_FULL' : s === 'Maintenance' ? 'PM' : null, true);
    if (s === 'Fault' && m.alarms.length) { this.raiseAlarm(x, m.alarms[0], true); }
    if (i % 5 === 3 && m.alarms.length) { this.raiseAlarm(x, { ...m.alarms[m.alarms.length - 1], severity: 3 }, true); }
    x.speed = PRODUCING.has(x.state) ? x.nominal * (x.state === 'Slow' ? 0.6 : 0.98) : 0;
    if (m.failureModes.length && i % 4 === 1) {
      const f = m.failureModes[0];
      x.activeFailures.push({ truthId: 'T-' + this.seed + '-' + m.code + '-1', id: f.id, name: f.name, moduleCode: f.moduleCode || '', p: this.r(0.2, 0.6), phase: 'detectable', hold: false, rate: this.r(0.002, 0.01) });
    }
    return x;
  }

  newUow(x, initial = false) {
    const id = (this.uowKind.idPrefix || 'U-') + '2610-' + String(++this.uowCounter).padStart(5, '0');
    x.uow = { id, materialCode: this.pick(this.materials), remainingPct: initial ? Math.round(this.r(15, 95)) : 100, totalMin: this.r(18, 45) };
    this.event(x, 'production', { kind: 'uow_start', uow: id, job: x.job?.workOrderNumber || null });
  }

  newJob(x) {
    const wo = 'TEST-WO-' + (++this.woCounter);
    const pl = x.def.process?.pieceLengthM || { min: 2.4, max: 7.2 };
    x.job = { workOrderNumber: wo, cutLineSeq: 1, lengthM: Math.round(this.r(pl.min, pl.max) * 10) / 10, quantity: Math.round(this.r(40, 200)), done: 0, linesLeft: Math.floor(this.r(1, 4)) };
    this.event(x, 'production', { kind: 'cut_line_start', uow: x.uow?.id || null, job: wo, seq: 1 });
  }

  event(x, kind, data) {
    x.eventsSeq += 1;
    const rec = { id: x.code + ':E' + x.eventsSeq, seq: x.eventsSeq, kind, occurredAt: this.iso(), workUnit: x.code, data };
    x.events.push(rec); if (x.events.length > RING_EVENTS) { x.events.shift(); }
    this.globalEvents.push(rec); if (this.globalEvents.length > 2000) { this.globalEvents.shift(); }
    this.emit('event', rec);
  }

  fact(x, type, payload) {
    if (!x.def.plc?.facts) { return; }
    x.factsSeq += 1;
    const id = x.code + ':' + x.factsSeq;
    const rec = { id, seq: x.factsSeq, type, occurredAt: this.iso(), workUnit: x.code, payload: type === 'Count' ? { ...payload, postingKey: id } : payload };
    x.facts.push(rec); if (x.facts.length > RING_FACTS) { x.facts.shift(); }
    this.globalFacts.push(rec); if (this.globalFacts.length > 2000) { this.globalFacts.shift(); }
    this.emit('fact', rec);
  }

  setState(x, state, reason = null, quiet = false) {
    const prev = x.state;
    x.state = state; x.reason = reason;
    if (!quiet) { x.stateSince = this.simMs; }
    const dur = { Running: [10, 45], Slow: [3, 10], Starting: [0.5, 1.5], Starved: [2, 8], Blocked: [2, 6], Changeover: [4, 10], PlannedDown: [8, 20], Fault: [2, 10], Maintenance: [10, 25], Idle: [2, 6] }[state] || [2, 6];
    x.stateUntil = this.simMs + this.r(dur[0], dur[1]) * MIN;
    if (quiet) { return; }
    this.event(x, 'state', { state, prevState: prev, reason, uow: x.uow?.id || null, job: x.job?.workOrderNumber || null });
    if (STOPPED.has(state) && PRODUCING.has(prev)) { this.flushCount(x); this.fact(x, 'Stop', { reasonHint: reason, state }); }
    if (PRODUCING.has(state) && STOPPED.has(prev)) { this.fact(x, 'Resume', {}); }
  }

  raiseAlarm(x, a, quiet = false) {
    if (x.alarms.some(y => y.code === a.code)) { return; }
    const rec = { code: a.code, severity: a.severity, since: this.iso(), text: a.text, moduleCode: a.moduleCode || '' };
    x.alarms.push(rec);
    if (quiet) { return; }
    this.event(x, 'alarm', { module: a.moduleCode || '', code: a.code, severity: a.severity, active: true, text: a.text });
    if (a.severity >= 5) { this.fact(x, 'CriticalAlarm', { code: a.code, severity: a.severity, text: a.text, active: true, module: a.moduleCode || '' }); }
  }

  clearAlarms(x, pred = () => true) {
    const keep = [];
    for (const a of x.alarms) {
      if (pred(a)) { this.event(x, 'alarm', { module: a.moduleCode, code: a.code, severity: a.severity, active: false, text: a.text }); }
      else { keep.push(a); }
    }
    x.alarms = keep;
  }

  flushCount(x) {
    if (x.batchPieces <= 0) { return; }
    this.fact(x, 'Count', { workOrderNumber: x.job?.workOrderNumber || null, sequence: x.job?.cutLineSeq ?? null, pieces: x.batchPieces, pieceLengthM: x.job?.lengthM ?? null, scrapPieces: 0 });
    x.batchPieces = 0; x.batchStart = this.simMs;
  }

  /* where a machine goes when its current state times out */
  nextState(x) {
    const s = x.state;
    const fr = this.faultRate;
    if (x.mode === 'mesDriven' && x.pausedByMes) { return ['Idle', 'OPERATOR']; }
    if (s === 'Starting') { return ['Running', null]; }
    if (s === 'Changeover' && x.uow?.remainingPct <= 0) { this.newUow(x); return ['Starting', null]; }
    if (s === 'Starved' && x.mode === 'mesDriven' && !x.job) { this.newJob(x); this.event(x, 'production', { kind: 'cut_line_start', uow: x.uow?.id, job: x.job.workOrderNumber, seq: 1 }); return ['Starting', null]; }
    if (!PRODUCING.has(s)) {
      if (s === 'Fault' && this.rand() < 0.15) { return ['Maintenance', 'BREAKDOWN']; }
      return [this.rand() < 0.15 ? 'Starting' : 'Running', null];
    }
    const roll = this.rand();
    const w = [
      ['Running', 0.45], ['Slow', 0.14], ['Fault', 0.13 * fr], ['Starved', x.flow ? 0 : 0.12], ['Blocked', x.flow ? 0 : 0.08], ['Idle', x.flow ? 0.1 : 0],
      ['PlannedDown', 0.04], ['Changeover', x.flow ? 0 : 0.06]
    ];
    const total = w.reduce((a, [, p]) => a + p, 0);
    let acc = 0;
    for (const [state, p] of w) {
      acc += p / total;
      if (roll <= acc) {
        const reason = {
          Fault: x.flow ? this.pick(['TRIP', 'BREAKDOWN']) : this.pick(['JAM', 'BREAKDOWN', 'JAM', 'SHEET_QUALITY']), Idle: 'NO_DEMAND',
          Starved: x.flow ? 'NO_DEMAND' : 'WAIT_COIL', Blocked: 'DOWNSTREAM_FULL', PlannedDown: 'BREAK', Changeover: 'TOOLING', Slow: 'ROLL_ADJUST'
        }[state] ?? null;
        return [state, reason];
      }
    }
    return ['Running', null];
  }

  tickMachine(x, dtMs) {
    const dtMin = dtMs / MIN;
    /* speed follows its target with a short lag */
    const target = x.state === 'Running' ? x.nominal * (0.97 + 0.04 * Math.sin(this.simMs / 97_000 + x.code.length)) * (1 + (this.rand() - 0.5) * 0.01 * this.noise)
      : x.state === 'Slow' ? x.nominal * 0.6 : x.state === 'Starting' ? x.nominal * 0.25 : 0;
    x.speed += (target - x.speed) * (1 - Math.exp(-dtMs / 8000));
    if (Math.abs(x.speed) < 0.01) { x.speed = 0; }
    if (PRODUCING.has(x.state)) { x.runHours += dtMs / 3_600_000; }

    /* production */
    if (PRODUCING.has(x.state) || x.state === 'Starting') {
      let perMin;
      if (x.flow) { perMin = 0; }
      else if (x.cycleMode) { perMin = x.speed; }
      else { perMin = x.speed / (x.job?.lengthM || 3.6); }
      x.pieceAcc += perMin * dtMin;
      const pieces = Math.floor(x.pieceAcc);
      if (pieces > 0) {
        x.pieceAcc -= pieces;
        const scrap = this.rand() < 0.01 * pieces ? 1 : 0;
        x.goodCount += pieces - scrap; x.scrapCount += scrap; x.batchPieces += pieces - scrap;
        if (scrap) { this.event(x, 'production', { kind: 'scrap', uow: x.uow?.id, job: x.job?.workOrderNumber || null, qty: scrap, scrapReason: 'SHEET_QUALITY' }); }
        if (x.job) {
          x.job.done = Math.min(x.job.quantity, x.job.done + pieces - scrap);
          if (x.job.done >= x.job.quantity) {
            this.flushCount(x);
            this.fact(x, 'CutLineDone', { workOrderNumber: x.job.workOrderNumber, sequence: x.job.cutLineSeq, pieces: x.job.quantity });
            this.event(x, 'production', { kind: 'cut_line_done', uow: x.uow?.id, job: x.job.workOrderNumber, seq: x.job.cutLineSeq, qty: x.job.quantity });
            if (x.job.linesLeft > 0) {
              x.job.linesLeft -= 1; x.job.cutLineSeq += 1; x.job.done = 0; x.job.quantity = Math.round(this.r(40, 200));
              this.setState(x, 'Starved', 'WAIT_JOB');
            } else { x.job = null; this.setState(x, 'Starved', 'WAIT_JOB'); }
          }
        }
        if (x.batchPieces >= (x.def.plc?.countBatchPieces ?? 10) || this.simMs - x.batchStart > (x.def.plc?.countBatchSec ?? 30) * 1000) { this.flushCount(x); }
      }
      if (x.uow && x.state !== 'Starting') {
        x.uow.remainingPct = Math.max(0, x.uow.remainingPct - (100 / x.uow.totalMin) * dtMin * (x.speed / x.nominal));
        if (x.uow.remainingPct <= 0) {
          this.flushCount(x);
          this.fact(x, 'CoilEnd', { lotNumber: x.uow.id, remainingKg: 0, lengthRunM: Math.round(this.r(800, 2400)) });
          this.event(x, 'production', { kind: 'uow_end', uow: x.uow.id, job: x.job?.workOrderNumber || null });
          this.setState(x, 'Changeover', 'COIL_CHANGE');
        }
      }
    }

    /* random warning alarms while running, cleared after a while */
    if (PRODUCING.has(x.state) && x.def.alarms.length && this.rand() < 0.0009 * dtMs / 1000 * this.faultRate) {
      const a = this.pick(x.def.alarms);
      this.raiseAlarm(x, { ...a, severity: Math.min(a.severity, 3) });
    }
    if (x.alarms.length && PRODUCING.has(x.state) && this.rand() < 0.004 * dtMs / 1000) { this.clearAlarms(x, a => a.severity < 5); }

    /* ground-truth failure progress (only the Scenarios tab may show this) */
    for (const f of x.activeFailures) {
      if (f.hold || !PRODUCING.has(x.state)) { continue; }
      f.p = Math.min(1, f.p + f.rate * dtMin);
      f.phase = f.p >= 1 ? 'failed' : f.p >= 0.3 ? 'detectable' : 'incipient';
      if (f.p >= 1 && x.state !== 'Fault') { this.setState(x, 'Fault', 'BREAKDOWN'); }
    }
    x.sensorFaults = x.sensorFaults.filter(s => Date.parse(s.until) > this.simMs);

    if (this.simMs >= x.stateUntil) {
      const [s, reason] = this.nextState(x);
      if (s === 'Fault' && x.def.alarms.length && this.rand() < 0.6) { this.raiseAlarm(x, this.pick(x.def.alarms)); }
      if (PRODUCING.has(s) || s === 'Starting') { this.clearAlarms(x, a => a.severity >= 4); }
      this.setState(x, s, reason);
    }
  }

  /* run the plant forward headless (used to give the mock some history before the console opens) */
  advance(simMs, stepMs = 5000) {
    for (let d = 0; d < simMs; d += stepMs) {
      this.simMs += stepMs;
      for (const x of this.machines) { this.tickMachine(x, stepMs); }
    }
  }

  tick(wallDtMs) {
    if (this.paused) { return; }
    const dt = wallDtMs * this.timeFactor;
    /* sub-step so a high time factor does not skip whole states */
    const steps = Math.max(1, Math.ceil(dt / 5000));
    for (let i = 0; i < steps; i++) {
      this.simMs += dt / steps;
      for (const x of this.machines) { this.tickMachine(x, dt / steps); }
    }
    for (const job of this.backfills.values()) {
      if (job.status !== 'running') { continue; }
      job.progress = Math.min(1, job.progress + wallDtMs / job.wallMs);
      job.simCursor = new Date(Date.parse(job.simFrom) + (Date.parse(job.simTo) - Date.parse(job.simFrom)) * job.progress).toISOString();
      const rows = Math.round(job.totalRows * job.progress);
      job.rows = { signal_raw: rows, machine_state: Math.round(rows / 900), production_event: Math.round(rows / 400), alarm_event: Math.round(rows / 6000), plc_fact: Math.round(rows / 700), sim_truth: job.truth ? 3 : 0 };
      job.rowsPerSec = Math.round(job.totalRows / (job.wallMs / 1000));
      if (job.progress >= 1) { job.status = 'done'; }
    }
  }

  /* ── API shapes ── */
  summary(x) {
    return {
      code: x.code, name: x.def.name, path: x.def.path, areaCode: x.def.areaCode, lineCode: x.def.lineCode,
      archetype: x.def.archetype, mode: x.mode, state: x.state, stateIndex: STATES.indexOf(x.state), reason: x.reason,
      stateSince: this.iso(x.stateSince),
      speed: Math.round(x.speed * 10) / 10, nominalSpeed: x.nominal, speedUnit: x.speedUnit, phase: null,
      uow: x.uow ? { id: x.uow.id, materialCode: x.uow.materialCode, remainingPct: Math.round(x.uow.remainingPct) } : null,
      job: x.job ? { workOrderNumber: x.job.workOrderNumber, cutLineSeq: x.job.cutLineSeq, lengthM: x.job.lengthM, quantity: x.job.quantity, done: x.job.done } : null,
      goodCount: x.goodCount, scrapCount: x.scrapCount, runHours: Math.round(x.runHours * 10) / 10,
      activeFailures: x.activeFailures.map(({ truthId, id, name, moduleCode, p, phase }) => ({ truthId, id, name, moduleCode, p: Math.round(p * 100) / 100, phase })),
      alarms: x.alarms.map(a => ({ code: a.code, severity: a.severity, since: a.since, text: a.text || '', moduleCode: a.moduleCode || '' })),
      sensorFaults: x.sensorFaults,
      factsSeq: x.factsSeq, eventsSeq: x.eventsSeq, cmdLastSeq: x.cmdLastSeq,
      paused: !!x.pausedByMes, tooling: x.tooling ?? null
    };
  }

  state() { return { simTime: this.iso(), timeFactor: this.timeFactor, paused: this.paused, machines: this.machines.map(x => this.summary(x)) }; }

  signalValue(x, t) {
    const sf = x.sensorFaults.find(s => s.path === t.path || s.path === '*');
    const quality = sf ? ({ COMMS: 'Bad', STALE: 'Uncertain' }[sf.fault] || 'Good') : 'Good';
    const s = t.signal;
    const std = {
      'Status/State': STATES.indexOf(x.state), 'Status/StateName': x.state, 'Status/Reason': x.reason || '',
      'Status/Mode': x.mode === 'mesDriven' ? 'MesDriven' : 'Autonomous', 'Status/UowId': x.uow?.id || '', 'Status/JobId': x.job?.workOrderNumber || '',
      'Status/CutLineSeq': x.job?.cutLineSeq ?? 0, 'Status/Speed': Math.round(x.speed * 10) / 10, 'Status/GoodCount': x.goodCount,
      'Status/ScrapCount': x.scrapCount, 'Status/RunHours': Math.round(x.runHours * 100) / 100, 'Status/Phase': '',
      'Events/Seq': x.eventsSeq, 'Events/Ring': '[' + x.events.length + ' events]', 'PLC/Facts/Seq': x.factsSeq, 'PLC/Facts/Ring': '[' + x.facts.length + ' facts]',
      'PLC/Cmd/Request': '', 'PLC/Cmd/LastSeq': x.cmdLastSeq, 'PLC/Cmd/LastResult': x.commands.length ? JSON.stringify(x.commands[x.commands.length - 1]) : ''
    };
    if (s in std) { return { value: std[s], quality }; }
    if (t.dataType === 'String') { return { value: x.uow?.id || '', quality }; }
    if (t.dataType === 'Boolean') { return { value: PRODUCING.has(x.state), quality }; }
    if (t.class === 'COUNTER') { return { value: Math.floor(x.goodCount * 1.03 + t.path.length * 17), quality }; }
    const lo = t.lo ?? 0; const hi = t.hi ?? 100;
    const load = x.nominal ? x.speed / x.nominal : 0;
    const h = [...t.path].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7) / 4294967296;
    const v = lo + (hi - lo) * (0.15 + 0.55 * load * (0.8 + 0.4 * h) + 0.03 * Math.sin(this.simMs / 41_000 + h * 9) * this.noise);
    return { value: Math.round(v * 100) / 100, quality };
  }

  machineDetail(code) {
    const x = this.machines.find(m => m.code === code);
    if (!x) { return null; }
    const tags = this.plant.tags.filter(t => t.workunit === code);
    return {
      ...this.summary(x),
      signals: tags.map(t => ({ path: t.path, name: t.signal, module: t.module, ...this.signalValue(x, t), unit: t.unit, class: t.class })),
      events: x.events.slice(-50), facts: x.facts.slice(-20), commands: x.commands.slice(-20)
    };
  }

  tree() {
    const kids = new Map();
    for (const n of this.plant.nodes) { const k = n.parentCode; if (!kids.has(k)) { kids.set(k, []); } kids.get(k).push(n); }
    const byCode = new Map(this.machines.map(x => [x.code, x]));
    const tagsBy = new Map();
    for (const t of this.plant.tags) {
      const owner = t.module || t.workunit;
      if (!tagsBy.has(owner)) { tagsBy.set(owner, []); }
      tagsBy.get(owner).push(t);
    }
    const build = n => {
      const out = { key: n.key, code: n.code, name: n.name, level: n.level, status: n.status, path: n.path, children: (kids.get(n.code) || []).map(build) };
      const owner = tagsBy.get(n.code);
      if (owner) {
        const x = byCode.get(owner[0].workunit);
        out.tags = owner.map(t => ({ path: t.path, signal: t.signal, unit: t.unit, class: t.class, ...this.signalValue(x, t) }));
      }
      return out;
    };
    return { enterprise: this.plant.enterprise, site: this.plant.site, nodes: (kids.get(this.plant.site.code) || []).map(build) };
  }

  /* ── control ── */
  command(code, { type, payload = {}, code: cmdCode }) {
    const x = this.machines.find(m => m.code === code);
    if (!x) { return null; }
    const seq = x.cmdLastSeq + 1;
    const c = cmdCode || 'CMD-' + String(seq).padStart(6, '0');
    let fail = null;
    switch (type) {
      case 'SelectTooling': if (x.uow) { fail = 'a coil is mounted'; } else { x.tooling = payload.toolingCode || null; this.setState(x, 'Changeover', 'TOOLING'); this.fact(x, 'ToolingChanged', { toolingCode: payload.toolingCode || null }); } break;
      case 'CoilOn': if (x.uow) { fail = 'a coil is already mounted'; } else { x.uow = { id: payload.lotNumber || 'C-MANUAL', materialCode: payload.materialCode || '', remainingPct: 100, totalMin: 30 }; this.setState(x, 'Changeover', 'COIL_CHANGE'); } break;
      case 'CoilOff': if (x.job && PRODUCING.has(x.state)) { fail = 'a job is running'; } else { if (x.uow) { this.fact(x, 'CoilEnd', { lotNumber: x.uow.id, remainingKg: 0, lengthRunM: 0 }); } x.uow = null; } break;
      case 'LoadJob': if (x.job) { fail = 'another job is loaded'; } else { x.job = { workOrderNumber: payload.workOrderNumber, cutLineSeq: 0, lengthM: null, quantity: 0, done: 0, linesLeft: 0 }; } break;
      case 'LoadCutLine':
        if (!x.job) { fail = 'no job loaded'; } else if (!x.uow) { fail = 'no coil mounted'; } else if (payload.workOrderNumber !== x.job.workOrderNumber) { fail = 'wrong job'; }
        else { Object.assign(x.job, { cutLineSeq: payload.sequence, lengthM: payload.lengthM, quantity: payload.quantity, done: 0 }); this.setState(x, 'Starting', null); }
        break;
      case 'CompleteJob': if (!x.job || x.job.workOrderNumber !== payload.workOrderNumber) { fail = 'not the loaded job'; } else { x.job = null; } break;
      case 'Pause': x.pausedByMes = true; this.setState(x, 'Idle', 'OPERATOR'); break;
      case 'Resume': if (!x.pausedByMes) { fail = 'not paused'; } else { x.pausedByMes = false; this.setState(x, 'Running', null); } break;
      case 'LoadPackingRun': break;
      case 'RestoreJob': fail = 'nothing interrupted'; break;
      default: fail = 'unknown command type ' + type;
    }
    x.cmdLastSeq = seq;
    const rec = { workUnit: x.code, seq, code: c, type, payload, receivedAt: this.iso(), status: fail ? 'Failed' : 'Acknowledged', message: fail || 'ok', source: 'api' };
    x.commands.push(rec); if (x.commands.length > 50) { x.commands.shift(); }
    this.globalCommands.push(rec); if (this.globalCommands.length > 1000) { this.globalCommands.shift(); }
    this.fact(x, fail ? 'CommandFailed' : 'CommandAck', { commandCode: c, commandSeq: seq, message: fail || 'ok' });
    this.emit('command', rec);
    return { seq, code: c, status: rec.status, message: rec.message };
  }

  scenarios() {
    const out = [];
    for (const x of this.machines) {
      for (const f of x.def.failureModes) {
        const a = x.activeFailures.find(y => y.id === f.id);
        out.push({ machine: x.code, moduleCode: f.moduleCode || '', failureMode: f.id, name: f.name, category: f.category || '', usageDriven: !!f.usageDriven || !!f.usage,
          active: !!a, p: a ? Math.round(a.p * 100) / 100 : 0, phase: a ? a.phase : null, truthId: a ? a.truthId : null, hold: !!a?.hold });
      }
    }
    return out;
  }

  inject({ machine, failureMode, startP = 0.3, pfHours = 24, hold = false }) {
    const x = this.machines.find(m => m.code === machine);
    const f = x?.def.failureModes.find(y => y.id === failureMode);
    if (!f) { return null; }
    const truthId = 'T-' + this.seed + '-' + machine + '-' + failureMode + '-' + Math.floor(this.simMs / 1000);
    x.activeFailures = x.activeFailures.filter(y => y.id !== failureMode);
    x.activeFailures.push({ truthId, id: f.id, name: f.name, moduleCode: f.moduleCode || '', p: Math.max(0, Math.min(1, startP)), phase: startP >= 0.3 ? 'detectable' : 'incipient', hold: !!hold, rate: 1 / (Math.max(0.1, pfHours) * 60) });
    return { truthId };
  }

  clear({ machine, failureMode }) {
    const x = this.machines.find(m => m.code === machine);
    if (!x) { return null; }
    const cleared = x.activeFailures.filter(y => !failureMode || y.id === failureMode).map(y => y.id);
    x.activeFailures = x.activeFailures.filter(y => failureMode && y.id !== failureMode);
    cleared.forEach(id => this.event(x, 'production', { kind: 'tool_change', detail: 'repair:' + id }));
    return { cleared };
  }

  sensorFault({ path, machine, fault, holdSec = 60 }) {
    const x = path ? this.machines.find(m => path.startsWith(m.def.path + '/')) : this.machines.find(m => m.code === machine);
    if (!x) { return null; }
    if (fault === 'NONE') { x.sensorFaults = x.sensorFaults.filter(s => path ? s.path !== path : false); return { ok: true }; }
    x.sensorFaults.push({ path: path || '*', fault, until: this.iso(this.simMs + holdSec * 1000) });
    return { ok: true };
  }

  backfill({ days = 7, from, to, truth = true }) {
    const jobId = 'bf-' + (this.backfills.size + 1) + '-' + Date.now().toString(36);
    const simTo = to || this.startSimTime;
    const simFrom = from || new Date(Date.parse(simTo) - days * 86_400_000).toISOString();
    const spanDays = (Date.parse(simTo) - Date.parse(simFrom)) / 86_400_000;
    this.backfills.set(jobId, { status: 'running', simFrom, simTo, simCursor: simFrom, progress: 0, rows: {}, rowsPerSec: 0, truth,
      wallMs: Math.max(4000, spanDays * 2500), totalRows: Math.round(spanDays * this.plant.counts.estSamplesPerSec * 86_400 / 3) });
    return { jobId };
  }
}
