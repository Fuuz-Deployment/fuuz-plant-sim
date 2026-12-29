/*
 * flowwrap.ts — the PLC program of the cell, the parts a core generator cannot express:
 * a horizontal flow wrapper (HFFS) for 45 g snack bars with an in-line checkweigher and reject.
 *
 *   heat     seal jaw / fin seal temperatures follow their setpoints (first order, heaters off on
 *            E-stop); HeaterOutput[] is the PID output; JAW_TEMP_LOW while running too cold
 *   packs    rate = SP_PackRate while Running; each pack is weighed (normal around the target),
 *            rejected under CW_LowLimit / over CW_HighLimit (when Cfg_RejectEnable) or for a bad seal
 *            (registration error > 1.8 mm); 5 rejects in a row → CW_CONSEC_REJECTS
 *   film     the reel runs down with film speed; FILM_LOW under 70 mm; empty → FilmSplice state,
 *            a full reel after the splice
 *   OEE      per shift (06:00 / 14:00 / 22:00 UTC): availability, performance, quality, OEE in %
 *   alarms   FW_AlarmCode = code of the highest-severity active alarm (0 none), FW_AlarmText its
 *            text, FW_ActiveAlarms, FW_AlarmWords[] (catalog `bit`); ESTOP / GUARD_OPEN stop the
 *            machine; a catalog alarm with category majorFault stops the user program (controller
 *            major fault), one with category minorFault is a minor fault
 *   commands Cmd_Start / Cmd_Stop / Cmd_Reset / Cmd_AlarmAck are taken and reset, as a rung does
 *
 * The controller status the OPC UA server shows (DeviceStatus/Mode and ErrorStatus) comes from
 * status(). The program only runs while the core says the controller runs:
 * PROGRAM mode (device run = stop, or the notRunning fault) and a major fault freeze everything.
 */
import type { AlarmChange, Repeating, Simulator, StateEvent, StructureEvent, ValueChange, Value } from '@fuuz-sims/sdk';
import type { ControllerStatus } from './opcua/nodes.ts';

const STATE_CODE: Readonly<Record<string, number>> = { Stopped: 0, Running: 1, Starved: 2, Blocked: 3, Jam: 4, RegFault: 4, FilmSplice: 5 };
const STOP_REASON: Readonly<Record<string, number>> = { Stopped: 1, Starved: 2, Blocked: 3, Jam: 4, RegFault: 5, FilmSplice: 6 };
const REEL_M = 2400;               /* film on a full reel, m */
const CORE_MM = 76, REEL_MM = 420; /* core and full reel diameter */
const SHIFT_HOURS = [6, 14, 22];

interface Rng { u: () => number; n: () => number }
/* the OEE window of the current shift */
interface Shift { start: number; plannedS: number; runS: number; total: number; good: number; ideal: number }

export class FlowWrapper {
  sim: Simulator;
  rng: Rng;
  lastT: number;
  lastWork: number;                /* the wrapper's process clock, the one its tags run on (main.ts, equipment) */
  acc: number;
  reelM: number;
  weights: number[];
  consec: number;
  shift!: Shift;
  runS?: number;
  majorFaults: Map<string, string>;
  onValues: (batch: ValueChange[]) => void;
  onAlarm: (e: AlarmChange) => void;
  onState: (e: StateEvent) => void;
  onStructure: (e: StructureEvent) => void;
  timer: Repeating;

  constructor(sim: Simulator, { tickMs = 250 }: { tickMs?: number } = {}) {
    this.sim = sim;
    const r = sim.rng.fork('flowwrap');
    this.rng = { u: () => r.next(), n: () => r.normal() };
    this.lastT = sim.simT;
    this.lastWork = sim.worked('wrapper', 'packaging');
    this.acc = 0;
    this.reelM = REEL_M * 0.62;
    this.weights = [];
    this.consec = 0;
    this.majorFaults = new Map();
    this.onValues = batch => {
      for (const v of batch) {
        if (!v.source || v.source === 'model' || v.value !== true) { continue; }
        if (v.id === 'Cmd_Start') { this.cmd(v.id, () => this.start()); }
        if (v.id === 'Cmd_Stop') { this.cmd(v.id, () => this.sim.setState('Stopped', true)); }
        if (v.id === 'Cmd_Reset') { this.cmd(v.id, () => this.reset()); }
        if (v.id === 'Cmd_AlarmAck') { this.cmd(v.id, () => this.sim.ackAllAlarms()); }
      }
    };
    this.onAlarm = e => this.alarmChanged(e);
    this.onState = e => this.stateChanged(e);
    this.onStructure = e => {
      if (e.op === 'reload') { this.majorFaults.clear(); }   /* a loaded config starts without faults */
      this.alarmTags();
    };
    sim.on('values', this.onValues);
    sim.on('alarm', this.onAlarm);
    sim.on('state', this.onState);
    sim.on('structure', this.onStructure);
    this.newShift(Date.now());
    this.alarmTags();
    this.timer = sim.every(tickMs, () => { try { this.tick(); } catch (e) { sim.log.add({ dir: 'error', summary: 'program: ' + (e as Error).message }); } }).unref();
  }

