#!/usr/bin/env node
/*
 * Writes presets/acme-bardstown.json: ACME Distilling, Bardstown KY, a bourbon distillery on one
 * AutomationDirect Productivity2000-style PLC (Modbus TCP server). Values and limits follow
 * PROTOCOL.md §2; the register map is PROTOCOL.md §4 / README.md.
 *
 *   node scripts/make-preset.mjs        (re-run after editing; the JSON is what the app loads)
 *
 * Every address is the 0-based wire address. Input registers hold process values (read-only),
 * holding registers setpoints (writable), discrete inputs status bits, coils commands.
 * Most tags are written by the process model (src/distillery.mjs); a few utility signals are core
 * generators the model reads, so tag faults on them (scenarios) propagate into the process.
 */
import fs from 'node:fs';

const tags = [];
const manual = v => ({ type: 'manual', value: v });
const walk = (min, max, mean, stepSigma, revert = 0.02) => ({ type: 'walk', min, max, mean, start: mean, stepSigma, revert, value: mean });   /* value: the reading before the first update */

function T(id, name, dataType, table, address, extra = {}) {
  const { type, length, gen, ...rest } = extra;
  const init = dataType === 'string' ? '' : (dataType === 'bool' ? false : 0);
  tags.push({ id, name, dataType, address: { table, address, ...(type ? { type } : {}), ...(length ? { length } : {}) }, generator: gen || manual(rest.value ?? init), ...Object.fromEntries(Object.entries(rest).filter(([k]) => k !== 'value')) });
}
const f32 = (id, name, table, addr, unit, extra = {}) => T(id, name, 'float32', table, addr, { unit, decimals: 2, ...extra });
const u16 = (id, name, table, addr, extra = {}) => T(id, name, 'uint16', table, addr, extra);
const u32 = (id, name, table, addr, extra = {}) => T(id, name, 'uint32', table, addr, extra);
const str = (id, name, table, addr, length, extra = {}) => T(id, name, 'string', table, addr, { length, maxLength: length, ...extra });
const bit = (id, name, table, addr, extra = {}) => T(id, name, 'bool', table, addr, extra);
const IR = 'input', HR = 'holding', DI = 'discrete', CO = 'coil';

/* ── cooker + mill: input registers 0-99 ──────────────────────────────────────────────── */
u16('COOK_State', 'Cooker.State', IR, 0, { description: '0 Idle, 1 Filling, 2 Heating, 3 Corn cook, 4 Cool to rye, 5 Rye rest, 6 Cool to malt, 7 Malt rest, 8 Transfer' });
u16('COOK_StateTimeMin', 'Cooker.StepTime', IR, 1, { unit: 'min' });
f32('COOK_MashTemp', 'Cooker.MashTemp', IR, 2, 'degC', { range: { min: 0, max: 110 },
  alarms: [{ type: 'hi', limit: 102, deadband: 0.5, delayS: 30, severity: 600, code: '103', text: 'Cooker mash temperature above 102 °C' }] });
u32('COOK_Batch', 'Cooker.BatchNumber', IR, 4, { description: 'Cook (mash) batch number; the fermenter it fills carries it as its batch' });
f32('COOK_TempSP', 'Cooker.TempSetpoint', IR, 6, 'degC');
f32('COOK_Volume', 'Cooker.Volume', IR, 8, 'L', { decimals: 0 });
f32('COOK_GrainCharged', 'Cooker.GrainCharged', IR, 10, 'kg', { decimals: 0 });
f32('COOK_MashOG', 'Cooker.MashGravity', IR, 12, 'SG', { decimals: 4, description: 'Specific gravity after conversion (original gravity of the fermenter)' });
f32('COOK_AgitatorAmps', 'Cooker.AgitatorCurrent', IR, 14, 'A', { decimals: 1 });
f32('COOK_SteamFlow', 'Cooker.SteamFlow', IR, 16, 'kg/h', { decimals: 0 });
u16('COOK_DestFV', 'Cooker.DestinationFermenter', IR, 18);
u16('COOK_BatchesToday', 'Cooker.BatchesToday', IR, 19);
u16('MILL_State', 'Mill.State', IR, 20, { description: '0 Stopped, 1 Running, 2 Choked' });
f32('MILL_Rate', 'Mill.GrindRate', IR, 22, 'kg/h', { decimals: 0 });
f32('MILL_MotorAmps', 'Mill.MotorCurrent', IR, 24, 'A', { decimals: 1 });
u32('MILL_GrindTotal', 'Mill.GrindTotal', IR, 26, { unit: 'kg' });
f32('COOK_CornKg', 'Cooker.CornKg', IR, 28, 'kg', { decimals: 0 });
f32('COOK_RyeKg', 'Cooker.RyeKg', IR, 30, 'kg', { decimals: 0 });
f32('COOK_MaltKg', 'Cooker.MaltKg', IR, 32, 'kg', { decimals: 0 });
f32('COOK_pH', 'Cooker.pH', IR, 34, 'pH', { decimals: 2 });
str('COOK_StateText', 'Cooker.StateText', IR, 36, 16);
f32('MILL_HopperKg', 'Mill.MealHopper', IR, 44, 'kg', { decimals: 0 });
str('COOK_BatchText', 'Cooker.BatchId', IR, 46, 12);

