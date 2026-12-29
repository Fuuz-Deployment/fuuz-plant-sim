/*
 * plant.ts — the aerostructures plant runtime: serialized parts flowing through the routing, one
 * state machine per unit, on top of the core (which has one device-level state model only).
 *
 * Routing (operation numbers as on the traveler / router):
 *   op 10  LAYUP     LAY01 AFP cell, LAY02 hand layup (laser projector)       → queue Cure
 *   op 20  CURE      AC01, AC02 autoclaves, batch loads of up to 4 parts       → queue Machining
 *   op 30  MACHINE   CNC01, CNC02 5-axis trim and drill (OPC 40501 vocabulary) → queue NDT
 *   op 40  NDT       UT01 through-transmission ultrasonic C-scan              → queue CMM
 *   op 50  CMM       CMM01 dimensional inspection, AS9102 FAI on the first part of a work order
 *   op 60  ASSEMBLY  JIG01, JIG02 drill and fasten in the assembly jig        → shipped
 * A cure deviation, an NDT reject, a CMM failure or prepreg used past its out-life opens an NCR and
 * puts the part on MRB hold; MRB dispositions it after settings.plant.mrbHoldS (use-as-is / rework
 * back into the routing, or scrap).
 *
 * The runtime is independent of the OPC UA server and talks to the rest only through the core:
 *   - it writes the unit tags (state, phase, serials, process values) with source 'model'
 *   - it reads a few tags others write: CNCn_FeedOverride, CNCn_FixtureOffset, PREPREG_OutTimeH,
 *     the autoclave thermocouples (engine 'follow' generators, so tag faults reach the cure logic)
 *   - catalog alarms stop units (Down: breakdown, Held: process hold); it raises its own breakdown
 *     alarms on an exponential clock (settings.plant.mtbfScale) and clears them after the repair time
 * Durations are simulated seconds, so the core's timeFactor accelerates everything.
 */
import { EventEmitter } from 'node:events';
import type { Pace, Repeating, RhythmKind, Rng, Simulator, ValueChange } from '@fuuz-sims/sdk';
import { DEFAULT_PLANT, plantOf } from './schemas.ts';
import type { PlantSettings } from './schemas.ts';
import type { AlarmEvent, AlarmRecord } from './server/alarms.ts';
import type { StructureEvent } from './server/index.ts';

export { DEFAULT_PLANT };

/* value → name of an enumeration object */
const names = (o: Record<string, number>): Record<number, string> => Object.fromEntries(Object.entries(o).map(([k, v]) => [v, k]));

export const UNIT_STATE = { Stopped: 0, Idle: 1, Running: 2, Blocked: 3, Held: 4, Down: 5 };
export type UnitStatus = keyof typeof UNIT_STATE;
export const UNIT_STATE_NAME = names(UNIT_STATE);

export const AC_PHASE = { Idle: 0, Loading: 1, LeakCheck: 2, Rebag: 3, Pressurize: 4, Ramp1: 5, IntermediateHold: 6, Ramp2: 7, CureDwell: 8, Cooldown: 9, Vent: 10, Unload: 11 };
export const AC_PHASE_NAME = names(AC_PHASE);
/* OPC 40501-1 enumerations */
export const PROGRAM_STATE = { Initializing: 0, Running: 1, Ended: 2, Interrupted: 3, Aborted: 4 };
export const CHANNEL_STATE = { Active: 0, Interrupted: 1, Reset: 2 };

/* Cure recipes (PROTOCOL.md § 3.2). Temperatures °C, pressure psig, vacuum inHg, rates °C/min. */
export interface Recipe {
  spec: string; material: string; pressureSP: number; vacFull: number; vacCure: number; vacMin: number; ventAt: number;
  rampRate: number; maxRate: number; band: number; steps: Array<{ t: number; holdMin: number }>; coolRate: number; ventBelow: number;
}
export const RECIPES: Record<string, Recipe> = {
  'ACM-CURE-8552-B': {
    spec: 'ACM-PS-1052 Rev C', material: 'IM7/8552 UD tape', pressureSP: 100, vacFull: 28, vacCure: 6, vacMin: 3, ventAt: 15,
    rampRate: 2, maxRate: 3, band: 5, steps: [{ t: 110, holdMin: 60 }, { t: 180, holdMin: 120 }], coolRate: 3, ventBelow: 60
  },
  'ACM-CURE-350F-A': {
    spec: 'ACM-PS-1040 Rev F', material: 'Toughened epoxy 350F fabric', pressureSP: 85, vacFull: 28, vacCure: 26, vacMin: 22, ventAt: 0,
    rampRate: 2, maxRate: 3, band: 5.5, steps: [{ t: 177, holdMin: 120 }], coolRate: 3, ventBelow: 60
  }
};

export interface PartDef { pn: string; desc: string; recipe: string; plies: number; kgPerPly: number; features: number; faiFeatures: number; holes: number; fasteners: number; utScanS: number }
export const PART_NUMBERS: PartDef[] = [
  { pn: 'ACM-57110-301', desc: 'Inboard flap lower skin', recipe: 'ACM-CURE-8552-B', plies: 32, kgPerPly: 0.6, features: 186, faiFeatures: 412, holes: 412, fasteners: 380, utScanS: 1500 },
  { pn: 'ACM-57240-105', desc: 'Spoiler upper skin', recipe: 'ACM-CURE-350F-A', plies: 24, kgPerPly: 0.45, features: 142, faiFeatures: 318, holes: 296, fasteners: 270, utScanS: 1100 }
];

const AMBIENT = 24;
const CLEANROOM = ['CR_Temp', 'CR_RH', 'CR_Particles05'];
const round = (v: number, d = 2): number => { const p = 10 ** d; return Math.round(v * p) / p; };
const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));

export type QueueName = 'cure' | 'machining' | 'ndt' | 'cmm' | 'assembly';
export interface WorkOrder { id: string; def: PartDef; qty: number; started: number; shipped: number; faiSerial: string; faiStatus: 'Open' | 'Complete' | 'Failed' }
/* a serialized part on its traveler */
export interface Part {
  serial: string; def: PartDef; wo: string; woRef: WorkOrder; fai: boolean; history: string[]; ncrs: number; queuedAt: number;
  materialLot?: string; pendingNcr?: string | null; cureLoad?: string; cureDeviation?: boolean; machinedOn?: string; kcShift?: number;
}
export interface MrbEntry { part: Part; id: string; text: string; next: QueueName | null; until: number }
interface Breakdown { alarm: string; mtbfS: number; mttrS: number }
interface StopReason { kind: 'Down' | 'Held'; id?: string; text?: string }
export interface UnitOptions { downAlarms?: string[]; holdAlarms?: string[]; holdLimitTags?: string[]; breakdown?: Breakdown | null; output?: QueueName | null; pace?: RhythmKind }
/* a 'values' event entry: who wrote it */
type ValueEvent = ValueChange & { source?: string };
/* the core's alarm records (sim.alarms.records, key → record) */
const alarmRecords = (sim: Simulator): Map<string, AlarmRecord> => (sim.alarms as unknown as { records: Map<string, AlarmRecord> }).records;
const alarmList = (sim: Simulator): AlarmRecord[] => sim.alarms.list() as AlarmRecord[];

/* ── base unit ─────────────────────────────────────────────────────────────────────────── */
class Unit {
  rt: PlantRuntime;
  key: string;
  name: string;
  status: UnitStatus = 'Idle';
  reason = '';
  part: Part | null = null;
  out: Part[] = [];           /* parts finished, waiting for room downstream */
  phase = 0;
  phaseT = 0;
  phaseNames: Record<number, string> | null = null;
  downAlarms: string[];
  holdAlarms: string[];
  holdLimitTags: string[];   /* hold while a limit alarm on one of these tags is active */
  breakdown: Breakdown | null;   /* { alarm, mtbfS, mttrS } */
  failIn: number | null = null;
  repairLeft = 0;
  selfRaised: string | null = null;
  completed = 0;
  output: QueueName | null;         /* queue name or null (shipped) */
  pace: Pace | null;                /* its process clock (core irregular.ts); null = exact, as an autoclave's controller times the cure */

