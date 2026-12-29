/*
 * plant.ts — the vehicle assembly plant: press shop, body-in-white, paint, general assembly,
 * end-of-line test, shift / plan and OEE, as one app-level runtime on top of sim-core.
 *
 * Like opcua-food-plant's PackML runtime it lives beside the protocol layer and talks to it only
 * through the core: it writes the model tags with sim.write(id, v, 'model') (only on change), reads
 * the writable tags (GA takt, press speed override, weld current setpoints), reads the process tags
 * the core generates (booth temperature / humidity, oven temperatures, e-coat voltage…) and reacts
 * to the scenario control tags (address { plantControl }).
 *
 * Flow of a vehicle (PROTOCOL.md § 3):
 *   BIW main line (3 cells, synchronous index, new body + VIN at the underbody cell)
 *     → body store (buffer) → paint conveyor (30 positions: PT, ED, ED oven, sealer, base, clear,
 *     topcoat oven, inspection) → painted body store (PBS) → GA line (30 stations, indexes every
 *     takt) → EOL (alignment, roll, brake, water; 4 stands) → shipped, or repair then shipped.
 * The press shop runs die batches on two lines (panels, scrap, SMED die changes) on its own.
 *
 * Time: everything runs on simulated seconds (sim.simT, so the core's timeFactor applies) in
 * sub-steps of at most 1 s. The plant clock is startTime + simT, in plant local time
 * (utcOffsetH); 3 × 8 h shifts from firstShiftStartH with breaks at +2 h (10 min), +4 h (30 min),
 * +6 h (10 min). BIW, GA and press stop for breaks; paint and EOL keep running.
 *
 * Random equipment faults: exponential clocks with the MTBFs in settings.plant (simulated s).
 */
import type { Pace, Repeating, Rng, SettingsEvent, Simulator, StructureEvent, Tag, TagValue, ValueChange } from '@fuuz-sims/sdk';
import { tid, STATE, STATE_TEXT } from './layout.ts';
import type { State } from './layout.ts';
import { MODELS, TRIMS, COLORS, makeVin, pick } from './vin.ts';

export const DEFAULT_PLANT = {
  startTime: '',            /* ISO start of the plant clock; empty = wall clock when the sim starts */
  utcOffsetH: -5,           /* Spartanburg, SC (EST; DST is not modelled) */
  firstShiftStartH: 6, shiftHours: 8, breaks: true,
  bodyCycleS: 56, bodyIdealCycleS: 52, paintCycleS: 57, eolCycleS: 52,
  bodyStoreCap: 40, pbsCap: 60, initialBodyStore: 20, initialPbs: 30,
  andonMtbfS: 420, pressMtbfS: 3000, robotMtbfS: 5400, paintMtbfS: 14400, gaMtbfS: 28800,
  pressScrapRate: 0.008, paintDefectBase: 0.07, eolRepairS: { min: 1200, max: 5400 },
  weldDefectKa: 8.0, capLifeDresses: 40, tipDressWelds: 250, capChangeS: 45
};
/* settings.plant over these defaults (validateSettings checked it; numbers may arrive as numeric strings, as before) */
export type PlantConfig = typeof DEFAULT_PLANT;

type PressId = 'PL1' | 'PL2';
interface Die { id: string; part: string; spm: number; ton: number; out: number; run: [number, number] }
interface CellDef { dev: string; alarm: string; name: string; robots: number; welds: number; sp: number }
interface Film { ed: number; pr?: number; bc?: number; cc?: number }
interface Tests {
  align: { pass: boolean; toe: number; camber: number; thrust: number };
  roll: { pass: boolean; speed: number };
  brake: { pass: boolean; bf: number; br: number; imb: number };
  water: { pass: boolean };
}
type StandKey = keyof Tests;
interface Stand<R> { vin?: string; result?: R; tested?: number; failed?: number }
/* a body, from the BIW underbody cell to shipping */
interface Vehicle {
  bodyId: string; vin: string; model: string; modelName: string; trim: string; color: string; colorCode: string;
  weldDefect: boolean; painted: boolean; film: Film | null;
  pen?: number; paintOk?: boolean; tests?: Tests;
}
type PaintedVehicle = Vehicle & { film: Required<Film>; paintOk: boolean };
interface Press {
  dev: PressId; n: number; dies: Die[]; dieIx: number; state: State; strokeAcc: number; strokes: number;
  good: number; scrap: number; runCount: number; runQty: number; runId: string; tonnage: number; spm: number; faultLeft: number; faultReason: string;
  dcLeft: number; dcElapsed: number; lastDcMin: number; firstHits: number; nextFault: number; oee: Oee;
}
interface Cell extends CellDef {
  faultLeft: number; capLeft: number; faultText: string; nextFault: number; weldTotal: number; dressAcc: number;
  tipDress: number; life: number; capChanges: number; robotFaults: number; current: number; weldTime: number; doneBody: number;
}
interface Body { pos: Array<Vehicle | null>; phase: number; cycle: number; state: State; completed: number; defects: number; store: Vehicle[]; oee: Oee; bph: Rate; wph: Rate }
interface Paint {
  pos: Array<Vehicle | null>; phase: number; state: State; faultLeft: number; nextFault: number; painted: number; firstOk: number; repairs: number;
  pbs: Vehicle[]; ftt: Oee; last: PaintedVehicle | null;
}
interface Ga {
  pos: Array<Vehicle | null>; phase: number; state: State; faultLeft: number; nextFault: number; completed: number; lastOff: Vehicle | null;
  starvedS: number; stopS: number; oee: Oee; jph: Rate;
}
/* the latest andon (seeded mid-shift, or a real pull) */
interface AndonLatest { station: string; ix: number; reason: string; pulledAt: number; clearedAt?: number; vin: string; state: 'ACTIVE' | 'ACKNOWLEDGED' | 'CLEARED' }
interface AndonPull extends AndonLatest { ackAt: number; clearAt: number }
interface Andon { active: AndonPull[]; latest: AndonLatest | null; pulls: number; nextPull: number; stopActive: boolean }
interface Eol {
  pos: Array<Vehicle | null>; queue: Vehicle[]; phase: number; tested: number; passed: number; failed: number; shipped: number;
  repair: Array<{ v: Vehicle; readyAt: number }>; ftt: Oee; stands: { [K in StandKey]: Stand<Tests[K]> };
}
interface Shift {
  serial: number; letter: string; inShift: number; shiftLen: number; breakNow: boolean; productiveElapsed: number; productiveTotal: number;
  ms: number; nextBreak: [number, number] | undefined; start: string;
}

const STATIONS: string[] = Array.from({ length: 30 }, (_, i) => (i < 10 ? 'T1' : i < 20 ? 'CH' : 'FN') + '-' + String(i + 1).padStart(2, '0'));
const PAINT_STAGES: Array<[string, number]> = [['PT', 4], ['ED', 3], ['ED-OVEN', 6], ['SEAL', 3], ['BC', 3], ['CC', 3], ['TC-OVEN', 6], ['INSP', 2]];
const PAINT_POS = PAINT_STAGES.flatMap(([s, n]) => new Array<string>(n).fill(s));
const stageRange = (s: string): [number, number] => { const a = PAINT_POS.indexOf(s); return [a, PAINT_POS.lastIndexOf(s)]; };