/* ── fermentation summary: input registers 100-119 ─────────────────────────────────────── */
u16('FV_Lead', 'Fermentation.LeadFermenter', IR, 100, { description: 'The most active fermenter (highest CO2 rate) among Pitched / Fermenting' });
u16('FV_LeadState', 'Fermentation.LeadState', IR, 101, { description: 'Fermenter state of FV_Lead (codes as FVn_State)' });
f32('FV_LeadTemp', 'Fermentation.LeadTemp', IR, 102, 'degC');
f32('FV_LeadABV', 'Fermentation.LeadABV', IR, 104, '%ABV');
f32('FV_LeadSG', 'Fermentation.LeadSG', IR, 106, 'SG', { decimals: 4 });
f32('FV_LeadHours', 'Fermentation.LeadHours', IR, 108, 'h', { decimals: 1 });
u16('FV_ActiveCount', 'Fermentation.ActiveCount', IR, 110);
u16('FV_ReadyCount', 'Fermentation.ReadyCount', IR, 111);

/* ── fermenters FV1..FV6: input registers 1100 + 30·(n-1) ──────────────────────────────── */
for (let n = 1; n <= 6; n++) {
  const b = 1100 + 30 * (n - 1), p = 'FV' + n + '_', nm = 'FV' + n + '.';
  u16(p + 'State', nm + 'State', IR, b, { description: '0 Empty (clean), 1 Filling, 2 Pitched (lag), 3 Fermenting, 4 Complete, 5 Dropping to beer well, 6 CIP' });
  u16(p + 'CoolValve', nm + 'CoolingValve', IR, b + 1, { unit: '%' });
  f32(p + 'Temp', nm + 'Temperature', IR, b + 2, 'degC', { range: { min: 0, max: 60 },
    alarms: [{ type: 'hi', limit: 34, deadband: 0.3, delayS: 60, severity: 700, code: String(210 + n), text: `FV${n} temperature above 34 °C` }] });
  f32(p + 'SG', nm + 'SpecificGravity', IR, b + 4, 'SG', { decimals: 4 });
  f32(p + 'ABV', nm + 'ABV', IR, b + 6, '%ABV');
  f32(p + 'Volume', nm + 'Volume', IR, b + 8, 'L', { decimals: 0 });
  u32(p + 'Batch', nm + 'BatchNumber', IR, b + 10);
  f32(p + 'CO2', nm + 'CO2Rate', IR, b + 12, 'kg/h', { decimals: 1 });
  f32(p + 'Hours', nm + 'FermentHours', IR, b + 14, 'h', { decimals: 1 });
  f32(p + 'pH', nm + 'pH', IR, b + 16, 'pH');
  str(p + 'StateText', nm + 'StateText', IR, b + 18, 12);
  bit(p + 'CoolingOn', nm + 'CoolingOn', DI, 9 + n);
}