  constructor(rt: PlantRuntime, key: string, name: string, opts: UnitOptions = {}) {
    this.rt = rt; this.key = key; this.name = name;
    this.downAlarms = opts.downAlarms || []; this.holdAlarms = opts.holdAlarms || [];
    this.holdLimitTags = opts.holdLimitTags || [];
    this.breakdown = opts.breakdown || null;
    this.output = opts.output || null;
    this.pace = opts.pace ? rt.sim.pace(key, opts.pace) : null;
  }

  get sim(): Simulator { return this.rt.sim; }
  t(sig: string): string { return this.key + '_' + sig; }
  w(sig: string, v: unknown): void { this.rt.write(this.t(sig), v); }

  stopAlarm(): StopReason | null {
    const act = this.rt.activeCatalog;
    const d = this.downAlarms.find(a => act.has(a)); if (d) { return { kind: 'Down', id: d }; }
    const h = this.holdAlarms.find(a => act.has(a)); if (h) { return { kind: 'Held', id: h }; }
    return this.extraHold();
  }
  extraHold(): StopReason | null {
    if (!this.holdLimitTags.length) { return null; }
    const a = alarmList(this.sim).find(x => x.active && x.kind === 'limit' && this.holdLimitTags.includes(String(x.tagId)));
    return a ? { kind: 'Held', text: a.text } : null;
  }

  tick(dt: number): void {
    this.breakdownClock(dt);
    const stop = this.stopAlarm();
    if (stop) {
      this.status = stop.kind;
      this.reason = stop.text || this.rt.alarmText(stop.id ?? '');
      this.whileStopped(dt);
      return;
    }
    this.reason = '';
    if (this.out.length) {
      if (!this.deliver()) { this.status = 'Blocked'; this.reason = 'Downstream queue full'; this.idle(dt); return; }
    }
    if (!this.part) {
      if (!this.rt.producing) { this.status = 'Stopped'; this.idle(dt); return; }
      if (!this.tryStart()) { this.status = 'Idle'; this.reason = this.reason || 'Waiting for parts'; this.idle(dt); return; }
    }
    this.status = 'Running';
    const work = this.pace ? this.pace.advance(dt) : dt;
    this.phaseT += work;
    this.run(work, dt);
  }

  deliver(): boolean {
    for (let p = this.out[0]; p; p = this.out[0]) {
      if (!this.output) { this.out.shift(); this.rt.ship(p); continue; }
      if (!this.rt.room(this.output)) { return false; }
      this.out.shift();
      this.rt.enqueue(this.output, p);
    }
    return true;
  }

  /* finish the current part(s): to MRB when nonconforming, else downstream */
  finish(parts: Part[]): void {
    for (const p of parts) {
      p.history.push(this.name);
      if (p.pendingNcr) { this.rt.openNcr(p, p.pendingNcr, this.output); p.pendingNcr = null; } else { this.out.push(p); }
    }
    this.completed += parts.length;
    this.part = null; this.enter(0);
    this.deliver();
  }

  /* phase changes are written at once (not at the next publish) so no phase is missed under acceleration */
  enter(phase: number): void {
    this.phase = phase; this.phaseT = 0;
    if (this.phaseNames) { this.w('Phase', phase); this.w('PhaseText', this.phaseNames[phase]); }
  }

  breakdownClock(dt: number): void {
    const b = this.breakdown;
    if (this.selfRaised) {
      if (!this.rt.activeCatalog.has(this.selfRaised)) { this.selfRaised = null; return; }
      this.repairLeft -= dt;
      if (this.repairLeft <= 0) { const id = this.selfRaised; this.selfRaised = null; this.sim.clearAlarm(id); this.rt.event(`${this.name}: ${id} repaired`); }
      return;
    }
    if (!b || !this.rt.plant.breakdowns || this.status !== 'Running') { return; }
    /* failIn is in MTBF units (exponential, mean 1), so a changed mtbfScale applies at once */
    if (this.failIn === null) { this.failIn = this.rt.rng.exp(1); }
    this.failIn -= dt / (b.mtbfS * this.rt.mtbfScale);
    if (this.failIn <= 0) {
      this.failIn = null;
      this.selfRaised = b.alarm;
      this.repairLeft = b.mttrS * this.rt.rng.uniform(0.5, 1.5);
      this.sim.raiseAlarm(b.alarm);
      this.rt.event(`${this.name}: breakdown ${b.alarm}`);
    }
  }

  publishState(): void {
    const code = UNIT_STATE[this.status];
    this.w('State', code);
    this.w('StateText', this.reason ? `${this.status}: ${this.reason}` : this.status);
  }

  /* hooks */
  tryStart(): boolean { return false; }
  /* dt: the seconds of work done; realS: the simulated seconds they took */
  run(_dt: number, _realS: number): void {}
  idle(_dt: number): void {}
  whileStopped(dt: number): void { this.idle(dt); }
  publish(): void { this.publishState(); }
}

/* ── op 10 layup ───────────────────────────────────────────────────────────────────────── */
const LAY_PHASE = { Idle: 0, Kitting: 1, Layup: 2, Debulk: 3, Bagging: 4, Transfer: 5 };
const LAY_PHASE_NAME = names(LAY_PHASE);

class LayupCell extends Unit {
  afp: boolean;
  plyS: number;
  debulkEvery: number;
  debulkS: number;
  ply = 0;
  lastCycleS = 0;
  cycleT = 0;

  constructor(rt: PlantRuntime, key: string, name: string, opts: UnitOptions & { afp?: boolean; plyS: number; debulkEvery?: number; debulkS?: number }) {
    super(rt, key, name, { ...opts, output: 'cure' });
    this.afp = !!opts.afp; this.phaseNames = LAY_PHASE_NAME;
    this.plyS = opts.plyS; this.debulkEvery = opts.debulkEvery || 0; this.debulkS = opts.debulkS || 900;
  }
  override extraHold(): StopReason | null {
    if (this.rt.material.expired) { return { kind: 'Held', text: 'Prepreg out-life expired: waiting for a new lot' }; }
    return super.extraHold();
  }
  override tick(dt: number): void { super.tick(dt); if (this.part) { this.cycleT += dt; } }
  override tryStart(): boolean {
    if (!this.rt.room('cure')) { return false; }
    const part = this.rt.newPart();
    this.part = part;
    this.ply = 0; this.cycleT = 0;
    this.enter(LAY_PHASE.Kitting);
    part.materialLot = this.rt.material.lot;
    return true;
  }
  override run(): void {
    const part = this.part;
    if (!part) { return; }
    const pn = part.def;
    if (this.rt.material.expired && !part.pendingNcr) { part.pendingNcr = 'Prepreg out-life exceeded during layup'; }
    switch (this.phase) {
      case LAY_PHASE.Kitting: if (this.phaseT >= 300) { this.enter(LAY_PHASE.Layup); } break;
      case LAY_PHASE.Layup: {
        if (this.phaseT >= this.plyS) {
          this.ply++; this.phaseT = 0;
          this.rt.material.consume(pn.kgPerPly);
          if (this.ply >= pn.plies) { this.enter(LAY_PHASE.Bagging); }
          else if (this.debulkEvery && this.ply % this.debulkEvery === 0) { this.enter(LAY_PHASE.Debulk); }
        }
        break;
      }
      case LAY_PHASE.Debulk: if (this.phaseT >= this.debulkS) { this.enter(LAY_PHASE.Layup); } break;
      case LAY_PHASE.Bagging: if (this.phaseT >= 900) { this.enter(LAY_PHASE.Transfer); } break;
      case LAY_PHASE.Transfer: if (this.phaseT >= 120) { this.lastCycleS = this.cycleT; this.finish([part]); this.rt.event(`${this.name}: ${part.serial} laid up (${part.def.plies} plies, lot ${part.materialLot})`); } break;
    }
  }
  override publish(): void {
    this.publishState();
    const r = this.rt.rng;
    const laying = this.status === 'Running' && this.phase === LAY_PHASE.Layup;
    this.w('Phase', this.phase); this.w('PhaseText', LAY_PHASE_NAME[this.phase]);
    this.w('PartSerial', this.part?.serial || ''); this.w('PartNumber', this.part?.def.pn || '');
    this.w('PlyCount', this.part ? this.ply : 0); this.w('PlyTotal', this.part ? this.part.def.plies : 0);
    this.w('PartsCompleted', this.completed);
    this.w('CycleTimeMin', round(this.lastCycleS / 60, 1));
    if (this.afp) {
      const rate = laying && this.part ? (this.part.def.kgPerPly / this.plyS) * 3600 : 0;
      this.w('LayupRate', round(laying ? rate * (1 + 0.04 * r.normal()) : 0, 1));
      this.w('HeadTemp', round(laying ? 38 + 1.2 * r.normal() : AMBIENT - 2 + 0.3 * r.normal(), 1));
      this.w('CompactionForce', round(laying ? 500 + 15 * r.normal() : 0, 0));
      this.w('TowsActive', laying ? (r.chance(0.03) ? 15 : 16) : 0);
    } else {
      this.w('DebulkVacuum', round(this.status !== 'Stopped' && this.phase === LAY_PHASE.Debulk ? 27.2 + 0.2 * r.normal() : 0, 1));
    }
  }
}

