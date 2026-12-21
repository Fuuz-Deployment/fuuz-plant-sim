#!/usr/bin/env node
/*
 * Generates presets/ab-1756-l85e-cheese.json: ACME Creamery, Green Bay, one ControlLogix 1756-L85E
 * (CHEESE_PLANT) running milk reception, HTST, six cheese vats, cheddaring + block forming,
 * a mozzarella stretcher + brine system, ripening rooms and block packaging.
 *   node scripts/make-preset.mjs
 *
 * Every process tag is written by src/plant.mjs (generator 'manual', read-only) and found by its id,
 * so keep the ids. Setpoints and HMI bits are writable. Numbers: see ../PROTOCOL.md §2.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const S = 'STRING';
const m = (name, type, dims) => (dims ? { name, type, dims } : { name, type });

const UDTS = {
  RECEIVING_BAY: { description: 'Raw milk tanker receiving bay', members: [
    m('State', 'DINT'), m('StateText', S), m('TankerID', S), m('Flow', 'REAL'), m('LoadVolume', 'REAL'), m('MilkTemp', 'REAL'),
    m('AntibioticResult', 'DINT'), m('LoadsToday', 'DINT'), m('RejectsToday', 'DINT')] },
  RAW_SILO: { description: 'Raw milk silo', members: [m('Level', 'REAL'), m('Volume', 'REAL'), m('Temp', 'REAL'), m('Agitator', 'BOOL'), m('Mode', 'DINT')] },
  HTST_PASTEURIZER: { description: 'HTST pasteurizer (PMO: 72.0 °C / 15 s)', members: [
    m('State', 'DINT'), m('StateText', S), m('Flow', 'REAL'), m('FlowSP', 'REAL'), m('HoldTemp', 'REAL'), m('HoldTempSP', 'REAL'), m('CutInTemp', 'REAL'),
    m('HoldTime', 'REAL'), m('RawInTemp', 'REAL'), m('RegenOutTemp', 'REAL'), m('HotWaterTemp', 'REAL'), m('CoolOutTemp', 'REAL'), m('RegenDiffP', 'REAL'),
    m('FDVForward', 'BOOL'), m('DivertCount', 'DINT'), m('Pasteurized_L', 'REAL'), m('RunHours', 'REAL'), m('DestVat', 'DINT')] },
  CHEESE_VAT: { description: 'Enclosed horizontal cheese vat (batch phase, recipe, process values)', members: [
    m('Phase', 'DINT'), m('PhaseText', S), m('BatchID', S), m('Recipe', S), m('Volume', 'REAL'), m('Temp', 'REAL'), m('TempSP', 'REAL'),
    m('pH', 'REAL'), m('AgitatorRPM', 'REAL'), m('Firmness', 'REAL'), m('PhaseTime', 'REAL'), m('BatchCount', 'DINT'), m('Held', 'BOOL')] },
  CHEDDARING: { description: 'Cheddaring belt, curd mill, salting and block former towers', members: [
    m('State', 'DINT'), m('StateText', S), m('LotID', S), m('CurdOnBelt', 'REAL'), m('MillpH', 'REAL'), m('InfeedpH', 'REAL'), m('MillRate', 'REAL'),
    m('SaltPct', 'REAL'), m('SaltRate', 'REAL'), m('SaltUsed', 'REAL'), m('BlocksFormed', 'DINT'), m('BlockWeight', 'REAL'), m('TowerVacuum', 'REAL')] },
  MOZZ_LINE: { description: 'Pasta filata: cooker-stretcher and molder', members: [
    m('State', 'DINT'), m('StateText', S), m('LotID', S), m('CurdKg', 'REAL'), m('pH', 'REAL'), m('WaterTemp', 'REAL'), m('CurdExitTemp', 'REAL'), m('LoafRate', 'REAL')] },
  BRINE_SYSTEM: { description: 'Mozzarella brine tank, salt dosing and chiller', members: [
    m('SaltPct', 'REAL'), m('SaltSP', 'REAL'), m('Temp', 'REAL'), m('TempSP', 'REAL'), m('Level', 'REAL'), m('pH', 'REAL'),
    m('LoavesInBrine', 'DINT'), m('LoavesOut', 'DINT'), m('ChillerOn', 'BOOL'), m('SaltDosing', 'BOOL')] },
  RIPENING_ROOM: { description: 'Cheese ripening (curing) room', members: [
    m('Temp', 'REAL'), m('TempSP', 'REAL'), m('RH', 'REAL'), m('CO2', 'REAL'), m('Inventory', 'DINT'), m('Capacity', 'DINT'), m('AvgAgeDays', 'REAL'), m('RefrigOn', 'BOOL')] },
  PACKAGING_LINE: { description: '40 lb block packaging: vacuum packer, checkweigher, metal detector, case erector', members: [
    m('State', 'DINT'), m('StateText', S), m('SpeedSP', 'REAL'), m('Rate', 'REAL'), m('InfeedBuffer', 'DINT'), m('GoodCount', 'DINT'), m('RejectWeight', 'DINT'),
    m('RejectMetal', 'DINT'), m('TotalCount', 'DINT'), m('LastWeight', 'REAL'), m('CaseCount', 'DINT'), m('SealTemp', 'REAL'),
    m('Availability', 'REAL'), m('Performance', 'REAL'), m('Quality', 'REAL'), m('OEE', 'REAL')] },
  PLANT_STATUS: { description: 'Plant KPIs and alarm summary', members: [
    m('AlarmCode', 'DINT'), m('AlarmText', S), m('AlarmCount', 'DINT'), m('AlarmWord1', 'DINT'), m('AlarmWord2', 'DINT'),
    m('YieldPct', 'REAL'), m('YieldAvgPct', 'REAL'), m('MilkToVats', 'REAL'), m('CheeseMade', 'REAL'), m('Whey', 'REAL'),
    m('WheyTankLevel', 'REAL'), m('BatchesToday', 'DINT'), m('Shift', 'SINT'), m('Heartbeat', 'DINT')] },
  PROD_POSTING: { description: 'Production posting for label printing: Request / Ack handshake and the posting context', members: [
    m('Request', 'BOOL'), m('Ack', 'BOOL'), m('Seq', 'DINT'), m('EveryN', 'DINT'), m('Blocks', 'DINT'), m('NetWeight', 'REAL'), m('Lot', S), m('Product', S), m('GoodCount', 'DINT')] },
  HMI_CMD: { description: 'HMI command bits (momentary: the logic resets them)', members: [
    m('StartFills', 'BOOL'), m('StopFills', 'BOOL'), m('FaultReset', 'BOOL'), m('AckAll', 'BOOL'), m('HTST_CIP', 'BOOL'), m('VatHold', 'DINT'), m('VatResume', 'DINT')] }
};

const BASE_TAGS = {
  Bay1: { type: 'RECEIVING_BAY' }, Bay2: { type: 'RECEIVING_BAY' },
  Silo1: { type: 'RAW_SILO' }, Silo2: { type: 'RAW_SILO' }, Silo3: { type: 'RAW_SILO' }, Silo4: { type: 'RAW_SILO' },
  HTST: { type: 'HTST_PASTEURIZER', access: 'ReadWrite' },
  Vat1: { type: 'CHEESE_VAT' }, Vat2: { type: 'CHEESE_VAT' }, Vat3: { type: 'CHEESE_VAT' }, Vat4: { type: 'CHEESE_VAT' }, Vat5: { type: 'CHEESE_VAT' }, Vat6: { type: 'CHEESE_VAT' },
  Cheddar: { type: 'CHEDDARING', access: 'ReadWrite' },
  Mozz: { type: 'MOZZ_LINE' },
  Brine: { type: 'BRINE_SYSTEM', access: 'ReadWrite' },
  Room1: { type: 'RIPENING_ROOM', access: 'ReadWrite' }, Room2: { type: 'RIPENING_ROOM', access: 'ReadWrite' }, Room3: { type: 'RIPENING_ROOM', access: 'ReadWrite' },
  Pkg: { type: 'PACKAGING_LINE', access: 'ReadWrite' },
  Plant: { type: 'PLANT_STATUS' },
  HMI: { type: 'HMI_CMD', access: 'ReadWrite' },
  PkgPost: { type: 'PROD_POSTING', access: 'ReadWrite' }
};

const tags = [];
const DT = { DINT: 'int32', SINT: 'int8', REAL: 'float32', BOOL: 'bool', STRING: 'string' };
const DEFAULT = { int32: 0, int8: 0, float32: 0, bool: false, string: '' };
/* a model-driven tag: manual generator, read-only; the plant program writes it */
const T = (id, tagPath, type, extra = {}) => {
  const dataType = DT[type];
  const { value, writable, ...rest } = extra;
  tags.push({ id, name: tagPath, description: rest.description || '', dataType, generator: { type: 'manual', value: value ?? DEFAULT[dataType] },
    ...(writable ? { writable: true } : {}), ...Object.fromEntries(Object.entries(rest).filter(([k]) => k !== 'description')), address: { tagPath } });
};
const hi = (limit, text, code, extra = {}) => ({ type: 'hi', limit, deadband: extra.deadband ?? 0.3, text, code, severity: extra.severity ?? 600, ...(extra.delayS ? { delayS: extra.delayS } : {}) });
const lo = (limit, text, code, extra = {}) => ({ type: 'lo', limit, deadband: extra.deadband ?? 0.3, text, code, severity: extra.severity ?? 600, ...(extra.delayS ? { delayS: extra.delayS } : {}) });

