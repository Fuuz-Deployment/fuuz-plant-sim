#!/usr/bin/env node
/*
 * Writes presets/aerostructures-plant.json: an AS9100 aerostructures plant (ACME Aerostructures,
 * Wichita): composite cleanroom with an AFP cell and a hand-layup cell, two autoclaves, two 5-axis
 * trim-and-drill machining centers, an ultrasonic C-scan, a CMM, two assembly jigs, prepreg
 * out-time, serialized traceability (work order, serials, AS9102 FAI, NCR / MRB) and utilities.
 * Values and limits follow PROTOCOL.md § 3.
 *
 *   node scripts/make-preset.mjs        (re-run after editing; the JSON is what the app loads)
 *
 * Unit tags (state, phase, serials, counts, most process values) are 'manual' tags the plant runtime
 * (src/plant.mjs) writes; environmental values are core generators; the autoclave air and part
 * thermocouples are 'follow' chains on the runtime's heater demand, so tag faults on them reach the
 * cure-spec logic. Address paths are relative to the site (settings.enterprise / settings.site are
 * prepended): browse path and string node id are ENT-ACME/SITE-WICHITA/<area>/<line>/<unit>/<signal>.
 */
import fs from 'node:fs';

const tags = [];
const walk = (min, max, mean, stepSigma, revert = 0.05) => ({ type: 'walk', min, max, mean, start: mean, stepSigma, revert });
const manual = value => ({ type: 'manual', value });
const nameOf = path => path.split('/').slice(-2).join('.');
const clean = o => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
const tag = (id, path, dataType, generator, extra = {}) => tags.push(clean({ id, name: nameOf(path), dataType, generator, address: { path }, ...extra }));
/* a float32 process value with a unit */
const omitType = ({ dataType, ...rest }) => rest;
const f = (id, path, unit, generator, extra = {}) => tag(id, path, extra.dataType || 'float32', generator, { unit, decimals: 2, ...omitType(extra) });
/* runtime-written tags */
const mi = (id, path, v = 0, extra = {}) => tag(id, path, extra.dataType || 'int32', manual(v), omitType(extra));
const mf = (id, path, unit, v = 0, extra = {}) => tag(id, path, 'float32', manual(v), { unit, decimals: 2, ...extra });
const ms = (id, path, v = '', extra = {}) => tag(id, path, 'string', manual(v), extra);
const mb = (id, path, v = false, extra = {}) => tag(id, path, 'bool', manual(v), extra);
const STATE_DOC = 'Unit state: 0 Stopped, 1 Idle (starved), 2 Running, 3 Blocked, 4 Held, 5 Down';
const unitState = (k, p) => { mi(k + '_State', p + '/State', 1, { description: STATE_DOC }); ms(k + '_StateText', p + '/StateText', 'Idle'); };

/* ── site: plant state and alarm summary ───────────────────────────────────────────────── */
const ALM = 'AREA-OPS/LINE-SCADA/ALM01';
tag('SITE_PlantState', 'AREA-OPS/LINE-SCADA/SITE/PlantState', 'string', { type: 'state', values: { Production: 'Production', Maintenance: 'Maintenance' }, default: 'Unknown' });
tag('SITE_PlantStateCode', 'AREA-OPS/LINE-SCADA/SITE/PlantStateCode', 'int16', { type: 'state', values: { Production: 1, Maintenance: 2 }, default: 0 }, { description: '1 Production, 2 Maintenance stand-down' });
mi('SITE_ActiveAlarmCount', ALM + '/ActiveAlarmCount');
ms('SITE_ActiveAlarmCode', ALM + '/ActiveAlarmCode', '', { description: 'Code of the highest-severity active alarm (newest first on a tie); empty when none' });
ms('SITE_ActiveAlarmText', ALM + '/ActiveAlarmText');
mi('SITE_ActiveAlarmSeverity', ALM + '/ActiveAlarmSeverity', 0, { dataType: 'int16' });