/* ── op 20 autoclave cure ──────────────────────────────────────────────────────────────── */
class Autoclave extends Unit {
  capacity: number;
  leakAlarm: string;
  bagLeakAlarm: string;
  heaterAlarm: string;
  parts: Part[] = [];
  recipeId = '';
  loadSeq = 0;
  loadId = '';
  sp = AMBIENT;
  pressure = 0;
  pressureSP = 0;
  vacuum = 0;
  leakRate = 0;
  leakResult = '';
  step = 0;
  holdT = 0;
  dwellT = 0;
  cycleT = 0;
  cycles = 0;
  deviation = false;
  deviationText = '';
  outOfSpec = false;
  bagLeak = false;
  heatRate = 0;
  _lead: { v: number; t: number } | null = null;

  constructor(rt: PlantRuntime, key: string, name: string, opts: UnitOptions & { capacity?: number; leakAlarm: string; bagLeakAlarm: string; heaterAlarm: string }) {
    super(rt, key, name, { ...opts, output: 'machining' });
    this.capacity = opts.capacity || 4;
    this.leakAlarm = opts.leakAlarm; this.bagLeakAlarm = opts.bagLeakAlarm; this.heaterAlarm = opts.heaterAlarm;
    this.phaseNames = AC_PHASE_NAME;
  }
  get recipe(): Recipe | null { return RECIPES[this.recipeId] || null; }
  get heaterFault(): boolean { return this.rt.activeCatalog.has(this.heaterAlarm); }
  tc(id: string): number { const v = this.sim.get(this.t(id)); return v ? Number(v.value) : AMBIENT; }

  override tryStart(): boolean {
    const q = this.rt.queues.cure;
    const head = q[0];
    if (!head) { return false; }
    const waited = this.rt.simT - head.queuedAt;
    if (q.length < this.capacity && waited < this.rt.plant.loadWaitS) { this.reason = `Accumulating load (${q.length}/${this.capacity})`; return false; }
    this.recipeId = head.def.recipe;
    this.parts = [];
    for (let i = 0; i < q.length && this.parts.length < this.capacity;) {
      const p = q[i];
      if (p && p.def.recipe === this.recipeId) { q.splice(i, 1); this.parts.push(p); } else { i++; }
    }
    this.part = this.parts[0] ?? null;
    this.loadSeq++;
    this.loadId = `CL-${this.key.slice(-1)}${String(this.rt.loadCounter++).padStart(4, '0')}`;
    this.step = 0; this.holdT = 0; this.dwellT = 0; this.cycleT = 0;
    this.deviation = false; this.deviationText = ''; this.outOfSpec = false; this.leakResult = ''; this.leakRate = 0;
    this.enter(AC_PHASE.Loading);
    this.rt.event(`${this.name}: load ${this.loadId} (${this.parts.map(p => p.serial).join(', ')}) recipe ${this.recipeId}`);
    return true;
  }

  deviate(text: string): void {
    if (!this.deviation) { this.rt.event(`${this.name}: cure deviation on ${this.loadId}: ${text}`); }
    this.deviation = true;
    if (!this.deviationText) { this.deviationText = text; }
  }

  /* pressure / vacuum / setpoint physics for every phase, running or held */
  physics(dt: number): void {
    const rc = this.recipe;
    const toward = (v: number, target: number, ratePerMin: number) => (v < target ? Math.min(target, v + ratePerMin * dt / 60) : Math.max(target, v - ratePerMin * dt / 60));
    const p = this.phase;
    const pressurized = p >= AC_PHASE.Pressurize && p <= AC_PHASE.Cooldown;
    this.pressureSP = pressurized && rc ? rc.pressureSP : 0;
    this.pressure = toward(this.pressure, this.pressureSP, pressurized ? 5 : 10);
    let vacTarget = 0;
    if (rc && p >= AC_PHASE.LeakCheck && p <= AC_PHASE.Cooldown && p !== AC_PHASE.Rebag) {
      vacTarget = p >= AC_PHASE.Pressurize && this.pressure >= rc.ventAt && rc.ventAt > 0 ? rc.vacCure : rc.vacFull;
      if (this.bagLeak && p > AC_PHASE.LeakCheck) { vacTarget = 0.5; }
    }
    if (p === AC_PHASE.LeakCheck && this.phaseT > 300) { this.vacuum = Math.max(0, this.vacuum - (this.leakRate / 300) * dt); }
    else { this.vacuum = toward(this.vacuum, vacTarget, this.bagLeak && p > AC_PHASE.LeakCheck ? 4 : 10); }
    /* the heater demand: setpoint while the heaters work, ambient on a heater fault */
    this.rt.write(this.t('AirTempDemand'), round(this.heaterFault ? AMBIENT : this.sp, 2));
    /* heat-up rate on the leading thermocouple, °C/min */
    const lead = this.tc('LeadTC');
    if (this._lead === null) { this._lead = { v: lead, t: this.rt.simT }; }
    /* over a 10-minute window: short windows alias with the tag update interval under time acceleration */
    const span = this.rt.simT - this._lead.t;
    if (span >= 600) { this.heatRate = ((lead - this._lead.v) / span) * 60; this._lead = { v: lead, t: this.rt.simT }; }
  }

