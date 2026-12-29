/*
 * plant.ts — the cheese plant's controller program (the "logic" in CHEESE_PLANT).
 *
 * The core has one device-level state model; a cheese plant needs a state machine per unit, so
 * this runtime lives in the app (like opcua-food-plant/src/packml.mjs). It advances on the core's
 * simulated clock (sim.simT, so timeFactor speeds it up), freezes while the controller is not
 * running (PROGRAM mode, major fault, power off) and talks to the rest only through the core:
 *   - it writes every process tag by id with sim.write(id, v, 'model')  (only on change)
 *   - it reads setpoints (HTST.HoldTempSP, Cheddar.SaltPct, Pkg.SpeedSP …) and the SIM_* knobs
 *   - it acts on HMI command writes (HMI.StartFills / StopFills / FaultReset / AckAll / HTST_CIP /
 *     VatHold / VatResume) from clients, the UI or scenarios, and resets them
 *   - it raises / clears catalog alarms from the process (HTST_DIVERT, SILO_LOW, VAT_SLOW_ACID,
 *     RCV_ANTIBIOTIC_POS, PKG_* …) and random equipment faults with an MTBF; it reacts to catalog
 *     alarms raised by anyone (a scenario's HTST_STEAM_FAULT makes the hold tube cool, a
 *     VAT3_AGITATOR holds vat 3, ESTOP stops the make room)
 *   - Plant.AlarmCode / AlarmText / AlarmCount / AlarmWord1-2 summarise the active alarms
 *
 * Material flow: tanker → bay → silo → HTST → vat (fill … drain) → curd lot → cheddaring belt →
 * mill + salt → block former → packaging → ripening room → shipped;  a MOZZ vat's lot goes to the
 * stretcher → molder → brine instead. Whey from draining goes to the whey silo.
 * Numbers and where they come from: ../PROTOCOL.md §2.
 */

import { varied } from '@fuuz-sims/sdk';
import type { Alarm, Pace, Repeating, Rng, Sim, Value, ValueChange } from '@fuuz-sims/sdk';
import { DEFAULTS, cheeseConfigOf, decodeVatNumber } from './schemas.ts';
import type { CheeseConfig, Recipe } from './schemas.ts';

/* the plant program's settings and their defaults live in schemas.ts (validateSettings checks them there) */
export { DEFAULTS };

export const VAT_PHASES = ['Idle', 'Filling', 'Ripening', 'Setting', 'Cutting', 'Cooking', 'Stirring', 'Draining', 'CIP', 'Held'] as const;
export const BAY_STATES = ['Idle', 'Sampling', 'Unloading', 'Rinse', 'Rejected', 'Waiting'] as const;
export const HTST_STATES = ['Stopped', 'Startup', 'Forward flow', 'Diverted', 'Standby', 'CIP'] as const;
export const CHED_STATES = ['Empty', 'Cheddaring', 'Milling', 'Faulted'] as const;
export const MOZZ_STATES = ['Empty', 'Acidifying', 'Stretching', 'Faulted'] as const;
export const PKG_STATES = ['Stopped', 'Running', 'Starved', 'Faulted'] as const;
type VatPhase = typeof VAT_PHASES[number];
type BayState = typeof BAY_STATES[number];
type HtstState = typeof HTST_STATES[number];
type ChedState = typeof CHED_STATES[number];
type MozzState = typeof MOZZ_STATES[number];
type PkgState = typeof PKG_STATES[number];

/* ── the plant's units ── */
interface Bay { state: BayState; since: number; tanker: string; target: number; recv: number; temp: number; abx: number; flow: number; silo: number }
interface Silo { vol: number; temp: number }
interface Htst {
  state: HtstState; since: number; hold: number; hw: number; flow: number; diverts: number; past: number; runH: number;
  /* the vat being filled (1-based, 0 = none) */
  dest: number; cipReq: boolean; dp: number; coolOut: number; regenOut: number; rawIn: number;
  /* litres sent forward this step */
  delivered?: number;
}
interface Vat {
  phase: VatPhase; since: number; heldFrom: VatPhase | null; heldSince?: number; batch: string; recipe: string; vol: number; temp: number; sp: number;
  pH: number; rpm: number; firm: number; count: number; yieldPct: number; lotKg: number; lotMilkKg?: number; milkL: number; slowAlarm: boolean;
}
/* pH: set by the cheddaring / mozzarella step from the lot's age (absent until its first step) */
interface Lot { id: string; kg: number; age: number; ph0: number; pH?: number }
interface Ched { lots: Lot[]; accKg: number; saltUsed: number; blocks: number; blockW: number; rate: number; millpH: number; state: ChedState }
interface Mozz { lots: Lot[]; state: MozzState; water: number; exit: number; loafAcc: number; loafRate: number; pH: number; lastLot: string }
interface Brine { salt: number; temp: number; level: number; pH: number; dosing: boolean; queue: Array<{ n: number; outAt: number }>; out: number; chiller?: boolean }
interface Room { inv: number; age: number; temp: number; rh: number; co2: number; cap: number; refrig?: boolean }
interface Pkg {
  state: PkgState; buffer: number; acc: number; rate: number; good: number; rejW: number; rejM: number; total: number; cases: number; lastW: number;
  seal: number; consec: number; plannedS: number; runS: number; sTotal: number; sGood: number; A?: number; P?: number; Q?: number; OEE?: number;
}
interface Day { loads: number[]; rejects: number[]; received: number; milkToVats: number; cheese: number; whey: number; batches: number; milkKg: number }

const WHEY_CAP_L = 200000;
const MILK_DENSITY = 1.032;
const STEP_S = 2;                       /* simulated seconds per integration step */
const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));
const lag = (x: number, target: number, dt: number, tau: number) => x + (target - x) * (1 - Math.exp(-dt / Math.max(0.001, tau)));
const r1 = (x: number) => Math.round(x * 10) / 10, r2 = (x: number) => Math.round(x * 100) / 100, r3 = (x: number) => Math.round(x * 1000) / 1000;

export class CheesePlant {
  sim: Sim;
  tickMs: number;
  rng: Rng;
  lastWritten: Map<string, Value>;
  epochMs: number;
  timer: Repeating | null;
  /* the machines that count have a process clock of their own (core irregular.ts) */
  pace!: { mill: Pace; packer: Pace };
  vatRng: Rng;
  vatK: number[] = [];                /* per vat: how long this batch's steps take, against the recipe */
  onValues: (batch: ValueChange[]) => void;
  onReload: (e: { op?: string } | null | undefined) => void;
  /* set by init() */
  t!: number;
  dayKey!: string;
  shift!: number;
  day!: Day;
  fillsEnabled!: boolean;
  holdReq!: Set<number>;
  autoFaults!: Map<string, number>;
  cw3xUntil!: number | null;
  lastMetalT!: number;
  waiting!: number;
  nextArrival!: number;
  bays!: Bay[];
  silos!: Silo[];
  htst!: Htst;
  vats!: Vat[];
  whey!: number;
  yieldLast!: number;
  yieldAvgSum!: number;
  ched!: Ched;
  mozz!: Mozz;
  brine!: Brine;
  rooms!: Room[];
  shipAcc!: number;
  pkg!: Pkg;
  /* set as the plant runs */
  active!: Set<string>;
  lastSimT: number | undefined;
  estop!: boolean;
  activity!: number;
  feed: number | undefined;

