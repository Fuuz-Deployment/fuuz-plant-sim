#!/usr/bin/env node
/*
 * Writes presets/acme-spartanburg.json: ACME Motors, Spartanburg vehicle assembly plant.
 *   node scripts/make-preset.mjs
 * Edit this script (not the JSON) to change the plant, then re-run it.
 *
 * Tags written by the plant runtime (src/plant.mjs) use the `manual` generator (the runtime writes
 * them with source 'model'); process analogs (booth climate, oven and bath temperatures, e-coat
 * voltage …) are core random walks the runtime reads back, so faults on them change the product.
 */
import fs from 'node:fs';
import { DEVICES, tid } from '../src/layout.mjs';

const tags = [];
const M = (value = 0) => ({ type: 'manual', value });
const walk = (mean, spread, sigma, extra = {}) => ({ type: 'walk', min: mean - spread, max: mean + spread, mean, start: mean, stepSigma: sigma, revert: 0.05, ...extra });
function T(dev, metric, dataType, generator, extra = {}) {
  const { oc, ...rest } = extra;
  tags.push({ id: tid(dev, metric), name: `${dev}/${metric}`, dataType, generator, address: { device: dev, metric, ...(oc ? { onChange: true } : {}) }, ...rest });
}
const S = (dev, metric, oc = false, description) => T(dev, metric, 'string', M(''), { oc, ...(description ? { description } : {}) });
const N = (dev, metric, dataType, unit, extra = {}) => T(dev, metric, dataType, M(0), { unit, ...extra });
const state = dev => {
  N(dev, 'State', 'int16', '', { oc: true, description: '0 IDLE, 1 RUNNING, 2 STARVED, 3 BLOCKED, 4 FAULT, 5 ANDON STOP, 6 CHANGEOVER, 7 BREAK', range: { min: 0, max: 7 } });
  S(dev, 'StateText', true);
};

/* ── press shop ── */
for (const [dev, n] of [['PL1', 1], ['PL2', 2]]) {
  state(dev);
  N(dev, 'SPM', 'float64', 'SPM', { description: 'Strokes per minute (0 when stopped)', range: { min: 0, max: 20 } });
  N(dev, 'RatedSPM', 'uint16', 'SPM', { description: 'Rated stroke rate of the die in the press' });
  T(dev, 'SpeedOverride', 'float64', M(90), { unit: '%', writable: true, range: { min: 50, max: 110 }, description: 'Line speed override, % of the die rated SPM' });
  N(dev, 'Tonnage', 'uint16', 't', { description: 'Peak tonnage of the last stroke (head press)' });
  T(dev, 'TonnageCapacity', 'uint16', { type: 'constant', value: 2500 }, { unit: 't' });
  N(dev, 'TonnagePct', 'float64', '%', { alarms: [{ type: 'hi', limit: 97, deadband: 1, code: `${dev}-TON-HI`, text: `Press line ${n} tonnage above 97 % of capacity`, severity: 700 }] });
  S(dev, 'Die/Id', true); S(dev, 'Die/Part'); N(dev, 'Die/PartsPerStroke', 'uint8', 'panels');
  S(dev, 'Run/Id', true, 'Die run (batch) id'); N(dev, 'Run/Qty', 'uint32', 'panels'); N(dev, 'Run/Count', 'uint32', 'panels');
  N(dev, 'Panels/Good', 'uint32', 'panels', { description: 'Good panels this shift' }); N(dev, 'Panels/Scrap', 'uint32', 'panels', { description: 'Scrap panels this shift' });
  N(dev, 'Strokes', 'uint64', 'strokes', { description: 'Lifetime stroke counter' });
  T(dev, 'DieChange/Active', 'bool', M(false), { oc: true });
  N(dev, 'DieChange/ElapsedMin', 'float64', 'min'); N(dev, 'DieChange/LastMin', 'float64', 'min', { description: 'Duration of the last die change (SMED)' });
  S(dev, 'Fault/Text', true);
  N(dev, 'OEE', 'float64', '%', { description: 'Line OEE, rolling 1 h' });
  T(dev, 'LubeOilTemp', 'float64', walk(42 + n, 4, 0.05), { unit: 'degC', decimals: 1 });
  T(dev, 'CushionPressure', 'float64', walk(180, 10, 0.3), { unit: 'bar', decimals: 1 });
}