  override run(dt: number): void {
    const rc = this.recipe;
    if (!rc) { throw new Error(`${this.name}: unknown cure recipe ${this.recipeId}`); }
    this.cycleT += dt;
    this.physics(dt);
    const lead = this.tc('LeadTC'), lag = this.tc('LagTC');
    const target = rc.steps[this.step]?.t ?? NaN;
    switch (this.phase) {
      case AC_PHASE.Loading: if (this.phaseT >= 900) { this.enter(AC_PHASE.LeakCheck); this.leakRate = 0; } break;
      case AC_PHASE.LeakCheck: {
        if (this.phaseT > 300 && !this.leakRate) { this.leakRate = this.bagLeak ? this.rt.rng.uniform(4, 7) : this.rt.rng.uniform(0.3, 1.2); }
        if (this.phaseT >= 600) {
          if (this.leakRate > this.rt.plant.leakLimitInHg) {
            this.leakResult = 'Fail';
            this.sim.raiseAlarm(this.leakAlarm);
            this.rt.event(`${this.name}: leak check failed ${this.leakRate.toFixed(1)} inHg/5 min on ${this.loadId}: rebag`);
            this.enter(AC_PHASE.Rebag);
          } else { this.leakResult = 'Pass'; this.enter(AC_PHASE.Pressurize); }
        }
        break;
      }
      case AC_PHASE.Rebag: if (this.phaseT >= 1800) {
        this.bagLeak = false;
        if (this.rt.activeCatalog.has(this.bagLeakAlarm)) { this.sim.clearAlarm(this.bagLeakAlarm); }
        if (this.rt.activeCatalog.has(this.leakAlarm)) { this.sim.clearAlarm(this.leakAlarm); }
        this.leakResult = ''; this.leakRate = 0; this.enter(AC_PHASE.LeakCheck);
      } break;
      case AC_PHASE.Pressurize: if (this.pressure >= rc.pressureSP - 0.5) { this.step = 0; this.enter(AC_PHASE.Ramp1); } break;
      case AC_PHASE.Ramp1: case AC_PHASE.Ramp2: {
        this.sp = Math.min(target, this.sp + rc.rampRate * dt / 60);
        if (lag >= target - rc.band && lead >= target - rc.band) { this.holdT = 0; this.enter(this.step === rc.steps.length - 1 ? AC_PHASE.CureDwell : AC_PHASE.IntermediateHold); }
        break;
      }
      case AC_PHASE.IntermediateHold: case AC_PHASE.CureDwell: {
        this.sp = target;
        const inBand = Math.abs(lag - target) <= rc.band && Math.abs(lead - target) <= rc.band;
        if (inBand) { this.holdT += dt; }
        if (this.phase === AC_PHASE.CureDwell) { this.dwellT = this.holdT; }
        if (this.holdT >= (rc.steps[this.step]?.holdMin ?? NaN) * 60) {
          if (this.phase === AC_PHASE.CureDwell) { this.enter(AC_PHASE.Cooldown); } else { this.step++; this.enter(AC_PHASE.Ramp2); }
        }
        break;
      }
      case AC_PHASE.Cooldown: {
        this.sp = Math.max(AMBIENT, this.sp - rc.coolRate * dt / 60);
        if (lead <= rc.ventBelow && lag <= rc.ventBelow) { this.enter(AC_PHASE.Vent); }
        break;
      }
      case AC_PHASE.Vent: this.sp = AMBIENT; if (this.pressure <= 0.5 && this.phaseT >= 300) { this.enter(AC_PHASE.Unload); } break;
      case AC_PHASE.Unload: if (this.phaseT >= 900) {
        this.cycles++;
        this.bagLeak = false;
        if (this.rt.activeCatalog.has(this.bagLeakAlarm)) { this.sim.clearAlarm(this.bagLeakAlarm); }
        for (const p of this.parts) { p.cureLoad = this.loadId; if (this.deviation) { p.cureDeviation = true; p.pendingNcr = `Cure deviation ${this.loadId}: ${this.deviationText}`; } }
        this.rt.event(`${this.name}: ${this.loadId} cure complete${this.deviation ? ' WITH DEVIATION' : ''}`);
        const parts = this.parts; this.parts = [];
        this.finish(parts);
      } break;
    }
    this.checkSpec(lead, lag);
  }

  /* the cure specification: TCs in band during dwell, heat-up rate, bag vacuum, pressure */
  checkSpec(lead: number, lag: number): void {
    const rc = this.recipe; if (!rc) { this.outOfSpec = false; return; }
    const p = this.phase;
    let why = '';
    if (p === AC_PHASE.CureDwell && this.holdT > 0) {
      const t = rc.steps[this.step]?.t ?? NaN;
      if (Math.abs(lag - t) > rc.band || Math.abs(lead - t) > rc.band) { why = `Part TC outside ${t} ±${rc.band} °C during dwell (lead ${lead.toFixed(1)}, lag ${lag.toFixed(1)})`; }
    }
    if (!why && (p === AC_PHASE.Ramp1 || p === AC_PHASE.Ramp2) && this.heatRate > rc.maxRate + 0.3) { why = `Heat-up rate ${this.heatRate.toFixed(1)} °C/min above ${rc.maxRate}`; }
    if (!why && p >= AC_PHASE.Ramp1 && p <= AC_PHASE.CureDwell && this.vacuum < rc.vacMin && this.pressure > rc.ventAt) { why = `Bag vacuum ${this.vacuum.toFixed(1)} inHg below ${rc.vacMin} inHg`; }
    if (!why && p >= AC_PHASE.Ramp1 && p <= AC_PHASE.CureDwell && this.pressure < rc.pressureSP - 10) { why = `Autoclave pressure ${this.pressure.toFixed(0)} psi below ${rc.pressureSP - 10} psi`; }
    this.outOfSpec = !!why;
    if (why) { this.deviate(why); }
  }

  override whileStopped(dt: number): void {
    if (this.part) { this.cycleT += dt; this.physics(dt); this.checkSpec(this.tc('LeadTC'), this.tc('LagTC')); } else { this.idle(dt); }
  }
  override idle(dt: number): void { this.sp = AMBIENT; this.physics(dt); this.outOfSpec = false; }

  override publish(): void {
    this.publishState();
    const rc = this.recipe, r = this.rt.rng;
    const active = !!this.part;
    this.w('Phase', active ? this.phase : 0); this.w('PhaseText', AC_PHASE_NAME[active ? this.phase : 0]);
    this.w('LoadId', active ? this.loadId : ''); this.w('RecipeId', active ? this.recipeId : '');
    this.w('CureSpec', active && rc ? rc.spec : ''); this.w('PartCount', active ? this.parts.length : 0);
    this.w('PartSerials', active ? this.parts.map(p => p.serial).join(',') : '');
    this.w('AirTempSP', round(this.sp, 1));
    this.w('HeatRate', round(this.heatRate, 2));
    this.w('Pressure', round(Math.max(0, this.pressure + (this.pressure > 1 ? 0.15 * r.normal() : 0)), 1));
    this.w('PressureSP', this.pressureSP);
    this.w('BagVacuum', round(Math.max(0, this.vacuum + (this.vacuum > 1 ? 0.05 * r.normal() : 0)), 2));
    this.w('LeakRate', round(this.leakRate, 2)); this.w('LeakCheckResult', this.leakResult);
    this.w('DwellElapsedMin', round(this.dwellT / 60, 1)); this.w('CycleElapsedMin', round(active ? this.cycleT / 60 : 0, 1));
    this.w('OutOfSpec', this.outOfSpec); this.w('CureDeviation', active && this.deviation); this.w('DeviationText', active ? this.deviationText : '');
    const air = this.tc('AirTemp');
    const heating = !this.heaterFault && this.sp > air - 1 && active;
    this.w('HeaterPower', round(heating ? clamp(120 + (this.sp - air) * 60 + (this.sp - AMBIENT) * 1.6, 0, 900) : 0, 0));
    this.w('CycleCount', this.cycles);
    this.w('DoorLocked', active && this.phase >= AC_PHASE.Pressurize && this.phase <= AC_PHASE.Vent);
  }
}

/* ── op 30 5-axis machining (OPC 40501 Machine Tools vocabulary) ───────────────────────── */
const CNC_PHASE = { Idle: 0, Setup: 1, Trim: 2, Drill: 3, Probe: 4, Unload: 5, ToolChange: 6 };
const CNC_PHASE_S: Record<number, number> = { 1: 300, 2: 1200, 3: 700, 4: 200, 5: 150, 6: 120 };

class MachiningCenter extends Unit {
  program = PROGRAM_STATE.Ended;
  toolLifeMin = 12;
  toolLimit = 60;
  lastCycleS = 0;
  cycleT = 0;
  plannedT = 0;
  downT = 0;
  runT = 0;
  bad = 0;
  ideal = 2550;