  constructor(sim: Sim, { tickMs = 250 }: { tickMs?: number } = {}) {
    this.sim = sim;
    this.tickMs = tickMs;
    this.rng = sim.rng.fork('cheese-plant');
    this.vatRng = sim.rng.fork('cheese-vats');
    this.lastWritten = new Map();
    this.epochMs = Date.now() - sim.simT * 1000;
    this.timer = null;
    this.init();

    this.onValues = batch => {
      for (const v of batch) {
        if (!v.source || v.source === 'model' || !v.id.startsWith('HMI_')) { continue; }
        if (v.value === false || v.value === 0) { continue; }
        this.command(v.id, v.value, v.source);
      }
    };
    this.onReload = e => { if (e?.op === 'reload') { this.lastWritten.clear(); } };
    sim.on('values', this.onValues);
    sim.on('structure', this.onReload);
    this.publish();
  }

  get cfg(): CheeseConfig { return cheeseConfigOf(this.sim.cfg.settings); }

  recipeOf(i: number): Recipe & { name: string } { const c = this.cfg; const name = c.vatRecipes[i] || 'CHEDDAR-MILD'; return { name, ...(c.recipes[name] || DEFAULTS.recipes['CHEDDAR-MILD']) }; }

  /* ── initial plant: mid-shift, vats staggered through the make ── */
  init() {
    const rng = this.rng;
    this.t = this.sim.simT;
    this.dayKey = this.dateKey();
    this.shift = this.shiftOf();
    this.day = { loads: [0, 0], rejects: [0, 0], received: 0, milkToVats: 0, cheese: 0, whey: 0, batches: 0, milkKg: 0 };
    this.fillsEnabled = true;
    this.holdReq = new Set();
    this.autoFaults = new Map();        /* alarm id -> sim time it auto-clears (random equipment faults) */
    this.cw3xUntil = null;              /* checkweigher fault latched until */
    this.lastMetalT = -1e9;
    this.waiting = 0;
    this.nextArrival = this.t + rng.exp(this.cfg.tankerIntervalMin * 60) * 0.3;
    this.bays = [0, 1].map((): Bay => ({ state: 'Idle', since: 0, tanker: '', target: 0, recv: 0, temp: 4.0, abx: 0, flow: 0, silo: -1 }));
    const cap = this.cfg.siloCapacityL;
    this.silos = [0.6, 0.45, 0.74, 0.26].map((f, i) => ({ vol: cap * f, temp: 3.6 + 0.15 * i }));
    this.htst = { state: 'Standby', since: 0, hold: 73.0, hw: 75.0, flow: 0, diverts: 0, past: 0, runH: 3.2, dest: 0, cipReq: false, dp: 35, coolOut: 31, regenOut: 65, rawIn: 3.8 };
    this.pace = { mill: this.sim.pace('mill', 'machine'), packer: this.sim.pace('packer', 'packaging') };
    this.vats = this.cfg.vatRecipes.map((): Vat => ({ phase: 'Idle', since: 0, heldFrom: null, batch: '', recipe: '', vol: 0, temp: 20, sp: 0, pH: 7.0, rpm: 0, firm: 0, count: 0, yieldPct: 0, lotKg: 0, milkL: 0, slowAlarm: false }));
    const start: Array<[VatPhase, number, number]> = [['Stirring', 1200, 169], ['Cooking', 900, 129], ['Cutting', 300, 104], ['Setting', 900, 84], ['Ripening', 1500, 49]];
    this.vats.forEach((_, i) => { const s = start[i]; if (s) { this.seedVat(i, ...s); } });
    this.whey = 0.35 * WHEY_CAP_L;
    this.yieldLast = 10.18; this.yieldAvgSum = 0;
    this.ched = { lots: [{ id: this.batchId('CH', 0, 300), kg: 1860, age: 5600, ph0: 6.2 }, { id: this.batchId('CH', 1, 240), kg: 1875, age: 2200, ph0: 6.2 }], accKg: 0, saltUsed: 0, blocks: 0, blockW: 18.3, rate: 0, millpH: 5.45, state: 'Cheddaring' };
    this.mozz = { lots: [], state: 'Empty', water: 72, exit: 25, loafAcc: 0, loafRate: 0, pH: 0, lastLot: '' };
    this.brine = { salt: 21.0, temp: 10.0, level: 82, pH: 5.15, dosing: false, queue: [1, 2, 3, 4, 5, 6, 7].map(h => ({ n: 230, outAt: this.t + h * 3600 - 1800 })), out: 0 };
    this.rooms = ([[14200, 9.0], [22800, 64.0], [18500, 182.0]] as const).map(([inv, age], i): Room => ({ inv, age, temp: i === 2 ? 10.0 : 8.0, rh: 86, co2: 1100, cap: 26000 }));
    this.shipAcc = 0;
    this.pkg = { state: 'Starved', buffer: 12, acc: 0, rate: 0, good: 0, rejW: 0, rejM: 0, total: 0, cases: 0, lastW: 18.26, seal: 165, consec: 0,
      plannedS: 1800, runS: 1400, sTotal: 128, sGood: 127 };
  }

  /* a vat already `elapsed` s into a phase, its fill started `filledMin` minutes ago */
  seedVat(i: number, phase: VatPhase, elapsed: number, filledMin: number) {
    const r = this.recipeOf(i);
    const v = this.vats[i]!;
    v.phase = phase; v.since = elapsed; v.recipe = r.name; v.vol = r.fillL; v.milkL = r.fillL; v.count = 1;
    v.batch = this.batchId(r.prefix, i, filledMin);
    const pHs: Partial<Record<VatPhase, number>> = { Ripening: r.milkpH - (r.milkpH - r.ripenpH) * elapsed / (r.ripenMin * 60), Setting: r.ripenpH - 0.04, Cutting: r.cutpH + 0.01, Cooking: r.cutpH - 0.08, Stirring: r.drainpH + 0.07 };
    v.pH = pHs[phase] ?? r.milkpH;
    v.temp = phase === 'Stirring' ? r.cookTemp : (phase === 'Cooking' ? r.setTemp + (r.cookTemp - r.setTemp) * 0.4 : r.setTemp);
    v.sp = v.temp;
    v.firm = phase === 'Cutting' ? 90 : (phase === 'Setting' ? 50 : 0);
  }

