#!/usr/bin/env node
/*
 * Generates presets/*.json. Edit here, then `npm run make-presets`. The resulting maps: ../PROTOCOL.md §4.
 *   schneider-link150-pm5560   Link150 gateway, 4 × PowerLogic PM5560 on RS-485 (units 1-4)
 *   abb-acs880-fena21          ACS880-01 drive + FENA-21, ABB Drives Enhanced profile, 16-bit parameter access
 * Addresses here are the 0-based wire address: PM5560 register R → R - 1; FENA register 4xxxxx → xxxxx - 1.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/* An optional folder argument writes the preset(s) there instead of presets/ (the tests use a temp folder, so they
   never rewrite the committed files while other test files read them). */
const OUT = process.argv[2] ? pathToFileURL(path.resolve(process.argv[2]) + path.sep) : new URL('../presets/', import.meta.url);
const R = reg => reg - 1;                /* Schneider register number → wire address */
const H = reg => reg - 400001;           /* ABB 6-digit holding register → wire address */

function tag(id, unit, address, dataType, generator, o = {}) {
  const t = { id, name: o.name || id, description: o.desc || '', dataType, unit: o.unit || '', writable: !!o.w, generator, address: { unit, table: o.table || 'holdingRegister', address, format: o.fmt || (dataType === 'string' ? 'string' : 'float32') } };
  if (o.words) { t.address.words = o.words; }
  if (o.scale !== undefined) { t.address.scale = o.scale; }
  if (o.dec !== undefined) { t.decimals = o.dec; }
  if (o.alarms) { t.alarms = o.alarms; }
  if (o.range) { t.range = o.range; }
  if (o.group) { t.group = o.group; }
  return t;
}
const expr = e => ({ type: 'expr', expr: e });
const walk = (min, max, mean, s) => ({ type: 'walk', min, max, mean, stepSigma: s, revert: 0.05 });
const constant = v => ({ type: 'constant', value: v });

/* ════════════════════════ PM5560 meters behind a Link150 ════════════════════════ */

/* the plant's production state drives every load */
const PLANT_MODEL = {
  initial: 'Production',
  states: {
    Production: { dwellS: { min: 1800, max: 5400 }, next: { Break: 3, Changeover: 1, Reduced: 1 } },
    Break: { dwellS: { min: 600, max: 1800 }, next: { Production: 1 } },
    Changeover: { dwellS: { min: 900, max: 2400 }, next: { Production: 1 } },
    Reduced: { dwellS: { min: 1800, max: 3600 }, next: { Production: 2 } },
    Idle: {}
  }
};
const LOAD = (prod, reduced, idle) => `(state == 'Production' ? ${prod} : state == 'Reduced' ? ${reduced} : state == 'Idle' ? ${idle} : ${(prod + idle) / 2})`;

/*
 * One meter: the load (kW) comes from `kw`; everything else follows from it with real-meter relations:
 * kVA = kW / PF, kVAR = √(kVA² − kW²), I = kVA·1000 / (√3·V_LL), per-phase values with a fixed imbalance.
 */