  constructor(rt: PlantRuntime, key: string, name: string, opts: UnitOptions) {
    super(rt, key, name, { ...opts, output: 'ndt' });
  }
  override tick(dt: number): void {
    super.tick(dt);
    if (this.rt.producing) { this.plannedT += dt; if (this.status === 'Down') { this.downT += dt; } if (this.status === 'Running') { this.runT += dt; } }
  }
  read(sig: string, d: number): number { const v = this.sim.get(this.t(sig)); return v ? Number(v.value) : d; }
  override tryStart(): boolean {
    const p = this.rt.take('machining'); if (!p) { return false; }
    this.part = p; this.cycleT = 0; this.program = PROGRAM_STATE.Initializing;
    this.enter(this.toolLifeMin >= this.toolLimit ? CNC_PHASE.ToolChange : CNC_PHASE.Setup);
    return true;
  }
  override run(dt: number, realS: number): void {
    const part = this.part;
    if (!part) { return; }
    this.cycleT += realS;
    const fo = clamp(this.read('FeedOverride', 100), 0, 120) / 100;
    const cutting = this.phase === CNC_PHASE.Trim || this.phase === CNC_PHASE.Drill;
    if (cutting) { this.phaseT += dt * (fo - 1); this.toolLifeMin += dt * fo / 60; }
    this.program = this.phase === CNC_PHASE.Setup || this.phase === CNC_PHASE.ToolChange ? PROGRAM_STATE.Initializing : PROGRAM_STATE.Running;
    if (this.phaseT < (CNC_PHASE_S[this.phase] ?? -Infinity)) { return; }
    if (this.phase === CNC_PHASE.ToolChange) { this.toolLifeMin = 0; this.rt.event(`${this.name}: tool change T12 (life limit)`); this.enter(CNC_PHASE.Setup); return; }
    if (this.phase === CNC_PHASE.Unload) {
      part.machinedOn = this.key;
      part.kcShift = this.read('FixtureOffset', 0) + 0.12 * (this.toolLifeMin / this.toolLimit);
      this.lastCycleS = this.cycleT; this.program = PROGRAM_STATE.Ended;
      this.finish([part]);
      return;
    }
    this.enter(this.phase + 1);
  }
  override whileStopped(): void { if (this.part) { this.program = PROGRAM_STATE.Interrupted; } }
  override idle(): void { if (this.program !== PROGRAM_STATE.Interrupted) { this.program = PROGRAM_STATE.Ended; } }
  oee(): number {
    if (this.plannedT < 1) { return 0; }
    const a = clamp((this.plannedT - this.downT) / this.plannedT, 0, 1);
    const good = Math.max(0, this.completed - this.bad);
    const p = this.runT > 0 ? clamp(this.completed * this.ideal / this.runT, 0, 1) : 1;
    const q = this.completed ? good / this.completed : 1;
    return a * (this.completed ? p : 1) * q * 100;
  }
  override publish(): void {
    this.publishState();
    const r = this.rt.rng;
    const running = this.status === 'Running' && this.part;
    const speed = running ? (this.phase === CNC_PHASE.Trim ? 16000 : this.phase === CNC_PHASE.Drill ? 6000 : 0) : 0;
    const wear = this.toolLifeMin / this.toolLimit;
    const load = speed === 16000 ? 52 + 14 * wear + 3 * r.normal() : speed === 6000 ? 36 + 10 * wear + 2 * r.normal() : 0;
    this.w('ChannelState', this.status === 'Down' || this.status === 'Held' ? (this.part ? CHANNEL_STATE.Interrupted : CHANNEL_STATE.Reset) : running ? CHANNEL_STATE.Active : CHANNEL_STATE.Reset);
    this.w('OperationMode', this.status === 'Down' ? 4 : 1);
    this.w('ProgramState', this.program);
    this.w('ProgramStateText', (Object.keys(PROGRAM_STATE) as Array<keyof typeof PROGRAM_STATE>).find(k => PROGRAM_STATE[k] === this.program));
    this.w('ActiveProgram', this.part ? `O${this.part.def.pn.slice(4, 9)}_TRIMDRILL_R4` : '');
    this.w('JobIdentifier', this.part ? this.part.wo : '');
    this.w('PartSerial', this.part?.serial || '');
    this.w('SpindleSpeed', round(speed ? speed * (1 + 0.002 * r.normal()) : 0, 0));
    this.w('SpindleLoad', round(Math.max(0, load), 1));
    this.w('SpindleIsRotating', speed > 0);
    this.w('SpindleTemp', round(28 + (speed ? 6 + speed / 4000 : 0) + 0.3 * r.normal(), 1));
    this.w('ToolNumber', this.phase === CNC_PHASE.Drill ? 7 : 12);
    this.w('ToolLife', round(this.toolLifeMin, 1));
    this.w('PartsProduced', this.completed);
    this.w('CycleTimeMin', round(this.lastCycleS / 60, 1));
    this.w('DustExtractionFlow', round(running && speed ? 1900 + 40 * r.normal() : 450 + 20 * r.normal(), 0));
    this.w('OEE', round(this.oee(), 1));
  }
}

/* ── op 40 ultrasonic C-scan ───────────────────────────────────────────────────────────── */
const UT_PHASE = { Idle: 0, Load: 1, Calibrate: 2, Scan: 3, Evaluate: 4, Unload: 5 };
const UT_PHASE_NAME = names(UT_PHASE);

class UltrasonicScanner extends Unit {
  indications = 0;
  target = 0;
  result = 0;
  rejected = 0;
  reject = false;

  constructor(rt: PlantRuntime, key: string, name: string, opts: UnitOptions) { super(rt, key, name, { ...opts, output: 'cmm' }); this.phaseNames = UT_PHASE_NAME; }
  override tryStart(): boolean {
    const p = this.rt.take('ndt'); if (!p) { return false; }
    this.part = p; this.result = 0; this.indications = 0;
    this.reject = this.rt.rng.chance(p.cureDeviation ? 0.45 : this.rt.plant.ndtRejectRate);
    this.target = this.reject ? 1 + Math.floor(this.rt.rng.exp(1.5)) : (this.rt.rng.chance(0.15) ? 1 : 0);
    this.enter(UT_PHASE.Load); return true;
  }
  get scanS(): number { return this.part ? this.part.def.utScanS : 1500; }
  override run(): void {
    const part = this.part;
    if (!part) { return; }
    const d = ({ 1: 300, 2: 180, 3: this.scanS, 4: 180, 5: 120 } as Record<number, number>)[this.phase] ?? -Infinity;
    if (this.phase === UT_PHASE.Scan) { this.indications = Math.min(this.target, Math.floor(this.target * this.phaseT / this.scanS + 0.3)); }
    if (this.phaseT < d) { return; }
    if (this.phase === UT_PHASE.Scan) { this.indications = this.target; }
    if (this.phase === UT_PHASE.Evaluate) {
      this.result = this.reject ? 2 : 1;
      if (this.reject) { this.rejected++; part.pendingNcr = `UT C-scan reject: ${this.indications} indication(s) above the acceptance limit`; }
      this.rt.event(`${this.name}: ${part.serial} ${this.reject ? 'REJECT' : 'Accept'} (${this.indications} indications)`);
    }
    if (this.phase === UT_PHASE.Unload) { this.finish([part]); return; }
    this.enter(this.phase + 1);
  }
  override publish(): void {
    this.publishState();
    const r = this.rt.rng;
    const scanning = this.status === 'Running' && this.phase === UT_PHASE.Scan;
    this.w('Phase', this.phase); this.w('PhaseText', UT_PHASE_NAME[this.phase]);
    this.w('PartSerial', this.part?.serial || '');
    this.w('ScanProgress', round(this.part ? (this.phase > UT_PHASE.Scan ? 100 : this.phase === UT_PHASE.Scan ? 100 * this.phaseT / this.scanS : 0) : 0, 1));
    this.w('ScanSpeed', round(scanning ? 300 + 3 * r.normal() : 0, 0));
    this.w('Attenuation', round(scanning ? (this.reject ? 5.8 : 2.9) + 0.25 * r.normal() : 0, 2));
    this.w('Indications', this.part ? this.indications : 0);
    this.w('Result', this.part ? this.result : 0);
    this.w('ResultText', this.part ? ['', 'Accept', 'Reject'][this.result] : '');
    this.w('Inspected', this.completed); this.w('Rejected', this.rejected);
  }
}

