/*
 * building.ts — ACME Columbus, Building 1: an office and light-assembly building behind one
 * building automation controller.
 *
 * This is the core's device model (modelFactory): the engine ticks it on SIMULATED time (time
 * acceleration applies) and freezes it when the controller is stopped. The device state is the
 * building mode; holding a state (UI or HMI) forces it, releasing returns to the schedule:
 *
 *   weather (Columbus OH normals by date, daily cycle, wandering anomaly)
 *        │ outside air, solar
 *   zones Z101..Z204 ◄─ VAV boxes (cooling / heating PI loops, reheat) ◄─ AHU-1 / AHU-2
 *        │ people, plug and lighting gains            (economizer, mixed air, coils, VFD fan, filter)
 *        ▼                                                    │ coil loads
 *   lighting zones, meters                     chiller + CHW pump + cooling tower + CW pump
 *                                              boiler + HW pump (outside air reset)
 *
 * Units are US building units (°F, cfm, gpm, inWC, tons, MBH) as a US BMS shows them.
 * Thermal model per zone: C·dT/dt = people + plug + lights + solar + UA·(OAT − T) + 1.08·cfm·(DAT − T).
 * Controls use the SENSED values (the published tags, so a stuck or offset sensor fault misleads the
 * controller as it would a real one); the physics uses the true values.
 *
 * Outputs are written with sim.write(id, v, 'model') at most every 250 ms (only changed values);
 * tags missing from a user-edited config are skipped. Setpoints (holding registers), commands and
 * overrides (coils) are tags too: Modbus and OPC UA clients, the UI and scenarios all drive the
 * building the same way. Equipment faults come in through catalog alarms.
 */
import type { DeviceModel, ModelConfig, Rng, Sim } from '@fuuz-sims/sdk';
import { settingsOf } from './schemas.ts';
import type { Settings } from './schemas.ts';

/* the settings and their defaults live in schemas.ts (validateSettings decodes them there) */
export { SETTINGS_DEFAULTS } from './schemas.ts';

export const BLD_MODES = ['Unoccupied', 'Occupied', 'Warmup', 'Cooldown', 'Stopped', 'Fire shutdown'];
export const AHU_MODES = ['Off', 'Occupied', 'Night cycle', 'Warmup', 'Cooldown', 'Shutdown'];
export const CH_STATES = ['Off', 'Starting', 'Running', 'Tripped', 'OAT lockout'];
export const BLR_STATES = ['Off', 'Purge', 'Firing', 'Lockout', 'OAT lockout'];

/* zone envelope and loads: area ft², UA per ft² (exterior wall/roof), solar gain per (W/m²·ft²),
   people density (people per ft² at full occupancy), plug W/ft², max airflow cfm/ft² */
type ZoneKind = 'office' | 'meeting' | 'production' | 'lab' | 'break';
type AhuNo = 1 | 2;
export interface ZoneDef { id: string; name: string; ahu: AhuNo; light: string; area: number; ua: number; solar: number; density: number; plug: number; cfm: number; kind: ZoneKind }
export interface LightDef { id: string; zone: string | null; kw: number; perimeter: boolean }
export const ZONES: readonly ZoneDef[] = [
  { id: 'Z101', name: 'Office North', ahu: 1, light: 'LT101', area: 4200, ua: 0.10, solar: 0.004, density: 1 / 200, plug: 1.0, cfm: 1.0, kind: 'office' },
  { id: 'Z102', name: 'Office South', ahu: 1, light: 'LT102', area: 4200, ua: 0.10, solar: 0.012, density: 1 / 200, plug: 1.0, cfm: 1.1, kind: 'office' },
  { id: 'Z103', name: 'Office Core', ahu: 1, light: 'LT103', area: 6000, ua: 0.02, solar: 0, density: 1 / 180, plug: 1.2, cfm: 0.9, kind: 'office' },
  { id: 'Z104', name: 'Conference', ahu: 1, light: 'LT104', area: 1800, ua: 0.08, solar: 0.006, density: 1 / 40, plug: 0.6, cfm: 1.4, kind: 'meeting' },
  { id: 'Z201', name: 'Assembly East', ahu: 2, light: 'LT201', area: 9000, ua: 0.09, solar: 0.005, density: 1 / 350, plug: 2.8, cfm: 1.0, kind: 'production' },
  { id: 'Z202', name: 'Assembly West', ahu: 2, light: 'LT202', area: 9000, ua: 0.09, solar: 0.007, density: 1 / 350, plug: 2.8, cfm: 1.0, kind: 'production' },
  { id: 'Z203', name: 'QA Lab', ahu: 2, light: 'LT203', area: 2400, ua: 0.02, solar: 0, density: 1 / 250, plug: 2.5, cfm: 1.2, kind: 'lab' },
  { id: 'Z204', name: 'Break Room', ahu: 2, light: 'LT204', area: 1500, ua: 0.08, solar: 0.006, density: 1 / 60, plug: 1.5, cfm: 1.2, kind: 'break' }
];
export const LIGHTS: readonly LightDef[] = [...ZONES.map(z => ({ id: z.light, zone: z.id, kw: z.area * (z.kind === 'production' ? 0.9 : 0.75) / 1000, perimeter: z.ua >= 0.08 })), { id: 'LTEXT', zone: null, kw: 18, perimeter: false }];

/* Columbus, Ohio monthly normals (approximate): average high / low °F, mean RH %, clear-sky peak W/m² */
const NORMALS: ReadonlyArray<readonly [number, number, number, number]> = [
  [36, 21, 72, 520], [40, 24, 70, 620], [51, 32, 67, 740], [63, 42, 63, 840], [73, 52, 65, 900], [81, 61, 68, 940],
  [85, 65, 70, 930], [83, 63, 72, 880], [77, 56, 72, 790], [65, 44, 69, 660], [52, 35, 71, 540], [40, 26, 73, 480]
];

const AHU_DESIGN: Record<AhuNo, { cfm: number; kw: number; cleanDP: number }> = { 1: { cfm: 18000, kw: 22, cleanDP: 0.35 }, 2: { cfm: 26500, kw: 30, cleanDP: 0.35 } };
const CH_CAP_TONS = 150, BLR_CAP_MBH = 2000, CHW_DESIGN_GPM = 360, CW_GPM = 450, HW_GPM_DESIGN = 180;
const MIN = 60, HOUR = 3600, DAY = 86400;
const AHUS = [1, 2] as const;

const num = (v: unknown, d = 0): number => (Number.isFinite(+(v as number)) && v !== '' && v !== null && v !== undefined && typeof v !== 'boolean' ? +(v as number) : d);
const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : (v > hi ? hi : v));
const lag = (x: number, target: number, dt: number, tau: number): number => x + (target - x) * (1 - Math.exp(-dt / Math.max(1e-6, tau)));
const lerp = (a: number, b: number, f: number): number => a + (b - a) * f;
const fToC = (f: number): number => (f - 32) / 1.8;
const cToF = (c: number): number => c * 1.8 + 32;
/* wet bulb from dry bulb and RH (Stull 2011) */
export function wetBulbF(tF: number, rh: number): number {
  const T = fToC(tF), R = clamp(rh, 5, 99);
  const tw = T * Math.atan(0.151977 * Math.sqrt(R + 8.313659)) + Math.atan(T + R) - Math.atan(R - 1.676331)
    + 0.00391838 * R ** 1.5 * Math.atan(0.023101 * R) - 4.686035;
  return cToF(tw);
}

