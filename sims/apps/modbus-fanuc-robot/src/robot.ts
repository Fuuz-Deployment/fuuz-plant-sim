/*
 * robot.ts — the R-30iB Plus behavior behind the Modbus tables: UOP handshake, program
 * execution (a pick-and-place cycle), positions, counters and alarms.
 *
 * It is the core's device model (modelFactory), so the engine ticks it on simulated time and
 * freezes it when the controller is not running. The Device page's state buttons map to robot
 * actions: Running = start (as PROD_START), Paused = hold, Idle = abort, Faulted = collision.
 *
 * UOP inputs UI[1..18] come from settings.uopSource:
 *   'flags' (default): UI[k] = F[k] (coils 20000+), a real "UI on Rack 34" assignment
 *   'dout':            UI[k] = DO[doutMap[k]] (coils 0+), the "UI on Rack 0 memory" pattern
 *   'none':            UI tags are only changed from the simulator UI
 * The UI tags themselves are read-only discrete inputs 20000-20017, as on the robot.
 *
 * Every robot output is written with sim.write(id, v, 'model'); tags missing from a user-edited
 * config are skipped.
 */
import type { AlarmChange, DeviceModel, Pace, Rng, Sim } from '@fuuz-sims/sdk';
import { UI, PRG_STATUS, SEVERITY, severityEffect, parseCode } from './fanuc.ts';
import { settingsOf } from './schemas.ts';
import type { RobotSettings } from './schemas.ts';

export { SETTINGS_DEFAULTS } from './schemas.ts';

/* UI tag ids by UI number (the preset's names). PNS1-8 is one bool[8] tag. */
const UI_TAGS: Readonly<Record<string, string>> = { 1: 'UI_IMSTP', 2: 'UI_HOLD', 3: 'UI_SFSPD', 4: 'UI_CSTOPI', 5: 'UI_RESET', 6: 'UI_START', 7: 'UI_HOME', 8: 'UI_ENBL', 17: 'UI_PNSTROBE', 18: 'UI_PROD_START' };
const UO_TAGS: Readonly<Record<string, string>> = { 1: 'UO_CMDENBL', 2: 'UO_SYSRDY', 3: 'UO_PROGRUN', 4: 'UO_PAUSED', 5: 'UO_HELD', 6: 'UO_FAULT', 7: 'UO_ATPERCH', 8: 'UO_TPENBL', 9: 'UO_BATALM', 10: 'UO_BUSY', 19: 'UO_SNACK' };

/* Waypoints (world, mm / deg) and the cycle. Durations in seconds at 100 % override, scaled to settings.cycleTimeS. */
type Pose = [number, number, number, number, number, number];
type Waypoint = 'HOME' | 'PICK_APP' | 'PICK' | 'PLACE_APP' | 'PLACE';
/* one program line: move to a waypoint, or open / close the gripper, taking s seconds at 100 % */
interface Step { line: number; to?: Waypoint; grip?: boolean; s: number }
interface Sequence { steps: readonly Step[]; i: number; t: number; from: Pose; macro: boolean }
interface Program { name: string; line: number; status: number; parent: string }
interface Edge { t: number; acted: boolean }

/* a FANUC alarm occurrence, as the ALM[] records show it */
export interface AlarmOccurrence {
  id: string; code: string | number; at: number; severity: string; severityCode: number;
  facilityId: number; number: number; message: string; cause: string;
  causeFacility?: number; causeNumber?: number;
}