const DIES: Record<PressId, Die[]> = {
  PL1: [
    { id: 'DIE-1101', part: 'Body side outer LH', spm: 12, ton: 2150, out: 1, run: [700, 1100] },
    { id: 'DIE-1102', part: 'Body side outer RH', spm: 12, ton: 2150, out: 1, run: [700, 1100] },
    { id: 'DIE-1205', part: 'Roof outer', spm: 14, ton: 1650, out: 1, run: [900, 1400] },
    { id: 'DIE-1310', part: 'Hood outer', spm: 13, ton: 1800, out: 1, run: [800, 1200] },
    { id: 'DIE-1420', part: 'Fender LH / RH', spm: 15, ton: 1400, out: 2, run: [600, 900] }
  ],
  PL2: [
    { id: 'DIE-2101', part: 'Front door outer LH / RH', spm: 16, ton: 1500, out: 2, run: [600, 900] },
    { id: 'DIE-2102', part: 'Rear door outer LH / RH', spm: 16, ton: 1450, out: 2, run: [600, 900] },
    { id: 'DIE-2210', part: 'Door inner (4-up)', spm: 18, ton: 1900, out: 4, run: [300, 450] },
    { id: 'DIE-2305', part: 'Liftgate inner', spm: 15, ton: 2050, out: 1, run: [800, 1200] },
    { id: 'DIE-2410', part: 'Front floor pan', spm: 14, ton: 2300, out: 1, run: [900, 1300] }
  ]
};
const PRESS: Record<PressId, { capacity: number; smedMin: number }> = { PL1: { capacity: 2500, smedMin: 8 }, PL2: { capacity: 2500, smedMin: 4.5 } };
const PRESS_FAULTS = ['Double blank detected', 'Transfer feeder fault', 'Die protection sensor tripped', 'Part misfeed at station 2', 'Hydraulic overload protection'];
const CELLS: CellDef[] = [
  { dev: 'BIW-UB', alarm: 'BIW_UB_FAULT', name: 'Underbody', robots: 8, welds: 1350, sp: 9.5 },
  { dev: 'BIW-FR', alarm: 'BIW_FR_FAULT', name: 'Framing', robots: 12, welds: 1800, sp: 10.2 },
  { dev: 'BIW-RS', alarm: 'BIW_RS_FAULT', name: 'Respot', robots: 10, welds: 1450, sp: 9.8 }
];
const ROBOT_FAULTS = ['Servo overload', 'Weld fault: no current', 'Tip dresser fault', 'Collision detected', 'Gripper / clamp not in position', 'Weld controller communication lost'];
export const ANDON_REASONS = [
  { reason: 'Quality concern', share: 0.3 }, { reason: 'Missing / short part', share: 0.25 }, { reason: 'Tool / equipment fault', share: 0.2 },
  { reason: 'Help needed', share: 0.15 }, { reason: 'Safety', share: 0.05 }, { reason: 'Vehicle damage', share: 0.05 }
];

const dieOf = (p: Press): Die => p.dies[p.dieIx] as Die;
const r1 = (x: number): number => Math.round(x * 10) / 10;
const r2 = (x: number): number => Math.round(x * 100) / 100;
const r3 = (x: number): number => Math.round(x * 1000) / 1000;
const pct = (a: number, b: number): number => (b > 0 ? Math.max(0, Math.min(100, (100 * a) / b)) : 0);
/* a tag value as a number, d when it is empty or not numeric */
const num = (v: unknown, d: number): number => (Number.isFinite(+(v as number)) && v !== '' && v !== null && v !== undefined ? +(v as number) : d);

/* Exponentially weighted OEE accumulators (time constant tau s), seeded with a typical prior so the
 * numbers are sensible from the first second. */
class Oee {
  tau: number; planned: number; run: number; ideal: number; total: number; good: number;
  constructor(tau: number, { a = 0.9, p = 0.93, q = 0.96, n = 60 } = {}) {
    this.tau = tau;
    this.planned = tau; this.run = a * tau; this.ideal = p * this.run;
    this.total = n; this.good = q * n;
  }
  time(dt: number, planned: boolean, running: boolean): void {
    const k = Math.exp(-dt / this.tau);
    this.planned *= k; this.run *= k; this.ideal *= k; this.total *= k; this.good *= k;
    if (planned) { this.planned += dt; }
    if (planned && running) { this.run += dt; }
  }
  count(idealS: number, n: number, good: number): void { this.ideal += idealS * n; this.total += n; this.good += good; }
  get a(): number { return this.planned > 0 ? Math.min(1, this.run / this.planned) : 0; }
  get p(): number { return this.run > 0 ? Math.min(1, this.ideal / this.run) : 0; }
  get q(): number { return this.total > 0 ? this.good / this.total : 0; }
  get oee(): number { return this.a * this.p * this.q; }
}

/* Event rate in events/hour, exponentially weighted (tau s), seeded at `perHour`. */
class Rate {
  tau: number; acc: number;
  constructor(tau: number, perHour: number) { this.tau = tau; this.acc = (perHour * tau) / 3600; }
  time(dt: number): void { this.acc *= Math.exp(-dt / this.tau); }
  add(n = 1): void { this.acc += n; }
  get perHour(): number { return (this.acc / this.tau) * 3600; }
}

export class PlantRuntime {
  sim: Simulator;
  rng: Rng;
  timer: Repeating | null;
  _last: Map<string, unknown>;
  onValues: (batch: ValueChange[]) => void;
  onReload: (e: StructureEvent) => void;
  onSettings: (e: SettingsEvent) => void;
  /* set by reset() */
  lastSim!: number;
  epoch!: number;
  now!: number;
  serial!: number;
  bodySeq!: number;
  runSeq!: number;
  shiftKey!: number | null;
  shift!: Shift;
  press!: Press[];
  pressOee!: Oee;
  cells!: Cell[];
  body!: Body;
  paint!: Paint;
  ga!: Ga;
  andon!: Andon;
  eol!: Eol;
  paintStopLeft!: number;
  /* each shop's own process clock (core irregular.ts): the presses keep their cycle, people do not */
  pace!: { press: Pace[]; body: Pace; paint: Pace; ga: Pace; eol: Pace };

  constructor(sim: Simulator) {
    this.sim = sim;
    this.rng = sim.rng.fork('plant');
    this.timer = null;
    this._last = new Map();
    this.onValues = batch => { for (const v of batch) { if (v.source !== 'model') { this.control(v.id, v.value); } } };
    this.onReload = e => { if (e.op === 'reload') { this.reset(); } };
    this.onSettings = e => { if (JSON.stringify(e.settings?.['plant']) !== JSON.stringify(e.prev?.['plant'])) { this.reset(); } };
    sim.on('values', this.onValues);
    sim.on('structure', this.onReload);
    sim.on('settings', this.onSettings);
    this.reset();
  }

  get cfg(): PlantConfig { return { ...DEFAULT_PLANT, ...((this.sim.cfg.settings?.['plant'] as Partial<PlantConfig> | undefined) || {}) }; }

