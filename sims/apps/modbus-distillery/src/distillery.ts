/*
 * distillery.ts — ACME Distilling, Bardstown KY: a bourbon distillery behind one PLC.
 *
 * This is the core's device model (modelFactory): the engine ticks it on SIMULATED time (time
 * acceleration applies) and freezes it when the controller is stopped. The plant state
 * (Production / Standby) is the device state; every unit has its own state machine here:
 *
 *   mill + meal hopper ─► mash cooker (batch) ─► fermenters FV1..FV6 (batch) ─► beer well
 *   ─► beer still (column, continuous) ─► low wine tank ◄─ heads/tails (feints recycle)
 *   ─► doubler (pot, batch, with cuts) ─► hearts ─► spirit receiver ─► barrel filling station
 *   ─► rickhouse (barrels in bond, angel's share) ─► barrel dump ─► bottling line (OEE)
 *
 * Volumes and alcohol are carried as litres and litres of pure alcohol (LPA) through every
 * vessel, so ABV, proof and proof gallons stay coherent from the fermenter to the bottle.
 * Process numbers and their sources: PROTOCOL.md §2.
 *
 * Outputs are written with sim.write(id, v, 'model') at most every 250 ms (only changed values);
 * tags missing from a user-edited config are skipped. Setpoints (holding registers) and commands
 * (coils) are tags too: the model reads them every step, so Modbus clients, the UI and scenarios
 * all drive the plant the same way. Process upsets come in through catalog alarms (scenarios, the
 * UI, or the model's own random equipment faults) and through utility tags the model reads
 * (steam header pressure, cooling water temperature) so tag faults on those propagate.
 */

import type { DeviceModel, ModelConfig, Pace, Rng, Sim } from '@fuuz-sims/sdk';
import { settingsOf } from './schemas.ts';
import type { Settings } from './schemas.ts';

/* the settings and their defaults live in schemas.ts (validateSettings decodes them there) */
export { SETTINGS_DEFAULTS } from './schemas.ts';

export const COOK_STATES = ['Idle', 'Filling', 'Heating', 'Corn cook', 'Cool to rye', 'Rye rest', 'Cool to malt', 'Malt rest', 'Transfer'];
export const FV_STATES = ['Empty', 'Filling', 'Pitched', 'Fermenting', 'Complete', 'Dropping', 'CIP'];
export const BS_STATES = ['Stopped', 'Warming', 'Running', 'Tripped'];
export const DBL_STATES = ['Idle', 'Charging', 'Heating', 'Heads', 'Hearts', 'Tails', 'Discharge'];
export const DBL_CUT_TEXT = ['NO CUT', 'NO CUT', 'NO CUT', 'HEADS', 'HEARTS', 'TAILS', 'NO CUT'];
export const FILL_STATES = ['Idle', 'Filling', 'Bunging'];
export const BT_STATES = ['Stopped', 'Running', 'Starved', 'Faulted'];
export const PL_STATES = ['Stopped', 'Production', 'Standby', 'E-stop'];
export const MILL_STATES = ['Stopped', 'Running', 'Choked'];

const FV_COUNT = 6;
const L_PER_GAL = 3.785411784;
const PG_PER_LPA = 2 / L_PER_GAL;              /* proof gallons per litre of pure alcohol */
const YEAR_S = 365.25 * 86400;
const MIN = 60;
const HOPPER_KG = 15000, MILL_KGH = 15000, SR_CAP = 30000, LW_CAP = 20000, DUMP_CAP = 12000;

const num = (v: unknown, d = 0): number => (Number.isFinite(+(v as number)) && v !== '' && v !== null && v !== undefined && typeof v !== 'boolean' ? +(v as number) : d);
const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : (v > hi ? hi : v));
type Table = ReadonlyArray<readonly [number, number]>;
/* a tank takes only what fits; the alcohol of the overflow is lost with it. Returns the part taken (0..1) */
const addTo = (tank: { vol: number; lpa: number }, cap: number, vol: number, lpa: number): number => {
  const part = vol > 0 ? clamp((cap - tank.vol) / vol, 0, 1) : 0;
  tank.vol += vol * part; tank.lpa += lpa * part;
  return part;
};
const lerpTable = (tbl: Table, x: number): number => {
  const first = tbl[0]!, last = tbl[tbl.length - 1]!;
  if (x <= first[0]) { return first[1]; }
  for (let i = 1; i < tbl.length; i++) { const [x1, y1] = tbl[i]!; if (x <= x1) { const [x0, y0] = tbl[i - 1]!; return y0 + (y1 - y0) * (x - x0) / (x1 - x0); } }
  return last[1];
};
/* boiling point of an ethanol-water liquid vs ABV (approximate VLE data, PROTOCOL §2.4) */
const BOIL: Table = [[0, 100], [5, 95], [10, 92], [20, 88], [30, 85], [40, 84], [50, 82.5], [60, 81.5], [70, 80.5], [100, 78.4]];
/* doubler distillate ABV vs the fraction of the charge's alcohol already distilled (assumed run curve) */
const DBL_CURVE: Table = [[0, 81], [0.03, 75], [0.4, 71], [0.7, 67], [0.82, 63], [0.9, 45], [0.96, 22], [1, 5]];
/* density of an ethanol-water mix at 20 °C vs ABV (linearised, assumed) */
const density = (abv: number) => 1 - 0.0015 * abv;

/* catalog alarm ids the model reacts to (the preset's catalog) */
export const ALARM = {
  ESTOP: 'PLANT_ESTOP', COOK_AGITATOR: 'COOK_AGITATOR_TRIP', MILL_CHOKE: 'MILL_CHOKE', FV_COOLING: 'FV_COOLING_FAIL',
  BS_FEED: 'BS_FEED_PUMP_TRIP', FILL_SCALE: 'FILL_SCALE_FAULT', BT_LABELER: 'BT_LABELER_JAM', BT_CAPPER: 'BT_CAPPER_FAULT'
} as const;