const P: Readonly<Record<Waypoint, Pose>> = {
  HOME: [500, 0, 600, 180, 0, 0],
  PICK_APP: [650, -350, 300, 180, 0, 0], PICK: [650, -350, 155, 180, 0, 0],
  PLACE_APP: [650, 350, 320, 180, 0, 90], PLACE: [650, 350, 185, 180, 0, 90]
};
const CYCLE: readonly Step[] = [
  { line: 2, to: 'PICK_APP', s: 1.4 }, { line: 3, to: 'PICK', s: 0.6 }, { line: 4, grip: true, s: 0.4 },
  { line: 5, to: 'PICK_APP', s: 0.6 }, { line: 6, to: 'PLACE_APP', s: 1.6 }, { line: 7, to: 'PLACE', s: 0.6 },
  { line: 8, grip: false, s: 0.4 }, { line: 9, to: 'PLACE_APP', s: 0.6 }, { line: 10, to: 'HOME', s: 1.2 }
];
const CYCLE_S = CYCLE.reduce((a, c) => a + c.s, 0);
const HOME_MACRO: readonly Step[] = [{ line: 1, to: 'HOME', s: 2 }];

/* A plausible 6-axis inverse kinematics stand-in: smooth, bounded joint angles from XYZWPR. */
function joints([x, y, z, w, , r]: Pose): Pose {
  const rr = Math.hypot(x, y);
  const j1 = Math.atan2(y, x) * 180 / Math.PI;
  const j2 = (rr - 500) / 8 - (z - 600) / 20;
  const j3 = -(z - 600) / 6 - (rr - 500) / 20;
  return [j1, j2, j3, 0, -90 - j2 - j3 + (180 - w), r - j1];
}
const lerp = (a: Pose, b: Pose, t: number): Pose => a.map((v, i) => v + ((b[i] ?? 0) - v) * t) as Pose;
const ease = (t: number): number => t * t * (3 - 2 * t);

export class RobotModel implements DeviceModel {
  sim: Sim;
  rng: Rng;
  prog: Program;
  selected: string | null;
  sequence: Sequence | null;
  held: boolean;
  servoOn: boolean;
  pos: Pose;
  cycleStart: number;
  pace: Pace;                       /* the cell's process clock: it waits for a part now and then (core irregular.ts) */
  ui: boolean[];
  edge: Array<Edge | null>;
  snackUntil: number;
  alarmsActive: AlarmOccurrence[];
  alarmsHistory: AlarmOccurrence[];
  booted: boolean;
  state: string;
  auto: boolean;
  /* set by the server once the I/O arrays hold their preset values */
  ready = false;

  constructor(sim: Sim, rng: Rng) {
    this.sim = sim;
    this.rng = rng;
    this.prog = { name: '', line: 0, status: PRG_STATUS.ABORTED, parent: '' };
    this.selected = null;        /* PNS-selected program name */
    this.sequence = null;        /* { steps, i, t, from, macro } */
    this.held = false;
    this.servoOn = true;
    this.pos = [...P.HOME];
    this.cycleStart = 0;
    this.pace = this.sim.pace('robot', 'robot');
    this.ui = new Array<boolean>(19).fill(false);                 /* UI[1..18], index = UI number */
    this.edge = new Array<Edge | null>(19).fill(null);                /* { t, acted } per UI while high */
    this.snackUntil = 0;
    this.alarmsActive = [];      /* newest first: occurrences */
    this.alarmsHistory = [];
    this.booted = false;
    this.state = 'Idle';
    this.auto = true;
  }

  /* ── core model interface ── */
  states(): string[] { return ['Idle', 'Running', 'Paused', 'Faulted']; }
  alarmFor(): string | null { return null; }
  release(): void {}
  set(state: string): string | null {
    const prev = this.state;
    if (state === 'Running') { if (this.prog.status === PRG_STATUS.PAUSED) { this._resume(); } else { this._tryStart(this.selected || this._pnsName(1)); } }
    else if (state === 'Paused') { this._pause(true); }
    else if (state === 'Idle') { this._abort(); }
    else if (state === 'Faulted') { this.raise('SRVO_050'); }
    else { throw Object.assign(new Error('unknown state ' + state), { status: 400 }); }
    this._outputs();
    return this.state !== prev ? this.state : null;
  }

  settings(): RobotSettings { return settingsOf(this.sim.cfg?.settings); }
  now(): number { return this.sim.clock(); }