/* catalog alarm ids the model reacts to or raises */
export const ALARM = {
  FIRE: 'FIRE_ALARM', SF1: 'AHU1_SF_FAIL', SF2: 'AHU2_SF_FAIL', FRZ1: 'AHU1_FREEZE', FRZ2: 'AHU2_FREEZE',
  CH: 'CH1_TRIP', CHWP: 'CHWP1_FAIL', CT: 'CT1_FAN_FAIL', BLR: 'BLR1_LOCKOUT'
} as const;
const RANDOM_FAULTS = [ALARM.SF1, ALARM.SF2, ALARM.CH, ALARM.CHWP, ALARM.CT, ALARM.BLR];

/* PI loop with output 0..100 and a clamped integral (anti-windup) */
class Pi {
  kp: number;
  ti: number;
  i: number;
  out: number;
  constructor(kp: number, ti: number) { this.kp = kp; this.ti = ti; this.i = 0; this.out = 0; }
  run(err: number, dt: number, enabled = true): number {
    if (!enabled || !Number.isFinite(err)) { this.i = 0; this.out = 0; return 0; }
    this.i = clamp(this.i + (this.kp / this.ti) * err * dt, 0, 100);
    this.out = clamp(this.kp * err + this.i, 0, 100);
    return this.out;
  }
}

/* the model's runtime records (fields marked ? are set by the first step that needs them, as before) */
interface Overridable { id: string; overrideUntil: number; armed?: boolean }
interface Zone extends ZoneDef, Overridable {
  maxCfm: number; minCfm: number; heatCfm: number;
  /* true room air and mass temperatures; Ts = what the space sensor reads */
  T: number; Tm: number; Ts: number;
  cfmSP: number; damper: number; reheat: number; dat: number; co2: number; people: number; occSensor: boolean; lastSeen: number;
  mode: number; cool: Pi; heat: Pi; alarmSince: { hi: number | null; lo: number | null }; heatSP: number; coolSP: number;
  occMode?: boolean; plugW?: number;
}
interface Light extends LightDef, Overridable { level: number; on: boolean }
interface Ahu {
  n: AhuNo; mode: number; fanState: number; fanAt: number; speed: number; kw: number; sat: number; rat: number; mat: number; static: number;
  oa: number; cool: number; heat: number; cfm: number; oaCfm: number; coolBtu: number; heatBtu: number; loading: number; frzSince: number | null;
  nightRun: boolean; econ: boolean; satSP: number;
  fanCmd?: boolean; failed?: boolean; staticSP?: number; filterDP?: number;
}
interface Chiller {
  state: number; since: number; chws: number; chwr: number; tons: number; kw: number; kwpt: number; gpm: number; pumpSpeed: number; pumpKw: number;
  cws: number; cwr: number; ctSpeed: number; ctKw: number; cwpKw: number; makeup: number; demandSince: number | null; idleSince: number; hiHeadSince: number | null;
  avail?: number; chwPump?: boolean; cwPump?: boolean;
}
interface Boiler {
  state: number; since: number; hws: number; hwr: number; hwsSP: number; fire: number; cfh: number; gpm: number; pumpKw: number; mbh: number;
  demandSince: number | null; idleSince: number;
  avail?: number; pump?: boolean;
}
interface Weather { anomaly: number; cloud: number; oat: number; rh: number; wb: number; solar: number; oatS?: number }
interface BuildingState {
  state: string; mode: number; occupied: boolean; people: number; day: string | null;
  optDay?: string; optMode?: number; dow?: number; minute?: number; start?: number; end?: number; occDay?: boolean;
}
interface ElectricMeter { kw: number; kwh: number; blockE: number; blockT: number; demand: number; peak: number; kwhToday: number; pf: number; volts: number; amps: number; hvac: number; lighting: number; plug: number }

export class BuildingModel implements DeviceModel {
  sim: Sim;
  rng: Rng;
  state: string;
  auto: boolean;
  held: string | null | undefined;
  quiet: boolean;
  startWall: number;
  _last: Map<string, unknown>;
  _lastPub: number;
  _hbAt: number;
  hb: number;
  autoAlarms: Map<string, number>;
  active: Set<string>;
  bias: Map<string, number>;
  t!: number;
  wx!: Weather;
  zones!: Zone[];
  lights!: Light[];
  ahu!: Record<AhuNo, Ahu>;
  ch!: Chiller;
  blr!: Boiler;
  em!: ElectricMeter;
  wm!: { gpm: number; dom: number; ct: number; today: number };
  gm!: { cfh: number; therms: number; today: number };
  bld!: BuildingState;
  nextFaultAt!: number | null;
  avgMass!: number;

  constructor(cfg: ModelConfig | null | undefined, rng: Rng, sim: Sim) {
    this.sim = sim;
    this.rng = rng;
    this.state = (cfg && cfg.initial) || 'Unoccupied';
    this.auto = true;
    this.quiet = false;                 /* pre-roll: no alarms, no writes */
    this.startWall = Date.now();
    this._last = new Map();
    this._lastPub = -Infinity;
    this._hbAt = 0; this.hb = 0;
    this.autoAlarms = new Map();        /* alarm id → sim time the model clears it */
    this.active = new Set();
    this.bias = new Map();              /* sensor tag → published − true at the last publish */
    this._init();
  }

  /* ── the core's model interface ── */
  states(): string[] { return ['Occupied', 'Unoccupied', 'Warmup', 'Cooldown', 'Stopped']; }
  alarmFor(): string | null { return null; }
  set(state: string, hold = true): string | null {
    if (!this.states().includes(state)) { throw Object.assign(new Error('unknown state ' + state), { status: 400 }); }
    const prev = this.state;
    this.state = state; this.auto = !hold;
    if (hold) { this.held = state; }
    this._publish(true);
    return prev === state ? null : state;
  }
  release(): void { this.auto = true; this.held = null; }
  settings(): Settings { return settingsOf(this.sim.cfg?.settings || {}); }

  tick(dtS: number): string | null {
    this.active = new Set(this.sim.alarms.list().filter(a => a.active && a.kind === 'catalog').map(a => a.id));
    this._commands();
    let left = dtS;
    while (left > 1e-9) { const d = Math.min(left, 10); this._step(d); left -= d; }
    this._publish(false);
    const ns = this.bld.state;
    if (ns !== this.state) { this.state = ns; return ns; }
    return null;
  }

  /* ── helpers ── */
  v(id: string, d: unknown): unknown { const x = this.sim.get(id); return x ? x.value : d; }
  sp(id: string, d: number, lo = -Infinity, hi = Infinity): number { return clamp(num(this.v(id, d), d), lo, hi); }
  on(id: string, d = true): boolean { const x = this.sim.get(id); return x ? !!x.value : d; }
  alarm(id: string): boolean { return this.active.has(id); }
  noise(sd: number): number { return sd * this.rng.normal(); }
  /* a sensor reading: the true value plus whatever a tag fault added at the last publish */
  sensed(id: string, trueV: number): number { const b = this.bias.get(id); return Number.isFinite(b) ? trueV + (b as number) : trueV; }

  /* plant clock: settings.clockStart (local time) or the wall clock at load, plus simulated time */
  clock(): Date {
    const s = this.settings();
    const t0 = s.clockStart ? Date.parse(String(s.clockStart).replace(/Z$/, '') + 'Z') : this.startWall + Number(s.utcOffsetH) * HOUR * 1000;
    return new Date((Number.isFinite(t0) ? t0 : this.startWall) + this.t * 1000);
  }

