#!/usr/bin/env node
/*
 * Writes presets/dairy-plant.json: a fluid-milk dairy (receiving, silos, HTST, separator,
 * homogenizer, batch tanks, CIP, four PackML packaging machines, checkweigher, metal detector,
 * cold storage, ammonia refrigeration, boiler, utilities). Values and limits follow PROTOCOL.md §6.
 *
 *   node scripts/make-preset.mjs        (re-run after editing; the JSON is what the app loads)
 *
 * Address paths are relative to the site (settings.enterprise / settings.site are prepended), so the
 * browse path is ENT-ACME/SITE-DETROIT/<area>/<line>/<unit>/<signal> by default.
 */
import fs from 'node:fs';

const tags = [];
const P = 'state == \'Production\'';
const C = 'state == \'CIP\'';
const walk = (min, max, mean, stepSigma, revert = 0.05) => ({ type: 'walk', min, max, mean, start: mean, stepSigma, revert });
const tag = (id, path, dataType, generator, extra = {}) => tags.push({ id, name: path.split('/').slice(-2).join('.'), dataType, generator, address: { path }, ...extra });
/* a numeric (float32 by default) process value with a unit */
function f(id, path, unit, generator, extra = {}) { tags.push({ id, name: path.split('/').slice(-2).join('.'), dataType: extra.dataType || 'float32', unit, decimals: extra.decimals ?? 2, generator, address: { path }, ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== 'dataType' && k !== 'decimals')) }); }
const b = (id, path, expr, extra = {}) => tag(id, path, 'bool', typeof expr === 'string' ? { type: 'expr', expr } : expr, extra);
const i16 = (id, path, generator, extra = {}) => tag(id, path, 'int16', generator, extra);
const s = (id, path, generator, extra = {}) => tag(id, path, 'string', generator, extra);
const byState = (values, dflt) => ({ type: 'state', values, default: dflt });

/* ── receiving and silos ───────────────────────────────────────────────────────────────── */
const RCV = 'AREA-RECEIVING/LINE-RCV/RCV01';
f('RCV_TruckVolume', RCV + '/TruckVolume', 'L', { type: 'ramp', min: 0, max: 26000, periodS: 2400 }, { decimals: 0, range: { min: 0, max: 30000 } });
f('RCV_MilkTemp', RCV + '/MilkTemp', 'degC', walk(2.5, 7, 4.2, 0.05), { range: { min: 0, max: 15 }, alarms: [{ type: 'hi', limit: 7.2, deadband: 0.2, delayS: 30, severity: 600, code: 'RCV_TEMP_HI', text: 'Received milk above 7.2 °C (45 °F)' }] });
f('RCV_FlowRate', RCV + '/FlowRate', 'L/h', byState({ Production: walk(28000, 32000, 30000, 150) }, 0), { decimals: 0 });
s('RCV_AntibioticTest', RCV + '/AntibioticTest', { type: 'manual', value: 'Negative' }, { writable: true, maxLength: 16 });
s('RCV_TruckId', RCV + '/TruckId', { type: 'steps', values: ['TRK-4471', 'TRK-4483', 'TRK-4502', 'TRK-4519'], dwellS: 2400 }, { maxLength: 16 });
for (const n of [1, 2]) {
  const p = `AREA-RECEIVING/LINE-SILO/SILO0${n}`;
  f(`SILO${n}_Level`, p + '/Level', '%', { type: 'triangle', min: 18, max: 92, periodS: n === 1 ? 7200 : 9000 }, { decimals: 1, range: { min: 0, max: 100 }, alarms: [{ type: 'hi', limit: 95, deadband: 1, severity: 500, text: `Silo ${n} level high` }] });
  f(`SILO${n}_Temp`, p + '/Temp', 'degC', walk(2.5, 6, 3.6, 0.03), { range: { min: 0, max: 15 }, alarms: [{ type: 'hi', limit: 7.2, deadband: 0.2, delayS: 60, severity: 700, text: `Silo ${n} temperature above 7.2 °C` }] });
  b(`SILO${n}_AgitatorRun`, p + '/AgitatorRun', { type: 'square', low: false, high: true, periodS: 1800, duty: 0.25 });
  s(`SILO${n}_Product`, p + '/Product', { type: 'constant', value: 'RAW-WHOLE' }, { maxLength: 16 });
}

/* ── HTST pasteurizer (a food-safety CCP) ──────────────────────────────────────────────── */
const HT = 'AREA-PROCESS/LINE-HTST/HTST01';
f('HTST_HoldTubeTemp', HT + '/HoldTubeTemp', 'degC', byState({ Production: walk(72.4, 75.2, 73.6, 0.04, 0.03), CIP: walk(74, 80, 77, 0.1) }, 20), { range: { min: 0, max: 100 },
  alarms: [{ type: 'lo', limit: 72.0, deadband: 0.1, severity: 900, code: 'CCP1_TEMP_LOW', text: 'Hold tube below legal 72.0 °C' }] , description: 'Hold tube outlet temperature (STLR sensor). Legal minimum 72 °C / 161 °F for 15 s.' });
