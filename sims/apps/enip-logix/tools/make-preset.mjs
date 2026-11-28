#!/usr/bin/env node
/*
 * Generates presets/ab-1756-l83e.json and presets/ab-5069-l330er.json: the same packaging-line
 * program on a ControlLogix 5580 and a CompactLogix 5380.  node tools/make-preset.mjs
 */
import fs from 'node:fs';

const UDTS = {
  LINE_STATUS: {
    description: 'Line state, rates and counts',
    members: [
      { name: 'State', type: 'DINT' }, { name: 'StateText', type: 'STRING' }, { name: 'Speed', type: 'REAL' }, { name: 'SpeedSP', type: 'REAL' },
      { name: 'GoodCount', type: 'DINT' }, { name: 'RejectCount', type: 'DINT' }, { name: 'TotalCount', type: 'DINT' },
      { name: 'Running', type: 'BOOL' }, { name: 'Faulted', type: 'BOOL' }, { name: 'Starved', type: 'BOOL' }, { name: 'Blocked', type: 'BOOL' },
      { name: 'FaultCode', type: 'DINT' }, { name: 'Availability', type: 'REAL' }, { name: 'Performance', type: 'REAL' }, { name: 'Quality', type: 'REAL' }, { name: 'OEE', type: 'REAL' },
      { name: 'ShiftProduced', type: 'LINT' }, { name: 'EnergyKWh', type: 'LREAL' }, { name: 'CycleTime_ms', type: 'INT' }, { name: 'Spare', type: 'DINT', dims: 4 }
    ]
  },
  MOTOR: {
    description: 'VFD-driven motor',
    members: [
      { name: 'Run', type: 'BOOL' }, { name: 'Fault', type: 'BOOL' }, { name: 'Ready', type: 'BOOL' }, { name: 'Reverse', type: 'BOOL' },
      { name: 'SpeedRef', type: 'REAL' }, { name: 'Speed', type: 'REAL' }, { name: 'Amps', type: 'REAL' }, { name: 'MotorTemp', type: 'REAL' },
      { name: 'RunHours', type: 'DINT' }, { name: 'Starts', type: 'DINT' }, { name: 'FaultCode', type: 'INT' }, { name: 'Name', type: 'STRING' }
    ]
  },
  RECIPE: {
    description: 'Active product recipe',
    members: [
      { name: 'Name', type: 'STRING' }, { name: 'ProductCode', type: 'DINT' }, { name: 'TargetSpeed', type: 'REAL' }, { name: 'FillWeight_g', type: 'REAL' },
      { name: 'LabelID', type: 'INT' }, { name: 'CaseCount', type: 'INT' }, { name: 'Active', type: 'BOOL' }
    ]
  },
  CONVEYOR: {
    description: 'Accumulation conveyor zone',
    members: [{ name: 'Run', type: 'BOOL' }, { name: 'Jam', type: 'BOOL' }, { name: 'PhotoEye', type: 'BOOL' }, { name: 'Speed', type: 'REAL' }, { name: 'Count', type: 'DINT' }]
  }
};

const BASE_TAGS = {
  Line: { type: 'LINE_STATUS' },
  Motor: { type: 'MOTOR', dims: 8 },
  Recipe: { type: 'RECIPE' },
  Conveyor: { type: 'CONVEYOR', dims: 4 },
  AI_Eng: { type: 'REAL', dims: 16, access: 'ReadOnly' },
  Alarm: { type: 'BOOL', dims: 64, access: 'ReadOnly' },
  HMI_Cmd: { type: 'DINT', access: 'ReadWrite' }
};

const tags = [];
const T = (id, tagPath, dataType, generator, extra = {}) => tags.push({ id, name: extra.name || tagPath, description: extra.description || '', dataType, generator, address: { tagPath, ...(extra.address || {}) }, ...Object.fromEntries(Object.entries(extra).filter(([k]) => !['name', 'description', 'address'].includes(k))) });
const RUN = "state == 'Running'";

