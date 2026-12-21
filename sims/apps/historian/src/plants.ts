/*
 * What the historian holds: three sites from three of the equipment simulators, the tags taken from each, how each
 * asset runs over a week (shifts, breaks, cleaning, unplanned stops) and how each tag behaves. Tag names, units,
 * ranges and alarm limits come from the simulators' presets through catalog/tags.json (tools/make-catalog.mjs);
 * everything here is this historian's own model of a plausible past, not the simulators' engines.
 *
 * Time: all three plants are on US Eastern time. The model uses a fixed UTC-5 (no daylight saving), so a shift that
 * starts at 06:00 starts at 11:00 UTC all year.
 */

/* an asset state: IDLE, RUN, DOWN (an unplanned stop), BREAK, CIP, CHANGEOVER */
export type AssetState = string;
/* a window of a schedule: from-to local time (HH:MM) on its days (0 Sunday … 6 Saturday; every day when absent) */
export interface ScheduleWindow { from: string; to: string; state: AssetState; days?: number[] }
export interface Schedule {
  base: AssetState;
  windows: ScheduleWindow[];
  stops?: { perDay: number; min: number; max: number };
  alarmsWhen?: AssetState[];
}
/* every `every` days (offset = day index mod every), at a local time, for some minutes */
export interface Recurring { every: number; offset: number; at: string; minutes: number }
export interface Excursion extends Recurring { to: number }
export interface Gap extends Recurring { asset: string }
export interface Site { site: string; app: string; preset: string; protocol: string; endpoint: string; title: string }

/* [mean, sigma] */
export type Level = [number, number];
interface SpecCommon { min?: number; max?: number; excursions?: Excursion[]; uncertain?: Recurring[] }
export interface AnalogSpec extends SpecCommon {
  kind: 'analog'; run: Level; idle?: Level; states?: Record<AssetState, Level>; tau?: number;
  daily?: { amp: number; peak: number }; jitter?: number;
}
export interface ProfileSpec extends SpecCommon {
  kind: 'profile'; cycle: number; offset: number; points: [number, number][]; noise: number; gate?: boolean; idle?: Level;
}
export interface LevelSpec extends SpecCommon { kind: 'level'; period: number; low: number; high: number; noise: number }
export interface StateSpec extends SpecCommon { kind: 'state'; codes: Record<AssetState, number> }
export type TagSpec = AnalogSpec | ProfileSpec | LevelSpec | StateSpec;

export const TZ_OFFSET_MIN = -300;
export const TZ_LABEL = 'UTC-5 (US Eastern standard time, no DST)';

export const SITES: Site[] = [
  { site: 'BARDSTOWN', app: 'modbus-distillery', preset: 'acme-bardstown', protocol: 'Modbus TCP', endpoint: 'localhost:5593', title: 'ACME Distilling, Bardstown KY (bourbon distillery)' },
  { site: 'DETROIT', app: 'opcua-food-plant', preset: 'dairy-plant', protocol: 'OPC UA', endpoint: 'opc.tcp://localhost:4841', title: 'Dairy plant, Detroit MI (fluid milk)' },
  { site: 'SPARTANBURG', app: 'mqtt-auto-plant', preset: 'acme-spartanburg', protocol: 'MQTT (UNS JSON / Sparkplug B)', endpoint: 'localhost:1883', title: 'ACME Motors, Spartanburg SC (vehicle assembly)' }
];

const WEEKDAYS = [1, 2, 3, 4, 5];
const w = (from: string, to: string, state: AssetState, days?: number[]): ScheduleWindow => ({ from, to, state, ...(days ? { days } : {}) });

/*
 * Asset schedules. state = base; each window (in order, later wins) sets its state on its days (0 Sunday … 6 Saturday,
 * every day when omitted) between from and to (local time); a RUN minute inside an unplanned stop becomes DOWN.
 * stops: perDay (average count per day), min / max minutes, drawn per asset and local day.
 * alarmsWhen: alarms are evaluated only in these states (the usual alarm suppression of a stopped unit).
 */
const PRESS_SHIFTS = [w('06:00', '23:00', 'RUN', WEEKDAYS), w('10:00', '10:10', 'BREAK', WEEKDAYS), w('12:00', '12:30', 'BREAK', WEEKDAYS),
  w('18:00', '18:10', 'BREAK', WEEKDAYS), w('20:00', '20:30', 'BREAK', WEEKDAYS)];