/* ── stills: input registers 200-299 ────────────────────────────────────────────────────── */
u16('BS_State', 'BeerStill.State', IR, 200, { description: '0 Stopped, 1 Warming, 2 Running, 3 Tripped' });
u16('DBL_Cut', 'Doubler.State', IR, 201, { description: '0 Idle, 1 Charging, 2 Heating, 3 Heads, 4 Hearts, 5 Tails, 6 Discharge (3-5 are the cuts)' });
f32('BS_LowWinesProof', 'BeerStill.LowWinesProof', IR, 202, 'proof', { decimals: 1 });
f32('DBL_SafeABV', 'Doubler.SpiritSafeABV', IR, 204, '%ABV');
f32('BS_FeedRate', 'BeerStill.BeerFeed', IR, 206, 'L/min', { decimals: 1 });
f32('BS_SteamFlow', 'BeerStill.SteamFlow', IR, 208, 'kg/h', { decimals: 0 });
f32('BS_TopTemp', 'BeerStill.TopTemp', IR, 210, 'degC');
f32('BS_BaseTemp', 'BeerStill.BaseTemp', IR, 212, 'degC');
f32('BS_ColumnDP', 'BeerStill.ColumnDP', IR, 214, 'kPa');
f32('BW_Level', 'BeerWell.Level', IR, 216, '%', { decimals: 1, alarms: [{ type: 'hi', limit: 95, deadband: 1, severity: 500, code: '305', text: 'Beer well level above 95 %' }] });
f32('BW_Volume', 'BeerWell.Volume', IR, 218, 'L', { decimals: 0 });
f32('LW_Volume', 'LowWines.Volume', IR, 220, 'L', { decimals: 0 });
f32('LW_ABV', 'LowWines.ABV', IR, 222, '%ABV');
f32('DBL_PotTemp', 'Doubler.PotTemp', IR, 224, 'degC');
f32('DBL_SafeTemp', 'Doubler.SpiritSafeTemp', IR, 226, 'degC', { alarms: [{ type: 'hi', limit: 30, deadband: 0.5, delayS: 30, severity: 650, code: '303', text: 'Spirit safe distillate above 30 °C (condenser)' }] });
f32('DBL_SafeFlow', 'Doubler.SpiritSafeFlow', IR, 228, 'L/min');
f32('DBL_SafeProof', 'Doubler.SpiritSafeProof', IR, 230, 'proof', { decimals: 1 });
f32('DBL_PotVolume', 'Doubler.PotVolume', IR, 232, 'L', { decimals: 0 });
f32('DBL_SteamPressure', 'Doubler.SteamPressure', IR, 234, 'bar');
u32('DBL_RunNumber', 'Doubler.RunNumber', IR, 236);
f32('DBL_RunMinutes', 'Doubler.RunMinutes', IR, 238, 'min', { decimals: 1 });
str('DBL_CutText', 'Doubler.CutText', IR, 240, 12);
f32('DBL_HeartsLPA', 'Doubler.HeartsLPA', IR, 246, 'LPA', { decimals: 1 });
str('BS_StateText', 'BeerStill.StateText', IR, 248, 12);
f32('BW_ABV', 'BeerWell.ABV', IR, 254, '%ABV');
f32('BS_LowWinesFlow', 'BeerStill.LowWinesFlow', IR, 256, 'L/min');
str('DBL_StateText', 'Doubler.StateText', IR, 258, 12);

/* ── spirit receiver (high wine cistern): input registers 300-319 ─────────────────────── */
f32('SR_PGToday', 'SpiritReceiver.ProofGallonsToday', IR, 300, 'PG', { decimals: 1, description: 'Proof gallons of hearts produced since midnight (plant clock)' });
f32('SR_Volume', 'SpiritReceiver.Volume', IR, 302, 'L', { decimals: 0 });
f32('SR_ABV', 'SpiritReceiver.ABV', IR, 304, '%ABV');
f32('SR_LPA', 'SpiritReceiver.LPA', IR, 306, 'LPA', { decimals: 0 });
f32('SR_PG', 'SpiritReceiver.ProofGallons', IR, 308, 'PG', { decimals: 1 });
u32('SR_PGTotal', 'SpiritReceiver.ProofGallonsProduced', IR, 310, { unit: 'PG', description: 'Excise-style production counter, whole proof gallons' });
f32('SR_Proof', 'SpiritReceiver.Proof', IR, 312, 'proof', { decimals: 1 });