  _raise(id: string): void {
    if (this.quiet || this.active.has(id) || !this.sim.alarms.catalog.has(id)) { return; }
    this.sim.raiseAlarm(id);
    this.active.add(id);
  }
  _clear(id: string): void {
    if (this.quiet || !this.active.has(id)) { return; }
    this.sim.clearAlarm(id);
    this.active.delete(id);
  }
  _raiseAuto(id: string, minS: number, maxS: number): void {
    if (this.quiet || this.active.has(id) || !this.sim.alarms.catalog.has(id)) { return; }
    this._raise(id);
    this.autoAlarms.set(id, this.t + this.rng.uniform(minS, maxS));
  }

  _commands(): void {
    if (this.on('CMD_AlarmAck', false)) { this.sim.ackAllAlarms(); this._w('CMD_AlarmAck', false, true); }
    for (const n of AHUS) {
      if (this.on(`AHU${n}_FilterReset`, false)) { this.ahu[n].loading = 1; this._w(`AHU${n}_FilterReset`, false, true); }
      /* a tripped freeze stat is reset by switching the unit off once its mixed air has warmed up again */
      if (!this.on(`AHU${n}_Enable`) && this.ahu[n].mat > 40) { this._clear(n === 1 ? ALARM.FRZ1 : ALARM.FRZ2); }
    }
    const ovMin = num(this.settings().overrideMin, 120);
    /* override buttons: a rising edge starts the timer; on expiry the controller writes the coil back to 0 */
    for (const x of [...this.zones, ...this.lights] as Overridable[]) {
      const id = x.id + '_Override';
      const want = this.on(id, false);
      if (!want) { x.armed = false; x.overrideUntil = -Infinity; }
      else if (!x.armed) { x.armed = true; x.overrideUntil = this.t + ovMin * MIN; }
      else if (x.overrideUntil <= this.t) { x.armed = false; x.overrideUntil = -Infinity; this._w(id, false, true); }
    }
    for (const [id, at] of this.autoAlarms) {
      if (!this.active.has(id)) { this.autoAlarms.delete(id); continue; }
      if (this.t >= at) { this._clear(id); this.autoAlarms.delete(id); }
    }
  }

  /* ── initial building, then a pre-roll so every temperature and loop starts settled ── */
  _init(): void {
    this.t = 0;
    this.wx = { anomaly: 0, cloud: 0.8, oat: 60, rh: 60, wb: 55, solar: 0 };
    this.zones = ZONES.map(z => ({
      ...z, maxCfm: z.area * z.cfm, minCfm: z.area * z.cfm * 0.3, heatCfm: z.area * z.cfm * 0.5,
      T: 70, Tm: 70, Ts: 70, cfm: 0, cfmSP: 0, damper: 0, reheat: 0, dat: 70, co2: 450, people: 0, occSensor: false, lastSeen: -1e9,
      overrideUntil: -Infinity, mode: 0, cool: new Pi(30, 900), heat: new Pi(30, 900), alarmSince: { hi: null, lo: null }, heatSP: 70, coolSP: 74
    }));
    this.lights = LIGHTS.map(l => ({ ...l, level: 0, on: false, overrideUntil: -Infinity }));
    this.ahu = {
      1: { n: 1, mode: 0, fanState: 0, fanAt: 0, speed: 0, kw: 0, sat: 65, rat: 70, mat: 65, static: 0, oa: 0, cool: 0, heat: 0, cfm: 0, oaCfm: 0, coolBtu: 0, heatBtu: 0, loading: 1.6, frzSince: null, nightRun: false, econ: false, satSP: 55 },
      2: { n: 2, mode: 0, fanState: 0, fanAt: 0, speed: 0, kw: 0, sat: 65, rat: 70, mat: 65, static: 0, oa: 0, cool: 0, heat: 0, cfm: 0, oaCfm: 0, coolBtu: 0, heatBtu: 0, loading: 2.3, frzSince: null, nightRun: false, econ: false, satSP: 56 }
    };
    this.ch = { state: 0, since: 0, chws: 55, chwr: 56, tons: 0, kw: 0, kwpt: 0, gpm: 0, pumpSpeed: 0, pumpKw: 0, cws: 70, cwr: 70, ctSpeed: 0, ctKw: 0, cwpKw: 0, makeup: 0, demandSince: null, idleSince: 0, hiHeadSince: null };
    this.blr = { state: 0, since: 0, hws: 110, hwr: 105, hwsSP: 160, fire: 0, cfh: 0, gpm: 0, pumpKw: 0, mbh: 0, demandSince: null, idleSince: 0 };
    this.em = { kw: 0, kwh: 1843120, blockE: 0, blockT: 0, demand: 0, peak: 0, kwhToday: 0, pf: 0.9, volts: 480, amps: 0, hvac: 0, lighting: 0, plug: 0 };
    this.wm = { gpm: 0, dom: 3218450, ct: 912300, today: 0 };
    this.gm = { cfh: 0, therms: 48211.3, today: 0 };
    this.bld = { state: 'Unoccupied', mode: 0, occupied: false, people: 0, day: null };
    this.nextFaultAt = null;
    /* pre-roll 36 simulated hours from before "now" with alarms and writes off */
    this.quiet = true;
    this.t = -36 * HOUR;
    const z0 = this._weatherBase(this.clock());
    for (const z of this.zones) { z.T = z.Tm = clamp(z0.oat, 64, 78); }
    while (this.t < 0) { this._step(Math.min(10, -this.t)); }
    this.t = 0;
    this.quiet = false;
  }

  _dayKey(): string { return this.clock().toISOString().slice(0, 10); }

  /* ── weather ── */
  _weatherBase(d: Date): { oat: number; rh: number; solar: number } {
    const doy = (Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - Date.UTC(d.getUTCFullYear(), 0, 1)) / (DAY * 1000);
    /* interpolate the monthly normals between mid-months */
    const m = (doy / 365.25) * 12 - 0.5;
    const i0 = ((Math.floor(m) % 12) + 12) % 12, i1 = (i0 + 1) % 12, f = m - Math.floor(m);
    const N = (k: 0 | 1 | 2 | 3) => lerp(NORMALS[i0]![k], NORMALS[i1]![k], f);
    const hi = N(0), lo = N(1), rhMean = N(2), peak = N(3);
    const h = d.getUTCHours() + d.getUTCMinutes() / 60 + d.getUTCSeconds() / 3600;
    /* minimum near 06:00, maximum near 15:00 */
    const shape = h >= 6 && h < 15 ? 0.5 - 0.5 * Math.cos(Math.PI * (h - 6) / 9) : 0.5 + 0.5 * Math.cos(Math.PI * (((h - 15 + 24) % 24)) / 15);
    const oat = lo + (hi - lo) * shape;
    /* sun: day length by date (Columbus ~ 40° N), sinusoidal irradiance */
    const dayLen = 12.2 + 2.9 * Math.cos(2 * Math.PI * (doy - 172) / 365.25);
    const noon = 13.4;                                           /* solar noon on daylight time, roughly */
    const x = (h - (noon - dayLen / 2)) / dayLen;
    const solar = x > 0 && x < 1 ? peak * Math.sin(Math.PI * x) ** 1.3 : 0;
    return { oat, rh: clamp(rhMean + 22 * (0.5 - shape), 15, 98), solar };
  }

