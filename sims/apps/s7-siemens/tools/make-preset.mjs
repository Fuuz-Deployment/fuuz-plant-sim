#!/usr/bin/env node
/*
 * Generates presets/siemens-1516-3pn.json, siemens-1215c.json, siemens-315-2dp.json.
 *
 * One packaging-line PLC program, laid out the way a TIA "standard" (non-optimized) DB lays it
 * out: BOOLs pack into bytes, anything ≥ 2 bytes starts on an even offset, structs start even.
 * Offsets are computed here, so the tag table can never overlap. Family differences: DTL / LREAL /
 * WSTRING / ULINT on 1200 and 1500 (LTIME on 1500), DT and REAL instead on the 300, T and C areas
 * only on the 300.
 *
 *   node tools/make-preset.mjs
 */
import fs from 'node:fs';
import { S7_TYPES, typeSize } from '../src/s7/types.mjs';

const out = new URL('../presets/', import.meta.url);

function dbLayout(db, fields) {
  /* fields: [{ id, name, type, length?, dataType, arrayLength?, ...tag }] → tags with offsets */
  let byte = 0, bit = 0;
  const tags = [];
  for (const f of fields) {
    if (f.align === 'struct') { if (bit) { byte++; bit = 0; } if (byte % 2) { byte++; } continue; }
    const a = { area: 'DB', db, type: f.type };
    if (f.length) { a.length = f.length; }
    if (f.type === 'BOOL') {
      a.offset = byte; a.bit = bit;
      const n = f.arrayLength || 1;
      bit += n; byte += bit >> 3; bit &= 7;
    } else {
      if (bit) { byte++; bit = 0; }
      const sz = typeSize(a);
      if (sz > 1 && byte % 2) { byte++; }
      a.offset = byte;
      byte += sz * (f.arrayLength || 1);
    }
    const { type, length, align, ...tag } = f;
    tags.push({ ...tag, address: a });
  }
  return { tags, size: Math.max(2, (bit ? byte + 1 : byte) + 1 & ~1) };
}

const bool = (id, name, generator, extra = {}) => ({ id, name, type: 'BOOL', dataType: 'bool', generator, ...extra });
const real = (id, name, unit, generator, extra = {}) => ({ id, name, type: 'REAL', dataType: 'float32', unit, decimals: 2, generator, ...extra });
const manual = value => ({ type: 'manual', value });