  /* ── tag helpers ── */
  val(id: string): unknown { return this.sim.get(id)?.value; }
  put(id: string, v: unknown): void { const cur = this.sim.get(id); if (!cur) { return; } const same = Array.isArray(v) ? JSON.stringify(cur.value) === JSON.stringify(v) : Object.is(cur.value, v); if (!same) { try { this.sim.write(id, v, 'model'); } catch { /* removed tag */ } } }
  putEl(id: string, i: number, v: unknown): void { const cur = this.val(id); if (!Array.isArray(cur) || i >= cur.length || cur[i] === v) { return; } const a = [...cur]; a[i] = v; this.put(id, a); }

  /* ── tick (simulated time; only while the controller runs) ── */
  tick(dtS: number): string | null {
    const prev = this.state;
    if (!this.ready) { return null; }
    if (!this.booted) { this._boot(); }
    this.processInputs();
    this._advance(this.pace.advance(dtS));
    this._outputs();
    return this.state !== prev ? this.state : null;
  }

  _boot(): void {
    this.booted = true;
    this.selected = this._pnsName(1);
    this.ui = this._refreshUI();
    this.ui.forEach((v, k) => { if (v) { this.edge[k] = { t: this.now(), acted: true }; } });
    if (!this.ui[UI.IMSTP]) { this.raise('SRVO_037'); }
    if (this.settings().autoRun && this._cmdEnbl()) { this._start(this.selected); }
  }

  /* UI[1..18] from the configured source */
  _refreshUI(): boolean[] {
    const s = this.settings();
    const next = new Array<boolean>(19).fill(false);
    if (s.uopSource === 'flags') { const f = (this.val('F') || []) as readonly unknown[]; for (let k = 1; k <= 18; k++) { next[k] = !!f[k - 1]; } }
    else if (s.uopSource === 'dout') { const d = (this.val('DO') || []) as readonly unknown[]; for (const [k, o] of Object.entries(s.doutMap || {})) { next[+k] = !!d[+o - 1]; } }
    else { for (const [k, id] of Object.entries(UI_TAGS)) { next[+k] = !!this.val(id); } const pns = (this.val('UI_PNS') || []) as readonly unknown[]; for (let i = 0; i < 8; i++) { next[9 + i] = !!pns[i]; } }
    if (s.uopSource !== 'none') {
      for (const [k, id] of Object.entries(UI_TAGS)) { this.put(id, next[+k]); }
      this.put('UI_PNS', next.slice(9, 17));
    }
    return next;
  }

  /* Edge detection and UOP actions. Called on every tick and synchronously on UOP-source writes. */
  processInputs(): void {
    if (!this.booted) { return; }
    const s = this.settings();
    const now = this.now();
    const prev = this.ui, next = this._refreshUI();
    this.ui = next;     /* first: the handlers read the other inputs of the same write (PNS bits with the strobe, *IMSTP with RESET) */
    const minP = Math.max(0, +s.minPulseMs || 0);
    for (let k = 1; k <= 18; k++) {
      const was = prev[k], is = next[k];
      if (is && !was) { this.edge[k] = { t: now, acted: false }; }
      const ed = this.edge[k];
      if (is && ed && !ed.acted && now - ed.t >= minP) { ed.acted = true; this._rising(k); }
      if (!is && was) { const e = this.edge[k]; this.edge[k] = null; if (e && now - e.t >= minP) { this._falling(k); } }
    }
    /* level-sensitive safety inputs */
    if (!next[UI.IMSTP]) { if (this.servoOn || !this._active('SRVO_037')) { this.raise('SRVO_037'); } }
    if (!next[UI.HOLD] && this.prog.status === PRG_STATUS.RUNNING) { this._pause(true); }
    if (!next[UI.SFSPD] && this.prog.status === PRG_STATUS.RUNNING) { this.raise('SRVO_004'); }
    if (next[UI.HOLD] && this.held && this.prog.status !== PRG_STATUS.RUNNING) { this.held = false; }
    this._outputs();
  }

