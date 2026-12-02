/*
 * factories.mjs: dashboard layouts for the four factory simulators (aerospace, cheese, distillery, auto plant).
 * Same shape as devices.mjs (which appends these to DEVICES); kept apart so the factory layouts and the
 * equipment layouts can change without touching each other.
 */
const G = 'plant-sim-gateway';
const GREEN = '#2e7d32', AMBER = '#ed6c02', RED = '#d32f2f', BLUE = '#0288d1', GREY = '#757575', PURPLE = '#3949ab', TEAL = '#00897b';

/* ── auto OEM plant (MQTT: UNS JSON + Sparkplug B) ─────────────────────────────────────────────── */
const AUTO_STATE = { 0: ['Idle', GREY], 1: ['Running', GREEN], 2: ['Starved', AMBER], 3: ['Blocked', AMBER], 4: ['Fault', RED], 5: ['Andon stop', RED], 6: ['Changeover', BLUE], 7: ['Break', GREY] };
const U = m => 'uns:' + m;   /* a UNS topic under acme/spartanburg */
const AUTO = {
  package: 'simsAutoPlant', module: 'simsAutoPlant', screenId: 'plantSimAutoAssemblyPlantDashboard', menuIcon: 'car', device: 'simsAutoPlantMqtt', gateway: G,
  driverType: 'mqtt', driver: 'mqttClient', subType: 'mqttTopics', kind: 'mqtt',
  screen: 'Plant Sim Auto Assembly Plant Dashboard', route: 'Auto Assembly Plant Dashboard', icon: 'mqtt',
  title: 'ACME Motors Spartanburg · Vehicle Assembly', subtitle: 'MQTT broker · press, body-in-white, paint, general assembly, end-of-line test and OEE as UNS JSON and Sparkplug B',
  chips: ['MQTT', 'mqttClient', 'UNS', 'Sparkplug B', '6 edge nodes'],
  uns: { key: 'uns', prefix: 'acme/spartanburg' }, sparkplug: { key: 'sparkplug' },
  subs: {
    uns: { label: 'UNS acme/spartanburg/#', note: 'JSON, every metric of every shop, retained' },
    sparkplug: { label: 'Sparkplug B spBv1.0/ACME-Spartanburg/#', note: 'protobuf, one edge node per shop' }
  },
  sections: [
    { title: 'General assembly', cols: 'g4', widgets: [
      { type: 'state', key: U('assembly/ga-line/State'), label: 'GA line', map: AUTO_STATE },
      { type: 'gauge', key: U('assembly/ga-line/JPH'), label: 'Jobs per hour', unit: 'JPH', min: 0, max: 70, dp: 1, bands: [[0, RED], [45, AMBER], [52, TEAL]] },
      { type: 'kpi', key: U('assembly/ga-line/TaktTime'), label: 'Takt time', unit: 's', dp: 1 },
      { type: 'text', key: U('assembly/ga-line/Station1/VIN'), label: 'VIN at station 1' } ] },
    { title: 'Andon and shift', cols: 'g4', widgets: [
      { type: 'kpi', key: U('assembly/andon/ActiveCount'), label: 'Open andon pulls' },
      { type: 'text', key: U('assembly/andon/Latest/Station'), label: 'Latest andon station' },
      { type: 'text', key: U('assembly/andon/Latest/Reason'), label: 'Latest andon reason' },
      { type: 'counter', key: U('plant/shift/Actual'), label: 'Vehicles this shift', unit: 'veh' } ] },
    { title: 'Press, body and paint', cols: 'g4', widgets: [
      { type: 'gauge', key: U('press/press-line-1/SPM'), label: 'Press line 1', unit: 'SPM', min: 0, max: 18, dp: 1, bands: [[0, AMBER], [10, TEAL]] },
      { type: 'text', key: U('press/press-line-1/Die/Id'), label: 'Die in press line 1' },
      { type: 'kpi', key: U('body/biw-line/WeldsPerHour'), label: 'BIW spot welds', unit: '/h' },
      { type: 'gauge', key: U('paint/ecoat-oven/Temperature'), label: 'E-coat oven', unit: '°C', min: 150, max: 200, dp: 1, bands: [[150, RED], [170, TEAL], [190, AMBER]] } ] },
    { title: 'Paint booth, quality and OEE', cols: 'g4', widgets: [
      { type: 'gauge', key: U('paint/booth-base/Temperature'), label: 'Base booth temperature', unit: '°C', min: 18, max: 28, dp: 2, bands: [[18, RED], [21.5, TEAL], [24.5, RED]] },
      { type: 'gauge', key: U('paint/booth-base/Humidity'), label: 'Base booth humidity', unit: '%RH', min: 40, max: 80, dp: 1, bands: [[40, RED], [52, TEAL], [72, RED]] },
      { type: 'gauge', key: U('eol/summary/FTT'), label: 'End-of-line FTT', unit: '%', min: 70, max: 100, dp: 1, bands: [[70, RED], [90, TEAL]] },
      { type: 'gauge', key: U('plant/oee/Plant/OEE'), label: 'Plant OEE', unit: '%', min: 0, max: 100, dp: 1, bands: [[0, RED], [60, AMBER], [75, TEAL]] } ] },
    { title: 'Alarms', cols: 'g1', widgets: [{ type: 'text', key: U('plant/alarms/Latest/Text'), label: 'Latest active alarm' }] },
    { title: 'Trends', cols: 'g2', widgets: [
      { type: 'trend', label: 'GA output', series: [{ key: U('assembly/ga-line/JPH'), label: 'JPH' }, { key: U('assembly/andon/ActiveCount'), label: 'Open andons', step: true }] },
      { type: 'trend', label: 'Quality and OEE', unit: '%', series: [{ key: U('eol/summary/FTT'), label: 'EOL FTT' }, { key: U('plant/oee/Plant/OEE'), label: 'Plant OEE' }] },
      { type: 'trend', label: 'Base booth climate', series: [{ key: U('paint/booth-base/Temperature'), label: 'Temp °C' }, { key: U('paint/booth-base/Humidity'), label: 'RH %' }] },
      { type: 'trend', label: 'Press line 1', unit: 'SPM', series: [{ key: U('press/press-line-1/SPM'), label: 'SPM' }] } ] },
    { title: 'Sparkplug B', cols: 'g2', widgets: [
      { type: 'sparkplug', label: 'Messages by type', by: 'type' },
      { type: 'sparkplug', label: 'Messages by edge node / device', by: 'node' } ] },
    { title: 'Unified Namespace', cols: 'g1', widgets: [{ type: 'uns', label: 'Devices (latest values)', max: 8 }] },
    { title: 'Data tree', cols: 'g1', widgets: [{ type: 'tree', label: 'Unified Namespace', subtitle: 'acme / spartanburg: area / device / metric', source: 'uns' }] }
  ]
};