/* Line */
T('Line_State', 'Line.State', 'int32', { type: 'state', values: { Stopped: 0, Running: 1, Idle: 2, Starved: 3, Blocked: 4, Faulted: 5 }, default: 0 }, { description: '0 Stopped, 1 Running, 2 Idle, 3 Starved, 4 Blocked, 5 Faulted' });
T('Line_StateText', 'Line.StateText', 'string', { type: 'expr', expr: 'state' });
T('Line_SpeedSP', 'Line.SpeedSP', 'float32', { type: 'manual', value: 240 }, { writable: true, unit: 'bpm', range: { min: 0, max: 400 } });
T('Line_Speed', 'Line.Speed', 'float32', { type: 'expr', expr: `${RUN} ? Line_SpeedSP : 0` }, { unit: 'bpm', noise: { sigma: 1.2 }, decimals: 1, range: { min: 0, max: 400 } });
T('Line_GoodCount', 'Line.GoodCount', 'int32', { type: 'counter', ratePerS: 3.9, when: RUN }, { writable: true });
T('Line_RejectCount', 'Line.RejectCount', 'int32', { type: 'counter', ratePerS: 0.07, when: RUN }, { writable: true });
T('Line_TotalCount', 'Line.TotalCount', 'int32', { type: 'expr', expr: 'Line_GoodCount + Line_RejectCount' });
T('Line_Running', 'Line.Running', 'bool', { type: 'expr', expr: RUN });
T('Line_Faulted', 'Line.Faulted', 'bool', { type: 'expr', expr: "state == 'Faulted'" });
T('Line_Starved', 'Line.Starved', 'bool', { type: 'expr', expr: "state == 'Starved'" });
T('Line_Blocked', 'Line.Blocked', 'bool', { type: 'expr', expr: "state == 'Blocked'" });
T('Line_FaultCode', 'Line.FaultCode', 'int32', { type: 'state', values: { Faulted: 101 }, default: 0 });
T('Line_Availability', 'Line.Availability', 'float32', { type: 'walk', min: 82, max: 98, mean: 91, stepSigma: 0.05 }, { unit: '%', decimals: 2 });
T('Line_Performance', 'Line.Performance', 'float32', { type: 'walk', min: 78, max: 97, mean: 89, stepSigma: 0.05 }, { unit: '%', decimals: 2 });
T('Line_Quality', 'Line.Quality', 'float32', { type: 'expr', expr: 'Line_TotalCount > 0 ? 100 * Line_GoodCount / Line_TotalCount : 100' }, { unit: '%', decimals: 2 });
T('Line_OEE', 'Line.OEE', 'float32', { type: 'expr', expr: 'Line_Availability * Line_Performance * Line_Quality / 10000' }, { unit: '%', decimals: 2 });
T('Line_ShiftProduced', 'Line.ShiftProduced', 'int64', { type: 'expr', expr: 'Line_TotalCount' });
T('Line_EnergyKWh', 'Line.EnergyKWh', 'float64', { type: 'counter', ratePerS: 1, increment: 0.0125 }, { unit: 'kWh' });
T('Line_CycleTime_ms', 'Line.CycleTime_ms', 'int16', { type: 'walk', min: 230, max: 290, mean: 255, stepSigma: 1.5 }, { unit: 'ms' });

/* Motors */
const MOTORS = ['Infeed conveyor', 'Rinser', 'Filler main drive', 'Capper', 'Labeler', 'Case packer', 'Discharge conveyor', 'Palletizer infeed'];
MOTORS.forEach((label, i) => {
  const p = `Motor[${i}]`, f = (0.6 + 0.1 * (i % 4)).toFixed(2);
  T(`M${i}_Name`, `${p}.Name`, 'string', { type: 'constant', value: label });
  T(`M${i}_Run`, `${p}.Run`, 'bool', { type: 'expr', expr: RUN });
  T(`M${i}_Fault`, `${p}.Fault`, 'bool', { type: 'expr', expr: i === 3 ? "state == 'Faulted'" : '0' });
  T(`M${i}_Speed`, `${p}.Speed`, 'float32', { type: 'expr', expr: `${RUN} ? Line_SpeedSP * ${f} / 4 : 0` }, { unit: 'Hz', noise: { sigma: 0.15 }, decimals: 2 });
  T(`M${i}_Amps`, `${p}.Amps`, 'float32', { type: 'follow', tag: `M${i}_Speed`, gain: 0.22, offset: 0.8, tauS: 3 }, { unit: 'A', noise: { sigma: 0.05 }, decimals: 2 });
  T(`M${i}_Temp`, `${p}.MotorTemp`, 'float32', { type: 'follow', tag: `M${i}_Amps`, gain: 2.2, offset: 28, tauS: 240 }, { unit: 'degC', decimals: 1, alarms: [{ type: 'hi', limit: 85, deadband: 2, text: `${label} motor temperature high`, code: `M${i}_TEMP_HI` }] });
  T(`M${i}_Hours`, `${p}.RunHours`, 'int32', { type: 'counter', ratePerS: 1 / 3600, start: 12000 + i * 1777, when: RUN }, { unit: 'h' });
});