  has(id: string): boolean { return !!this.sim.tag(id); }
  val(id: string, d: Value = 0): Value { const v = this.sim.get(id)?.value; return v === undefined || v === null ? d : v; }
  /* a number tag's value (the program's tags are numbers) */
  num(id: string, d = 0): number { return this.val(id, d) as number; }
  /* a setpoint inside its tag's range, whatever was written: a negative cut length would wind the reel up */
  sp(id: string, d: number): number {
    const r = this.sim.tag(id)?.range;
    return Math.min(Number(r?.max ?? Infinity), Math.max(Number(r?.min ?? -Infinity), this.num(id, d)));
  }
  set(id: string, v: Value): void {
    if (!this.has(id)) { return; }
    const cur = this.sim.get(id)!.value;
    if (typeof v === 'number' && typeof cur === 'number' && Math.abs(v - cur) < 1e-9) { return; }
    if (JSON.stringify(cur) === JSON.stringify(v)) { return; }
    this.sim.write(id, v, 'model');
  }
  active(id: string): boolean { return this.sim.alarms.list().some(a => a.kind === 'catalog' && a.id === id && a.active); }

  /* ── controller status (DeviceStatus) ──────────────────────────────────────── */
  status(): ControllerStatus {
    const cats = this.sim.alarms.list().filter(a => a.kind === 'catalog' && a.active).map(a => a.category);
    const errorStatus = cats.includes('majorFault') ? 'MajorFault' : cats.includes('minorFault') ? 'ContinuousError' : 'NoError';
    const program = this.sim.cfg.device.run !== 'run' || this.sim.faults.list().some(f => f.target === 'device' && f.type === 'notRunning' && !String(f.source || '').startsWith('major-fault:'));
    return { mode: program ? 'PROGRAM' : 'RUN', errorStatus };
  }

  /* ── commands ──────────────────────────────────────────────────────────────────────────── */
  cmd(id: string, fn: () => void): void {
    setImmediate(() => {
      if (!this.sim.link().running) { return; }    /* the program does not execute: the bit stays set */
      try { fn(); } catch (e) { this.sim.log.add({ dir: 'error', summary: `${id} failed: ${(e as Error).message}` }); }
      if (this.has(id)) { this.sim.write(id, false, 'model'); }
    });
  }

  start(): void {
    if (this.active('ESTOP') || this.active('GUARD_OPEN')) { this.sim.log.add({ dir: 'info', summary: 'Start refused: E-stop / guard door interlock' }); return; }
    const st = this.sim.model.state;
    if (['Stopped', 'Jam', 'RegFault'].includes(st)) { this.sim.setState('Running', false); } else { this.sim.releaseState(); }
  }

  reset(): void {
    for (const a of this.sim.alarms.list()) {
      if (a.kind === 'catalog' && a.active && !['ESTOP', 'CTRL_MAJOR'].includes(a.id) && a.category !== 'majorFault') { this.sim.clearAlarm(a.id); }
    }
    this.consec = 0;
    this.sim.ackAllAlarms();
    if (['Jam', 'RegFault'].includes(this.sim.model.state)) { this.sim.setState('Stopped', true); }
  }

  alarmChanged(e: AlarmChange): void {
    const a = e.alarm;
    if (a?.kind === 'catalog') {
      if (e.op === 'raised' && (a.id === 'ESTOP' || a.id === 'GUARD_OPEN') && this.sim.model.state !== 'Stopped') { this.sim.setState('Stopped', true); }
      if (a.category === 'majorFault') {
        if (e.op === 'raised' && !this.majorFaults.has(a.id)) {
          this.majorFaults.set(a.id, this.sim.injectFault({ target: 'device', type: 'notRunning' }, 'major-fault:' + a.id).id);
        }
        if (e.op === 'cleared' && this.majorFaults.has(a.id)) {
          try { this.sim.clearFault(this.majorFaults.get(a.id) as string); } catch { /* already cleared */ }
          this.majorFaults.delete(a.id);
        }
      }
    }
    if (this.sim.link().running || a?.category === 'majorFault') { this.alarmTags(); }
  }