  /* ── plumbing ── */
  id(dev: string, metric: string): string { return tid(dev, metric); }
  r(dev: string, metric: string, d: unknown = 0): unknown { const v = this.sim.get(tid(dev, metric)); return v ? v.value : d; }
  /* a process tag the core generates (numeric) */
  rn(dev: string, metric: string, d: number): number { return this.r(dev, metric, d) as number; }
  w(dev: string, metric: string, value: unknown): void {
    const id = tid(dev, metric);
    if (!this.sim.tag(id)) { return; }
    if (Object.is(this._last.get(id), value)) { return; }
    this._last.set(id, value);
    try { this.sim.write(id, value, 'model'); } catch { /* tag removed or retyped */ }
  }
  exp(mean: number): number { return this.rng.exp(Math.max(1, mean)); }
  uni(a: number, b: number): number { return this.rng.uniform(a, b); }
  gauss(m: number, s: number): number { return m + s * this.rng.normal(); }
  raise(id: string, text?: string): void { try { this.sim.raiseAlarm(id, text ? { text } : undefined); } catch { /* not in the catalog */ } }
  clearAlarm(id: string): void { try { this.sim.clearAlarm(id); } catch { /* ignore */ } }
  isoAt(simS: number): string { return new Date(this.epoch + simS * 1000).toISOString(); }

  /* ── state ── */
  reset(): void {
    const c = this.cfg;
    this.lastSim = this.sim.simT;
    this.pace = { press: Object.keys(DIES).map(d => this.sim.pace(d, 'press')), body: this.sim.pace('BIW', 'robot'), paint: this.sim.pace('PAINT', 'assembly'), ga: this.sim.pace('GA', 'manual'), eol: this.sim.pace('EOL', 'manual') };
    this.epoch = (c.startTime && Date.parse(c.startTime)) || Date.now();
    this.epoch -= this.sim.simT * 1000;
    this.now = this.sim.simT;
    this.serial = 100001 + Math.floor(this.rng.next() * 50000);
    this.bodySeq = 412000 + Math.floor(this.rng.next() * 9000);
    this.runSeq = 1;
    this.shiftKey = null;

    this.press = (Object.keys(DIES) as PressId[]).map((dev, i) => {
      const p: Press = { dev, n: i + 1, dies: DIES[dev], dieIx: Math.floor(this.rng.next() * DIES[dev].length), state: STATE.RUNNING, strokeAcc: 0, strokes: 1000000 + Math.floor(this.rng.next() * 900000),
        good: 0, scrap: 0, runCount: 0, runQty: 0, runId: '', tonnage: 0, spm: 0, faultLeft: 0, faultReason: '', dcLeft: 0, dcElapsed: 0, lastDcMin: r1(PRESS[dev].smedMin * this.uni(0.85, 1.2)),
        firstHits: 0, nextFault: this.exp(c.pressMtbfS), oee: new Oee(3600, { a: 0.85, p: 0.88, q: 0.99, n: 700 }) };
      this.newRun(p, true);
      return p;
    });
    this.pressOee = new Oee(3600, { a: 0.85, p: 0.88, q: 0.99, n: 1400 });

    this.cells = CELLS.map(d => ({ ...d, faultLeft: 0, capLeft: 0, faultText: '', nextFault: this.exp(c.robotMtbfS * 3), weldTotal: Math.floor(this.uni(2e6, 9e6)), dressAcc: this.uni(0, c.tipDressWelds),
      tipDress: Math.floor(this.uni(100, 5000)), life: this.uni(20, 100), capChanges: Math.floor(this.uni(50, 400)), robotFaults: 0, current: d.sp, weldTime: 260, doneBody: 0 }));
    this.body = { pos: [null, null, null], phase: 0, cycle: c.bodyCycleS, state: STATE.RUNNING, completed: 0, defects: 0, store: [], oee: new Oee(3600, { a: 0.92, p: 0.93, q: 0.995, n: 60 }),
      bph: new Rate(900, 3600 / c.bodyCycleS * 0.9), wph: new Rate(900, (3600 / c.bodyCycleS) * 0.9 * 4600) };
    this.body.pos = this.body.pos.map(() => this.newBody());
    for (let i = 0; i < c.initialBodyStore; i++) { this.body.store.push(this.newBody()); }

    this.paint = { pos: PAINT_POS.map(() => this.newBody(true)), phase: 0, state: STATE.RUNNING, faultLeft: 0, nextFault: this.exp(c.paintMtbfS), painted: 0, firstOk: 0, repairs: 0,
      pbs: [], ftt: new Oee(3600, { a: 0.97, p: 0.97, q: 0.92, n: 60 }), last: null };
    for (let i = 0; i < c.initialPbs; i++) { this.paint.pbs.push(this.newBody(true)); }

    this.ga = { pos: STATIONS.map(() => this.newBody(true)), phase: 0, state: STATE.RUNNING, faultLeft: 0, nextFault: this.exp(c.gaMtbfS), completed: 0, lastOff: null,
      starvedS: 0, stopS: 0, oee: new Oee(3600, { a: 0.93, p: 0.97, q: 0.94, n: 55 }), jph: new Rate(900, 57) };
    this.andon = { active: [], latest: null, pulls: 0, nextPull: this.exp(c.andonMtbfS), stopActive: false };

    this.eol = { pos: [null, null, null, null], queue: [], phase: 0, tested: 0, passed: 0, failed: 0, shipped: 0, repair: [], ftt: new Oee(3600, { a: 1, p: 1, q: 0.94, n: 60 }),
      stands: { align: {}, roll: {}, brake: {}, water: {} } };
    this.paintStopLeft = 0;
    this._last.clear();
    /* the new plant starts with nothing down: the old one's faults, which it would have cleared, are gone */
    for (const id of [...this.press.map(p => p.dev + '_FAULT'), ...this.cells.map(x => x.alarm), 'PAINT_CONVEYOR_FAULT', 'GA_CONVEYOR_FAULT', 'GA_ANDON_STOP', 'GA_STARVED']) { this.clearAlarm(id); }
    this.clock();
    this.seedShift();
    this.publish();
  }

  newRun(p: Press, initial = false): void {
    if (!initial) { p.dieIx = (p.dieIx + 1) % p.dies.length; }
    const die = dieOf(p);
    p.runQty = Math.round(this.uni(die.run[0], die.run[1]) / 10) * 10;
    p.runCount = initial ? Math.floor(p.runQty * this.uni(0.1, 0.8)) : 0;
    p.runId = `${p.dev}-${this.isoAt(this.now).slice(0, 10).replace(/-/g, '')}-${String(this.runSeq++).padStart(3, '0')}`;
    p.firstHits = initial ? 0 : 10;
    p.tonnage = die.ton;
  }

  newBody(painted = false): Vehicle {
    const model = pick(MODELS, this.rng.next());
    const trim = pick(TRIMS, this.rng.next());
    const color = pick(COLORS, this.rng.next());
    const serial = this.serial++;
    return { bodyId: 'B' + String(this.bodySeq++).padStart(7, '0'), vin: makeVin({ model, trim, serial }), model: model.code, modelName: model.name, trim: trim.name,
      color: color.name, colorCode: color.code, weldDefect: false, painted, film: null };
  }