/* ── Milk reception ── */
for (const b of [1, 2]) {
  const p = `Bay${b}`;
  T(`${p}_State`, `${p}.State`, 'DINT', { description: '0 Idle, 1 Sampling, 2 Unloading, 3 Rinse, 4 Rejected, 5 Waiting (silos full)' });
  T(`${p}_StateText`, `${p}.StateText`, 'STRING', { value: 'Idle' });
  T(`${p}_TankerID`, `${p}.TankerID`, 'STRING');
  T(`${p}_Flow`, `${p}.Flow`, 'REAL', { unit: 'L/min', range: { min: 0, max: 1200 } });
  T(`${p}_LoadVolume`, `${p}.LoadVolume`, 'REAL', { unit: 'L', description: 'Received from the current tanker' });
  T(`${p}_MilkTemp`, `${p}.MilkTemp`, 'REAL', { unit: 'degC', value: 4.0, range: { min: 0, max: 15 }, description: 'Load temperature at receiving (PMO: ≤ 7 °C / 45 °F)',
    alarms: [hi(7.0, `Bay ${b}: tanker milk above 7.0 °C (45 °F)`, `L110${b}`, { severity: 700, deadband: 0.2 })] });
  T(`${p}_Antibiotic`, `${p}.AntibioticResult`, 'DINT', { description: '0 not tested / pending, 1 negative, 2 POSITIVE (load rejected)' });
  T(`${p}_LoadsToday`, `${p}.LoadsToday`, 'DINT');
  T(`${p}_RejectsToday`, `${p}.RejectsToday`, 'DINT');
}
for (const s of [1, 2, 3, 4]) {
  const p = `Silo${s}`;
  T(`${p}_Level`, `${p}.Level`, 'REAL', { unit: '%', range: { min: 0, max: 100 } });
  T(`${p}_Volume`, `${p}.Volume`, 'REAL', { unit: 'L', range: { min: 0, max: 120000 } });
  T(`${p}_Temp`, `${p}.Temp`, 'REAL', { unit: 'degC', value: 3.8, alarms: [hi(7.0, `Silo ${s} raw milk above 7.0 °C`, `L120${s}`, { severity: 700 })] });
  T(`${p}_Agitator`, `${p}.Agitator`, 'BOOL');
  T(`${p}_Mode`, `${p}.Mode`, 'DINT', { description: '0 Idle, 1 Receiving, 2 Feeding HTST' });
}
T('Rcv_RawMilk', 'Program:Reception.RawMilk_L', 'REAL', { unit: 'L', description: 'Raw milk in the four silos' });
T('Rcv_Received', 'Program:Reception.MilkReceived_L', 'REAL', { unit: 'L', description: 'Accepted today' });
T('Rcv_TankersWaiting', 'Program:Reception.TankersWaiting', 'DINT');