  _rising(k: number): void {
    if (k === UI.RESET) { this._reset(); }
    else if (k === UI.CSTOPI) { this._abort(); }
    else if (k === UI.PNSTROBE) {
      const n = this.ui.slice(UI.PNS1, UI.PNS1 + 8).reduce((acc, b, i) => acc | ((b ? 1 : 0) << i), 0);
      const pns = this._latchedPns();
      this.selected = this._pnsName(pns);
      this.putEl('GO', 0, pns);
      this.put('UO_SNO', Array.from({ length: 8 }, (_, i) => !!((pns >> i) & 1)));
      this.snackUntil = this.now() + Math.max(50, +this.settings().snackPulseMs || 300);
      this.sim.log.add({ dir: 'info', summary: `PNS strobe: PNS bits ${n} selected ${this.selected}` });
    }
    else if (k === UI.HOME) { if (this._cmdEnbl() && this.prog.status !== PRG_STATUS.RUNNING) { this._run('HOME', HOME_MACRO, true); } }
  }

  _falling(k: number): void {
    const s = this.settings();
    if (k === UI.START) {
      if (this.prog.status === PRG_STATUS.PAUSED) { this._resume(); }
      else if (!s.startForContinueOnly) { this._tryStart(this.selected || this._pnsName(1)); }
    } else if (k === UI.PROD_START) {
      this._tryStart(this.selected);
    }
  }

  _latchedPns(): number { const bits = this.ui.slice(UI.PNS1, UI.PNS1 + 8); return bits.reduce((acc, b, i) => acc | ((b ? 1 : 0) << i), 0) + (+this.settings().pnsBase || 0); }
  _pnsName(n: number): string { return 'PNS' + String(n).padStart(4, '0'); }

  _cmdEnbl(): boolean {
    const s = this.settings();
    return !!(s.remote && s.mode === 'AUTO' && !s.tpEnabled && this.ui[UI.ENBL] && this.ui[UI.IMSTP] && this.ui[UI.HOLD] && this.ui[UI.SFSPD] && !this._faulted() && this.servoOn);
  }

  _tryStart(name: string | null): void {
    if (!name || !this._cmdEnbl()) { this.raise('INTP_105', `INTP-105 (${name || this._pnsName(0)}, 1) Run request failed`); return; }
    if (this.prog.status === PRG_STATUS.RUNNING) { return; }
    this._start(name);
  }

  _start(name: string | null): void {
    if (!name) { return; }
    this.prog = { name, line: 1, status: PRG_STATUS.RUNNING, parent: '' };
    this._run(name, CYCLE, false);
  }

  _run(name: string, steps: readonly Step[], macro: boolean): void {
    this.prog = { name, line: steps[0]!.line, status: PRG_STATUS.RUNNING, parent: '' };
    this.sequence = { steps, i: 0, t: 0, from: [...this.pos], macro };
    this.cycleStart = this.sim.simT;
    this.held = false;
    this._outputs();
  }

  _resume(): void {
    if (!this._cmdEnbl()) { this.raise('INTP_106', `INTP-106 (${this.prog.name}, ${this.prog.line}) Continue request failed`); return; }
    if (this.prog.status === PRG_STATUS.PAUSED && this.sequence) { this.prog.status = PRG_STATUS.RUNNING; this.held = false; }
  }

  _pause(held: boolean): void { if (this.prog.status === PRG_STATUS.RUNNING) { this.prog.status = PRG_STATUS.PAUSED; } if (held) { this.held = true; } }

  _abort(): void { this.prog = { ...this.prog, status: PRG_STATUS.ABORTED }; this.sequence = null; this.held = false; }