  /* ── plant clock and shifts ── */
  clock(): void {
    const c = this.cfg;
    const ms = this.epoch + this.now * 1000;
    const localS = ms / 1000 + c.utcOffsetH * 3600;
    const shiftLen = c.shiftHours * 3600;
    const rel = localS - c.firstShiftStartH * 3600;
    const serial = Math.floor(rel / shiftLen);
    const inShift = rel - serial * shiftLen;
    const breaks: Array<[number, number]> = c.breaks ? ([[7200, 600], [14400, 1800], [21600, 600]] as Array<[number, number]>).filter(([a]) => a < shiftLen) : [];
    const breakNow = breaks.find(([a, d]) => inShift >= a && inShift < a + d);
    const breakDone = breaks.reduce((s, [a, d]) => s + Math.max(0, Math.min(d, inShift - a)), 0);
    const productiveTotal = shiftLen - breaks.reduce((s, [, d]) => s + d, 0);
    const perDay = Math.max(1, Math.round(24 / c.shiftHours));
    const letter = 'ABCDEFGH'[((serial % perDay) + perDay) % perDay] as string;
    const nextBreak = breaks.find(([a]) => a > inShift);
    this.shift = { serial, letter, inShift, shiftLen, breakNow: !!breakNow, productiveElapsed: inShift - breakDone, productiveTotal, ms, nextBreak,
      start: new Date((serial * shiftLen + c.firstShiftStartH * 3600 - c.utcOffsetH * 3600) * 1000).toISOString() };
    if (this.shiftKey !== null && this.shiftKey !== serial) { this.newShift(); }
    this.shiftKey = serial;
  }

  takt(): number { return Math.max(30, num(this.r('GA-LINE', 'TaktTime', 60), 60)); }
  planToDate(): number { return Math.floor(this.shift.productiveElapsed / this.takt()); }

  newShift(): void {
    for (const p of this.press) { p.good = 0; p.scrap = 0; }
    this.body.completed = 0; this.body.defects = 0;
    Object.assign(this.paint, { painted: 0, firstOk: 0, repairs: 0 });
    Object.assign(this.ga, { completed: 0, starvedS: 0, stopS: 0 });
    this.andon.pulls = 0;
    Object.assign(this.eol, { tested: 0, passed: 0, failed: 0, shipped: 0 });
    for (const s of Object.values(this.eol.stands)) { s.tested = 0; s.failed = 0; }
    this.sim.log.add({ dir: 'info', summary: `plant: shift ${this.shift.letter} started (${this.shift.start})` });
  }

  /* Joined mid-shift: seed the shift counters as if the shift had run normally so far. */
  seedShift(): void {
    const f = this.shift.productiveElapsed / 3600;
    const plan = this.planToDate();
    for (const p of this.press) { const die = dieOf(p); p.good = Math.floor(f * die.spm * 60 * 0.8 * die.out); p.scrap = Math.floor(p.good * 0.008); }
    this.body.completed = Math.floor(plan * 1.02); this.body.defects = Math.floor(this.body.completed * 0.004);
    this.paint.painted = Math.floor(plan * 0.99); this.paint.firstOk = Math.floor(this.paint.painted * 0.9); this.paint.repairs = this.paint.painted - this.paint.firstOk;
    this.ga.completed = Math.floor(plan * 0.95); this.ga.stopS = Math.floor(f * 240); this.ga.starvedS = 0;
    this.andon.pulls = Math.floor(f * 8);
    if (this.andon.pulls) {
      const ix = Math.floor(this.rng.next() * STATIONS.length), dur = Math.round(this.uni(15, 90));
      this.andon.latest = { station: STATIONS[ix] as string, ix, reason: pick(ANDON_REASONS, this.rng.next()).reason, pulledAt: this.now - dur - this.uni(60, 600), clearedAt: 0, vin: this.ga.pos[ix]?.vin || '', state: 'CLEARED' };
      this.andon.latest.clearedAt = this.andon.latest.pulledAt + dur;
    }
    this.eol.tested = Math.max(0, this.ga.completed - 2); this.eol.passed = Math.floor(this.eol.tested * 0.94); this.eol.failed = this.eol.tested - this.eol.passed; this.eol.shipped = Math.max(0, this.eol.tested - 6);
    for (const s of Object.values(this.eol.stands)) { s.tested = this.eol.tested; s.failed = Math.floor(this.eol.failed / 4); }
  }

  /* ── controls (scenarios, tests) ── */
  control(id: string, value: unknown): void {
    const t = this.sim.tag(id);
    const k = t?.address?.['plantControl'];
    if (!k) { if (t?.writable) { this.limitSetpoint(t, value); } return; }
    const v = num(value, 0);
    const reset = () => setImmediate(() => { try { this.sim.write(id, typeof value === 'string' ? '' : 0, 'model'); } catch { /* gone */ } });
    switch (k) {
      case 'AndonPull': if (v >= 1 && v <= STATIONS.length) { this.pullAndon(v - 1, null, true); reset(); } break;
      case 'PressFault': { const p = this.press[v - 1]; if (p) { this.pressFault(p); reset(); } break; }
      case 'PressDieChange': { const p = this.press[v - 1]; if (p && !p.dcLeft) { this.startDieChange(p); reset(); } break; }
      case 'RobotFault': { const cell = this.cells[v - 1]; if (cell) { this.robotFault(cell); reset(); } break; }
      case 'PaintStopS': if (v > 0) { this.paintStopLeft = v; this.paint.faultLeft = Math.max(this.paint.faultLeft, v); this.raise('PAINT_CONVEYOR_FAULT', 'Paint conveyor stopped: drive chain fault'); reset(); } break;
      default: break;   /* AndonReason, AndonHoldS, EolLeakRate are read where they apply */
    }
  }

  /* a setpoint outside its range takes the limit, as a PLC does, so the tag reads what the line runs at */
  limitSetpoint(t: Tag, value: unknown): void {
    const v = num(value, NaN), ok = Math.min(Number(t.range?.max ?? Infinity), Math.max(Number(t.range?.min ?? -Infinity), v));
    if (ok !== v && !Number.isNaN(v)) { setImmediate(() => { try { this.sim.write(t.id, ok, 'model'); } catch { /* gone */ } }); }
  }

  controlValue(k: string, d: unknown): unknown { const t = this.sim.tags().find(x => x.address?.['plantControl'] === k); return t ? (this.sim.get(t.id) as TagValue).value : d; }

  /* ── loop ── */
  start(): this { this.lastSim = this.sim.simT; this.timer = this.sim.every(250, () => this.tick()); return this; }
  stop(): void {
    this.timer?.stop(); this.timer = null;
    this.sim.off('values', this.onValues); this.sim.off('structure', this.onReload); this.sim.off('settings', this.onSettings);
  }

  tick(): void {
    let dt = this.sim.simT - this.lastSim;
    this.lastSim = this.sim.simT;
    if (!this.sim.isRunning() || dt <= 0) { return; }
    dt = Math.min(dt, 4 * 3600);
    const n = Math.min(20000, Math.ceil(dt));
    const h = dt / n;
    for (let i = 0; i < n; i++) { this.step(h); }
    this.publish();
  }

  step(dt: number): void {
    this.now += dt;
    this.clock();
    const brk = this.shift.breakNow;
    for (const p of this.press) { this.stepPress(p, dt, brk); }
    this.stepBody(dt, brk);
    this.stepPaint(dt);
    this.stepAndon(dt, brk);
    this.stepGa(dt, brk);
    this.stepEol(dt);
  }