  /* ── ids and clocks ── */
  dateOf(t = this.t) { return new Date(this.epochMs + t * 1000); }
  dateKey(t = this.t) { return this.dateOf(t).toISOString().slice(0, 10); }
  shiftOf(t = this.t) { const h = this.dateOf(t).getUTCHours(); return h >= 6 && h < 14 ? 1 : (h >= 14 && h < 22 ? 2 : 3); }
  /* ids carry the unit and the start time (yymmdd, hhmm), not a counter: a restart must not give a lot a used id */
  lotId(prefix: string, unit: string, t = this.t) { const d = this.dateOf(t).toISOString().replace(/\D/g, ''); return `${prefix}-${d.slice(2, 8)}-${unit}-${d.slice(8, 12)}`; }
  batchId(prefix: string, vatIndex: number, minutesAgo = 0) { return this.lotId(prefix, `V${vatIndex + 1}`, this.t - minutesAgo * 60); }

  /* ── alarms ── */
  refreshActive() { this.active = new Set(this.sim.alarms.list().filter(a => a.kind === 'catalog' && a.active).map(a => a.id)); }
  on(id: string) { return this.active.has(id); }
  raise(id: string) { if (!this.active.has(id) && this.sim.cfg.alarms.some(a => a.id === id)) { try { this.sim.raiseAlarm(id); this.active.add(id); } catch { /* removed from catalog */ } } }
  clear(id: string) { if (this.active.has(id)) { this.sim.clearAlarm(id); this.active.delete(id); } }
  knob(id: string, d: Value): Value { const v = this.sim.get(id); return v ? v.value : d; }
  /* a setpoint inside its tag's range, whatever was written: the equations below are only stable there */
  sp(id: string, d: number): number {
    const v = this.sim.get(id);
    if (!v || !Number.isFinite(+v.value)) { return d; }
    return clamp(+v.value, Number(v.tag.range?.min ?? -Infinity), Number(v.tag.range?.max ?? Infinity));
  }

  /* ── HMI commands ── */
  command(id: string, value: Value, source: string) {
    const s = this.sim;
    this.refreshActive();
    let reset = true;
    switch (id) {
      case 'HMI_StartFills': this.fillsEnabled = true; break;
      case 'HMI_StopFills': this.fillsEnabled = false; break;
      case 'HMI_AckAll': s.ackAllAlarms(); break;
      case 'HMI_HTST_CIP': this.htst.cipReq = true; break;
      case 'HMI_FaultReset':
        for (const a of s.alarms.list()) {
          if (a.kind === 'catalog' && a.active && !['safety', 'majorFault', 'minorFault', 'foodSafety'].includes(a.category as string) && !this.processAsserted(a.id)) { s.clearAlarm(a.id); this.autoFaults.delete(a.id); }
        }
        this.cw3xUntil = null; this.pkg.consec = 0;
        s.ackAllAlarms();
        break;
      case 'HMI_VatHold': { const vat = decodeVatNumber(value, this.vats.length); if (vat.ok) { this.holdReq.add(vat.value); } break; }
      case 'HMI_VatResume': { const vat = decodeVatNumber(value, this.vats.length); if (vat.ok) { this.holdReq.delete(vat.value); } break; }
      default: reset = false;
    }
    if (!reset) { return; }
    s.log.add({ dir: 'info', summary: `CHEESE_PLANT: ${id} = ${value} (${source})` });
    setImmediate(() => { try { s.write(id, typeof value === 'boolean' ? false : 0, 'model'); } catch { /* tag removed */ } });
  }

  /* conditions the logic itself keeps asserting (a reset cannot clear them) */
  processAsserted(id: string) {
    if (id === 'SILO_LOW') { return this.silos.every(x => x.vol < 2000); }
    if (id === 'VAT_SLOW_ACID') { return this.vats.some(v => v.slowAlarm); }
    if (id === 'PKG_METAL_REJECT') { return !!this.knob('SIM_MetalContam', false); }
    return false;
  }

  /* ── clock ── */
  start() { this.lastSimT = this.sim.simT; this.timer = this.sim.every(this.tickMs, () => { try { this.tick(); } catch (e) { this.sim.log.add({ dir: 'error', summary: 'cheese plant logic: ' + (e as Error).message }); } }); return this; }
  stop() { this.timer?.stop(); this.timer = null; this.sim.off('values', this.onValues); this.sim.off('structure', this.onReload); }

  tick() {
    const now = this.sim.simT;
    let dt = now - (this.lastSimT ?? now);
    this.lastSimT = now;
    if (!this.sim.isRunning() || dt <= 0) { return; }
    dt = Math.min(dt, 4 * 3600);
    this.refreshActive();
    while (dt > 1e-9) { const h = Math.min(STEP_S, dt); this.step(h); dt -= h; }
    this.publish();
  }

  step(dt: number) {
    this.t += dt;
    const dk = this.dateKey();
    if (dk !== this.dayKey) { this.dayKey = dk; this.day = { loads: [0, 0], rejects: [0, 0], received: 0, milkToVats: 0, cheese: 0, whey: 0, batches: 0, milkKg: 0 }; }
    const sh = this.shiftOf();
    if (sh !== this.shift) { this.shift = sh; Object.assign(this.pkg, { plannedS: 0, runS: 0, sTotal: 0, sGood: 0 }); }
    this.estop = this.on('ESTOP');
    this.activity = clamp(+this.knob('SIM_CultureActivity', 1) || 1, 0.1, 1.5);
    this.equipmentFaults(dt);
    this.reception(dt);
    this.schedule();
    this.pasteurizer(dt);
    this.vatsStep(dt);
    this.cheddaring(dt);
    this.mozzarella(dt);
    this.ripening(dt);
    this.packaging(dt);
    const out = this.whey > 0.15 * WHEY_CAP_L ? Math.min(this.whey, 30000 * dt / 3600) : 0;
    this.whey -= out;
  }

  /* ── random equipment faults (MTBF), auto-repaired ── */
  equipmentFaults(dt: number) {
    const c = this.cfg;
    for (const [id, at] of [...this.autoFaults]) { if (this.t >= at) { this.autoFaults.delete(id); this.clear(id); } }
    if (!c.equipmentFaults) { return; }
    for (const [kind, mtbfH] of Object.entries(c.faultMtbfH)) {
      if (!(+mtbfH > 0)) { continue; }
      const ids = kind === 'VAT_AGITATOR' ? this.vats.map((_, i) => `VAT${i + 1}_AGITATOR`) : [kind];
      for (const id of ids) {
        if (this.on(id) || !this.rng.chance(dt / (mtbfH * 3600))) { continue; }
        this.raise(id);
        if (this.on(id)) { this.autoFaults.set(id, this.t + this.rng.uniform(8, 25) * 60); this.sim.log.add({ dir: 'info', summary: `CHEESE_PLANT: random equipment fault ${id}` }); }
      }
    }
  }