/* ── the plant's units (state numbers index the *_STATES lists above) ── */
interface Mill { state: number; hopper: number; rate: number; total: number }
interface Cook {
  state: number; since: number; batch: number; dest: number; vol: number; vMax: number; temp: number; og: number; ogTarget: number;
  grain: number; corn: number; rye: number; malt: number; today: number; steam: number; ph: number;
  /* the volume at the start of the transfer */
  v0?: number;
}
interface Fermenter {
  n: number; state: number; vol: number; og: number; sg: number; fg: number; abv: number; temp: number; hours: number; batch: number;
  valve: number; co2: number; ph: number; a: number; since: number; cooling: boolean;
  /* held for the cook that is filling it */
  reserved?: boolean;
}
interface Vessel { vol: number; lpa: number }
interface BeerStill { state: number; since: number; feed: number; proof: number; top: number; base: number; dp: number; steam: number; lw: number }
interface Doubler {
  state: number; since: number; run: number; potVol: number; potLpa: number; lpa0: number; d: number; abv: number; flow: number; temp: number;
  safeTemp: number; runMin: number; heartsLpa: number; steam: number;
  /* low wines charged in this run (set when a run starts) */
  charged?: number;
}
interface SpiritReceiver extends Vessel { pgToday: number; pgTotal: number }
interface Filling { state: number; since: number; pct: number; proof: number; last: number; today: number; total: number; weight: number; flow: number }
interface Warehouse { n: number; pg: number; avg: number; oldest: number; dumpedToday: number; temp: number; top: number; angels: number }
interface Bottling {
  state: number; shift: number; dump: number; bpm: number; fill: number; good: number; rej: number; fillRej: number; labelRej: number; capRej: number;
  planned: number; run: number; acc: number; stop: number;
  dumpAcc?: number;
}

export class DistilleryModel implements DeviceModel {
  sim: Sim;
  rng: Rng;
  state: string;
  auto: boolean;
  t: number;
  startWall: number;
  _last: Map<string, unknown>;
  _lastPub: number;
  _hbAt: number;
  hb: number;
  autoAlarms: Map<string, number>;
  active: Set<string>;
  mill!: Mill;
  cook!: Cook;
  fv!: Fermenter[];
  bw!: Vessel;
  bs!: BeerStill;
  lw!: Vessel;
  dbl!: Doubler;
  sr!: SpiritReceiver;
  fill!: Filling;
  wh!: Warehouse;
  bt!: Bottling;
  /* each area's process clock (core irregular.ts) */
  pace: { cook: Pace; still: Pace; fill: Pace; bottling: Pace };
  day!: string;

  constructor(_cfg: ModelConfig, rng: Rng, sim: Sim) {
    this.sim = sim;
    this.rng = rng;
    this.state = 'Production';
    this.auto = true;
    this.t = 0;                         /* sim seconds since load */
    this.startWall = Date.now();
    this._last = new Map();
    this._lastPub = -Infinity;
    this._hbAt = 0; this.hb = 0;
    this.autoAlarms = new Map();        /* alarm id → sim time the model clears it */
    this.active = new Set();
    this.pace = { cook: sim.pace('cook', 'process'), still: sim.pace('doubler', 'process'), fill: sim.pace('filling', 'manual'), bottling: sim.pace('bottling', 'packaging') };
    this._init();
  }

  /* ── the core's model interface ── */
  states(): string[] { return ['Production', 'Standby']; }
  alarmFor(): string | null { return null; }
  set(state: string, hold = true): string | null {
    if (!this.states().includes(state)) { throw Object.assign(new Error('unknown state ' + state), { status: 400 }); }
    const prev = this.state;
    this.state = state; this.auto = !hold;
    this._publish(true);
    return prev === state ? null : state;
  }
  release(): void { this.auto = true; }
  settings(): Settings { return settingsOf(this.sim.cfg?.settings); }

  tick(dtS: number): string | null {
    let ns: string | null = null;
    if (this.auto && this.state !== 'Production') { this.state = 'Production'; ns = 'Production'; }
    this.active = new Set(this.sim.alarms.list().filter(a => a.active && a.kind === 'catalog').map(a => a.id));
    this._commands();
    let left = dtS;
    while (left > 1e-9) { const d = Math.min(left, 10); this._step(d); left -= d; }
    this._publish(false);
    return ns;
  }

  /* ── helpers ── */
  v(id: string, d: unknown): unknown { const x = this.sim.get(id); return x ? x.value : d; }
  sp(id: string, d: number, lo = -Infinity, hi = Infinity): number { return clamp(num(this.v(id, d), d), lo, hi); }
  on(id: string, d = true): boolean { const x = this.sim.get(id); return x ? !!x.value : d; }
  alarm(id: string): boolean { return this.active.has(id); }
  get producing(): boolean { return this.state === 'Production' && !this.alarm(ALARM.ESTOP); }
  get steamBar(): number { return num(this.v('BLR_SteamPressure', 9.8), 9.8); }
  get steamOK(): boolean { return this.steamBar >= 6.5; }
  get cwTemp(): number { return num(this.v('UT_CoolingWaterTemp', 23), 23); }
  noise(sd: number): number { return sd * this.rng.normal(); }
  /* plant clock (wall clock at load + sim time, at settings.utcOffsetH) */
  clock(): Date { return new Date(this.startWall + this.t * 1000 + this.settings().utcOffsetH * 3600e3); }

  _raiseAuto(id: string, minS: number, maxS: number): void {
    if (this.active.has(id) || !this.sim.alarms.catalog.has(id)) { return; }
    this.sim.raiseAlarm(id);
    this.active.add(id);
    this.autoAlarms.set(id, this.t + this.rng.uniform(minS, maxS));
  }

  _commands(): void {
    if (this.on('CMD_AlarmAck', false)) { this.sim.ackAllAlarms(); this._w('CMD_AlarmAck', false, true); }
    if (this.on('CMD_ShiftReset', false)) { this._newShift(this.bt.shift); this._w('CMD_ShiftReset', false, true); }
    for (const [id, at] of this.autoAlarms) {
      if (!this.active.has(id)) { this.autoAlarms.delete(id); continue; }
      if (this.t >= at) { this.sim.clearAlarm(id); this.active.delete(id); this.autoAlarms.delete(id); }
    }
  }