  /* ── press shop ── */
  startDieChange(p: Press): void {
    const smed = PRESS[p.dev].smedMin * 60;
    p.dcLeft = Math.max(120, smed * Math.exp(0.25 * this.rng.normal()));
    p.dcElapsed = 0;
    p.state = STATE.CHANGEOVER;
    this.sim.log.add({ dir: 'info', summary: `plant: ${p.dev} die change from ${dieOf(p).id}` });
  }

  pressFault(p: Press): void {
    p.faultLeft = this.uni(120, 600);
    p.faultReason = PRESS_FAULTS[Math.floor(this.rng.next() * PRESS_FAULTS.length)] as string;
    p.state = STATE.FAULT;
    this.raise(p.dev + '_FAULT', `Press line ${p.n}: ${p.faultReason}`);
  }

  stepPress(p: Press, dt: number, brk: boolean): void {
    const c = this.cfg;
    const die = dieOf(p);
    let running = false;
    if (p.faultLeft > 0) {
      p.faultLeft -= dt; p.state = STATE.FAULT;
      if (p.faultLeft <= 0) { p.faultLeft = 0; p.faultReason = ''; this.clearAlarm(p.dev + '_FAULT'); p.nextFault = this.exp(c.pressMtbfS); }
    } else if (p.dcLeft > 0) {
      p.dcLeft -= dt; p.dcElapsed += dt; p.state = STATE.CHANGEOVER;
      if (p.dcLeft <= 0) { p.dcLeft = 0; p.lastDcMin = r1(p.dcElapsed / 60); this.newRun(p); p.state = STATE.RUNNING; }
    } else if (brk) {
      p.state = STATE.BREAK;
    } else {
      p.state = STATE.RUNNING; running = true;
      p.nextFault -= dt;
      if (p.nextFault <= 0) { this.pressFault(p); running = false; }
    }
    if (running) {
      const ovr = Math.max(0, Math.min(110, num(this.r(p.dev, 'SpeedOverride', 90), 90))) / 100;
      p.spm = Math.max(0, die.spm * ovr * (1 + 0.01 * this.rng.normal()));
      const share = this.pace.press[p.n - 1]!.advance(dt) / dt;
      p.spm *= share;
      p.strokeAcc += (p.spm / 60) * dt;
      while (p.strokeAcc >= 1) {
        p.strokeAcc -= 1;
        p.strokes++;
        p.tonnage = die.ton * (1 + 0.015 * this.rng.normal());
        let good = 0;
        for (let k = 0; k < die.out; k++) { if (this.rng.chance(p.firstHits > 0 ? 0.05 : c.pressScrapRate)) { p.scrap++; } else { good++; } }
        if (p.firstHits > 0) { p.firstHits--; }
        p.good += good; p.runCount += good;
        p.oee.count(60 / die.spm, die.out, good); this.pressOee.count(60 / die.spm, die.out, good);
        if (p.runCount >= p.runQty) { this.startDieChange(p); break; }
      }
    } else { p.spm = 0; }
    p.oee.time(dt, !brk, running);
    this.pressOee.time(dt, !brk, running);
  }

  /* ── body-in-white ── */
  robotFault(cell: Cell): void {
    cell.faultLeft = this.uni(120, 480);
    cell.robotFaults++;
    const robot = 'R' + String(1 + Math.floor(this.rng.next() * cell.robots)).padStart(2, '0');
    cell.faultText = `${cell.name} cell robot ${robot}: ${ROBOT_FAULTS[Math.floor(this.rng.next() * ROBOT_FAULTS.length)]}`;
    this.raise(cell.alarm, cell.faultText);
  }

  stepBody(dt: number, brk: boolean): void {
    const c = this.cfg;
    const b = this.body;
    for (const cell of this.cells) {
      if (cell.faultLeft > 0) { cell.faultLeft -= dt; if (cell.faultLeft <= 0) { cell.faultLeft = 0; cell.faultText = ''; this.clearAlarm(cell.alarm); cell.nextFault = this.exp(c.robotMtbfS * 3); } }
      if (cell.capLeft > 0) { cell.capLeft -= dt; if (cell.capLeft <= 0) { cell.capLeft = 0; cell.life = 100; cell.capChanges++; } }
    }
    const faulted = this.cells.some(x => x.faultLeft > 0);
    const capping = this.cells.some(x => x.capLeft > 0);
    let running = false;
    if (brk) { b.state = STATE.BREAK; }
    else if (faulted) { b.state = STATE.FAULT; }
    else if (capping) { b.state = STATE.CHANGEOVER; }
    else if (b.phase >= b.cycle && b.pos[2] && b.store.length >= c.bodyStoreCap) { b.state = STATE.BLOCKED; }
    else { b.state = STATE.RUNNING; running = true; }

    if (running) {
      b.phase += this.pace.body.advance(dt);
      const weldWindow = b.cycle * 0.8;
      for (let i = 0; i < this.cells.length; i++) {
        const cell = this.cells[i] as Cell;
        const body = b.pos[i];
        cell.nextFault -= dt;
        if (cell.nextFault <= 0) { this.robotFault(cell); continue; }
        const target = body ? Math.min(cell.welds, Math.floor((cell.welds * b.phase) / weldWindow)) : 0;
        const d = Math.max(0, target - cell.doneBody);
        const welding = body && cell.doneBody < cell.welds;
        cell.doneBody = Math.max(cell.doneBody, target);
        if (welding) {
          const sp = num(this.r(cell.dev, 'WeldCurrentSetpoint', 9.5), 9.5);
          cell.current = Math.max(0, sp * (1 + 0.015 * this.rng.normal()));
          cell.weldTime = this.gauss(260, 10);
          if (d > 0 && cell.current < c.weldDefectKa) { body.weldDefect = true; }
        }
        if (d > 0) {
          cell.weldTotal += d;
          b.wph.add(d);
          cell.dressAcc += d / cell.robots;
          while (cell.dressAcc >= c.tipDressWelds) {
            cell.dressAcc -= c.tipDressWelds;
            cell.tipDress++;
            cell.life -= 100 / Math.max(1, c.capLifeDresses);
            if (cell.life <= 0) { cell.life = 0; cell.capLeft = c.capChangeS; }
          }
        }
      }
      if (b.phase >= b.cycle) {
        const out = b.pos[2];
        if (!out || b.store.length < c.bodyStoreCap) {
          if (out) {
            b.store.push(out); b.completed++; b.bph.add(1);
            if (out.weldDefect) { b.defects++; }
            b.oee.count(c.bodyIdealCycleS, 1, out.weldDefect ? 0 : 1);
          }
          b.pos = [this.newBody(), b.pos[0] ?? null, b.pos[1] ?? null];
          for (const cell of this.cells) { cell.doneBody = 0; }
          b.phase = 0;
          b.cycle = c.bodyCycleS * (1 + Math.abs(0.03 * this.rng.normal()));
        } else { b.phase = b.cycle; }
      }
    }
    b.oee.time(dt, !brk, running);
    b.bph.time(dt); b.wph.time(dt);
  }