f('HTST_HoldTubeTempF', HT + '/HoldTubeTempF', 'degF', { type: 'expr', expr: 'HTST_HoldTubeTemp * 1.8 + 32' }, { range: { min: 32, max: 212 } });
f('HTST_RecorderTemp', HT + '/RecorderTemp', 'degC', { type: 'follow', tag: 'HTST_HoldTubeTemp', tauS: 2, offset: -0.05 }, { range: { min: 0, max: 100 } });
f('HTST_IndicatingTemp', HT + '/IndicatingTemp', 'degC', { type: 'follow', tag: 'HTST_HoldTubeTemp', tauS: 1 }, { range: { min: 0, max: 100 } });
f('HTST_CutInSetpoint', HT + '/CutInSetpoint', 'degC', { type: 'constant', value: 72.2 }, { description: 'Sealed; forward flow at or above this' });
f('HTST_CutOutSetpoint', HT + '/CutOutSetpoint', 'degC', { type: 'constant', value: 72.0 }, { description: 'Sealed; divert below this' });
i16('HTST_FDDPosition', HT + '/FDDPosition', { type: 'expr', expr: `${P} ? (HTST_HoldTubeTemp < HTST_CutOutSetpoint ? 2 : (HTST_HoldTubeTemp >= HTST_CutInSetpoint ? 1 : (HTST_FDDPosition == 0 ? 1 : HTST_FDDPosition))) : 2` },
  { description: 'Flow diversion device: 1 Forward, 2 Divert' });
b('HTST_ForwardFlow', HT + '/ForwardFlow', 'HTST_FDDPosition == 1');
b('HTST_Divert', HT + '/Divert', `${P} && HTST_FDDPosition == 2`, { alarms: [{ type: 'discrete', on: true, severity: 950, code: 'CCP1_DIVERT', text: 'HTST flow diverted: product below legal temperature' }] });
tag('HTST_DivertSeconds', HT + '/DivertSeconds', 'uint32', { type: 'counter', ratePerS: 1, when: 'HTST_Divert' }, { writable: true, unit: 's' });
f('HTST_TimingPumpFlow', HT + '/TimingPumpFlow', 'L/h', byState({ Production: walk(9700, 10300, 10000, 25) }, 0), { decimals: 0, range: { min: 0, max: 12000 },
  alarms: [{ type: 'hi', limit: 10500, deadband: 50, severity: 800, code: 'HTST_FLOW_HI', text: 'Timing pump above sealed maximum flow' }] });
f('HTST_RegenRawPressure', HT + '/RegenRawPressure', 'bar', byState({ Production: walk(2.0, 2.6, 2.3, 0.01) }, 0.2), { decimals: 3 });
f('HTST_RegenPastPressure', HT + '/RegenPastPressure', 'bar', { type: 'expr', expr: 'HTST_RegenRawPressure + (state == \'Production\' ? 0.32 : 0.05)' }, { decimals: 3, noise: { sigma: 0.01 } });
f('HTST_RegenDiffPressure', HT + '/RegenDiffPressure', 'bar', { type: 'expr', expr: 'HTST_RegenPastPressure - HTST_RegenRawPressure' }, { decimals: 3,
  alarms: [{ type: 'lo', limit: 0.07, deadband: 0.01, delayS: 5, severity: 850, code: 'HTST_REGEN_DP_LOW', text: 'Regenerator pasteurized side not above raw side (< 1 psi)' }] });
b('HTST_BoosterPumpRun', HT + '/BoosterPumpRun', P);
f('HTST_HeatingMediaTemp', HT + '/HeatingMediaTemp', 'degC', byState({ Production: walk(75.5, 79.5, 77.2, 0.05), CIP: walk(80, 85, 82, 0.1) }, 25));
f('HTST_CoolingOutTemp', HT + '/CoolingOutTemp', 'degC', byState({ Production: walk(2.5, 6, 3.8, 0.03) }, 15), { alarms: [{ type: 'hi', limit: 7.2, deadband: 0.2, delayS: 30, severity: 700, text: 'Pasteurized milk leaving above 7.2 °C' }] });
f('HTST_BalanceTankLevel', HT + '/BalanceTankLevel', '%', { type: 'triangle', min: 45, max: 75, periodS: 300 }, { decimals: 1 });
i16('HTST_Mode', HT + '/Mode', byState({ Production: 1, CIP: 2 }, 0), { description: '0 Off, 1 Production, 2 CIP' });
s('HTST_ProductCode', HT + '/ProductCode', { type: 'steps', values: ['WHOLE-3.25', '2PCT', '1PCT', 'SKIM'], dwellS: 7200 }, { maxLength: 16 });
s('HTST_LotId', HT + '/LotId', { type: 'steps', values: ['L26332-01', 'L26332-02', 'L26332-03', 'L26332-04'], dwellS: 7200 }, { maxLength: 16 });