  _weather(dt: number): void {
    const s = this.settings();
    const vary = clamp(num(s.weatherVariability, 1), 0, 3);
    const w = this.wx;
    /* day-to-day anomaly (fronts): mean-reverting walk, sd about 6 °F over days */
    w.anomaly += (-w.anomaly * dt / (2.5 * DAY)) + this.noise(0.17 * Math.sqrt(dt / 60)) * vary;
    w.anomaly = clamp(w.anomaly, -18, 18);
    w.cloud = clamp(w.cloud + (0.75 - w.cloud) * dt / (6 * HOUR) + this.noise(0.012 * Math.sqrt(dt / 60)) * vary, 0.15, 1);
    const b = this._weatherBase(this.clock());
    w.oat = b.oat + w.anomaly + num(s.weatherOffsetF, 0);
    w.rh = clamp(b.rh - w.anomaly * 0.8 + (1 - w.cloud) * 15, 12, 100);
    w.solar = b.solar * w.cloud;
    w.wb = wetBulbF(w.oat, w.rh);
    /* the controller sees the sensors */
    w.oatS = this.sensed('WX_OAT', w.oat);
  }

  /* ── schedule and building mode ── */
  _schedule(): void {
    const s = this.settings();
    const d = this.clock();
    const dow = d.getUTCDay(), minute = d.getUTCHours() * 60 + d.getUTCMinutes();
    const start = this.sp('SP_OccStartMin', 420, 0, 1439), end = this.sp('SP_OccEndMin', 1080, 1, 1440);
    const days = Math.round(this.sp('SP_OccDays', 62, 0, 127));
    const occOn = (day: number) => !!(days & (1 << day));
    const occDay = occOn(dow);
    /* a start after the end is a night schedule: the hours after midnight belong to the day before */
    const occNow = start <= end ? occDay && minute >= start && minute < end : (occDay && minute >= start) || (occOn((dow + 6) % 7) && minute < end);
    let mode = occNow ? 1 : 0;
    /* optimal start: earlier the further the zones are from the occupied band (15 min per °F, 15..120 min) */
    if (!occNow && occDay && s.optimalStart !== false && minute < start) {
      const db = this.sp('SP_Deadband', 2, 0.5, 8) / 2;
      let worst = 0, dir = 0;
      for (const z of this.zones) {
        const sp = this.sp(z.id + '_SP', 72, 60, 85), t = z.Ts;
        const dev = t < sp - db ? (sp - db) - t : t > sp + db ? t - (sp + db) : 0;
        if (dev > worst) { worst = dev; dir = t < sp ? 1 : -1; }
      }
      const lead = clamp(worst * 15, 15, 120);
      const key = this._dayKey();
      /* once started, warmup / cooldown runs until the occupied period begins */
      if (this.bld.optDay === key) { mode = this.bld.optMode as number; }
      else if (worst > 0.5 && start - minute <= lead) { mode = dir > 0 ? 2 : 3; this.bld.optDay = key; this.bld.optMode = mode; }
    }
    if (!this.auto && this.held) { mode = ({ Occupied: 1, Unoccupied: 0, Warmup: 2, Cooldown: 3, Stopped: 4 } as Record<string, number>)[this.held] ?? mode; }
    if (this.alarm(ALARM.FIRE)) { mode = 5; }
    this.bld.mode = mode;
    this.bld.occupied = mode === 1;
    this.bld.state = mode === 5 ? 'Stopped' : ['Unoccupied', 'Occupied', 'Warmup', 'Cooldown', 'Stopped'][mode] as string;
    this.bld.dow = dow; this.bld.minute = minute; this.bld.start = start; this.bld.end = end; this.bld.occDay = occDay;
  }

  /* fraction of the zone's design occupancy present now */
  _occFraction(z: Zone): number {
    const b = this.bld;
    const overridden = z.overrideUntil > this.t;
    if (!b.occupied && !overridden) { return 0; }
    if (!b.occupied && overridden) { return 0.15; }
    const m = b.minute as number, s = b.start as number, e = b.end as number;
    /* minutes into and left of the occupied period, which may cross midnight */
    const into = s > e && m < s ? m - s + 1440 : m - s, left = s > e && m >= s ? e - m + 1440 : e - m;
    let f = clamp((into + 10) / 90, 0, 1) * clamp(left / 90, 0, 1);
    const h = m / 60;
    const lunch = h >= 11.75 && h < 13;
    if (z.kind === 'break') { f = lunch ? 1 : f * 0.15 + (h >= 9.75 && h < 10.25 ? 0.5 : 0) + (h >= 14.75 && h < 15.25 ? 0.5 : 0); }
    else if (z.kind === 'meeting') { f = f * ([9, 10, 11, 13, 14, 15].includes(Math.floor(h)) && (m % 60) < 50 ? 0.85 : 0.1); }
    else if (lunch) { f *= z.kind === 'production' ? 0.15 : 0.55; }
    return clamp(f, 0, 1);
  }

  /* ── one integration step (≤ 10 s) ── */
  _step(dt: number): void {
    this.t += dt;
    const day = this._dayKey();
    if (day !== this.bld.day) {
      if (this.bld.day) { this.em.kwhToday = 0; this.em.peak = 0; this.wm.today = 0; this.gm.today = 0; }
      this.bld.day = day;
    }
    const s = this.settings();
    this._weather(dt);
    for (const z of this.zones) { z.Ts = this.sensed(z.id + '_Temp', z.T); }
    this._schedule();
    this._randomFaults(s);
    for (const n of AHUS) { this._ahuMode(this.ahu[n], s); }
    for (const z of this.zones) { this._vav(z, dt, s); }
    for (const n of AHUS) { this._ahu(this.ahu[n], dt, s); }
    this._lighting(dt, s);
    this.avgMass = this.zones.reduce((x, z) => x + z.Tm * z.area, 0) / this.zones.reduce((x, z) => x + z.area, 0);
    for (const z of this.zones) { this._zone(z, dt); }
    this._chiller(dt, s);
    this._boiler(dt, s);
    this._meters(dt, s);
    this._zoneAlarms(dt, s);
  }

  _randomFaults(s: Settings): void {
    if (this.quiet || !s.autoFaults) { this.nextFaultAt = null; return; }
    const mtbf = Math.max(0.1, num(s.equipmentMtbfDays, 20)) * DAY;
    if (this.nextFaultAt === null) { this.nextFaultAt = this.t + this.rng.exp(mtbf); }
    if (this.t < this.nextFaultAt) { return; }
    const id = this.rng.pick(RANDOM_FAULTS);
    this._raiseAuto(id, 20 * MIN, 90 * MIN);
    this.nextFaultAt = null;
  }

  /* AHU run decision: schedule, night cycle, safeties */
  _ahuMode(a: Ahu, _s: Settings): void {
    const b = this.bld;
    const zs = this.zones.filter(z => z.ahu === a.n);
    const failed = this.alarm(a.n === 1 ? ALARM.SF1 : ALARM.SF2);
    const freeze = this.alarm(a.n === 1 ? ALARM.FRZ1 : ALARM.FRZ2);
    const enabled = this.on(`AHU${a.n}_Enable`, true);
    let mode: number;
    if (b.mode === 5 || freeze) { mode = 5; }
    else if (!enabled || b.mode === 4) { mode = 0; }
    else if (b.mode === 1) { mode = 1; }
    else if (b.mode === 2) { mode = 3; }
    else if (b.mode === 3) { mode = 4; }
    else {
      /* unoccupied: zone overrides run the unit as occupied; otherwise night cycle on the setbacks */
      if (zs.some(z => z.overrideUntil > this.t)) { mode = 1; }
      else {
        const lo = this.sp('SP_UnoccHeat', 60, 40, 75), hi = this.sp('SP_UnoccCool', 85, 70, 100);
        if (!a.nightRun && zs.some(z => z.Ts < lo - 0.5 || z.Ts > hi + 0.5)) { a.nightRun = true; }
        if (a.nightRun && zs.every(z => z.Ts > lo + 1.5 && z.Ts < hi - 1.5)) { a.nightRun = false; }
        mode = a.nightRun ? 2 : 0;
      }
    }
    if (mode !== 2) { a.nightRun = false; }
    a.mode = mode;
    a.fanCmd = mode >= 1 && mode <= 4;
    a.failed = failed;
  }