function meter(p, unit, o) {
  const s3 = 1.7320508;
  const imb = o.imb || [1.012, 0.991, 0.997];
  const tags = [];
  const T = (suffix, reg, dt, gen, x = {}) => tags.push(tag(p + suffix, unit, R(reg), dt, gen, { name: `${o.label} ${x.name || suffix}`, ...x }));
  /* identity (UTF8 strings, INT16U, INT32U) */
  T('Name', 30, 'string', constant(o.meterName), { fmt: 'string', words: 20, name: 'meter name', desc: 'Reg 30, 20 registers UTF8' });
  T('Model', 50, 'string', constant('PM5560'), { fmt: 'string', words: 20, name: 'meter model' });
  T('Manufacturer', 70, 'string', constant('Schneider Electric'), { fmt: 'string', words: 20, name: 'manufacturer' });
  T('ProductId', 90, 'uint16', constant(15235), { fmt: 'uint16', name: 'product ID (PM5560 = 15235)' });
  T('Serial', 130, 'uint32', constant(o.serial), { fmt: 'uint32', name: 'serial number' });
  T('Firmware', 1637, 'uint16', constant(4108), { fmt: 'uint16', name: 'present firmware version (XXYYT)' });
  T('FwMajor', 1638, 'uint16', constant(4), { fmt: 'uint16', name: 'firmware major' });
  T('FwMinor', 1639, 'uint16', constant(10), { fmt: 'uint16', name: 'firmware minor' });
  T('Phases', 2014, 'uint16', constant(3), { fmt: 'uint16', name: 'number of phases' });
  T('Wires', 2015, 'uint16', constant(4), { fmt: 'uint16', name: 'number of wires' });
  T('SystemType', 2016, 'uint16', constant(11), { fmt: 'uint16', name: 'power system type (11 = 3PH4W wye grounded)' });
  /* load */
  T('Kw', 3060, 'float32', o.kw, { name: 'active power total', unit: 'kW', dec: 2, range: { min: 0, max: o.kwMax } });
  T('Pf', 3084, 'float32', walk(o.pf - 0.03, Math.min(0.995, o.pf + 0.03), o.pf, 0.002), { name: 'power factor total (4Q FP PF, lagging = 0..1)', dec: 3, alarms: [{ type: 'lo', limit: 0.85, deadband: 0.01, delayS: 60, text: `${o.label} power factor below 0.85` }] });
  T('Kva', 3076, 'float32', expr(`${p}Kw / max(${p}Pf, 0.1)`), { name: 'apparent power total', unit: 'kVA', dec: 2 });
  T('Kvar', 3068, 'float32', expr(`sqrt(max(${p}Kva ^ 2 - ${p}Kw ^ 2, 0))`), { name: 'reactive power total', unit: 'kVAR', dec: 2 });
  T('Vll', 3026, 'float32', walk(o.v * 0.97, o.v * 1.03, o.v, o.v / 2500), { name: 'voltage L-L avg', unit: 'V', dec: 1, alarms: [{ type: 'lo', limit: o.v * 0.92, deadband: 2, delayS: 2, text: `${o.label} undervoltage` }] });
  T('Vab', 3020, 'float32', expr(`${p}Vll * 1.004`), { name: 'voltage A-B', unit: 'V', dec: 1 });
  T('Vbc', 3022, 'float32', expr(`${p}Vll * 0.997`), { name: 'voltage B-C', unit: 'V', dec: 1 });
  T('Vca', 3024, 'float32', expr(`${p}Vll * 0.999`), { name: 'voltage C-A', unit: 'V', dec: 1 });
  T('Vln', 3036, 'float32', expr(`${p}Vll / ${s3}`), { name: 'voltage L-N avg', unit: 'V', dec: 1 });
  T('Van', 3028, 'float32', expr(`${p}Vln * 1.003`), { name: 'voltage A-N', unit: 'V', dec: 1 });
  T('Vbn', 3030, 'float32', expr(`${p}Vln * 0.998`), { name: 'voltage B-N', unit: 'V', dec: 1 });
  T('Vcn', 3032, 'float32', expr(`${p}Vln * 0.999`), { name: 'voltage C-N', unit: 'V', dec: 1 });
  T('Iavg', 3010, 'float32', expr(`${p}Kva * 1000 / (${s3} * max(${p}Vll, 1))`), { name: 'current avg', unit: 'A', dec: 1, alarms: [{ type: 'hi', limit: o.iMax, deadband: o.iMax * 0.02, delayS: 10, text: `${o.label} current above ${o.iMax} A` }] });
  T('Ia', 3000, 'float32', expr(`${p}Iavg * ${imb[0]}`), { name: 'current A', unit: 'A', dec: 1 });
  T('Ib', 3002, 'float32', expr(`${p}Iavg * ${imb[1]}`), { name: 'current B', unit: 'A', dec: 1 });
  T('Ic', 3004, 'float32', expr(`${p}Iavg * ${imb[2]}`), { name: 'current C', unit: 'A', dec: 1 });
  T('In', 3006, 'float32', expr(`${p}Iavg * ${(Math.abs(imb[0] - imb[1]) + Math.abs(imb[1] - imb[2]) + 0.02).toFixed(3)}`), { name: 'current N', unit: 'A', dec: 1 });
  T('KwA', 3054, 'float32', expr(`${p}Kw / 3 * ${imb[0]}`), { name: 'active power A', unit: 'kW', dec: 2 });
  T('KwB', 3056, 'float32', expr(`${p}Kw / 3 * ${imb[1]}`), { name: 'active power B', unit: 'kW', dec: 2 });
  T('KwC', 3058, 'float32', expr(`${p}Kw / 3 * ${imb[2]}`), { name: 'active power C', unit: 'kW', dec: 2 });
  T('Hz', 3110, 'float32', walk(59.97, 60.03, 60, 0.002), { name: 'frequency', unit: 'Hz', dec: 3 });
  /* energy: integrate the load; float32 kWh (2700…) and INT64 Wh (3204…) */
  T('KwhDel', 2700, 'float64', expr(`(${p}KwhDel > 0 ? ${p}KwhDel : ${o.kwh}) + max(${p}Kw, 0) * dt / 3600`), { name: 'active energy delivered', unit: 'kWh', dec: 3 });
  T('KwhRec', 2702, 'float32', constant(0), { name: 'active energy received', unit: 'kWh' });
  T('KvarhDel', 2708, 'float64', expr(`(${p}KvarhDel > 0 ? ${p}KvarhDel : ${Math.round(o.kwh * 0.42)}) + max(${p}Kvar, 0) * dt / 3600`), { name: 'reactive energy delivered', unit: 'kVARh', dec: 3 });
  T('KvahDel', 2716, 'float64', expr(`(${p}KvahDel > 0 ? ${p}KvahDel : ${Math.round(o.kwh * 1.09)}) + max(${p}Kva, 0) * dt / 3600`), { name: 'apparent energy delivered', unit: 'kVAh', dec: 3 });
  T('WhDel', 3204, 'float64', expr(`${p}KwhDel * 1000`), { fmt: 'int64', scale: 1, name: 'active energy delivered (INT64)', unit: 'Wh', dec: 0 });
  T('WhRec', 3208, 'float64', constant(0), { fmt: 'int64', scale: 1, name: 'active energy received (INT64)', unit: 'Wh' });
  T('VarhDel', 3220, 'float64', expr(`${p}KvarhDel * 1000`), { fmt: 'int64', scale: 1, name: 'reactive energy delivered (INT64)', unit: 'VARh', dec: 0 });
  /* demand (15 min block): present follows the load slowly; peak holds the maximum */
  T('KwDem', 3766, 'float32', { type: 'follow', tag: p + 'Kw', gain: 1, offset: 0, tauS: 300 }, { name: 'active power demand present', unit: 'kW', dec: 2 });
  T('KwDemPeak', 3770, 'float32', expr(`max(${p}KwDemPeak, ${p}KwDem)`), { name: 'active power demand peak', unit: 'kW', dec: 2, desc: 'Read-only; a real meter resets it through a setup command, which is not modelled' });
  /* harmonics */
  T('ThdIa', 21300, 'float32', walk(o.thdI * 0.7, o.thdI * 1.3, o.thdI, o.thdI / 80), { name: 'THD current A', unit: '%', dec: 2 });
  T('ThdVan', 21330, 'float32', walk(1.2, 3.8, 2.2, 0.02), { name: 'THD voltage A-N', unit: '%', dec: 2, alarms: [{ type: 'hi', limit: 5, deadband: 0.2, delayS: 30, text: `${o.label} voltage THD above 5 % (IEEE 519)` }] });
  return tags;
}