/* ── separator, homogenizer ────────────────────────────────────────────────────────────── */
const SEP = 'AREA-PROCESS/LINE-HTST/SEP01';
f('SEP_BowlSpeed', SEP + '/BowlSpeed', 'rpm', byState({ Production: walk(6400, 6600, 6500, 5) }, 0), { decimals: 0 });
f('SEP_CreamFat', SEP + '/CreamFat', '%', walk(38, 42, 40, 0.05), { decimals: 2 });
f('SEP_SkimFat', SEP + '/SkimFat', '%', walk(0.03, 0.09, 0.05, 0.002), { decimals: 3 });
f('SEP_MotorCurrent', SEP + '/MotorCurrent', 'A', { type: 'follow', tag: 'SEP_BowlSpeed', gain: 0.0062, offset: 2, tauS: 5 });
const HOM = 'AREA-PROCESS/LINE-HTST/HOM01';
f('HOM_Stage1Pressure', HOM + '/Stage1Pressure', 'bar', byState({ Production: walk(150, 175, 160, 0.6) }, 0), { decimals: 1, alarms: [{ type: 'lo', limit: 130, delayS: 10, severity: 600, text: 'Homogenizer stage 1 pressure low' }] });
f('HOM_Stage2Pressure', HOM + '/Stage2Pressure', 'bar', byState({ Production: walk(30, 42, 35, 0.3) }, 0), { decimals: 1 });
f('HOM_MotorCurrent', HOM + '/MotorCurrent', 'A', { type: 'follow', tag: 'HOM_Stage1Pressure', gain: 0.55, offset: 4, tauS: 3 });
b('HOM_Running', HOM + '/Running', P);

/* ── batch tanks ───────────────────────────────────────────────────────────────────────── */
for (const n of [1, 2]) {
  const p = `AREA-PROCESS/LINE-BATCH/TANK0${n}`;
  f(`TANK${n}_Level`, p + '/Level', '%', { type: 'triangle', min: 10, max: 88, periodS: n === 1 ? 3600 : 4500 }, { decimals: 1 });
  f(`TANK${n}_Temp`, p + '/Temp', 'degC', walk(2.8, 5.5, 3.8, 0.03));
  b(`TANK${n}_AgitatorRun`, p + '/AgitatorRun', { type: 'square', low: false, high: true, periodS: 600, duty: 0.6 });
  i16(`TANK${n}_Phase`, p + '/Phase', { type: 'steps', values: [1, 2, 3, 4], dwellS: 900 }, { description: '1 Filling, 2 Mixing, 3 Holding, 4 Emptying' });
  s(`TANK${n}_Recipe`, p + '/Recipe', { type: 'steps', values: n === 1 ? ['CHOC-1PCT', 'STRAW-1PCT'] : ['VANILLA-2PCT', 'CHOC-1PCT'], dwellS: 7200 }, { maxLength: 24 });
}

/* ── CIP skid ──────────────────────────────────────────────────────────────────────────── */
const CIP = 'AREA-PROCESS/LINE-CIP/CIP01';
tag('CIP_PhaseHold', CIP + '/PhaseHold', 'int16', { type: 'manual', value: 0 }, { writable: true, description: 'Operator phase hold: 0 = automatic, 1..5 = hold that phase' });
i16('CIP_Phase', CIP + '/Phase', { type: 'expr', expr: `${C} ? (CIP_PhaseHold > 0 ? CIP_PhaseHold : 1 + floor((t % 3000) / 600)) : 0` }, { description: '0 Idle, 1 Pre-rinse, 2 Caustic wash, 3 Intermediate rinse, 4 Acid wash, 5 Final rinse' });
tag('CIP_PhaseTimeRemaining', CIP + '/PhaseTimeRemaining', 'int32', { type: 'expr', expr: `${C} ? 600 - floor(t % 600) : 0` }, { unit: 's' });
f('CIP_SupplyTemp', CIP + '/SupplyTemp', 'degC', { type: 'expr', expr: `${C} ? (CIP_Phase == 2 ? 78 : (CIP_Phase == 4 ? 68 : 45)) : 20` }, { noise: { sigma: 0.3 } });
f('CIP_ReturnTemp', CIP + '/ReturnTemp', 'degC', { type: 'follow', tag: 'CIP_SupplyTemp', tauS: 60, offset: -3 });
f('CIP_SupplyFlow', CIP + '/SupplyFlow', 'm3/h', { type: 'expr', expr: `${C} ? 24 : 0` }, { noise: { sigma: 0.4 }, alarms: [] });
f('CIP_ReturnConductivity', CIP + '/ReturnConductivity', 'mS/cm', { type: 'expr', expr: `${C} ? (CIP_Phase == 2 ? 68 : (CIP_Phase == 4 ? 26 : 0.6)) : 0.4` }, { noise: { sigma: 0.8 } });
f('CIP_CausticConc', CIP + '/CausticConcentration', '%', walk(1.3, 1.8, 1.5, 0.005), { decimals: 3 });
f('CIP_AcidConc', CIP + '/AcidConcentration', '%', walk(0.6, 0.9, 0.75, 0.003), { decimals: 3 });
s('CIP_CircuitId', CIP + '/CircuitId', { type: 'steps', values: ['HTST01', 'SILO01', 'FILLER01', 'TANK01'], dwellS: 3000 }, { maxLength: 16 });
b('CIP_SupplyPumpRun', CIP + '/SupplyPumpRun', C);
b('CIP_ReturnPumpRun', CIP + '/ReturnPumpRun', C);
f('CIP_CausticTankLevel', CIP + '/CausticTankLevel', '%', walk(55, 85, 70, 0.1), { decimals: 1 });
f('CIP_AcidTankLevel', CIP + '/AcidTankLevel', '%', walk(55, 85, 72, 0.1), { decimals: 1 });
f('CIP_WaterTankLevel', CIP + '/WaterTankLevel', '%', walk(40, 95, 75, 0.2), { decimals: 1 });
tag('CIP_CycleCount', CIP + '/CycleCount', 'uint32', { type: 'counter', ratePerS: 1 / 3000, when: C }, { writable: true });
b('CIP_ConductivityLow', CIP + '/ConductivityLow', `${C} && CIP_Phase == 2 && CIP_ReturnConductivity < 40`, { alarms: [{ type: 'discrete', on: true, severity: 800, code: 'CIP_COND_LOW', text: 'CIP caustic return conductivity low: wash not effective' }] });
b('CIP_ReturnTempLow', CIP + '/ReturnTempLow', `${C} && CIP_Phase == 2 && CIP_ReturnTemp < 70`, { alarms: [{ type: 'discrete', on: true, delayS: 120, severity: 600, code: 'CIP_TEMP_LOW', text: 'CIP return temperature below 70 °C in caustic wash: step timer held' }] });