/* ── body-in-white ── */
for (const [dev, robots, welds, sp] of [['BIW-UB', 8, 1350, 9.5], ['BIW-FR', 12, 1800, 10.2], ['BIW-RS', 10, 1450, 9.8]]) {
  state(dev);
  S(dev, 'BodyId', true);
  T(dev, 'Robots', 'uint8', { type: 'constant', value: robots });
  T(dev, 'WeldsPerBody', 'uint16', { type: 'constant', value: welds }, { unit: 'welds' });
  N(dev, 'WeldCount', 'uint64', 'welds', { description: 'Lifetime spot welds of the cell' });
  N(dev, 'WeldCurrent', 'float64', 'kA', { description: 'Secondary current of the last weld', alarms: [{ type: 'lo', limit: 8.2, deadband: 0.1, delayS: 5, code: `${dev}-KA-LO`, text: `${dev} weld current low (risk of undersized nuggets)`, severity: 700 }] });
  T(dev, 'WeldCurrentSetpoint', 'float64', M(sp), { unit: 'kA', writable: true, range: { min: 6, max: 14 } });
  N(dev, 'WeldTime', 'uint16', 'ms', { description: 'Weld time of the last weld' });
  N(dev, 'TipDressCount', 'uint32', 'dresses'); N(dev, 'ElectrodeLife', 'float64', '%', { description: 'Electrode cap life left (cap change at 0 %)' });
  N(dev, 'CapChanges', 'uint32', ''); N(dev, 'RobotFaults', 'uint32', '', { description: 'Robot faults since start' });
  S(dev, 'Fault/Text', true);
}
state('BIW-LINE');
N('BIW-LINE', 'CycleTime', 'float64', 's'); N('BIW-LINE', 'BodiesPerHour', 'float64', 'bodies/h'); N('BIW-LINE', 'WeldsPerHour', 'uint32', 'welds/h');
N('BIW-LINE', 'BodiesCompleted', 'uint32', 'bodies', { description: 'This shift' }); N('BIW-LINE', 'WeldDefects', 'uint32', 'bodies', { description: 'Bodies with a weld below the current limit, this shift' });
N('BIW-LINE', 'BodyStore/Level', 'uint16', 'bodies'); N('BIW-LINE', 'BodyStore/Capacity', 'uint16', 'bodies');
S('BIW-LINE', 'LastBody/Id', true); S('BIW-LINE', 'LastBody/VIN', true); S('BIW-LINE', 'LastBody/Model');