/* PM5560 register blocks (0-based, inclusive): gaps inside them read the N/A filler 0x8000 */
const PM_BLOCKS = [[R(30), R(140)], [R(1637), R(1645)], [R(2014), R(2017)], [R(2700), R(2723)], [R(3000), R(3111)], [R(3200), R(3251)], [R(3764), R(3805)], [R(21300), R(21339)]];
const pmUnit = (unit, name, serial, present = true) => ({
  unit, name, model: 'PM5560', wordOrder: 'highFirst', unmapped: 'exception', blocks: PM_BLOCKS, inputRegisters: 'zero', present,
  identity: { vendorName: 'Schneider Electric', productCode: 'PM5560', revision: 'v4.10.8', productName: 'PowerLogic PM5560', modelName: name }
});

const METERS = [
  { p: 'Main', unit: 1, label: 'MSB-1 main incomer', meterName: 'MSB-1 MAIN', serial: 1922071143, v: 480, kwh: 4812553.2, pf: 0.93, kwMax: 2000, iMax: 2000, thdI: 6.5,
    kw: expr(`L3Kw + CmpKw + ChKw + ${LOAD(520, 380, 160)} + gauss(0, 6)`) },
  { p: 'L3', unit: 2, label: 'Line 3 feeder', meterName: 'MCC-3 LINE 3', serial: 1922071518, v: 480, kwh: 612204.7, pf: 0.91, kwMax: 400, iMax: 400, thdI: 11,
    kw: expr(`max(0, ${LOAD(168, 110, 22)} + gauss(0, 4))`) },
  { p: 'Cmp', unit: 3, label: 'Air compressor CMP-2', meterName: 'CMP-2 AIR', serial: 1922072231, v: 480, kwh: 905117.4, pf: 0.88, kwMax: 120, iMax: 140, thdI: 18,
    kw: expr(`(t % 240 < (state == 'Production' ? 170 : 70) ? 74 : 23) + gauss(0, 1.2)`) },
  { p: 'Ch', unit: 4, label: 'Chiller CH-1', meterName: 'CH-1 CHILLER', serial: 1922072602, v: 480, kwh: 1288430.9, pf: 0.92, kwMax: 250, iMax: 260, thdI: 9,
    kw: expr(`max(20, ${LOAD(118, 96, 55)} + 14 * sin(t / 1800) + gauss(0, 2))`) }
];
/* order matters: the main incomer's expression uses the other meters' kW, so they come first */
const pmTags = [...METERS.slice(1), METERS[0]].flatMap(m => meter(m.p, m.unit, m));
const pmUnits = METERS.map(m => pmUnit(m.unit, m.label, m.serial));