  /* ── milk reception: tankers, beta-lactam test, unloading into silos ── */
  reception(dt: number) {
    const c = this.cfg, rng = this.rng;
    if (this.t >= this.nextArrival) { this.waiting = Math.min(this.waiting + 1, 9); this.nextArrival = this.t + rng.exp(c.tankerIntervalMin * 60); }
    const cap = c.siloCapacityL;
    this.bays.forEach((b, i) => {
      b.since += dt;
      const go = (s: BayState) => { b.state = s; b.since = 0; };
      switch (b.state) {
        case 'Idle':
          b.flow = 0;
          if (this.waiting > 0) {
            this.waiting -= 1;
            b.tanker = this.lotId('TK', `B${i + 1}`);
            b.target = rng.uniform(c.tankerVolumeL.min, c.tankerVolumeL.max);
            b.recv = 0; b.abx = 0;
            b.temp = rng.chance(0.03) ? rng.uniform(7.2, 9.0) : clamp(4.0 + 0.8 * rng.normal(), 1.5, 6.8);
            go('Sampling');
          }
          break;
        case 'Sampling':
          if (b.since >= c.sampleMin * 60) {
            const forced = !!this.knob('SIM_NextLoadPositive', false);
            if (forced) { try { this.sim.write('SIM_NextLoadPositive', false, 'model'); } catch { /* */ } }
            if (forced || rng.chance(0.003)) { b.abx = 2; this.day.rejects[i]! += 1; this.raise('RCV_ANTIBIOTIC_POS'); go('Rejected'); }
            else if (b.temp > 10) { b.abx = 1; this.day.rejects[i]! += 1; go('Rejected'); }
            else { b.abx = 1; go('Unloading'); }
          }
          break;
        case 'Waiting':
        case 'Unloading': {
          const feed = this.feedSilo();
          const cand = this.silos.map((s, k) => ({ s, k })).filter(x => x.s.vol < cap * 0.97).sort((a, z) => Number(a.k === feed) - Number(z.k === feed) || a.s.vol - z.s.vol);
          if (!cand.length) { b.flow = 0; b.silo = -1; if (b.state !== 'Waiting') { go('Waiting'); } break; }
          if (b.state === 'Waiting') { go('Unloading'); }
          if (b.silo < 0 || this.silos[b.silo]!.vol >= cap * 0.97) { b.silo = cand[0]!.k; }
          const pumpOk = !(i === 0 && this.on('RCV_PUMP_FAULT'));
          b.flow = pumpOk ? lag(b.flow, c.unloadLpm * (1 + 0.02 * rng.normal()), dt, 15) : 0;
          const s = this.silos[b.silo]!;
          const dv = Math.min(b.flow * dt / 60, b.target - b.recv, cap - s.vol);
          if (dv > 0) { s.temp = (s.temp * s.vol + b.temp * dv) / (s.vol + dv); s.vol += dv; b.recv += dv; }
          if (b.recv >= b.target - 0.5) { this.day.loads[i]! += 1; this.day.received += b.recv; b.flow = 0; b.silo = -1; go('Rinse'); }
          break;
        }
        case 'Rinse': if (b.since >= c.rinseMin * 60) { go('Idle'); } break;
        case 'Rejected':
          b.flow = 0;
          if (b.since >= 600) { if (!this.bays.some(x => x !== b && x.state === 'Rejected')) { this.clear('RCV_ANTIBIOTIC_POS'); } go('Idle'); }
          break;
      }
    });
    for (const s of this.silos) { s.temp = lag(s.temp, 3.6, dt, 6 * 3600); }
  }

  feedSilo() {
    const recv = new Set(this.bays.filter(b => b.state === 'Unloading').map(b => b.silo));
    const ok = this.silos.map((s, k) => ({ s, k })).filter(x => x.s.vol > 2000);
    if (!ok.length) { return -1; }
    ok.sort((a, z) => (Number(recv.has(a.k)) - Number(recv.has(z.k))) || z.s.vol - a.s.vol);
    if (this.feed !== undefined && this.feed >= 0 && this.silos[this.feed]!.vol > 2000) { return this.feed; }
    return ok[0]!.k;
  }

  /* ── vat scheduler: one vat fills at a time from the HTST ── */
  schedule() {
    const h = this.htst;
    if (h.dest || !this.fillsEnabled || this.estop || h.state === 'CIP' || h.state === 'Stopped' || h.cipReq || h.runH >= this.cfg.htstCipAfterH) { return; }
    if (this.feedSilo() < 0) { return; }
    let best = -1;
    this.vats.forEach((v, i) => { if (v.phase === 'Idle' && !this.holdReq.has(i) && !this.on(`VAT${i + 1}_AGITATOR`) && (best < 0 || v.since > this.vats[best]!.since)) { best = i; } });
    if (best < 0) { return; }
    const v = this.vats[best]!, r = this.recipeOf(best);
    this.vatK[best] = varied(this.vatRng, 1, this.sim.irregularity(), 0.06);   /* the culture decides the pace: a few percent from batch to batch */
    v.phase = 'Filling'; v.since = 0; v.recipe = r.name; v.batch = this.batchId(r.prefix, best); v.vol = 0; v.milkL = 0; v.count += 1; v.pH = r.milkpH; v.firm = 0; v.slowAlarm = false;
    h.dest = best + 1;
    this.sim.log.add({ dir: 'info', summary: `CHEESE_PLANT: Vat ${best + 1} filling, batch ${v.batch} (${r.name})` });
  }