/* ── paint ── */
S('PT', 'BodyId');
T('PT', 'BathTemp', 'float64', walk(52, 1.5, 0.03), { unit: 'degC', decimals: 1, alarms: [{ type: 'lo', limit: 48, deadband: 0.5, code: 'PT-TEMP-LO', text: 'Pretreatment bath temperature low' }, { type: 'hi', limit: 56, deadband: 0.5, code: 'PT-TEMP-HI', text: 'Pretreatment bath temperature high' }] });
T('PT', 'SprayPressure', 'float64', walk(1.5, 0.2, 0.005), { unit: 'bar', decimals: 2 });
S('ED', 'BodyId'); N('ED', 'FilmBuild', 'float64', 'um', { description: 'E-coat dry film of the body in the tank (target 18-25 um)' });
T('ED', 'BathTemp', 'float64', walk(32, 0.8, 0.02), { unit: 'degC', decimals: 1, alarms: [{ type: 'hi', limit: 35, deadband: 0.3, code: 'ED-TEMP-HI', text: 'E-coat bath temperature high' }] });
T('ED', 'Voltage', 'float64', walk(300, 12, 0.4), { unit: 'V', decimals: 0, alarms: [{ type: 'lo', limit: 260, deadband: 3, code: 'ED-VOLT-LO', text: 'E-coat rectifier voltage low' }] });
T('ED', 'SolidsPct', 'float64', walk(20, 1, 0.01), { unit: '%', decimals: 1 });
T('ED-OVEN', 'Temperature', 'float64', walk(180, 3, 0.06), { unit: 'degC', decimals: 1, alarms: [{ type: 'lo', limit: 170, deadband: 1, code: 'ED-OVEN-LO', text: 'E-coat oven below cure temperature', severity: 800 }, { type: 'hi', limit: 195, deadband: 1, code: 'ED-OVEN-HI', text: 'E-coat oven over temperature' }] });
T('ED-OVEN', 'ExhaustTemp', 'float64', walk(125, 5, 0.1), { unit: 'degC', decimals: 1 });
N('ED-OVEN', 'BodiesInOven', 'uint8', 'bodies');
for (const [dev, name] of [['BOOTH-BC', 'Basecoat'], ['BOOTH-CC', 'Clearcoat']]) {
  T(dev, 'Temperature', 'float64', walk(23, 0.7, 0.015), { unit: 'degC', decimals: 2, alarms: [{ type: 'lo', limit: 21.5, deadband: 0.2, code: `${dev}-T-LO`, text: `${name} booth temperature low` }, { type: 'hi', limit: 24.5, deadband: 0.2, code: `${dev}-T-HI`, text: `${name} booth temperature high` }] });
  T(dev, 'Humidity', 'float64', walk(62, 5, 0.08), { unit: '%RH', decimals: 1, alarms: [{ type: 'lo', limit: 52, deadband: 1, code: `${dev}-RH-LO`, text: `${name} booth humidity low` }, { type: 'hi', limit: 72, deadband: 1, code: `${dev}-RH-HI`, text: `${name} booth humidity high`, severity: 700 }] });
  T(dev, 'Airflow', 'float64', walk(0.4, 0.05, 0.002), { unit: 'm/s', decimals: 3, description: 'Downdraft air velocity', alarms: [{ type: 'lo', limit: 0.3, deadband: 0.01, code: `${dev}-AIR-LO`, text: `${name} booth downdraft low` }] });
  S(dev, 'BodyId');
  if (dev === 'BOOTH-BC') { S(dev, 'Color'); }
  N(dev, 'FilmBuild', 'float64', 'um');
}
T('TC-OVEN', 'Temperature', 'float64', walk(140, 3, 0.06), { unit: 'degC', decimals: 1, alarms: [{ type: 'lo', limit: 135, deadband: 1, code: 'TC-OVEN-LO', text: 'Topcoat oven below cure temperature', severity: 800 }, { type: 'hi', limit: 155, deadband: 1, code: 'TC-OVEN-HI', text: 'Topcoat oven over temperature' }] });
T('TC-OVEN', 'ExhaustTemp', 'float64', walk(105, 5, 0.1), { unit: 'degC', decimals: 1 });
N('TC-OVEN', 'BodiesInOven', 'uint8', 'bodies');
state('PAINT-LINE');
N('PAINT-LINE', 'BodiesPainted', 'uint32', 'bodies'); N('PAINT-LINE', 'FirstTimeOK', 'uint32', 'bodies'); N('PAINT-LINE', 'Repairs', 'uint32', 'bodies');
N('PAINT-LINE', 'FTT', 'float64', '%', { description: 'Paint first-time-through, rolling 1 h', alarms: [{ type: 'lo', limit: 80, deadband: 1, code: 'PAINT-FTT-LO', text: 'Paint first-time-through below 80 %' }] });
N('PAINT-LINE', 'PBS/Level', 'uint16', 'bodies', { alarms: [{ type: 'lo', limit: 5, deadband: 1, code: 'PBS-LO', text: 'Painted body store almost empty' }] });
N('PAINT-LINE', 'PBS/Capacity', 'uint16', 'bodies'); N('PAINT-LINE', 'BodiesOnLine', 'uint16', 'bodies');
S('PAINT-LINE', 'LastBody/Id'); S('PAINT-LINE', 'LastBody/Color'); S('PAINT-LINE', 'LastBody/Result', true); N('PAINT-LINE', 'LastBody/FilmTotal', 'float64', 'um');

/* ── general assembly ── */
state('GA-LINE');
T('GA-LINE', 'TaktTime', 'float64', M(60), { unit: 's', writable: true, range: { min: 45, max: 90 }, description: 'Takt time (writable)' });
N('GA-LINE', 'JPH', 'float64', 'jobs/h', { description: 'Jobs per hour, rolling 15 min' });
N('GA-LINE', 'LineSpeed', 'float64', 'm/min'); N('GA-LINE', 'TaktRemaining', 'uint16', 's');
N('GA-LINE', 'BodiesOnLine', 'uint16', 'vehicles'); N('GA-LINE', 'VehiclesCompleted', 'uint32', 'vehicles', { description: 'Off the line this shift' });
S('GA-LINE', 'Station1/VIN', true); S('GA-LINE', 'Station1/BodyId', true); S('GA-LINE', 'Station1/Model', true); S('GA-LINE', 'Station1/Trim', true); S('GA-LINE', 'Station1/Color', true);
S('GA-LINE', 'LastOff/VIN', true);
N('GA-LINE', 'StarvedMinutes', 'float64', 'min'); N('GA-LINE', 'LineStopMinutes', 'float64', 'min', { description: 'Andon line stops this shift' });
N('ANDON', 'ActiveCount', 'uint16', '', { oc: true }); T('ANDON', 'LineStop', 'bool', M(false), { oc: true }); N('ANDON', 'PullsShift', 'uint32', 'pulls', { oc: true });
N('ANDON', 'LineStopMinutes', 'float64', 'min');
S('ANDON', 'Latest/Station', true); S('ANDON', 'Latest/Reason', true); S('ANDON', 'Latest/State', true, 'ACTIVE, ACKNOWLEDGED or CLEARED'); S('ANDON', 'Latest/VIN', true); S('ANDON', 'Latest/PulledAt', true);
N('ANDON', 'Latest/DurationS', 'uint32', 's');