/* Recipe */
T('Recipe_Name', 'Recipe.Name', 'string', { type: 'manual', value: 'COLA-12OZ-24PK' }, { writable: true, maxLength: 82 });
T('Recipe_ProductCode', 'Recipe.ProductCode', 'int32', { type: 'manual', value: 40112 }, { writable: true });
T('Recipe_TargetSpeed', 'Recipe.TargetSpeed', 'float32', { type: 'manual', value: 240 }, { writable: true, unit: 'bpm' });
T('Recipe_FillWeight', 'Recipe.FillWeight_g', 'float32', { type: 'manual', value: 355 }, { writable: true, unit: 'g' });
T('Recipe_LabelID', 'Recipe.LabelID', 'int16', { type: 'manual', value: 7 }, { writable: true });
T('Recipe_CaseCount', 'Recipe.CaseCount', 'int16', { type: 'manual', value: 24 }, { writable: true });
T('Recipe_Active', 'Recipe.Active', 'bool', { type: 'constant', value: true });

/* Conveyors */
for (let i = 0; i < 4; i++) {
  const p = `Conveyor[${i}]`;
  T(`CV${i}_Run`, `${p}.Run`, 'bool', { type: 'expr', expr: `${RUN} || state == 'Starved'` });
  T(`CV${i}_Jam`, `${p}.Jam`, 'bool', { type: 'expr', expr: i === 0 ? "state == 'Blocked'" : '0' });
  T(`CV${i}_PhotoEye`, `${p}.PhotoEye`, 'bool', { type: 'square', low: false, high: true, periodS: 0.6 + i * 0.1, duty: 0.4 }, { updateMs: 200 });
  T(`CV${i}_Speed`, `${p}.Speed`, 'float32', { type: 'expr', expr: `${RUN} ? Line_SpeedSP * 0.11 : 0` }, { unit: 'm/min', decimals: 1 });
  T(`CV${i}_Count`, `${p}.Count`, 'int32', { type: 'counter', ratePerS: 3.9, when: RUN, start: i * 1000 });
}

/* Analog inputs */
const AI = [
  ['AI_InfeedAir', 'Infeed air pressure', 'bar', 5.6, 6.8], ['AI_BowlLevel', 'Filler bowl level', '%', 55, 75], ['AI_ProductTemp', 'Product temperature', 'degC', 3, 6],
  ['AI_CO2', 'CO2 supply pressure', 'bar', 3.1, 3.9], ['AI_GlycolTemp', 'Glycol supply temperature', 'degC', -3, 1], ['AI_Vacuum', 'Vacuum', 'kPa', -82, -70],
  ['AI_Hydraulic', 'Hydraulic pressure', 'bar', 118, 132], ['AI_Ambient', 'Ambient temperature', 'degC', 19, 27]
];
AI.forEach(([id, name, unit, min, max], i) => T(id, `AI_Eng[${i}]`, 'float32', { type: 'walk', min, max, stepSigma: (max - min) / 200 }, { name, unit, decimals: 2 }));
T('AI_Raw', 'AI_Raw', 'int16', { type: 'random', min: 3277, max: 16383 }, { arrayLength: 16, description: '4-20 mA raw counts (1756-IF16)' });
T('Zone_Temp', 'Zone_Temp', 'float32', { type: 'walk', min: 180, max: 196, stepSigma: 0.2 }, { arrayLength: 6, unit: 'degC', decimals: 1, description: 'Shrink tunnel zones' });