  /* ── HTST pasteurizer ── */
  pasteurizer(dt: number) {
    const c = this.cfg, h = this.htst, rng = this.rng;
    h.since += dt;
    const go = (s: HtstState) => { if (h.state !== s) { h.state = s; h.since = 0; } };
    const cutIn = 72.0;
    const holdSP = this.sp('HTST_HoldTempSP', 73.0);
    const flowSP = clamp(this.sp('HTST_FlowSP', 45000), 0, 45000);
    const steam = this.on('HTST_STEAM_FAULT');
    const booster = this.on('HTST_BOOSTER_FAULT');
    this.feed = this.feedSilo();
    const feed = this.feed;
    const dest = h.dest ? this.vats[h.dest - 1] : null;
    if (dest && dest.phase !== 'Filling' && !(dest.phase === 'Held' && dest.heldFrom === 'Filling')) { h.dest = 0; }
    const demand = !!h.dest && feed >= 0 && dest?.phase === 'Filling';

    if (this.estop) { go('Stopped'); }
    switch (h.state) {
      case 'Stopped': if (!this.estop) { go('Standby'); } break;
      case 'CIP': if (h.since >= c.htstCipMin * 60) { h.runH = 0; h.cipReq = false; go('Standby'); } break;
      case 'Standby':
        if (!h.dest && (h.cipReq || h.runH >= c.htstCipAfterH)) { go('CIP'); break; }
        if (demand) { go('Startup'); }
        break;
      case 'Startup':
        if (!demand) { go('Standby'); break; }
        if (h.since >= 60) { if (h.hold >= cutIn && h.dp > 14) { go('Forward flow'); } else { h.diverts += 1; go('Diverted'); } }
        break;
      case 'Forward flow':
        if (!demand) { go('Standby'); break; }
        if (h.hold < cutIn || h.dp <= 14) { h.diverts += 1; go('Diverted'); }
        break;
      case 'Diverted':
        if (!demand) { go('Standby'); break; }
        if (h.hold >= cutIn + 0.2 && h.dp > 14 && h.since >= 30) { go('Forward flow'); }
        break;
    }

    const hwTarget = h.state === 'Stopped' ? 25 : (h.state === 'CIP' ? 82 : (steam ? 68 : holdSP + 2.0));
    h.hw = lag(h.hw, hwTarget, dt, steam || h.state === 'Stopped' ? 240 : 60);
    h.hold = lag(h.hold, h.hw - 2.0, dt, 25);
    const running = ['Startup', 'Forward flow', 'Diverted'].includes(h.state);
    h.flow = lag(h.flow, running ? flowSP : (h.state === 'CIP' ? 30000 : 0), dt, 10);
    if (h.flow < 50) { h.flow = 0; }
    h.dp = lag(h.dp, h.state === 'Stopped' ? 0 : (booster ? 6 : (running ? 35 : 30) + 1.5 * rng.normal()), dt, 8);
    h.rawIn = feed >= 0 ? this.silos[feed]!.temp : h.rawIn;
    h.regenOut = running ? h.rawIn + 0.9 * (h.hold - h.rawIn) : lag(h.regenOut, h.hold - 5, dt, 120);
    const setT = dest ? this.recipeOf(h.dest - 1).setTemp : 31;
    h.coolOut = lag(h.coolOut, running ? setT : 25, dt, 30);
    if (!['Stopped', 'CIP'].includes(h.state)) { h.runH += dt / 3600; }

    if (h.state === 'Diverted') { this.raise('HTST_DIVERT'); } else { this.clear('HTST_DIVERT'); }
    const empty = this.silos.every(s => s.vol < 2000);
    if (empty) { this.raise('SILO_LOW'); } else { this.clear('SILO_LOW'); }

    /* forward flow: raw silo → vat */
    h.delivered = 0;
    if (h.state === 'Forward flow' && dest && feed >= 0) {
      const s = this.silos[feed]!;
      const dv = Math.min(h.flow * dt / 3600, s.vol, this.recipeOf(h.dest - 1).fillL - dest.vol);
      s.vol -= dv; h.past += dv; h.delivered = dv;
    }
  }

  /* ── cheese vats: one batch state machine each ── */
  vatsStep(dt: number) {
    const h = this.htst;
    let slowAny = false;
    this.vats.forEach((v, i) => {
      const r = this.recipeOf(i);
      const S = (k: 'ripenMin' | 'setMin' | 'cutMin' | 'cookMin' | 'stirMin' | 'drainMin' | 'cipMin') => r[k] * 60 * (this.vatK[i] ?? 1);
      const holdNow = this.estop || this.on(`VAT${i + 1}_AGITATOR`) || this.holdReq.has(i);
      if (holdNow && !['Idle', 'CIP', 'Held'].includes(v.phase)) { v.heldFrom = v.phase; v.heldSince = v.since; v.phase = 'Held'; v.since = 0; }
      if (!holdNow && v.phase === 'Held') { v.phase = v.heldFrom || 'Idle'; v.since = v.heldSince || 0; v.heldFrom = null; }
      v.since += dt;
      const phase = v.phase === 'Held' ? v.heldFrom : v.phase;
      const go = (p: VatPhase) => { v.phase = p; v.since = 0; };

      /* acid development: a nominal rate per make stage, scaled by culture activity, floored */
      const stages: Partial<Record<VatPhase, [number, number, number]>> = { Ripening: [r.milkpH, r.ripenpH, S('ripenMin')], Setting: [r.ripenpH, r.cutpH, S('setMin') + S('cutMin')], Cutting: [r.ripenpH, r.cutpH, S('setMin') + S('cutMin')],
        Cooking: [r.cutpH, r.drainpH, S('cookMin') + S('stirMin')], Stirring: [r.cutpH, r.drainpH, S('cookMin') + S('stirMin')], Draining: [r.cutpH, r.drainpH, S('cookMin') + S('stirMin')] };
      const stage = phase ? stages[phase] : undefined;
      if (stage) {
        const [from, to, dur] = stage;
        const floor = phase === 'Stirring' || phase === 'Draining' ? to - 0.08 : to;
        v.pH = Math.max(floor, v.pH - (from - to) / dur * this.activity * dt);
      }

      if (v.phase === 'Held') {
        v.rpm = 0;
        v.temp = lag(v.temp, v.sp, dt, 300);
        return;
      }
      switch (v.phase) {
        case 'Idle':
          v.sp = 0; v.rpm = 0; v.firm = 0; v.vol = 0; v.pH = 7.0;
          v.temp = lag(v.temp, 20, dt, 1800);
          break;
        case 'Filling': {
          const dv = h.dest === i + 1 ? h.delivered || 0 : 0;
          if (dv > 0) { v.temp = v.vol > 1 ? (v.temp * v.vol + h.coolOut * dv) / (v.vol + dv) : h.coolOut; v.vol += dv; v.milkL += dv; }
          v.sp = r.setTemp; v.pH = r.milkpH; v.rpm = v.vol > 2000 ? 4 : 0;
          if (v.vol >= r.fillL - 0.5) { h.dest = 0; this.day.milkToVats += v.milkL; go('Ripening'); }
          break;
        }
        case 'Ripening':
          v.sp = r.setTemp; v.rpm = 6; v.temp = lag(v.temp, v.sp, dt, 150);
          if (v.since >= S('ripenMin')) { go('Setting'); }
          break;
        case 'Setting':
          v.sp = r.setTemp; v.rpm = v.since < 120 ? 6 : 0; v.temp = lag(v.temp, v.sp, dt, 300);
          v.firm = 100 / (1 + Math.exp(-10 * (v.since / S('setMin') - 0.55)));
          if (v.since >= S('setMin')) { go('Cutting'); }
          break;
        case 'Cutting': {
          const f = v.since / S('cutMin');
          v.sp = r.setTemp; v.rpm = 2 + 4 * clamp(f, 0, 1); v.firm = Math.max(0, 100 * (1 - f * 1.2)); v.temp = lag(v.temp, v.sp, dt, 300);
          if (v.since >= S('cutMin')) { v.firm = 0; go('Cooking'); }
          break;
        }
        case 'Cooking':
          v.sp = r.setTemp + (r.cookTemp - r.setTemp) * clamp(v.since / (S('cookMin') * 0.85), 0, 1);
          v.rpm = 9; v.temp = lag(v.temp, v.sp, dt, 150);
          if (v.since >= S('cookMin')) { go('Stirring'); }
          break;
        case 'Stirring':
          v.sp = r.cookTemp; v.rpm = 11; v.temp = lag(v.temp, v.sp, dt, 150);
          v.slowAlarm = v.since > S('stirMin') + 20 * 60 && v.pH > r.drainpH + 0.01;
          if ((v.since >= S('stirMin') && v.pH <= r.drainpH + 0.01) || v.since >= S('stirMin') * 4) {
            v.slowAlarm = false;
            const milkKg = v.milkL * MILK_DENSITY;
            v.yieldPct = r.yieldPct + 0.12 * this.rng.normal() - (this.activity < 0.8 ? 0.25 : 0);
            v.lotKg = milkKg * v.yieldPct / 100;
            v.lotMilkKg = milkKg;
            go('Draining');
          }
          break;
        case 'Draining': {
          v.rpm = 8; v.sp = r.cookTemp; v.temp = lag(v.temp, v.sp, dt, 300);
          const drop = Math.min(v.vol, r.fillL * dt / S('drainMin'));
          v.vol -= drop;
          const wheyFrac = 1 - v.yieldPct / 100;
          this.whey = Math.min(WHEY_CAP_L, this.whey + drop * wheyFrac);
          this.day.whey += drop * wheyFrac;
          if (v.since >= S('drainMin') || v.vol <= 0.5) {
            v.vol = 0;
            const lot: Lot = { id: v.batch, kg: v.lotKg, age: 0, ph0: v.pH };
            if (r.product === 'mozzarella') { this.mozz.lots.push(lot); } else { this.ched.lots.push(lot); }
            this.yieldLast = v.yieldPct;
            this.day.cheese += v.lotKg; this.day.milkKg += v.lotMilkKg || 0; this.day.batches += 1;
            go('CIP');
          }
          break;
        }
        case 'CIP':
          v.rpm = 0; v.sp = 50; v.pH = 7.0; v.vol = 0; v.temp = lag(v.temp, 50, dt, 90);
          if (v.since >= S('cipMin')) { go('Idle'); }
          break;
      }
      if (v.slowAlarm) { slowAny = true; }
    });
    if (slowAny) { this.raise('VAT_SLOW_ACID'); } else { this.clear('VAT_SLOW_ACID'); }
  }