const STILL_WEEK = [w('06:00', '24:00', 'RUN', [1, 2, 3, 4, 5]), w('00:00', '06:00', 'RUN', [2, 3, 4, 5, 6])];
const FILLER_SHIFTS = [w('06:00', '22:00', 'RUN', [1, 2, 3, 4, 5, 6]), w('10:00', '10:15', 'BREAK'), w('12:00', '12:30', 'BREAK'), w('18:00', '18:30', 'BREAK'),
  w('22:30', '23:30', 'CIP', [1, 2, 3, 4, 5, 6])];
const HTST_DAY = [w('02:00', '04:00', 'CIP')];

export const SCHEDULES: Readonly<Record<string, Schedule>> = {
  'BARDSTOWN/Cooker': { base: 'IDLE', windows: [w('00:00', '24:00', 'RUN', WEEKDAYS)] },
  'BARDSTOWN/BeerStill': { base: 'IDLE', windows: STILL_WEEK, stops: { perDay: 0.4, min: 20, max: 90 }, alarmsWhen: ['RUN'] },
  'BARDSTOWN/Doubler': { base: 'IDLE', windows: STILL_WEEK, stops: { perDay: 0.3, min: 15, max: 60 } },
  'BARDSTOWN/Bottling': { base: 'IDLE', windows: [w('07:00', '15:30', 'RUN', WEEKDAYS), w('09:30', '09:45', 'BREAK'), w('12:00', '12:30', 'BREAK')], stops: { perDay: 1.5, min: 4, max: 35 } },
  'DETROIT/HTST01': { base: 'RUN', windows: HTST_DAY, stops: { perDay: 0.4, min: 10, max: 30 }, alarmsWhen: ['RUN'] },
  'DETROIT/HOM01': { base: 'RUN', windows: HTST_DAY, stops: { perDay: 0.3, min: 8, max: 25 }, alarmsWhen: ['RUN'] },
  'DETROIT/FILLER01': { base: 'IDLE', windows: FILLER_SHIFTS, stops: { perDay: 2, min: 3, max: 25 } },
  'DETROIT/CW01': { base: 'IDLE', windows: FILLER_SHIFTS, alarmsWhen: ['RUN'] },
  'DETROIT/CIP01': { base: 'IDLE', windows: [w('02:00', '04:00', 'CIP'), w('22:30', '23:30', 'CIP', [1, 2, 3, 4, 5, 6])] },
  'SPARTANBURG/PL1': { base: 'IDLE', windows: [...PRESS_SHIFTS, w('14:30', '14:55', 'CHANGEOVER', WEEKDAYS)], stops: { perDay: 3, min: 3, max: 30 }, alarmsWhen: ['RUN'] },
  'SPARTANBURG/BIW-UB': { base: 'IDLE', windows: PRESS_SHIFTS, stops: { perDay: 2, min: 2, max: 20 }, alarmsWhen: ['RUN'] },
  'SPARTANBURG/BIW-LINE': { base: 'IDLE', windows: PRESS_SHIFTS, stops: { perDay: 1.5, min: 3, max: 25 } },
  'SPARTANBURG/PT': { base: 'RUN', windows: [w('00:00', '24:00', 'IDLE', [0, 6])], alarmsWhen: ['RUN'] },
  'SPARTANBURG/ED': { base: 'IDLE', windows: PRESS_SHIFTS, stops: { perDay: 0.5, min: 5, max: 20 }, alarmsWhen: ['RUN'] },
  'SPARTANBURG/ED-OVEN': { base: 'RUN', windows: [w('00:00', '24:00', 'IDLE', [0, 6])], alarmsWhen: ['RUN'] }
};
/* every other asset runs around the clock */
export const ALWAYS: Schedule = { base: 'RUN', windows: [] };

/* why an unplanned stop happened, by site (the downtime events pick one per stop) */
export const STOP_REASONS: Readonly<Record<string, string[]>> = {
  BARDSTOWN: ['Steam supply low', 'Pump trip', 'Operator stop', 'Bottle jam', 'Label feed fault'],
  DETROIT: ['Flow diversion', 'Bottle jam', 'Cap feed empty', 'Low product', 'Operator stop'],
  SPARTANBURG: ['Die fault', 'Robot fault', 'Starved', 'Blocked', 'Andon stop', 'Material shortage']
};