  stateChanged({ state, prev }: StateEvent): void {
    if (STOP_REASON[state]) { this.set('FW_LastStopReason', STOP_REASON[state]); }
    if (prev === 'FilmSplice' && state !== 'FilmSplice') { this.reelM = REEL_M; if (this.active('FILM_LOW')) { this.sim.clearAlarm('FILM_LOW'); } }
    this.set('FW_State', STATE_CODE[state] ?? 0);
  }

  alarmTags(): void {
    const act = this.sim.alarms.list().filter(a => a.kind === 'catalog' && a.active).sort((a, b) => b.severity - a.severity || a.activeAt - b.activeAt);
    const top = act[0];
    this.set('FW_AlarmCode', top ? (parseInt(String(top.code), 10) || 0) : 0);
    this.set('FW_AlarmText', top ? top.text : '');
    this.set('FW_ActiveAlarms', act.length);
    this.set('Sts_EStopOK', !act.some(a => a.id === 'ESTOP'));
    this.set('Sts_GuardClosed', !act.some(a => a.id === 'GUARD_OPEN'));
    const t = this.sim.tag('FW_AlarmWords');
    if (t) {
      const words: number[] = new Array<number>(t.arrayLength || 1).fill(0);
      const bits = new Map(this.sim.cfg.alarms.filter(a => Number.isInteger(a['bit'])).map(a => [a.id, a['bit'] as number]));
      for (const a of act) { const b = bits.get(a.id); if (b !== undefined && (b >> 4) < words.length) { words[b >> 4]! |= 1 << (b & 15); } }
      this.set('FW_AlarmWords', t.arrayLength ? words : words[0] as number);
    }
  }