/* ── HTST ── */
const H = (sig, type, extra) => T(`HTST_${sig}`, `HTST.${sig}`, type, extra);
H('State', 'DINT', { description: '0 Stopped, 1 Startup, 2 Forward flow, 3 Diverted, 4 Standby, 5 CIP' });
H('StateText', 'STRING', { value: 'Standby' });
H('Flow', 'REAL', { unit: 'L/h', range: { min: 0, max: 50000 } });
H('FlowSP', 'REAL', { unit: 'L/h', value: 45000, writable: true, range: { min: 10000, max: 45000 }, description: 'Timing pump set point (the hold tube is sized for 45 000 L/h)' });
H('HoldTemp', 'REAL', { unit: 'degC', value: 73.0, range: { min: 0, max: 95 }, description: 'Hold tube outlet (recorder-controller)',
  alarms: [lo(72.0, 'HTST hold tube below 72.0 °C legal limit', 'L2001', { severity: 900, deadband: 0.2 })] });
H('HoldTempSP', 'REAL', { unit: 'degC', value: 73.0, writable: true, range: { min: 72, max: 80 } });
H('CutInTemp', 'REAL', { unit: 'degC', value: 72.0, description: 'FDV cut-in (forward flow at or above)' });
H('HoldTime', 'REAL', { unit: 's', value: 16.2, alarms: [lo(15.0, 'HTST hold time below 15 s', 'L2002', { severity: 900, deadband: 0.1 })] });
H('RawInTemp', 'REAL', { unit: 'degC', value: 3.8 });
H('RegenOutTemp', 'REAL', { unit: 'degC', value: 65 });
H('HotWaterTemp', 'REAL', { unit: 'degC', value: 75 });
H('CoolOutTemp', 'REAL', { unit: 'degC', value: 31 });
H('RegenDiffP', 'REAL', { unit: 'kPa', value: 35, description: 'Pasteurized side above raw side', alarms: [lo(14, 'Regenerator differential pressure low (≤ 14 kPa / 2 psi)', 'L2003', { severity: 800, deadband: 1 })] });
H('FDVForward', 'BOOL', { description: 'Flow diversion valve in forward flow' });
H('DivertCount', 'DINT');
H('Pasteurized_L', 'REAL', { unit: 'L' });
H('RunHours', 'REAL', { unit: 'h', description: 'Since the last CIP' });
H('DestVat', 'DINT', { description: 'Vat being filled (0 = none)' });