  /* ── initial plant: mid-week, every area busy ── */
  _init(): void {
    const s = this.settings();
    const r = this.rng;
    this.mill = { state: 1, hopper: 9000, rate: 0, total: 48213000 };
    this.cook = { state: 7, since: 5 * MIN, batch: 26047, dest: 6, vol: 49800, vMax: 50400, temp: 64, og: 1.058, ogTarget: 1.062, grain: 12000, corn: 9000, rye: 1560, malt: 1440, today: 1, steam: 0, ph: 5.3 };
    this.fv = [];
    const hours: Array<number | null> = [62, 50, 38, 26, 12, null];
    for (let i = 0; i < FV_COUNT; i++) {
      const f: Fermenter = { n: i + 1, state: 0, vol: 0, og: 1.0, sg: 1.0, fg: 0.998, abv: 0, temp: 22, hours: 0, batch: 26041 + i, valve: 0, co2: 0, ph: 7, a: 0, since: 0, cooling: false };
      const h0 = hours[i];
      if (h0 !== null && h0 !== undefined) {
        Object.assign(f, { state: 2, vol: 50400 + r.uniform(-300, 300), og: 1.062 + r.uniform(-0.002, 0.002), fg: 0.998 + r.uniform(0, 0.0015), temp: 25 });
        f.sg = f.og;
        const H = 72;
        for (let h = 0; h < h0 * 3600; h += 60) { this._ferment(f, 60, H, 32, true); }
        f.state = f.hours >= 0.06 * H ? 3 : 2;
      } else { f.batch = 26040; f.reserved = true; }
      this.fv.push(f);
    }
    this.bw = { vol: 0.6 * s.beerWellCapacityL, lpa: 0.6 * s.beerWellCapacityL * 0.083 };
    this.bs = { state: 2, since: 3600, feed: 64, proof: 125, top: 84, base: 102, dp: 18, steam: 1050, lw: 0 };
    this.lw = { vol: 3200, lpa: 3200 * 0.58 };
    this.dbl = { state: 4, since: 50 * MIN, run: 3112, potVol: 4480, potLpa: 1578, lpa0: 2320, d: 0.32, abv: 71.5, flow: 20, temp: 84, safeTemp: 25, runMin: 105, heartsLpa: 980, steam: 0 };
    this.sr = { vol: 6200, lpa: 6200 * 0.685, pgToday: 2140, pgTotal: 18402561 };
    this.fill = { state: 0, since: 0, pct: 0, proof: 120, last: 26014873, today: 31, total: 412873, weight: 182.6, flow: 0 };
    this.wh = { n: s.initialBarrels, pg: s.initialBarrels * 53 * 1.2 * 0.84, avg: 4.6, oldest: 12.4, dumpedToday: 24, temp: 15, top: 20, angels: s.angelsSharePctYr };
    this.bt = { state: 1, shift: this._shiftOf(), dump: 8200, bpm: 60, fill: 750.6, good: 18412, rej: 0, fillRej: 31, labelRej: 74, capRej: 27, planned: 3 * 3600, run: 2.75 * 3600, acc: 0, stop: 0 };
    this.bt.rej = this.bt.fillRej + this.bt.labelRej + this.bt.capRej;
    this.day = this._dayKey();
  }

  _dayKey(): string { return this.clock().toISOString().slice(0, 10); }
  _shiftOf(): number { const h = this.clock().getUTCHours(); return h >= 6 && h < 14 ? 1 : (h >= 14 && h < 22 ? 2 : 3); }
  _newShift(shift: number): void { Object.assign(this.bt, { shift, good: 0, rej: 0, fillRej: 0, labelRej: 0, capRej: 0, planned: 0, run: 0 }); }

  /* ── one integration step (≤ 10 s) ── */
  _step(dt: number): void {
    this.t += dt;
    const day = this._dayKey();
    if (day !== this.day) { this.day = day; this.cook.today = 0; this.sr.pgToday = 0; this.fill.today = 0; this.wh.dumpedToday = 0; }
    const shift = this._shiftOf();
    if (shift !== this.bt.shift) { this._newShift(shift); }
    this._mill(dt);
    this._cook(this.pace.cook.advance(dt));
    for (const f of this.fv) { this._fermenter(f, dt); }
    this._beerStill(dt);
    this._doubler(dt);
    this._filling(dt);
    this._warehouse(dt);
    this._bottling(dt);
  }

  _mill(dt: number): void {
    const m = this.mill;
    if (this.alarm(ALARM.MILL_CHOKE)) { m.state = 2; m.rate = 0; return; }
    if (!this.producing) { m.state = 0; m.rate = 0; return; }
    if (m.state === 1 && m.hopper >= HOPPER_KG * 0.98) { m.state = 0; }
    else if (m.state !== 1 && m.hopper < Math.max(HOPPER_KG * 0.6, this._mashBill().corn)) { m.state = 1; }
    m.rate = m.state === 1 ? MILL_KGH * (1 + this.noise(0.02)) : 0;
    const kg = m.rate * dt / 3600;
    m.hopper = Math.min(HOPPER_KG, m.hopper + kg); m.total += kg;
  }

  /* kg of each grain in one cook; the rye share is limited to what the corn leaves, malt is the rest */
  _mashBill(): { grain: number; corn: number; rye: number; malt: number } {
    const grain = this.sp('SP_CookGrainKg', 12000, 2000, 15000), pc = this.sp('SP_CornPct', 75, 51, 100);
    const pr = Math.min(this.sp('SP_RyePct', 13, 0, 49), 100 - pc);
    return { grain, corn: grain * pc / 100, rye: grain * pr / 100, malt: grain * (100 - pc - pr) / 100 };
  }