/* ── traceability (MES) ────────────────────────────────────────────────────────────────── */
const TR = 'AREA-OPS/LINE-TRACE/MES01';
ms('TRACE_WorkOrder', TR + '/WorkOrder'); ms('TRACE_PartNumber', TR + '/PartNumber'); ms('TRACE_PartDescription', TR + '/PartDescription');
mi('TRACE_WOQty', TR + '/WOQty'); mi('TRACE_WOStarted', TR + '/WOStarted', 0, { description: 'Serials released to op 10 on the current work order' });
ms('TRACE_LastSerialStarted', TR + '/LastSerialStarted'); ms('TRACE_LastSerialShipped', TR + '/LastSerialShipped');
mb('TRACE_FAIRequired', TR + '/FAIRequired', true, { description: 'AS9102 first article inspection still open on the current work order' });
ms('TRACE_FAISerial', TR + '/FAISerial'); ms('TRACE_FAIStatus', TR + '/FAIStatus', 'Open', { description: 'Open, Complete or Failed' });
mi('TRACE_NCROpen', TR + '/NCROpen'); mi('TRACE_NCRTotal', TR + '/NCRTotal'); ms('TRACE_LastNCR', TR + '/LastNCR');
mi('TRACE_MRBHold', TR + '/MRBHold', 0, { description: 'Parts on Material Review Board hold' });
mi('TRACE_ScrapCount', TR + '/ScrapCount'); mi('TRACE_ShippedCount', TR + '/ShippedCount'); mi('TRACE_WIPCount', TR + '/WIPCount');
mf('TRACE_FPY', TR + '/FirstPassYield', '%', 100, { decimals: 1, range: { min: 0, max: 100 }, description: 'Parts through final inspection with no NCR ÷ parts through final inspection or scrapped' });
ms('TRACE_LastEvent', TR + '/LastEvent');
for (const q of ['Cure', 'Machining', 'NDT', 'CMM', 'Assembly']) { mi('TRACE_Queue' + q, TR + '/Queue' + q, 0, { dataType: 'int16', description: `Parts waiting for ${q}` }); }

/* ── composites: cleanroom, prepreg, layup ─────────────────────────────────────────────── */
const CR = 'AREA-COMPOSITES/LINE-CLEANROOM/CR01';
f('CR_Temp', CR + '/Temp', 'degC', walk(20.3, 22.8, 21.5, 0.03), { range: { min: 10, max: 35 },
  alarms: [{ type: 'hi', limit: 24, deadband: 0.2, delayS: 120, severity: 600, code: 'CR_TEMP_HI', text: 'Cleanroom above 24 °C: layup on hold' },
    { type: 'lo', limit: 18, deadband: 0.2, delayS: 120, severity: 600, code: 'CR_TEMP_LO', text: 'Cleanroom below 18 °C: layup on hold' }] });
f('CR_RH', CR + '/RH', '%RH', walk(38, 52, 45, 0.15), { decimals: 1, range: { min: 0, max: 100 },
  alarms: [{ type: 'hi', limit: 60, deadband: 1, delayS: 120, severity: 600, code: 'CR_RH_HI', text: 'Cleanroom humidity above 60 %RH: layup on hold' }] });
f('CR_Particles05', CR + '/Particles0_5um', 'count/m3', walk(150000, 900000, 380000, 9000, 0.03), { decimals: 0, dataType: 'float64', range: { min: 0, max: 5000000 },
  alarms: [{ type: 'hi', limit: 3520000, deadband: 50000, delayS: 60, severity: 700, code: 'CR_ISO8_EXCEEDED', text: 'Cleanroom particles ≥0.5 µm above ISO 14644-1 Class 8 (3,520,000 /m³)' }] });
f('CR_Particles5', CR + '/Particles5um', 'count/m3', { type: 'follow', tag: 'CR_Particles05', gain: 0.0075, tauS: 30 }, { decimals: 0, dataType: 'float64' });
f('CR_DiffPressure', CR + '/DiffPressure', 'Pa', walk(10, 15, 12.5, 0.05), { decimals: 1,
  alarms: [{ type: 'lo', limit: 5, deadband: 0.5, delayS: 60, severity: 500, code: 'CR_DP_LO', text: 'Cleanroom differential pressure below 5 Pa' }] });
const MAT = 'AREA-COMPOSITES/LINE-CLEANROOM/MAT01';
ms('PREPREG_MaterialLot', MAT + '/MaterialLot', '', { writable: true, description: 'Prepreg lot on the floor; writing a new lot number issues a fresh lot (out-time 0)' });
tag('PREPREG_MaterialType', MAT + '/MaterialType', 'string', { type: 'constant', value: 'IM7/8552 UD 194 gsm' });
mf('PREPREG_OutTimeH', MAT + '/OutTimeH', 'h', 0, { writable: true, decimals: 2, range: { min: 0, max: 800 }, description: 'Accumulated time out of the freezer (writable: the runtime continues from the written value)',
  alarms: [{ type: 'hi', limit: 648, severity: 500, code: 'PREPREG_OUTLIFE_90', text: 'Prepreg lot past 90 % of its out-life' },
    { type: 'hihi', limit: 720, severity: 850, code: 'PREPREG_OUTLIFE_EXPIRED', text: 'Prepreg out-life (720 h) expired: layup on hold, lot to be replaced' }] });