  /* ── paint ── */
  stepPaint(dt: number): void {
    const c = this.cfg;
    const p = this.paint;
    let running = false;
    if (p.faultLeft > 0) {
      p.faultLeft -= dt; p.state = STATE.FAULT;
      if (p.faultLeft <= 0) { p.faultLeft = 0; this.paintStopLeft = 0; this.clearAlarm('PAINT_CONVEYOR_FAULT'); p.nextFault = this.exp(c.paintMtbfS); }
    } else if (p.phase >= c.paintCycleS && p.pos[p.pos.length - 1] && p.pbs.length >= c.pbsCap) {
      p.state = STATE.BLOCKED;
    } else {
      running = true;
      p.state = this.body.store.length ? STATE.RUNNING : STATE.STARVED;
      p.nextFault -= dt;
      if (p.nextFault <= 0) { p.faultLeft = this.uni(180, 600); this.raise('PAINT_CONVEYOR_FAULT', 'Paint conveyor fault: ' + (this.rng.chance(0.5) ? 'skid transfer jam' : 'oven conveyor drive trip')); running = false; }
    }
    if (running) {
      p.phase += this.pace.paint.advance(dt);
      /* process conditions seen by the bodies in each stage */
      const cond = {
        ED: this.rn('ED', 'Voltage', 300), EDOVEN: this.rn('ED-OVEN', 'Temperature', 180), TCOVEN: this.rn('TC-OVEN', 'Temperature', 140),
        BCT: this.rn('BOOTH-BC', 'Temperature', 23), BCH: this.rn('BOOTH-BC', 'Humidity', 62), CCT: this.rn('BOOTH-CC', 'Temperature', 23), CCH: this.rn('BOOTH-CC', 'Humidity', 62)
      };
      if (p.phase >= c.paintCycleS) {
        const out = p.pos[p.pos.length - 1];
        if (!out || p.pbs.length < c.pbsCap) {
          if (out) { this.finishPaint(out); p.pbs.push(out); }
          const next = this.body.store.shift() || null;
          p.pos = [next, ...p.pos.slice(0, -1)];
          p.phase = 0;
          /* record what each body went through as it enters a stage */
          const enter = (stage: string, fn: (bd: Vehicle) => void) => { const [a] = stageRange(stage); const bd = p.pos[a]; if (bd) { fn(bd); } };
          enter('ED', bd => { bd.film = { ed: Math.max(10, this.gauss(20 * (cond.ED / 300), 1)) }; bd.pen = 0; });
          enter('ED-OVEN', bd => { if (cond.EDOVEN < 170) { bd.pen = (bd.pen || 0) + 0.3; } });
          enter('BC', bd => { bd.pen = (bd.pen || 0) + this.boothPenalty(cond.BCT, cond.BCH); if (bd.film) { bd.film.bc = Math.max(5, this.gauss(15, 1.5)); bd.film.pr = Math.max(15, this.gauss(30, 2)); } });
          enter('CC', bd => { bd.pen = (bd.pen || 0) + this.boothPenalty(cond.CCT, cond.CCH); if (bd.film) { bd.film.cc = Math.max(20, this.gauss(45, 3) * (cond.CCH > 75 ? 0.9 : 1)); } });
          enter('TC-OVEN', bd => { if (cond.TCOVEN < 135) { bd.pen = (bd.pen || 0) + 0.3; } });
        } else { p.phase = c.paintCycleS; }
      }
    }
    p.ftt.time(dt, true, running);
  }

  boothPenalty(t: number, rh: number): number {
    const tOut = Math.max(0, 22 - t, t - 24);
    const hOut = Math.max(0, 55 - rh, rh - 70);
    return 0.08 * tOut + 0.04 * hOut;
  }

  finishPaint(bd: Vehicle): void {
    const c = this.cfg;
    const p = this.paint;
    const prob = Math.min(0.95, c.paintDefectBase + (bd.pen || 0));
    const ok = !this.rng.chance(prob);
    p.painted++;
    if (ok) { p.firstOk++; } else { p.repairs++; }
    p.ftt.count(c.paintCycleS, 1, ok ? 1 : 0);
    const f = bd.film || { ed: 20, pr: 30, bc: 15, cc: 45 };
    bd.film = { ed: f.ed ?? 20, pr: f.pr ?? 30, bc: f.bc ?? 15, cc: f.cc ?? 45 };
    bd.painted = true;
    bd.paintOk = ok;
    p.last = bd as PaintedVehicle;
  }

  /* ── general assembly + andon ── */
  pullAndon(stationIx: number, reason: string | null = null, manual = false): void {
    const a = this.andon;
    const holdS = manual ? num(this.controlValue('AndonHoldS', 0), 0) : 0;
    /* the AndonReason control is a string tag */
    const rsn = reason || (manual && this.controlValue('AndonReason', '') as string) || pick(ANDON_REASONS, this.rng.next()).reason;
    const r = this.rng.next();
    const resolve = holdS > 0 ? holdS : r < 0.6 ? this.uni(10, 40) : r < 0.9 ? this.uni(40, 120) : this.uni(120, 420);
    const pull: AndonPull = { station: STATIONS[stationIx] as string, ix: stationIx, reason: rsn, pulledAt: this.now, ackAt: this.now + Math.min(resolve * 0.6, this.uni(5, 25)), clearAt: this.now + resolve,
      vin: this.ga.pos[stationIx]?.vin || '', state: 'ACTIVE' };
    a.active.push(pull);
    a.latest = pull;
    a.pulls++;
    this.sim.log.add({ dir: 'info', summary: `plant: andon pulled at ${pull.station}: ${rsn}` });
  }

  stepAndon(dt: number, brk: boolean): void {
    const a = this.andon;
    if (!brk && this.ga.state !== STATE.FAULT) {
      a.nextPull -= dt;
      if (a.nextPull <= 0) { a.nextPull = this.exp(this.cfg.andonMtbfS); this.pullAndon(Math.floor(this.rng.next() * STATIONS.length)); }
    }
    for (const p of a.active) {
      if (p.state === 'ACTIVE' && this.now >= p.ackAt) { p.state = 'ACKNOWLEDGED'; }
      if (this.now >= p.clearAt) { p.state = 'CLEARED'; p.clearedAt = this.now; }
    }
    a.active = a.active.filter(p => p.state !== 'CLEARED');
  }

  stepGa(dt: number, brk: boolean): void {
    const c = this.cfg;
    const g = this.ga;
    const a = this.andon;
    const takt = this.takt();
    let running = false;
    a.stopActive = false;
    if (g.faultLeft > 0) {
      g.faultLeft -= dt; g.state = STATE.FAULT;
      if (g.faultLeft <= 0) { g.faultLeft = 0; this.clearAlarm('GA_CONVEYOR_FAULT'); g.nextFault = this.exp(c.gaMtbfS); }
    } else if (brk) {
      g.state = STATE.BREAK;
    } else if (g.phase >= takt && a.active.length) {
      g.state = STATE.ANDON; a.stopActive = true; g.stopS += dt;
    } else {
      running = true;
      g.nextFault -= dt;
      if (g.nextFault <= 0) { g.faultLeft = this.uni(300, 900); this.raise('GA_CONVEYOR_FAULT', 'GA main line conveyor: skillet drive fault'); running = false; g.state = STATE.FAULT; }
    }
    if (running) {
      g.state = !g.pos[0] && !this.paint.pbs.length ? STATE.STARVED : STATE.RUNNING;
      if (g.state === STATE.STARVED) { g.starvedS += dt; }
      g.phase += this.pace.ga.advance(dt);
      if (g.phase >= takt && !a.active.length) {
        const out = g.pos[g.pos.length - 1];
        if (out) { this.eol.queue.push(out); g.completed++; g.lastOff = out; g.jph.add(1); g.oee.count(takt, 1, 1); }
        g.pos = [this.paint.pbs.shift() || null, ...g.pos.slice(0, -1)];
        g.phase = 0;
      } else if (g.phase >= takt) { g.phase = takt; }
    }
    if (a.stopActive) { const first = a.active[0] as AndonPull; this.raise('GA_ANDON_STOP', `GA line stopped by andon at ${first.station}: ${first.reason}`); } else { this.clearAlarm('GA_ANDON_STOP'); }
    if (g.state === STATE.STARVED) { this.raise('GA_STARVED', 'GA line starved: painted body store empty'); } else { this.clearAlarm('GA_STARVED'); }
    g.oee.time(dt, !brk, running);
    g.jph.time(dt);
  }