/* ── end of line ── */
const stand = dev => { S(dev, 'VIN', true); S(dev, 'Result', true); N(dev, 'Tested', 'uint32', 'vehicles'); N(dev, 'Failed', 'uint32', 'vehicles'); };
stand('EOL-ALIGN'); N('EOL-ALIGN', 'ToeTotal', 'float64', 'deg'); N('EOL-ALIGN', 'Camber', 'float64', 'deg'); N('EOL-ALIGN', 'ThrustAngle', 'float64', 'deg');
stand('EOL-ROLL'); N('EOL-ROLL', 'MaxSpeed', 'float64', 'km/h');
stand('EOL-BRAKE'); N('EOL-BRAKE', 'ForceFront', 'float64', 'kN'); N('EOL-BRAKE', 'ForceRear', 'float64', 'kN'); N('EOL-BRAKE', 'Imbalance', 'float64', '%');
stand('EOL-WATER'); T('EOL-WATER', 'LeakDetected', 'bool', M(false), { oc: true });
N('EOL', 'FTT', 'float64', '%', { description: 'EOL first-time-through, rolling 1 h', alarms: [{ type: 'lo', limit: 90, deadband: 0.5, code: 'EOL-FTT-LO', text: 'EOL first-time-through below 90 %', severity: 600 }] });
N('EOL', 'Tested', 'uint32', 'vehicles'); N('EOL', 'PassedFirstTime', 'uint32', 'vehicles'); N('EOL', 'Failed', 'uint32', 'vehicles');
N('EOL', 'InRepair', 'uint16', 'vehicles'); N('EOL', 'Shipped', 'uint32', 'vehicles'); N('EOL', 'Queue', 'uint16', 'vehicles');

/* ── plant ── */
for (const shop of ['Press', 'Body', 'Paint', 'Assembly', 'Plant']) { for (const k of ['Availability', 'Performance', 'Quality', 'OEE']) { N('OEE', `${shop}/${k}`, 'float64', '%', { range: { min: 0, max: 100 } }); } }
N('OEE', 'Plant/GoodCount', 'uint32', 'vehicles'); N('OEE', 'Plant/ScrapCount', 'uint32', 'vehicles', { description: 'EOL failures + paint repairs this shift' });
S('SHIFT', 'ShiftId', true); S('SHIFT', 'ShiftStart'); S('SHIFT', 'Clock', false, 'Plant clock (simulated, ISO UTC)'); T('SHIFT', 'Break', 'bool', M(false), { oc: true });
N('SHIFT', 'Plan', 'uint32', 'vehicles'); N('SHIFT', 'PlanToDate', 'uint32', 'vehicles'); N('SHIFT', 'Actual', 'uint32', 'vehicles'); N('SHIFT', 'Variance', 'int32', 'vehicles'); N('SHIFT', 'Attainment', 'float64', '%');
N('ALARMS', 'ActiveCount', 'uint16', '', { oc: true }); S('ALARMS', 'Latest/Code', true); S('ALARMS', 'Latest/Text', true); N('ALARMS', 'Latest/Severity', 'uint16', '', { oc: true });