mf('PREPREG_OutLifeLimitH', MAT + '/OutLifeLimitH', 'h', 720, { decimals: 0 });
f('PREPREG_OutLifeRemainingH', MAT + '/OutLifeRemainingH', 'h', { type: 'expr', expr: 'max(0, PREPREG_OutLifeLimitH - PREPREG_OutTimeH)' }, { decimals: 1 });
mf('PREPREG_UsedKg', MAT + '/UsedKg', 'kg', 0, { decimals: 1 });
f('PREPREG_FreezerTemp', 'AREA-COMPOSITES/LINE-CLEANROOM/FRZ01/Temp', 'degC', walk(-23, -19.5, -21, 0.05), { decimals: 1,
  alarms: [{ type: 'hi', limit: -18, deadband: 0.3, delayS: 300, severity: 700, code: 'FRZ_TEMP_HI', text: 'Prepreg freezer above -18 °C' }] });

for (const [k, unit, afp] of [['LAY1', 'LAY01', true], ['LAY2', 'LAY02', false]]) {
  const p = 'AREA-COMPOSITES/LINE-LAYUP/' + unit;
  unitState(k, p);
  mi(k + '_Phase', p + '/Phase', 0, { dataType: 'int16', description: '0 Idle, 1 Kitting, 2 Layup, 3 Debulk, 4 Bagging, 5 Transfer' });
  ms(k + '_PhaseText', p + '/PhaseText', 'Idle');
  ms(k + '_PartSerial', p + '/PartSerial'); ms(k + '_PartNumber', p + '/PartNumber');
  mi(k + '_PlyCount', p + '/PlyCount', 0, { dataType: 'int16' }); mi(k + '_PlyTotal', p + '/PlyTotal', 0, { dataType: 'int16' });
  mi(k + '_PartsCompleted', p + '/PartsCompleted');
  mf(k + '_CycleTimeMin', p + '/CycleTimeMin', 'min', 0, { decimals: 1, description: 'Last part, kitting to transfer' });
  if (afp) {
    mf(k + '_LayupRate', p + '/LayupRate', 'kg/h', 0, { decimals: 1, range: { min: 0, max: 60 } });
    mf(k + '_HeadTemp', p + '/HeadTemp', 'degC', 22, { decimals: 1, range: { min: 0, max: 80 } });
    mf(k + '_CompactionForce', p + '/CompactionForce', 'N', 0, { decimals: 0, range: { min: 0, max: 1000 } });
    mi(k + '_TowsActive', p + '/TowsActive', 0, { dataType: 'int16', description: 'Tows feeding (16-tow head)' });
  } else {
    mf(k + '_DebulkVacuum', p + '/DebulkVacuum', 'inHg', 0, { decimals: 1, range: { min: 0, max: 30 } });
  }
}