/* HMI */
T('HMI_Start', 'HMI_Start', 'bool', { type: 'manual', value: false }, { writable: true, address: { role: 'start' }, description: 'Momentary: start the line' });
T('HMI_Stop', 'HMI_Stop', 'bool', { type: 'manual', value: false }, { writable: true, address: { role: 'stop' }, description: 'Momentary: stop the line' });
T('HMI_Reset', 'HMI_Reset', 'bool', { type: 'manual', value: false }, { writable: true, address: { role: 'reset' }, description: 'Momentary: fault reset' });
T('HMI_Mode', 'HMI_Mode', 'int8', { type: 'manual', value: 1 }, { writable: true, description: '1 Auto, 2 Manual, 3 Maintenance' });
T('HMI_PB', 'HMI_PB', 'bool', { type: 'manual', value: false }, { writable: true, arrayLength: 32, description: 'BOOL[32] pushbuttons (DWORD storage; bit writes are read-modify-write)' });
['JogFwd', 'JogRev', 'BypassReject', 'LampTest'].forEach((n, b) => T(`HMI_${n}`, `HMI_Cmd.${b}`, 'bool', { type: 'manual', value: false }, { writable: true }));

/* Alarms */
T('Alarm', 'Alarm', 'bool', { type: 'manual', value: false }, { arrayLength: 64, address: { role: 'alarmBits' }, description: 'Alarm bits (catalog alarm "bit")' });
T('AlarmCode', 'AlarmCode', 'int32', { type: 'manual', value: 0 }, { address: { role: 'alarmCode' } });
T('AlarmCount', 'AlarmCount', 'int32', { type: 'manual', value: 0 }, { address: { role: 'alarmCount' } });

/* Misc */
T('Heartbeat', 'Heartbeat', 'int32', { type: 'counter', ratePerS: 1 });
T('Shift', 'Shift', 'int8', { type: 'steps', values: [1, 2, 3], dwellS: 28800 });
T('Batch_ID', 'Batch_ID', 'string', { type: 'manual', value: 'B-20261128-01' }, { writable: true });
T('LastFaultTime', 'LastFaultTime', 'datetime', { type: 'constant', value: 1795850000000 }, { description: 'LINT, microseconds since 1970 (Logix DT)' });
T('Trend_Buffer', 'Trend_Buffer', 'float32', { type: 'expr', expr: '50 + 10 * sin(t / 30 + index / 25)' }, { arrayLength: 500, decimals: 3, description: 'REAL[500] for fragmented reads' });

/* Programs */
T('Main_CycleCount', 'Program:MainProgram.CycleCount', 'int32', { type: 'counter', ratePerS: 3.9, when: RUN });
T('Main_StepNo', 'Program:MainProgram.StepNo', 'int16', { type: 'steps', values: [10, 20, 30, 40, 50], dwellS: 3 });
T('Main_CycleTime', 'Program:MainProgram.CycleTime_us', 'int32', { type: 'walk', min: 1800, max: 4200, stepSigma: 40 }, { unit: 'us' });
T('Main_DebugEnable', 'Program:MainProgram.Debug_Enable', 'bool', { type: 'manual', value: false }, { writable: true });
T('Main_TimerAcc', 'Program:MainProgram.Timer_ACC', 'int32', { type: 'ramp', min: 0, max: 5000, periodS: 5 }, { updateMs: 250 });
T('Filler_ValveOpen', 'Program:Filler.Valve_Open', 'bool', { type: 'expr', expr: `${RUN} && sin(t * 2 + index) > 0` }, { arrayLength: 24, updateMs: 500 });
T('Filler_FillWeight', 'Program:Filler.FillWeight', 'float32', { type: 'walk', min: 349, max: 361, mean: 355, stepSigma: 0.4 }, { arrayLength: 24, unit: 'g', decimals: 1 });
T('Filler_Rejects', 'Program:Filler.Rejects', 'int32', { type: 'counter', ratePerS: 0.03, when: RUN });
T('Filler_BowlLevel', 'Program:Filler.BowlLevel', 'float32', { type: 'follow', tag: 'AI_BowlLevel', tauS: 2 }, { unit: '%', decimals: 1 });