/* ── packaging: four PackML machines (state and counts driven by the app's PackML runtime) ── */
const MACHINES = [
  { key: 'Filler', name: 'FILLER01', path: 'AREA-PACKAGING/LINE-FILL1/FILLER01', designSpeed: 300, unit: 'Bottles', defectRate: 0.004, holdAlarms: ['FILLER_JAM', 'FILLER_LOW_BOWL'], abortAlarms: ['PACK_ESTOP'] },
  { key: 'Capper', name: 'CAPPER01', path: 'AREA-PACKAGING/LINE-FILL1/CAPPER01', designSpeed: 300, unit: 'Bottles', defectRate: 0.002, holdAlarms: ['CAPPER_CAP_FEED_EMPTY'], abortAlarms: ['PACK_ESTOP'] },
  { key: 'CasePacker', name: 'CASEPACKER01', path: 'AREA-PACKAGING/LINE-FILL1/CASEPACKER01', designSpeed: 25, unit: 'Cases', defectRate: 0.001, holdAlarms: ['CASEPACKER_JAM', 'MD_TEST_FAILED'], abortAlarms: ['PACK_ESTOP'] },
  { key: 'Palletizer', name: 'PALLETIZER01', path: 'AREA-PACKAGING/LINE-FILL1/PALLETIZER01', designSpeed: 0.5, unit: 'Pallets', defectRate: 0, holdAlarms: ['PALLETIZER_FAULT'], abortAlarms: ['PACK_ESTOP'] }
];
for (const m of MACHINES) {
  const p = m.path + '/Mirror';
  const k = m.key + '_';
  const manual = (v, x = {}) => ({ generator: { type: 'manual', value: v }, ...x });
  const mt = (id, sig, dataType, v, x = {}) => tags.push({ id: k + id, name: m.name + '.' + sig, dataType, ...manual(v, x), address: { path: p + '/' + sig } });
  mt('StateCurrent', 'StateCurrent', 'int32', 2, { description: 'ISA-TR88 state number (2 Stopped, 4 Idle, 6 Execute, 11 Held, 9 Aborted …)' });
  mt('StateCurrentText', 'StateCurrentText', 'string', 'Stopped', { maxLength: 16 });
  mt('UnitModeCurrent', 'UnitModeCurrent', 'int32', 1, { description: '1 Produce, 2 Maintenance, 3 Manual' });
  mt('MachSpeed', 'MachSpeed', 'float32', m.designSpeed, { writable: true, unit: m.unit + '/min', description: 'Speed setpoint' });
  mt('CurMachSpeed', 'CurMachSpeed', 'float32', 0, { unit: m.unit + '/min', decimals: 1 });
  mt('ProdProcessedCount', 'ProdProcessedCount', 'int32', 0, { unit: m.unit });
  mt('ProdDefectiveCount', 'ProdDefectiveCount', 'int32', 0, { unit: m.unit });
  mt('StopReasonId', 'StopReasonId', 'int32', 0);
  mt('StopReasonMessage', 'StopReasonMessage', 'string', '', { maxLength: 80 });
  mt('CommandRequest', 'CommandRequest', 'int32', 0, { writable: true, description: 'Write a PackTags command: 1 Reset, 2 Start, 3 Stop, 4 Hold, 5 Unhold, 6 Suspend, 7 Unsuspend, 8 Abort, 9 Clear, 10 Complete' });
  mt('AlarmActive', 'AlarmActive', 'bool', false);
  mt('EquipmentBlocked', 'EquipmentBlocked', 'bool', false);
  mt('EquipmentStarved', 'EquipmentStarved', 'bool', false);
}
/* MES interface on the filler and capper: what a plant's line standard asks a machine to expose to its MES on top of
 * PackML. The MES downloads an order (number, product, ideal cycle time) and sets OrderReq; the machine acknowledges
 * on OrderAck while the request is up and the order has a number, and drops it when the MES drops the request. The
 * MES also drives the machine's andon light, and reads a good count and a heartbeat that counts every second while the
 * PLC runs. */