  /* ── end of line ── */
  testVehicle(v: Vehicle): Tests {
    const leak = Math.max(0, Math.min(1, num(this.controlValue('EolLeakRate', 0.012), 0.012)));
    const toe = this.gauss(0.15, 0.035), camber = this.gauss(-0.6, 0.15), thrust = this.gauss(0, 0.06);
    const align = toe >= 0.05 && toe <= 0.25 && camber >= -1.0 && camber <= -0.2 && Math.abs(thrust) <= 0.15;
    const speed = this.gauss(v.model === 'RX5e' ? 140 : 120, 1.5);
    const roll = !this.rng.chance(0.01);
    const bf = this.gauss(v.model === 'RX7' ? 7.4 : 6.6, 0.35), br = this.gauss(v.model === 'RX7' ? 4.3 : 3.9, 0.3), imb = Math.abs(this.gauss(0, 6.5));
    const brake = imb <= 20 && bf >= 5.5 && br >= 3.0;
    const water = !this.rng.chance(leak);
    return { align: { pass: align, toe, camber, thrust }, roll: { pass: roll, speed }, brake: { pass: brake, bf, br, imb }, water: { pass: water } };
  }

  stepEol(dt: number): void {
    const c = this.cfg;
    const e = this.eol;
    if (e.pos.some(Boolean) || e.queue.length) { e.phase += this.pace.eol.advance(dt); }
    if (e.phase >= c.eolCycleS) {
      e.phase = 0;
      const out = e.pos[3];
      if (out) {
        const ok = Object.values(out.tests as Tests).every(t => t.pass);
        e.tested++;
        if (ok) { e.passed++; e.shipped++; } else { e.failed++; e.repair.push({ v: out, readyAt: this.now + this.uni(c.eolRepairS.min, c.eolRepairS.max) }); }
        e.ftt.count(c.eolCycleS, 1, ok ? 1 : 0);
      }
      const next = e.queue.shift() || null;
      if (next) { next.tests = this.testVehicle(next); }
      e.pos = [next, e.pos[0] ?? null, e.pos[1] ?? null, e.pos[2] ?? null];
      const names = ['align', 'roll', 'brake', 'water'] as const;
      e.pos.forEach((v, i) => {
        if (!v) { return; }
        const k = names[i] as StandKey;
        const s = e.stands[k] as Stand<{ pass: boolean }>;
        if (s.vin !== v.vin) { s.vin = v.vin; s.result = (v.tests as Tests)[k]; s.tested = (s.tested || 0) + 1; if (!s.result.pass) { s.failed = (s.failed || 0) + 1; } }
      });
    }
    e.repair = e.repair.filter(r => { if (this.now >= r.readyAt) { e.shipped++; return false; } return true; });
    e.ftt.time(dt, true, true);
  }