  /* ── cheddaring belt, mill, salting, block former ── */
  cheddaring(dt: number) {
    const c = this.cfg, ch = this.ched, rng = this.rng;
    const tau = c.cheddaringTauS;
    const millpH = this.recipeOf(0).millpH ?? 5.40;
    for (const l of ch.lots) { l.age += dt; l.pH = 5.15 + (l.ph0 - 5.15) * Math.exp(-l.age * this.activity / tau); }
    const front = ch.lots[0];
    if (front) { ch.millpH = front.pH!; }
    const faulted = this.estop || this.on('CHED_MILL_JAM') || this.on('SALT_FEED_FAULT') || this.on('BLOCKFORMER_VAC');
    ch.rate = 0;
    if (faulted) { ch.state = 'Faulted'; }
    else if (front && front.pH! <= millpH) {
      ch.state = 'Milling';
      ch.rate = c.millCapacityKgph * (1 + 0.02 * rng.normal()) * this.pace.mill.share(dt);
      const dkg = Math.min(front.kg, ch.rate * dt / 3600);
      front.kg -= dkg;
      if (front.kg <= 0.01) { ch.lots.shift(); }
      const salt = dkg * this.sp('Ched_SaltPct', 2.6) / 100;
      ch.saltUsed += salt;
      ch.accKg += dkg * 0.96 + salt * 0.55;      /* press whey out, about half the salt retained */
      while (ch.accKg >= c.blockKg) { ch.accKg -= c.blockKg; ch.blocks += 1; this.pkg.buffer += 1; ch.blockW = c.blockKg + 0.03 * rng.normal(); }
    } else { ch.state = ch.lots.length ? 'Cheddaring' : 'Empty'; }
  }

  /* ── mozzarella: acidify, cook-stretch, mold, brine ── */
  mozzarella(dt: number) {
    const z = this.mozz, b = this.brine, rng = this.rng;
    const r = this.cfg.recipes['MOZZ-LMPS'] || DEFAULTS.recipes['MOZZ-LMPS'];
    for (const l of z.lots) { l.age += dt; l.pH = 5.05 + (l.ph0 - 5.05) * Math.exp(-l.age * this.activity / 3728); }
    const front = z.lots[0];
    if (front) { z.pH = front.pH!; z.lastLot = front.id; }
    z.loafRate = 0;
    let loaves = 0;
    if (this.estop || this.on('STRETCHER_FAULT')) { z.state = 'Faulted'; }
    else if (front && front.pH! <= (r.stretchpH ?? 5.25)) {
      z.state = 'Stretching';
      const dkg = Math.min(front.kg, 2500 * dt / 3600);
      front.kg -= dkg;
      if (front.kg <= 0.01) { z.lots.shift(); }
      z.loafAcc += dkg * 0.97 / 2.72;
      loaves = Math.floor(z.loafAcc); z.loafAcc -= loaves;
      z.loafRate = 2500 * 0.97 / 2.72 / 60;
    } else { z.state = z.lots.length ? 'Acidifying' : 'Empty'; }
    z.water = lag(z.water, z.state === 'Stretching' ? 75 : 72, dt, 120);
    z.exit = lag(z.exit, z.state === 'Stretching' ? 60 : 25, dt, 90);
    if (loaves > 0) { b.queue.push({ n: loaves, outAt: this.t + 8 * 3600 }); b.temp += 0.0003 * loaves; b.salt -= 0.0001 * loaves; }
    while (b.queue.length && b.queue[0]!.outAt <= this.t) { b.out += b.queue.shift()!.n; }
    const saltSP = this.sp('Brine_SaltSP', 21);
    if (b.salt < saltSP - 0.4) { b.dosing = true; }
    if (b.salt >= saltSP + 0.2) { b.dosing = false; }
    b.salt += (b.dosing ? 0.8 : 0) * dt / 3600 - 0.01 * dt / 3600;
    const chiller = !this.on('BRINE_CHILLER_TRIP');
    b.chiller = chiller;
    b.temp = chiller ? lag(b.temp, this.sp('Brine_TempSP', 10), dt, 1800) : lag(b.temp, 18, dt, 5200);
    b.pH = clamp(b.pH + 0.0005 * rng.normal() * Math.sqrt(dt), 5.0, 5.3);
    b.level = clamp(b.level + 0.01 * rng.normal() * Math.sqrt(dt), 78, 86);
  }