  /* VAV box: cooling and heating PI loops on the sensed space temperature */
  _vav(z: Zone, dt: number, _s: Settings): void {
    const a = this.ahu[z.ahu];
    const db = this.sp('SP_Deadband', 2, 0.5, 8) / 2;
    const sp = this.sp(z.id + '_SP', 72, 60, 85);
    /* occupied setpoints: the schedule (and warmup / cooldown, which aim at them) or this zone's own override */
    const occ = [1, 2, 3].includes(this.bld.mode) || z.overrideUntil > this.t;
    z.occMode = this.bld.mode === 1 || z.overrideUntil > this.t;
    if (occ) { z.heatSP = sp - db; z.coolSP = sp + db; }
    else { z.heatSP = this.sp('SP_UnoccHeat', 60, 40, 75); z.coolSP = this.sp('SP_UnoccCool', 85, 70, 100); }
    const air = a.fanState === 2;
    /* warmup supplies warm air: only the heating loop runs, and it sets the airflow; cooldown: no reheat */
    const warmup = a.mode === 3;
    const c = z.cool.run(z.Ts - z.coolSP, dt, air && !warmup);
    const h = z.heat.run(z.heatSP - z.Ts, dt, air && c <= 0 && a.mode !== 4);
    const minCfm = occ && !warmup ? z.minCfm : 0;
    let sp2: number;
    if (!air) { sp2 = 0; z.mode = 0; }
    else if (warmup) { sp2 = (h / 100) * z.maxCfm; z.mode = h > 0 ? 3 : 1; }
    else if (c > 0) { sp2 = minCfm + (c / 100) * (z.maxCfm - minCfm); z.mode = 2; }
    else if (h > 0) { sp2 = Math.max(minCfm, z.minCfm) + clamp((h - 50) / 50, 0, 1) * (z.heatCfm - z.minCfm); z.mode = 3; }
    else { sp2 = minCfm; z.mode = 1; }
    z.cfmSP = sp2;
    z.reheat = air && !warmup ? h : 0;
    /* delivered airflow follows the setpoint, limited by the duct static the fan holds */
    const staticRatio = air ? clamp(a.static / Math.max(0.3, a.staticSP || 1.5), 0, 1.1) : 0;
    z.cfm = lag(z.cfm, sp2 * Math.sqrt(staticRatio), dt, 20);
    z.damper = air ? clamp(sp2 / z.maxCfm * 80 / Math.max(0.35, Math.sqrt(staticRatio)) + (sp2 > 0 ? 8 : 0), 0, 100) : (occ ? 15 : 0);
    const hw = this.blr.avail ?? 0;
    const target = air ? a.sat + (z.reheat / 100) * 40 * hw : z.T;
    z.dat = lag(z.dat, Math.min(target, 100), dt, 60);
  }

  /* air handler: economizer, mixed air, coils, fan, duct static, filter */
  _ahu(a: Ahu, dt: number, s: Settings): void {
    const d = AHU_DESIGN[a.n];
    const zs = this.zones.filter(z => z.ahu === a.n);
    /* warmup: heat only, 85 °F supply, outside air closed; otherwise the supply air setpoint */
    a.satSP = a.mode === 3 ? 85 : this.sp(`AHU${a.n}_SATSP`, 55, 45, 75);
    a.staticSP = this.sp(`AHU${a.n}_StaticSP`, 1.5, 0.3, 4);
    /* fan: start, proof after 15 s, failure */
    if (!a.fanCmd || a.failed) { a.fanState = a.failed && a.fanCmd ? 3 : 0; }
    else if (a.fanState === 0 || a.fanState === 3) { a.fanState = 1; a.fanAt = this.t; }
    else if (a.fanState === 1 && this.t - a.fanAt >= 15) { a.fanState = 2; }
    const run = a.fanState === 2;
    const demand = zs.reduce((x, z) => x + z.cfmSP, 0);
    const flow = run ? zs.reduce((x, z) => x + z.cfm, 0) : 0;
    const ratio = flow / d.cfm;
    /* filter: loading grows with the air through it */
    if (run) { a.loading += num(s.filterLoadingPerDay, 0.02) * Math.max(0.2, ratio) * dt / DAY; }
    a.filterDP = run ? d.cleanDP * a.loading * (0.4 + 0.6 * ratio * ratio) : 0;
    const extra = (a.filterDP - d.cleanDP * (0.4 + 0.6 * ratio * ratio)) / (a.staticSP + 1.5);
    const need = (demand / d.cfm) * 100 * Math.sqrt(1 + Math.max(0, extra));
    const target = a.fanCmd && !a.failed ? clamp(need, 25, 100) : 0;
    a.speed = lag(a.speed, target, dt, a.fanCmd ? 25 : 10);
    a.static = run ? (need > 100 ? a.staticSP * (100 / need) ** 2 : a.staticSP) : 0;
    a.kw = run ? d.kw * (a.speed / 100) ** 3 * (1 + Math.max(0, extra)) + 0.3 : 0;
    a.cfm = flow;
    /* return air: airflow-weighted zones + plenum gain from lights */
    const wsum = zs.reduce((x, z) => x + Math.max(1, z.cfm), 0);
    a.rat = zs.reduce((x, z) => x + z.T * Math.max(1, z.cfm), 0) / wsum + (run ? 1.2 : 0);
    /* outside air: minimum while occupied, economizer when it is cool enough, closed otherwise */
    const oat = this.wx.oat, oatS = this.wx.oatS as number;
    const minOA = (a.mode === 1 || a.mode === 4) ? this.sp('SP_MinOAPct', 20, 0, 100) / 100 : 0;
    let f = minOA;
    a.econ = false;
    const econOk = run && (a.mode === 1 || a.mode === 4 || a.mode === 2) && a.satSP < 70 && oatS < num(s.econHighLimitF, 65) && oatS < a.rat - 2;
    if (econOk) {
      const need2 = (a.rat + 1.5 - a.satSP) / Math.max(0.5, a.rat - oatS);
      const fe = clamp(need2, minOA, 1);
      if (fe > minOA + 0.01) { f = fe; a.econ = true; }
    }
    if (!run) { f = 0; }
    a.oa = lag(a.oa, f * 100, dt, 30);
    const fo = a.oa / 100;
    a.mat = run ? fo * oat + (1 - fo) * a.rat : lerp(a.mat, a.rat, 1 - Math.exp(-dt / 600));
    a.oaCfm = flow * fo;
    /* coils: hot water preheat and chilled water cooling, limited by what the plants deliver */
    const fanHeat = run ? 1.0 + 0.6 * ratio : 0;
    const hw = this.blr.avail ?? 0, chw = this.ch.avail ?? 0;
    const heatNeed = a.satSP - (a.mat + fanHeat);
    const coolNeed = a.mat + fanHeat - a.satSP;
    a.heat = run && heatNeed > 0 ? clamp(heatNeed / (45 * Math.max(0.05, hw)) * 100, 0, 100) : 0;
    /* no cooling in warmup, and none while the chilled water plant is locked out on outside air */
    const coolOk = a.mode !== 3 && this.ch.state !== 4;
    a.cool = run && coolOk && coolNeed > 0 ? clamp(coolNeed / (35 * Math.max(0.05, chw)) * 100, 0, 100) : 0;
    const dHeat = (a.heat / 100) * 45 * hw, dCool = (a.cool / 100) * 35 * chw;
    const satT = run ? a.mat + fanHeat + dHeat - dCool : a.rat;
    a.sat = lag(a.sat, satT, dt, run ? 90 : 900);
    a.coolBtu = run ? 1.08 * flow * dCool * (1.15 + 0.25 * clamp((this.wx.oat - 65) / 25, 0, 1) * fo) : 0;
    a.heatBtu = run ? 1.08 * flow * dHeat : 0;
    /* freeze stat: mixed air below 38 °F for a minute trips the unit (latched until reset) */
    if (run && a.mat < 38) { a.frzSince ??= this.t; if (this.t - a.frzSince >= 60) { this._raise(a.n === 1 ? ALARM.FRZ1 : ALARM.FRZ2); } }
    else { a.frzSince = null; }
  }