  _cook(dt: number): void {
    const c = this.cook;
    const hold = this.alarm(ALARM.COOK_AGITATOR) || this.alarm(ALARM.ESTOP);
    const sp = {
      strike: this.sp('SP_StrikeTemp', 66, 40, 80), corn: this.sp('SP_CornCookTemp', 99, 85, 104),
      rye: this.sp('SP_RyeRestTemp', 77, 60, 90), malt: this.sp('SP_MaltRestTemp', 64, 55, 70)
    };
    const heat = (to: number, rate: number) => { const r = rate * (this.steamOK ? 1 : 0.15); c.temp = Math.min(to, c.temp + r * dt / MIN); c.steam = this.steamOK ? 4500 : 600; };
    const cool = (to: number, rate: number) => { c.temp = Math.max(to, c.temp - rate * dt / MIN); c.steam = 0; };
    c.steam = 0;
    if (c.state === 0) {
      c.temp += (35 - c.temp) * (1 - Math.exp(-dt / 7200));
      const free = this.fv.find(f => f.state === 0 && !f.reserved);
      const bill = this._mashBill();
      if (this.producing && this.on('CMD_CookAuto') && !hold && free && this.steamOK && this.mill.hopper >= bill.corn) {
        free.reserved = true;
        Object.assign(c, { state: 1, since: 0, dest: free.n, batch: c.batch + 1, vol: 0, ...bill, og: 1.0, ogTarget: 1.062 + this.rng.uniform(-0.0025, 0.0025), ph: 5.3 + this.noise(0.05), today: c.today + 1 });
        c.vMax = bill.grain * 4.2;
        this.mill.hopper -= c.corn;
      }
      return;
    }
    if (hold) { c.temp -= 0.02 * dt / MIN; return; }
    c.since += dt;
    const next = () => { c.state++; c.since = 0; };
    switch (c.state) {
      case 1: c.vol = Math.min(c.vMax * 0.85, c.vol + c.vMax * 0.85 * dt / (15 * MIN)); c.temp += (sp.strike - 3 - c.temp) * Math.min(1, dt / 120); c.steam = 800; if (c.since >= 15 * MIN) { next(); } break;
      case 2: heat(sp.corn, 2); c.vol = Math.min(c.vMax * 0.95, c.vol + c.vMax * 0.1 * dt / (20 * MIN)); if (c.temp >= sp.corn - 0.05) { next(); } break;
      case 3: c.temp = sp.corn + this.noise(0.1); c.steam = 600; if (c.since >= 30 * MIN) { next(); } break;
      case 4: cool(sp.rye, 1.5); if (c.temp <= sp.rye + 0.05) { next(); this.mill.hopper = Math.max(0, this.mill.hopper - c.rye); } break;
      case 5: c.temp = sp.rye + this.noise(0.1); c.og = Math.min(1.035, c.og + 0.02 * dt / (15 * MIN)); if (c.since >= 15 * MIN) { next(); } break;
      case 6: cool(sp.malt, 1.5); if (c.temp <= sp.malt + 0.05) { next(); this.mill.hopper = Math.max(0, this.mill.hopper - c.malt); } break;
      case 7: c.temp = sp.malt + this.noise(0.1); c.vol = Math.min(c.vMax || c.vol, c.vol + 500 * dt / (20 * MIN)); c.og = c.ogTarget - (c.ogTarget - Math.min(c.og, c.ogTarget)) * Math.exp(-dt / (5 * MIN)); if (c.since >= 20 * MIN) { c.og = c.ogTarget; c.v0 = c.vol; next(); const f = this.fv[c.dest - 1]; if (f) { f.state = 1; f.since = 0; f.vol = 0; f.batch = c.batch; } } break;
      case 8: {
        const f = this.fv[c.dest - 1];
        const rate = (c.v0 || c.vol) / (30 * MIN);
        const moved = Math.min(c.vol, rate * dt);
        c.vol -= moved;
        if (f) { f.vol += moved; f.temp = this.sp('SP_PitchTemp', 25, 18, 32) + this.noise(0.1); }
        if (c.vol <= 1) {
          c.vol = 0; c.state = 0; c.since = 0;
          if (f) { Object.assign(f, { state: 2, since: 0, hours: 0, a: 0, og: c.og, sg: c.og, fg: 0.998 + this.rng.uniform(0, 0.0015), abv: 0, reserved: false, ph: c.ph }); }
        }
        break;
      }
    }
  }

  /* fermentation kinetics: attenuation a(h) is a normalized logistic over the fermentation time H */
  _ferment(f: Fermenter, dt: number, H: number, coolSP: number, coolingOK: boolean): void {
    f.hours += dt / 3600;
    const L = (h: number) => 1 / (1 + Math.exp(-(h - 0.3 * H) / (0.08 * H)));
    const a = Math.max(f.a, clamp((L(f.hours) - L(0)) / (L(H) - L(0)), 0, 1));     /* a longer SP_FermentHours never un-ferments */
    const da = a - f.a;
    f.a = a;
    f.sg = f.og - (f.og - f.fg) * a;
    const abv = (f.og - f.sg) * 131.25;
    const etohL = f.vol * Math.max(0, abv - f.abv) / 100;
    f.abv = abv;
    f.co2 = dt > 0 ? (etohL * 0.789 * 0.956) / (dt / 3600) : 0;      /* kg/h: CO2 mass ≈ 0.956 × ethanol mass */
    f.ph = 5.3 - 1.0 * a;
    /* heat: ~20 °C adiabatic rise over a full fermentation (~560 kJ/kg sugar); losses to 22 °C ambient (tau 80 h); jacket cooling up to 1.5 °C/h */
    f.valve = clamp((f.temp - (coolSP - 0.3)) * 60, 0, 100);
    f.cooling = coolingOK && f.valve > 0;
    const coolRate = f.cooling ? 1.5 * f.valve / 100 : 0;
    f.temp += 20 * da - (f.temp - 22) * dt / (80 * 3600) - coolRate * dt / 3600;
  }