/* ── aerospace aerostructures plant (OPC UA) ──────────────────────────────────────────────────── */
const CURE_PHASE = { 0: ['Idle', GREY], 1: ['Loading', BLUE], 2: ['Leak check', BLUE], 3: ['Rebag', AMBER], 4: ['Pressurize', TEAL], 5: ['Ramp 1', AMBER], 6: ['Intermediate hold', TEAL],
  7: ['Ramp 2', AMBER], 8: ['Cure dwell', GREEN], 9: ['Cooldown', BLUE], 10: ['Vent', BLUE], 11: ['Unload', BLUE] };
const PROG_STATE = { 0: ['Initializing', BLUE], 1: ['Running', GREEN], 2: ['Ended', TEAL], 3: ['Interrupted', AMBER], 4: ['Aborted', RED] };
const AEROSPACE = {
  package: 'simsAerospace', module: 'simsAerospace', screenId: 'plantSimAerospacePlantDashboard', menuIcon: 'plane', device: 'simsAerospaceOpcua', gateway: G,
  driverType: 'opcua', driver: 'opcuaClient', subType: 'nodeValues',
  screen: 'Plant Sim Aerospace Plant Dashboard', route: 'Aerospace Plant Dashboard', icon: 'opcua',
  title: 'ACME Aerostructures Wichita · Composite Aerostructures', subtitle: 'OPC UA server · cleanroom layup, autoclave cure, 5-axis trim, NDT, CMM, assembly jigs and serialized traceability (AS9100)',
  chips: ['OPC UA', 'opcuaClient', 'AS9100', 'OPC 40501 vocabulary', '18 nodes'],
  subs: {
    cr_temp: { label: 'Cleanroom temperature', unit: '°C', dp: 2 }, afp_ply_count: { label: 'AFP ply count', unit: 'plies' },
    ac1_phase: { label: 'Autoclave 1 phase', map: CURE_PHASE }, ac1_phase_text: { label: 'Autoclave 1 phase text' }, ac1_lag_tc: { label: 'Autoclave 1 lagging TC', unit: '°C', dp: 1 },
    ac1_load_id: { label: 'Autoclave 1 cure load' }, cnc1_program_state: { label: 'CNC01 program state', map: PROG_STATE }, cnc1_spindle_load: { label: 'CNC01 spindle load', unit: '%', dp: 1 },
    cnc1_parts_produced: { label: 'CNC01 parts produced' }, ut1_indications: { label: 'UT C-scan indications' }, cmm_kc_cpk: { label: 'KC-07 Cpk', dp: 2 },
    jig1_fasteners: { label: 'Jig 1 fasteners installed' }, work_order: { label: 'Work order' }, serial_started: { label: 'Last serial started' },
    ncr_open: { label: 'Open NCRs' }, fpy: { label: 'First-pass yield', unit: '%', dp: 1 }, alarm_code: { label: 'Active alarm code' }, alarm_text: { label: 'Active alarm' }
  },
  sections: [
    { title: 'Autoclave 1 cure', cols: 'g4', widgets: [
      { type: 'state', key: 'ac1_phase', label: 'Cure phase', map: CURE_PHASE },
      { type: 'gauge', key: 'ac1_lag_tc', label: 'Lagging thermocouple', unit: '°C', min: 0, max: 200, dp: 1, bands: [[0, BLUE], [170, TEAL], [186, RED]] },
      { type: 'text', key: 'ac1_load_id', label: 'Cure load' },
      { type: 'gauge', key: 'cr_temp', label: 'Layup cleanroom', unit: '°C', min: 15, max: 27, dp: 2, bands: [[15, RED], [18, TEAL], [24, RED]] } ] },
    { title: 'Layup and 5-axis machining', cols: 'g4', widgets: [
      { type: 'progress', key: 'afp_ply_count', label: 'AFP ply count', unit: 'plies', min: 0, max: 32, dp: 0 },
      { type: 'state', key: 'cnc1_program_state', label: 'CNC01 program', map: PROG_STATE },
      { type: 'gauge', key: 'cnc1_spindle_load', label: 'CNC01 spindle load', unit: '%', min: 0, max: 120, dp: 1, bands: [[0, TEAL], [80, AMBER], [90, RED]] },
      { type: 'counter', key: 'cnc1_parts_produced', label: 'CNC01 parts produced' } ] },
    { title: 'Quality and assembly', cols: 'g4', widgets: [
      { type: 'gauge', key: 'cmm_kc_cpk', label: 'KC-07 trim edge Cpk', min: 0, max: 2.5, dp: 2, bands: [[0, RED], [1.33, AMBER], [1.67, TEAL]] },
      { type: 'kpi', key: 'ut1_indications', label: 'UT C-scan indications' },
      { type: 'progress', key: 'jig1_fasteners', label: 'Jig 1 fasteners', min: 0, max: 380, dp: 0 },
      { type: 'gauge', key: 'fpy', label: 'First-pass yield', unit: '%', min: 50, max: 100, dp: 1, bands: [[50, RED], [85, AMBER], [95, TEAL]] } ] },
    { title: 'Traceability (AS9100)', cols: 'g4', widgets: [
      { type: 'text', key: 'work_order', label: 'Work order' },
      { type: 'text', key: 'serial_started', label: 'Last serial released' },
      { type: 'kpi', key: 'ncr_open', label: 'Open NCRs' },
      { type: 'text', key: 'alarm_text', label: 'Active alarm' } ] },
    { title: 'Trends', cols: 'g2', widgets: [
      { type: 'trend', label: 'Autoclave 1 lagging TC', unit: '°C', series: [{ key: 'ac1_lag_tc', label: 'Lag TC' }] },
      { type: 'trend', label: 'CNC01 spindle load', unit: '%', series: [{ key: 'cnc1_spindle_load', label: 'Load' }] },
      { type: 'trend', label: 'Quality', series: [{ key: 'fpy', label: 'FPY %' }, { key: 'ncr_open', label: 'Open NCRs', step: true }] },
      { type: 'trend', label: 'Cleanroom', unit: '°C', series: [{ key: 'cr_temp', label: 'Temperature' }] } ] },
    { title: 'Data tree', cols: 'g1', widgets: [{ type: 'tree', label: 'OPC UA namespace (ISA-95)', subtitle: 'Enterprise ACME / site Wichita: area / line / unit / node', source: 'subs', sep: '/' }] }
  ]
};