/* ── composites: autoclave cure ────────────────────────────────────────────────────────── */
for (const [k, unit] of [['AC1', 'AC01'], ['AC2', 'AC02']]) {
  const p = 'AREA-COMPOSITES/LINE-CURE/' + unit;
  unitState(k, p);
  mi(k + '_Phase', p + '/Phase', 0, { dataType: 'int16', description: '0 Idle, 1 Loading, 2 LeakCheck, 3 Rebag, 4 Pressurize, 5 Ramp1, 6 IntermediateHold, 7 Ramp2, 8 CureDwell, 9 Cooldown, 10 Vent, 11 Unload' });
  ms(k + '_PhaseText', p + '/PhaseText', 'Idle');
  ms(k + '_LoadId', p + '/LoadId', '', { description: 'Cure load (lot) id on the cure record' });
  ms(k + '_RecipeId', p + '/RecipeId'); ms(k + '_CureSpec', p + '/CureSpec');
  mi(k + '_PartCount', p + '/PartCount', 0, { dataType: 'int16' }); ms(k + '_PartSerials', p + '/PartSerials', '', { description: 'Serials in the load, comma separated' });
  mf(k + '_AirTempSP', p + '/AirTempSP', 'degC', 24, { decimals: 1, range: { min: 0, max: 250 } });
  mf(k + '_AirTempDemand', p + '/AirTempDemand', 'degC', 24, { decimals: 1, description: 'Heater controller demand (the setpoint while the heaters are healthy)' });
  f(k + '_AirTemp', p + '/AirTemp', 'degC', { type: 'follow', tag: k + '_AirTempDemand', tauS: 60 }, { decimals: 1, noise: { sigma: 0.15 }, range: { min: 0, max: 250 },
    alarms: [{ type: 'hihi', limit: 196, severity: 950, code: k + '_OVERTEMP', text: `${unit} air over-temperature (196 °C)` }] });
  f(k + '_LeadTC', p + '/LeadTC', 'degC', { type: 'follow', tag: k + '_AirTemp', tauS: 240 }, { decimals: 1, noise: { sigma: 0.1 }, range: { min: 0, max: 250 }, description: 'Leading (hottest) part thermocouple' });
  f(k + '_LagTC', p + '/LagTC', 'degC', { type: 'follow', tag: k + '_AirTemp', tauS: 600 }, { decimals: 1, noise: { sigma: 0.1 }, range: { min: 0, max: 250 }, description: 'Lagging (coldest) part thermocouple; dwell is timed on it' });
  mf(k + '_HeatRate', p + '/HeatRate', 'degC/min', 0, { decimals: 2, description: 'Leading TC heat-up rate over the last 10 simulated minutes' });
  mf(k + '_Pressure', p + '/Pressure', 'psig', 0, { decimals: 1, range: { min: 0, max: 150 } });
  mf(k + '_PressureSP', p + '/PressureSP', 'psig', 0, { decimals: 0 });
  mf(k + '_BagVacuum', p + '/BagVacuum', 'inHg', 0, { decimals: 2, range: { min: 0, max: 30 } });
  mf(k + '_LeakRate', p + '/LeakRate', 'inHg/5min', 0, { decimals: 2, description: 'Bag leak check: vacuum loss over the 5 min hold (limit 2.0)' });
  ms(k + '_LeakCheckResult', p + '/LeakCheckResult', '', { description: 'Pass, Fail or empty' });
  mf(k + '_DwellElapsedMin', p + '/DwellElapsedMin', 'min', 0, { decimals: 1 });
  mf(k + '_CycleElapsedMin', p + '/CycleElapsedMin', 'min', 0, { decimals: 1 });
  mb(k + '_OutOfSpec', p + '/OutOfSpec', false, { description: 'A cure-spec condition is violated right now',
    alarms: [{ type: 'discrete', on: true, severity: 900, code: k + '_CURE_OOS', text: `${unit} cure out of specification` }] });
  mb(k + '_CureDeviation', p + '/CureDeviation', false, { description: 'Latched for the load: the parts get an NCR at unload' });
  ms(k + '_DeviationText', p + '/DeviationText');
  mf(k + '_HeaterPower', p + '/HeaterPower', 'kW', 0, { decimals: 0, range: { min: 0, max: 900 } });
  mi(k + '_CycleCount', p + '/CycleCount');
  mb(k + '_DoorLocked', p + '/DoorLocked');
}