/* ── op 50 CMM (and AS9102 FAI) ────────────────────────────────────────────────────────── */
const CMM_PHASE = { Idle: 0, Load: 1, Align: 2, Measure: 3, Report: 4, Unload: 5 };
const CMM_PHASE_NAME = names(CMM_PHASE);

class Cmm extends Unit {
  result = 0;
  oot = 0;
  failed = 0;
  kc = 0;
  total = 0;
  tol = 0.76;   /* KC-07 trim edge position ±0.76 mm (±0.030 in) */
  kcHist: number[];

  constructor(rt: PlantRuntime, key: string, name: string, opts: UnitOptions) {
    super(rt, key, name, { ...opts, output: 'assembly' });
    this.phaseNames = CMM_PHASE_NAME;
    this.kcHist = Array.from({ length: 30 }, () => 0.04 + 0.12 * rt.rng.normal());
  }
  override tryStart(): boolean {
    const p = this.rt.take('cmm'); if (!p) { return false; }
    this.part = p; this.result = 0; this.oot = 0;
    if (!p.woRef.faiSerial) { p.fai = true; p.woRef.faiSerial = p.serial; }     /* the first article was scrapped: this part takes its place */
    this.total = p.fai ? p.def.faiFeatures : p.def.features;
    this.enter(CMM_PHASE.Load); return true;
  }
  get measureS(): number { return this.total * 4.5; }
  override run(): void {
    const p = this.part;
    if (!p) { return; }
    const d = ({ 1: 180, 2: 120, 3: this.measureS, 4: 60, 5: 120 } as Record<number, number>)[this.phase] ?? -Infinity;
    if (this.phaseT < d) { return; }
    if (this.phase === CMM_PHASE.Measure) {
      const r = this.rt.rng;
      this.kc = 0.04 + (p.kcShift || 0) + 0.12 * r.normal();
      this.kcHist.push(this.kc); if (this.kcHist.length > 30) { this.kcHist.shift(); }
      this.oot = (Math.abs(this.kc) > this.tol ? 1 : 0) + (r.chance(0.02) ? 1 : 0);
      this.result = this.oot ? 2 : 1;
    }
    if (this.phase === CMM_PHASE.Report) {
      if (this.oot) {
        this.failed++;
        p.pendingNcr = `CMM: ${this.oot} feature(s) out of tolerance (KC-07 ${this.kc.toFixed(3)} mm)`;
        const m = this.rt.units.find(u => u.key === p.machinedOn); if (m instanceof MachiningCenter && Math.abs(this.kc) > this.tol) { m.bad++; }
      }
      if (p.fai) { this.rt.faiResult(p, !this.oot); }
      this.rt.inspected(p, !this.oot);
      this.rt.event(`${this.name}: ${p.serial}${p.fai ? ' (FAI)' : ''} ${this.oot ? 'FAIL' : 'Pass'}, KC-07 ${this.kc.toFixed(3)} mm`);
    }
    if (this.phase === CMM_PHASE.Unload) { this.finish([p]); return; }
    this.enter(this.phase + 1);
  }
  cpk(): number {
    const n = this.kcHist.length; const mean = this.kcHist.reduce((a, b) => a + b, 0) / n;
    const sd = Math.sqrt(this.kcHist.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) || 1e-6;
    return Math.min(this.tol - mean, mean + this.tol) / (3 * sd);
  }
  override publish(): void {
    this.publishState();
    const measuring = this.part && this.phase === CMM_PHASE.Measure;
    this.w('Phase', this.phase); this.w('PhaseText', CMM_PHASE_NAME[this.phase]);
    this.w('PartSerial', this.part?.serial || '');
    this.w('Program', this.part ? `${this.part.def.pn}${this.part.fai ? '_FAI' : '_SAMPLE'}.dmi` : '');
    this.w('FAIPart', !!this.part?.fai);
    this.w('FeaturesMeasured', this.part ? (measuring ? Math.min(this.total, Math.floor(this.phaseT / 4.5)) : this.phase > CMM_PHASE.Measure ? this.total : 0) : 0);
    this.w('FeaturesTotal', this.part ? this.total : 0);
    this.w('OOTCount', this.part ? this.oot : 0);
    this.w('Result', this.part ? this.result : 0); this.w('ResultText', this.part ? ['', 'Pass', 'Fail'][this.result] : '');
    this.w('KCValue', round(this.kc, 3)); this.w('KCCpk', round(this.cpk(), 2));
    this.w('Inspected', this.completed); this.w('Failed', this.failed);
  }
}

/* ── op 60 assembly jig ────────────────────────────────────────────────────────────────── */
const JIG = { Empty: 0, Loading: 1, Drilling: 2, Fastening: 3, Inspection: 4, Releasing: 5 };
const JIG_NAME = names(JIG);

class AssemblyJig extends Unit {
  holes = 0;
  fasteners = 0;
  torque = 0;
  tootc = 0;
  acc = 0;

  constructor(rt: PlantRuntime, key: string, name: string, opts: UnitOptions) { super(rt, key, name, { ...opts, output: null }); }
  override tryStart(): boolean {
    const p = this.rt.take('assembly'); if (!p) { return false; }
    this.part = p; this.holes = 0; this.fasteners = 0; this.acc = 0; this.enter(JIG.Loading); return true;
  }
  override run(dt: number): void {
    const part = this.part;
    if (!part) { return; }
    const d = part.def;
    switch (this.phase) {
      case JIG.Loading: if (this.phaseT >= 900) { this.enter(JIG.Drilling); } break;
      case JIG.Drilling: this.holes = Math.min(d.holes, Math.floor(this.phaseT / 5)); if (this.holes >= d.holes) { this.enter(JIG.Fastening); } break;
      case JIG.Fastening: {
        this.acc += dt / 4;
        while (this.acc >= 1 && this.fasteners < d.fasteners) {
          this.acc -= 1;
          this.torque = 7.6 + 0.25 * this.rt.rng.normal();
          if (this.torque < 6.8 || this.torque > 8.5) { this.tootc++; this.acc -= 3; } else { this.fasteners++; }   /* remove and reinstall */
        }
        if (this.fasteners >= d.fasteners) { this.enter(JIG.Inspection); }
        break;
      }
      case JIG.Inspection: if (this.phaseT >= 1800) { this.enter(JIG.Releasing); } break;
      case JIG.Releasing: if (this.phaseT >= 300) { this.finish([part]); } break;
    }
  }
  override publish(): void {
    this.publishState();
    const r = this.rt.rng;
    this.w('JigStatus', this.part ? this.phase : 0); this.w('JigStatusText', JIG_NAME[this.part ? this.phase : 0]);
    this.w('PartSerial', this.part?.serial || '');
    this.w('HolesDrilled', this.part ? this.holes : 0); this.w('HolesTotal', this.part ? this.part.def.holes : 0);
    this.w('FastenersInstalled', this.part ? this.fasteners : 0); this.w('FastenersTotal', this.part ? this.part.def.fasteners : 0);
    this.w('LastTorque', round(this.torque, 2)); this.w('TorqueOOTCount', this.tootc);
    this.w('ClampPressure', round(this.part ? 6.0 + 0.05 * r.normal() : 0, 2));
    this.w('Completed', this.completed);
  }
}

/* ── prepreg material out-time ─────────────────────────────────────────────────────────── */
class Material {
  rt: PlantRuntime;
  seq = 17;
  lot = '';
  outTimeH = 0;
  usedKg = 0;
  expiredT = 0;