function program(family) {
  const big = family !== '300';
  const DB = n => `"${{ 1: 'Line', 10: 'Motors', 20: 'Analog', 30: 'Recipe', 40: 'Alarms' }[n]}"`;

  /* DB1 "Line" */
  const line = dbLayout(1, [
    bool('Running', `${DB(1)}.Running`, { type: 'expr', expr: "state == 'Running'" }),
    bool('Faulted', `${DB(1)}.Faulted`, { type: 'expr', expr: "state == 'Fault'" }),
    bool('Starved', `${DB(1)}.Starved`, { type: 'expr', expr: "state == 'Starved'" }),
    bool('Blocked', `${DB(1)}.Blocked`, { type: 'expr', expr: "state == 'Blocked'" }),
    bool('AutoMode', `${DB(1)}.AutoMode`, manual(true), { writable: true }),
    bool('Cmd_Start', `${DB(1)}.Cmd.Start`, manual(false), { writable: true, description: 'HMI start (pulse; the PLC resets it)' }),
    bool('Cmd_Stop', `${DB(1)}.Cmd.Stop`, manual(false), { writable: true, description: 'HMI stop (pulse)' }),
    bool('Cmd_Reset', `${DB(1)}.Cmd.Reset`, manual(false), { writable: true, description: 'HMI fault reset (pulse)' }),
    { id: 'State', name: `${DB(1)}.State`, type: 'INT', dataType: 'int16', description: '1 running, 2 idle, 3 starved, 4 blocked, 5 fault, 6 stopped', generator: { type: 'state', values: { Running: 1, Idle: 2, Starved: 3, Blocked: 4, Fault: 5, Stopped: 6 }, default: 0 } },
    real('SpeedSP', `${DB(1)}.SpeedSetpoint`, 'ppm', manual(120), { writable: true, range: { min: 0, max: 200 }, decimals: 1 }),
    real('Speed', `${DB(1)}.Speed`, 'ppm', { type: 'expr', expr: "state == 'Running' ? SpeedSP : 0" }, { noise: { sigma: 0.6 }, decimals: 1, range: { min: 0, max: 200 }, group: 'fast' }),
    { id: 'GoodCount', name: `${DB(1)}.GoodCount`, type: 'DINT', dataType: 'int32', writable: true, generator: { type: 'counter', ratePerS: 2, when: "state == 'Running'" } },
    { id: 'RejectCount', name: `${DB(1)}.RejectCount`, type: 'DINT', dataType: 'int32', writable: true, generator: { type: 'counter', ratePerS: 0.04, when: "state == 'Running'" } },
    { id: 'TotalCount', name: `${DB(1)}.TotalCount`, type: 'DINT', dataType: 'int32', generator: { type: 'expr', expr: 'GoodCount + RejectCount' } },
    real('Availability', `${DB(1)}.OEE.Availability`, '%', { type: 'walk', min: 80, max: 97, mean: 90, stepSigma: 0.05 }, { decimals: 1 }),
    real('Performance', `${DB(1)}.OEE.Performance`, '%', { type: 'walk', min: 85, max: 99, mean: 93, stepSigma: 0.05 }, { decimals: 1 }),
    real('Quality', `${DB(1)}.OEE.Quality`, '%', { type: 'expr', expr: 'TotalCount > 0 ? GoodCount / TotalCount * 100 : 100' }, { decimals: 2 }),
    real('OEE', `${DB(1)}.OEE.OEE`, '%', { type: 'expr', expr: 'Availability * Performance * Quality / 10000' }, { decimals: 1 }),
    { id: 'RunTime', name: `${DB(1)}.RunTime`, type: 'TIME', dataType: 'int32', unit: 'ms', generator: { type: 'counter', ratePerS: 1000, when: "state == 'Running'" } },
    real('CycleTime', `${DB(1)}.CycleTime`, 'ms', { type: 'expr', expr: 'Speed > 1 ? 60000 / Speed : 0' }, { decimals: 1 }),
    big ? { id: 'ShiftStart', name: `${DB(1)}.ShiftStart`, type: 'DTL', dataType: 'datetime', generator: manual(0) }
      : { id: 'ShiftStart', name: `${DB(1)}.ShiftStart`, type: 'DT', dataType: 'datetime', generator: manual(0) },
    { id: 'ProductCode', name: `${DB(1)}.ProductCode`, type: 'STRING', length: 20, dataType: 'string', maxLength: 20, writable: true, generator: { type: 'steps', values: ['PRD-1001-500G', 'PRD-2040-1KG', 'PRD-3300-250G'], dwellS: 3600 } },
    { id: 'BatchId', name: `${DB(1)}.BatchId`, type: 'STRING', length: 16, dataType: 'string', maxLength: 16, generator: { type: 'steps', values: ['B26-1128-01', 'B26-1128-02', 'B26-1128-03', 'B26-1128-04'], dwellS: 1800 } },
    ...(big ? [{ id: 'LineName', name: `${DB(1)}.LineName`, type: 'WSTRING', length: 16, dataType: 'string', maxLength: 16, writable: true, generator: manual('Linie 1 – Füllen') }] : []),
    { id: 'LastStopReason', name: `${DB(1)}.LastStopReason`, type: 'INT', dataType: 'int16', description: '1 idle, 2 starved, 3 blocked, 4 fault, 5 stop command', generator: manual(0) },
    big ? { id: 'EnergyTotal', name: `${DB(1)}.EnergyTotal`, type: 'LREAL', dataType: 'float64', unit: 'kWh', decimals: 3, generator: { type: 'counter', start: 18234.5, increment: 0.001, ratePerS: 12, when: "state == 'Running'" } }
      : real('EnergyTotal', `${DB(1)}.EnergyTotal`, 'kWh', { type: 'counter', start: 18234.5, increment: 0.01, ratePerS: 1.2, when: "state == 'Running'" }, { decimals: 2 }),
    ...(big ? [{ id: 'ItemsTotal', name: `${DB(1)}.ItemsTotal`, type: 'ULINT', dataType: 'uint64', generator: { type: 'counter', start: 48213377, ratePerS: 2, when: "state == 'Running'" } }] : []),
    ...(family === '1500' ? [{ id: 'RunTimeTotal', name: `${DB(1)}.RunTimeTotal`, type: 'LTIME', dataType: 'int64', unit: 'ms', generator: { type: 'counter', start: 3600000 * 4120, ratePerS: 1000, when: "state == 'Running'" } }] : [])
  ]);

  /* DB10 "Motors": Motor[1..8] of UDT Drive { Run, Fault, Ready : BOOL; Speed, Current, Temperature : REAL; Hours : DINT } */
  const motorFields = [];
  const base = [1450, 1450, 960, 2900, 1450, 720, 1450, 1450];
  for (let i = 1; i <= 8; i++) {
    const p = `${DB(10)}.Motor[${i}]`;
    const on = i === 8 ? '0' : "state == 'Running'";
    motorFields.push({ align: 'struct' });
    motorFields.push(bool(`M${i}_Run`, `${p}.Run`, { type: 'expr', expr: on }));
    motorFields.push(bool(`M${i}_Fault`, `${p}.Fault`, { type: 'expr', expr: i === 3 ? "state == 'Fault'" : '0' }));
    motorFields.push(bool(`M${i}_Ready`, `${p}.Ready`, { type: 'expr', expr: i === 3 ? "state != 'Fault'" : (i === 8 ? '0' : '1') }));
    motorFields.push(real(`M${i}_Speed`, `${p}.Speed`, 'rpm', { type: 'expr', expr: `${on} ? ${base[i - 1]} * Speed / max(SpeedSP, 1) : 0` }, { decimals: 0, noise: { sigma: 3 }, group: 'fast' }));
    motorFields.push(real(`M${i}_Current`, `${p}.Current`, 'A', { type: 'follow', tag: `M${i}_Speed`, gain: 0.006 + i * 0.0005, offset: i === 8 ? 0 : 0.8, tauS: 3 }, { decimals: 2, ...(i === 3 ? { alarms: [{ type: 'hi', limit: 14, deadband: 0.5, delayS: 5, text: 'Drive -M3 current high', code: 'DB10.M3.I_HI' }] } : {}) }));
    motorFields.push(real(`M${i}_Temp`, `${p}.Temperature`, 'degC', { type: 'walk', min: 32, max: 78, mean: i === 8 ? 24 : 48 + i, stepSigma: 0.05, revert: 0.01 }, { decimals: 1, ...(i === 3 ? { alarms: [{ type: 'hi', limit: 75, deadband: 1, text: 'Drive -M3 motor temperature high', code: 'DB10.M3.T_HI' }] } : {}) }));
    motorFields.push({ id: `M${i}_Hours`, name: `${p}.Hours`, type: 'DINT', dataType: 'int32', unit: 'h', generator: { type: 'counter', start: 8000 + i * 731, ratePerS: 1 / 3600, when: on } });
  }
  const motors = dbLayout(10, motorFields);

  /* DB20 "Analog" */
  const analog = dbLayout(20, [
    real('TankLevel', `${DB(20)}.TankLevel`, '%', { type: 'triangle', min: 22, max: 91, periodS: 900 }, { decimals: 1, alarms: [{ type: 'lo', limit: 25, deadband: 1, text: 'Buffer tank level low', code: 'DB20.LVL_LO' }] }),
    real('TankTemp', `${DB(20)}.TankTemperature`, 'degC', { type: 'walk', min: 55, max: 76, mean: 65, stepSigma: 0.12, revert: 0.02 }, { alarms: [{ type: 'hi', limit: 72, deadband: 0.5, text: 'Buffer tank temperature high', code: 'DB20.TT_HI' }] }),
    real('Pressure', `${DB(20)}.Pressure`, 'bar', { type: 'sine', min: 1.8, max: 2.4, periodS: 120 }, { decimals: 3 }),
    real('Flow', `${DB(20)}.Flow`, 'l/min', { type: 'expr', expr: "state == 'Running' ? Speed * 0.42 : 0" }, { noise: { sigma: 0.3 } }),
    real('AirPressure', `${DB(20)}.AirPressure`, 'bar', { type: 'walk', min: 5.6, max: 6.8, mean: 6.3, stepSigma: 0.01 }, { alarms: [{ type: 'lo', limit: 5.8, deadband: 0.05, delayS: 10, text: 'Compressed air pressure low', code: 'DB20.AIR_LO' }] }),
    real('Humidity', `${DB(20)}.Humidity`, '%RH', { type: 'walk', min: 35, max: 65, mean: 48, stepSigma: 0.05 }, { decimals: 1 }),
    real('AmbientTemp', `${DB(20)}.AmbientTemperature`, 'degC', { type: 'sine', min: 21, max: 27, periodS: 86400, phaseDeg: -90 }, { decimals: 1 }),
    real('Vibration', `${DB(20)}.VibrationRMS`, 'mm/s', { type: 'walk', min: 0.4, max: 9, mean: 1.8, stepSigma: 0.03, revert: 0.05 }, { alarms: [{ type: 'hi', limit: 7.1, text: 'Vibration above ISO 10816 zone C', code: 'DB20.VIB_HI' }] }),
    real('Voltage', `${DB(20)}.SupplyVoltage`, 'V', { type: 'walk', min: 392, max: 408, mean: 400, stepSigma: 0.2 }, { decimals: 1 }),
    real('Power', `${DB(20)}.ActivePower`, 'kW', { type: 'expr', expr: "state == 'Running' ? 38 + Speed * 0.05 : 7.5" }, { noise: { sigma: 0.4 } }),
    { id: 'RawInputs', name: `${DB(20)}.RawInputs`, type: 'INT', dataType: 'int16', arrayLength: 8, description: 'Analog raw counts 0..27648', generator: { type: 'walk', min: 0, max: 27648, mean: 13824, stepSigma: 60 } }
  ]);

  /* DB30 "Recipe" */
  const recipe = dbLayout(30, [
    bool('RecipeActive', `${DB(30)}.Active`, manual(true), { writable: true }),
    { id: 'RecipeNo', name: `${DB(30)}.Number`, type: 'INT', dataType: 'int16', writable: true, generator: manual(3) },
    { id: 'RecipeName', name: `${DB(30)}.Name`, type: 'STRING', length: 24, dataType: 'string', maxLength: 24, writable: true, generator: manual('TOMATO-SAUCE-500G') },
    real('FillTarget', `${DB(30)}.FillTarget`, 'g', manual(500), { writable: true }),
    real('FillTolerance', `${DB(30)}.FillTolerance`, 'g', manual(2.5), { writable: true }),
    { id: 'MixTime', name: `${DB(30)}.MixTime`, type: 'TIME', dataType: 'int32', unit: 'ms', writable: true, generator: manual(90000) },
    real('TempSetpoint', `${DB(30)}.TemperatureSetpoint`, 'degC', manual(65), { writable: true })
  ]);

  /* DB40 "Alarms" */
  const alarms = dbLayout(40, [
    { id: 'AlarmWords', name: `${DB(40)}.Words`, type: 'WORD', dataType: 'uint16', arrayLength: 4, description: 'One bit per active alarm (catalog `bit`)', generator: manual([0, 0, 0, 0]) },
    bool('AlarmAck', `${DB(40)}.Acknowledge`, manual(false), { writable: true, description: 'HMI acknowledge (pulse)' })
  ]);

  const m = [
    { id: 'Clock_1Hz', name: 'Clock_1Hz', dataType: 'bool', group: 'fast', generator: { type: 'square', low: false, high: true, periodS: 1, duty: 0.5 }, address: { area: 'M', offset: 0, bit: 5, type: 'BOOL' } },
    { id: 'Clock_2Hz', name: 'Clock_2Hz', dataType: 'bool', group: 'fast', generator: { type: 'square', low: false, high: true, periodS: 0.5, duty: 0.5 }, address: { area: 'M', offset: 0, bit: 3, type: 'BOOL' } },
    { id: 'FirstScan', name: 'FirstScan', dataType: 'bool', generator: manual(false), address: { area: 'M', offset: 1, bit: 0, type: 'BOOL' } },
    { id: 'Heartbeat', name: 'Heartbeat', dataType: 'int16', generator: { type: 'counter', ratePerS: 1, rollover: 32767 }, address: { area: 'M', offset: 10, type: 'INT' } },
    { id: 'ScanTime', name: 'ScanTime', dataType: 'float32', unit: 'ms', decimals: 2, generator: { type: 'walk', min: 1.2, max: 6.5, mean: 2.8, stepSigma: 0.05 }, address: { area: 'M', offset: 20, type: 'REAL' } },
    { id: 'ShiftNo', name: 'ShiftNo', dataType: 'int16', generator: { type: 'steps', values: [1, 2, 3], dwellS: 28800 }, address: { area: 'M', offset: 30, type: 'INT' } }
  ];

  const io = [
    { id: 'EStopOK', name: 'EStop_OK', dataType: 'bool', generator: manual(true), address: { area: 'I', offset: 0, bit: 0, type: 'BOOL' } },
    { id: 'GuardClosed', name: 'Guard_Closed', dataType: 'bool', generator: manual(true), address: { area: 'I', offset: 0, bit: 1, type: 'BOOL' } },
    { id: 'PartPresent', name: 'Part_Present', dataType: 'bool', group: 'fast', generator: { type: 'expr', expr: "state == 'Running' ? floor(t * 4) % 2 : 0" }, address: { area: 'I', offset: 0, bit: 2, type: 'BOOL' } },
    { id: 'LowAirSwitch', name: 'Air_Pressure_Low', dataType: 'bool', generator: { type: 'expr', expr: 'AirPressure < 5.8' }, address: { area: 'I', offset: 0, bit: 3, type: 'BOOL' } },
    { id: 'TankLevelRaw', name: 'TankLevel_Raw', dataType: 'int16', generator: { type: 'expr', expr: 'TankLevel * 276.48' }, address: { area: 'PE', offset: 64, type: 'INT' }, description: 'Peripheral input word PIW64' },
    { id: 'ConveyorRun', name: 'Conveyor_Run', dataType: 'bool', generator: { type: 'expr', expr: "state == 'Running'" }, address: { area: 'Q', offset: 0, bit: 0, type: 'BOOL' } },
    { id: 'BeaconGreen', name: 'Beacon_Green', dataType: 'bool', generator: { type: 'expr', expr: "state == 'Running'" }, address: { area: 'Q', offset: 0, bit: 1, type: 'BOOL' } },
    { id: 'BeaconAmber', name: 'Beacon_Amber', dataType: 'bool', generator: { type: 'expr', expr: "state == 'Idle' || state == 'Starved' || state == 'Blocked'" }, address: { area: 'Q', offset: 0, bit: 2, type: 'BOOL' } },
    { id: 'BeaconRed', name: 'Beacon_Red', dataType: 'bool', generator: { type: 'expr', expr: "state == 'Fault' || state == 'Stopped'" }, address: { area: 'Q', offset: 0, bit: 3, type: 'BOOL' } },
    { id: 'SpeedRef', name: 'Speed_Reference', dataType: 'int16', generator: { type: 'expr', expr: "state == 'Running' ? SpeedSP * 138.24 : 0" }, address: { area: 'PA', offset: 64, type: 'INT' }, description: 'Peripheral output word PQW64 (0..27648)' }
  ];

  const tc = family !== '300' ? [] : [
    { id: 'T_StartDelay', name: 'T1 start delay', dataType: 'int32', unit: 'ms', writable: true, generator: manual(5000), address: { area: 'T', offset: 1, type: 'TIMER' } },
    { id: 'T_JamTimeout', name: 'T2 jam timeout', dataType: 'int32', unit: 'ms', writable: true, generator: manual(12000), address: { area: 'T', offset: 2, type: 'TIMER' } },
    { id: 'T_Horn', name: 'T3 horn', dataType: 'int32', unit: 'ms', generator: { type: 'expr', expr: "state == 'Fault' ? 3000 : 0" }, address: { area: 'T', offset: 3, type: 'TIMER' } },
    { id: 'C_Cases', name: 'C1 case count', dataType: 'int16', writable: true, generator: { type: 'counter', ratePerS: 0.2, rollover: 1000, when: "state == 'Running'" }, address: { area: 'C', offset: 1, type: 'COUNTER' } },
    { id: 'C_Pallets', name: 'C2 pallet count', dataType: 'int16', writable: true, generator: { type: 'counter', ratePerS: 0.005, rollover: 1000, when: "state == 'Running'" }, address: { area: 'C', offset: 2, type: 'COUNTER' } }
  ];

  const sim = [
    { id: 'Sim_PutGetBlocked', name: 'Simulator: PUT/GET blocked', dataType: 'bool', writable: true, generator: manual(false), address: { area: 'SIM' }, description: 'Scenario control: as if PUT/GET were switched off in TIA' },
    { id: 'Sim_WrongSlot', name: 'Simulator: refuse every slot', dataType: 'bool', writable: true, generator: manual(false), address: { area: 'SIM' }, description: 'Scenario control: drops clients and refuses new ones as if they used the wrong slot' }
  ];

  return {
    tags: [...line.tags, ...motors.tags, ...analog.tags, ...recipe.tags, ...alarms.tags, ...m, ...io, ...tc, ...sim],
    dbs: [
      { number: 1, name: 'Line', size: line.size }, { number: 10, name: 'Motors', size: motors.size }, { number: 20, name: 'Analog', size: analog.size },
      { number: 30, name: 'Recipe', size: recipe.size }, { number: 40, name: 'Alarms', size: alarms.size },
      { number: 50, name: 'Trace (optimized)', size: 64, optimized: true },
      { number: 60, name: 'Config (write protected)', size: 16, writeProtected: true }
    ]
  };
}