  /* ── shift (OEE window) ────────────────────────────────────────────────────────────────── */
  shiftStartOf(now: number): number {
    const d = new Date(now);
    const h = d.getUTCHours();
    const start = [...SHIFT_HOURS].reverse().find(x => x <= h);
    const s = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), start ?? (SHIFT_HOURS[2] as number)));
    if (start === undefined) { s.setUTCDate(s.getUTCDate() - 1); }
    return s.getTime();
  }

  newShift(now: number): void {
    this.shift = { start: this.shiftStartOf(now), plannedS: 0, runS: 0, total: 0, good: 0, ideal: 0 };
    this.set('FW_ShiftStart', this.shift.start);
  }

  /* ── the scan ──────────────────────────────────────────────────────────────────────────── */
  tick(): void {
    const sim = this.sim;
    const t = sim.simT;
    const dt = Math.max(0, t - this.lastT);
    this.lastT = t;
    /* how much of dt the wrapper worked: it runs unevenly, with short gaps in the infeed */
    const worked = sim.worked('wrapper', 'packaging'), share = dt > 0 ? Math.max(0, worked - this.lastWork) / dt : 1;
    this.lastWork = worked;
    if (!sim.link().running || dt <= 0) { return; }
    if (this.shiftStartOf(Date.now()) !== this.shift.start) { this.newShift(Date.now()); }
    const st = sim.model.state;
    const running = st === 'Running';
    const r = this.rng;

    /* heaters */
    const heat = !this.active('ESTOP');
    const zones: Array<[string, string, number]> = [['FW_JawTempTop', 'SP_JawTemp', 0], ['FW_JawTempBottom', 'SP_JawTemp', -1.5], ['FW_FinSealTemp', 'SP_FinSealTemp', 0]];
    const out: number[] = [];
    for (const [pv, sp, off] of zones) {
      const target = heat ? this.sp(sp, 160) + off : 25;
      const cur = this.num(pv, 25);
      const a = 1 - Math.exp(-dt / (heat ? 90 : 900));
      const next = cur + (target - cur) * a + 0.15 * r.n() * Math.min(1, dt);
      this.set(pv, Math.round(next * 100) / 100);
      out.push(heat ? Math.max(0, Math.min(100, 32 + (target - next) * 6 + (running ? 18 : 0))) : 0);
    }
    out.push(heat ? Math.max(0, Math.min(100, (out[2] as number) * 0.95)) : 0);
    this.set('FW_HeaterOutput', out.map(x => Math.round(x * 10) / 10));
    const cold = this.num('FW_JawTempTop', 0) < this.sp('SP_JawTemp', 160) - 12;
    this.set('Sts_HeatersAtTemp', !cold);
    if (running && cold && !this.active('JAW_TEMP_LOW')) { sim.raiseAlarm('JAW_TEMP_LOW'); }
    if (!cold && this.active('JAW_TEMP_LOW')) { sim.clearAlarm('JAW_TEMP_LOW'); }

    /* packs and the checkweigher */
    const sp = this.sp('SP_PackRate', 100);
    const rate = running ? sp * (0.975 + 0.02 * r.u()) * share : 0;
    this.set('FW_PackRate', Math.round(rate * 10) / 10);
    this.acc += rate / 60 * dt;
    let n = Math.floor(this.acc);
    this.acc -= n;
    n = Math.min(n, 5000);
    const target = this.sp('CW_TargetWeight', 45), lo = this.sp('CW_LowLimit', 43.2), hi = this.sp('CW_HighLimit', 48.5);
    const rejectOn = this.val('Cfg_RejectEnable', true);
    const regErr = Math.abs(this.num('FW_RegError', 0));
    let total = 0, good = 0, under = 0, over = 0, seal = 0, last: number | null = null;
    for (let i = 0; i < n; i++) {
      const w = target + 0.55 + 1.05 * r.n();
      last = w;
      this.weights.push(w); if (this.weights.length > 50) { this.weights.shift(); }
      total++;
      let rej: string | null = null;
      if (regErr > 1.8 && r.u() < 0.5) { rej = 'seal'; seal++; }
      else if (rejectOn && w < lo) { rej = 'under'; under++; }
      else if (rejectOn && w > hi) { rej = 'over'; over++; }
      if (rej) { this.consec++; } else { good++; this.consec = 0; }   /* CW_CONSEC_REJECTS stays until Cmd_Reset */
      if (this.consec >= 5 && !this.active('CW_CONSEC_REJECTS')) { sim.raiseAlarm('CW_CONSEC_REJECTS'); }
    }
    if (total) {
      this.set('FW_TotalCount', (this.num('FW_TotalCount') + total) >>> 0);
      this.set('FW_GoodCount', (this.num('FW_GoodCount') + good) >>> 0);
      if (under) { this.set('CW_RejectUnder', (this.num('CW_RejectUnder') + under) >>> 0); }
      if (over) { this.set('CW_RejectOver', (this.num('CW_RejectOver') + over) >>> 0); }
      if (seal) { this.set('FW_RejectSeal', (this.num('FW_RejectSeal') + seal) >>> 0); }
      this.set('CW_LastWeight', Math.round((last as number) * 100) / 100);
      const m = this.weights.reduce((a, b) => a + b, 0) / this.weights.length;
      const sd = Math.sqrt(this.weights.reduce((a, b) => a + (b - m) ** 2, 0) / Math.max(1, this.weights.length - 1));
      this.set('CW_AvgWeight', Math.round(m * 100) / 100);
      this.set('CW_StdDev', Math.round(sd * 1000) / 1000);
    }
    this.set('FW_ConsecRejects', this.consec);

    /* film reel */
    const cut = this.sp('SP_CutLength', 160);
    const filmMpm = rate * cut / 1000;
    this.reelM = Math.max(0, this.reelM - filmMpm / 60 * dt);
    const dia = Math.sqrt(CORE_MM ** 2 + (REEL_MM ** 2 - CORE_MM ** 2) * this.reelM / REEL_M);
    this.set('FW_RollDiameter', Math.round(dia * 10) / 10);
    const low = dia < 120;
    this.set('Sts_FilmLow', low);
    if (low && !this.active('FILM_LOW')) { sim.raiseAlarm('FILM_LOW'); }
    if (this.reelM <= 0 && running) { sim.setState('FilmSplice', false); }

    /* OEE, run time, energy */
    const sh = this.shift;
    if (st !== 'Stopped' || this.val('FW_LastStopReason') !== 1) { sh.plannedS += dt; }
    if (running) {
      sh.runS += dt; sh.ideal += sp / 60 * dt;
      this.runS = (this.runS ?? this.num('FW_RunTimeS')) + dt;
      this.set('FW_RunTimeS', Math.floor(this.runS));
    }
    sh.total += total; sh.good += good;
    const A = sh.plannedS > 0 ? sh.runS / sh.plannedS : 1;
    const P = sh.ideal > 0 ? Math.min(1, sh.total / sh.ideal) : 1;
    const Q = sh.total > 0 ? sh.good / sh.total : 1;
    this.set('FW_Availability', Math.round(A * 1000) / 10);
    this.set('FW_Performance', Math.round(P * 1000) / 10);
    this.set('FW_Quality', Math.round(Q * 1000) / 10);
    this.set('FW_OEE', Math.round(A * P * Q * 1000) / 10);
    const kw = 1.2 + (running ? 1.6 : 0) + out.reduce((a, b) => a + b, 0) / 100 * 0.9;
    this.set('FW_EnergyTotal', Math.round((this.num('FW_EnergyTotal') + kw * dt / 3600) * 1000) / 1000);
    this.set('FW_State', STATE_CODE[st] ?? 0);
  }

  close(): void {
    this.timer.stop();
    this.sim.off('values', this.onValues); this.sim.off('alarm', this.onAlarm); this.sim.off('state', this.onState); this.sim.off('structure', this.onStructure);
  }
}