/* ── machining: 5-axis trim and drill (OPC 40501-1 Machine Tools vocabulary) ───────────── */
for (const [k, unit] of [['CNC1', 'CNC01'], ['CNC2', 'CNC02']]) {
  const p = 'AREA-MACHINING/LINE-5AXIS/' + unit;
  unitState(k, p);
  mi(k + '_OperationMode', p + '/Monitoring/MachineTool/OperationMode', 1, { description: 'MachineOperationMode: 0 Manual, 1 Automatic, 2 Setup, 3 AutoWithManualIntervention, 4 Service, 5 Other' });
  mi(k + '_ChannelState', p + '/Monitoring/Channel1/ChannelState', 2, { description: 'ChannelState: 0 Active, 1 Interrupted, 2 Reset' });
  mf(k + '_FeedOverride', p + '/Monitoring/Channel1/FeedOverride', '%', 100, { writable: true, decimals: 0, range: { min: 0, max: 120 }, description: 'Scales the cutting phases (writable)' });
  mb(k + '_SpindleIsRotating', p + '/Monitoring/Spindle1/IsRotating');
  mf(k + '_SpindleSpeed', p + '/Monitoring/Spindle1/Speed', 'rpm', 0, { decimals: 0, range: { min: 0, max: 24000 } });
  mf(k + '_SpindleLoad', p + '/Monitoring/Spindle1/Load', '%', 0, { decimals: 1, range: { min: 0, max: 120 },
    alarms: [{ type: 'hi', limit: 90, deadband: 2, delayS: 10, severity: 600, code: k + '_SPINDLE_LOAD_HI', text: `${unit} spindle load above 90 %` }] });
  mf(k + '_SpindleTemp', p + '/Monitoring/Spindle1/Temperature', 'degC', 28, { decimals: 1 });
  mi(k + '_ProgramState', p + '/Production/ActiveProgram/State', 2, { description: 'ProductionProgramState: 0 Initializing, 1 Running, 2 Ended, 3 Interrupted, 4 Aborted' });
  ms(k + '_ProgramStateText', p + '/Production/ActiveProgram/StateText', 'Ended');
  ms(k + '_ActiveProgram', p + '/Production/ActiveProgram/Name');
  ms(k + '_JobIdentifier', p + '/Production/ActiveProgram/JobIdentifier', '', { description: 'Work order' });
  ms(k + '_PartSerial', p + '/Production/ActiveProgram/PartSerial');
  mi(k + '_PartsProduced', p + '/Production/PartsProduced');
  mf(k + '_CycleTimeMin', p + '/Production/CycleTimeMin', 'min', 0, { decimals: 1 });
  mi(k + '_ToolNumber', p + '/Equipment/ActiveTool/ToolNumber', 12, { dataType: 'int16', description: 'T12 PCD router (trim), T7 carbide drill' });
  mf(k + '_ToolLife', p + '/Equipment/ActiveTool/ToolLife', 'min', 0, { decimals: 1, description: 'Router time in cut, counting up (ToolLifeIndication 0 Time)' });
  tag(k + '_ToolLifeLimit', p + '/Equipment/ActiveTool/ToolLifeLimit', 'float32', { type: 'constant', value: 60 }, { unit: 'min', decimals: 0 });
  mf(k + '_DustExtractionFlow', p + '/DustExtractionFlow', 'm3/h', 450, { decimals: 0 });
  tag(k + '_DustExtractionLow', p + '/DustExtractionLow', 'bool', { type: 'expr', expr: `${k}_SpindleIsRotating && ${k}_DustExtractionFlow < 1500` },
    { alarms: [{ type: 'discrete', on: true, delayS: 20, severity: 650, code: k + '_DUST_LOW', text: `${unit} carbon dust extraction low while cutting` }] });
  mf(k + '_FixtureOffset', p + '/FixtureOffset', 'mm', 0, { writable: true, decimals: 3, description: 'Fixture / datum shift written by setup (moves the trim edge KC-07 at the CMM)' });
  mf(k + '_OEE', p + '/OEE', '%', 0, { decimals: 1, range: { min: 0, max: 100 } });
}

/* ── quality: ultrasonic C-scan ────────────────────────────────────────────────────────── */
{
  const k = 'UT1', p = 'AREA-QUALITY/LINE-NDT/UT01';
  unitState(k, p);
  mi(k + '_Phase', p + '/Phase', 0, { dataType: 'int16', description: '0 Idle, 1 Load, 2 Calibrate, 3 Scan, 4 Evaluate, 5 Unload' }); ms(k + '_PhaseText', p + '/PhaseText', 'Idle');
  ms(k + '_PartSerial', p + '/PartSerial');
  mf(k + '_ScanProgress', p + '/ScanProgress', '%', 0, { decimals: 1, range: { min: 0, max: 100 } });
  mf(k + '_ScanSpeed', p + '/ScanSpeed', 'mm/s', 0, { decimals: 0 });
  tag(k + '_Gain', p + '/Gain', 'float32', { type: 'constant', value: 42 }, { unit: 'dB', decimals: 1 });
  mf(k + '_Attenuation', p + '/Attenuation', 'dB', 0, { decimals: 2, description: 'Through-transmission attenuation vs. the reference standard' });
  f(k + '_WaterTemp', p + '/WaterTemp', 'degC', walk(20.5, 23.5, 22, 0.02), { decimals: 1 });
  mi(k + '_Indications', p + '/Indications', 0, { dataType: 'int16' });
  mi(k + '_Result', p + '/Result', 0, { dataType: 'int16', description: '0 None, 1 Accept, 2 Reject' }); ms(k + '_ResultText', p + '/ResultText');
  mi(k + '_Inspected', p + '/Inspected'); mi(k + '_Rejected', p + '/Rejected');
}