const pmPreset = {
  title: 'Link150 gateway + 4 × PM5560',
  description: 'Schneider Link150 Ethernet gateway with four PowerLogic PM5560 meters on its RS-485 bus (units 1-4): main incomer, Line 3 feeder, air compressor, chiller.',
  device: { name: 'LINK150-MSB1', description: 'Main switchboard energy gateway', identity: { vendor: 'Schneider Electric', model: 'Link150 (EGX150)', serial: 'LK150-21460077', firmware: '005.000.020' }, updateMs: 1000, timeFactor: 1, seed: '20261129', run: 'run' },
  settings: {
    mode: 'gateway', serialBaud: 19200, serialTimeoutMs: 3000, turnaroundMs: 5, missingUnit: 'exception0B',
    maxConnections: 32, connectionLimit: 'refuse', idleTimeoutS: 0, fc43: true,
    units: pmUnits
  },
  model: PLANT_MODEL,
  groups: [],
  tags: pmTags,
  alarms: [
    { id: 'UNDERVOLTAGE', code: 'MSB1-UV', text: 'Utility undervoltage on MSB-1', severity: 800, category: 'power' },
    { id: 'DEMAND_PEAK', code: 'MSB1-DMD', text: 'Plant demand approaching the contract peak', severity: 500, category: 'energy' }
  ],
  scenarios: [
    { id: 'voltage-sag', name: 'Utility voltage sag', description: 'MSB-1 voltage drops 12 % for 20 s (utility event).',
      steps: [{ atS: 0, action: 'alarm', id: 'UNDERVOLTAGE' }, { atS: 0, action: 'fault', fault: { target: 'MainVll', type: 'offset', params: { value: -58 }, durationS: 20 } }, { atS: 20, action: 'clearAlarm', id: 'UNDERVOLTAGE' }] },
    { id: 'compressor-offline', name: 'Compressor meter off the bus', description: 'Unit 3 stops answering for 2 minutes (RS-485 wire pulled): the gateway returns exception 0B after its 3 s timeout.',
      steps: [{ atS: 0, action: 'settings', settings: { units: METERS.map(m => pmUnit(m.unit, m.label, m.serial, m.unit !== 3)) } }, { atS: 120, action: 'settings', settings: { units: pmUnits } }] },
    { id: 'shutdown', name: 'Plant idle', description: 'Production stops for 10 minutes: loads drop to base load.',
      steps: [{ atS: 0, action: 'state', state: 'Idle' }, { atS: 600, action: 'state', state: 'Production' }, { atS: 601, action: 'releaseState' }] },
    { id: 'slow-gateway', name: 'Slow gateway', description: 'Two minutes of 600 ms extra latency (busy network).',
      steps: [{ atS: 0, action: 'fault', fault: { target: 'device', type: 'latency', params: { ms: 600, jitterMs: 200 }, durationS: 120 } }] }
  ],
  randomFaults: []
};