for (const m of MACHINES.filter(x => x.key === 'Filler' || x.key === 'Capper')) {
  const p = m.path + '/Mes';
  const k = m.key + '_Mes_';
  const mes = (id, dataType, generator, x = {}) => tags.push({ id: k + id, name: m.name + '.Mes.' + id, dataType, generator, address: { path: p + '/' + id }, ...x });
  mes('OrderNumber', 'string', { type: 'manual', value: '' }, { writable: true, maxLength: 32, description: 'Order number, written by the MES' });
  mes('OrderProduct', 'string', { type: 'manual', value: '' }, { writable: true, maxLength: 32, description: 'Product code of the order, written by the MES' });
  mes('OrderIdealCycleTime', 'float32', { type: 'manual', value: Math.round(6000 / m.designSpeed) / 100 }, { writable: true, unit: 's', decimals: 2, description: 'Ideal seconds per unit for the order, written by the MES' });
  mes('OrderReq', 'bool', { type: 'manual', value: false }, { writable: true, description: 'Order download request: the MES writes the order, then sets this' });
  mes('OrderAck', 'bool', { type: 'expr', expr: `${k}OrderReq && ${k}OrderNumber != ''` }, { description: 'The machine took the order: true while OrderReq is set and the order has a number' });
  mes('AndonLight', 'string', { type: 'manual', value: 'OFF' }, { writable: true, maxLength: 16, description: 'Andon light, written by the MES: OFF, RED, AMBER, BLUE or WHITE, with _FLASH once acknowledged' });
  mes('GoodCount', 'int32', { type: 'expr', expr: `${m.key}_ProdProcessedCount - ${m.key}_ProdDefectiveCount` }, { unit: m.unit, description: 'Good units: ProdProcessedCount minus ProdDefectiveCount' });
  mes('Heartbeat', 'int32', { type: 'counter', ratePerS: 1, rollover: 2147483647 }, { description: 'Counts up once a second while the controller runs' });
}
f('Filler_BowlLevel','AREA-PACKAGING/LINE-FILL1/FILLER01/BowlLevel', '%', walk(55, 80, 68, 0.3), { decimals: 1, alarms: [{ type: 'lo', limit: 20, severity: 500, text: 'Filler bowl level low' }] });
f('Filler_ProductTemp', 'AREA-PACKAGING/LINE-FILL1/FILLER01/ProductTemp', 'degC', walk(2.8, 5.5, 3.9, 0.03));
f('Filler_FillVolume', 'AREA-PACKAGING/LINE-FILL1/FILLER01/FillVolume', 'mL', walk(1000, 1012, 1005, 0.4), { decimals: 1 });

/* ── checkweigher (zones after OPC 40200 vocabulary; U.S. / EU style limits) ───────────── */
const CW = 'AREA-PACKAGING/LINE-FILL1/CW01';
const CWRUN = "Filler_StateCurrent == 6";
f('CW_ActualWeight', CW + '/ActualWeight', 'g', walk(1022, 1046, 1034, 1.2, 0.2), { decimals: 1, alarms: [{ type: 'lo', limit: 1017, delayS: 5, severity: 700, code: 'CW_UNDER_RUN', text: 'Checkweigher: run of under-weight packs' }] });
f('CW_NominalWeight', CW + '/NominalWeight', 'g', { type: 'constant', value: 1032 }, { decimals: 1 });
f('CW_TareWeight', CW + '/TareWeight', 'g', { type: 'constant', value: 22 }, { decimals: 1 });
f('CW_T1Limit', CW + '/T1Limit', 'g', { type: 'constant', value: 1017 }, { decimals: 1 });
f('CW_T2Limit', CW + '/T2Limit', 'g', { type: 'constant', value: 1002 }, { decimals: 1 });
f('CW_UpperLimit', CW + '/UpperLimit', 'g', { type: 'constant', value: 1060 }, { decimals: 1 });
tag('CW_TotalCount', CW + '/TotalCount', 'uint32', { type: 'counter', ratePerS: 5, when: CWRUN }, { writable: true });
tag('CW_AcceptCount', CW + '/AcceptCount', 'uint32', { type: 'counter', ratePerS: 4.96, when: CWRUN }, { writable: true });
tag('CW_RejectCount', CW + '/RejectCount', 'uint32', { type: 'counter', ratePerS: 0.04, when: CWRUN }, { writable: true });
f('CW_MeanWeight', CW + '/MeanWeight', 'g', { type: 'follow', tag: 'CW_ActualWeight', tauS: 60 }, { decimals: 2 });
f('CW_StdDev', CW + '/StdDev', 'g', walk(2.5, 4.5, 3.2, 0.02), { decimals: 2 });
f('CW_Giveaway', CW + '/Giveaway', 'g', { type: 'expr', expr: 'CW_MeanWeight - CW_NominalWeight' }, { decimals: 2 });
f('CW_Throughput', CW + '/Throughput', 'packs/min', { type: 'expr', expr: `${CWRUN} ? Filler_CurMachSpeed : 0` }, { decimals: 1 });
f('CW_BeltSpeed', CW + '/BeltSpeed', 'm/min', { type: 'expr', expr: `${CWRUN} ? 62 : 0` }, { decimals: 1 });
b('CW_RejectBinFull', CW + '/RejectBinFull', { type: 'manual', value: false }, { writable: true });
b('CW_RejectConfirmed', CW + '/RejectConfirmed', { type: 'constant', value: true });