/* ── quality: CMM ──────────────────────────────────────────────────────────────────────── */
{
  const k = 'CMM1', p = 'AREA-QUALITY/LINE-CMM/CMM01';
  unitState(k, p);
  mi(k + '_Phase', p + '/Phase', 0, { dataType: 'int16', description: '0 Idle, 1 Load, 2 Align, 3 Measure, 4 Report, 5 Unload' }); ms(k + '_PhaseText', p + '/PhaseText', 'Idle');
  ms(k + '_PartSerial', p + '/PartSerial'); ms(k + '_Program', p + '/Program');
  mb(k + '_FAIPart', p + '/FAIPart', false, { description: 'Measuring an AS9102 first article (all features)' });
  mi(k + '_FeaturesMeasured', p + '/FeaturesMeasured'); mi(k + '_FeaturesTotal', p + '/FeaturesTotal');
  mi(k + '_OOTCount', p + '/OOTCount', 0, { dataType: 'int16' });
  mi(k + '_Result', p + '/Result', 0, { dataType: 'int16', description: '0 None, 1 Pass, 2 Fail' }); ms(k + '_ResultText', p + '/ResultText');
  mf(k + '_KCValue', p + '/KC07/Deviation', 'mm', 0, { decimals: 3, description: 'KC-07 trim edge position deviation, tolerance ±0.76 mm' });
  mf(k + '_KCCpk', p + '/KC07/Cpk', '', 1.6, { decimals: 2, range: { min: 0, max: 3 }, description: 'Cpk of KC-07 over the last 30 parts',
    alarms: [{ type: 'lo', limit: 1.33, deadband: 0.02, severity: 700, code: 'CMM_KC07_CPK_LOW', text: 'KC-07 Cpk below 1.33: key characteristic not capable' }] });
  mi(k + '_Inspected', p + '/Inspected'); mi(k + '_Failed', p + '/Failed');
  f(k + '_RoomTemp', p + '/RoomTemp', 'degC', walk(19.6, 20.5, 20.05, 0.01), { decimals: 2,
    alarms: [{ type: 'hi', limit: 21, deadband: 0.1, delayS: 120, severity: 600, text: 'CMM room above 21 °C: measurement on hold' },
      { type: 'lo', limit: 19, deadband: 0.1, delayS: 120, severity: 600, text: 'CMM room below 19 °C: measurement on hold' }] });
}

/* ── assembly jigs ─────────────────────────────────────────────────────────────────────── */
for (const [k, unit] of [['JIG1', 'JIG01'], ['JIG2', 'JIG02']]) {
  const p = 'AREA-ASSEMBLY/LINE-JIGS/' + unit;
  unitState(k, p);
  mi(k + '_JigStatus', p + '/JigStatus', 0, { dataType: 'int16', description: '0 Empty, 1 Loading, 2 Drilling, 3 Fastening, 4 Inspection, 5 Releasing' });
  ms(k + '_JigStatusText', p + '/JigStatusText', 'Empty');
  ms(k + '_PartSerial', p + '/PartSerial');
  mi(k + '_HolesDrilled', p + '/HolesDrilled'); mi(k + '_HolesTotal', p + '/HolesTotal');
  mi(k + '_FastenersInstalled', p + '/FastenersInstalled'); mi(k + '_FastenersTotal', p + '/FastenersTotal');
  mf(k + '_LastTorque', p + '/LastTorque', 'N.m', 0, { decimals: 2, description: 'Last fastener install torque, window 6.8–8.5 N·m' });
  mi(k + '_TorqueOOTCount', p + '/TorqueOOTCount', 0, { description: 'Fasteners removed and reinstalled (torque out of window)' });
  mf(k + '_ClampPressure', p + '/ClampPressure', 'bar', 0, { decimals: 2 });
  mi(k + '_Completed', p + '/Completed');
}

/* ── utilities ─────────────────────────────────────────────────────────────────────────── */
const U = 'AREA-UTILITIES/LINE-UTIL';
f('UTIL_N2TankLevel', U + '/N2TANK01/Level', '%', { type: 'triangle', min: 32, max: 88, periodS: 172800 }, { decimals: 1,
  alarms: [{ type: 'lo', limit: 20, deadband: 1, severity: 700, code: 'N2_LEVEL_LO', text: 'Liquid nitrogen tank below 20 % (autoclave pressurization)' }] });
f('UTIL_N2SupplyPressure', U + '/N2TANK01/SupplyPressure', 'psig', walk(205, 225, 215, 0.3), { decimals: 1,
  alarms: [{ type: 'lo', limit: 150, deadband: 2, delayS: 30, severity: 800, code: 'N2_PRESS_LO', text: 'Nitrogen supply below 150 psig: autoclaves cannot hold pressure' }] });
f('UTIL_AirHeaderPressure', U + '/AIR01/HeaderPressure', 'bar', walk(6.4, 7.2, 6.8, 0.01), { decimals: 2,
  alarms: [{ type: 'lo', limit: 5.5, delayS: 10, severity: 600, text: 'Compressed air header below 5.5 bar' }] });
f('UTIL_ChilledWaterTemp', U + '/CHW01/SupplyTemp', 'degC', walk(6, 8.5, 7, 0.02), { decimals: 1 });
f('UTIL_DustCollectorDP', U + '/DC01/DiffPressure', 'Pa', { type: 'ramp', min: 600, max: 1400, periodS: 86400 }, { decimals: 0,
  alarms: [{ type: 'hi', limit: 1500, severity: 500, text: 'Dust collector filter differential pressure high' }] });