  _fermenter(f: Fermenter, dt: number): void {
    const s = this.settings();
    f.since += dt;
    const H = this.sp('SP_FermentHours', 72, 0.5, 168);
    const coolingOK = !this.alarm(ALARM.FV_COOLING);
    switch (f.state) {
      case 0: f.temp += (22 - f.temp) * (1 - Math.exp(-dt / 3600)); f.valve = 0; f.co2 = 0; f.cooling = false; break;
      case 1: f.valve = 0; f.co2 = 0; f.cooling = false; break;      /* the cooker's transfer fills it */
      case 2: case 3:
        this._ferment(f, dt, H, this.sp('SP_FVCoolTemp', 32, 25, 36), coolingOK);
        if (f.state === 2 && f.hours >= 0.06 * H) { f.state = 3; f.since = 0; }
        if (f.state === 3 && f.hours >= H) { f.state = 4; f.since = 0; }
        break;
      case 4:
        this._ferment(f, dt, H, this.sp('SP_FVCoolTemp', 32, 25, 36), coolingOK);
        /* drop when the whole batch fits; one larger than the well waits until the still has emptied it (it stops at 1000 L) */
        if (this.bw.vol + Math.min(f.vol, s.beerWellCapacityL - 1000) <= s.beerWellCapacityL) { f.state = 5; f.since = 0; }
        break;
      case 5: {
        f.co2 = 0; f.valve = 0; f.cooling = false;
        const room = Math.max(0, s.beerWellCapacityL - this.bw.vol);
        const moved = Math.min(f.vol, 500 * dt / MIN, room);
        f.vol -= moved;
        this.bw.vol += moved; this.bw.lpa += moved * f.abv / 100;
        if (f.vol <= 1) { f.vol = 0; f.state = 6; f.since = 0; }
        break;
      }
      case 6:
        f.temp += (28 - f.temp) * (1 - Math.exp(-dt / 600));      /* ambient caustic / acid CIP */
        if (f.since >= 90 * MIN) { Object.assign(f, { state: 0, since: 1, sg: 1.0, og: 1.0, abv: 0, hours: 0, a: 0, ph: 7, co2: 0 }); }
        break;
    }
  }

  _beerStill(dt: number): void {
    const b = this.bs;
    const tripped = this.alarm(ALARM.BS_FEED) || this.alarm(ALARM.ESTOP) || !this.steamOK;
    const want = this.state === 'Production' && this.on('CMD_BeerStillRun') && this.bw.vol > 1000;
    b.since += dt;
    if (tripped) { if (b.state === 1 || b.state === 2) { b.state = 3; b.since = 0; } }
    else if (!want) { if (b.state !== 0) { b.state = 0; b.since = 0; } }
    else if (b.state === 0 || b.state === 3) { b.state = 1; b.since = 0; }
    else if (b.state === 1 && b.since >= 10 * MIN) { b.state = 2; b.since = 0; }
    const target = b.state === 2 ? this.sp('SP_BeerFeedLpm', 64, 0, 150) * Math.min(1, this.bw.vol / 5000) : 0;
    b.feed += (target - b.feed) * Math.min(1, dt / 60);
    if (b.feed < 0.05) { b.feed = 0; }
    const tau = (x: number, to: number, s: number) => x + (to - x) * Math.min(1, dt / s);
    const hot = b.state === 2 || b.state === 1;
    b.top = tau(b.top, b.state === 2 ? 84 : (b.state === 1 ? 70 : 40), b.state === 1 ? 300 : 600);
    b.base = tau(b.base, hot ? 102 : 45, 600);
    b.dp = tau(b.dp, b.state === 2 ? 18 * (0.4 + 0.6 * b.feed / 70) : 0, 120);
    b.steam = hot ? 300 + b.feed * 15 : 0;
    /* stripping: all beer alcohol leaves overhead as low wines at ~125 proof; stillage carries the rest */
    const beer = Math.min(this.bw.vol, b.feed * dt / MIN);
    const abv = this.bw.vol > 0 ? this.bw.lpa / this.bw.vol : 0;
    this.bw.vol -= beer; this.bw.lpa = Math.max(0, this.bw.lpa - beer * abv);
    b.proof = clamp(b.proof + this.noise(0.15) * Math.sqrt(dt) + (125 - b.proof) * 0.02 * dt, 118, 132);
    const lpa = beer * abv * 0.998;
    const lwL = lpa > 0 ? lpa / (b.proof / 200) : 0;
    b.lw = dt > 0 ? lwL / (dt / MIN) : 0;
    addTo(this.lw, LW_CAP, lwL, lpa);
  }

  _doubler(dt: number): void {
    const d = this.dbl;
    const s = this.settings();
    const hold = this.alarm(ALARM.ESTOP);
    d.since += dt;
    const steam = !this.steamOK || hold ? 0 : (d.safeTemp > 32 ? 0.6 : 1) * this.pace.still.share(dt);
    const cw = this.cwTemp;
    d.steam = steam > 0 && d.state >= 2 && d.state <= 5 ? 0.7 * steam : 0;
    const cuts = { heads: this.sp('SP_HeadsCutABV', 74, 60, 80), hearts: this.sp('SP_HeartsCutABV', 63, 40, 75), end: this.sp('SP_TailsEndABV', 10, 1, 40) };
    const potAbv = () => (d.potVol > 1 ? 100 * d.potLpa / d.potVol : 0);
    d.flow = 0;
    switch (d.state) {
      case 0:
        d.temp += (30 - d.temp) * (1 - Math.exp(-dt / 3600));
        if (this.state === 'Production' && !hold && this.on('CMD_DoublerAuto') && this.lw.vol >= s.doublerChargeL) {
          Object.assign(d, { state: 1, since: 0, run: d.run + 1, potVol: 0, potLpa: 0, d: 0, heartsLpa: 0, runMin: 0, charged: 0 });
        }
        break;
      case 1: {
        if (hold) { break; }
        const want = Math.max(0, s.doublerChargeL - (d.charged as number));
        const lw = Math.min(want, 200 * dt / MIN, this.lw.vol);
        const lwAbv = this.lw.vol > 0 ? this.lw.lpa / this.lw.vol : 0;
        this.lw.vol -= lw; this.lw.lpa = Math.max(0, this.lw.lpa - lw * lwAbv);
        d.charged = (d.charged as number) + lw;
        d.potVol += lw + lw * s.doublerWaterL / s.doublerChargeL; d.potLpa += lw * lwAbv;
        if ((d.charged as number) >= s.doublerChargeL - 0.5 || this.lw.vol < 1) { d.state = 2; d.since = 0; d.lpa0 = d.potLpa; }
        break;
      }
      case 2: {
        const bp = lerpTable(BOIL, potAbv());
        d.temp = Math.min(bp, d.temp + 1.5 * steam * dt / MIN);
        if (d.temp >= bp - 0.05) { d.state = 3; d.since = 0; }
        break;
      }
      case 3: case 4: case 5: {
        d.runMin += dt / MIN;
        d.flow = 20 * steam * (1 + this.noise(0.01));
        d.abv = clamp(lerpTable(DBL_CURVE, d.d) + this.noise(0.08), 0, 96);
        const vol = Math.min(d.potVol, d.flow * dt / MIN);
        const alc = Math.min(d.potLpa, vol * d.abv / 100);
        d.potVol -= vol; d.potLpa -= alc;
        d.d = clamp(d.d + (d.lpa0 > 0 ? alc / d.lpa0 : 1), 0, 1);
        d.temp = lerpTable(BOIL, potAbv()) + this.noise(0.05);
        if (d.state === 4) {
          const got = alc * addTo(this.sr, SR_CAP, vol, alc);
          d.heartsLpa += got; this.sr.pgToday += got * PG_PER_LPA; this.sr.pgTotal += got * PG_PER_LPA;
        } else {
          addTo(this.lw, LW_CAP, vol, alc);     /* heads and tails: feints back to the low wine tank */
        }
        const abv = lerpTable(DBL_CURVE, d.d);
        if (d.state === 3 && abv <= cuts.heads) { d.state = 4; d.since = 0; }
        else if (d.state === 4 && abv <= cuts.hearts) { d.state = 5; d.since = 0; }
        else if (d.state === 5 && (abv <= cuts.end || d.potVol < 50)) { d.state = 6; d.since = 0; }
        break;
      }
      case 6:
        d.potVol = Math.max(0, d.potVol - (d.potVol + 300) * dt / (15 * MIN)); d.potLpa = d.potVol * 0.002;
        d.temp += (60 - d.temp) * Math.min(1, dt / 300);
        if (d.since >= 15 * MIN) { d.state = 0; d.since = 0; d.potVol = 0; d.potLpa = 0; }
        break;
    }
    if (d.state < 3 || d.state > 5) { d.abv = 0; }
    d.safeTemp += ((d.flow > 0 ? cw + 2 : cw) - d.safeTemp) * Math.min(1, dt / 90);
  }