  /* ── tags ── */
  publish(): void {
    const st = (s: State) => [s, STATE_TEXT[s]] as const;
    const sh = this.shift;
    const takt = this.takt();
    /* press */
    for (const p of this.press) {
      const die = dieOf(p);
      const [s, t] = st(p.state);
      const W = (m: string, v: unknown) => this.w(p.dev, m, v);
      W('State', s); W('StateText', t); W('SPM', r1(p.spm)); W('RatedSPM', die.spm);
      W('Tonnage', p.state === STATE.RUNNING ? Math.round(p.tonnage) : 0); W('TonnageCapacity', PRESS[p.dev].capacity);
      W('TonnagePct', p.state === STATE.RUNNING ? r1(pct(p.tonnage, PRESS[p.dev].capacity)) : 0);
      W('Die/Id', die.id); W('Die/Part', die.part); W('Die/PartsPerStroke', die.out);
      W('Run/Id', p.runId); W('Run/Qty', p.runQty); W('Run/Count', p.runCount);
      W('Panels/Good', p.good); W('Panels/Scrap', p.scrap); W('Strokes', p.strokes);
      W('DieChange/Active', p.dcLeft > 0); W('DieChange/ElapsedMin', r1(p.dcElapsed / 60 * (p.dcLeft > 0 ? 1 : 0))); W('DieChange/LastMin', p.lastDcMin);
      W('Fault/Text', p.faultReason);
      W('OEE', r1(p.oee.oee * 100));
    }
    /* body */
    for (const cell of this.cells) {
      const W = (m: string, v: unknown) => this.w(cell.dev, m, v);
      const s = cell.faultLeft > 0 ? STATE.FAULT : cell.capLeft > 0 ? STATE.CHANGEOVER : this.body.state;
      W('State', s); W('StateText', STATE_TEXT[s]); W('BodyId', this.body.pos[this.cells.indexOf(cell)]?.bodyId || '');
      W('WeldCount', cell.weldTotal); W('WeldCurrent', r2(cell.current)); W('WeldTime', Math.round(cell.weldTime));
      W('TipDressCount', cell.tipDress); W('ElectrodeLife', r1(cell.life)); W('CapChanges', cell.capChanges); W('RobotFaults', cell.robotFaults);
      W('Fault/Text', cell.faultText);
    }
    const b = this.body;
    {
      const W = (m: string, v: unknown) => this.w('BIW-LINE', m, v);
      const [s, t] = st(b.state);
      W('State', s); W('StateText', t); W('CycleTime', r1(b.cycle)); W('BodiesPerHour', r1(b.bph.perHour)); W('WeldsPerHour', Math.round(b.wph.perHour));
      W('BodiesCompleted', b.completed); W('WeldDefects', b.defects); W('BodyStore/Level', b.store.length); W('BodyStore/Capacity', this.cfg.bodyStoreCap);
      W('LastBody/Id', b.pos[0]?.bodyId || ''); W('LastBody/VIN', b.pos[0]?.vin || ''); W('LastBody/Model', b.pos[0]?.model || '');
    }
    /* paint */
    const p = this.paint;
    const at = (stage: string): Vehicle | null => { const [a, z] = stageRange(stage); for (let i = a; i <= z; i++) { if (p.pos[i]) { return p.pos[i] as Vehicle; } } return null; };
    const count = (stage: string): number => { const [a, z] = stageRange(stage); let n = 0; for (let i = a; i <= z; i++) { if (p.pos[i]) { n++; } } return n; };
    this.w('PT', 'BodyId', at('PT')?.bodyId || '');
    this.w('ED', 'BodyId', at('ED')?.bodyId || ''); this.w('ED', 'FilmBuild', r1(at('ED')?.film?.ed ?? 0));
    this.w('ED-OVEN', 'BodiesInOven', count('ED-OVEN')); this.w('TC-OVEN', 'BodiesInOven', count('TC-OVEN'));
    this.w('BOOTH-BC', 'BodyId', at('BC')?.bodyId || ''); this.w('BOOTH-BC', 'Color', at('BC')?.color || ''); this.w('BOOTH-BC', 'FilmBuild', r1(at('BC')?.film?.bc ?? 0));
    this.w('BOOTH-CC', 'BodyId', at('CC')?.bodyId || ''); this.w('BOOTH-CC', 'FilmBuild', r1(at('CC')?.film?.cc ?? 0));
    {
      const W = (m: string, v: unknown) => this.w('PAINT-LINE', m, v);
      const [s, t] = st(p.state);
      W('State', s); W('StateText', t); W('BodiesPainted', p.painted); W('FirstTimeOK', p.firstOk); W('Repairs', p.repairs); W('FTT', r1(p.ftt.q * 100));
      W('PBS/Level', p.pbs.length); W('PBS/Capacity', this.cfg.pbsCap); W('BodiesOnLine', p.pos.filter(Boolean).length);
      const l = p.last;
      W('LastBody/Id', l?.bodyId || ''); W('LastBody/Color', l?.color || ''); W('LastBody/Result', l ? (l.paintOk ? 'OK' : 'REPAIR') : '');
      W('LastBody/FilmTotal', l?.film ? r1(l.film.ed + l.film.pr + l.film.bc + l.film.cc) : 0);
    }
    /* GA */
    const g = this.ga;
    {
      const W = (m: string, v: unknown) => this.w('GA-LINE', m, v);
      const [s, t] = st(g.state);
      const s1 = g.pos[0];
      W('State', s); W('StateText', t); W('JPH', r1(g.jph.perHour)); W('LineSpeed', g.state === STATE.RUNNING || g.state === STATE.STARVED ? r2((6.1 / takt) * 60) : 0);
      W('TaktRemaining', Math.max(0, Math.round(takt - g.phase))); W('BodiesOnLine', g.pos.filter(Boolean).length); W('VehiclesCompleted', g.completed);
      W('Station1/VIN', s1?.vin || ''); W('Station1/BodyId', s1?.bodyId || ''); W('Station1/Model', s1?.modelName || ''); W('Station1/Trim', s1?.trim || ''); W('Station1/Color', s1?.color || '');
      W('LastOff/VIN', g.lastOff?.vin || ''); W('StarvedMinutes', r1(g.starvedS / 60)); W('LineStopMinutes', r1(g.stopS / 60));
    }
    const a = this.andon;
    {
      const W = (m: string, v: unknown) => this.w('ANDON', m, v);
      const l = a.latest;
      W('ActiveCount', a.active.length); W('LineStop', a.stopActive); W('PullsShift', a.pulls); W('LineStopMinutes', r1(g.stopS / 60));
      W('Latest/Station', l?.station || ''); W('Latest/Reason', l?.reason || ''); W('Latest/State', l?.state || ''); W('Latest/VIN', l?.vin || '');
      W('Latest/PulledAt', l ? this.isoAt(l.pulledAt) : ''); W('Latest/DurationS', l ? Math.round((l.clearedAt ?? this.now) - l.pulledAt) : 0);
    }
    /* EOL */
    const e = this.eol;
    const stand = <K extends StandKey>(dev: string, k: K, extra: (r: Tests[K]) => void) => {
      const s: Stand<Tests[K]> = e.stands[k];
      this.w(dev, 'VIN', s.vin || ''); this.w(dev, 'Result', s.result ? (s.result.pass ? 'PASS' : 'FAIL') : ''); this.w(dev, 'Tested', s.tested || 0); this.w(dev, 'Failed', s.failed || 0);
      if (s.result) { extra(s.result); }
    };
    stand('EOL-ALIGN', 'align', r => { this.w('EOL-ALIGN', 'ToeTotal', r3(r.toe)); this.w('EOL-ALIGN', 'Camber', r3(r.camber)); this.w('EOL-ALIGN', 'ThrustAngle', r3(r.thrust)); });
    stand('EOL-ROLL', 'roll', r => { this.w('EOL-ROLL', 'MaxSpeed', r1(r.speed)); });
    stand('EOL-BRAKE', 'brake', r => { this.w('EOL-BRAKE', 'ForceFront', r2(r.bf)); this.w('EOL-BRAKE', 'ForceRear', r2(r.br)); this.w('EOL-BRAKE', 'Imbalance', r1(r.imb)); });
    stand('EOL-WATER', 'water', r => { this.w('EOL-WATER', 'LeakDetected', !r.pass); });
    {
      const W = (m: string, v: unknown) => this.w('EOL', m, v);
      W('FTT', r1(e.ftt.q * 100)); W('Tested', e.tested); W('PassedFirstTime', e.passed); W('Failed', e.failed); W('InRepair', e.repair.length); W('Shipped', e.shipped);
      W('Queue', e.queue.length);
    }
    /* OEE */
    const plantA = g.oee.a, plantP = g.oee.p, plantQ = p.ftt.q * e.ftt.q;
    const shops = { Press: this.pressOee, Body: b.oee, Paint: p.ftt, Assembly: { a: g.oee.a, p: g.oee.p, q: e.ftt.q, get oee() { return this.a * this.p * this.q; } } };
    for (const [k, o] of Object.entries(shops)) {
      this.w('OEE', k + '/Availability', r1(o.a * 100)); this.w('OEE', k + '/Performance', r1(o.p * 100)); this.w('OEE', k + '/Quality', r1(o.q * 100)); this.w('OEE', k + '/OEE', r1(o.oee * 100));
    }
    this.w('OEE', 'Plant/Availability', r1(plantA * 100)); this.w('OEE', 'Plant/Performance', r1(plantP * 100)); this.w('OEE', 'Plant/Quality', r1(plantQ * 100));
    this.w('OEE', 'Plant/OEE', r1(plantA * plantP * plantQ * 100));
    this.w('OEE', 'Plant/GoodCount', e.passed); this.w('OEE', 'Plant/ScrapCount', e.failed + p.repairs);
    /* shift */
    {
      const W = (m: string, v: unknown) => this.w('SHIFT', m, v);
      const plan = Math.floor(sh.productiveTotal / takt), toDate = this.planToDate();
      W('ShiftId', sh.letter); W('ShiftStart', sh.start); W('Clock', new Date(sh.ms).toISOString()); W('Break', sh.breakNow);
      W('Plan', plan); W('PlanToDate', toDate); W('Actual', g.completed); W('Variance', g.completed - toDate); W('Attainment', r1(pct(g.completed, toDate)));
    }
    /* alarms */
    const act = this.sim.alarms.list().filter(x => x.active).sort((x, y) => y.activeAt - x.activeAt);
    this.w('ALARMS', 'ActiveCount', act.length); this.w('ALARMS', 'Latest/Code', act[0] ? String(act[0].code) : ''); this.w('ALARMS', 'Latest/Text', act[0] ? act[0].text : 'No active alarms');
    this.w('ALARMS', 'Latest/Severity', act[0] ? act[0].severity : 0);
  }

  view(): { shift: Shift; gaState: string; bodyStore: number; pbs: number; andon: number } {
    return { shift: this.shift, gaState: STATE_TEXT[this.ga.state], bodyStore: this.body.store.length, pbs: this.paint.pbs.length, andon: this.andon.active.length };
  }
}