/* Simulator control (not in the controller) */
const SIM = [['SIM_ControllerSlot', 'slot', 'int16', 0, 'Slot the controller answers on (move it to simulate a wrong-slot client)'],
  ['SIM_MaxConnections', 'maxConnections', 'int32', 256, 'CIP connection limit (0 = every Forward Open refused)'],
  ['SIM_Download', 'download', 'bool', false, 'While true: a program download is in progress (tag services answer 0x05)']];
for (const [id, control, dt, v, d] of SIM) { tags.push({ id, name: id, description: d, dataType: dt, writable: true, generator: { type: 'manual', value: v }, address: { internal: true, control } }); }

const ALARMS = [
  { id: 'MOTOR_OVERLOAD', code: 'E101', numCode: 101, text: 'Capper motor overload (M3)', severity: 800, category: 'equipment', bit: 0 },
  { id: 'ESTOP', code: 'E001', numCode: 1, text: 'Emergency stop pressed', severity: 1000, category: 'safety', bit: 1 },
  { id: 'GUARD_OPEN', code: 'E002', numCode: 2, text: 'Guard door 4 open', severity: 900, category: 'safety', bit: 2 },
  { id: 'INFEED_JAM', code: 'E120', numCode: 120, text: 'Infeed conveyor jam', severity: 700, category: 'equipment', bit: 3 },
  { id: 'IO_FAULT', code: 'E204', numCode: 204, text: 'Local:3 I/O module connection fault (16#0204)', severity: 800, category: 'equipment', bit: 4 },
  { id: 'LOW_AIR', code: 'W210', numCode: 210, text: 'Instrument air pressure low', severity: 500, category: 'utility', bit: 10 },
  { id: 'LABEL_LOW', code: 'W220', numCode: 220, text: 'Label stock low', severity: 300, category: 'material', bit: 11 },
  { id: 'REJECT_FULL', code: 'W230', numCode: 230, text: 'Reject bin full', severity: 400, category: 'equipment', bit: 12 },
  { id: 'BATTERY_LOW', code: 'W900', numCode: 900, text: 'Controller energy storage / battery low (minor fault)', severity: 300, category: 'minorFault', bit: 62 },
  { id: 'MAJOR_FAULT_T04_C20', code: 'T04:C20', numCode: 420, text: 'Major fault Type 4 Code 20: array subscript too large (MainRoutine)', severity: 1000, category: 'majorFault', bit: 63 }
];

const MODEL = {
  initial: 'Running',
  states: {
    Running: { dwellS: { min: 600, max: 1800 }, next: { Starved: 3, Blocked: 2, Faulted: 1, Idle: 1 } },
    Starved: { dwellS: { min: 20, max: 120 }, next: { Running: 1 } },
    Blocked: { dwellS: { min: 15, max: 90 }, next: { Running: 1 } },
    Faulted: { dwellS: { min: 60, max: 300 }, next: { Running: 1 }, alarm: 'MOTOR_OVERLOAD' },
    Idle: { dwellS: { min: 60, max: 300 }, next: { Running: 1 } },
    Stopped: { auto: false }
  }
};

