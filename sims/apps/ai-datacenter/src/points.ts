/*
 * points.ts: the facility Modbus map (PROTOCOL.md §3), one source for the preset, the server, the model,
 * the Fuuz subscriptions and the dashboard.
 *
 * The Modbus TCP server is the pod's EPMS/BMS integration gateway. Unit 1 (also 0 and 255) is the consolidated
 * map: every asset block at its base address. Each asset also answers on its own unit id with its block rebased
 * to address 0, the way a serial-to-TCP gateway exposes the devices behind it.
 *
 * Input registers (FC 4, read-only) hold the telemetry; holding registers (FC 3/6/16) hold the setpoints and
 * commands, at the same addresses on every unit. Encoding: int16 / uint16 scaled by `scale` (wire = value ×
 * scale), uint32 high word first, 0x8000 (int16) / 0xFFFF (uint16) when a point's quality is bad.
 */

import type { Format } from './schemas.ts';

/* [key, label, unit, format, scale] */
export type PointDef = readonly [key: string, label: string, unit: string, format: Format, scale: number];
/* [key, label, unit, format, scale, default, min, max] */
export type SetpointDef = readonly [key: string, label: string, unit: string, format: Format, scale: number, def: number, min: number, max: number];
export interface Block { key: string; prefix: string; name: string; unit: number; base: number; points: readonly PointDef[] }
export interface Point {
  id: string; block: string; blockName: string; label: string; unit: string; format: Format; scale: number;
  table: 'inputRegister' | 'holdingRegister'; address: number; offset: number;
  def?: number; min?: number; max?: number; writable?: boolean;
}