/* ── barrel filling + rickhouse: input registers 400-449 ──────────────────────────────── */
u16('WH_BarrelsFilledToday', 'Filling.BarrelsToday', IR, 400);
u16('FILL_State', 'Filling.State', IR, 401, { description: '0 Idle, 1 Filling, 2 Bunging (weigh, bung, stencil)' });
u32('WH_BarrelsInBond', 'Warehouse.BarrelsInBond', IR, 402);
f32('WH_RickhouseTemp', 'Warehouse.RickhouseTemp', IR, 404, 'degC', { alarms: [{ type: 'hi', limit: 40, deadband: 1, severity: 400, code: '403', text: 'Rickhouse above 40 °C' }] });
f32('WH_RickhouseRH', 'Warehouse.RickhouseRH', IR, 406, '%', { decimals: 1, gen: walk(45, 85, 64, 0.08) });
f32('WH_PGInBond', 'Warehouse.ProofGallonsInBond', IR, 408, 'PG', { decimals: 0 });
f32('WH_AvgAgeYears', 'Warehouse.AverageAge', IR, 410, 'y', { decimals: 3 });
f32('WH_OldestAgeYears', 'Warehouse.OldestAge', IR, 412, 'y', { decimals: 3 });
f32('WH_AngelsSharePct', 'Warehouse.AngelsShare', IR, 414, '%/y');
f32('FILL_EntryProof', 'Filling.EntryProof', IR, 416, 'proof', { decimals: 1, value: 120,
  alarms: [{ type: 'hi', limit: 125, deadband: 0.2, severity: 800, code: '402', text: 'Barrel entry proof above 125 (bourbon limit)' }] });
u32('FILL_LastBarrel', 'Filling.LastBarrelSerial', IR, 418);
f32('FILL_FillWeightKg', 'Filling.LastNetWeight', IR, 420, 'kg', { decimals: 1 });
f32('FILL_FlowLpm', 'Filling.Flow', IR, 422, 'L/min', { decimals: 1 });
u32('FILL_BarrelsTotal', 'Filling.BarrelsTotal', IR, 424);
u16('WH_BarrelsDumpedToday', 'Warehouse.BarrelsDumpedToday', IR, 426);
u16('FILL_FillPct', 'Filling.FillPercent', IR, 427, { unit: '%' });
f32('WH_TopFloorTemp', 'Warehouse.TopFloorTemp', IR, 428, 'degC');
str('FILL_StateText', 'Filling.StateText', IR, 430, 12);

/* ── bottling line: input registers 500-549 ───────────────────────────────────────────── */
u16('BT_State', 'Bottling.State', IR, 500, { description: '0 Stopped, 1 Running, 2 Starved, 3 Faulted' });
u16('BT_Shift', 'Bottling.Shift', IR, 501, { description: '1 06-14, 2 14-22, 3 22-06 (plant clock)' });
f32('BT_BPM', 'Bottling.BottlesPerMinute', IR, 502, 'bpm', { decimals: 1 });
f32('BT_OEE', 'Bottling.OEE', IR, 504, '%', { decimals: 1 });
f32('BT_Availability', 'Bottling.Availability', IR, 506, '%', { decimals: 1 });
f32('BT_Performance', 'Bottling.Performance', IR, 508, '%', { decimals: 1 });
f32('BT_Quality', 'Bottling.Quality', IR, 510, '%', { decimals: 2 });
u32('BT_GoodBottles', 'Bottling.GoodBottles', IR, 512);
u32('BT_RejectBottles', 'Bottling.RejectBottles', IR, 514);
u32('BT_Cases', 'Bottling.Cases', IR, 516, { description: '12 × 750 mL per case, this shift' });
f32('BT_FillVolume', 'Bottling.FillVolume', IR, 518, 'mL');
f32('BT_ABV', 'Bottling.ABV', IR, 520, '%ABV');
f32('BT_DumpTankVolume', 'Bottling.DumpTankVolume', IR, 522, 'L', { decimals: 0 });
u32('BT_LabelRejects', 'Bottling.LabelRejects', IR, 524);
u32('BT_CapRejects', 'Bottling.CapRejects', IR, 526);
u32('BT_FillRejects', 'Bottling.FillRejects', IR, 528);
str('BT_StateText', 'Bottling.StateText', IR, 530, 12);
u16('BT_StopReason', 'Bottling.StopReason', IR, 536, { description: '0 none, 1 starved, 2 stopped (plant / operator), 501 labeler jam, 502 capper fault, 901 E-stop' });