const ALARMS = [
  { id: 'DRIVE_M3_FAULT', code: 'ALM 1001', text: 'Drive -M3 infeed conveyor: fault (SINAMICS G120)', severity: 800, category: 'equipment', bit: 0 },
  { id: 'ESTOP', code: 'ALM 1002', text: 'Emergency stop circuit open', severity: 1000, category: 'safety', bit: 1 },
  { id: 'GUARD_OPEN', code: 'ALM 1003', text: 'Safety door -S12 open', severity: 900, category: 'safety', bit: 2 },
  { id: 'LOW_AIR', code: 'ALM 1004', text: 'Compressed air pressure low', severity: 500, category: 'utility', bit: 3 },
  { id: 'STARVED', code: 'ALM 1005', text: 'Infeed starved: no product at -B7', severity: 300, category: 'process', bit: 4 },
  { id: 'BLOCKED', code: 'ALM 1006', text: 'Outfeed blocked: accumulation full at -B21', severity: 300, category: 'process', bit: 5 },
  { id: 'PN_DEVICE_FAILURE', code: 'ALM 1007', text: 'PROFINET IO device failure: ET200SP station_2', severity: 800, category: 'network', bit: 6 },
  { id: 'BATTERY_LOW', code: 'ALM 1008', text: 'Buffer battery low on HMI panel', severity: 200, category: 'maintenance', bit: 7 }
];