/* ════════════════════════ ACS880 + FENA-21 ════════════════════════ */
/*
 * Drive scaling for this preset: 46.01 speed scaling 1800 rpm, 46.02 60 Hz, 46.03 100 %, 46.04 30 kW, 46.05 45 A
 * (ACS880-01-045A-5 on a 30 kW, 1775 rpm, 460 V motor). REF1 / ACT1: 20000 = 46.01.
 */
const U = 1;
const SPD = 1800, HZ = 60, KW = 30, AMP = 45;
const FAULTS = [['2310', 'Overcurrent', 900], ['4210', 'IGBT overtemperature', 900], ['3220', 'DC link undervoltage', 800]];
const bit = (n, w = 'DriveCwUsed') => `(floor(${w} / ${2 ** n}) % 2)`;
const RUNNING = `(${bit(0)} == 1 && ${bit(1)} == 1 && ${bit(2)} == 1 && ${bit(3)} == 1 && DriveFault == 0)`;
const drv = (id, reg, gen, o = {}) => tag(id, U, H(reg), o.dt || 'int16', gen, { fmt: o.fmt || 'int16', ...o });
/* model values the drive has but does not publish at a register of their own */
const internal = (id, gen, o = {}) => { const t = tag(id, U, 0, o.dt || 'float64', gen, o); t.address = { unit: U, table: 'internal' }; return t; };