/* ── plant + utilities: input registers 600-649 ───────────────────────────────────────── */
u16('PL_AlarmCode', 'Plant.ActiveAlarmCode', IR, 600, { description: 'Code of the highest-severity active alarm, 0 = none (README alarm table)' });
u16('PL_AlarmCount', 'Plant.ActiveAlarmCount', IR, 601);
u16('PL_State', 'Plant.State', IR, 602, { description: '1 Production, 2 Standby, 3 E-stop' });
u16('PL_Heartbeat', 'Plant.Heartbeat', IR, 603, { description: '+1 per second while the PLC runs' });
f32('BLR_SteamPressure', 'Boiler.SteamHeaderPressure', IR, 604, 'bar', { gen: walk(8.8, 10.6, 9.8, 0.02, 0.03), decimals: 2,
  alarms: [{ type: 'lo', limit: 7, deadband: 0.2, delayS: 10, severity: 750, code: '302', text: 'Steam header pressure below 7 bar' }] });
f32('UT_CoolingWaterTemp', 'Utilities.CoolingWaterSupplyTemp', IR, 606, 'degC', { gen: walk(19, 26, 22.5, 0.01, 0.01) });
f32('BLR_SteamFlow', 'Boiler.SteamFlow', IR, 608, 'kg/h', { decimals: 0 });
str('PL_AlarmText', 'Plant.ActiveAlarmText', IR, 610, 40);
str('PL_StateText', 'Plant.StateText', IR, 630, 12);

/* ── status bits: discrete inputs 0-15 ────────────────────────────────────────────────── */
bit('PL_Running', 'Plant.Running', DI, 0);
bit('COOK_Running', 'Cooker.Running', DI, 1);
bit('MILL_Running', 'Mill.Running', DI, 2);
bit('BS_Running', 'BeerStill.Running', DI, 3);
bit('DBL_OnHearts', 'Doubler.OnHearts', DI, 4);
bit('FILL_Filling', 'Filling.Filling', DI, 5);
bit('BT_Running', 'Bottling.Running', DI, 6);
bit('PL_AlarmActive', 'Plant.AlarmActive', DI, 7);
bit('BLR_SteamOK', 'Boiler.SteamOK', DI, 8);
bit('COOK_AgitatorRun', 'Cooker.AgitatorRunning', DI, 9);
/* DI 10-15: FV1..FV6 CoolingOn (above) */

/* ── commands: coils 0-15 ─────────────────────────────────────────────────────────────── */
const cmd = (id, name, addr, value, description) => bit(id, name, CO, addr, { writable: true, value, description });
cmd('CMD_CookAuto', 'Command.CookAuto', 0, true, 'Start a cook whenever a fermenter is clean and free');
cmd('CMD_BeerStillRun', 'Command.BeerStillRun', 1, true, 'Run the beer still');
cmd('CMD_DoublerAuto', 'Command.DoublerAuto', 2, true, 'Charge the doubler whenever the low wine tank holds a charge');
cmd('CMD_FillAuto', 'Command.FillAuto', 3, true, 'Fill barrels whenever the receiver holds one');
cmd('CMD_BottlingRun', 'Command.BottlingRun', 4, true, 'Run the bottling line');
cmd('CMD_AlarmAck', 'Command.AlarmAcknowledge', 5, false, 'Write 1: acknowledge all alarms (the PLC resets it to 0)');
cmd('CMD_ShiftReset', 'Command.ShiftCounterReset', 6, false, 'Write 1: reset the bottling shift counters (the PLC resets it to 0)');

