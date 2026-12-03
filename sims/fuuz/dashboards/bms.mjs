/*
 * bms.mjs: dashboard layout for the building management system simulator (apps/bms-building), appended to DEVICES in
 * devices.mjs. The device is a modbusTCP read of the README's register blocks (tools/fuuz-wire-bms.mjs); every 32-bit
 * value is high word first, so each float derive carries order 'abcd'.
 */
import { SITE_FLOW, BMS_SITE, sitePayload } from './bms-site.mjs';
const G = 'plant-sim-gateway';
const GREEN = '#2e7d32', AMBER = '#ed6c02', RED = '#d32f2f', BLUE = '#0288d1', GREY = '#757575', PURPLE = '#3949ab', TEAL = '#00897b';

export const BLD_MODE = { 0: ['Unoccupied', GREY], 1: ['Occupied', GREEN], 2: ['Warmup', AMBER], 3: ['Cooldown', BLUE], 4: ['Stopped', GREY], 5: ['Fire shutdown', RED] };
const AHU_MODE = { 0: ['Off', GREY], 1: ['Occupied', GREEN], 2: ['Night cycle', PURPLE], 3: ['Warmup', AMBER], 4: ['Cooldown', BLUE], 5: ['Shutdown', RED] };
const CH_STATE = { 0: ['Off', GREY], 1: ['Starting', BLUE], 2: ['Running', GREEN], 3: ['Tripped', RED], 4: ['OAT lockout', GREY] };
const BLR_STATE = { 0: ['Off', GREY], 1: ['Purge', BLUE], 2: ['Firing', GREEN], 3: ['Lockout', RED], 4: ['OAT lockout', GREY] };
const ZONE_MODE = { 0: ['No air', GREY], 1: ['Deadband', GREEN], 2: ['Cooling', BLUE], 3: ['Heating', AMBER] };
/* the controller's alarm codes (apps/bms-building README "Alarms") */
export const BMS_ALARM_TEXT = {
  901: 'Fire alarm: air handlers shut down', 111: 'AHU-1 supply fan failure', 112: 'AHU-2 supply fan failure', 121: 'AHU-1 freeze stat tripped',
  122: 'AHU-2 freeze stat tripped', 131: 'AHU-1 filter dirty', 132: 'AHU-2 filter dirty', 401: 'Chiller-1 trip', 402: 'CHWP-1 pump failure',
  403: 'Cooling tower fan VFD fault', 411: 'Boiler-1 flame failure lockout',
  ...Object.fromEntries(['Z101 Office North', 'Z102 Office South', 'Z103 Office Core', 'Z104 Conference', 'Z201 Assembly East', 'Z202 Assembly West', 'Z203 QA Lab', 'Z204 Break Room']
    .flatMap((z, i) => [[1101 + i, z + ' high temperature'], [1201 + i, z + ' low temperature'], [1301 + i, z + ' CO2 high']]))
};
const BMS_ALARM = { 0: ['No alarm', GREEN], ...Object.fromEntries(Object.entries(BMS_ALARM_TEXT).map(([k, v]) => [k, [v, +k === 901 || (+k >= 100 && +k < 500) ? RED : AMBER]])) };

const F = (key, i) => ({ key, i, float: true, order: 'abcd' });
const W = (key, i) => ({ key, i });
const ZONES = [['z101', 'Z101 Office North'], ['z102', 'Z102 Office South'], ['z103', 'Z103 Office Core'], ['z104', 'Z104 Conference'],
  ['z201', 'Z201 Assembly East'], ['z202', 'Z202 Assembly West'], ['z203', 'Z203 QA Lab'], ['z204', 'Z204 Break Room']];
const zoneDerive = list => list.flatMap(([z], k) => [F(z + 'Temp', 20 * k), F(z + 'HeatSP', 20 * k + 2), F(z + 'CoolSP', 20 * k + 4), F(z + 'Cfm', 20 * k + 6), F(z + 'Co2', 20 * k + 16), W(z + 'People', 20 * k + 18), W(z + 'Mode', 20 * k + 19)]);
const ahuDerive = p => [W(p + 'Mode', 0), W(p + 'FanState', 1), F(p + 'Sat', 2), F(p + 'Rat', 4), F(p + 'Mat', 6), F(p + 'SatSp', 8), F(p + 'Fan', 10), F(p + 'FanKw', 12),
  F(p + 'Static', 14), F(p + 'Filter', 16), F(p + 'Oa', 18), F(p + 'Cool', 22), F(p + 'Heat', 24), F(p + 'Cfm', 26), F(p + 'Tons', 30)];