const drvTags = [
  /* fieldbus words (ABB Drives Enhanced: 400001-400003 out, 400051-400053 in, DATA IN 400054…) */
  drv('DriveCw', 400001, { type: 'manual', value: 0x047F }, { dt: 'uint16', fmt: 'uint16', w: true, name: 'control word (400001)', desc: '0x047E ready, 0x047F run, rising bit 7 resets a fault' }),
  drv('DriveRef1', 400002, { type: 'manual', value: Math.round(20000 * 1650 / SPD) }, { w: true, name: 'reference 1, speed (400002)', desc: '20000 = 46.01 (1800 rpm)', range: { min: -32768, max: 32767 } }),
  drv('DriveRef2', 400003, { type: 'manual', value: 0 }, { w: true, name: 'reference 2 (400003)' }),
  /* control word bit 10 REMOTE_CMD = 0: the drive takes only bits 0-2 (OFF1-OFF3) and keeps the last word and reference */
  internal('DriveCwPrev', expr('DriveCwUsed'), { dt: 'uint16', name: 'control word in use at the last update (reset edge)' }),
  internal('DriveCwUsed', expr(`${bit(10, 'DriveCw')} == 1 ? DriveCw : DriveCwUsed - DriveCwUsed % 8 + DriveCw % 8`), { dt: 'uint16', name: 'control word in use' }),
  internal('DriveRef1Used', expr(`${bit(10, 'DriveCw')} == 1 ? DriveRef1 : DriveRef1Used`), { name: 'reference 1 in use' }),
  /* fault first: 04.01 tripping fault (hex code), cleared by a rising edge on bit 7 */
  drv('DriveFault', 400401, expr(`${bit(7)} == 1 && ${bit(7, 'DriveCwPrev')} == 0 ? 0 : (DriveFault > 0 ? DriveFault : 0)`), { dt: 'uint16', fmt: 'uint16', name: '04.01 tripping fault', desc: 'ACS880 fault code, e.g. 0x2310 overcurrent',
    alarms: FAULTS.map(([code, text, severity]) => ({ id: 'F' + code, type: 'discrete', on: parseInt(code, 16), code, text, severity, category: 'drive' })) }),
  internal('DriveRunning', expr(RUNNING), { dt: 'bool', name: 'running (derived from the control word and faults)' }),
  /* actual values (01.xx), 16-bit fieldbus scaling */
  /* ramp function generator (ABB Drives profile control word): bit 6 RAMP_IN_ZERO = 0 forces its input to zero,
     bit 4 RAMP_OUT_ZERO = 0 forces its output to zero (the drive ramps to a stop), bit 5 RAMP_HOLD = 0 holds the output */
  internal('DriveSpeedTarget', expr(`DriveRunning && ${bit(4)} == 1 && ${bit(6)} == 1 ? DriveRef1Used / 20000 * ${SPD} : 0`), { name: 'speed target (ramp input)', unit: 'rpm' }),
  /* linear ramp, 23.12 / 23.13 acceleration and deceleration time 4 s (0 → 1800 rpm) */
  drv('DriveSpeed', 400101, expr(`DriveRunning && ${bit(4)} == 1 && ${bit(5)} == 0 ? DriveSpeed : DriveSpeed + clamp(DriveSpeedTarget - DriveSpeed, -${SPD / 4} * dt, ${SPD / 4} * dt)`), { dt: 'float32', scale: 20000 / SPD, unit: 'rpm', dec: 1, name: '01.01 motor speed used', desc: '20000 = 46.01' }),
  drv('DriveFreq', 400106, expr(`DriveSpeed / ${SPD} * ${HZ}`), { dt: 'float32', scale: 20000 / HZ, unit: 'Hz', dec: 2, name: '01.06 output frequency' }),
  drv('DriveTorque', 400110, expr(`DriveRunning ? (DriveSpeed < 0 ? -1 : 1) * (38 + 6 * sin(t / 47) + gauss(0, 1.5)) : 0`), { dt: 'float32', scale: 100, unit: '%', dec: 1, name: '01.10 motor torque', desc: '10000 = 46.03 (100 %)' }),
  drv('DrivePower', 400114, expr(`DriveTorque / 100 * 30 * DriveSpeed / 1775`), { dt: 'float32', scale: 10000 / KW, unit: 'kW', dec: 2, name: '01.14 output power', desc: '10000 = 46.04 (30 kW)' }),
  drv('DriveCurrent', 400107, expr(`DriveRunning ? 14 + DrivePower / 30 * 30 + gauss(0, 0.3) : 0`), { dt: 'float32', scale: 10000 / AMP, unit: 'A', dec: 1, name: '01.07 motor current', desc: '10000 = 46.05 (45 A)', alarms: [{ type: 'hi', limit: 40, deadband: 1, delayS: 5, text: 'Filler drive current high' }] }),
  drv('DriveDcV', 400111, walk(645, 662, 652, 0.3), { dt: 'float32', scale: 10, unit: 'V', dec: 1, name: '01.11 DC voltage', desc: '10 = 1 V' }),
  drv('DriveOutV', 400113, expr(`abs(DriveSpeed) / ${SPD} * 460`), { dt: 'float32', scale: 1, unit: 'V', dec: 0, name: '01.13 output voltage' }),
  /* energy 01.18 GWh / 01.19 MWh / 01.20 kWh (kWh 10 = 1, 0..1000, rolls into MWh) */
  internal('DriveKwhTotal', expr(`(DriveKwhTotal > 0 ? DriveKwhTotal : 184210.4) + max(DrivePower, 0) * dt / 3600`), { unit: 'kWh', dec: 3, name: 'motoring energy total (feeds 01.18-01.20)' }),
  drv('DriveGwh', 400118, expr('floor(DriveKwhTotal / 1000000)'), { name: '01.18 inverter GWh motoring' }),
  drv('DriveMwh', 400119, expr('floor((DriveKwhTotal % 1000000) / 1000)'), { name: '01.19 inverter MWh motoring' }),
  drv('DriveKwh', 400120, expr('DriveKwhTotal % 1000'), { dt: 'float32', scale: 10, unit: 'kWh', dec: 1, name: '01.20 inverter kWh motoring', desc: '10 = 1 kWh' }),
  drv('DriveAmbient', 400131, walk(28, 36, 31, 0.03), { dt: 'float32', scale: 1, unit: '°C', name: '01.31 ambient temperature' }),
  /* timers and temperatures */
  drv('DriveOnDays', 400501, constant(1131), { dt: 'uint16', fmt: 'uint16', unit: 'd', name: '05.01 on-time counter' }),
  drv('DriveRunDays', 400502, constant(988), { dt: 'uint16', fmt: 'uint16', unit: 'd', name: '05.02 run-time counter' }),
  drv('DriveBoardTemp', 400510, walk(38, 46, 41, 0.03), { scale: 1, unit: '°C', name: '05.10 control board temperature' }),
  drv('DriveInvTemp', 400511, expr(`min(100, 42 + DriveCurrent * 0.6 + (DriveAmbient - 30) * 0.8 + gauss(0, 0.4))`), { dt: 'float32', scale: 1, unit: '%', name: '05.11 inverter temperature (% of fault limit)', alarms: [{ type: 'hi', limit: 94, deadband: 1, text: 'A4290 inverter temperature warning' }] }),
  /* scaling parameters (46.xx), readable as the drive has them */
  drv('DriveSpeedScaling', 404601, constant(SPD), { dt: 'uint16', fmt: 'uint16', unit: 'rpm', name: '46.01 speed scaling' }),
  /* status word last: built from the bits */
  drv('DriveSw', 400051, expr(
    `(DriveFault == 0 && ${bit(1)} == 1 && ${bit(2)} == 1 ? 1 : 0)` +                          /* 0 RDY_ON */
    ` + (DriveFault == 0 && ${bit(0)} == 1 && ${bit(1)} == 1 && ${bit(2)} == 1 ? 2 : 0)` +       /* 1 RDY_RUN */
    ` + (DriveRunning ? 4 : 0)` +                                                             /* 2 RDY_REF */
    ` + (DriveFault > 0 ? 8 : 0)` +                                                           /* 3 TRIPPED */
    ` + (${bit(1)} == 1 ? 16 : 0) + (${bit(2)} == 1 ? 32 : 0)` +                               /* 4 OFF_2_STA, 5 OFF_3_STA */
    ` + (DriveInvTemp >= 94 ? 128 : 0)` +                                                     /* 7 ALARM */
    ` + (DriveRunning && abs(DriveSpeed - DriveSpeedTarget) < 15 ? 256 : 0)` +                 /* 8 AT_SETPOINT */
    ` + (${bit(10, 'DriveCw')} == 1 ? 512 : 0)` +                                                        /* 9 REMOTE */
    ` + (abs(DriveSpeed) > 1700 ? 1024 : 0)` +                                                     /* 10 ABOVE_LIMIT */
    ` + 4096`                                                                                 /* 12 EXT_RUN_ENABLE */
  ), { dt: 'uint16', fmt: 'uint16', name: 'status word (400051)' }),
  drv('DriveAct1', 400052, expr(`DriveSpeed`), { dt: 'float32', scale: 20000 / SPD, name: 'actual 1, speed (400052)', desc: '20000 = 46.01' }),
  drv('DriveAct2', 400053, expr(`DriveTorque`), { dt: 'float32', scale: 100, name: 'actual 2, torque (400053)', desc: '10000 = 100 %' }),
  drv('DriveDataIn1', 400054, expr('DrivePower'), { dt: 'float32', scale: 10000 / KW, name: 'DATA IN 1 = 01.14 output power (52.01)' }),
  drv('DriveDataIn2', 400055, expr('DriveCurrent'), { dt: 'float32', scale: 10000 / AMP, name: 'DATA IN 2 = 01.07 motor current (52.02)' }),
  drv('DriveDataIn3', 400056, expr('DriveDcV'), { dt: 'float32', scale: 10, name: 'DATA IN 3 = 01.11 DC voltage (52.03)' })
];