  /* ── ripening rooms: blocks into the youngest, the oldest shipped ── */
  ripening(dt: number) {
    const rng = this.rng;
    this.rooms.forEach((m, i) => {
      m.age = m.inv > 0 ? m.age + dt / 86400 : 0;
      const refrig = !(i === 1 && this.on('RIPEN_REFRIG_FAULT'));
      m.refrig = refrig;
      m.temp = refrig ? lag(m.temp, this.sp(`Room${i + 1}_TempSP`, i === 2 ? 10 : 8), dt, 1800) : lag(m.temp, 18, dt, 5200);
      m.rh = clamp(m.rh + (86 - m.rh) * 0.001 * dt + 0.05 * rng.normal() * Math.sqrt(dt) * 0.2, 80, 92);
      m.co2 = clamp(m.co2 + (1150 - m.co2) * 0.0005 * dt + 6 * rng.normal() * Math.sqrt(dt) * 0.2, 700, 2500);
    });
    /* shipBlocksPerH is the rate with every room full; shipping by the stock keeps it steady at any production rate */
    const fill = this.rooms.reduce((a, m) => a + m.inv, 0) / this.rooms.reduce((a, m) => a + m.cap, 0);
    this.shipAcc += this.cfg.shipBlocksPerH * fill * dt / 3600;
    const n = Math.floor(this.shipAcc);
    if (n > 0) {
      this.shipAcc -= n;
      const oldest = this.rooms.filter(m => m.inv > 0).sort((a, z) => z.age - a.age)[0];
      if (oldest) { oldest.inv = Math.max(0, oldest.inv - n); }
    }
  }

  receiveBlocks(n: number) {
    const room = this.rooms.filter(m => m.inv < m.cap).sort((a, z) => a.age - z.age)[0] || this.rooms[0]!;
    room.age = room.inv + n > 0 ? room.age * room.inv / (room.inv + n) : 0;
    room.inv += n;
  }

  /* ── packaging: vacuum packer → checkweigher → metal detector → case ── */
  packaging(dt: number) {
    const p = this.pkg, rng = this.rng, c = this.cfg;
    if (this.cw3xUntil !== null && this.t >= this.cw3xUntil) { this.cw3xUntil = null; p.consec = 0; this.clear('PKG_CHECKWEIGHER_3X'); }
    const metal = !!this.knob('SIM_MetalContam', false);
    if (!metal && this.t - this.lastMetalT > 120) { this.clear('PKG_METAL_REJECT'); }
    if (this.estop) { p.state = 'Stopped'; }
    else if (this.on('PKG_SEAL_FAULT') || this.cw3xUntil !== null) { p.state = 'Faulted'; }
    else { p.state = p.buffer > 0 ? 'Running' : 'Starved'; }
    p.plannedS += dt;
    p.rate = 0;
    if (p.state === 'Running') {
      p.runS += dt;
      p.rate = this.sp('Pkg_SpeedSP', 3.6) * (1 + 0.01 * rng.normal()) * this.pace.packer.share(dt);
      p.acc += p.rate * dt / 60;
      while (p.acc >= 1 && p.buffer > 0 && this.cw3xUntil === null) {
        p.acc -= 1; p.buffer -= 1; p.total += 1; p.sTotal += 1;
        const w = 18.25 + 0.045 * rng.normal();
        p.lastW = w;
        if (rng.chance(metal ? 0.08 : 0.0004)) { p.rejM += 1; this.lastMetalT = this.t; this.raise('PKG_METAL_REJECT'); continue; }
        if (w < 18.14 || w > 18.6) {
          p.rejW += 1; p.consec += 1;
          if (p.consec >= 3) { this.raise('PKG_CHECKWEIGHER_3X'); this.cw3xUntil = this.t + 180; }
          continue;
        }
        p.consec = 0; p.good += 1; p.sGood += 1; p.cases += 1;
        this.receiveBlocks(1);
      }
      if (p.buffer === 0) { p.acc = Math.min(p.acc, 1); }
    }
    p.seal = lag(p.seal, this.on('PKG_SEAL_FAULT') ? 120 : 165, dt, 60);
    const A = p.plannedS > 0 ? p.runS / p.plannedS : 0;
    const P = p.runS > 0 ? Math.min(1, p.sTotal / (p.runS / 60 * c.packIdealBpm)) : 0;
    const Q = p.sTotal > 0 ? p.sGood / p.sTotal : 1;
    p.A = 100 * A; p.P = 100 * P; p.Q = 100 * Q; p.OEE = 100 * A * P * Q;
  }

  /* ── outputs ── */
  write(id: string, value: Value) {
    if (Object.is(this.lastWritten.get(id), value)) { return; }
    if (!this.sim.tag(id)) { return; }
    this.lastWritten.set(id, value);
    try { this.sim.write(id, value, 'model'); } catch { /* type changed */ }
  }

  n(sigma: number) { return sigma * this.rng.normal(); }