const SITE: readonly PointDef[] = [
  ['Heartbeat', 'Gateway heartbeat', '', 'uint16', 1],
  ['PUE', 'Power usage effectiveness', '', 'uint16', 1000],
  ['ItKw', 'IT power', 'kW', 'uint16', 10],
  ['FacilityKw', 'Facility power', 'kW', 'uint16', 10],
  ['CoolingKw', 'Cooling power', 'kW', 'uint16', 10],
  ['UpsLossKw', 'UPS losses', 'kW', 'uint16', 10],
  ['OutdoorTemp', 'Outdoor dry-bulb', '°C', 'int16', 10],
  ['FwsSupplyTemp', 'Facility water supply', '°C', 'int16', 10],
  ['GpuUtil', 'Cluster GPU utilisation', '%', 'uint16', 10],
  ['GpusAllocated', 'GPUs allocated', '', 'uint16', 1],
  ['GpusTotal', 'GPUs installed', '', 'uint16', 1],
  ['GpusThrottling', 'GPUs throttling', '', 'uint16', 1],
  ['JobsRunning', 'Jobs running', '', 'uint16', 1],
  ['JobsPending', 'Jobs pending', '', 'uint16', 1],
  ['Phase', 'Training phase (0 idle, 1 training, 2 checkpoint, 3 restart, 4 drained)', '', 'uint16', 1],
  ['AlarmWord1', 'Active alarms word 1', '', 'uint16', 1],
  ['AlarmWord2', 'Active alarms word 2', '', 'uint16', 1],
  ['ItEnergy', 'IT energy', 'kWh', 'uint32', 1],
  ['FacilityEnergy', 'Facility energy', 'kWh', 'uint32', 1],
  ['UtilityState', 'Utility (0 normal, 1 outage, 2 on generator)', '', 'uint16', 1],
  ['GeneratorKw', 'Generator output', 'kW', 'uint16', 10]
];
const CDU: readonly PointDef[] = [
  ['Status', 'Status (0 off, 1 running, 2 standby, 3 alarm, 4 fault)', '', 'uint16', 1],
  ['SupplyTemp', 'TCS supply temperature', '°C', 'int16', 10],
  ['ReturnTemp', 'TCS return temperature', '°C', 'int16', 10],
  ['SupplySP', 'TCS supply setpoint', '°C', 'int16', 10],
  ['Flow', 'TCS flow', 'L/min', 'uint16', 10],
  ['SupplyPressure', 'TCS supply pressure', 'bar', 'uint16', 100],
  ['ReturnPressure', 'TCS return pressure', 'bar', 'uint16', 100],
  ['DiffPressure', 'TCS differential pressure', 'kPa', 'uint16', 10],
  ['Pump1Speed', 'Pump 1 speed', '%', 'uint16', 10],
  ['Pump2Speed', 'Pump 2 speed', '%', 'uint16', 10],
  ['Pump1State', 'Pump 1 (0 off, 1 running, 2 standby, 3 fault)', '', 'uint16', 1],
  ['Pump2State', 'Pump 2 (0 off, 1 running, 2 standby, 3 fault)', '', 'uint16', 1],
  ['FwsSupplyTemp', 'FWS supply temperature', '°C', 'int16', 10],
  ['FwsReturnTemp', 'FWS return temperature', '°C', 'int16', 10],
  ['FwsFlow', 'FWS flow', 'L/min', 'uint16', 10],
  ['ValvePos', 'FWS control valve', '%', 'uint16', 10],
  ['HeatLoad', 'Heat load', 'kW', 'uint16', 10],
  ['Approach', 'Approach temperature', 'K', 'int16', 10],
  ['ReservoirLevel', 'Reservoir level', '%', 'uint16', 10],
  ['Leak', 'Leak detected', '', 'uint16', 1],
  ['PumpKw', 'Pump power', 'kW', 'uint16', 10],
  ['AlarmWord', 'Alarm word', '', 'uint16', 1],
  ['RunHours', 'Run hours', 'h', 'uint32', 1]
];
const UPS: readonly PointDef[] = [
  ['Mode', 'Mode (0 off, 1 online, 2 eco, 3 battery, 4 bypass, 5 fault)', '', 'uint16', 1],
  ['InputVoltage', 'Input voltage L-L', 'V', 'uint16', 1],
  ['OutputVoltage', 'Output voltage L-L', 'V', 'uint16', 1],
  ['OutputKw', 'Output power', 'kW', 'uint16', 10],
  ['OutputKva', 'Output apparent power', 'kVA', 'uint16', 10],
  ['LoadPct', 'Load', '%', 'uint16', 10],
  ['Efficiency', 'Efficiency', '%', 'uint16', 10],
  ['BatterySoc', 'Battery state of charge', '%', 'uint16', 10],
  ['BatteryRuntime', 'Battery runtime', 'min', 'uint16', 10],
  ['BatteryTemp', 'Battery temperature', '°C', 'int16', 10],
  ['InputFreq', 'Input frequency', 'Hz', 'uint16', 100],
  ['OutputCurrent', 'Output current (avg phase)', 'A', 'uint16', 1],
  ['AlarmWord', 'Alarm word', '', 'uint16', 1],
  ['Energy', 'Output energy', 'kWh', 'uint32', 1]
];
const RACK: readonly PointDef[] = [
  ['Status', 'Status (0 off, 1 normal, 2 warning, 3 alarm)', '', 'uint16', 1],
  ['FeedAKw', 'Power feed A', 'kW', 'uint16', 10],
  ['FeedBKw', 'Power feed B', 'kW', 'uint16', 10],
  ['Kw', 'Rack power', 'kW', 'uint16', 10],
  ['InletTemp', 'Inlet air', '°C', 'int16', 10],
  ['OutletTemp', 'Exhaust air', '°C', 'int16', 10],
  ['LiquidSupply', 'Manifold supply', '°C', 'int16', 10],
  ['LiquidReturn', 'Manifold return', '°C', 'int16', 10],
  ['LiquidFlow', 'Manifold flow', 'L/min', 'uint16', 10],
  ['GpuTempMax', 'Hottest GPU', '°C', 'int16', 10],
  ['GpuUtil', 'GPU utilisation', '%', 'uint16', 10],
  ['GpusThrottling', 'GPUs throttling', '', 'uint16', 1],
  ['Leak', 'Leak detected', '', 'uint16', 1],
  ['PowerUsedPct', 'Power budget used', '%', 'uint16', 10],
  ['Energy', 'Energy', 'kWh', 'uint32', 1]
];
const CRAH: readonly PointDef[] = [
  ['Status', 'Status (0 off, 1 running, 2 standby, 3 alarm, 4 fault)', '', 'uint16', 1],
  ['SupplyAir', 'Supply air', '°C', 'int16', 10],
  ['ReturnAir', 'Return air', '°C', 'int16', 10],
  ['SupplyAirSP', 'Supply air setpoint', '°C', 'int16', 10],
  ['FanSpeed', 'Fan speed', '%', 'uint16', 10],
  ['Airflow', 'Airflow', 'm³/h', 'uint16', 1],
  ['ValvePos', 'Chilled water valve', '%', 'uint16', 10],
  ['CoolingKw', 'Cooling duty', 'kW', 'uint16', 10],
  ['FanKw', 'Fan power', 'kW', 'uint16', 10],
  ['Humidity', 'Return humidity', '%RH', 'uint16', 10],
  ['AlarmWord', 'Alarm word', '', 'uint16', 1]
];
const PLANT: readonly PointDef[] = [
  ['Mode', 'Mode (0 off, 1 free cooling, 2 mechanical, 3 hybrid, 4 fault)', '', 'uint16', 1],
  ['FwsSupplyTemp', 'FWS supply temperature', '°C', 'int16', 10],
  ['FwsReturnTemp', 'FWS return temperature', '°C', 'int16', 10],
  ['FwsSupplySP', 'FWS supply setpoint', '°C', 'int16', 10],
  ['FwsFlow', 'FWS flow', 'L/min', 'uint16', 10],
  ['CompressorLoad', 'Trim chiller compressor load', '%', 'uint16', 10],
  ['ChillerKw', 'Trim chiller power', 'kW', 'uint16', 10],
  ['DryCoolerFan', 'Dry cooler fan speed', '%', 'uint16', 10],
  ['DryCoolerKw', 'Dry cooler fan power', 'kW', 'uint16', 10],
  ['OutdoorTemp', 'Outdoor dry-bulb', '°C', 'int16', 10],
  ['HeatRejected', 'Heat rejected', 'kW', 'uint16', 10],
  ['Cop', 'Plant COP', '', 'uint16', 100],
  ['AlarmWord', 'Alarm word', '', 'uint16', 1]
];
/* holding registers: [key, label, unit, format, scale, default, min, max] */
export const SETPOINTS: readonly SetpointDef[] = [
  ['CduASupplySP', 'CDU-A TCS supply setpoint', '°C', 'int16', 10, 30, 20, 45],
  ['CduBSupplySP', 'CDU-B TCS supply setpoint', '°C', 'int16', 10, 30, 20, 45],
  ['DpSP', 'TCS differential pressure setpoint', 'kPa', 'uint16', 10, 120, 60, 200],
  ['CrahSupplySP', 'CRAH supply air setpoint', '°C', 'int16', 10, 24, 18, 27],
  ['FwsSupplySP', 'FWS supply setpoint', '°C', 'int16', 10, 26, 15, 35],
  ['GpuPowerCapW', 'GPU power cap (per GPU)', 'W', 'uint16', 1, 1200, 400, 1200],
  ['CduAEnable', 'CDU-A enable (1 on, 0 off)', '', 'uint16', 1, 1, 0, 1],
  ['CduBEnable', 'CDU-B enable (1 on, 0 off)', '', 'uint16', 1, 1, 0, 1],
  ['AlarmReset', 'Alarm reset (write 1)', '', 'uint16', 1, 0, 0, 1]
];