const drvPreset = {
  title: 'ABB ACS880 + FENA-21',
  description: 'ABB ACS880-01-045A-5 drive running the Line 3 filler main motor (30 kW), with an FENA-21 Modbus/TCP adapter in the ABB Drives Enhanced profile: control / status words, references, actual values and 16-bit parameter access (400000 + 100 × group + index).',
  device: { name: 'ACS880-L3-FILLER', description: 'Line 3 filler main drive', identity: { vendor: 'ABB', model: 'ACS880-01-045A-5 + FENA-21', serial: '1182600471', firmware: 'AINFX 3.51' }, updateMs: 500, timeFactor: 1, seed: '20261129', run: 'run' },
  settings: {
    mode: 'device', unitIdPolicy: 'any', maxConnections: 2, connectionLimit: 'refuse', idleTimeoutS: 0, fc43: true,
    units: [{ unit: 1, name: 'FENA-21', model: 'ACS880 + FENA-21', wordOrder: 'highFirst', unmapped: 'exception', readOnlyWrite: 'exception04', functions: [3, 6, 16, 23, 43],
      identity: { vendorName: 'ABB', productCode: 'FENA-21', revision: '3.10', vendorUrl: 'www.abb.com', productName: 'FENA-21 Ethernet adapter' } }]
  },
  model: { initial: 'Normal', states: { Normal: {} } },
  groups: [],
  tags: drvTags,
  alarms: [],
  scenarios: [
    { id: 'overcurrent-trip', name: 'Overcurrent trip (2310)', description: 'The drive trips on 2310 overcurrent; a PLC (or you) resets it with a rising edge on control-word bit 7, e.g. 0x04FE then 0x047E then 0x047F.',
      steps: [{ atS: 0, action: 'write', tag: 'DriveFault', value: 0x2310 }] },
    { id: 'stop-start', name: 'Stop and restart', description: 'The PLC ramps the drive down (0x047E), waits 30 s and restarts it (0x047F).',
      steps: [{ atS: 0, action: 'write', tag: 'DriveCw', value: 0x047E }, { atS: 30, action: 'write', tag: 'DriveCw', value: 0x047F }] },
    { id: 'hot-cabinet', name: 'Hot cabinet', description: 'Ambient temperature climbs for five minutes; the inverter temperature warning (A4290) follows.',
      steps: [{ atS: 0, action: 'fault', fault: { target: 'DriveAmbient', type: 'drift', params: { ratePerS: 0.05 }, durationS: 300 } }] }
  ],
  randomFaults: []
};

fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(new URL('schneider-link150-pm5560.json', OUT), JSON.stringify(pmPreset, null, 2) + '\n');
fs.writeFileSync(new URL('abb-acs880-fena21.json', OUT), JSON.stringify(drvPreset, null, 2) + '\n');
console.log(`presets: schneider-link150-pm5560 (${pmTags.length} tags, ${pmUnits.length} units), abb-acs880-fena21 (${drvTags.length} tags)`);