/* ── scenario controls (not published) ── */
const C = (id, k, dataType, value, description) => tags.push({ id, name: id, dataType, writable: true, generator: M(value), address: { plantControl: k }, description });
C('Sim_AndonPull', 'AndonPull', 'uint8', 0, 'Write a GA station number (1-30) to pull the andon there');
C('Sim_AndonReason', 'AndonReason', 'string', '', 'Reason for the next Sim_AndonPull (empty = random)');
C('Sim_AndonHoldS', 'AndonHoldS', 'uint16', 0, 'Resolve time of the next Sim_AndonPull in s (0 = random)');
C('Sim_PressFault', 'PressFault', 'uint8', 0, 'Write 1 or 2: fault on that press line');
C('Sim_PressDieChange', 'PressDieChange', 'uint8', 0, 'Write 1 or 2: start a die change on that press line');
C('Sim_RobotFault', 'RobotFault', 'uint8', 0, 'Write 1-3: robot fault in the underbody / framing / respot cell');
C('Sim_PaintStopS', 'PaintStopS', 'uint32', 0, 'Write seconds: stop the paint conveyor that long');
C('Sim_EolLeakRate', 'EolLeakRate', 'float64', 0.012, 'Probability that a vehicle fails the water test');

const devices = Object.fromEntries(DEVICES.map(d => [d.id, { edgeNode: d.edge, styles: ['sparkplug', 'uns'], unsPath: `${d.area}/${d.path}` }]));
for (const t of tags) { if (t.address.device && !devices[t.address.device]) { throw new Error('unknown device ' + t.address.device); } }