const MODEL = {
  initial: 'Running',
  states: {
    Running: { dwellS: { min: 600, max: 1800 }, next: { Idle: 2, Starved: 2, Blocked: 1, Fault: 1 } },
    Idle: { dwellS: { min: 60, max: 240 }, next: { Running: 1 } },
    Starved: { dwellS: { min: 30, max: 150 }, next: { Running: 1 }, alarm: 'STARVED' },
    Blocked: { dwellS: { min: 30, max: 120 }, next: { Running: 1 }, alarm: 'BLOCKED' },
    Fault: { dwellS: { min: 60, max: 300 }, next: { Running: 1 }, alarm: 'DRIVE_M3_FAULT' },
    Stopped: { auto: false }
  }
};

const SCENARIOS = [
  { id: 'cpu-stop', name: 'CPU goes to STOP', description: 'The CPU stops for a minute (values freeze, SZL 0x0424 reports STOP), then restarts.', steps: [{ atS: 0, action: 'stop' }, { atS: 60, action: 'run' }] },
  { id: 'putget-disabled', name: 'PUT/GET switched off', description: 'Every classic read and write gets header error 0x8104 for two minutes, as after a TIA download with PUT/GET off.', steps: [{ atS: 0, action: 'write', tag: 'Sim_PutGetBlocked', value: true }, { atS: 120, action: 'write', tag: 'Sim_PutGetBlocked', value: false }] },
  { id: 'wrong-slot', name: 'Client on the wrong slot', description: 'Connections are dropped and every new COTP connect is refused for a minute, as when a client is configured with the wrong rack / slot.', steps: [{ atS: 0, action: 'write', tag: 'Sim_WrongSlot', value: true }, { atS: 60, action: 'write', tag: 'Sim_WrongSlot', value: false }] },
  { id: 'network-flap', name: 'Network flap', description: 'Two minutes of 10 s up / 5 s down with 300 ms latency.', steps: [{ atS: 0, action: 'fault', fault: { target: 'device', type: 'flap', params: { upS: 10, downS: 5 }, durationS: 120 } }, { atS: 0, action: 'fault', fault: { target: 'device', type: 'latency', params: { ms: 300, jitterMs: 100 }, durationS: 120 } }] },
  { id: 'drive-fault', name: 'Drive -M3 fault', description: 'The infeed drive faults; the line stops until reset (Cmd_Reset or the alarm Clear).', steps: [{ atS: 0, action: 'state', state: 'Fault' }, { atS: 0, action: 'fault', fault: { target: 'M3_Temp', type: 'drift', params: { ratePerS: 0.3 }, durationS: 90 } }, { atS: 90, action: 'releaseState' }] },
  { id: 'estop', name: 'E-stop and recovery', description: 'E-stop pressed, line stopped; released after 30 s and restarted.', steps: [{ atS: 0, action: 'alarm', id: 'ESTOP' }, { atS: 0, action: 'write', tag: 'EStopOK', value: false }, { atS: 0, action: 'state', state: 'Stopped' }, { atS: 30, action: 'clearAlarm', id: 'ESTOP' }, { atS: 30, action: 'write', tag: 'EStopOK', value: true }, { atS: 35, action: 'state', state: 'Running' }, { atS: 35, action: 'releaseState' }] }
];