  _lighting(_dt: number, _s: Settings): void {
    const b = this.bld;
    for (const l of this.lights) {
      const ov = l.overrideUntil > this.t;
      if (l.id === 'LTEXT') {
        l.on = this.wx.solar < 25 || ov;
        l.level = l.on ? ((b.minute as number) >= 23 * 60 || (b.minute as number) < 5 * 60 ? 50 : 100) : 0;
        continue;
      }
      const z = this.zones.find(x => x.id === l.zone)!;
      if (z.occSensor) { z.lastSeen = this.t; }
      const recent = this.t - z.lastSeen < 15 * MIN;
      const sched = b.occupied || z.overrideUntil > this.t;
      l.on = ov || (sched && recent);
      const daylight = l.perimeter ? clamp(this.wx.solar / 700, 0, 1) * 45 : 0;
      l.level = l.on ? Math.round(clamp(100 - daylight, 30, 100)) : 0;
    }
  }

  _zone(z: Zone, dt: number): void {
    const f = this._occFraction(z);
    const maxP = z.area * z.density;
    const target = maxP * f;
    if (this.rng.chance(Math.min(1, dt / 120))) { z.people = Math.max(0, Math.round(target + this.noise(Math.sqrt(target) * 0.5))); }
    if (f === 0) { z.people = 0; }
    z.occSensor = z.people > 0;
    const l = this.lights.find(x => x.id === z.light);
    const plugF = this.bld.occupied ? 0.35 + 0.65 * (z.kind === 'production' ? Math.min(1, f * 1.4) : f) : (z.kind === 'lab' ? 0.25 : 0.12);
    z.plugW = z.plug * z.area * plugF;
    const qPeople = z.people * 250;
    const qPlug = z.plugW * 3.412;
    const qLights = l ? l.kw * 1000 * (l.level / 100) * 3.412 * 0.8 : 0;     /* 20 % to the plenum */
    const qSolar = z.area * z.solar * this.wx.solar;
    const qEnv = z.ua * z.area * (this.wx.oat - z.T);
    const qAir = 1.08 * z.cfm * (z.dat - z.T);
    /* two nodes: room air (fast) and the building mass (slow); half the internal and solar gains are radiant
       and land on the mass; the mass also exchanges heat with the neighbouring zones (building average) */
    const gains = qPeople + qPlug + qLights + qSolar;
    const qMass = z.area * 0.6 * (z.Tm - z.T);
    const qNbr = z.area * 0.4 * (this.avgMass - z.Tm);
    const dtH = Math.min(dt, 10) / HOUR;
    z.T += (0.5 * gains + qEnv + qAir + qMass) * dtH / (z.area * 0.5);
    z.Tm += (0.5 * gains - qMass + qNbr) * dtH / (z.area * 6);
    /* CO2: people generate, supply air dilutes with its outside-air fraction */
    const a = this.ahu[z.ahu];
    const oaFrac = a.oa / 100;
    /* steady state: 420 ppm outdoors + 0.0106 cfm of CO2 per person diluted by the zone's outside air */
    const oaCfm = z.cfm * oaFrac + z.area * 0.03;                                     /* plus infiltration */
    const ss = 420 + z.people * 0.0106 * 1e6 / Math.max(20, oaCfm);
    z.co2 = lag(z.co2, ss, dt, 20 * MIN);
  }

  _chiller(dt: number, s: Settings): void {
    const c = this.ch;
    const load = (this.ahu[1].coolBtu + this.ahu[2].coolBtu) / 12000;
    const wantCool = this.ahu[1].cool > 8 || this.ahu[2].cool > 8;
    if (wantCool) { c.demandSince ??= this.t; c.idleSince = this.t; } else { c.demandSince = null; }
    const lockout = (this.wx.oatS as number) < num(s.chillerLockoutF, 50);
    const enable = this.on('CH1_Enable', true);
    const tripped = this.alarm(ALARM.CH) || this.alarm(ALARM.CHWP);
    const demand = enable && !lockout && (wantCool ? this.t - (c.demandSince as number) >= 3 * MIN : this.t - c.idleSince < 15 * MIN);
    if (tripped) { c.state = 3; }
    else if (!demand) { c.state = lockout && enable ? 4 : 0; }
    else if (c.state === 0 || c.state === 3 || c.state === 4) { c.state = 1; c.since = this.t; }
    else if (c.state === 1 && this.t - c.since >= 2 * MIN) { c.state = 2; }
    const pumps = c.state === 1 || c.state === 2 || (c.state === 3 && !this.alarm(ALARM.CHWP) && demand);
    const chwPump = pumps && !this.alarm(ALARM.CHWP);
    const running = c.state === 2;
    const spCHWS = this.sp('SP_CHWS', 44, 36, 60);
    c.tons = running ? load : 0;
    const plr = c.tons / CH_CAP_TONS;
    /* running: holds its setpoint until the load exceeds capacity; off: the loop warms toward its return (or the plant room) */
    const target = running ? spCHWS + Math.max(0, c.tons - CH_CAP_TONS) / CH_CAP_TONS * 25 : (chwPump ? c.chwr : 68);
    c.chws = lag(c.chws, target, dt, running ? 240 : 1500);
    c.gpm = chwPump ? Math.max(140, Math.min(CHW_DESIGN_GPM * 1.1, load * 24 / 10)) : 0;
    c.pumpSpeed = chwPump ? clamp(c.gpm / CHW_DESIGN_GPM * 100, 35, 100) : 0;
    c.pumpKw = chwPump ? 15 * (c.pumpSpeed / 100) ** 3 + 0.4 : 0;
    c.chwr = chwPump ? c.chws + (load * 24) / Math.max(1, c.gpm) : lag(c.chwr, 68, dt, 1800);
    c.avail = chwPump ? clamp((62 - c.chws) / 18, 0, 1) : 0;
    /* condenser water and the tower */
    const cwPump = pumps;
    c.kwpt = running ? 0.55 * (1 + 0.02 * (c.cws - 85)) * (1 + 0.45 * (1 - Math.min(1, plr)) ** 2) : 0;
    c.kw = running ? Math.max(8, c.tons * c.kwpt) : 0;
    const reject = c.tons * 12000 + c.kw * 3412;
    const range = cwPump ? reject / (500 * CW_GPM) : 0;
    const wb = this.wx.wb;
    const loadF = clamp(reject / (CH_CAP_TONS * 15000), 0, 1.3);
    const spCWS = Math.max(this.sp('SP_CWS', 80, 60, 95), wb + 4);
    let speed = cwPump ? clamp(((3 + 9 * loadF) / Math.max(0.5, spCWS - wb) - 0.25) / 0.75, 0, 1) : 0;
    if (speed < 0.15) { speed = 0; }
    if (this.alarm(ALARM.CT)) { speed = 0; }
    c.ctSpeed = lag(c.ctSpeed, speed * 100, dt, 30);
    const approach = (3 + 9 * loadF) / (0.25 + 0.75 * c.ctSpeed / 100);
    c.cws = lag(c.cws, cwPump ? wb + approach : Math.max(wb, lerp(this.wx.oat, 70, 0.5)), dt, cwPump ? 180 : 3600);
    c.cwr = c.cws + range;
    c.ctKw = 30 * (c.ctSpeed / 100) ** 3;
    c.cwpKw = cwPump ? 22 : 0;
    c.makeup = cwPump ? 0.00085 * CW_GPM * range * 1.33 + 0.2 : 0;
    /* high head pressure: condenser water above 95 °F for 2 minutes trips the chiller (auto reset in 15 min) */
    if (running && c.cws > 95) { c.hiHeadSince ??= this.t; if (this.t - c.hiHeadSince >= 2 * MIN) { this._raiseAuto(ALARM.CH, 15 * MIN, 15 * MIN); } }
    else { c.hiHeadSince = null; }
    c.chwPump = chwPump; c.cwPump = cwPump;
  }