f('UTIL_PlantDemand', U + '/MCC01/PlantDemand', 'kW', { type: 'expr', expr: '780 + AC1_HeaterPower + AC2_HeaterPower + (CNC1_SpindleIsRotating ? 45 : 0) + (CNC2_SpindleIsRotating ? 45 : 0)' }, { decimals: 0, noise: { sigma: 8 } });
tag('UTIL_EnergyTotal', U + '/MCC01/EnergyTotal', 'uint32', { type: 'counter', ratePerS: 0.25 }, { unit: 'kWh' });

const ALARMS = [
  { id: 'COMPOSITES_ESTOP', code: 'CMP-001', text: 'Composites area emergency stop', severity: 1000, category: 'safety' },
  { id: 'LAY1_TOW_JAM', code: 'AFP-110', text: 'LAY01 AFP: tow jam / cut failure at the head', severity: 600, category: 'equipment' },
  { id: 'LAY2_PROJECTOR_FAULT', code: 'LAY-210', text: 'LAY02: laser ply projector fault', severity: 500, category: 'equipment' },
  ...[1, 2].flatMap(n => [
    { id: `AC${n}_HEATER_FAULT`, code: `ACL-${n}01`, text: `AC0${n}: heater bank fault, cycle held`, severity: 900, category: 'process' },
    { id: `AC${n}_BAG_LEAK`, code: `ACL-${n}02`, text: `AC0${n}: vacuum bag leak detected`, severity: 800, category: 'process' },
    { id: `AC${n}_LEAK_CHECK_FAIL`, code: `ACL-${n}03`, text: `AC0${n}: bag leak check failed (> 2 inHg / 5 min): rebag`, severity: 700, category: 'process' }
  ]),
  ...[1, 2].flatMap(n => [
    { id: `CNC${n}_TOOL_BREAK`, code: `CNC-${n}11`, text: `CNC0${n}: broken tool detected (T12 router)`, severity: 700, category: 'equipment' },
    { id: `CNC${n}_SPINDLE_FAULT`, code: `CNC-${n}12`, text: `CNC0${n}: spindle drive fault`, severity: 800, category: 'equipment' }
  ]),
  { id: 'UT1_SQUIRTER_FAULT', code: 'NDT-401', text: 'UT01: squirter water path fault (no coupling)', severity: 600, category: 'equipment' },
  { id: 'CMM1_PROBE_CRASH', code: 'CMM-501', text: 'CMM01: probe collision, requalification required', severity: 700, category: 'equipment' },
  { id: 'JIG1_DRILL_FAULT', code: 'ASM-601', text: 'JIG01: drill end effector fault', severity: 600, category: 'equipment' },
  { id: 'JIG2_DRILL_FAULT', code: 'ASM-602', text: 'JIG02: drill end effector fault', severity: 600, category: 'equipment' }
];