const PRESETS = {
  'siemens-1516-3pn': {
    title: 'CPU 1516-3 PN/DP (S7-1500)',
    description: 'Packaging line PLC. S7-1500 persona: SZL 0x0011 with 5 records (module, hardware, firmware V2.9.2, memory card, boot loader), PDU up to 960, slots 0 / 1, LTIME / ULINT / WSTRING / DTL.',
    family: '1500',
    device: { name: 'LINE1_PLC', description: 'Line 1 filling and packing, CPU 1516-3 PN/DP', identity: { orderNumber: '6ES7 516-3AN02-0AB0', firmware: 'V2.9.2', hwVersion: 2, serial: 'S V-C9TR31052021', asName: 'S71500/ET200MP station_1', moduleTypeName: 'CPU 1516-3 PN/DP', plantId: '', copyright: 'Original Siemens Equipment', bootLoader: 'V3.3.0', memoryCard: '6ES7 954-8LE03-0AA0', memoryCardSerial: 'SMC_0B7A61D9' } },
    settings: { family: '1500', opcua: true, putGet: true, putGetWriteError: '8104', allowedSlots: [0, 1], wrongSlot: 'dr', maxPdu: 960, amq: 8, maxConnections: 64, optimizedDbError: 5, szlRefuse: [], areas: { M: 1024, I: 1024, Q: 1024 } }
  },
  'siemens-1215c': {
    title: 'CPU 1215C DC/DC/DC (S7-1200)',
    description: 'Packaging line PLC. S7-1200 persona: SZL 0x0011 with 3 records (MLFB repeated in the firmware record, V4.6.0), PDU 240 (480 is a setting), slots 0 / 1, 0x0232 refused.',
    family: '1200',
    device: { name: 'CELL2_PLC', description: 'Cell 2 case packer, CPU 1215C DC/DC/DC', identity: { orderNumber: '6ES7 215-1AG40-0XB0', firmware: 'V4.6.0', hwVersion: 16, serial: 'S C-J4T81726', asName: 'S71200/ET200S station_1', moduleTypeName: 'CPU 1215C DC/DC/DC', plantId: '', copyright: 'Original Siemens Equipment' } },
    settings: { family: '1200', opcua: true, putGet: true, putGetWriteError: '8104', allowedSlots: [0, 1], wrongSlot: 'dr', maxPdu: 240, amq: 3, maxConnections: 16, optimizedDbError: 5, szlRefuse: ['0x0232'], areas: { M: 1024, I: 1024, Q: 1024 } }
  },
  'siemens-315-2dp': {
    title: 'CPU 315-2 PN/DP (S7-300)',
    description: 'Packaging line PLC. S7-300 persona: slot 2, PDU 240, timers and counters, PLC start / stop and clock read.',
    family: '300',
    device: { name: 'PLC_315', description: 'Legacy line PLC, CPU 315-2 PN/DP', identity: { orderNumber: '6ES7 315-2EH14-0AB0', firmware: 'V3.2.6', hwVersion: 1, serial: 'S C-D4XR17052014', asName: 'SIMATIC 300(1)', moduleTypeName: 'CPU 315-2 PN/DP', plantId: '', copyright: 'Original Siemens Equipment', bootLoader: 'V3.3.0', memoryCardSerial: 'MMC 267FF11F' } },
    settings: { family: '300', opcua: false, putGet: true, putGetWriteError: '8104', allowedSlots: [2], wrongSlot: 'dr', maxPdu: 240, amq: 3, maxConnections: 16, optimizedDbError: 5, szlRefuse: [], areas: { M: 2048, I: 1024, Q: 1024, T: 256, C: 256 } }
  }
};

for (const [id, p] of Object.entries(PRESETS)) {
  const prog = program(p.family);
  const cfg = {
    title: p.title, description: p.description,
    device: { ...p.device, updateMs: 1000, timeFactor: 1, seed: id, run: 'run' },
    model: MODEL,
    groups: [{ id: 'fast', name: 'Fast (250 ms)', updateMs: 250 }],
    tags: prog.tags.map(t => ({ description: '', unit: '', writable: false, ...t })),
    alarms: ALARMS,
    scenarios: SCENARIOS,
    randomFaults: [{ target: 'Vibration', type: 'spike', params: { probability: 0.2, magnitude: 4 }, mtbfS: 7200, durationS: { min: 30, max: 90 }, enabled: false }],
    settings: { ...p.settings, dbs: prog.dbs }
  };
  fs.writeFileSync(new URL(id + '.json', out), JSON.stringify(cfg, null, 2) + '\n');
  console.log(`${id}: ${cfg.tags.length} tags, DBs ${prog.dbs.map(d => `${d.number}(${d.size})`).join(' ')}`);
}
void S7_TYPES;