/* ── metal detector ────────────────────────────────────────────────────────────────────── */
const MD = 'AREA-PACKAGING/LINE-FILL1/MD01';
f('MD_SignalLevel', MD + '/SignalLevel', '%', walk(0, 25, 6, 0.8, 0.3), { decimals: 1 });
tag('MD_DetectCount', MD + '/DetectCount', 'uint32', { type: 'counter', ratePerS: 0.0005, when: CWRUN }, { writable: true });
tag('MD_RejectCount', MD + '/RejectCount', 'uint32', { type: 'counter', ratePerS: 0.0005, when: CWRUN }, { writable: true });
s('MD_LastTestResult', MD + '/LastTestResult', { type: 'manual', value: 'Pass' }, { writable: true, maxLength: 8 });
tag('MD_LastTestTime', MD + '/LastTestTime', 'datetime', { type: 'manual', value: Date.UTC(2026, 10, 28, 6, 0, 0) }, { writable: true });
b('MD_TestDue', MD + '/TestDue', { type: 'square', low: false, high: true, periodS: 7200, duty: 0.04 });
f('MD_SensitivityFe', MD + '/SensitivityFe', 'mm', { type: 'constant', value: 1.5 }, { decimals: 1 });
f('MD_SensitivityNFe', MD + '/SensitivityNFe', 'mm', { type: 'constant', value: 2.0 }, { decimals: 1 });
f('MD_SensitivitySS', MD + '/SensitivitySS', 'mm', { type: 'constant', value: 2.5 }, { decimals: 1 });
s('MD_ProductProfile', MD + '/ProductProfile', { type: 'constant', value: 'MILK-1L-HDPE' }, { maxLength: 24 });
b('MD_BeltRunning', MD + '/BeltRunning', CWRUN);
b('MD_Fault', MD + '/Fault', { type: 'manual', value: false }, { writable: true });