  _boiler(dt: number, s: Settings): void {
    const b = this.blr;
    const reheat = this.zones.reduce((x, z) => x + (z.reheat > 0 && z.cfm > 0 ? 1.08 * z.cfm * Math.max(0, z.dat - this.ahu[z.ahu].sat) : 0), 0);
    const load = this.ahu[1].heatBtu + this.ahu[2].heatBtu + reheat;
    const wantHeat = this.ahu[1].heat > 3 || this.ahu[2].heat > 3 || this.zones.some(z => z.reheat > 5);
    if (wantHeat) { b.demandSince ??= this.t; b.idleSince = this.t; } else { b.demandSince = null; }
    const lockout = (this.wx.oatS as number) > num(s.boilerLockoutF, 65);
    const enable = this.on('BLR1_Enable', true);
    const demand = enable && !lockout && (wantHeat ? this.t - (b.demandSince as number) >= MIN : this.t - b.idleSince < 20 * MIN);
    if (this.alarm(ALARM.BLR)) { b.state = 3; }
    else if (!demand) { b.state = lockout && enable ? 4 : 0; }
    else if (b.state === 0 || b.state === 3 || b.state === 4) { b.state = 1; b.since = this.t; }
    else if (b.state === 1 && this.t - b.since >= 90) { b.state = 2; }
    const pump = enable && (demand || (this.wx.oatS as number) < 40 || b.state === 3);
    const max = this.sp('SP_HWSMax', 180, 140, 200);
    b.hwsSP = clamp(lerp(max, 140, clamp((this.wx.oatS as number) / 60, 0, 1)), 120, 200);
    const firing = b.state === 2;
    const out = firing ? Math.min(load, BLR_CAP_MBH * 1000) : 0;
    b.mbh = load / 1000;
    b.fire = firing ? clamp(Math.max(load / (BLR_CAP_MBH * 1000), 0.2) * 100, 20, 100) : 0;
    const over = firing ? Math.max(0, load - BLR_CAP_MBH * 1000) / (BLR_CAP_MBH * 1000) * 40 : 0;
    b.hws = lag(b.hws, firing ? b.hwsSP - over : (pump ? b.hwr : 75), dt, firing ? 300 : 2400);
    b.gpm = pump ? HW_GPM_DESIGN : 0;
    b.pumpKw = pump ? 5.5 : 0;
    b.hwr = pump ? b.hws - load / (500 * b.gpm) : lag(b.hwr, 75, dt, 2400);
    b.avail = pump ? clamp((b.hws - 85) / 55, 0, 1) : 0;
    b.cfh = firing ? (Math.max(out, b.fire / 100 * BLR_CAP_MBH * 1000) / 0.86) / 1030 : 0;
    b.pump = pump;
  }

  _meters(dt: number, _s: Settings): void {
    const e = this.em, c = this.ch, b = this.blr;
    e.lighting = this.lights.reduce((x, l) => x + l.kw * l.level / 100, 0);
    e.hvac = this.ahu[1].kw + this.ahu[2].kw + c.kw + c.pumpKw + c.cwpKw + c.ctKw + b.pumpKw + 1.2;
    e.plug = 22 + this.zones.reduce((x, z) => x + (z.plugW as number) / 1000, 0);
    e.kw = e.hvac + e.lighting + e.plug + 3;
    const kwh = e.kw * dt / HOUR;
    e.kwh += kwh; e.kwhToday += kwh;
    e.blockE += kwh; e.blockT += dt;
    if (e.blockT >= 15 * MIN) { e.demand = e.blockE * HOUR / e.blockT; e.peak = Math.max(e.peak, e.demand); e.blockE = 0; e.blockT = 0; }
    e.pf = clamp(0.86 + 0.08 * clamp(e.kw / 400, 0, 1), 0.8, 0.98);
    e.volts = 480;
    e.amps = e.kw * 1000 / (1.732 * e.volts * e.pf);
    /* water: people plus a base, and the tower makeup */
    const people = this.zones.reduce((x, z) => x + z.people, 0);
    this.bld.people = people;
    const w = this.wm;
    w.gpm = Math.max(0, 0.15 + people * 0.018 + (people > 0 && this.rng.chance(Math.min(1, dt / 90)) ? this.rng.uniform(0, 3) : 0));
    w.dom += w.gpm * dt / MIN;
    w.ct += c.makeup * dt / MIN;
    w.today += (w.gpm + c.makeup) * dt / MIN;
    /* gas: the boiler plus a domestic water heater while occupied */
    const g = this.gm;
    g.cfh = b.cfh + (this.bld.occupied ? 40 : 8);
    const th = g.cfh * 1030 / 100000 * dt / HOUR;
    g.therms += th; g.today += th;
  }

  _zoneAlarms(_dt: number, s: Settings): void {
    if (this.quiet) { return; }
    const dev = num(s.zoneAlarmDevF, 4), delay = num(s.zoneAlarmDelayMin, 10) * MIN;
    for (const z of this.zones) {
      const hiId = z.id + '_HI_TEMP', loId = z.id + '_LO_TEMP';
      const watch = z.occMode && this.bld.mode !== 5;
      const hi = watch && z.Ts > z.coolSP + dev, lo = watch && z.Ts < z.heatSP - dev;
      if (hi) { z.alarmSince.hi ??= this.t; if (this.t - z.alarmSince.hi >= delay) { this._raise(hiId); } }
      else { z.alarmSince.hi = null; if (!watch || z.Ts < z.coolSP + dev - 1) { this._clear(hiId); } }
      if (lo) { z.alarmSince.lo ??= this.t; if (this.t - z.alarmSince.lo >= delay) { this._raise(loId); } }
      else { z.alarmSince.lo = null; if (!watch || z.Ts > z.heatSP - dev + 1) { this._clear(loId); } }
    }
  }

  /* ── outputs ── */
  _w(id: string, v: unknown, force = false): void {
    if (this.quiet && !force) { return; }
    const tag = this.sim.tag(id);
    if (!tag) { return; }
    if (typeof v === 'number' && !Number.isInteger(v)) { const p = 10 ** (tag.decimals ?? 3); v = Math.round(v * p) / p; }
    if (!force && Object.is(this._last.get(id), v)) { return; }
    this._last.set(id, v);
    try { this.sim.write(id, v, 'model'); } catch { /* tag type changed */ }
  }