/* ── setpoints: holding registers 0-49 ────────────────────────────────────────────────── */
const spF = (id, name, addr, unit, value, min, max, description) => f32(id, name, HR, addr, unit, { writable: true, value, range: { min, max }, description });
const spU = (id, name, addr, unit, value, min, max, description) => u16(id, name, HR, addr, { writable: true, value, unit, range: { min, max }, description });
spF('SP_CookGrainKg', 'Setpoint.CookGrain', 0, 'kg', 12000, 2000, 15000, 'Grain per cook (about 472 bushels)');
spF('SP_StrikeTemp', 'Setpoint.StrikeWaterTemp', 2, 'degC', 66, 40, 80, 'Cook water + backset temperature when the corn goes in');
spF('SP_CornCookTemp', 'Setpoint.CornCookTemp', 4, 'degC', 99, 85, 104);
spF('SP_RyeRestTemp', 'Setpoint.RyeRestTemp', 6, 'degC', 77, 60, 90);
spF('SP_MaltRestTemp', 'Setpoint.MaltRestTemp', 8, 'degC', 64, 55, 70);
spF('SP_PitchTemp', 'Setpoint.PitchTemp', 10, 'degC', 25, 18, 32, 'Set temperature when yeast is pitched');
spF('SP_FVCoolTemp', 'Setpoint.FermenterCoolingTemp', 12, 'degC', 32, 25, 36, 'Fermenter cooling holds the temperature at or below this');
spF('SP_FermentHours', 'Setpoint.FermentHours', 14, 'h', 72, 0.5, 168);
spF('SP_BeerFeedLpm', 'Setpoint.BeerFeed', 16, 'L/min', 64, 0, 150);
spF('SP_HeadsCutABV', 'Setpoint.HeadsCut', 18, '%ABV', 74, 60, 80, 'Heads → hearts when the spirit safe falls to this');
spF('SP_HeartsCutABV', 'Setpoint.HeartsCut', 20, '%ABV', 63, 40, 75, 'Hearts → tails');
spF('SP_TailsEndABV', 'Setpoint.TailsEnd', 22, '%ABV', 10, 1, 40, 'End of the run');
spF('SP_EntryProof', 'Setpoint.BarrelEntryProof', 24, 'proof', 120, 100, 140, 'Bourbon: not more than 125 proof into the barrel');
spF('SP_BottlingProof', 'Setpoint.BottlingProof', 26, 'proof', 90, 80, 125);
spF('SP_BottlingBPM', 'Setpoint.BottlingSpeed', 28, 'bpm', 60, 0, 400);
spU('SP_CornPct', 'Setpoint.MashBillCorn', 30, '%', 75, 51, 100, 'Bourbon: at least 51 % corn');
spU('SP_RyePct', 'Setpoint.MashBillRye', 31, '%', 13, 0, 49);
spU('SP_MaltPct', 'Setpoint.MashBillMalt', 32, '%', 12, 0, 49, 'Informational; malt = 100 - corn - rye');
str('SP_ProductCode', 'Setpoint.ProductCode', HR, 34, 16, { writable: true, value: 'ACME-KSB-BIB' });
str('BT_SKU', 'Bottling.SKU', HR, 42, 16, { writable: true, value: 'ACME BIB 750ML' });

/* ── production posting (label printing): input registers 550-569, DI 16, coil 16, holding 60-66 ───────────
   Every N good bottles the PLC posts production: the context below in IR 550+, Request (DI 16) = 1. The client reads
   them, prints the label and writes Ack (coil 16) = 1; the PLC drops Request and Ack and posts the next waiting one. */