  _filling(dt: number): void {
    const f = this.fill;
    const s = this.settings();
    const L = s.barrelGal * L_PER_GAL;
    const proof = this.sp('SP_EntryProof', 120, 100, 140);
    const stop = this.alarm(ALARM.FILL_SCALE) || this.alarm(ALARM.ESTOP);
    const share = this.pace.fill.share(dt);   /* a person changes the barrels and sets the nozzle */
    f.since += dt * share; f.flow = 0;
    switch (f.state) {
      case 0:
        if (this.state === 'Production' && !stop && this.on('CMD_FillAuto') && this.sr.lpa >= L * proof / 200) {
          f.state = 1; f.since = 0; f.pct = 0; f.proof = proof + this.noise(0.2);
        }
        break;
      case 1:
        if (stop) { break; }
        f.flow = 100 * (1 + this.noise(0.01)) * share;
        f.pct = Math.min(100, f.pct + 100 * f.flow * dt / MIN / L);
        if (f.pct >= 100) { f.state = 2; f.since = 0; }
        break;
      case 2:
        if (f.since >= MIN) {
          const lpa = L * f.proof / 200;
          const srAbv = this.sr.vol > 0 ? this.sr.lpa / this.sr.vol : 0.7;
          this.sr.lpa = Math.max(0, this.sr.lpa - lpa); this.sr.vol = Math.max(0, this.sr.vol - lpa / srAbv);
          f.weight = L * density(f.proof / 2) + this.noise(0.15);
          f.last += 1; f.today += 1; f.total += 1;
          const w = this.wh;
          w.avg = (w.avg * w.n) / (w.n + 1); w.n += 1; w.pg += lpa * PG_PER_LPA;
          f.state = 0; f.since = 0; f.pct = 0;
        }
        break;
    }
  }

  _warehouse(dt: number): void {
    const w = this.wh;
    const s = this.settings();
    const c = this.clock();
    const doy = (c.getTime() - Date.UTC(c.getUTCFullYear(), 0, 1)) / 86400e3;
    const hour = c.getUTCHours() + c.getUTCMinutes() / 60;
    /* Kentucky rickhouse: seasonal swing (metal-clad, unheated) plus a small daily swing */
    w.temp = 14 + 12 * Math.sin(2 * Math.PI * (doy - 110) / 365) + 2.5 * Math.sin(2 * Math.PI * (hour - 9) / 24);
    w.top = w.temp + 6;
    w.angels = clamp(s.angelsSharePctYr * (1 + 0.03 * (w.temp - 14)), 0, 15);
    w.pg = Math.max(0, w.pg - w.pg * (w.angels / 100) * dt / YEAR_S);
    w.avg += dt / YEAR_S; w.oldest += dt / YEAR_S;
  }

  _dumpBarrel(): boolean {
    const w = this.wh;
    if (w.n < 1) { return false; }
    const pgPer = w.pg / w.n;
    const age = Math.max(4, w.avg + 1.5);
    w.avg = w.n > 1 ? Math.max(0, (w.avg * w.n - age) / (w.n - 1)) : 0;
    w.n -= 1; w.pg -= pgPer; w.dumpedToday += 1;
    const lpa = pgPer / PG_PER_LPA;
    this.bt.dump = Math.min(DUMP_CAP, this.bt.dump + lpa / (this.sp('SP_BottlingProof', 90, 80, 125) / 200));
    return true;
  }