  constructor(rt: PlantRuntime) { this.rt = rt; this.newLot(); this.outTimeH = 41.5; }
  get limitH(): number { return this.rt.plant.outLifeH; }
  get expired(): boolean { return this.outTimeH >= this.limitH; }
  newLot(): void { this.lot = `PP-8552-26${String(this.seq++).padStart(3, '0')}`; this.outTimeH = 0; this.usedKg = 0; this.expiredT = 0; }
  consume(kg: number): void { this.usedKg += kg; }
  tick(dt: number): void {
    this.outTimeH += dt / 3600;
    if (this.expired) {
      this.expiredT += dt;
      if (this.expiredT >= this.rt.plant.lotReplaceS) { this.rt.event(`Prepreg lot ${this.lot} expired at ${this.outTimeH.toFixed(1)} h: replaced`); this.newLot(); }
    } else if (this.usedKg >= this.rt.plant.lotKg) { this.newLot(); }
  }
}

/* ── the runtime ───────────────────────────────────────────────────────────────────────── */
type Counts = { ncrOpen: number; ncrTotal: number; ncrSeq: number; scrap: number; shipped: number; firstPass: number; inspectedDone: number };

/* the part defined at index i of PART_NUMBERS */
function partDef(i: number): PartDef {
  const d = PART_NUMBERS[i];
  if (!d) { throw new Error('no part number at index ' + i); }
  return d;
}

export class PlantRuntime extends EventEmitter {
  sim: Simulator;
  rng: Rng;
  timer: Repeating | null = null;
  _last = new Map<string, unknown>();
  _ticks = 0;
  lastSim = 0;
  /* set by reset() (from the constructor) */
  queues!: Record<QueueName, Part[]>;
  mrb!: MrbEntry[];
  serialSeq!: number;
  woSeq!: number;
  pnIdx!: number;
  loadCounter!: number;
  wo!: WorkOrder;
  counts!: Counts;
  lastNcr = '';
  lastShipped = '';
  lastEvent = '';
  lastSerial = '';
  material!: Material;
  activeCatalog = new Set<string>();
  units: Unit[] = [];
  onValues: (batch: ValueEvent[]) => void;
  onAlarm: (e: AlarmEvent) => void;
  onReload: (e: StructureEvent) => void;

  constructor(sim: Simulator) {
    super();
    this.sim = sim;
    this.rng = sim.rng.fork('plant');
    this.onValues = batch => {
      for (const v of batch) {
        if (v.source === 'model' || !v.source) { continue; }
        if (v.id === 'PREPREG_OutTimeH') { this.material.outTimeH = Math.max(0, Number(v.value)); this.material.expiredT = 0; this.material.usedKg = 0; }
        if (v.id === 'PREPREG_MaterialLot' && v.value) { this.material.lot = String(v.value); this.material.outTimeH = 0; this.material.usedKg = 0; }
      }
    };
    this.onAlarm = e => {
      if (e.alarm.kind !== 'catalog' || (e.op !== 'raised' && e.op !== 'cleared')) { return; }
      for (const u of this.units) { if (u instanceof Autoclave && e.alarm.id === u.bagLeakAlarm) { u.bagLeak = e.op === 'raised'; } }
    };
    this.onReload = e => { if (e.op === 'reload') { this.reset(); } };
    sim.on('values', this.onValues);
    sim.on('alarm', this.onAlarm);
    sim.on('structure', this.onReload);
    this.reset();
  }

  get plant(): PlantSettings { return plantOf(this.sim.cfg.settings); }
  get mtbfScale(): number { return Math.max(0.001, this.plant.mtbfScale || 1); }
  get producing(): boolean { return this.sim.model.state === 'Production' && this.plant.autoRun !== false; }
  get simT(): number { return this.sim.simT; }

  reset(): void {
    const pl = this.plant;
    this.lastSim = this.sim.simT;
    this.queues = { cure: [], machining: [], ndt: [], cmm: [], assembly: [] };
    this.mrb = [];
    this.serialSeq = pl.serialStart; this.woSeq = pl.woStart - 1; this.pnIdx = 1; this.loadCounter = 331;
    this.newWorkOrder();
    this.counts = { ncrOpen: 0, ncrTotal: 0, ncrSeq: 11, scrap: 0, shipped: 0, firstPass: 0, inspectedDone: 0 };
    this.lastNcr = ''; this.lastShipped = ''; this.lastEvent = '';
    this.material = new Material(this);
    this.activeCatalog = new Set();
    const B = (alarm: string, mtbfH: number, mttrMin: number): Breakdown => ({ alarm, mtbfS: mtbfH * 3600, mttrS: mttrMin * 60 });
    this.units = [
      new LayupCell(this, 'LAY1', 'LAY01', { pace: 'machining', afp: true, plyS: 90, downAlarms: ['LAY1_TOW_JAM', 'COMPOSITES_ESTOP'], holdLimitTags: CLEANROOM, breakdown: B('LAY1_TOW_JAM', 10, 25) }),
      new LayupCell(this, 'LAY2', 'LAY02', { pace: 'manual', plyS: 220, debulkEvery: 4, debulkS: 900, downAlarms: ['LAY2_PROJECTOR_FAULT', 'COMPOSITES_ESTOP'], holdLimitTags: CLEANROOM, breakdown: B('LAY2_PROJECTOR_FAULT', 40, 30) }),
      new Autoclave(this, 'AC1', 'AC01', { leakAlarm: 'AC1_LEAK_CHECK_FAIL', bagLeakAlarm: 'AC1_BAG_LEAK', heaterAlarm: 'AC1_HEATER_FAULT', holdAlarms: ['AC1_HEATER_FAULT'] }),
      new Autoclave(this, 'AC2', 'AC02', { leakAlarm: 'AC2_LEAK_CHECK_FAIL', bagLeakAlarm: 'AC2_BAG_LEAK', heaterAlarm: 'AC2_HEATER_FAULT', holdAlarms: ['AC2_HEATER_FAULT'] }),
      new MachiningCenter(this, 'CNC1', 'CNC01', { pace: 'machining', downAlarms: ['CNC1_TOOL_BREAK', 'CNC1_SPINDLE_FAULT'], breakdown: B('CNC1_TOOL_BREAK', 16, 35) }),
      new MachiningCenter(this, 'CNC2', 'CNC02', { pace: 'machining', downAlarms: ['CNC2_TOOL_BREAK', 'CNC2_SPINDLE_FAULT'], breakdown: B('CNC2_TOOL_BREAK', 16, 35) }),
      new UltrasonicScanner(this, 'UT1', 'UT01', { pace: 'machining', downAlarms: ['UT1_SQUIRTER_FAULT'], breakdown: B('UT1_SQUIRTER_FAULT', 30, 45) }),
      new Cmm(this, 'CMM1', 'CMM01', { pace: 'machining', downAlarms: ['CMM1_PROBE_CRASH'], holdLimitTags: ['CMM1_RoomTemp'], breakdown: B('CMM1_PROBE_CRASH', 60, 60) }),
      new AssemblyJig(this, 'JIG1', 'JIG01', { pace: 'manual', downAlarms: ['JIG1_DRILL_FAULT'], breakdown: B('JIG1_DRILL_FAULT', 20, 40) }),
      new AssemblyJig(this, 'JIG2', 'JIG02', { pace: 'manual', downAlarms: ['JIG2_DRILL_FAULT'], breakdown: B('JIG2_DRILL_FAULT', 20, 40) })
    ];
    /* the plant has been running: work in process between the operations */
    const seed: Record<QueueName, number> = { cure: 4, machining: 2, ndt: 1, cmm: 1, assembly: 1 };
    for (const [q, n] of Object.entries(seed) as Array<[QueueName, number]>) { for (let i = 0; i < n; i++) { const p = this.newPart(); p.queuedAt = this.simT - 1800 * (n - i); if (q !== 'cure') { p.cureLoad = 'CL-10330'; } this.queues[q].push(p); } }
    this._last.clear();
    this.publish();
  }

  newWorkOrder(): void {
    this.woSeq++; this.pnIdx = (this.pnIdx + 1) % PART_NUMBERS.length;
    this.wo = { id: `WO-26-${String(this.woSeq).padStart(4, '0')}`, def: partDef(this.pnIdx), qty: this.plant.woQty, started: 0, shipped: 0, faiSerial: '', faiStatus: 'Open' };
  }

