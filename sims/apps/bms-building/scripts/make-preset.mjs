#!/usr/bin/env node
/*
 * Writes the presets: ACME Columbus, Building 1 — a two-floor office and light-assembly building
 * (about 38,000 ft²) behind one building automation controller that serves its points over
 * Modbus TCP and OPC UA.
 *
 *   node scripts/make-preset.mjs        (re-run after editing; the JSON files are what the app loads)
 *
 * Every tag carries both addresses:
 *   Modbus   { table, address (0-based wire address), type?, length? }   32-bit values high word first
 *   OPC UA   { path }  → ns=1;s=<enterprise>/<site>/<path>
 * Input registers hold measured and calculated values (read-only), holding registers setpoints and
 * the occupancy schedule (writable), discrete inputs status bits, coils commands and overrides.
 * The building model (src/building.ts) writes the outputs and reads the setpoints and commands.
 */
import fs from 'node:fs';

export const ZONES = [
  { id: 'Z101', name: 'Office North', ahu: 1, light: 'LT101' },
  { id: 'Z102', name: 'Office South', ahu: 1, light: 'LT102' },
  { id: 'Z103', name: 'Office Core', ahu: 1, light: 'LT103' },
  { id: 'Z104', name: 'Conference', ahu: 1, light: 'LT104' },
  { id: 'Z201', name: 'Assembly East', ahu: 2, light: 'LT201' },
  { id: 'Z202', name: 'Assembly West', ahu: 2, light: 'LT202' },
  { id: 'Z203', name: 'QA Lab', ahu: 2, light: 'LT203' },
  { id: 'Z204', name: 'Break Room', ahu: 2, light: 'LT204' }
];
const LIGHTS = [...ZONES.map(z => ({ id: z.light, name: z.name })), { id: 'LTEXT', name: 'Exterior and parking' }];
const slug = s => s.replace(/[^A-Za-z0-9]+/g, '');