/* ── Cheese vats ── */
for (let v = 1; v <= 6; v++) {
  const p = `Vat${v}`;
  T(`${p}_Phase`, `${p}.Phase`, 'DINT', { description: '0 Idle, 1 Filling, 2 Ripening, 3 Setting, 4 Cutting, 5 Cooking, 6 Stirring, 7 Draining, 8 CIP, 9 Held' });
  T(`${p}_PhaseText`, `${p}.PhaseText`, 'STRING', { value: 'Idle' });
  T(`${p}_BatchID`, `${p}.BatchID`, 'STRING');
  T(`${p}_Recipe`, `${p}.Recipe`, 'STRING');
  T(`${p}_Volume`, `${p}.Volume`, 'REAL', { unit: 'L', range: { min: 0, max: 20000 } });
  T(`${p}_Temp`, `${p}.Temp`, 'REAL', { unit: 'degC', value: 20, range: { min: 0, max: 80 } });
  T(`${p}_TempSP`, `${p}.TempSP`, 'REAL', { unit: 'degC' });
  T(`${p}_pH`, `${p}.pH`, 'REAL', { value: 7, range: { min: 4.5, max: 7.5 } });
  T(`${p}_RPM`, `${p}.AgitatorRPM`, 'REAL', { unit: 'rpm' });
  T(`${p}_Firmness`, `${p}.Firmness`, 'REAL', { unit: '%', description: 'Coagulum firmness (cutting sensor, 100 % = cut point)' });
  T(`${p}_PhaseTime`, `${p}.PhaseTime`, 'REAL', { unit: 'min' });
  T(`${p}_BatchCount`, `${p}.BatchCount`, 'DINT');
  T(`${p}_Held`, `${p}.Held`, 'BOOL');
}
T('Vats_FillsEnabled', 'Program:Vats.FillsEnabled', 'BOOL', { value: true, description: 'New vat fills allowed (HMI.StartFills / StopFills)' });
T('Vats_ActiveBatches', 'Program:Vats.ActiveBatches', 'DINT');
T('Vats_CultureActivity', 'Program:Vats.CultureActivity', 'REAL', { unit: '%', value: 100, description: 'Starter culture activity vs. normal' });

/* ── Cheddaring ── */
const C = (sig, path, type, extra) => T(`Ched_${sig}`, `Cheddar.${path}`, type, extra);
C('State', 'State', 'DINT', { description: '0 Empty, 1 Cheddaring, 2 Milling, 3 Faulted' });
C('StateText', 'StateText', 'STRING', { value: 'Empty' });
C('LotID', 'LotID', 'STRING');
C('CurdOnBelt', 'CurdOnBelt', 'REAL', { unit: 'kg' });
C('MillpH', 'MillpH', 'REAL', { description: 'Curd pH at the mill (mill at ≤ 5.40)' });
C('InfeedpH', 'InfeedpH', 'REAL');
C('MillRate', 'MillRate', 'REAL', { unit: 'kg/h' });
C('SaltPct', 'SaltPct', 'REAL', { unit: '%', value: 2.6, writable: true, range: { min: 1.5, max: 3.5 }, description: 'Salt dose, % of milled curd' });
C('SaltRate', 'SaltRate', 'REAL', { unit: 'kg/h' });
C('SaltUsed', 'SaltUsed', 'REAL', { unit: 'kg' });
C('BlocksFormed', 'BlocksFormed', 'DINT');
C('BlockWeight', 'BlockWeight', 'REAL', { unit: 'kg', value: 18.3 });
C('TowerVacuum', 'TowerVacuum', 'REAL', { unit: 'kPa', value: -80 });

/* ── Mozzarella + brine ── */
const Z = (sig, type, extra) => T(`Mozz_${sig}`, `Mozz.${sig}`, type, extra);
Z('State', 'DINT', { description: '0 Empty, 1 Acidifying, 2 Stretching, 3 Faulted' });
Z('StateText', 'STRING', { value: 'Empty' });
Z('LotID', 'STRING');
Z('CurdKg', 'REAL', { unit: 'kg' });
Z('pH', 'REAL');
Z('WaterTemp', 'REAL', { unit: 'degC', value: 75 });
Z('CurdExitTemp', 'REAL', { unit: 'degC', value: 20 });
Z('LoafRate', 'REAL', { unit: 'loaves/min' });
const B = (sig, type, extra) => T(`Brine_${sig}`, `Brine.${sig}`, type, extra);
B('SaltPct', 'REAL', { unit: '%', value: 21.0, alarms: [lo(18.0, 'Brine salt below 18 %', 'L5001', { severity: 600, deadband: 0.3 })] });
B('SaltSP', 'REAL', { unit: '%', value: 21.0, writable: true, range: { min: 16, max: 26 } });
B('Temp', 'REAL', { unit: 'degC', value: 10.0, alarms: [hi(13.0, 'Brine temperature above 13 °C', 'L5002', { severity: 600, deadband: 0.3 })] });
B('TempSP', 'REAL', { unit: 'degC', value: 10.0, writable: true, range: { min: 2, max: 14 } });
B('Level', 'REAL', { unit: '%', value: 82 });
B('pH', 'REAL', { value: 5.15 });
B('LoavesInBrine', 'DINT');
B('LoavesOut', 'DINT');
B('ChillerOn', 'BOOL', { value: true });
B('SaltDosing', 'BOOL');