const SCENARIOS = [
  { id: 'major-fault', name: 'Major fault, then fault reset', description: 'Type 4 Code 20: the controller faults (status mode 5, bit 10), values freeze; cleared after 60 s.',
    steps: [{ atS: 0, action: 'alarm', id: 'MAJOR_FAULT_T04_C20' }, { atS: 60, action: 'clearAlarm', id: 'MAJOR_FAULT_T04_C20' }] },
  { id: 'program-mode', name: 'Switch to PROGRAM for a minute', description: 'Remote Program: values freeze, reads and writes keep working.',
    steps: [{ atS: 0, action: 'stop' }, { atS: 60, action: 'run' }] },
  { id: 'connection-limit', name: 'Connection limit reached', description: 'Every new Forward Open is refused (0x01/0x0113) for two minutes; open connections keep working.',
    steps: [{ atS: 0, action: 'write', tag: 'SIM_MaxConnections', value: 0 }, { atS: 120, action: 'write', tag: 'SIM_MaxConnections', value: 256 }] },
  { id: 'wrong-slot', name: 'Controller moved to slot 3', description: 'Clients routed to the old slot get 0x01/0x0204 after the Unconnected Send timeout, for two minutes.',
    steps: [{ atS: 0, action: 'write', tag: 'SIM_ControllerSlot', value: 3 }, { atS: 120, action: 'write', tag: 'SIM_ControllerSlot', value: 0 }] },
  { id: 'network-flap', name: 'Network flap', description: 'Two minutes of 10 s up / 5 s down with 200 ms latency.',
    steps: [{ atS: 0, action: 'fault', fault: { target: 'device', type: 'flap', params: { upS: 10, downS: 5 }, durationS: 120 } },
      { atS: 0, action: 'fault', fault: { target: 'device', type: 'latency', params: { ms: 200, jitterMs: 50 }, durationS: 120 } }] },
  { id: 'download', name: 'Program download', description: 'Tag services answer 0x05 for 20 s, then the 0xAC change counter moves so clients rebrowse.',
    steps: [{ atS: 0, action: 'stop' }, { atS: 0, action: 'write', tag: 'SIM_Download', value: true }, { atS: 20, action: 'write', tag: 'SIM_Download', value: false }, { atS: 22, action: 'run' }] },
  { id: 'infeed-jam', name: 'Infeed jam', description: 'Infeed conveyor jams; the line is blocked for 45 s.',
    steps: [{ atS: 0, action: 'alarm', id: 'INFEED_JAM' }, { atS: 0, action: 'state', state: 'Blocked' }, { atS: 45, action: 'clearAlarm', id: 'INFEED_JAM' }, { atS: 45, action: 'releaseState' }] }
];

const SETTINGS = { programs: ['MainProgram', 'Filler'], udts: UDTS, tags: BASE_TAGS };

function preset(p) {
  return {
    title: p.title,
    description: p.description,
    device: {
      name: p.name, description: p.deviceDescription, updateMs: 1000, timeFactor: 1, seed: p.seed, run: 'run',
      identity: { productName: p.productName, productCode: p.productCode, revision: p.revision, serial: p.serial, vendorId: 1, deviceType: 14 }
    },
    model: MODEL,
    groups: [],
    tags,
    alarms: ALARMS,
    scenarios: SCENARIOS,
    randomFaults: [{ target: 'device', type: 'latency', params: { ms: 400, jitterMs: 200 }, mtbfS: 7200, durationS: { min: 20, max: 90 }, enabled: false }],
    settings: { ...SETTINGS, ...p.settings }
  };
}

const out = new URL('../presets/', import.meta.url);
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(new URL('ab-1756-l83e.json', out), JSON.stringify(preset({
  title: 'ControlLogix 5580 (1756-L83E) packaging line',
  description: '1756-L83E/B rev 33.11 in slot 0 of a 10-slot chassis: a packaging-line program with Line / Motor[8] / Recipe / Conveyor[4] UDTs, analog arrays, HMI bits, Alarm[64], two programs.',
  name: 'PKG_LINE_1', deviceDescription: 'Packaging line 1, ControlLogix', seed: '1756-L83E',
  productName: '1756-L83E/B', productCode: 166, revision: '33.11', serial: '00C8FFBD',
  settings: { slot: 0, chassisSize: 10, maxConnections: 256, maxSessions: 128 }
}), null, 2) + '\n');
fs.writeFileSync(new URL('ab-5069-l330er.json', out), JSON.stringify(preset({
  title: 'CompactLogix 5380 (5069-L330ER) packaging line',
  description: '5069-L330ER/A rev 35.11 (the controller is slot 0; 8 local I/O slots): the same packaging-line program as the L83E preset.',
  name: 'PKG_LINE_2', deviceDescription: 'Packaging line 2, CompactLogix', seed: '5069-L330ER',
  productName: '5069-L330ER/A', productCode: 218, revision: '35.11', serial: '60A41C27',
  settings: { slot: 0, chassisSize: 9, maxConnections: 256, maxSessions: 120 }
}), null, 2) + '\n');
console.log(`presets written: ${tags.length} tags, ${ALARMS.length} alarms, ${SCENARIOS.length} scenarios`);