  _bottling(dt: number): void {
    const b = this.bt;
    const s = this.settings();
    /* the day's bottling schedule: dumpBarrelsPerDay barrels (fewer than the house fills, so inventory grows as a
       maturing bourbon house's does); once they are dumped and the tank is bottled out, the line is done for the day */
    const quota = Math.max(0, s.dumpBarrelsPerDay);
    const dayDone = this.wh.dumpedToday >= quota && b.dump < 50;
    const planned = this.state === 'Production' && this.on('CMD_BottlingRun') && !dayDone;
    /* barrel dump keeps the reduced-spirit tank topped up: one barrel a minute below 25 % */
    if (planned && b.dump < DUMP_CAP * 0.25 && this.wh.dumpedToday < quota) { b.dumpAcc = (b.dumpAcc || 0) + dt / MIN; while (b.dumpAcc >= 1 && this.wh.dumpedToday < quota) { b.dumpAcc -= 1; if (!this._dumpBarrel()) { break; } } }
    if (planned && b.state === 1 && s.autoFaults && this.rng.chance(dt / (Math.max(1, +s.bottlingMtbfMin) * MIN))) {
      this._raiseAuto(this.rng.chance(0.7) ? ALARM.BT_LABELER : ALARM.BT_CAPPER, 60, 300);
    }
    const faulted = this.alarm(ALARM.BT_LABELER) || this.alarm(ALARM.BT_CAPPER) || this.alarm(ALARM.ESTOP);
    b.state = !planned ? 0 : (faulted ? 3 : (b.dump < 50 ? 2 : 1));
    b.stop = b.state === 3 ? (this.alarm(ALARM.ESTOP) ? 901 : (this.alarm(ALARM.BT_LABELER) ? 501 : 502)) : (b.state === 2 ? 1 : (b.state === 0 ? 2 : 0));
    const target = this.sp('SP_BottlingBPM', 60, 0, 400);
    if (planned) { b.planned += dt; }
    if (b.state !== 1) { b.bpm = Math.max(0, b.bpm - target * dt / 20); return; }
    b.run += dt;
    b.bpm = Math.max(0, target * (0.97 + this.noise(0.01)) * this.pace.bottling.share(dt));
    b.acc += b.bpm * dt / MIN;
    while (b.acc >= 1 && b.dump >= 0.75) {
      b.acc -= 1;
      b.fill = 750.6 + this.noise(0.9);
      b.dump -= b.fill / 1000;
      if (b.fill < 748 || b.fill > 753.5) { b.fillRej++; b.rej++; }
      else if (this.rng.chance(0.004)) { b.labelRej++; b.rej++; }
      else if (this.rng.chance(0.0015)) { b.capRej++; b.rej++; }
      else { b.good++; }
    }
  }

  /* ── outputs ── */
  _w(id: string, v: unknown, force = false): void {
    const tag = this.sim.tag(id);
    if (!tag) { return; }
    if (typeof v === 'number' && !Number.isInteger(v)) { const p = 10 ** (tag.decimals ?? 3); v = Math.round(v * p) / p; }
    if (!force && Object.is(this._last.get(id), v)) { return; }
    this._last.set(id, v);
    try { this.sim.write(id, v, 'model'); } catch { /* tag type changed */ }
  }