const preset = {
  title: 'ACME Motors Spartanburg',
  description: 'Vehicle assembly plant: press shop, body-in-white, paint, general assembly with andon, end-of-line test, shifts and OEE. UNS JSON under acme/spartanburg/# and Sparkplug B group ACME-Spartanburg (one edge node per shop).',
  device: {
    name: 'ACME-Spartanburg',
    description: 'ACME Motors vehicle assembly plant, Spartanburg SC',
    identity: { vendor: 'plant-sims', model: 'MQTT auto plant', softwareVersion: '0.1.0' },
    updateMs: 1000, timeFactor: 1, seed: '20261129', run: 'run'
  },
  model: { initial: 'Production', states: { Production: {} } },
  groups: [],
  tags,
  alarms: [
    { id: 'PL1_FAULT', code: 'PRS-101', text: 'Press line 1 fault', severity: 700, category: 'press' },
    { id: 'PL2_FAULT', code: 'PRS-201', text: 'Press line 2 fault', severity: 700, category: 'press' },
    { id: 'BIW_UB_FAULT', code: 'BIW-110', text: 'Underbody cell robot fault', severity: 700, category: 'body' },
    { id: 'BIW_FR_FAULT', code: 'BIW-120', text: 'Framing station robot fault', severity: 700, category: 'body' },
    { id: 'BIW_RS_FAULT', code: 'BIW-130', text: 'Respot cell robot fault', severity: 700, category: 'body' },
    { id: 'PAINT_CONVEYOR_FAULT', code: 'PNT-301', text: 'Paint conveyor fault', severity: 700, category: 'paint' },
    { id: 'PAINT_OVEN_BURNER', code: 'PNT-320', text: 'E-coat oven burner flame failure', severity: 800, category: 'paint' },
    { id: 'GA_ANDON_STOP', code: 'GA-401', text: 'GA line stopped by andon', severity: 600, category: 'assembly' },
    { id: 'GA_CONVEYOR_FAULT', code: 'GA-410', text: 'GA conveyor fault', severity: 700, category: 'assembly' },
    { id: 'GA_STARVED', code: 'GA-420', text: 'GA line starved', severity: 500, category: 'assembly' }
  ],
  scenarios: [
    { id: 'paint-hvac-failure', name: 'Paint booth HVAC failure', description: 'Booth humidity climbs ~0.03 %RH/s for 15 min: humidity high alarms, paint FTT drops, then recovers.',
      steps: [{ atS: 0, action: 'fault', fault: { target: tid('BOOTH-BC', 'Humidity'), type: 'drift', params: { ratePerS: 0.03 }, durationS: 900 } }, { atS: 60, action: 'fault', fault: { target: tid('BOOTH-CC', 'Humidity'), type: 'drift', params: { ratePerS: 0.025 }, durationS: 840 } }] },
    { id: 'ecoat-oven-burner', name: 'E-coat oven burner trip', description: 'Burner flame failure: oven cools ~0.05 °C/s for 10 min, below-cure alarm, undercured bodies go to repair.',
      steps: [{ atS: 0, action: 'alarm', id: 'PAINT_OVEN_BURNER' }, { atS: 0, action: 'fault', fault: { target: tid('ED-OVEN', 'Temperature'), type: 'drift', params: { ratePerS: -0.05 }, durationS: 600 } }, { atS: 600, action: 'clearAlarm', id: 'PAINT_OVEN_BURNER' }] },
    { id: 'andon-material-shortage', name: 'Andon: material shortage at CH-14', description: 'Andon pulled at chassis station 14 for a missing part, held 5 min: the GA line stops at the end of the takt.',
      steps: [{ atS: 0, action: 'write', tag: 'Sim_AndonReason', value: 'Missing / short part' }, { atS: 0, action: 'write', tag: 'Sim_AndonHoldS', value: 300 }, { atS: 0, action: 'write', tag: 'Sim_AndonPull', value: 14 }, { atS: 1, action: 'write', tag: 'Sim_AndonReason', value: '' }, { atS: 1, action: 'write', tag: 'Sim_AndonHoldS', value: 0 }] },
    { id: 'biw-robot-fault', name: 'Framing robot fault', description: 'A framing-station robot faults: the BIW line stops 2-8 min, the body store drains.',
      steps: [{ atS: 0, action: 'write', tag: 'Sim_RobotFault', value: 2 }] },
    { id: 'weld-current-drop', name: 'Underbody weld current drop', description: 'Underbody weld current setpoint falls to 7.6 kA for 10 min (worn secondary cable): low current alarm, weld defects.',
      steps: [{ atS: 0, action: 'write', tag: tid('BIW-UB', 'WeldCurrentSetpoint'), value: 7.6 }, { atS: 600, action: 'write', tag: tid('BIW-UB', 'WeldCurrentSetpoint'), value: 9.5 }] },
    { id: 'press-die-change', name: 'Press line 1 die change now', description: 'Starts a SMED die change on press line 1 (about 8 min).',
      steps: [{ atS: 0, action: 'write', tag: 'Sim_PressDieChange', value: 1 }] },
    { id: 'press-double-blank', name: 'Press line 2 fault', description: 'Press line 2 stops on a fault (double blank, misfeed …) for 2-10 min.',
      steps: [{ atS: 0, action: 'write', tag: 'Sim_PressFault', value: 2 }] },
    { id: 'paint-conveyor-stop', name: 'Paint conveyor down 40 min', description: 'The paint conveyor stops for 40 min: the painted body store drains and GA runs starved.',
      steps: [{ atS: 0, action: 'write', tag: 'Sim_PaintStopS', value: 2400 }] },
    { id: 'eol-water-leaks', name: 'Water test leaks', description: 'A sealing problem: 25 % of vehicles fail the water test for 30 min; EOL FTT falls below 90 %.',
      steps: [{ atS: 0, action: 'write', tag: 'Sim_EolLeakRate', value: 0.25 }, { atS: 1800, action: 'write', tag: 'Sim_EolLeakRate', value: 0.012 }] },
    { id: 'broker-outage', name: 'Network loss 60 s', description: 'Every MQTT session drops without DISCONNECT: Wills fire (NDEATH, UNS _status offline), sessions return with bdSeq + 1.',
      steps: [{ atS: 0, action: 'fault', fault: { target: 'device', type: 'commLoss', durationS: 60 } }] }
  ],
  randomFaults: [
    { target: tid('BOOTH-BC', 'Humidity'), type: 'quality', params: { quality: 'bad' }, mtbfS: 14400, durationS: { min: 30, max: 120 }, enabled: true },
    { target: 'device', type: 'commLoss', params: {}, mtbfS: 28800, durationS: { min: 10, max: 60 }, enabled: false }
  ],
  settings: {
    publishIntervalMs: 5000, publishMode: 'all', mqttVersion: 4, groupId: 'ACME-Spartanburg', defaultEdgeNode: 'Plant-GW', defaultStyles: ['sparkplug', 'uns'],
    aliases: true, primaryHostId: '', legacyState: false, unsPrefix: 'acme/spartanburg', unsEnvelope: 'envelope', unsTimestamp: 'ms',
    reconnectDelayMs: 2000, clientIdPrefix: 'acme-spartanburg', devices, bdSeq: {},
    plant: {}
  }
};

fs.writeFileSync(new URL('../presets/acme-spartanburg.json', import.meta.url), JSON.stringify(preset, null, 2) + '\n');
const per = DEVICES.map(d => `${d.id}:${tags.filter(t => t.address.device === d.id).length}`).join(' ');
console.log(`presets/acme-spartanburg.json: ${DEVICES.length} devices, ${tags.length} tags (${per})`);