/* ── cold storage, refrigeration, boiler, utilities ───────────────────────────────────── */
const CS = 'AREA-WAREHOUSE/LINE-COLD/COLD01';
f('COLD_RoomTemp', CS + '/RoomTemp', 'degC', walk(1.5, 4.0, 2.6, 0.02), { alarms: [{ type: 'hi', limit: 4.4, deadband: 0.2, delayS: 120, severity: 750, code: 'COLD_TEMP_HI', text: 'Cooler above 4.4 °C (40 °F)' }] });
f('COLD_Humidity', CS + '/Humidity', '%RH', walk(75, 92, 85, 0.2), { decimals: 1 });
b('COLD_DoorOpen', CS + '/DoorOpen', { type: 'square', low: false, high: true, periodS: 900, duty: 0.08 });
tag('COLD_PalletCount', CS + '/PalletCount', 'int32', { type: 'triangle', min: 40, max: 180, periodS: 43200 });
const NH3 = 'AREA-UTILITIES/LINE-REFRIG/NH3COMP01';
f('NH3_SuctionPressure', NH3 + '/SuctionPressure', 'bar', walk(1.0, 1.5, 1.2, 0.005), { decimals: 3 });
f('NH3_DischargePressure', NH3 + '/DischargePressure', 'bar', walk(9.5, 12, 10.6, 0.03), { decimals: 2, alarms: [{ type: 'hihi', limit: 14, severity: 900, text: 'Ammonia compressor discharge pressure high-high' }] });
b('NH3_CompressorRun', NH3 + '/CompressorRun', { type: 'square', low: false, high: true, periodS: 1200, duty: 0.75 });
f('NH3_MotorCurrent', NH3 + '/MotorCurrent', 'A', { type: 'expr', expr: 'NH3_CompressorRun ? 182 : 0' }, { noise: { sigma: 2 } });
f('NH3_OilPressure', NH3 + '/OilPressure', 'bar', walk(2.8, 3.6, 3.2, 0.01), { decimals: 2 });
f('NH3_LeakPpm', NH3 + '/LeakDetector', 'ppm', walk(0, 8, 1, 0.2, 0.2), { decimals: 1, alarms: [{ type: 'hi', limit: 25, severity: 950, code: 'NH3_LEAK', text: 'Ammonia detected in machine room (25 ppm)' }] });
const BLR = 'AREA-UTILITIES/LINE-STEAM/BOILER01';
f('BLR_SteamPressure', BLR + '/SteamPressure', 'bar', walk(8, 10, 9, 0.02), { decimals: 2, alarms: [{ type: 'lo', limit: 7, delayS: 30, severity: 600, text: 'Steam pressure low' }] });
f('BLR_FeedwaterLevel', BLR + '/FeedwaterLevel', '%', walk(45, 65, 55, 0.2), { decimals: 1, alarms: [{ type: 'lolo', limit: 20, severity: 900, text: 'Boiler low water' }] });
b('BLR_Firing', BLR + '/Firing', { type: 'square', low: false, high: true, periodS: 600, duty: 0.65 });
f('BLR_StackTemp', BLR + '/StackTemp', 'degC', { type: 'expr', expr: 'BLR_Firing ? 185 : 120' }, { noise: { sigma: 1.5 } });
f('BLR_GasFlow', BLR + '/GasFlow', 'm3/h', { type: 'expr', expr: 'BLR_Firing ? 95 : 0' }, { noise: { sigma: 1 } });
const UT = 'AREA-UTILITIES/LINE-AIR/AIR01';
f('AIR_HeaderPressure', UT + '/HeaderPressure', 'bar', walk(6.4, 7.2, 6.8, 0.01), { decimals: 2, alarms: [{ type: 'lo', limit: 5.5, delayS: 10, severity: 600, text: 'Instrument air pressure low' }] });
f('AIR_DewPoint', UT + '/DewPoint', 'degC', walk(-42, -35, -40, 0.05), { decimals: 1 });
f('WTR_MainsFlow', 'AREA-UTILITIES/LINE-WATER/WTR01/MainsFlow', 'm3/h', walk(8, 22, 14, 0.3), { decimals: 1 });
f('PWR_PlantDemand', 'AREA-UTILITIES/LINE-POWER/MCC01/PlantDemand', 'kW', { type: 'expr', expr: `${P} ? 820 : 540` }, { decimals: 0, noise: { sigma: 12 } });
tag('PWR_EnergyTotal', 'AREA-UTILITIES/LINE-POWER/MCC01/EnergyTotal', 'uint32', { type: 'counter', ratePerS: 0.2 }, { unit: 'kWh' });

/* clean up undefined fields */
for (const t of tags) { for (const k of Object.keys(t)) { if (t[k] === undefined) { delete t[k]; } } }