/* ── bourbon distillery (Modbus TCP, AutomationDirect Productivity-style PLC; 32-bit values low word first) ── */
const COOK_STATE = { 0: ['Idle', GREY], 1: ['Filling', BLUE], 2: ['Heating', AMBER], 3: ['Corn cook', AMBER], 4: ['Cool to rye', BLUE], 5: ['Rye rest', TEAL], 6: ['Cool to malt', BLUE], 7: ['Malt rest', TEAL], 8: ['Transfer', BLUE] };
const FV_STATE = { 0: ['Empty', GREY], 1: ['Filling', BLUE], 2: ['Pitched', TEAL], 3: ['Fermenting', GREEN], 4: ['Complete', TEAL], 5: ['Dropping', BLUE], 6: ['CIP', PURPLE] };
const CUT = { 0: ['Idle', GREY], 1: ['Charging', BLUE], 2: ['Heating', AMBER], 3: ['Heads', AMBER], 4: ['Hearts', GREEN], 5: ['Tails', AMBER], 6: ['Discharge', BLUE] };
const BT_STATE = { 0: ['Stopped', GREY], 1: ['Running', GREEN], 2: ['Starved', AMBER], 3: ['Faulted', RED] };
const DIST_ALARM = { 0: ['No alarm', GREEN], 101: ['Cooker agitator trip', RED], 102: ['Hammer mill choked', RED], 103: ['Cooker mash above 102 °C', AMBER], 201: ['Fermenter cooling water failure', RED],
  211: ['FV1 above 34 °C', AMBER], 212: ['FV2 above 34 °C', AMBER], 213: ['FV3 above 34 °C', AMBER], 214: ['FV4 above 34 °C', AMBER], 215: ['FV5 above 34 °C', AMBER], 216: ['FV6 above 34 °C', AMBER],
  301: ['Beer still feed pump trip', RED], 302: ['Steam header below 7 bar', AMBER], 303: ['Spirit safe above 30 °C', AMBER], 305: ['Beer well above 95 %', AMBER],
  401: ['Barrel filling scale fault', RED], 402: ['Barrel entry proof above 125', AMBER], 403: ['Rickhouse above 40 °C', AMBER], 501: ['Labeler jam', RED], 502: ['Capper fault', RED], 901: ['Plant emergency stop', RED] };