/* ── Ripening rooms ── */
for (const r of [1, 2, 3]) {
  const p = `Room${r}`;
  const sp = r === 3 ? 10.0 : 8.0;
  T(`${p}_Temp`, `${p}.Temp`, 'REAL', { unit: 'degC', value: sp, alarms: [hi(13.0, `Ripening room ${r} above 13 °C`, `L600${r}`, { severity: 700, deadband: 0.3, delayS: 60 })] });
  T(`${p}_TempSP`, `${p}.TempSP`, 'REAL', { unit: 'degC', value: sp, writable: true, range: { min: 2, max: 15 } });
  T(`${p}_RH`, `${p}.RH`, 'REAL', { unit: '%', value: 86, alarms: [lo(78, `Ripening room ${r} humidity below 78 %`, `L601${r}`, { severity: 400, deadband: 1, delayS: 120 })] });
  T(`${p}_CO2`, `${p}.CO2`, 'REAL', { unit: 'ppm', value: 1100 });
  T(`${p}_Inventory`, `${p}.Inventory`, 'DINT', { unit: 'blocks' });
  T(`${p}_Capacity`, `${p}.Capacity`, 'DINT', { unit: 'blocks', value: 26000 });
  T(`${p}_AvgAge`, `${p}.AvgAgeDays`, 'REAL', { unit: 'd' });
  T(`${p}_RefrigOn`, `${p}.RefrigOn`, 'BOOL', { value: true });
}

/* ── Packaging ── */
const P = (sig, type, extra) => T(`Pkg_${sig}`, `Pkg.${sig}`, type, extra);
P('State', 'DINT', { description: '0 Stopped, 1 Running, 2 Starved, 3 Faulted' });
P('StateText', 'STRING', { value: 'Starved' });
P('SpeedSP', 'REAL', { unit: 'blocks/min', value: 3.6, writable: true, range: { min: 0.5, max: 4.5 }, description: 'Design (ideal) rate 4 blocks/min' });
P('Rate', 'REAL', { unit: 'blocks/min' });
P('InfeedBuffer', 'DINT', { unit: 'blocks' });
P('GoodCount', 'DINT');
P('RejectWeight', 'DINT');
P('RejectMetal', 'DINT');
P('TotalCount', 'DINT');
P('LastWeight', 'REAL', { unit: 'kg' });
P('CaseCount', 'DINT');
P('SealTemp', 'REAL', { unit: 'degC', value: 165 });
P('Availability', 'REAL', { unit: '%' });
P('Performance', 'REAL', { unit: '%' });
P('Quality', 'REAL', { unit: '%' });
P('OEE', 'REAL', { unit: '%' });
T('Pkg_ShiftGood', 'Program:Packaging.ShiftGood', 'DINT', { description: 'Good blocks this shift' });

/* ── Production posting (label printing): every pallet of 40 blocks, PkgPost.Request = 1 until a client writes PkgPost.Ack = 1 ── */
const PP = (sig, type, extra) => T(`PkgPost_${sig}`, `PkgPost.${sig}`, type, extra);
PP('Request', 'BOOL', { description: '1 = a pallet posting is waiting: read PkgPost, print, then write PkgPost.Ack = 1' });
PP('Ack', 'BOOL', { writable: true, description: 'Write 1 after printing; the logic resets it' });
PP('Seq', 'DINT', { description: 'Posting number' });
PP('EveryN', 'DINT', { writable: true, unit: 'blocks', description: 'Blocks per pallet posting; 0 = 40' });
PP('Blocks', 'DINT', { unit: 'blocks' });
PP('NetWeight', 'REAL', { unit: 'kg' });
PP('Lot', 'STRING');
PP('Product', 'STRING');
PP('GoodCount', 'DINT', { description: 'Pkg.GoodCount when the posting fired' });
const POSTINGS = [{
  id: 'PkgPalletLabel', name: 'Packaging pallet label',
  description: 'Every 40 good blocks (one pallet, or PkgPost.EveryN): blocks, net weight, lot and product, with the PkgPost.Request / PkgPost.Ack handshake.',
  counter: 'Pkg_GoodCount', everyN: 40, everyNTag: 'PkgPost_EveryN', seq: 'PkgPost_Seq', request: 'PkgPost_Request', ack: 'PkgPost_Ack',
  fields: [
    { name: 'Blocks', expr: 'qty', tag: 'PkgPost_Blocks' },
    { name: 'Cases', expr: 'qty' },
    { name: 'NetWeightKg', expr: 'round(qty * 18.3 * 10) / 10', tag: 'PkgPost_NetWeight' },
    { name: 'Lot', expr: 'Ched_LotID', tag: 'PkgPost_Lot' },
    { name: 'Product', expr: "'CHEDDAR 40LB BLOCK'", tag: 'PkgPost_Product' },
    { name: 'GoodCount', expr: 'count', tag: 'PkgPost_GoodCount' }
  ]
}];