str('BT_Lot', 'Bottling.Lot', HR, 60, 12, { writable: true, value: 'L26336-BIB' });
u16('BT_Post_EveryN', 'Posting.EveryN', HR, 66, { writable: true, value: 0, unit: 'bottles', range: { min: 0, max: 65535 }, description: 'Bottles per posting; 0 = 120 (10 cases)' });
u32('BT_Post_Seq', 'Posting.Seq', IR, 550, { description: 'Posting number' });
u32('BT_Post_Bottles', 'Posting.Bottles', IR, 552, { unit: 'bottles' });
u16('BT_Post_Cases', 'Posting.Cases', IR, 554, { description: '12 bottles per case' });
u32('BT_Post_Count', 'Posting.GoodBottlesAtPost', IR, 555, { description: 'Good bottles counter when the posting fired' });
str('BT_Post_SKU', 'Posting.SKU', IR, 557, 16);
str('BT_Post_Lot', 'Posting.Lot', IR, 565, 12);
bit('BT_Post_Request', 'Posting.Request', DI, 16, { description: '1 = a posting is waiting: read IR 550-570, then write coil 16 = 1' });
bit('BT_Post_Ack', 'Posting.Ack', CO, 16, { writable: true, value: false, description: 'Write 1 after printing; the PLC resets it to 0' });
const postings = [{
  id: 'BT_CaseLabel', name: 'Bottling pallet label',
  description: 'Every 120 good bottles (or BT_Post_EveryN): bottles, cases, SKU and lot for a label, with the Request / Ack handshake.',
  counter: 'BT_GoodBottles', everyN: 120, everyNTag: 'BT_Post_EveryN', seq: 'BT_Post_Seq', request: 'BT_Post_Request', ack: 'BT_Post_Ack',
  fields: [
    { name: 'Bottles', expr: 'qty', tag: 'BT_Post_Bottles' },
    { name: 'Cases', expr: 'floor(qty / 12)', tag: 'BT_Post_Cases' },
    { name: 'SKU', expr: 'BT_SKU', tag: 'BT_Post_SKU' },
    { name: 'Lot', expr: 'BT_Lot', tag: 'BT_Post_Lot' },
    { name: 'ProductCode', expr: 'SP_ProductCode' },
    { name: 'GoodBottles', expr: 'count', tag: 'BT_Post_Count' }
  ]
}];

const alarms = [
  { id: 'MILL_CHOKE', code: '102', text: 'Hammer mill choked: grinding stopped', severity: 500, category: 'cook' },
  { id: 'COOK_AGITATOR_TRIP', code: '101', text: 'Cooker agitator motor trip: cook held', severity: 700, category: 'cook' },
  { id: 'FV_COOLING_FAIL', code: '201', text: 'Fermenter cooling water failure', severity: 750, category: 'fermentation' },
  { id: 'BS_FEED_PUMP_TRIP', code: '301', text: 'Beer still feed pump trip', severity: 700, category: 'distillation' },
  { id: 'FILL_SCALE_FAULT', code: '401', text: 'Barrel filling scale fault: filling stopped', severity: 500, category: 'warehouse' },
  { id: 'BT_LABELER_JAM', code: '501', text: 'Bottling labeler jam', severity: 450, category: 'bottling' },
  { id: 'BT_CAPPER_FAULT', code: '502', text: 'Bottling capper fault', severity: 450, category: 'bottling' },
  { id: 'PLANT_ESTOP', code: '901', text: 'Plant emergency stop', severity: 1000, category: 'safety' }
];