const DIST_ITEMS = [['Cooker/Step', 'cookState'], ['Cooker/Mash temperature', 'mashTemp'], ['Cooker/Batch', 'cookBatch'], ['Fermentation/Lead FV', 'fvLead'], ['Fermentation/State', 'fvState'],
  ['Fermentation/Temperature', 'fvTemp'], ['Fermentation/ABV', 'fvAbv'], ['Stills/Doubler cut', 'dblCut'], ['Stills/Low wines proof', 'lowWinesProof'], ['Stills/Spirit safe ABV', 'safeAbv'],
  ['Spirit receiver/Proof gallons today', 'pgToday'], ['Warehouse/Barrels filled today', 'barrelsToday'], ['Warehouse/Barrels in bond', 'barrelsInBond'], ['Warehouse/Rickhouse temperature', 'rickTemp'],
  ['Bottling/State', 'btState'], ['Bottling/Speed', 'btBpm'], ['Bottling/OEE', 'btOee'], ['Plant/Active alarm', 'alarmCode']].map(([p, key]) => ({ path: p, key }));
const DISTILLERY = {
  package: 'simsDistillery', module: 'simsDistillery', screenId: 'plantSimDistilleryDashboard', menuIcon: 'whiskey-glass', device: 'simsDistilleryModbus', gateway: G,
  driverType: 'modbus', driver: 'modbusTCP', subType: 'modbusValues',
  screen: 'Plant Sim Distillery Dashboard', route: 'Distillery Dashboard', icon: 'plc',
  title: 'ACME Distilling Bardstown · Bourbon Distillery', subtitle: 'Modbus TCP PLC · mash cooker, fermenters, beer still and doubler cuts, spirit receiver, rickhouse and bottling',
  chips: ['Modbus TCP', 'modbusTCP', 'Unit 1', '8 blocks', 'CDAB floats'],
  subs: {
    COOK: { label: 'Mash cooker block', note: 'Input 0+20' }, FERM: { label: 'Fermentation block', note: 'Input 100+12' }, STILL: { label: 'Stills block', note: 'Input 200+16' },
    SPIRIT: { label: 'Spirit receiver block', note: 'Input 300+14' }, WHSE: { label: 'Warehouse block', note: 'Input 400+16' }, BOTTLE: { label: 'Bottling block', note: 'Input 500+18' },
    PLANT: { label: 'Plant block', note: 'Input 600+10' }, STATUS: { label: 'Status bits', note: 'Discrete 0+16' },
    cookState: { label: 'Cooker step', map: COOK_STATE }, mashTemp: { label: 'Mash temperature', unit: '°C', dp: 1 }, cookBatch: { label: 'Cook batch' },
    fvLead: { label: 'Lead fermenter (FV)' }, fvState: { label: 'Lead fermenter state', map: FV_STATE }, fvTemp: { label: 'Lead fermenter temperature', unit: '°C', dp: 1 }, fvAbv: { label: 'Lead fermenter ABV', unit: '%', dp: 2 },
    dblCut: { label: 'Doubler cut', map: CUT }, lowWinesProof: { label: 'Low wines proof', unit: 'proof', dp: 1 }, safeAbv: { label: 'Spirit safe ABV', unit: '%', dp: 1 },
    pgToday: { label: 'Proof gallons today', unit: 'PG', dp: 1 }, barrelsToday: { label: 'Barrels filled today' }, barrelsInBond: { label: 'Barrels in bond' }, rickTemp: { label: 'Rickhouse temperature', unit: '°C', dp: 1 },
    btState: { label: 'Bottling line', map: BT_STATE }, btBpm: { label: 'Bottling speed', unit: 'bpm', dp: 1 }, btOee: { label: 'Bottling OEE', unit: '%', dp: 1 }, alarmCode: { label: 'Active alarm', map: DIST_ALARM }
  },
  derive: {
    COOK: [{ key: 'cookState', i: 0 }, { key: 'mashTemp', i: 2, float: true }, { key: 'cookBatch', i: 4, u32: true, order: 'cdab' }],
    FERM: [{ key: 'fvLead', i: 0 }, { key: 'fvState', i: 1 }, { key: 'fvTemp', i: 2, float: true }, { key: 'fvAbv', i: 4, float: true }],
    STILL: [{ key: 'dblCut', i: 1 }, { key: 'lowWinesProof', i: 2, float: true }, { key: 'safeAbv', i: 4, float: true }],
    SPIRIT: [{ key: 'pgToday', i: 0, float: true }],
    WHSE: [{ key: 'barrelsToday', i: 0 }, { key: 'barrelsInBond', i: 2, u32: true, order: 'cdab' }, { key: 'rickTemp', i: 4, float: true }],
    BOTTLE: [{ key: 'btState', i: 0 }, { key: 'btBpm', i: 2, float: true }, { key: 'btOee', i: 4, float: true }],
    PLANT: [{ key: 'alarmCode', i: 0 }]
  },
  sections: [
    { title: 'Mash cooker and fermentation', cols: 'g4', widgets: [
      { type: 'state', key: 'cookState', label: 'Cooker step', map: COOK_STATE },
      { type: 'gauge', key: 'mashTemp', label: 'Mash temperature', unit: '°C', min: 20, max: 110, dp: 1, bands: [[20, BLUE], [60, TEAL], [102, RED]] },
      { type: 'state', key: 'fvState', label: 'Lead fermenter', map: FV_STATE },
      { type: 'gauge', key: 'fvTemp', label: 'Lead fermenter temperature', unit: '°C', min: 15, max: 40, dp: 1, bands: [[15, BLUE], [22, TEAL], [34, RED]] } ] },
    { title: 'Distillation', cols: 'g4', widgets: [
      { type: 'progress', key: 'fvAbv', label: 'Lead fermenter ABV', unit: '%', min: 0, max: 9, dp: 2 },
      { type: 'gauge', key: 'lowWinesProof', label: 'Beer still low wines', unit: 'proof', min: 100, max: 140, dp: 1, bands: [[100, AMBER], [118, TEAL], [132, AMBER]] },
      { type: 'state', key: 'dblCut', label: 'Doubler cut', map: CUT },
      { type: 'gauge', key: 'safeAbv', label: 'Spirit safe ABV', unit: '%', min: 0, max: 90, dp: 1, bands: [[0, AMBER], [63, TEAL], [74, AMBER]] } ] },
    { title: 'Spirit and warehouse', cols: 'g4', widgets: [
      { type: 'kpi', key: 'pgToday', label: 'Proof gallons today', unit: 'PG', dp: 1 },
      { type: 'counter', key: 'barrelsToday', label: 'Barrels filled today' },
      { type: 'kpi', key: 'barrelsInBond', label: 'Barrels in bond' },
      { type: 'gauge', key: 'rickTemp', label: 'Rickhouse', unit: '°C', min: -5, max: 45, dp: 1, bands: [[-5, BLUE], [5, TEAL], [35, AMBER], [40, RED]] } ] },
    { title: 'Bottling and plant', cols: 'g4', widgets: [
      { type: 'state', key: 'btState', label: 'Bottling line', map: BT_STATE },
      { type: 'gauge', key: 'btBpm', label: 'Bottling speed', unit: 'bpm', min: 0, max: 80, dp: 1, bands: [[0, AMBER], [40, TEAL], [75, AMBER]] },
      { type: 'gauge', key: 'btOee', label: 'Bottling OEE', unit: '%', min: 0, max: 100, dp: 1, bands: [[0, RED], [60, AMBER], [75, TEAL]] },
      { type: 'state', key: 'alarmCode', label: 'Active alarm', map: DIST_ALARM } ] },
    { title: 'Status', cols: 'g1', widgets: [
      { type: 'bits', key: 'STATUS', label: 'Status bits (DI 0-15)', names: ['PL_Running', 'COOK_Running', 'MILL_Running', 'BS_Running', 'DBL_OnHearts', 'FILL_Filling', 'BT_Running', 'PL_AlarmActive', 'BLR_SteamOK', 'COOK_Agitator', 'FV1_Cooling', 'FV2_Cooling', 'FV3_Cooling', 'FV4_Cooling', 'FV5_Cooling', 'FV6_Cooling'], alarm: ['PL_AlarmActive'] } ] },
    { title: 'Trends', cols: 'g2', widgets: [
      { type: 'trend', label: 'Fermentation', series: [{ key: 'fvTemp', label: 'Temp °C' }, { key: 'fvAbv', label: 'ABV %' }] },
      { type: 'trend', label: 'Spirit safe', unit: '%', series: [{ key: 'safeAbv', label: 'ABV' }] },
      { type: 'trend', label: 'Mash cooker', unit: '°C', series: [{ key: 'mashTemp', label: 'Mash temp' }] },
      { type: 'trend', label: 'Bottling', series: [{ key: 'btBpm', label: 'bpm' }, { key: 'btOee', label: 'OEE %' }] } ] },
    { title: 'Data tree', cols: 'g1', widgets: [{ type: 'tree', label: 'PLC register map', subtitle: 'Decoded values by area', source: 'items', items: DIST_ITEMS }] }
  ]
};