  publish() {
    const W = (id: string, v: Value) => this.write(id, v);
    this.refreshActive();
    const cap = this.cfg.siloCapacityL;
    this.bays.forEach((b, i) => {
      const p = `Bay${i + 1}_`;
      W(p + 'State', BAY_STATES.indexOf(b.state)); W(p + 'StateText', b.state); W(p + 'TankerID', b.tanker);
      W(p + 'Flow', r1(b.flow)); W(p + 'LoadVolume', Math.round(b.recv)); W(p + 'MilkTemp', r2(b.temp));
      W(p + 'Antibiotic', b.abx); W(p + 'LoadsToday', this.day.loads[i]!); W(p + 'RejectsToday', this.day.rejects[i]!);
    });
    const recvSilos = new Set(this.bays.filter(b => b.state === 'Unloading').map(b => b.silo));
    this.silos.forEach((s, i) => {
      const p = `Silo${i + 1}_`;
      W(p + 'Level', r2(100 * s.vol / cap)); W(p + 'Volume', Math.round(s.vol)); W(p + 'Temp', r2(s.temp + this.n(0.02)));
      W(p + 'Agitator', s.vol > 0.05 * cap);
      W(p + 'Mode', (recvSilos.has(i) ? 1 : 0) + (this.feed === i && this.htst.state === 'Forward flow' ? 2 : 0));
    });
    W('Rcv_RawMilk', Math.round(this.silos.reduce((a, s) => a + s.vol, 0)));
    W('Rcv_Received', Math.round(this.day.received));
    W('Rcv_TankersWaiting', this.waiting);

    const h = this.htst;
    W('HTST_State', HTST_STATES.indexOf(h.state)); W('HTST_StateText', h.state);
    W('HTST_Flow', Math.round(h.flow)); W('HTST_HoldTemp', r2(h.hold + this.n(0.03))); W('HTST_CutInTemp', 72.0);
    const fsp = clamp(this.sp('HTST_FlowSP', 45000), 1000, 45000);
    W('HTST_HoldTime', r2(this.cfg.holdTubeL / (Math.max(h.flow, fsp, 1000) / 3600)));
    W('HTST_RawInTemp', r2(h.rawIn)); W('HTST_RegenOutTemp', r2(h.regenOut)); W('HTST_HotWaterTemp', r2(h.hw + this.n(0.05)));
    W('HTST_CoolOutTemp', r2(h.coolOut)); W('HTST_RegenDiffP', r1(h.dp)); W('HTST_FDVForward', h.state === 'Forward flow');
    W('HTST_DivertCount', h.diverts); W('HTST_Pasteurized_L', Math.round(h.past)); W('HTST_RunHours', r2(h.runH)); W('HTST_DestVat', h.dest);

    let active = 0;
    this.vats.forEach((v, i) => {
      const p = `Vat${i + 1}_`;
      if (!['Idle', 'CIP'].includes(v.phase)) { active += 1; }
      W(p + 'Phase', VAT_PHASES.indexOf(v.phase)); W(p + 'PhaseText', v.phase); W(p + 'BatchID', v.batch); W(p + 'Recipe', v.recipe);
      W(p + 'Volume', Math.round(v.vol)); W(p + 'Temp', r2(v.temp + this.n(0.02))); W(p + 'TempSP', r1(v.sp));
      W(p + 'pH', v.phase === 'Idle' || v.phase === 'CIP' ? 7.0 : r2(v.pH + this.n(0.004)));
      W(p + 'RPM', r1(v.rpm)); W(p + 'Firmness', r1(v.firm)); W(p + 'PhaseTime', r1(v.since / 60)); W(p + 'BatchCount', v.count); W(p + 'Held', v.phase === 'Held');
    });
    W('Vats_FillsEnabled', this.fillsEnabled); W('Vats_ActiveBatches', active); W('Vats_CultureActivity', r1(100 * this.activity));

    const ch = this.ched;
    const front = ch.lots[0];
    W('Ched_State', CHED_STATES.indexOf(ch.state)); W('Ched_StateText', ch.state); W('Ched_LotID', front ? front.id : '');
    W('Ched_CurdOnBelt', Math.round(ch.lots.reduce((a, l) => a + l.kg, 0))); W('Ched_MillpH', r2(ch.millpH));
    const last = ch.lots[ch.lots.length - 1];
    W('Ched_InfeedpH', last ? r2(last.pH ?? last.ph0) : 0); W('Ched_MillRate', Math.round(ch.rate));
    W('Ched_SaltRate', r1(ch.rate * this.sp('Ched_SaltPct', 2.6) / 100)); W('Ched_SaltUsed', r1(ch.saltUsed)); W('Ched_BlocksFormed', ch.blocks);
    W('Ched_BlockWeight', r2(ch.blockW)); W('Ched_TowerVacuum', r1((this.on('BLOCKFORMER_VAC') ? -35 : -80) + this.n(0.4)));

    const z = this.mozz, b = this.brine;
    W('Mozz_State', MOZZ_STATES.indexOf(z.state)); W('Mozz_StateText', z.state); W('Mozz_LotID', z.lots[0] ? z.lots[0].id : z.lastLot);
    W('Mozz_CurdKg', Math.round(z.lots.reduce((a, l) => a + l.kg, 0))); W('Mozz_pH', r2(z.pH)); W('Mozz_WaterTemp', r1(z.water)); W('Mozz_CurdExitTemp', r1(z.exit));
    W('Mozz_LoafRate', r1(z.loafRate));
    W('Brine_SaltPct', r2(b.salt)); W('Brine_Temp', r2(b.temp + this.n(0.02))); W('Brine_Level', r1(b.level)); W('Brine_pH', r2(b.pH));
    W('Brine_LoavesInBrine', b.queue.reduce((a, q) => a + q.n, 0)); W('Brine_LoavesOut', b.out); W('Brine_ChillerOn', b.chiller !== false); W('Brine_SaltDosing', b.dosing);

    this.rooms.forEach((m, i) => {
      const p = `Room${i + 1}_`;
      W(p + 'Temp', r2(m.temp + this.n(0.02))); W(p + 'RH', r1(m.rh)); W(p + 'CO2', Math.round(m.co2)); W(p + 'Inventory', m.inv);
      W(p + 'Capacity', m.cap); W(p + 'AvgAge', r1(m.age)); W(p + 'RefrigOn', m.refrig !== false);
    });

    const p = this.pkg;
    W('Pkg_State', PKG_STATES.indexOf(p.state)); W('Pkg_StateText', p.state); W('Pkg_Rate', r2(p.rate)); W('Pkg_InfeedBuffer', p.buffer);
    W('Pkg_GoodCount', p.good); W('Pkg_RejectWeight', p.rejW); W('Pkg_RejectMetal', p.rejM); W('Pkg_TotalCount', p.total);
    W('Pkg_LastWeight', r3(p.lastW)); W('Pkg_CaseCount', p.cases); W('Pkg_SealTemp', r1(p.seal + this.n(0.2)));
    W('Pkg_Availability', r2(p.A ?? 0)); W('Pkg_Performance', r2(p.P ?? 0)); W('Pkg_Quality', r2(p.Q ?? 100)); W('Pkg_OEE', r2(p.OEE ?? 0));
    W('Pkg_ShiftGood', p.sGood);

    W('Plant_YieldPct', r2(this.yieldLast)); W('Plant_YieldAvgPct', r2(this.day.milkKg > 0 ? 100 * this.day.cheese / this.day.milkKg : this.yieldLast));
    W('Plant_MilkToVats', Math.round(this.day.milkToVats)); W('Plant_CheeseMade', Math.round(this.day.cheese)); W('Plant_Whey', Math.round(this.day.whey));
    W('Plant_WheyTankLevel', r1(100 * this.whey / WHEY_CAP_L)); W('Plant_BatchesToday', this.day.batches); W('Plant_Shift', this.shift);
    W('Main_ScanTime', Math.round(4200 + this.n(250)));
    this.alarmSummary();
  }

  alarmSummary() {
    const defs = new Map(this.sim.cfg.alarms.map(d => [d.id, d]));
    const act = this.sim.alarms.list().filter(a => a.active);
    const numOf = (a: Alarm) => (a.kind === 'catalog' ? Number(defs.get(a.id)?.['numCode'] ?? (parseInt(String(a.code).replace(/\D/g, ''), 10) || 0)) : 10000 + (parseInt(String(a.code).replace(/\D/g, ''), 10) || 0));
    const top = [...act].sort((a, z) => z.severity - a.severity || a.activeAt - z.activeAt)[0];
    let w1 = 0, w2 = 0;
    for (const a of act) {
      if (a.kind !== 'catalog') { continue; }
      const bit = defs.get(a.id)?.['bit'] as number | undefined;
      if (bit !== undefined && Number.isInteger(bit) && bit >= 0 && bit < 32) { w1 |= 1 << bit; } else if (bit !== undefined && Number.isInteger(bit) && bit >= 32 && bit < 64) { w2 |= 1 << (bit - 32); }
    }
    this.write('Plant_AlarmCode', top ? numOf(top) : 0);
    this.write('Plant_AlarmText', top ? String(top.text).slice(0, 82) : 'No active alarms');
    this.write('Plant_AlarmCount', act.length);
    this.write('Plant_AlarmWord1', w1 | 0);
    this.write('Plant_AlarmWord2', w2 | 0);
  }

  view() {
    return { t: this.t, vats: this.vats.map(v => ({ phase: v.phase, batch: v.batch, pH: v.pH, temp: v.temp, vol: v.vol })), htst: { ...this.htst }, ched: { state: this.ched.state, lots: this.ched.lots.length, blocks: this.ched.blocks }, pkg: { ...this.pkg } };
  }
}