  /* a sensor output: remember how far the published value (tag faults) sits from the truth */
  _sensor(id: string, trueV: number): void {
    const cur = this.sim.get(id);
    const last = this._last.get(id);
    if (cur && typeof cur.value === 'number' && Number.isFinite(cur.value) && typeof last === 'number') {
      const b = cur.value - last;
      this.bias.set(id, Math.abs(b) > 1e-6 ? b : 0);
    } else if (cur && cur.quality === 'bad') { this.bias.set(id, NaN); } else { this.bias.set(id, 0); }
    this._w(id, trueV);
  }

  _publish(force: boolean): void {
    if (this.quiet) { return; }
    const now = this.sim.clock();
    if (!force && now - this._lastPub < 250) { return; }
    this._lastPub = now;
    if (now - this._hbAt >= 1000) { this._hbAt = now; this.hb = (this.hb + 1) & 0xFFFF; }
    const w = (id: string, v: unknown) => this._w(id, v);
    const n = this.noise.bind(this);
    const s = this.settings();
    const b = this.bld;

    /* building */
    const all = this.sim.alarms?.list().filter(a => a.active) || [];
    const top = [...all].sort((x, y) => y.severity - x.severity || y.activeAt - x.activeAt)[0];
    w('BLD_Mode', b.mode); w('BLD_ModeText', BLD_MODES[b.mode]);
    w('BLD_AlarmCount', all.length); w('BLD_AlarmCode', top ? (parseInt(String(top.code).replace(/\D/g, ''), 10) || 999) : 0);
    w('BLD_AlarmText', top ? String(top.text).slice(0, 40) : 'No active alarms'); w('BLD_AlarmActive', all.length > 0);
    w('BLD_Heartbeat', this.hb); w('BLD_Occupied', b.mode === 1); w('BLD_FireAlarm', this.alarm(ALARM.FIRE));
    w('BLD_DayOfWeek', b.dow); w('BLD_MinuteOfDay', b.minute);
    w('BLD_People', b.people); w('BLD_OccupiedZones', this.zones.filter(z => z.occSensor).length);
    w('BLD_AvgZoneTemp', this.zones.reduce((x, z) => x + z.T * z.area, 0) / this.zones.reduce((x, z) => x + z.area, 0));
    this._sensor('WX_OAT', this.wx.oat + n(0.05)); w('WX_OARH', this.wx.rh); w('WX_WetBulb', this.wx.wb); w('WX_Solar', Math.round(this.wx.solar));

    /* air handlers */
    for (const k of AHUS) {
      const a = this.ahu[k], p = `AHU${k}_`;
      const run = a.fanState === 2;
      w(p + 'Mode', a.mode); w(p + 'ModeText', AHU_MODES[a.mode]); w(p + 'FanState', a.fanState); w(p + 'FanStatus', run);
      w(p + 'SAT', a.sat + n(0.05)); w(p + 'RAT', a.rat + n(0.05)); w(p + 'MAT', a.mat + n(0.05)); w(p + 'SATSPActive', a.satSP);
      w(p + 'FanSpeed', a.fanState ? a.speed : 0); w(p + 'FanKW', a.kw); w(p + 'DuctStatic', run ? Math.max(0, a.static + n(0.01)) : 0);
      w(p + 'FilterDP', run ? Math.max(0, (a.filterDP as number) + n(0.004)) : 0);
      w(p + 'OADamper', a.oa); w(p + 'RADamper', run ? 100 - a.oa : 0); w(p + 'CoolValve', a.cool); w(p + 'HeatValve', a.heat);
      w(p + 'SupplyCFM', a.cfm); w(p + 'OutdoorCFM', a.oaCfm); w(p + 'CoolingTons', a.coolBtu / 12000); w(p + 'HeatingMBH', a.heatBtu / 1000);
      w(p + 'Economizer', a.econ);
      const dp = this.sim.get(p + 'FilterDP')?.value;
      w(p + 'FilterDirty', run && num(dp, 0) >= num(s.filterAlarmInWC, 1));
      w(p + 'FreezeStat', this.alarm(k === 1 ? ALARM.FRZ1 : ALARM.FRZ2));
    }

    /* zones */
    for (const z of this.zones) {
      const p = z.id + '_';
      this._sensor(p + 'Temp', z.T + n(0.03));
      w(p + 'HeatSP', z.heatSP); w(p + 'CoolSP', z.coolSP); w(p + 'CFM', z.cfm); w(p + 'CFMSP', z.cfmSP); w(p + 'Damper', z.damper);
      w(p + 'Reheat', z.reheat); w(p + 'DAT', z.dat + n(0.05)); w(p + 'CO2', z.co2 + n(3)); w(p + 'People', z.people); w(p + 'Mode', z.mode);
      w(p + 'Occupied', z.occSensor);
    }

    /* central plant */
    const c = this.ch, bl = this.blr;
    w('CH1_State', c.state); w('CH1_StateText', CH_STATES[c.state]); w('CH1_Running', c.state === 2);
    w('CH1_CHWS', c.chws + n(0.03)); w('CH1_CHWR', c.chwr + n(0.03)); w('CH1_Tons', c.tons); w('CH1_LoadPct', c.tons / CH_CAP_TONS * 100);
    w('CH1_KW', c.kw); w('CH1_KWPerTon', c.kwpt); w('CHW_GPM', c.gpm); w('CHWP1_Speed', c.pumpSpeed); w('CHWP1_KW', c.pumpKw); w('CHWP1_Running', !!c.chwPump);
    w('CT1_CWS', c.cws + n(0.03)); w('CT1_CWR', c.cwr + n(0.03)); w('CT1_FanSpeed', c.ctSpeed); w('CT1_FanKW', c.ctKw); w('CT1_FanRunning', c.ctSpeed > 1);
    w('CWP1_KW', c.cwpKw); w('CWP1_Running', !!c.cwPump); w('CT1_MakeupGPM', c.makeup);
    w('BLR1_State', bl.state); w('BLR1_StateText', BLR_STATES[bl.state]); w('BLR1_Firing', bl.state === 2);
    w('BLR1_HWS', bl.hws + n(0.05)); w('BLR1_HWR', bl.hwr + n(0.05)); w('BLR1_HWSSP', bl.hwsSP); w('BLR1_FiringRate', bl.fire);
    w('BLR1_GasCFH', bl.cfh); w('HW_GPM', bl.gpm); w('HWP1_KW', bl.pumpKw); w('HWP1_Running', !!bl.pump); w('BLR1_LoadMBH', bl.mbh);

    /* lighting */
    for (const l of this.lights) {
      w(l.id + '_Level', l.level); w(l.id + '_KW', l.kw * l.level / 100); w(l.id + '_On', l.on);
    }

    /* meters */
    const e = this.em;
    w('EM_KW', e.kw + n(0.3)); w('EM_KWh', Math.floor(e.kwh) >>> 0); w('EM_DemandKW', e.demand); w('EM_PeakKW', e.peak);
    w('EM_PF', e.pf); w('EM_VoltsLL', e.volts + n(0.6)); w('EM_Amps', e.amps); w('EM_HVACKW', e.hvac); w('EM_LightingKW', e.lighting); w('EM_PlugKW', e.plug);
    w('EM_KWhToday', e.kwhToday);
    w('WM_DomGPM', this.wm.gpm); w('WM_DomTotalGal', Math.floor(this.wm.dom) >>> 0); w('WM_CTTotalGal', Math.floor(this.wm.ct) >>> 0); w('WM_GalToday', this.wm.today);
    w('GM_CFH', this.gm.cfh); w('GM_Therms', this.gm.therms); w('GM_ThermsToday', this.gm.today);
  }
}