  _reset(): void {
    /* FAULT RESET clears every alarm whose cause is gone, and restores servo power */
    const keep = new Set<string>();
    if (!this.ui[UI.IMSTP]) { keep.add('SRVO_037'); }
    if (!this.ui[UI.SFSPD]) { keep.add('SRVO_004'); }
    for (const a of this.sim.alarms.list().filter(x => x.kind === 'catalog')) {
      if (keep.has(a.id)) { continue; }
      if (a.active) { this.sim.clearAlarm(a.id); }
      if (!a.acked) { this.sim.ackAlarm(a.key); }
    }
    this.alarmsActive = this.alarmsActive.filter(o => keep.has(o.id));
    this.servoOn = !this.alarmsActive.some(o => severityEffect(o.severity).servoOff);
    this._outputs();
  }

  /* ── alarms ── */
  raise(id: string, text?: string): void {
    try { this.sim.raiseAlarm(id, text ? { text } : undefined); } catch { /* not in the catalog */ }
  }

  _active(id: string): boolean { return this.alarmsActive.some(o => o.id === id); }
  _faulted(): boolean { return this.alarmsActive.some(o => severityEffect(o.severity).fault); }

  /* Core alarm events (raised by us, the UI, scenarios) → FANUC alarm lists and their effect. */
  onAlarm(e: AlarmChange): void {
    const a = e.alarm;
    if (a.kind !== 'catalog') { return; }
    const def: Record<string, unknown> = (this.sim.cfg.alarms || []).find(x => x.id === a.id) || {};
    const code = parseCode(a.code);
    if (e.op === 'raised') {
      const sev = String(def['fanucSeverity'] || 'WARN');
      const occ: AlarmOccurrence = {
        id: a.id, code: a.code, at: a.activeAt || this.now(), severity: sev, severityCode: SEVERITY[sev] ?? 0,
        facilityId: code?.facilityId ?? 0, number: code?.number ?? 0,
        message: String(a.text || '').startsWith(String(a.code)) ? a.text : `${a.code} ${a.text || ''}`.trim(), cause: String(def['cause'] || '')
      };
      this.alarmsHistory.unshift(occ);
      if (this.alarmsHistory.length > 100) { this.alarmsHistory.length = 100; }
      const eff = severityEffect(sev);
      if (eff.fault) { this.alarmsActive = [occ, ...this.alarmsActive.filter(o => o.id !== a.id)]; }
      if (eff.servoOff) { this.servoOn = false; }
      if (eff.abort) { this._abort(); } else if (eff.stop) { this._pause(false); }
    } else if (e.op === 'cleared' || e.op === 'removed') {
      this.alarmsActive = this.alarmsActive.filter(o => o.id !== a.id);
      if (!this.alarmsActive.some(o => severityEffect(o.severity).servoOff) && this.ui[UI.IMSTP]) { this.servoOn = true; }
    }
    this._outputs();
  }

  activeAlarms(): AlarmOccurrence[] { return this.alarmsActive; }
  alarmHistory(): AlarmOccurrence[] { return this.alarmsHistory; }

  /* ── motion ── */
  _advance(dtS: number): void {
    if (!this.sequence || this.prog.status !== PRG_STATUS.RUNNING) { return; }
    const s = this.settings();
    const ov = Math.max(1, Math.min(100, Number(this.val('Override')) || 100)) / 100;
    let left = dtS;
    /* re-read the sequence every pass: _cycleDone() may start the next one (or end it) mid-tick */
    while (left > 0 && this.sequence && this.prog.status === PRG_STATUS.RUNNING) {
      const q = this.sequence;
      const st = q.steps[q.i];
      if (!st) { break; }
      const k = (q.macro ? 1 : Math.max(0.5, +s.cycleTimeS || 8) / CYCLE_S) / ov;
      const dur = st.s * k;
      const take = Math.min(left, dur - q.t);
      q.t += take; left -= take;
      if (st.to) { this.pos = lerp(q.from, P[st.to], ease(Math.min(1, q.t / dur))); }
      this.prog.line = st.line;
      if (q.t >= dur - 1e-9) {
        if (st.grip !== undefined) { this._grip(st.grip); }
        q.i++; q.t = 0; q.from = [...this.pos];
        if (q.i >= q.steps.length) { this._cycleDone(); }
      }
    }
    this._positionTags();
  }