/* asset blocks: id prefix, unit id, input register base, points */
export const BLOCKS: readonly Block[] = [
  { key: 'site', prefix: 'SITE_', name: 'Site EPMS', unit: 10, base: 0, points: SITE },
  { key: 'cduA', prefix: 'CDUA_', name: 'CDU-A', unit: 11, base: 100, points: CDU },
  { key: 'cduB', prefix: 'CDUB_', name: 'CDU-B', unit: 12, base: 200, points: CDU },
  { key: 'upsA', prefix: 'UPSA_', name: 'UPS-A', unit: 21, base: 300, points: UPS },
  { key: 'upsB', prefix: 'UPSB_', name: 'UPS-B', unit: 22, base: 400, points: UPS },
  { key: 'rack1', prefix: 'R01_', name: 'Rack R01', unit: 31, base: 500, points: RACK },
  { key: 'rack2', prefix: 'R02_', name: 'Rack R02', unit: 32, base: 520, points: RACK },
  { key: 'rack3', prefix: 'R03_', name: 'Rack R03', unit: 33, base: 540, points: RACK },
  { key: 'rack4', prefix: 'R04_', name: 'Rack R04', unit: 34, base: 560, points: RACK },
  { key: 'crah1', prefix: 'CRAH1_', name: 'CRAH-1', unit: 41, base: 600, points: CRAH },
  { key: 'crah2', prefix: 'CRAH2_', name: 'CRAH-2', unit: 42, base: 630, points: CRAH },
  { key: 'plant', prefix: 'PLANT_', name: 'Heat rejection plant', unit: 51, base: 700, points: PLANT }
];
export const HOLDING_BASE = 1000;
export const CONSOLIDATED_UNITS = [0, 1, 255];
export const WORDS: Readonly<Record<Format, number>> = { int16: 1, uint16: 1, uint32: 2 };

/* site alarm word 1 / 2 bits (PROTOCOL.md §3.4) */
export const SITE_ALARM_BITS = ['CDUA_FAULT', 'CDUB_FAULT', 'TCS_SUPPLY_HIGH', 'TCS_FLOW_LOW', 'LEAK', 'GPU_THROTTLE', 'GPU_XID', 'UPS_ON_BATTERY',
  'UPS_FAULT', 'UTILITY_OUTAGE', 'GENERATOR_RUNNING', 'CHILLER_TRIP', 'RACK_INLET_HIGH', 'RACK_POWER_HIGH', 'CRAH_FAULT', 'PUE_HIGH'];
export const SITE_ALARM_BITS2 = ['JOB_FAILED', 'CDU_PUMP_FAILOVER', 'FWS_SUPPLY_HIGH', 'BATTERY_LOW'];

/* every point, with its consolidated address */
export function allPoints(): Point[] {
  const out: Point[] = [];
  for (const b of BLOCKS) {
    let a = b.base;
    for (const [k, label, unit, format, scale] of b.points) {
      out.push({ id: b.prefix + k, block: b.key, blockName: b.name, label: `${b.name} ${label}`, unit, format, scale, table: 'inputRegister', address: a, offset: a - b.base });
      a += WORDS[format];
    }
  }
  SETPOINTS.forEach(([k, label, unit, format, scale, def, min, max], i) => {
    out.push({ id: 'SP_' + k, block: 'setpoints', blockName: 'Setpoints', label, unit, format, scale, table: 'holdingRegister', address: HOLDING_BASE + i, offset: i, def, min, max, writable: true });
  });
  return out;
}
export function blockLength(b: Block): number { return b.points.reduce((n, p) => n + WORDS[p[3]], 0); }