/* ── Plant ── */
const L = (sig, type, extra) => T(`Plant_${sig}`, `Plant.${sig}`, type, extra);
L('AlarmCode', 'DINT', { description: 'Code of the most severe active alarm (0 = none)' });
L('AlarmText', 'STRING', { value: 'No active alarms' });
L('AlarmCount', 'DINT');
L('AlarmWord1', 'DINT', { description: 'Catalog alarm bits 0-31' });
L('AlarmWord2', 'DINT', { description: 'Catalog alarm bits 32-63' });
L('YieldPct', 'REAL', { unit: '%', description: 'Last batch: kg cheese per 100 kg milk' });
L('YieldAvgPct', 'REAL', { unit: '%', description: 'Today' });
L('MilkToVats', 'REAL', { unit: 'L', description: 'Today' });
L('CheeseMade', 'REAL', { unit: 'kg', description: 'Today (curd to cheddaring / stretcher)' });
L('Whey', 'REAL', { unit: 'L', description: 'Today' });
L('WheyTankLevel', 'REAL', { unit: '%', value: 35, alarms: [hi(90, 'Whey silo above 90 %', 'L8001', { severity: 500, deadband: 2 })] });
L('BatchesToday', 'DINT');
L('Shift', 'SINT', { value: 1 });
tags.push({ id: 'Plant_Heartbeat', name: 'Plant.Heartbeat', description: 'Counts while the controller runs', dataType: 'int32', generator: { type: 'counter', ratePerS: 1 }, address: { tagPath: 'Plant.Heartbeat' } });
T('Main_ScanTime', 'Program:MainProgram.ScanTime_us', 'DINT', { unit: 'us', value: 4200 });

/* ── HMI ── */
for (const [sig, d] of [['StartFills', 'Allow new vat fills'], ['StopFills', 'No new vat fills (vats in make finish)'], ['FaultReset', 'Clear equipment / process alarms and acknowledge'], ['AckAll', 'Acknowledge all alarms'], ['HTST_CIP', 'Send the HTST to CIP at the next gap']]) {
  T(`HMI_${sig}`, `HMI.${sig}`, 'BOOL', { writable: true, description: 'Momentary: ' + d });
}
T('HMI_VatHold', 'HMI.VatHold', 'DINT', { writable: true, description: 'Write a vat number 1-6 to hold it' });
T('HMI_VatResume', 'HMI.VatResume', 'DINT', { writable: true, description: 'Write a vat number 1-6 to release its hold' });

/* ── Simulator controls (not in the controller) ── */
const SIM = [
  ['SIM_NextLoadPositive', 'bool', false, undefined, 'Next tanker tests antibiotic positive'],
  ['SIM_CultureActivity', 'float32', 1.0, undefined, 'Starter culture activity (1 = normal, 0.4 = slow / phage)'],
  ['SIM_MetalContam', 'bool', false, undefined, 'Metal contamination upstream of packaging'],
  ['SIM_ControllerSlot', 'int16', 0, 'slot', 'Slot the controller answers on'],
  ['SIM_MaxConnections', 'int32', 256, 'maxConnections', 'CIP connection limit'],
  ['SIM_Download', 'bool', false, 'download', 'While true: a program download is in progress']
];
for (const [id, dt, v, control, d] of SIM) { tags.push({ id, name: id, description: d, dataType: dt, writable: true, generator: { type: 'manual', value: v }, address: { internal: true, ...(control ? { control } : {}) } }); }