  _grip(close: boolean): void {
    this.putEl('RO', 0, close); this.putEl('RO', 1, !close);
    this.putEl('RI', 0, close); this.putEl('RI', 1, !close);
    if (close) { this.putEl('DI', 0, false); } else { this.putEl('DI', 2, true); }
  }

  _cycleDone(): void {
    const q = this.sequence;
    if (!q) { return; }
    if (q.macro) { this.prog = { ...this.prog, line: q.steps[q.steps.length - 1]!.line + 1, status: PRG_STATUS.ABORTED }; this.sequence = null; return; }
    const r = [...((this.val('R') || []) as readonly number[])];
    if (r.length >= 4) {
      /* the program restarts its counters together before R[1] passes the INT16 a PLC reads (HR 0) */
      if ((r[0] || 0) >= 32767) { r[0] = r[2] = r[3] = 0; }
      const reject = this.rng.chance(Number(this.settings().rejectRate) || 0);
      r[0] = (r[0] || 0) + 1;
      r[1] = Math.round((this.sim.simT - this.cycleStart) * 1000);
      if (reject) { r[3] = (r[3] || 0) + 1; } else { r[2] = (r[2] || 0) + 1; }
      this.put('R', r);
      this.putEl('GO', 2, ((r[0] ?? 0) | 0) & 0xFFFF);
      this.putEl('DI', 1, reject);
    }
    this.putEl('DI', 0, true); this.putEl('DI', 2, false);
    this.putEl('DO', 0, !((this.val('DO') || []) as readonly unknown[])[0]);     /* DO[1] toggles: cycle complete */
    this.prog.line = 11;
    /* the program loops until CSTOPI */
    this.sequence = { steps: CYCLE, i: 0, t: 0, from: [...this.pos], macro: false };
    this.cycleStart = this.sim.simT;
  }

  _positionTags(): void {
    const j = joints(this.pos);
    const f = ['X', 'Y', 'Z', 'W', 'P', 'R'];
    f.forEach((n, i) => this.put('Pos_' + n, Math.round((this.pos[i] ?? 0) * 1000) / 1000));
    j.forEach((v, i) => this.put('Pos_J' + (i + 1), Math.round(v * 1000) / 1000));
  }

  /* ── UO outputs, PRG tags, display state ── */
  _outputs(): void {
    if (!this.sim.alarms) { return; }   /* still inside the engine's load() */
    const s = this.settings();
    const running = this.prog.status === PRG_STATUS.RUNNING;
    const paused = this.prog.status === PRG_STATUS.PAUSED;
    const faulted = this._faulted();
    const atHome = Math.hypot(this.pos[0] - P.HOME[0], this.pos[1] - P.HOME[1], this.pos[2] - P.HOME[2]) < 1;
    const out: Record<string, boolean> = {
      1: this._cmdEnbl(), 2: this.servoOn, 3: running, 4: paused, 5: this.held, 6: faulted, 7: atHome, 8: !!s.tpEnabled,
      9: this.alarmsActive.some(o => o.id === 'SRVO_065') || this.alarmsHistory.slice(0, 1).some(o => o.id === 'SRVO_065'),
      10: running || !!this.sequence?.macro, 19: this.now() < this.snackUntil
    };
    for (const [k, id] of Object.entries(UO_TAGS)) { this.put(id, !!out[k]); }
    this.put('Prg_Name', this.prog.name); this.put('Prg_Line', this.prog.line); this.put('Prg_Status', this.prog.status); this.put('Prg_Parent', this.prog.parent);
    const top = this.alarmsActive[0];
    this.put('Alm_Active', top?.message || '');
    this.putEl('GO', 1, top ? (top.facilityId * 1000 + top.number) & 0xFFFF : 0);
    this.state = faulted ? 'Faulted' : running ? 'Running' : paused ? 'Paused' : 'Idle';
  }
}