const ahuSubs = (p, n) => ({
  [p + 'Mode']: { label: `AHU-${n} mode`, map: AHU_MODE }, [p + 'FanState']: { label: `AHU-${n} supply fan`, map: { 0: ['Off', GREY], 1: ['Starting', BLUE], 2: ['Running', GREEN], 3: ['Failed', RED] } },
  [p + 'Sat']: { label: `AHU-${n} supply air`, unit: '°F', dp: 1 }, [p + 'Rat']: { label: `AHU-${n} return air`, unit: '°F', dp: 1 }, [p + 'Mat']: { label: `AHU-${n} mixed air`, unit: '°F', dp: 1 },
  [p + 'SatSp']: { label: `AHU-${n} supply air setpoint`, unit: '°F', dp: 1 }, [p + 'Fan']: { label: `AHU-${n} fan speed`, unit: '%', dp: 0 }, [p + 'FanKw']: { label: `AHU-${n} fan power`, unit: 'kW', dp: 1 },
  [p + 'Static']: { label: `AHU-${n} duct static`, unit: 'inWC', dp: 2 }, [p + 'Filter']: { label: `AHU-${n} filter dP`, unit: 'inWC', dp: 2 }, [p + 'Oa']: { label: `AHU-${n} outside air damper`, unit: '%', dp: 0 },
  [p + 'Cool']: { label: `AHU-${n} cooling valve`, unit: '%', dp: 0 }, [p + 'Heat']: { label: `AHU-${n} heating valve`, unit: '%', dp: 0 }, [p + 'Cfm']: { label: `AHU-${n} supply airflow`, unit: 'cfm', dp: 0 },
  [p + 'Tons']: { label: `AHU-${n} cooling coil load`, unit: 'tons', dp: 1 }
});
const zoneSubs = Object.fromEntries(ZONES.flatMap(([z, name]) => [
  [z + 'Temp', { label: name, unit: '°F', dp: 1 }], [z + 'HeatSP', { label: name + ' heating setpoint', unit: '°F', dp: 1 }], [z + 'CoolSP', { label: name + ' cooling setpoint', unit: '°F', dp: 1 }],
  [z + 'Cfm', { label: name + ' airflow', unit: 'cfm', dp: 0 }], [z + 'Co2', { label: name + ' CO2', unit: 'ppm', dp: 0 }], [z + 'People', { label: name + ' people' }], [z + 'Mode', { label: name + ' VAV', map: ZONE_MODE }]
]));
const ahuGauges = (p, n) => [
  { type: 'state', key: p + 'Mode', label: `AHU-${n}`, map: AHU_MODE },
  { type: 'gauge', key: p + 'Sat', label: `AHU-${n} supply air`, unit: '°F', min: 40, max: 100, dp: 1, bands: [[40, BLUE], [52, TEAL], [60, AMBER], [80, RED]] },
  { type: 'gauge', key: p + 'Fan', label: `AHU-${n} fan speed`, unit: '%', min: 0, max: 100, dp: 0, bands: [[0, GREY], [25, TEAL], [90, AMBER]] },
  { type: 'gauge', key: p + 'Filter', label: `AHU-${n} filter dP`, unit: 'inWC', min: 0, max: 1.5, dp: 2, bands: [[0, TEAL], [0.8, AMBER], [1.0, RED]] }
];
const ITEMS = [
  ['Building/Mode', 'bldMode'], ['Building/Active alarm', 'alarmCode'], ['Building/Alarm count', 'alarmCount'], ['Building/Average zone temperature', 'avgTemp'], ['Building/People', 'people'], ['Building/Occupied zones', 'occZones'],
  ['Weather/Outside air', 'oat'], ['Weather/Relative humidity', 'rh'], ['Weather/Wet bulb', 'wetBulb'], ['Weather/Solar', 'solar'],
  ...[['ahu1', 1], ['ahu2', 2]].flatMap(([p, n]) => [['Mode', 'Mode'], ['Supply fan', 'FanState'], ['Supply air', 'Sat'], ['Supply air setpoint', 'SatSp'], ['Return air', 'Rat'], ['Mixed air', 'Mat'], ['Fan speed', 'Fan'], ['Fan power', 'FanKw'],
    ['Duct static', 'Static'], ['Filter dP', 'Filter'], ['Outside air damper', 'Oa'], ['Cooling valve', 'Cool'], ['Heating valve', 'Heat'], ['Supply airflow', 'Cfm'], ['Cooling coil load', 'Tons']].map(([l, k]) => [`AHU-${n}/${l}`, p + k])),
  ...ZONES.flatMap(([z, name]) => [['Space temperature', 'Temp'], ['Heating setpoint', 'HeatSP'], ['Cooling setpoint', 'CoolSP'], ['Airflow', 'Cfm'], ['CO2', 'Co2'], ['People', 'People'], ['VAV mode', 'Mode']].map(([l, k]) => [`Zones/${name}/${l}`, z + k])),
  ['Central plant/Chiller-1/State', 'chState'], ['Central plant/Chiller-1/CHWS', 'chws'], ['Central plant/Chiller-1/CHWR', 'chwr'], ['Central plant/Chiller-1/Load', 'tons'], ['Central plant/Chiller-1/Power', 'chKw'], ['Central plant/Chiller-1/kW per ton', 'kwpt'],
  ['Central plant/Cooling tower/CWS', 'cws'], ['Central plant/Cooling tower/Fan speed', 'ctFan'], ['Central plant/Boiler-1/State', 'blrState'], ['Central plant/Boiler-1/HWS', 'hws'], ['Central plant/Boiler-1/HWS reset setpoint', 'hwsSp'],
  ['Central plant/Boiler-1/Firing rate', 'fire'], ['Central plant/Boiler-1/Gas', 'gasCfh'],
  ['Metering/Electric demand', 'kw'], ['Metering/Energy', 'kwh'], ['Metering/15-min demand', 'demand'], ['Metering/Peak demand today', 'peak'], ['Metering/Power factor', 'pf'], ['Metering/HVAC', 'hvacKw'],
  ['Metering/Lighting', 'lightKw'], ['Metering/Plug and process', 'plugKw'], ['Metering/Energy today', 'kwhToday'], ['Metering/Domestic water', 'waterGpm'], ['Metering/Gas', 'gasMeterCfh'], ['Metering/Gas today', 'thermsToday']
].map(([p, key]) => ({ path: p, key }));