  newPart(): Part {
    if (this.wo.started >= this.wo.qty) { this.newWorkOrder(); }
    const wo = this.wo;
    const p: Part = { serial: `ACW26-${String(this.serialSeq++).padStart(4, '0')}`, def: wo.def, wo: wo.id, woRef: wo, fai: wo.started === 0, history: [], ncrs: 0, queuedAt: this.simT };
    if (p.fai) { wo.faiSerial = p.serial; wo.faiStatus = 'Open'; }
    wo.started++;
    this.lastSerial = p.serial;
    return p;
  }

  room(q: QueueName): boolean { return this.queues[q].length < this.plant.queueCap; }
  enqueue(q: QueueName, p: Part): void { p.queuedAt = this.simT; this.queues[q].push(p); }
  take(q: QueueName): Part | null { return this.queues[q].shift() || null; }
  ship(p: Part): void { this.counts.shipped++; p.woRef.shipped++; this.lastShipped = p.serial; this.event(`${p.serial} shipped (${p.wo})`); }

  openNcr(p: Part, text: string, next: QueueName | null): void {
    const id = `NCR-26-${String(++this.counts.ncrSeq).padStart(4, '0')}`;
    p.ncrs++;
    this.counts.ncrOpen++; this.counts.ncrTotal++;
    this.lastNcr = `${id} ${p.serial}: ${text}`;
    this.mrb.push({ part: p, id, text, next, until: this.simT + this.plant.mrbHoldS });
    this.event(`${id} opened on ${p.serial}: ${text} (MRB hold)`);
  }

  faiResult(p: Part, pass: boolean): void { if (p.woRef.faiSerial === p.serial) { p.woRef.faiStatus = pass ? 'Complete' : 'Failed'; } }
  inspected(p: Part, pass: boolean): void { this.counts.inspectedDone++; if (pass && p.ncrs === 0) { this.counts.firstPass++; } }

  mrbTick(): void {
    for (let i = 0; i < this.mrb.length;) {
      const m = this.mrb[i];
      if (!m || this.simT < m.until || (m.next && !this.room(m.next))) { i++; continue; }
      this.mrb.splice(i, 1);
      this.counts.ncrOpen--;
      const scrap = this.rng.chance(m.text.startsWith('UT') ? 0.5 : m.text.startsWith('CMM') ? 0.4 : 0.3);
      if (scrap) {
        this.counts.scrap++;
        if (m.text.startsWith('CMM') === false) { this.counts.inspectedDone++; }
        if (m.part.fai && m.part.woRef.faiStatus !== 'Complete') { m.part.woRef.faiStatus = 'Open'; m.part.woRef.faiSerial = ''; }
        this.event(`${m.id} closed: ${m.part.serial} scrapped`);
      } else {
        this.event(`${m.id} closed: ${m.part.serial} use-as-is / reworked`);
        if (m.next) { this.enqueue(m.next, m.part); } else { this.ship(m.part); }
      }
    }
  }

  alarmText(id: string): string { const r = alarmRecords(this.sim).get('cat:' + id); return r ? r.text : id; }

  event(text: string): void { this.lastEvent = text; this.sim.log.add({ dir: 'info', summary: 'plant: ' + text }); this.emit('event', text); }

  start(): this { this.lastSim = this.sim.simT; this.timer = this.sim.every(250, () => { try { this.tick(); } catch (e) { this.sim.log.add({ dir: 'error', summary: 'plant runtime: ' + (e as Error).message }); } }); return this; }
  stop(): void {
    this.timer?.stop(); this.timer = null;
    this.sim.off('values', this.onValues); this.sim.off('alarm', this.onAlarm); this.sim.off('structure', this.onReload);
  }

  tick(): void {
    const total = this.sim.simT - this.lastSim;
    this.lastSim = this.sim.simT;
    if (!this.sim.isRunning() || total <= 0) { return; }
    /* sub-steps of at most 5 simulated seconds so ramps and timers stay accurate under acceleration */
    const n = Math.min(400, Math.ceil(total / 5));
    const dt = total / n;
    for (let i = 0; i < n; i++) {
      this.activeCatalog = new Set(alarmList(this.sim).filter(a => a.active && a.kind === 'catalog').map(a => a.id));
      this.material.tick(dt);
      for (const u of this.units) { u.tick(dt); }
      this.mrbTick();
    }
    if (++this._ticks % 2 === 0) { this.publish(); }
  }

  write(id: string, value: unknown): void {
    if (!this.sim.tag(id)) { return; }
    if (Object.is(this._last.get(id), value)) { return; }
    this._last.set(id, value);
    try { this.sim.write(id, value, 'model'); } catch { /* tag removed or type changed */ }
  }

  publish(): void {
    for (const u of this.units) { u.publish(); }
    const w = (id: string, v: unknown) => this.write(id, v);
    const m = this.material;
    w('PREPREG_MaterialLot', m.lot); w('PREPREG_OutTimeH', round(m.outTimeH, 2)); w('PREPREG_OutLifeLimitH', m.limitH);
    w('PREPREG_UsedKg', round(m.usedKg, 1));
    const wo = this.wo;
    w('TRACE_WorkOrder', wo.id); w('TRACE_PartNumber', wo.def.pn); w('TRACE_PartDescription', wo.def.desc);
    w('TRACE_WOQty', wo.qty); w('TRACE_WOStarted', wo.started);
    w('TRACE_LastSerialStarted', this.lastSerial || ''); w('TRACE_LastSerialShipped', this.lastShipped);
    w('TRACE_FAIRequired', wo.faiStatus !== 'Complete'); w('TRACE_FAISerial', wo.faiSerial); w('TRACE_FAIStatus', wo.faiStatus);
    w('TRACE_NCROpen', this.counts.ncrOpen); w('TRACE_NCRTotal', this.counts.ncrTotal); w('TRACE_LastNCR', this.lastNcr);
    w('TRACE_MRBHold', this.mrb.length); w('TRACE_ScrapCount', this.counts.scrap); w('TRACE_ShippedCount', this.counts.shipped);
    const inUnits = this.units.reduce((a, u) => a + (u instanceof Autoclave ? u.parts.length : u.part ? 1 : 0) + u.out.length, 0);
    const queued = Object.values(this.queues).reduce((a, q) => a + q.length, 0);
    w('TRACE_WIPCount', inUnits + queued + this.mrb.length);
    const done = this.counts.inspectedDone;
    w('TRACE_FPY', round(done ? 100 * this.counts.firstPass / done : 100, 1));
    w('TRACE_LastEvent', this.lastEvent);
    w('TRACE_QueueCure', this.queues.cure.length); w('TRACE_QueueMachining', this.queues.machining.length);
    w('TRACE_QueueNDT', this.queues.ndt.length); w('TRACE_QueueCMM', this.queues.cmm.length); w('TRACE_QueueAssembly', this.queues.assembly.length);
    /* the alarm summary a dashboard shows: highest severity, then newest */
    const act = alarmList(this.sim).filter(a => a.active).sort((a, b) => (b.severity - a.severity) || ((b.activeAt || 0) - (a.activeAt || 0)));
    w('SITE_ActiveAlarmCount', act.length);
    const top = act[0];
    w('SITE_ActiveAlarmCode', top ? String(top.code) : '');
    w('SITE_ActiveAlarmText', top ? top.text : '');
    w('SITE_ActiveAlarmSeverity', top ? top.severity : 0);
    this.emit('update');
  }

  view(): { queues: Record<string, string[]>; mrb: Array<{ id: string; serial: string; text: string }>; units: Array<{ key: string; status: UnitStatus; phase: number; part: string | null }> } {
    return { queues: Object.fromEntries(Object.entries(this.queues).map(([k, q]) => [k, q.map(p => p.serial)])), mrb: this.mrb.map(m => ({ id: m.id, serial: m.part.serial, text: m.text })), units: this.units.map(u => ({ key: u.key, status: u.status, phase: u.phase, part: u.part?.serial || null })) };
  }
}