/* ── cheese plant (EtherNet/IP, ControlLogix 1756-L85E) ────────────────────────────────────────── */
const VAT_PHASE = { 0: ['Idle', GREY], 1: ['Filling', BLUE], 2: ['Ripening', TEAL], 3: ['Setting', TEAL], 4: ['Cutting', BLUE], 5: ['Cooking', AMBER], 6: ['Stirring', GREEN], 7: ['Draining', BLUE], 8: ['CIP', PURPLE], 9: ['Held', RED] };
const HTST_STATE = { 'Forward flow': ['Forward flow', GREEN], Diverted: ['Diverted', RED], Standby: ['Standby', GREY], Startup: ['Startup', BLUE], CIP: ['CIP', PURPLE], Stopped: ['Stopped', GREY] };
const CHEESE = {
  package: 'simsCheese', module: 'simsCheese', screenId: 'plantSimCheesePlantDashboard', menuIcon: 'cheese', device: 'simsCheeseLogix', gateway: G,
  driverType: 'plc', driver: 'ethernetIpPlc', subType: 'tagValues',
  screen: 'Plant Sim Cheese Plant Dashboard', route: 'Cheese Plant Dashboard', icon: 'plc',
  title: 'ACME Creamery Green Bay · Cheese Plant', subtitle: 'ControlLogix 1756-L85E over EtherNet/IP · milk reception, HTST, cheese vats, cheddaring, brine, ripening and packaging',
  chips: ['EtherNet/IP', 'ethernetIpPlc', 'CHEESE_PLANT', 'Slot 0', '18 tags'],
  subs: {
    rcv_raw_milk: { label: 'Raw milk in silos', unit: 'L', dp: 0 }, bay1_milk_temp: { label: 'Bay 1 load temperature', unit: '°C', dp: 1 },
    htst_hold_temp: { label: 'HTST hold tube', unit: '°C', dp: 2 }, htst_state: { label: 'HTST state', map: HTST_STATE }, htst_forward: { label: 'HTST forward flow', map: { true: ['Forward', GREEN], false: ['Not forward', GREY] } },
    vat1_phase: { label: 'Vat 1 phase', map: VAT_PHASE }, vat1_phase_text: { label: 'Vat 1 phase text' }, vat1_batch: { label: 'Vat 1 batch' },
    vat1_temp: { label: 'Vat 1 temperature', unit: '°C', dp: 1 }, vat1_ph: { label: 'Vat 1 pH', dp: 2 },
    mill_ph: { label: 'Curd pH at mill', dp: 2 }, blocks_formed: { label: '40 lb blocks formed' }, brine_salt: { label: 'Brine salt', unit: '%', dp: 2 },
    room1_temp: { label: 'Ripening room 1', unit: '°C', dp: 2 }, pkg_oee: { label: 'Packaging OEE', unit: '%', dp: 1 }, plant_yield: { label: 'Yield (last batch)', unit: '%', dp: 2 },
    alarm_code: { label: 'Active alarm code', map: { 0: ['No alarm', GREEN] } }, alarm_text: { label: 'Active alarm' }
  },
  sections: [
    { title: 'Milk reception and pasteurising', cols: 'g4', widgets: [
      { type: 'progress', key: 'rcv_raw_milk', label: 'Raw milk in silos', unit: 'L', min: 0, max: 480000, dp: 0, caption: '4 × 120 000 L' },
      { type: 'gauge', key: 'bay1_milk_temp', label: 'Bay 1 load temperature', unit: '°C', min: 0, max: 12, dp: 1, bands: [[0, TEAL], [7, AMBER], [10, RED]] },
      { type: 'gauge', key: 'htst_hold_temp', label: 'HTST hold tube', unit: '°C', min: 68, max: 78, dp: 2, bands: [[68, RED], [72, TEAL], [76, AMBER]] },
      { type: 'state', key: 'htst_state', label: 'HTST', map: HTST_STATE } ] },
    { title: 'Cheese vat 1', cols: 'g4', widgets: [
      { type: 'state', key: 'vat1_phase', label: 'Vat 1 phase', map: VAT_PHASE },
      { type: 'text', key: 'vat1_batch', label: 'Batch (lot)' },
      { type: 'gauge', key: 'vat1_temp', label: 'Vat 1 temperature', unit: '°C', min: 10, max: 55, dp: 1, bands: [[10, BLUE], [30, TEAL], [41, AMBER]] },
      { type: 'gauge', key: 'vat1_ph', label: 'Vat 1 pH', unit: 'pH', min: 5.8, max: 7.2, dp: 2, bands: [[5.8, AMBER], [6.4, TEAL], [6.8, AMBER]] } ] },
    { title: 'Cheddaring, brine and ripening', cols: 'g4', widgets: [
      { type: 'kpi', key: 'mill_ph', label: 'Curd pH at mill', dp: 2 },
      { type: 'counter', key: 'blocks_formed', label: '40 lb blocks formed', unit: 'blk' },
      { type: 'gauge', key: 'brine_salt', label: 'Brine salt', unit: '%', min: 15, max: 25, dp: 2, bands: [[15, RED], [18, TEAL], [23, AMBER]] },
      { type: 'gauge', key: 'room1_temp', label: 'Ripening room 1', unit: '°C', min: 4, max: 16, dp: 2, bands: [[4, BLUE], [6, TEAL], [13, RED]] } ] },
    { title: 'Plant', cols: 'g4', widgets: [
      { type: 'gauge', key: 'pkg_oee', label: 'Packaging OEE', unit: '%', min: 0, max: 100, dp: 1, bands: [[0, RED], [60, AMBER], [75, TEAL]] },
      { type: 'kpi', key: 'plant_yield', label: 'Yield, last batch', unit: '%', dp: 2 },
      { type: 'lamp', key: 'htst_forward', label: 'Flow diversion valve', on: 'Forward flow', off: 'Diverted / stopped', color: GREEN },
      { type: 'text', key: 'alarm_text', label: 'Active alarm' } ] },
    { title: 'Trends', cols: 'g2', widgets: [
      { type: 'trend', label: 'Vat 1 make', series: [{ key: 'vat1_temp', label: 'Temp °C' }, { key: 'vat1_ph', label: 'pH' }] },
      { type: 'trend', label: 'HTST hold tube', unit: '°C', series: [{ key: 'htst_hold_temp', label: 'Hold temp' }] },
      { type: 'trend', label: 'Raw milk in silos', unit: 'L', series: [{ key: 'rcv_raw_milk', label: 'Silos' }] },
      { type: 'trend', label: 'Blocks formed', series: [{ key: 'blocks_formed', label: 'Blocks' }] } ] },
    { title: 'Data tree', cols: 'g1', widgets: [{ type: 'tree', label: 'Controller tags', subtitle: 'Logix tag structure: program / UDT / member', source: 'subs', sep: '.' }] }
  ]
};

export const FACTORIES = [AEROSPACE, CHEESE, DISTILLERY, AUTO];