const preset = {
  title: 'Dairy plant (fluid milk)',
  description: 'Receiving, silos, HTST pasteurizer (CCP with flow diversion), separator, homogenizer, batch tanks, CIP, a PackML filling line (filler, capper, case packer, palletizer), checkweigher, metal detector, cold storage, ammonia refrigeration, boiler and utilities.',
  device: {
    name: 'DAIRY-01',
    description: 'Fluid milk plant SCADA server',
    identity: { manufacturerName: 'Acme Dairy Automation', productUri: 'urn:acme:dairy:scada', softwareVersion: '4.2.1', buildNumber: '4210', applicationUri: 'urn:plant-sims:opcua-food-plant' },
    updateMs: 1000, timeFactor: 1, seed: '20261128', run: 'run'
  },
  model: {
    initial: 'Production',
    states: {
      // Production runs a week or two between automatic cleans, so a class, demo or lab never finds the line stopped
      // for CIP; press CIP on the Live View to clean now.
      Production: { dwellS: { min: 604800, max: 1209600 }, next: { CIP: 1 } },
      CIP: { dwellS: { min: 3000, max: 3600 }, next: { Production: 1 } }
    }
  },
  groups: [{ id: 'fast', name: 'Fast (500 ms)', updateMs: 500 }],
  tags,
  alarms: [
    { id: 'FILLER_JAM', code: 'FIL-101', text: 'Filler: bottle jam at infeed star wheel', severity: 700, category: 'equipment' },
    { id: 'FILLER_LOW_BOWL', code: 'FIL-104', text: 'Filler: product bowl low level', severity: 500, category: 'process' },
    { id: 'CAPPER_CAP_FEED_EMPTY', code: 'CAP-201', text: 'Capper: cap feed chute empty', severity: 500, category: 'equipment' },
    { id: 'CASEPACKER_JAM', code: 'CSP-301', text: 'Case packer: case jam at erector', severity: 600, category: 'equipment' },
    { id: 'PALLETIZER_FAULT', code: 'PAL-401', text: 'Palletizer: layer pusher fault', severity: 600, category: 'equipment' },
    { id: 'PACK_ESTOP', code: 'PKG-001', text: 'Packaging line emergency stop', severity: 1000, category: 'safety' },
    { id: 'MD_TEST_FAILED', code: 'MD-501', text: 'Metal detector failed verification test: line held', severity: 900, category: 'food safety' },
    { id: 'MD_REJECT_BIN_FULL', code: 'MD-502', text: 'Metal detector reject bin full', severity: 600, category: 'food safety' },
    { id: 'CW_REJECT_BIN_FULL', code: 'CW-602', text: 'Checkweigher reject bin full', severity: 500, category: 'quality' },
    { id: 'CIP_FLOW_LOW', code: 'CIP-701', text: 'CIP supply flow below minimum velocity', severity: 700, category: 'sanitation' },
    { id: 'BOILER_FLAME_FAILURE', code: 'BLR-801', text: 'Boiler flame failure lockout', severity: 900, category: 'utility' }
  ],
  scenarios: [
    { id: 'pasteurizer-divert', name: 'Pasteurizer divert', description: 'Heating falls behind: hold tube temperature drops below 72.0 °C, the flow diversion valve diverts (CCP), then recovers.',
      steps: [{ atS: 0, action: 'fault', fault: { target: 'HTST_HoldTubeTemp', type: 'offset', params: { value: -2.2 }, durationS: 45 } }] },
    { id: 'cip-conductivity-low', name: 'CIP conductivity low', description: 'Plant goes to CIP, the caustic wash is held and the caustic is weak: return conductivity alarm.',
      steps: [
        { atS: 0, action: 'state', state: 'CIP' }, { atS: 0, action: 'write', tag: 'CIP_PhaseHold', value: 2 },
        { atS: 5, action: 'fault', fault: { target: 'CIP_ReturnConductivity', type: 'offset', params: { value: -35 }, durationS: 120 } },
        { atS: 130, action: 'write', tag: 'CIP_PhaseHold', value: 0 }, { atS: 135, action: 'releaseState' }
      ] },
    { id: 'filler-jam', name: 'Filler jam', description: 'Bottle jam: the filler goes to Held with a stop reason; the operator clears it and unholds.',
      steps: [{ atS: 0, action: 'alarm', id: 'FILLER_JAM' }, { atS: 45, action: 'clearAlarm', id: 'FILLER_JAM' }, { atS: 50, action: 'write', tag: 'Filler_CommandRequest', value: 5 }] },
    { id: 'md-test-failed', name: 'Metal detector failed test', description: 'The stainless test piece is not rejected: the case packer is held until the detector is re-verified.',
      steps: [
        { atS: 0, action: 'write', tag: 'MD_LastTestResult', value: 'Fail' }, { atS: 0, action: 'alarm', id: 'MD_TEST_FAILED' },
        { atS: 120, action: 'write', tag: 'MD_LastTestResult', value: 'Pass' }, { atS: 120, action: 'clearAlarm', id: 'MD_TEST_FAILED' },
        { atS: 125, action: 'write', tag: 'CasePacker_CommandRequest', value: 5 }
      ] },
    { id: 'network-flap', name: 'Network flap', description: 'Two minutes of 10 s up / 5 s down with 300 ms latency: OPC UA sessions drop and reconnect.',
      steps: [
        { atS: 0, action: 'fault', fault: { target: 'device', type: 'flap', params: { upS: 10, downS: 5 }, durationS: 120 } },
        { atS: 0, action: 'fault', fault: { target: 'device', type: 'latency', params: { ms: 300, jitterMs: 100 }, durationS: 120 } }
      ] },
    { id: 'cooler-door', name: 'Cooler door left open', description: 'Cold room warms past 4.4 °C for ten minutes.',
      steps: [{ atS: 0, action: 'fault', fault: { target: 'COLD_RoomTemp', type: 'offset', params: { value: 2.5 }, durationS: 600 } }] },
    { id: 'packaging-estop', name: 'Packaging E-stop', description: 'E-stop on the filling line aborts every PackML machine; reset after 60 s.',
      steps: [
        { atS: 0, action: 'alarm', id: 'PACK_ESTOP' }, { atS: 60, action: 'clearAlarm', id: 'PACK_ESTOP' },
        ...MACHINES.flatMap(m => [{ atS: 65, action: 'write', tag: m.key + '_CommandRequest', value: 9 }])
      ] }
  ],
  randomFaults: [
    { target: 'HTST_HoldTubeTemp', type: 'spike', params: { probability: 0.05, magnitude: 1.2 }, mtbfS: 21600, durationS: { min: 30, max: 120 }, enabled: false },
    { target: 'device', type: 'commLoss', params: {}, mtbfS: 43200, durationS: { min: 10, max: 60 }, enabled: false }
  ],
  settings: {
    enterprise: 'ENT-ACME',
    site: 'SITE-DETROIT',
    security: 'none',
    allowAnonymous: true,
    username: '',
    password: '',
    alternateHostnames: '',
    alarmsAndConditions: true,
    packml: { autoRun: true, actingS: 3, machines: MACHINES }
  }
};

fs.writeFileSync(new URL('../presets/dairy-plant.json', import.meta.url), JSON.stringify(preset, null, 2) + '\n');
console.log(`presets/dairy-plant.json: ${tags.length} tags, ${preset.alarms.length} catalog alarms, ${preset.scenarios.length} scenarios`);