  _publish(force: boolean): void {
    const now = this.sim.clock();
    if (!force && now - this._lastPub < 250) { return; }
    this._lastPub = now;
    if (now - this._hbAt >= 1000) { this._hbAt = now; this.hb = (this.hb + 1) & 0xFFFF; }
    const w = (id: string, v: unknown) => this._w(id, v);
    const n = this.noise.bind(this);
    const s = this.settings();

    /* plant */
    const all = this.sim.alarms?.list().filter(a => a.active) || [];
    const top = all.sort((a, b) => b.severity - a.severity || b.activeAt - a.activeAt)[0];
    const plState = this.alarm(ALARM.ESTOP) ? 3 : (this.state === 'Production' ? 1 : 2);
    w('PL_State', plState); w('PL_StateText', PL_STATES[plState]);
    w('PL_AlarmCode', top ? (parseInt(String(top.code).replace(/\D/g, ''), 10) || 999) : 0);
    w('PL_AlarmCount', all.length); w('PL_AlarmText', top ? String(top.text).slice(0, 40) : 'No active alarms');
    w('PL_AlarmActive', all.length > 0); w('PL_Running', plState === 1);
    w('PL_Heartbeat', this.hb);
    w('BLR_SteamOK', this.steamOK);
    w('BLR_SteamFlow', this.cook.steam + this.bs.steam + (this.dbl.steam > 0 ? 900 : 0) + 250 + n(10));

    /* mill + cooker */
    const m = this.mill, c = this.cook;
    w('MILL_State', m.state); w('MILL_Rate', m.rate); w('MILL_MotorAmps', m.state === 1 ? 185 + n(3) : 0); w('MILL_HopperKg', m.hopper); w('MILL_GrindTotal', Math.floor(m.total)); w('MILL_Running', m.state === 1);
    w('COOK_State', c.state); w('COOK_StateText', COOK_STATES[c.state]); w('COOK_StateTimeMin', Math.floor(c.since / MIN));
    w('COOK_MashTemp', c.temp + n(0.05)); w('COOK_Batch', c.batch); w('COOK_BatchText', 'CK-' + c.batch);
    const spT = [0, this.sp('SP_StrikeTemp', 66), this.sp('SP_CornCookTemp', 99), this.sp('SP_CornCookTemp', 99), this.sp('SP_RyeRestTemp', 77), this.sp('SP_RyeRestTemp', 77), this.sp('SP_MaltRestTemp', 64), this.sp('SP_MaltRestTemp', 64), this.sp('SP_MaltRestTemp', 64)][c.state];
    w('COOK_TempSP', spT); w('COOK_Volume', c.vol); w('COOK_GrainCharged', c.state ? c.grain : 0);
    w('COOK_CornKg', c.corn); w('COOK_RyeKg', c.rye); w('COOK_MaltKg', c.malt);
    w('COOK_MashOG', c.state >= 5 ? c.og : 1.0); w('COOK_pH', c.state ? c.ph : 7.0);
    const agit = c.state > 0 && !this.alarm(ALARM.COOK_AGITATOR) && !this.alarm(ALARM.ESTOP);
    w('COOK_AgitatorAmps', agit ? (c.state === 3 ? 58 : 46) + n(0.8) : 0); w('COOK_AgitatorRun', agit); w('COOK_Running', c.state > 0);
    w('COOK_SteamFlow', c.steam); w('COOK_DestFV', c.state ? c.dest : 0); w('COOK_BatchesToday', c.today);

    /* fermenters */
    let lead: Fermenter | null = null, activeN = 0, readyN = 0;
    for (const f of this.fv) {
      const p = 'FV' + f.n + '_';
      const fermenting = f.state >= 2 && f.state <= 4;
      w(p + 'State', f.state); w(p + 'StateText', FV_STATES[f.state]); w(p + 'CoolValve', Math.round(fermenting ? f.valve : 0));
      w(p + 'Temp', f.temp + n(0.03)); w(p + 'SG', f.state >= 1 && f.state <= 5 ? f.sg : 1.0); w(p + 'ABV', f.state >= 2 && f.state <= 5 ? f.abv : 0);
      w(p + 'Volume', f.vol); w(p + 'Batch', f.batch); w(p + 'CO2', fermenting ? f.co2 : 0); w(p + 'Hours', fermenting ? f.hours : 0); w(p + 'pH', f.state >= 2 && f.state <= 5 ? f.ph : 7.0);
      w(p + 'CoolingOn', fermenting && f.cooling);
      if (f.state === 2 || f.state === 3) { activeN++; if (!lead || f.co2 > lead.co2) { lead = f; } }
      if (f.state === 0) { readyN++; }
    }
    if (!lead) { lead = (this.fv.filter(f => f.state === 4)[0] || this.fv[0]) as Fermenter; }
    w('FV_Lead', lead.n); w('FV_LeadState', lead.state); w('FV_LeadTemp', lead.temp); w('FV_LeadABV', lead.state >= 2 && lead.state <= 5 ? lead.abv : 0); w('FV_LeadSG', lead.state >= 1 ? lead.sg : 1.0);
    w('FV_LeadHours', lead.state >= 2 && lead.state <= 4 ? lead.hours : 0); w('FV_ActiveCount', activeN); w('FV_ReadyCount', readyN);

    /* beer well, beer still, low wines */
    const b = this.bs;
    w('BW_Volume', this.bw.vol); w('BW_Level', 100 * this.bw.vol / s.beerWellCapacityL); w('BW_ABV', this.bw.vol > 1 ? 100 * this.bw.lpa / this.bw.vol : 0);
    w('BS_State', b.state); w('BS_StateText', BS_STATES[b.state]); w('BS_Running', b.state === 2);
    w('BS_LowWinesProof', b.state === 2 ? b.proof : 0); w('BS_FeedRate', b.feed); w('BS_SteamFlow', b.steam + (b.steam ? n(8) : 0));
    w('BS_TopTemp', b.top + n(0.05)); w('BS_BaseTemp', b.base + n(0.05)); w('BS_ColumnDP', Math.max(0, b.dp + (b.dp > 0 ? n(0.2) : 0))); w('BS_LowWinesFlow', b.lw);
    w('LW_Volume', this.lw.vol); w('LW_ABV', this.lw.vol > 1 ? 100 * this.lw.lpa / this.lw.vol : 0);

    /* doubler + spirit safe */
    const d = this.dbl;
    w('DBL_Cut', d.state); w('DBL_CutText', DBL_CUT_TEXT[d.state]); w('DBL_StateText', DBL_STATES[d.state]); w('DBL_OnHearts', d.state === 4);
    w('DBL_SafeABV', d.abv); w('DBL_SafeProof', d.abv * 2); w('DBL_SafeFlow', d.flow); w('DBL_SafeTemp', d.safeTemp + n(0.05));
    w('DBL_PotTemp', d.temp); w('DBL_PotVolume', d.potVol); w('DBL_SteamPressure', d.steam > 0 ? d.steam + n(0.01) : 0);
    w('DBL_RunNumber', d.run); w('DBL_RunMinutes', d.state ? d.runMin : 0); w('DBL_HeartsLPA', d.heartsLpa);

    /* spirit receiver */
    const sr = this.sr;
    const srAbv = sr.vol > 1 ? 100 * sr.lpa / sr.vol : 0;
    w('SR_PGToday', sr.pgToday); w('SR_Volume', sr.vol); w('SR_ABV', srAbv); w('SR_Proof', srAbv * 2); w('SR_LPA', sr.lpa); w('SR_PG', sr.lpa * PG_PER_LPA); w('SR_PGTotal', Math.floor(sr.pgTotal));

    /* filling + warehouse */
    const f = this.fill, wh = this.wh;
    w('FILL_State', f.state); w('FILL_StateText', FILL_STATES[f.state]); w('FILL_Filling', f.state === 1); w('FILL_EntryProof', f.proof); w('FILL_LastBarrel', f.last);
    w('FILL_FillWeightKg', f.weight); w('FILL_FlowLpm', f.flow); w('FILL_BarrelsTotal', f.total); w('FILL_FillPct', Math.round(f.pct));
    w('WH_BarrelsFilledToday', f.today); w('WH_BarrelsInBond', wh.n); w('WH_PGInBond', wh.pg); w('WH_AvgAgeYears', wh.avg); w('WH_OldestAgeYears', wh.oldest);
    w('WH_RickhouseTemp', wh.temp + n(0.05)); w('WH_TopFloorTemp', wh.top + n(0.05)); w('WH_AngelsSharePct', wh.angels); w('WH_BarrelsDumpedToday', wh.dumpedToday);

    /* bottling */
    const t = this.bt;
    const total = t.good + t.rej;
    const A = t.planned > 0 ? t.run / t.planned : 0;
    const P = t.run > 0 ? clamp(total / (this.sp('SP_BottlingBPM', 60, 1, 400) * t.run / MIN), 0, 1) : 0;
    const Q = total > 0 ? t.good / total : 0;
    w('BT_State', t.state); w('BT_StateText', BT_STATES[t.state]); w('BT_Running', t.state === 1); w('BT_Shift', t.shift); w('BT_BPM', t.bpm);
    w('BT_OEE', 100 * A * P * Q); w('BT_Availability', 100 * A); w('BT_Performance', 100 * P); w('BT_Quality', 100 * Q);
    w('BT_GoodBottles', t.good); w('BT_RejectBottles', t.rej); w('BT_Cases', Math.floor(t.good / 12)); w('BT_FillVolume', t.fill);
    w('BT_ABV', this.sp('SP_BottlingProof', 90) / 2 + n(0.02)); w('BT_DumpTankVolume', t.dump);
    w('BT_LabelRejects', t.labelRej); w('BT_CapRejects', t.capRej); w('BT_FillRejects', t.fillRej); w('BT_StopReason', t.stop);
  }
}