const preset = {
  title: 'Aerostructures plant (composites, AS9100)',
  description: 'ACME Aerostructures, Wichita: composite cleanroom with AFP and hand layup, prepreg out-time, two autoclaves running real cure recipes, two 5-axis trim-and-drill machining centers (OPC 40501 vocabulary), ultrasonic C-scan, CMM with AS9102 FAI and KC Cpk, two assembly jigs, serialized traceability with NCR / MRB, utilities.',
  device: {
    name: 'AERO-WICHITA-01',
    description: 'Aerostructures plant SCADA / MES OPC UA server',
    identity: { manufacturerName: 'ACME Aerostructures', productUri: 'urn:acme:aerostructures:scada', softwareVersion: '7.3.0', buildNumber: '7300', applicationUri: 'urn:plant-sims:opcua-aerospace' },
    updateMs: 1000, timeFactor: 1, seed: '20261129', run: 'run'
  },
  model: { initial: 'Production', states: { Production: {}, Maintenance: {} } },
  groups: [],
  tags,
  alarms: ALARMS,
  scenarios: [
    { id: 'autoclave-heater-fault', name: 'Autoclave 1 heater fault', description: 'AC01 heater bank trips for 25 min: the cycle is held and the air and part temperatures fall. During a dwell the part TCs leave the cure band, which is a cure deviation: the load gets NCRs at unload and goes to MRB.',
      steps: [{ atS: 0, action: 'alarm', id: 'AC1_HEATER_FAULT' }, { atS: 1500, action: 'clearAlarm', id: 'AC1_HEATER_FAULT' }] },
    { id: 'bag-leak', name: 'Autoclave 2 bag leak', description: 'A vacuum bag on AC02 leaks. Before cure: the leak check fails and the load is rebagged. During cure: bag vacuum falls below the spec minimum, a cure deviation.',
      steps: [{ atS: 0, action: 'alarm', id: 'AC2_BAG_LEAK' }] },
    { id: 'lag-tc-low', name: 'Lagging thermocouple reads low', description: 'AC02 lagging TC reads 9 °C low for 20 min (connector or TC drift): in a dwell it is out of band, a cure deviation, and the dwell timer stops.',
      steps: [{ atS: 0, action: 'fault', fault: { target: 'AC2_LagTC', type: 'offset', params: { value: -9 }, durationS: 1200 } }] },
    { id: 'fixture-shift', name: 'CNC01 fixture shift', description: 'The CNC01 trim fixture datum moves 0.85 mm: parts trimmed on it fail KC-07 at the CMM, NCRs open, KC Cpk falls below 1.33. Setup corrects it after 8 h.',
      steps: [{ atS: 0, action: 'write', tag: 'CNC1_FixtureOffset', value: 0.85 }, { atS: 28800, action: 'write', tag: 'CNC1_FixtureOffset', value: 0 }] },
    { id: 'prepreg-outlife', name: 'Prepreg out-life expiring', description: 'The prepreg lot on the floor is at 716 h of its 720 h out-life: it expires, layup is held and the part being laid up goes to MRB; a new lot is issued 30 min later.',
      steps: [{ atS: 0, action: 'write', tag: 'PREPREG_OutTimeH', value: 716 }] },
    { id: 'cnc-tool-break', name: 'CNC02 tool break', description: 'Broken router on CNC02: channel Interrupted, program Interrupted, unit Down for 30 min.',
      steps: [{ atS: 0, action: 'alarm', id: 'CNC2_TOOL_BREAK' }, { atS: 1800, action: 'clearAlarm', id: 'CNC2_TOOL_BREAK' }] },
    { id: 'cleanroom-excursion', name: 'Cleanroom excursion', description: 'Humidity and particle counts rise (HVAC fault, doors open) for 30 min: both layup cells hold until the room is back in limits.',
      steps: [
        { atS: 0, action: 'fault', fault: { target: 'CR_RH', type: 'offset', params: { value: 18 }, durationS: 1800 } },
        { atS: 0, action: 'fault', fault: { target: 'CR_Particles05', type: 'offset', params: { value: 3400000 }, durationS: 1800 } }
      ] },
    { id: 'network-flap', name: 'Network flap', description: 'Two minutes of 10 s up / 5 s down with 300 ms latency: OPC UA sessions drop and reconnect.',
      steps: [
        { atS: 0, action: 'fault', fault: { target: 'device', type: 'flap', params: { upS: 10, downS: 5 }, durationS: 120 } },
        { atS: 0, action: 'fault', fault: { target: 'device', type: 'latency', params: { ms: 300, jitterMs: 100 }, durationS: 120 } }
      ] }
  ],
  randomFaults: [
    { target: 'CR_Particles05', type: 'offset', params: { value: 1200000 }, mtbfS: 28800, durationS: { min: 300, max: 900 }, enabled: true },
    { target: 'AC1_LeadTC', type: 'spike', params: { probability: 0.05, magnitude: 15 }, mtbfS: 172800, durationS: { min: 60, max: 300 }, enabled: false },
    { target: 'device', type: 'commLoss', params: {}, mtbfS: 43200, durationS: { min: 10, max: 60 }, enabled: false }
  ],
  settings: {
    enterprise: 'ENT-ACME',
    site: 'SITE-WICHITA',
    security: 'none',
    allowAnonymous: true,
    username: '',
    password: '',
    alternateHostnames: '',
    alarmsAndConditions: true,
    plant: { autoRun: true, breakdowns: true, mtbfScale: 1, queueCap: 6, woQty: 40, loadWaitS: 10800, mrbHoldS: 14400, leakLimitInHg: 2, outLifeH: 720, lotKg: 400, lotReplaceS: 1800, ndtRejectRate: 0.03, serialStart: 417, woStart: 114 }
  }
};

fs.mkdirSync(new URL('../presets/', import.meta.url), { recursive: true });
fs.writeFileSync(new URL('../presets/aerostructures-plant.json', import.meta.url), JSON.stringify(preset, null, 2) + '\n');
console.log(`presets/aerostructures-plant.json: ${tags.length} tags, ${preset.alarms.length} catalog alarms, ${preset.scenarios.length} scenarios`);