/* ── Alarm catalog (bit = Plant.AlarmWord bit, numCode = Plant.AlarmCode) ── */
const A = (id, numCode, bit, severity, category, text) => ({ id, code: String(numCode), numCode, bit, severity, category, text });
const ALARMS = [
  A('RCV_ANTIBIOTIC_POS', 1101, 0, 800, 'quality', 'Tanker load beta-lactam test POSITIVE - load rejected'),
  A('RCV_PUMP_FAULT', 1102, 1, 500, 'equipment', 'Receiving pump fault'),
  A('SILO_LOW', 1201, 2, 600, 'process', 'Raw milk silos empty - HTST has no supply'),
  A('HTST_DIVERT', 2101, 3, 900, 'foodSafety', 'HTST flow diverted - hold tube below cut-in 72.0 °C'),
  A('HTST_STEAM_FAULT', 2102, 4, 800, 'equipment', 'HTST hot water set: steam control valve fault'),
  A('HTST_BOOSTER_FAULT', 2103, 5, 800, 'equipment', 'HTST booster pump fault - regenerator differential lost'),
  ...[1, 2, 3, 4, 5, 6].map(v => A(`VAT${v}_AGITATOR`, 3100 + v, 5 + v, 700, 'equipment', `Vat ${v} agitator drive fault (VFD trip)`)),
  A('VAT_SLOW_ACID', 3201, 12, 500, 'process', 'Slow acid development - make time extended (check starter / phage)'),
  A('CHED_MILL_JAM', 4101, 13, 700, 'equipment', 'Curd mill jam'),
  A('SALT_FEED_FAULT', 4102, 14, 600, 'equipment', 'Salt feeder fault / hopper low'),
  A('BLOCKFORMER_VAC', 4201, 15, 600, 'equipment', 'Block former tower vacuum low'),
  A('STRETCHER_FAULT', 5101, 16, 600, 'equipment', 'Cooker-stretcher auger fault'),
  A('BRINE_CHILLER_TRIP', 5102, 17, 700, 'equipment', 'Brine chiller compressor trip'),
  A('RIPEN_REFRIG_FAULT', 6101, 18, 700, 'equipment', 'Ripening room 2 refrigeration fault'),
  A('PKG_SEAL_FAULT', 7101, 19, 700, 'equipment', 'Vacuum packer seal bar fault'),
  A('PKG_METAL_REJECT', 7102, 20, 600, 'quality', 'Metal detector reject - check reject bin'),
  A('PKG_CHECKWEIGHER_3X', 7103, 21, 500, 'quality', 'Checkweigher: 3 consecutive underweight rejects'),
  A('ESTOP', 9001, 30, 1000, 'safety', 'Emergency stop pressed (make room)'),
  A('PLC_BATTERY_LOW', 9900, 32, 300, 'minorFault', 'Controller energy storage low (minor fault)'),
  A('MAJOR_FAULT_T04_C20', 420, 63, 1000, 'majorFault', 'Major fault Type 4 Code 20: array subscript too large (Vats routine)')
];

const SCENARIOS = [
  { id: 'htst-steam-fault', name: 'HTST steam valve fault (divert)', description: 'The hot water set loses steam: the hold tube falls below 72.0 °C, the FDV diverts and vat filling stops; repaired after 5 min.',
    steps: [{ atS: 0, action: 'alarm', id: 'HTST_STEAM_FAULT' }, { atS: 300, action: 'clearAlarm', id: 'HTST_STEAM_FAULT' }] },
  { id: 'antibiotic-positive', name: 'Antibiotic-positive tanker', description: 'The next tanker tests beta-lactam positive at receiving and is rejected (RCV_ANTIBIOTIC_POS).',
    steps: [{ atS: 0, action: 'write', tag: 'SIM_NextLoadPositive', value: true }] },
  { id: 'slow-starter', name: 'Slow starter culture (phage)', description: 'Culture activity drops to 40 % for 3 h: pH falls slowly, stirring is extended and VAT_SLOW_ACID trips.',
    steps: [{ atS: 0, action: 'write', tag: 'SIM_CultureActivity', value: 0.4 }, { atS: 10800, action: 'write', tag: 'SIM_CultureActivity', value: 1.0 }] },
  { id: 'vat3-agitator-trip', name: 'Vat 3 agitator trip', description: 'Vat 3 holds (agitator stopped) for 10 min, then resumes its phase.',
    steps: [{ atS: 0, action: 'alarm', id: 'VAT3_AGITATOR' }, { atS: 600, action: 'clearAlarm', id: 'VAT3_AGITATOR' }] },
  { id: 'ripening-refrigeration', name: 'Ripening room 2 refrigeration fault', description: 'Room 2 warms past 13 °C (limit alarm) over ~1 h; refrigeration back after 2 h and the alarm clears.',
    steps: [{ atS: 0, action: 'alarm', id: 'RIPEN_REFRIG_FAULT' }, { atS: 7200, action: 'clearAlarm', id: 'RIPEN_REFRIG_FAULT' }] },
  { id: 'brine-chiller-trip', name: 'Brine chiller trip', description: 'The brine warms past 13 °C; the chiller restarts after 2 h.',
    steps: [{ atS: 0, action: 'alarm', id: 'BRINE_CHILLER_TRIP' }, { atS: 7200, action: 'clearAlarm', id: 'BRINE_CHILLER_TRIP' }] },
  { id: 'metal-contamination', name: 'Metal contamination at packaging', description: 'For 10 min blocks carry metal: metal-detector rejects and PKG_METAL_REJECT.',
    steps: [{ atS: 0, action: 'write', tag: 'SIM_MetalContam', value: true }, { atS: 600, action: 'write', tag: 'SIM_MetalContam', value: false }] },
  { id: 'estop', name: 'E-stop in the make room', description: 'Vats hold, the HTST stops and packaging stops for 2 min; then FaultReset.',
    steps: [{ atS: 0, action: 'alarm', id: 'ESTOP' }, { atS: 120, action: 'clearAlarm', id: 'ESTOP' }, { atS: 121, action: 'write', tag: 'HMI_FaultReset', value: true }] },
  { id: 'major-fault', name: 'Controller major fault', description: 'Type 4 Code 20: the L85E faults (status mode 5), the logic stops and values freeze; cleared after 60 s.',
    steps: [{ atS: 0, action: 'alarm', id: 'MAJOR_FAULT_T04_C20' }, { atS: 60, action: 'clearAlarm', id: 'MAJOR_FAULT_T04_C20' }] }
];