const preset = {
  title: 'ACME Distilling, Bardstown KY (bourbon)',
  description: 'A bourbon distillery on one Productivity2000-style PLC: mill and mash cooker, six fermenters, beer still, doubler with heads/hearts/tails cuts, spirit receiver, barrel filling, rickhouse inventory with angel\'s share, and a bottling line with OEE. Modbus TCP, unit 1, 32-bit values low word first.',
  device: {
    name: 'ACME-BDS-PLC01',
    description: 'ACME Distilling, Bardstown KY: distillery process PLC',
    identity: { vendor: 'AutomationDirect', model: 'Productivity2000 P2-622', serial: 'P2622-2611-00437', firmware: '4.2.1', project: 'ACME_BARDSTOWN_DISTILLERY_v12' },
    updateMs: 1000,
    timeFactor: 1,
    seed: '20261129',
    run: 'run'
  },
  model: { initial: 'Production', states: { Production: {}, Standby: {} } },
  groups: [],
  tags,
  alarms,
  scenarios: [
    { id: 'fermenter-cooling-failure', name: 'Fermenter cooling failure', description: 'Cooling water to the fermenter jackets fails for 6 simulated hours: the fermenter near its peak heats past 34 °C (FVn temperature alarm) and recovers when cooling returns. Run with timeFactor 60 to watch it in about 6 minutes.',
      steps: [{ atS: 0, action: 'alarm', id: 'FV_COOLING_FAIL' }, { atS: 21600, action: 'clearAlarm', id: 'FV_COOLING_FAIL' }] },
    { id: 'beer-feed-pump-trip', name: 'Beer still feed pump trip', description: 'The beer feed pump trips: the beer still goes to Tripped, low wines stop, the beer well fills. Reset after 15 minutes; the still warms up again.',
      steps: [{ atS: 0, action: 'alarm', id: 'BS_FEED_PUMP_TRIP' }, { atS: 900, action: 'clearAlarm', id: 'BS_FEED_PUMP_TRIP' }] },
    { id: 'steam-pressure-drop', name: 'Boiler steam pressure drop', description: 'Steam header falls below 6.5 bar for 10 minutes: low-pressure alarm, the beer still trips, the doubler and cooker stop heating.',
      steps: [{ atS: 0, action: 'fault', fault: { target: 'BLR_SteamPressure', type: 'offset', params: { value: -3.5 }, durationS: 600 } }] },
    { id: 'condenser-water-hot', name: 'Condenser water hot', description: 'Cooling water supply 12 °C too warm for 15 minutes: the spirit safe distillate runs above 30 °C and the doubler throttles its steam.',
      steps: [{ atS: 0, action: 'fault', fault: { target: 'UT_CoolingWaterTemp', type: 'offset', params: { value: 12 }, durationS: 900 } }] },
    { id: 'labeler-jam', name: 'Labeler jam', description: 'The bottling labeler jams for 5 minutes: line Faulted (stop reason 501), availability and OEE drop.',
      steps: [{ atS: 0, action: 'alarm', id: 'BT_LABELER_JAM' }, { atS: 300, action: 'clearAlarm', id: 'BT_LABELER_JAM' }] },
    { id: 'entry-proof-high', name: 'Barrel entry proof too high', description: 'The reduction setpoint is mis-keyed to 127 proof: the next barrel fills above the 125-proof bourbon limit (alarm 402) until it is set back to 120 after 10 minutes.',
      steps: [{ atS: 0, action: 'write', tag: 'SP_EntryProof', value: 127 }, { atS: 600, action: 'write', tag: 'SP_EntryProof', value: 120 }] },
    { id: 'plant-estop', name: 'Plant E-stop', description: 'Emergency stop for 2 minutes: cook held, stills trip, filling and bottling stop, plant state 3.',
      steps: [{ atS: 0, action: 'alarm', id: 'PLANT_ESTOP' }, { atS: 120, action: 'clearAlarm', id: 'PLANT_ESTOP' }] },
    { id: 'network-flap', name: 'Network flap', description: 'Two minutes of 10 s up / 5 s down with 300 ms latency: Modbus connections drop and reconnect.',
      steps: [
        { atS: 0, action: 'fault', fault: { target: 'device', type: 'flap', params: { upS: 10, downS: 5 }, durationS: 120 } },
        { atS: 0, action: 'fault', fault: { target: 'device', type: 'latency', params: { ms: 300, jitterMs: 100 }, durationS: 120 } }
      ] }
  ],
  postings,
  randomFaults: [
    { target: 'WH_RickhouseRH', type: 'spike', params: { probability: 0.1, magnitude: 8 }, mtbfS: 21600, durationS: { min: 60, max: 300 }, enabled: true },
    { target: 'BLR_SteamPressure', type: 'offset', params: { value: -3.2 }, mtbfS: 172800, durationS: { min: 120, max: 480 }, enabled: true },
    { target: 'device', type: 'commLoss', params: {}, mtbfS: 86400, durationS: { min: 10, max: 60 }, enabled: false }
  ],
  settings: {
    wordOrder: 'lowFirst', unitIdPolicy: 'any', unitId: 1, maxConnections: 8, idleTimeoutS: 0, unmapped: 'range',
    fermenterCapacityL: 60000, beerWellCapacityL: 80000, doublerChargeL: 4000, doublerWaterL: 1500,
    barrelGal: 53, angelsSharePctYr: 4, initialBarrels: 38000, dumpBarrelsPerDay: 60, bottlingMtbfMin: 45, autoFaults: true, utcOffsetH: -5
  }
};

fs.mkdirSync(new URL('../presets/', import.meta.url), { recursive: true });
fs.writeFileSync(new URL('../presets/acme-bardstown.json', import.meta.url), JSON.stringify(preset, null, 2) + '\n');
console.log(`presets/acme-bardstown.json: ${tags.length} tags, ${alarms.length} catalog alarms, ${preset.scenarios.length} scenarios`);