/*
 * Tag behaviour, by the simulator's tag id (catalog/tags.json carries its name, unit, decimals and alarms).
 *   analog   run: [mean, sigma] in RUN; idle (and any state named in states) otherwise; tau: first-order lag (minutes)
 *            between state changes; daily: { amp, peak } a sine by local hour; jitter: white noise sigma
 *   profile  a batch cycle: points [[minute, value], …] over cycle minutes from offset (minutes after local midnight
 *            of day 0); gate: the asset must be in RUN when the cycle starts, else idle
 *   level    a tank filling and drawing down: period minutes, between low and high
 *   state    the asset state as the simulator's state code (codes)
 * min, max: clamp the value (a flow or speed is never negative).
 * excursions: every N days (offset = day index mod N), at local time, for minutes, the value moves `to` a value
 *            (ramping in and out) — the alarm excursions. uncertain: windows where quality is UNCERTAIN.
 */
const FV_TEMP: [number, number][] = [[0, 26], [120, 25], [1320, 32], [3600, 32.4], [4320, 30], [4330, 22], [4680, 22]];
const FV = (n: number): ProfileSpec => ({ kind: 'profile', cycle: 4680, offset: 360 + (n - 1) * 1560, points: FV_TEMP, noise: 0.25 });

export const TAGS: Readonly<Record<string, Readonly<Record<string, TagSpec>>>> = {
  BARDSTOWN: {
    COOK_MashTemp: { kind: 'profile', cycle: 480, offset: 360, gate: true, idle: [36, 1.5],
      points: [[0, 40], [20, 66], [50, 99], [110, 99], [130, 77], [150, 77], [170, 64], [200, 64], [230, 45], [480, 38]], noise: 0.3,
      excursions: [{ every: 13, offset: 5, at: '07:05', minutes: 15, to: 103.6 }] },
    COOK_SteamFlow: { kind: 'profile', cycle: 480, offset: 360, gate: true, idle: [0, 0],
      points: [[0, 0], [20, 0], [21, 2600], [50, 2600], [51, 700], [110, 700], [111, 0], [480, 0]], noise: 60, min: 0 },
    FV1_Temp: FV(1),
    FV2_Temp: { ...FV(2), excursions: [{ every: 11, offset: 2, at: '13:30', minutes: 60, to: 35.6 }] },
    FV3_Temp: FV(3),
    FV1_ABV: { kind: 'profile', cycle: 4680, offset: 360, points: [[0, 0], [120, 0], [600, 0.5], [1800, 4.5], [3000, 8], [4320, 8.6], [4330, 0], [4680, 0]], noise: 0.03, min: 0 },
    FV1_SG: { kind: 'profile', cycle: 4680, offset: 360, points: [[0, 1.068], [120, 1.068], [600, 1.062], [1800, 1.03], [3000, 1.002], [4320, 0.996], [4330, 1], [4680, 1]], noise: 0.0005 },
    BS_FeedRate: { kind: 'analog', run: [64, 1.2], idle: [0, 0], tau: 8, min: 0 },
    BS_TopTemp: { kind: 'analog', run: [93.5, 0.6], idle: [35, 2], tau: 25 },
    BS_SteamFlow: { kind: 'analog', run: [3200, 90], idle: [0, 0], tau: 6, min: 0 },
    BW_Level: { kind: 'level', period: 720, low: 25, high: 85, noise: 0.4,
      excursions: [{ every: 8, offset: 3, at: '03:00', minutes: 50, to: 96.4 }] },
    DBL_SafeTemp: { kind: 'analog', run: [18, 0.8], idle: [14, 1], tau: 20, daily: { amp: 2, peak: 15 },
      excursions: [{ every: 10, offset: 7, at: '15:10', minutes: 40, to: 31.4 }] },
    BLR_SteamPressure: { kind: 'analog', run: [9.8, 0.25], tau: 1,
      excursions: [{ every: 12, offset: 1, at: '05:40', minutes: 25, to: 6.6 }] },
    WH_RickhouseTemp: { kind: 'analog', run: [11, 1.5], tau: 1, daily: { amp: 3.5, peak: 15 } },
    WH_RickhouseRH: { kind: 'analog', run: [64, 4], tau: 1, daily: { amp: -6, peak: 15 }, min: 0, max: 100 },
    BT_BPM: { kind: 'analog', run: [58, 2.5], idle: [0, 0], tau: 2, min: 0 }
  },
  DETROIT: {
    RCV_MilkTemp: { kind: 'analog', run: [4.2, 0.4], tau: 1, excursions: [{ every: 9, offset: 4, at: '11:15', minutes: 35, to: 7.9 }] },
    SILO1_Level: { kind: 'level', period: 960, low: 20, high: 88, noise: 0.3 },
    SILO1_Temp: { kind: 'analog', run: [3.6, 0.25], tau: 1 },
    HTST_HoldTubeTemp: { kind: 'analog', run: [72.9, 0.15], idle: [45, 4], states: { CIP: [80, 1] }, tau: 6,
      excursions: [{ every: 6, offset: 0, at: '16:20', minutes: 6, to: 71.6 }] },
    HTST_TimingPumpFlow: { kind: 'analog', run: [9800, 60], idle: [0, 0], states: { CIP: [9000, 200] }, tau: 2, min: 0 },
    HOM_Stage1Pressure: { kind: 'analog', run: [150, 2], idle: [0, 0], states: { CIP: [5, 0.5] }, tau: 1, min: 0 },
    Filler_CurMachSpeed: { kind: 'analog', run: [285, 6], idle: [0, 0], tau: 1, min: 0 },
    CW_ActualWeight: { kind: 'analog', run: [1034, 3.2], idle: [1033, 0.3], tau: 1, jitter: 1.5,
      excursions: [{ every: 10, offset: 6, at: '08:40', minutes: 15, to: 1012 }], uncertain: [{ every: 7, offset: 2, at: '14:00', minutes: 90 }] },
    COLD_RoomTemp: { kind: 'analog', run: [2.6, 0.35], tau: 1, excursions: [{ every: 7, offset: 5, at: '13:10', minutes: 45, to: 5.3 }] },
    NH3_DischargePressure: { kind: 'analog', run: [10.6, 0.4], tau: 1, daily: { amp: 0.6, peak: 16 },
      excursions: [{ every: 15, offset: 11, at: '15:30', minutes: 20, to: 14.4 }] },
    BLR_SteamPressure: { kind: 'analog', run: [9, 0.3], tau: 1 },
    AIR_HeaderPressure: { kind: 'analog', run: [6.8, 0.15], tau: 1, excursions: [{ every: 9, offset: 7, at: '07:20', minutes: 12, to: 5.3 }] },
    PWR_PlantDemand: { kind: 'analog', run: [620, 35], tau: 1, daily: { amp: 140, peak: 13 } },
    CIP_SupplyTemp: { kind: 'analog', run: [24, 1.5], idle: [24, 1.5], states: { CIP: [78, 1.5] }, tau: 8 }
  },
  SPARTANBURG: {
    PL1_State: { kind: 'state', codes: { IDLE: 0, RUN: 1, DOWN: 4, CHANGEOVER: 6, BREAK: 7 } },
    PL1_SPM: { kind: 'analog', run: [11.5, 0.4], idle: [0, 0], tau: 1, min: 0 },
    PL1_TonnagePct: { kind: 'analog', run: [84, 3], idle: [0, 0], tau: 1, min: 0, excursions: [{ every: 8, offset: 1, at: '09:10', minutes: 8, to: 98.2 }] },
    PL1_LubeOilTemp: { kind: 'analog', run: [46, 1], idle: [30, 1.5], tau: 45 },
    BIW_UB_WeldCurrent: { kind: 'analog', run: [9.5, 0.15], idle: [0, 0], tau: 1, min: 0, excursions: [{ every: 9, offset: 5, at: '19:05', minutes: 10, to: 7.9 }] },
    BIW_LINE_BodiesPerHour: { kind: 'analog', run: [58, 1.5], idle: [0, 0], tau: 10, min: 0 },
    PT_BathTemp: { kind: 'analog', run: [52, 0.5], idle: [40, 1.5], tau: 90, excursions: [{ every: 11, offset: 8, at: '10:30', minutes: 30, to: 56.8 }] },
    ED_Voltage: { kind: 'analog', run: [300, 4], idle: [0, 0], tau: 1, min: 0 },
    ED_OVEN_Temperature: { kind: 'analog', run: [180, 1.2], idle: [60, 5], tau: 60, excursions: [{ every: 7, offset: 3, at: '13:45', minutes: 25, to: 196.5 }] },
    BOOTH_BC_Temperature: { kind: 'analog', run: [23, 0.3], tau: 1, daily: { amp: 0.4, peak: 15 } },
    BOOTH_BC_Humidity: { kind: 'analog', run: [62, 2.5], tau: 1, daily: { amp: -4, peak: 15 } }
  }
};

/* communication losses: no rows for the asset's tags (one BAD row marks the start), with comm events */
export const GAPS: Readonly<Record<string, Gap[]>> = {
  BARDSTOWN: [{ asset: 'Warehouse', every: 10, offset: 4, at: '02:00', minutes: 360 }],
  DETROIT: [{ asset: 'COLD01', every: 14, offset: 9, at: '01:00', minutes: 180 }],
  SPARTANBURG: [{ asset: 'BOOTH-BC', every: 12, offset: 6, at: '22:00', minutes: 240 }]
};