const CHEESE = {
  recipes: {
    'CHEDDAR-MILD': { prefix: 'CH', product: 'cheddar', fillL: 18000, setTemp: 31.0, cookTemp: 38.5, ripenMin: 45, setMin: 30, cutMin: 15, cookMin: 35, stirMin: 35, drainMin: 15, cipMin: 15,
      milkpH: 6.65, ripenpH: 6.58, cutpH: 6.50, drainpH: 6.20, millpH: 5.40, yieldPct: 10.2, rennetLper1000: 0.20, starterPct: 1.0 },
    'MOZZ-LMPS': { prefix: 'MZ', product: 'mozzarella', fillL: 18000, setTemp: 33.0, cookTemp: 41.0, ripenMin: 30, setMin: 25, cutMin: 10, cookMin: 25, stirMin: 30, drainMin: 15, cipMin: 15,
      milkpH: 6.65, ripenpH: 6.55, cutpH: 6.45, drainpH: 6.05, stretchpH: 5.25, yieldPct: 10.8, rennetLper1000: 0.18, starterPct: 1.2 }
  },
  vatRecipes: ['CHEDDAR-MILD', 'CHEDDAR-MILD', 'CHEDDAR-MILD', 'CHEDDAR-MILD', 'CHEDDAR-MILD', 'MOZZ-LMPS'],
  tankerIntervalMin: 50, tankerVolumeL: { min: 21000, max: 24500 }, unloadLpm: 800, sampleMin: 8, rinseMin: 6, siloCapacityL: 120000,
  holdTubeL: 202.5, htstCipAfterH: 16, htstCipMin: 45,
  cheddaringTauS: 5000, millCapacityKgph: 4500, blockKg: 18.3, packIdealBpm: 4, shipBlocksPerH: 250,
  equipmentFaults: true,
  faultMtbfH: { VAT_AGITATOR: 300, CHED_MILL_JAM: 120, PKG_SEAL_FAULT: 60, BLOCKFORMER_VAC: 200, RCV_PUMP_FAULT: 250, STRETCHER_FAULT: 200 }
};

const SETTINGS = { slot: 0, chassisSize: 13, maxConnections: 256, maxSessions: 128, programs: ['MainProgram', 'Reception', 'Vats', 'Packaging'], udts: UDTS, tags: BASE_TAGS, cheese: CHEESE };

const preset = {
  title: 'ACME Creamery Green Bay: cheese plant on a ControlLogix 1756-L85E',
  description: 'CHEESE_PLANT, 1756-L85E/B rev 35.11 in slot 0 of a 13-slot chassis: milk reception (2 bays, 4 silos), HTST, six 18 000 L cheese vats (5 cheddar, 1 mozzarella), cheddaring + block formers, stretcher + brine, three ripening rooms and a 40 lb block packaging line.',
  device: {
    name: 'CHEESE_PLANT', description: 'ACME Creamery, site Green Bay: make-room ControlLogix', updateMs: 1000, timeFactor: 1, seed: 'acme-green-bay', run: 'run',
    identity: { productName: '1756-L85E/B', productCode: 168, revision: '35.11', serial: '0105A3C9', vendorId: 1, deviceType: 14 }
  },
  model: { initial: 'Production', states: { Production: {} } },
  groups: [],
  tags,
  alarms: ALARMS,
  scenarios: SCENARIOS,
  postings: POSTINGS,
  randomFaults: [{ target: 'device', type: 'latency', params: { ms: 400, jitterMs: 200 }, mtbfS: 7200, durationS: { min: 20, max: 90 }, enabled: false }],
  settings: SETTINGS
};

/* An optional folder argument writes the preset(s) there instead of presets/ (the tests use a temp folder, so they
   never rewrite the committed files while other test files read them). */
const out = process.argv[2] ? pathToFileURL(path.resolve(process.argv[2]) + path.sep) : new URL('../presets/', import.meta.url);
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(new URL('ab-1756-l85e-cheese.json', out), JSON.stringify(preset, null, 2) + '\n');
console.log(`preset written: ${tags.length} tags (${tags.filter(t => !t.address.internal).length} in the controller), ${ALARMS.length} alarms, ${SCENARIOS.length} scenarios`);