export const BMS = {
  package: 'simsBms', module: 'simsBms', screenId: 'plantSimBuildingManagementDashboard', menuIcon: 'building', device: 'simsBmsModbus', gateway: G,
  driverType: 'modbus', driver: 'modbusTCP', subType: 'modbusValues',
  screen: 'Plant Sim Building Management Dashboard', route: 'Building Management Dashboard', icon: 'plc',
  title: 'ACME Columbus · Building 1 BMS', subtitle: 'Building automation controller on Modbus TCP · air handlers, VAV zones, chiller, tower, boiler, lighting and metering',
  chips: ['Modbus TCP', 'modbusTCP', 'Unit 1', '11 blocks', 'ABCD floats', 'NWS + Google News + OSM'],
  /* the Site section: fetched in the cloud through HTTP connections (bms-site.mjs) */
  site: { flow: SITE_FLOW, payload: sitePayload(), everyS: 600, name: BMS_SITE.name, news: BMS_SITE.news },
  flows: [SITE_FLOW],
  subs: {
    BLD: { label: 'Building block', note: 'Input 0+46' }, AHU1: { label: 'AHU-1 block', note: 'Input 100+42' }, AHU2: { label: 'AHU-2 block', note: 'Input 150+42' },
    ZONES1: { label: 'Zones Z101-Z104', note: 'Input 200+80' }, ZONES2: { label: 'Zones Z201-Z204', note: 'Input 280+80' }, PLANT: { label: 'Central plant block', note: 'Input 400+60' },
    LIGHT: { label: 'Lighting block', note: 'Input 500+36' }, METER: { label: 'Metering block', note: 'Input 600+36' }, STATUS: { label: 'Status bits', note: 'Discrete 0+39' },
    SP: { label: 'Setpoints and schedule', note: 'Holding 0+41' }, CMD: { label: 'Commands and overrides', note: 'Coil 0+29' },
    bldMode: { label: 'Building mode', map: BLD_MODE }, alarmCount: { label: 'Active alarms' }, alarmCode: { label: 'Active alarm', map: BMS_ALARM },
    oat: { label: 'Outside air', unit: '°F', dp: 1 }, rh: { label: 'Outside RH', unit: '%', dp: 0 }, wetBulb: { label: 'Wet bulb', unit: '°F', dp: 1 }, solar: { label: 'Solar', unit: 'W/m²', dp: 0 },
    avgTemp: { label: 'Average zone temperature', unit: '°F', dp: 1 }, occZones: { label: 'Occupied zones' }, people: { label: 'People in the building' },
    ...ahuSubs('ahu1', 1), ...ahuSubs('ahu2', 2), ...zoneSubs,
    chState: { label: 'Chiller-1', map: CH_STATE }, blrState: { label: 'Boiler-1', map: BLR_STATE }, chws: { label: 'Chilled water supply', unit: '°F', dp: 1 }, chwr: { label: 'Chilled water return', unit: '°F', dp: 1 },
    tons: { label: 'Chiller load', unit: 'tons', dp: 1 }, chKw: { label: 'Chiller power', unit: 'kW', dp: 1 }, kwpt: { label: 'Chiller efficiency', unit: 'kW/ton', dp: 2 },
    cws: { label: 'Condenser water supply', unit: '°F', dp: 1 }, ctFan: { label: 'Tower fan speed', unit: '%', dp: 0 }, hws: { label: 'Hot water supply', unit: '°F', dp: 1 },
    hwsSp: { label: 'Hot water reset setpoint', unit: '°F', dp: 1 }, fire: { label: 'Boiler firing rate', unit: '%', dp: 0 }, gasCfh: { label: 'Boiler gas', unit: 'cfh', dp: 0 },
    kw: { label: 'Electric demand', unit: 'kW', dp: 1 }, kwh: { label: 'Main meter energy', unit: 'kWh' }, demand: { label: '15-minute demand', unit: 'kW', dp: 1 }, peak: { label: 'Peak demand today', unit: 'kW', dp: 1 },
    pf: { label: 'Power factor', dp: 3 }, hvacKw: { label: 'HVAC demand', unit: 'kW', dp: 1 }, lightKw: { label: 'Lighting demand', unit: 'kW', dp: 1 }, plugKw: { label: 'Plug and process demand', unit: 'kW', dp: 1 },
    kwhToday: { label: 'Energy today', unit: 'kWh', dp: 0 }, waterGpm: { label: 'Domestic water', unit: 'gpm', dp: 1 }, gasMeterCfh: { label: 'Gas meter', unit: 'cfh', dp: 0 }, thermsToday: { label: 'Gas today', unit: 'therm', dp: 1 }
  },
  derive: {
    BLD: [W('bldMode', 0), W('alarmCount', 1), W('alarmCode', 2), F('oat', 4), F('rh', 6), F('wetBulb', 8), F('solar', 10), F('avgTemp', 12), W('occZones', 14), W('people', 15)],
    AHU1: ahuDerive('ahu1'), AHU2: ahuDerive('ahu2'),
    ZONES1: zoneDerive(ZONES.slice(0, 4)), ZONES2: zoneDerive(ZONES.slice(4)),
    PLANT: [W('chState', 0), W('blrState', 1), F('chws', 2), F('chwr', 4), F('tons', 6), F('chKw', 10), F('kwpt', 12), F('cws', 20), F('ctFan', 24), F('hws', 30), F('hwsSp', 34), F('fire', 36), F('gasCfh', 38)],
    METER: [F('kw', 0), { key: 'kwh', i: 2, u32: true, order: 'abcd' }, F('demand', 4), F('peak', 6), F('pf', 8), F('hvacKw', 14), F('lightKw', 16), F('plugKw', 18), F('kwhToday', 20), F('waterGpm', 22), F('gasMeterCfh', 30), F('thermsToday', 34)]
  },
  sections: [
    { title: 'Site: ' + BMS_SITE.name + ', ' + BMS_SITE.address, cols: 'g4', widgets: [
      { type: 'sitemap', label: 'Location', subtitle: 'OpenStreetMap' },
      { type: 'siteweather', label: 'Weather now', subtitle: 'US National Weather Service' },
      { type: 'siteforecast', label: 'Forecast', subtitle: 'NWS 7-day' },
      { type: 'sitenews', label: 'News', subtitle: 'Google News' } ] },
    { title: 'Building and weather', cols: 'g4', widgets: [
      { type: 'state', key: 'bldMode', label: 'Building mode', map: BLD_MODE },
      { type: 'gauge', key: 'oat', label: 'Outside air', unit: '°F', min: -10, max: 110, dp: 1, bands: [[-10, BLUE], [32, TEAL], [85, AMBER], [95, RED]] },
      { type: 'kpi', key: 'avgTemp', label: 'Average zone temperature', unit: '°F', dp: 1 },
      { type: 'state', key: 'alarmCode', label: 'Active alarm', map: BMS_ALARM } ] },
    { title: 'AHU-1 offices', cols: 'g4', widgets: ahuGauges('ahu1', 1) },
    { title: 'AHU-2 assembly', cols: 'g4', widgets: ahuGauges('ahu2', 2) },
    { title: 'Zones, floor 2 (AHU-1)', cols: 'g4', widgets: ZONES.slice(0, 4).map(([z, name]) => ({ type: 'gauge', key: z + 'Temp', label: name, unit: '°F', min: 55, max: 90, dp: 1, bands: [[55, BLUE], [68, TEAL], [76, AMBER], [80, RED]] })) },
    { title: 'Zones, floor 1 (AHU-2)', cols: 'g4', widgets: ZONES.slice(4).map(([z, name]) => ({ type: 'gauge', key: z + 'Temp', label: name, unit: '°F', min: 55, max: 90, dp: 1, bands: [[55, BLUE], [68, TEAL], [76, AMBER], [80, RED]] })) },
    { title: 'Central plant', cols: 'g4', widgets: [
      { type: 'state', key: 'chState', label: 'Chiller-1', map: CH_STATE },
      { type: 'gauge', key: 'chws', label: 'Chilled water supply', unit: '°F', min: 36, max: 70, dp: 1, bands: [[36, BLUE], [40, TEAL], [48, AMBER], [55, RED]] },
      { type: 'progress', key: 'tons', label: 'Chiller load', unit: 'tons', min: 0, max: 150, dp: 1, caption: '150-ton water-cooled' },
      { type: 'gauge', key: 'cws', label: 'Condenser water supply', unit: '°F', min: 40, max: 105, dp: 1, bands: [[55, BLUE], [65, TEAL], [90, AMBER], [95, RED]] },
      { type: 'state', key: 'blrState', label: 'Boiler-1', map: BLR_STATE },
      { type: 'gauge', key: 'hws', label: 'Hot water supply', unit: '°F', min: 60, max: 200, dp: 1, bands: [[60, GREY], [120, TEAL], [190, AMBER]] },
      { type: 'progress', key: 'fire', label: 'Boiler firing rate', unit: '%', min: 0, max: 100, dp: 0 },
      { type: 'kpi', key: 'kwpt', label: 'Chiller efficiency', unit: 'kW/ton', dp: 2 } ] },
    { title: 'Energy and water', cols: 'g4', widgets: [
      { type: 'gauge', key: 'kw', label: 'Electric demand', unit: 'kW', min: 0, max: 400, dp: 0, bands: [[0, TEAL], [250, AMBER], [320, RED]] },
      { type: 'kpi', key: 'peak', label: 'Peak demand today', unit: 'kW', dp: 0 },
      { type: 'counter', key: 'kwhToday', label: 'Energy today', unit: 'kWh' },
      { type: 'kpi', key: 'thermsToday', label: 'Gas today', unit: 'therm', dp: 1 } ] },
    { title: 'Status', cols: 'g1', widgets: [
      { type: 'bits', key: 'STATUS', label: 'Status bits (DI 0-16)', names: ['BLD_Occupied', 'BLD_AlarmActive', 'BLD_FireAlarm', 'AHU1_FanStatus', 'AHU2_FanStatus', 'AHU1_Economizer', 'AHU2_Economizer', 'AHU1_FilterDirty', 'AHU2_FilterDirty', 'AHU1_FreezeStat', 'AHU2_FreezeStat', 'CH1_Running', 'CHWP1_Running', 'CWP1_Running', 'CT1_FanRunning', 'BLR1_Firing', 'HWP1_Running'], alarm: ['BLD_AlarmActive', 'BLD_FireAlarm', 'AHU1_FilterDirty', 'AHU2_FilterDirty', 'AHU1_FreezeStat', 'AHU2_FreezeStat'] } ] },
    { title: 'Trends', cols: 'g2', widgets: [
      { type: 'trend', label: 'Weather and zones', unit: '°F', series: [{ key: 'oat', label: 'Outside' }, { key: 'avgTemp', label: 'Zones avg' }, { key: 'z102Temp', label: 'Office South' }] },
      { type: 'trend', label: 'Supply air', unit: '°F', series: [{ key: 'ahu1Sat', label: 'AHU-1' }, { key: 'ahu2Sat', label: 'AHU-2' }, { key: 'chws', label: 'CHWS' }] },
      { type: 'trend', label: 'Electric demand', unit: 'kW', series: [{ key: 'kw', label: 'Total' }, { key: 'hvacKw', label: 'HVAC' }, { key: 'chKw', label: 'Chiller' }] },
      { type: 'trend', label: 'Filters', unit: 'inWC', series: [{ key: 'ahu1Filter', label: 'AHU-1' }, { key: 'ahu2Filter', label: 'AHU-2' }] } ] },
    { title: 'Data tree', cols: 'g1', widgets: [{ type: 'tree', label: 'Controller point map', subtitle: 'Decoded values by equipment', source: 'items', items: ITEMS }] }
  ]
};