const tags = [];
const manual = v => ({ type: 'manual', value: v });
function T(id, path, dataType, table, address, extra = {}) {
  const { type, length, ...rest } = extra;
  const init = dataType === 'string' ? '' : (dataType === 'bool' ? false : 0);
  const name = path.replace(/\//g, '.');
  tags.push({ id, name, dataType, address: { table, address, ...(type ? { type } : {}), ...(length ? { length } : {}), path }, generator: manual(rest.value ?? init), ...Object.fromEntries(Object.entries(rest).filter(([k]) => k !== 'value')) });
}
const f32 = (id, path, table, addr, unit, extra = {}) => T(id, path, 'float32', table, addr, { unit, decimals: 2, ...extra });
const u16 = (id, path, table, addr, extra = {}) => T(id, path, 'uint16', table, addr, extra);
const u32 = (id, path, table, addr, extra = {}) => T(id, path, 'uint32', table, addr, extra);
const str = (id, path, table, addr, length, extra = {}) => T(id, path, 'string', table, addr, { length, maxLength: length, ...extra });
const bit = (id, path, table, addr, extra = {}) => T(id, path, 'bool', table, addr, extra);
const IR = 'input', HR = 'holding', DI = 'discrete', CO = 'coil';
const spF = (id, path, addr, unit, value, min, max, description) => f32(id, path, HR, addr, unit, { writable: true, value, range: { min, max }, description });
const spU = (id, path, addr, unit, value, min, max, description) => u16(id, path, HR, addr, { writable: true, value, unit, range: { min, max }, description });
const cmd = (id, path, addr, value, description) => bit(id, path, CO, addr, { writable: true, value, description });

/* ── building and weather: input registers 0-49 ──────────────────────────────────────────── */
u16('BLD_Mode', 'Building/Mode', IR, 0, { description: '0 Unoccupied, 1 Occupied, 2 Warmup, 3 Cooldown, 4 Stopped, 5 Fire shutdown' });
u16('BLD_AlarmCount', 'Building/AlarmCount', IR, 1);
u16('BLD_AlarmCode', 'Building/AlarmCode', IR, 2, { description: 'Code of the highest-severity active alarm, 0 = none' });
u16('BLD_Heartbeat', 'Building/Heartbeat', IR, 3, { description: 'Counts once a second while the controller runs' });
f32('WX_OAT', 'Weather/OutsideAirTemp', IR, 4, 'degF', { range: { min: -30, max: 120 } });
f32('WX_OARH', 'Weather/OutsideAirRH', IR, 6, '%', { range: { min: 0, max: 100 } });
f32('WX_WetBulb', 'Weather/WetBulbTemp', IR, 8, 'degF');
f32('WX_Solar', 'Weather/SolarIrradiance', IR, 10, 'W/m2', { decimals: 0, range: { min: 0, max: 1200 } });
f32('BLD_AvgZoneTemp', 'Building/AverageZoneTemp', IR, 12, 'degF');
u16('BLD_OccupiedZones', 'Building/OccupiedZones', IR, 14, { description: 'Zones whose occupancy sensor sees people' });
u16('BLD_People', 'Building/PeopleCount', IR, 15);
u16('BLD_DayOfWeek', 'Building/DayOfWeek', IR, 16, { description: 'Plant clock: 0 Sunday … 6 Saturday' });
u16('BLD_MinuteOfDay', 'Building/MinuteOfDay', IR, 17, { unit: 'min', description: 'Plant clock: minutes after local midnight' });
str('BLD_ModeText', 'Building/ModeText', IR, 18, 16);
str('BLD_AlarmText', 'Building/AlarmText', IR, 26, 40);

/* ── air handlers: input registers 100 + 50·(n-1) ────────────────────────────────────────── */
for (const n of [1, 2]) {
  const b = 100 + 50 * (n - 1), p = `AHU${n}_`, P = `AHU-${n}/`;
  u16(p + 'Mode', P + 'Mode', IR, b, { description: '0 Off, 1 Occupied, 2 Night cycle, 3 Warmup, 4 Cooldown, 5 Shutdown (safety or fault)' });
  u16(p + 'FanState', P + 'SupplyFan/State', IR, b + 1, { description: '0 Off, 1 Starting, 2 Running (proven), 3 Failed' });
  f32(p + 'SAT', P + 'SupplyAirTemp', IR, b + 2, 'degF');
  f32(p + 'RAT', P + 'ReturnAirTemp', IR, b + 4, 'degF');
  f32(p + 'MAT', P + 'MixedAirTemp', IR, b + 6, 'degF');
  f32(p + 'SATSPActive', P + 'SupplyAirTempSetpointActive', IR, b + 8, 'degF');
  f32(p + 'FanSpeed', P + 'SupplyFan/Speed', IR, b + 10, '%', { decimals: 1, range: { min: 0, max: 100 } });
  f32(p + 'FanKW', P + 'SupplyFan/Power', IR, b + 12, 'kW');
  f32(p + 'DuctStatic', P + 'DuctStaticPressure', IR, b + 14, 'inWC', { decimals: 3 });
  f32(p + 'FilterDP', P + 'FilterDifferentialPressure', IR, b + 16, 'inWC', { decimals: 3, range: { min: 0, max: 2 },
    alarms: [{ type: 'hi', limit: 1.0, deadband: 0.05, delayS: 300, severity: 400, code: String(130 + n), text: `AHU-${n} filter dirty: differential pressure above 1.0 inWC` }] });
  f32(p + 'OADamper', P + 'OutsideAirDamper', IR, b + 18, '%', { decimals: 1 });
  f32(p + 'RADamper', P + 'ReturnAirDamper', IR, b + 20, '%', { decimals: 1 });
  f32(p + 'CoolValve', P + 'CoolingValve', IR, b + 22, '%', { decimals: 1 });
  f32(p + 'HeatValve', P + 'HeatingValve', IR, b + 24, '%', { decimals: 1 });
  f32(p + 'SupplyCFM', P + 'SupplyAirflow', IR, b + 26, 'cfm', { decimals: 0 });
  f32(p + 'OutdoorCFM', P + 'OutsideAirflow', IR, b + 28, 'cfm', { decimals: 0 });
  f32(p + 'CoolingTons', P + 'CoolingCoilLoad', IR, b + 30, 'tons');
  f32(p + 'HeatingMBH', P + 'HeatingCoilLoad', IR, b + 32, 'MBH', { decimals: 1 });
  str(p + 'ModeText', P + 'ModeText', IR, b + 34, 16);
}

/* ── VAV boxes and zones: input registers 200 + 20·i ─────────────────────────────────────── */
ZONES.forEach((z, i) => {
  const b = 200 + 20 * i, p = z.id + '_', P = `Zones/${z.id}-${slug(z.name)}/`;
  f32(p + 'Temp', P + 'SpaceTemp', IR, b, 'degF', { range: { min: 40, max: 100 } });
  f32(p + 'HeatSP', P + 'EffectiveHeatingSetpoint', IR, b + 2, 'degF');
  f32(p + 'CoolSP', P + 'EffectiveCoolingSetpoint', IR, b + 4, 'degF');
  f32(p + 'CFM', P + 'Airflow', IR, b + 6, 'cfm', { decimals: 0 });
  f32(p + 'CFMSP', P + 'AirflowSetpoint', IR, b + 8, 'cfm', { decimals: 0 });
  f32(p + 'Damper', P + 'DamperPosition', IR, b + 10, '%', { decimals: 1 });
  f32(p + 'Reheat', P + 'ReheatValve', IR, b + 12, '%', { decimals: 1 });
  f32(p + 'DAT', P + 'DischargeAirTemp', IR, b + 14, 'degF');
  f32(p + 'CO2', P + 'CO2', IR, b + 16, 'ppm', { decimals: 0, range: { min: 300, max: 5000 },
    alarms: [{ type: 'hi', limit: 1200, deadband: 50, delayS: 600, severity: 300, code: String(1300 + i + 1), text: `${z.id} ${z.name} CO2 above 1200 ppm` }] });
  u16(p + 'People', P + 'PeopleCount', IR, b + 18);
  u16(p + 'Mode', P + 'Mode', IR, b + 19, { description: '0 No air (AHU off), 1 Deadband, 2 Cooling, 3 Heating' });
});

/* ── central plant: input registers 400-459 ──────────────────────────────────────────────── */
u16('CH1_State', 'CentralPlant/Chiller-1/State', IR, 400, { description: '0 Off, 1 Starting, 2 Running, 3 Tripped, 4 Locked out (outside air below the chiller lockout)' });
u16('BLR1_State', 'CentralPlant/Boiler-1/State', IR, 401, { description: '0 Off, 1 Purge, 2 Firing, 3 Lockout, 4 Locked out (outside air above the boiler lockout)' });
f32('CH1_CHWS', 'CentralPlant/Chiller-1/ChilledWaterSupplyTemp', IR, 402, 'degF');
f32('CH1_CHWR', 'CentralPlant/Chiller-1/ChilledWaterReturnTemp', IR, 404, 'degF');
f32('CH1_Tons', 'CentralPlant/Chiller-1/Load', IR, 406, 'tons', { decimals: 1 });
f32('CH1_LoadPct', 'CentralPlant/Chiller-1/LoadPercent', IR, 408, '%', { decimals: 1 });
f32('CH1_KW', 'CentralPlant/Chiller-1/Power', IR, 410, 'kW', { decimals: 1 });
f32('CH1_KWPerTon', 'CentralPlant/Chiller-1/Efficiency', IR, 412, 'kW/ton', { decimals: 3 });
f32('CHW_GPM', 'CentralPlant/ChilledWater/Flow', IR, 414, 'gpm', { decimals: 0 });
f32('CHWP1_Speed', 'CentralPlant/Pumps/CHWP-1/Speed', IR, 416, '%', { decimals: 1 });
f32('CHWP1_KW', 'CentralPlant/Pumps/CHWP-1/Power', IR, 418, 'kW');
f32('CT1_CWS', 'CentralPlant/CoolingTower-1/CondenserWaterSupplyTemp', IR, 420, 'degF', { range: { min: 40, max: 110 } });
f32('CT1_CWR', 'CentralPlant/CoolingTower-1/CondenserWaterReturnTemp', IR, 422, 'degF');
f32('CT1_FanSpeed', 'CentralPlant/CoolingTower-1/FanSpeed', IR, 424, '%', { decimals: 1 });
f32('CT1_FanKW', 'CentralPlant/CoolingTower-1/FanPower', IR, 426, 'kW');
f32('CWP1_KW', 'CentralPlant/Pumps/CWP-1/Power', IR, 428, 'kW');
f32('BLR1_HWS', 'CentralPlant/Boiler-1/HotWaterSupplyTemp', IR, 430, 'degF');
f32('BLR1_HWR', 'CentralPlant/Boiler-1/HotWaterReturnTemp', IR, 432, 'degF');
f32('BLR1_HWSSP', 'CentralPlant/Boiler-1/HotWaterSupplySetpoint', IR, 434, 'degF', { description: 'Outside-air reset: SP_HWSMax at 0 °F outside, 140 °F at 60 °F' });
f32('BLR1_FiringRate', 'CentralPlant/Boiler-1/FiringRate', IR, 436, '%', { decimals: 1 });
f32('BLR1_GasCFH', 'CentralPlant/Boiler-1/GasFlow', IR, 438, 'cfh', { decimals: 0 });
f32('HW_GPM', 'CentralPlant/HotWater/Flow', IR, 440, 'gpm', { decimals: 0 });
f32('HWP1_KW', 'CentralPlant/Pumps/HWP-1/Power', IR, 442, 'kW');
f32('BLR1_LoadMBH', 'CentralPlant/Boiler-1/Load', IR, 444, 'MBH', { decimals: 1 });
f32('CT1_MakeupGPM', 'CentralPlant/CoolingTower-1/MakeupWaterFlow', IR, 446, 'gpm');
str('CH1_StateText', 'CentralPlant/Chiller-1/StateText', IR, 448, 12);
str('BLR1_StateText', 'CentralPlant/Boiler-1/StateText', IR, 454, 12);

/* ── lighting: input registers 500 + 4·k ─────────────────────────────────────────────────── */
LIGHTS.forEach((l, k) => {
  const P = `Lighting/${l.id}-${slug(l.name)}/`;
  f32(l.id + '_Level', P + 'Level', IR, 500 + 4 * k, '%', { decimals: 0 });
  f32(l.id + '_KW', P + 'Power', IR, 502 + 4 * k, 'kW');
});

/* ── metering: input registers 600-639 ───────────────────────────────────────────────────── */
f32('EM_KW', 'Metering/Electric/Main/Demand', IR, 600, 'kW', { decimals: 1 });
u32('EM_KWh', 'Metering/Electric/Main/Energy', IR, 602, { unit: 'kWh', description: 'Main meter energy register (rolls over at 2^32)' });
f32('EM_DemandKW', 'Metering/Electric/Main/IntervalDemand', IR, 604, 'kW', { decimals: 1, description: 'Average of the last completed 15-minute interval' });
f32('EM_PeakKW', 'Metering/Electric/Main/PeakDemandToday', IR, 606, 'kW', { decimals: 1 });
f32('EM_PF', 'Metering/Electric/Main/PowerFactor', IR, 608, '', { decimals: 3 });
f32('EM_VoltsLL', 'Metering/Electric/Main/VoltageLL', IR, 610, 'V', { decimals: 1 });
f32('EM_Amps', 'Metering/Electric/Main/Current', IR, 612, 'A', { decimals: 1 });
f32('EM_HVACKW', 'Metering/Electric/HVAC/Demand', IR, 614, 'kW', { decimals: 1 });
f32('EM_LightingKW', 'Metering/Electric/Lighting/Demand', IR, 616, 'kW', { decimals: 1 });
f32('EM_PlugKW', 'Metering/Electric/PlugAndProcess/Demand', IR, 618, 'kW', { decimals: 1 });
f32('EM_KWhToday', 'Metering/Electric/Main/EnergyToday', IR, 620, 'kWh', { decimals: 1 });
f32('WM_DomGPM', 'Metering/Water/Domestic/Flow', IR, 622, 'gpm');
u32('WM_DomTotalGal', 'Metering/Water/Domestic/Total', IR, 624, { unit: 'gal' });
u32('WM_CTTotalGal', 'Metering/Water/CoolingTowerMakeup/Total', IR, 626, { unit: 'gal' });
f32('WM_GalToday', 'Metering/Water/TotalToday', IR, 628, 'gal', { decimals: 0 });
f32('GM_CFH', 'Metering/Gas/Main/Flow', IR, 630, 'cfh', { decimals: 0 });
f32('GM_Therms', 'Metering/Gas/Main/Total', IR, 632, 'therm', { decimals: 1 });
f32('GM_ThermsToday', 'Metering/Gas/Main/TotalToday', IR, 634, 'therm', { decimals: 1 });

/* ── status bits: discrete inputs ────────────────────────────────────────────────────────── */
bit('BLD_Occupied', 'Building/Occupied', DI, 0, { description: 'The schedule (or a held Occupied state) says occupied' });
bit('BLD_AlarmActive', 'Building/AlarmActive', DI, 1);
bit('BLD_FireAlarm', 'Building/FireAlarm', DI, 2, { description: 'Fire alarm panel input: air handlers shut down' });
bit('AHU1_FanStatus', 'AHU-1/SupplyFan/Status', DI, 3, { description: 'Supply fan proven (current switch)' });
bit('AHU2_FanStatus', 'AHU-2/SupplyFan/Status', DI, 4);
bit('AHU1_Economizer', 'AHU-1/EconomizerActive', DI, 5);
bit('AHU2_Economizer', 'AHU-2/EconomizerActive', DI, 6);
bit('AHU1_FilterDirty', 'AHU-1/FilterDirty', DI, 7, { description: 'Filter dP at or above settings.filterAlarmInWC' });
bit('AHU2_FilterDirty', 'AHU-2/FilterDirty', DI, 8);
bit('AHU1_FreezeStat', 'AHU-1/FreezeStat', DI, 9, { description: 'Low-limit (freeze) thermostat tripped: unit shut down until reset (AHU1_Enable off once the mixed air is above 40 °F)' });
bit('AHU2_FreezeStat', 'AHU-2/FreezeStat', DI, 10, { description: 'As AHU1_FreezeStat, reset with AHU2_Enable' });
bit('CH1_Running', 'CentralPlant/Chiller-1/Running', DI, 11);
bit('CHWP1_Running', 'CentralPlant/Pumps/CHWP-1/Running', DI, 12);
bit('CWP1_Running', 'CentralPlant/Pumps/CWP-1/Running', DI, 13);
bit('CT1_FanRunning', 'CentralPlant/CoolingTower-1/FanRunning', DI, 14);
bit('BLR1_Firing', 'CentralPlant/Boiler-1/Firing', DI, 15);
bit('HWP1_Running', 'CentralPlant/Pumps/HWP-1/Running', DI, 16);
ZONES.forEach((z, i) => bit(z.id + '_Occupied', `Zones/${z.id}-${slug(z.name)}/OccupancySensor`, DI, 20 + i));
LIGHTS.forEach((l, k) => bit(l.id + '_On', `Lighting/${l.id}-${slug(l.name)}/On`, DI, 30 + k));

/* ── commands and overrides: coils ───────────────────────────────────────────────────────── */
cmd('CMD_AlarmAck', 'Building/AlarmAcknowledge', 0, false, 'Write 1: acknowledge all alarms (the controller resets it to 0)');
cmd('AHU1_Enable', 'AHU-1/Enable', 1, true, 'Auto enable: off = the unit stays off whatever the schedule');
cmd('AHU2_Enable', 'AHU-2/Enable', 2, true);
cmd('CH1_Enable', 'CentralPlant/Chiller-1/Enable', 3, true, 'Chilled water plant auto enable');
cmd('BLR1_Enable', 'CentralPlant/Boiler-1/Enable', 4, true, 'Hot water plant auto enable');
cmd('AHU1_FilterReset', 'AHU-1/FilterReplaced', 5, false, 'Write 1 after changing the filters: loading back to clean (resets to 0)');
cmd('AHU2_FilterReset', 'AHU-2/FilterReplaced', 6, false);
ZONES.forEach((z, i) => cmd(z.id + '_Override', `Zones/${z.id}-${slug(z.name)}/OccupancyOverride`, 10 + i, false,
  'Thermostat override button: 1 = occupied for settings.overrideMin minutes outside the schedule (the controller resets it when it expires); write 0 to cancel'));
LIGHTS.forEach((l, k) => cmd(l.id + '_Override', `Lighting/${l.id}-${slug(l.name)}/Override`, 20 + k, false,
  'Lights on for settings.overrideMin minutes (the controller resets it when it expires)'));

/* ── setpoints and schedule: holding registers ───────────────────────────────────────────── */
const ZSP = { Z101: 72, Z102: 72, Z103: 72, Z104: 71, Z201: 70, Z202: 70, Z203: 71, Z204: 72 };
ZONES.forEach((z, i) => spF(z.id + '_SP', `Zones/${z.id}-${slug(z.name)}/Setpoint`, 2 * i, 'degF', ZSP[z.id], 60, 85,
  'Occupied setpoint; heating = SP - deadband/2, cooling = SP + deadband/2'));
spF('SP_UnoccHeat', 'Building/Setpoints/UnoccupiedHeating', 16, 'degF', 60, 45, 70);
spF('SP_UnoccCool', 'Building/Setpoints/UnoccupiedCooling', 18, 'degF', 85, 75, 95);
spF('SP_Deadband', 'Building/Setpoints/ZoneDeadband', 20, 'degF', 2, 0.5, 8);
spF('AHU1_SATSP', 'AHU-1/SupplyAirTempSetpoint', 22, 'degF', 55, 50, 70);
spF('AHU2_SATSP', 'AHU-2/SupplyAirTempSetpoint', 24, 'degF', 56, 50, 70);
spF('AHU1_StaticSP', 'AHU-1/DuctStaticSetpoint', 26, 'inWC', 1.5, 0.5, 3);
spF('AHU2_StaticSP', 'AHU-2/DuctStaticSetpoint', 28, 'inWC', 1.25, 0.5, 3);
spF('SP_MinOAPct', 'Building/Setpoints/MinimumOutsideAir', 30, '%', 20, 0, 100, 'Minimum outside air damper while occupied');
spF('SP_CHWS', 'CentralPlant/Chiller-1/ChilledWaterSupplySetpoint', 32, 'degF', 44, 38, 55);
spF('SP_CWS', 'CentralPlant/CoolingTower-1/CondenserWaterSetpoint', 34, 'degF', 80, 65, 90);
spF('SP_HWSMax', 'CentralPlant/Boiler-1/HotWaterResetMax', 36, 'degF', 180, 140, 200, 'Hot water supply at 0 °F outside');
spU('SP_OccStartMin', 'Building/Schedule/OccupiedStart', 38, 'min', 420, 0, 1439, 'Minutes after local midnight (420 = 07:00); later than the end = a night schedule');
spU('SP_OccEndMin', 'Building/Schedule/OccupiedEnd', 39, 'min', 1080, 1, 1440, 'Minutes after local midnight (1080 = 18:00)');
spU('SP_OccDays', 'Building/Schedule/OccupiedDays', 40, '', 62, 0, 127, 'Bit mask, bit 0 Sunday … bit 6 Saturday (62 = Monday-Friday)');

/* ── alarm catalog: equipment faults (UI, scenarios, random faults) and model-raised alarms ─── */
const alarms = [
  { id: 'FIRE_ALARM', code: '901', text: 'Fire alarm: air handlers shut down', severity: 1000, category: 'safety' },
  { id: 'AHU1_SF_FAIL', code: '111', text: 'AHU-1 supply fan failure (no proof of flow)', severity: 800, category: 'equipment' },
  { id: 'AHU2_SF_FAIL', code: '112', text: 'AHU-2 supply fan failure (no proof of flow)', severity: 800, category: 'equipment' },
  { id: 'AHU1_FREEZE', code: '121', text: 'AHU-1 freeze stat tripped: unit shut down, reset required', severity: 850, category: 'equipment' },
  { id: 'AHU2_FREEZE', code: '122', text: 'AHU-2 freeze stat tripped: unit shut down, reset required', severity: 850, category: 'equipment' },
  { id: 'CH1_TRIP', code: '401', text: 'Chiller-1 trip (compressor fault or high condenser pressure)', severity: 800, category: 'equipment' },
  { id: 'CHWP1_FAIL', code: '402', text: 'CHWP-1 chilled water pump failure: no flow', severity: 750, category: 'equipment' },
  { id: 'CT1_FAN_FAIL', code: '403', text: 'Cooling tower fan VFD fault', severity: 600, category: 'equipment' },
  { id: 'BLR1_LOCKOUT', code: '411', text: 'Boiler-1 flame failure lockout', severity: 800, category: 'equipment' },
  ...ZONES.flatMap((z, i) => [
    { id: z.id + '_HI_TEMP', code: String(1100 + i + 1), text: `${z.id} ${z.name} high temperature`, severity: 500, category: 'comfort' },
    { id: z.id + '_LO_TEMP', code: String(1200 + i + 1), text: `${z.id} ${z.name} low temperature`, severity: 500, category: 'comfort' }
  ])
];

const scenarios = [
  { id: 'chiller-trip', name: 'Chiller trip on a hot afternoon', description: 'Chiller-1 trips for 2 simulated hours: chilled water warms, the cooling valves go to 100 %, supply air rises and the zones drift up past their cooling setpoints (zone high temperature alarms after 10 minutes above SP + 4 °F). Best in summer (preset acme-columbus-b1-july) with timeFactor 60.',
    steps: [{ atS: 0, action: 'alarm', id: 'CH1_TRIP' }, { atS: 7200, action: 'clearAlarm', id: 'CH1_TRIP' }] },
  { id: 'dirty-filter', name: 'AHU-2 dirty filter', description: 'The AHU-2 filter dP reading jumps 0.45 inWC for 4 hours (as after a dusty construction week): above 1.0 inWC the FilterDirty bit and alarm 132. For real filter loading (the fan speeds up, coil 6 AHU2_FilterReset cleans it) raise settings.filterLoadingPerDay.',
    steps: [{ atS: 0, action: 'fault', fault: { target: 'AHU2_FilterDP', type: 'offset', params: { value: 0.45 }, durationS: 14400 } }] },
  { id: 'heat-wave', name: 'Heat wave', description: 'Outside air 15 °F above normal for 8 simulated hours: the economizer closes, coil loads, chiller kW and the electric demand rise.',
    steps: [{ atS: 0, action: 'settings', settings: { weatherOffsetF: 15 } }, { atS: 28800, action: 'settings', settings: { weatherOffsetF: 0 } }] },
  { id: 'supply-fan-failure', name: 'AHU-1 supply fan failure', description: 'AHU-1 loses its supply fan for 90 minutes: no airflow to the office zones, which drift with the weather and their internal loads.',
    steps: [{ atS: 0, action: 'alarm', id: 'AHU1_SF_FAIL' }, { atS: 5400, action: 'clearAlarm', id: 'AHU1_SF_FAIL' }] },
  { id: 'boiler-lockout', name: 'Boiler lockout on a cold morning', description: 'Boiler-1 locks out for 3 hours: hot water cools, reheat and the preheat coil lose capacity; in winter the zones fall below their heating setpoints and a freeze stat can trip if outside air stays open.',
    steps: [{ atS: 0, action: 'alarm', id: 'BLR1_LOCKOUT' }, { atS: 10800, action: 'clearAlarm', id: 'BLR1_LOCKOUT' }] },
  { id: 'tower-fan-fault', name: 'Cooling tower fan fault', description: 'The tower fan VFD faults for 2 hours: condenser water warms, chiller kW/ton rises, and above 95 °F condenser water the chiller trips on high head pressure.',
    steps: [{ atS: 0, action: 'alarm', id: 'CT1_FAN_FAIL' }, { atS: 7200, action: 'clearAlarm', id: 'CT1_FAN_FAIL' }] },
  { id: 'fire-alarm', name: 'Fire alarm', description: 'Fire alarm for 10 minutes: both air handlers shut down, building mode 5.',
    steps: [{ atS: 0, action: 'alarm', id: 'FIRE_ALARM' }, { atS: 600, action: 'clearAlarm', id: 'FIRE_ALARM' }] },
  { id: 'stuck-zone-sensor', name: 'Stuck space sensor (Z102)', description: 'The Office South space sensor sticks for 3 hours: the VAV box controls to the stuck reading while the real space temperature follows the solar load.',
    steps: [{ atS: 0, action: 'fault', fault: { target: 'Z102_Temp', type: 'stuck', params: {}, durationS: 10800 } }] },
  { id: 'network-flap', name: 'Network flap', description: 'Two minutes of 10 s up / 5 s down with 300 ms latency: Modbus and OPC UA connections drop and reconnect.',
    steps: [
      { atS: 0, action: 'fault', fault: { target: 'device', type: 'flap', params: { upS: 10, downS: 5 }, durationS: 120 } },
      { atS: 0, action: 'fault', fault: { target: 'device', type: 'latency', params: { ms: 300, jitterMs: 100 }, durationS: 120 } }
    ] }
];

const SETTINGS = {
  /* Modbus */
  wordOrder: 'highFirst', unitIdPolicy: 'any', unitId: 1, maxConnections: 16, idleTimeoutS: 0, unmapped: 'range',
  /* OPC UA */
  enterprise: 'ACME', site: 'COLUMBUS-B1', security: 'none', allowAnonymous: true, username: '', password: '', alternateHostnames: '',
  /* building */
  utcOffsetH: -5, clockStart: '', weatherOffsetF: 0, weatherVariability: 1, optimalStart: true, overrideMin: 120,
  chillerLockoutF: 50, boilerLockoutF: 65, econHighLimitF: 65, filterLoadingPerDay: 0.02, filterAlarmInWC: 1.0,
  zoneAlarmDevF: 4, zoneAlarmDelayMin: 10, autoFaults: true, equipmentMtbfDays: 20
};

const base = {
  title: 'ACME Columbus, Building 1 (office + light assembly)',
  description: 'A two-floor, 38,000 ft² office and light-assembly building on one building automation controller: two VAV air handlers, eight VAV zones with reheat, a water-cooled chiller with cooling tower, a hot water boiler, nine lighting zones and electric, water and gas meters. Occupancy schedule with optimal start, weather by date (Columbus, Ohio normals), zone, filter and equipment alarms. Modbus TCP (unit 1, 32-bit values high word first) and OPC UA (None, anonymous).',
  device: {
    name: 'ACME-CMH-B1-BAS01',
    description: 'ACME Columbus Building 1: building automation controller',
    identity: { vendor: 'ACME Controls', model: 'BAS-4800 supervisory controller', serial: 'BAS48-2612-01177', firmware: '3.8.2', project: 'ACME_CMH_B1_HVAC_r7', manufacturerName: 'ACME Controls', softwareVersion: '3.8.2', applicationUri: 'urn:acme:columbus:b1:bas01', productUri: 'urn:acme:bas-4800' },
    updateMs: 1000,
    timeFactor: 1,
    seed: '20261202',
    run: 'run'
  },
  model: { initial: 'Unoccupied', states: { Occupied: {}, Unoccupied: {}, Warmup: {}, Cooldown: {}, Stopped: {} } },
  groups: [],
  tags,
  alarms,
  scenarios,
  randomFaults: [
    { target: 'Z203_Temp', type: 'spike', params: { probability: 0.05, magnitude: 6 }, mtbfS: 43200, durationS: { min: 30, max: 120 }, enabled: true },
    { target: 'device', type: 'commLoss', params: {}, mtbfS: 86400, durationS: { min: 10, max: 60 }, enabled: false }
  ],
  settings: SETTINGS
};

const presets = {
  'acme-columbus-b1': { ...base },
  'acme-columbus-b1-july': { ...base, title: base.title + ' — July design week', description: 'The building on a July Monday at 05:00 (plant clock fixed at load): hot, humid afternoons, the chiller and tower working, economizer only early morning. ' + base.description, settings: { ...SETTINGS, clockStart: '2026-07-13T05:00' } },
  'acme-columbus-b1-january': { ...base, title: base.title + ' — January design week', description: 'The building on a January Monday at 05:00 (plant clock fixed at load): morning warmup, the boiler and reheat working, the chiller locked out. ' + base.description, settings: { ...SETTINGS, clockStart: '2027-01-11T05:00' } }
};

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop())) {
  fs.mkdirSync(new URL('../presets/', import.meta.url), { recursive: true });
  for (const [id, p] of Object.entries(presets)) {
    fs.writeFileSync(new URL(`../presets/${id}.json`, import.meta.url), JSON.stringify(p, null, 2) + '\n');
    console.log(`presets/${id}.json: ${tags.length} tags, ${alarms.length} catalog alarms, ${scenarios.length} scenarios`);
  }
}
