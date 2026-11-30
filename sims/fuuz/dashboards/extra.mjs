/*
 * extra.mjs: dashboard layouts for the energy, i3X and S7 simulators. Same shape as devices.mjs (which appends
 * these to DEVICES); kept apart like factories.mjs.
 */
const G = 'plant-sim-gateway';
const GREEN = '#2e7d32', AMBER = '#ed6c02', RED = '#d32f2f', BLUE = '#0288d1', GREY = '#757575', TEAL = '#00897b';

/* ── energy (Modbus TCP): MSB-1 main incomer (Link150 + PM5560, unit 1) and the Line 3 filler drive (ACS880) ── */
const F = (key, i) => ({ key, i, float: true, order: 'abcd' });   /* PM5560 float32, high word first */
const DRIVE_FAULT = { 0: ['No fault', GREEN] };
const ENERGY = {
  package: 'simsEnergy', module: 'simsEnergy', screenId: 'plantSimEnergyDashboard', menuIcon: 'bolt', device: 'simsEnergyMsb1', gateway: G,
  driverType: 'modbus', driver: 'modbusTCP', subType: 'modbusValues',
  screen: 'Plant Sim Energy Dashboard', route: 'Energy Dashboard', icon: 'plc',
  title: 'MSB-1 Main Incomer · Line 3 Filler Drive', subtitle: 'Schneider Link150 + PowerLogic PM5560 and an ABB ACS880 with FENA-21, both over Modbus TCP',
  chips: ['Modbus TCP', 'modbusTCP', 'PM5560 unit 1', 'ACS880 FENA-21', 'ABCD floats'],
  streams: [{ kind: 'modbus' }, { kind: 'modbus', device: 'simsEnergyDrive' }],
  subs: {
    I: { label: 'Currents block', note: 'Holding 2999+12' }, V: { label: 'Voltages block', note: 'Holding 3019+18' }, P: { label: 'Power block', note: 'Holding 3053+32' },
    HZ: { label: 'Frequency', note: 'Holding 3109+2' }, E: { label: 'Energy block', note: 'Holding 2699+18' }, DEM: { label: 'Demand block', note: 'Holding 3765+6' },
    THD: { label: 'THD block', note: 'Holding 21299+32' },
    CTRL: { label: 'Drive control words', note: 'Drive holding 0+3' }, STAT: { label: 'Drive status block', note: 'Drive holding 50+6' }, OUT: { label: 'Drive output', note: 'Drive holding 105+2' },
    KWH: { label: 'Drive energy counter', note: 'Drive holding 117+3' }, FAULT: { label: 'Drive fault code', note: 'Drive holding 400+1' }, TEMP: { label: 'Drive temperatures', note: 'Drive holding 509+2' },
    kw: { label: 'Active power', unit: 'kW', dp: 1 }, kvar: { label: 'Reactive power', unit: 'kvar', dp: 1 }, kva: { label: 'Apparent power', unit: 'kVA', dp: 1 }, pf: { label: 'Power factor', dp: 3 },
    kwA: { label: 'Active power A', unit: 'kW', dp: 1 }, kwB: { label: 'Active power B', unit: 'kW', dp: 1 }, kwC: { label: 'Active power C', unit: 'kW', dp: 1 },
    vll: { label: 'Voltage L-L avg', unit: 'V', dp: 1 }, vln: { label: 'Voltage L-N avg', unit: 'V', dp: 1 }, vab: { label: 'Voltage A-B', unit: 'V', dp: 1 }, vbc: { label: 'Voltage B-C', unit: 'V', dp: 1 }, vca: { label: 'Voltage C-A', unit: 'V', dp: 1 },
    ia: { label: 'Current A', unit: 'A', dp: 1 }, ib: { label: 'Current B', unit: 'A', dp: 1 }, ic: { label: 'Current C', unit: 'A', dp: 1 }, in: { label: 'Current N', unit: 'A', dp: 1 }, iavg: { label: 'Current avg', unit: 'A', dp: 1 },
    hz: { label: 'Frequency', unit: 'Hz', dp: 2 }, kwhDel: { label: 'Energy delivered', unit: 'kWh', dp: 0 }, kwhRec: { label: 'Energy received', unit: 'kWh', dp: 0 },
    kvarhDel: { label: 'Reactive energy', unit: 'kvarh', dp: 0 }, kvahDel: { label: 'Apparent energy', unit: 'kVAh', dp: 0 },
    kwDem: { label: 'Demand (present)', unit: 'kW', dp: 1 }, kwPeak: { label: 'Demand (peak)', unit: 'kW', dp: 1 }, thdI: { label: 'THD current A', unit: '%', dp: 2 }, thdV: { label: 'THD voltage A-N', unit: '%', dp: 2 },
    cw: { label: 'Control word' }, ref1: { label: 'Speed reference', unit: 'rpm', dp: 0 }, sw: { label: 'Status word bits' },
    speed: { label: 'Motor speed', unit: 'rpm', dp: 0 }, torque: { label: 'Torque', unit: '%', dp: 1 }, dPower: { label: 'Drive power', unit: 'kW', dp: 1 }, dCurrent: { label: 'Motor current', unit: 'A', dp: 1 },
    dcv: { label: 'DC bus voltage', unit: 'V', dp: 0 }, freq: { label: 'Output frequency', unit: 'Hz', dp: 1 }, gwh: { label: 'Energy GWh' }, mwh: { label: 'Energy MWh' }, kwhD: { label: 'Energy kWh', unit: 'kWh', dp: 1 },
    fault: { label: 'Tripping fault', map: DRIVE_FAULT }, boardTemp: { label: 'Control board temperature', unit: '°C', dp: 0 }, invTemp: { label: 'Inverter temperature', unit: '%', dp: 0 }
  },
  derive: {
    I: [F('ia', 0), F('ib', 2), F('ic', 4), F('in', 6), F('iavg', 10)],
    V: [F('vab', 0), F('vbc', 2), F('vca', 4), F('vll', 6), F('vln', 16)],
    P: [F('kwA', 0), F('kwB', 2), F('kwC', 4), F('kw', 6), F('kvar', 14), F('kva', 22), F('pf', 30)],
    HZ: [F('hz', 0)],
    E: [F('kwhDel', 0), F('kwhRec', 2), F('kvarhDel', 8), F('kvahDel', 16)],
    DEM: [F('kwDem', 0), F('kwPeak', 4)],
    THD: [F('thdI', 0), F('thdV', 30)],
    /* ACS880 FENA-21, ABB Drives profile: REF1 / ACT1 20000 = 1800 rpm, ACT2 10000 = 100 %, DATA IN scaled as the parameters */
    CTRL: [{ key: 'cw', i: 0 }, { key: 'ref1', i: 1, signed: true, scale: 0.09 }],
    STAT: [{ key: 'sw', i: 0, bits: 16 }, { key: 'speed', i: 1, signed: true, scale: 0.09 }, { key: 'torque', i: 2, signed: true, scale: 0.01 },
      { key: 'dPower', i: 3, signed: true, scale: 0.003 }, { key: 'dCurrent', i: 4, scale: 0.0045 }, { key: 'dcv', i: 5, scale: 0.1 }],
    OUT: [{ key: 'freq', i: 0, signed: true, scale: 0.003 }],
    KWH: [{ key: 'gwh', i: 0 }, { key: 'mwh', i: 1 }, { key: 'kwhD', i: 2, scale: 0.1 }],
    FAULT: [{ key: 'fault', i: 0 }],
    TEMP: [{ key: 'boardTemp', i: 0 }, { key: 'invTemp', i: 1 }]
  },
  sections: [
    { title: 'Main incomer power', cols: 'g4', widgets: [
      { type: 'gauge', key: 'kw', label: 'Active power', unit: 'kW', min: 0, max: 1200, dp: 0, bands: [[0, TEAL], [950, AMBER], [1100, RED]] },
      { type: 'gauge', key: 'pf', label: 'Power factor', min: 0.7, max: 1, dp: 3, bands: [[0.7, RED], [0.85, AMBER], [0.92, TEAL]] },
      { type: 'kpi', key: 'kwDem', label: 'Demand (present)', unit: 'kW', dp: 0 },
      { type: 'kpi', key: 'kwPeak', label: 'Demand (peak)', unit: 'kW', dp: 0 } ] },
    { title: 'Voltage, current and power quality', cols: 'g4', widgets: [
      { type: 'gauge', key: 'vll', label: 'Voltage L-L', unit: 'V', min: 430, max: 530, dp: 1, bands: [[430, AMBER], [456, TEAL], [504, AMBER]] },
      { type: 'gauge', key: 'iavg', label: 'Current avg', unit: 'A', min: 0, max: 1600, dp: 0 },
      { type: 'gauge', key: 'hz', label: 'Frequency', unit: 'Hz', min: 59.5, max: 60.5, dp: 2, bands: [[59.5, AMBER], [59.9, TEAL], [60.1, AMBER]] },
      { type: 'kpi', key: 'thdI', label: 'THD current A', unit: '%', dp: 2 } ] },
    { title: 'Energy', cols: 'g4', widgets: [
      { type: 'counter', key: 'kwhDel', label: 'Energy delivered', unit: 'kWh', dp: 0 },
      { type: 'kpi', key: 'kvarhDel', label: 'Reactive energy', unit: 'kvarh', dp: 0 },
      { type: 'kpi', key: 'kvar', label: 'Reactive power', unit: 'kvar', dp: 1 },
      { type: 'kpi', key: 'kva', label: 'Apparent power', unit: 'kVA', dp: 1 } ] },
    { title: 'Line 3 filler drive (ACS880)', cols: 'g4', widgets: [
      { type: 'gauge', key: 'speed', label: 'Motor speed', unit: 'rpm', min: 0, max: 1800, dp: 0, bands: [[0, GREY], [300, TEAL], [1700, AMBER]] },
      { type: 'gauge', key: 'torque', label: 'Torque', unit: '%', min: -20, max: 150, dp: 1, bands: [[-20, BLUE], [0, TEAL], [110, AMBER], [130, RED]] },
      { type: 'kpi', key: 'dPower', label: 'Drive power', unit: 'kW', dp: 1 },
      { type: 'state', key: 'fault', label: 'Tripping fault', map: DRIVE_FAULT } ] },
    { title: 'Drive details', cols: 'g4', widgets: [
      { type: 'kpi', key: 'dCurrent', label: 'Motor current', unit: 'A', dp: 1 },
      { type: 'kpi', key: 'freq', label: 'Output frequency', unit: 'Hz', dp: 1 },
      { type: 'kpi', key: 'dcv', label: 'DC bus voltage', unit: 'V', dp: 0 },
      { type: 'gauge', key: 'invTemp', label: 'Inverter temperature', unit: '%', min: 0, max: 120, dp: 0, bands: [[0, TEAL], [90, AMBER], [105, RED]] } ] },
    { title: 'Drive status word', cols: 'g1', widgets: [
      { type: 'bits', key: 'sw', label: 'Status word (holding 50)', names: ['RDY_ON', 'RDY_RUN', 'RDY_REF', 'TRIPPED', 'OFF_2_STA', 'OFF_3_STA', 'SWC_ON_INHIB', 'ALARM', 'AT_SETPOINT', 'REMOTE', 'ABOVE_LIMIT', 'USER_0', 'USER_1', 'USER_2', 'USER_3', 'EXT_RUN_ENABLE'], alarm: ['TRIPPED', 'ALARM'] } ] },
    { title: 'Trends', cols: 'g2', widgets: [
      { type: 'trend', label: 'Main incomer', unit: 'kW', series: [{ key: 'kw', label: 'kW' }, { key: 'kwA', label: 'A' }, { key: 'kwB', label: 'B' }, { key: 'kwC', label: 'C' }] },
      { type: 'trend', label: 'Voltage L-L', unit: 'V', series: [{ key: 'vab', label: 'A-B' }, { key: 'vbc', label: 'B-C' }, { key: 'vca', label: 'C-A' }] },
      { type: 'trend', label: 'Filler drive', series: [{ key: 'speed', label: 'rpm' }, { key: 'torque', label: 'torque %' }] },
      { type: 'trend', label: 'Drive power', unit: 'kW', series: [{ key: 'dPower', label: 'kW' }] } ] },
    { title: 'Data tree', cols: 'g1', widgets: [{ type: 'tree', label: 'Meter and drive registers', subtitle: 'Decoded values by device', source: 'items', depth: 1,
      items: [
        ...['kw', 'kvar', 'kva', 'pf', 'kwA', 'kwB', 'kwC'].map(k => ({ path: 'MSB-1 main incomer/Power/' + k, key: k })),
        ...['vll', 'vln', 'vab', 'vbc', 'vca'].map(k => ({ path: 'MSB-1 main incomer/Voltage/' + k, key: k })),
        ...['ia', 'ib', 'ic', 'in', 'iavg', 'hz', 'thdI', 'thdV'].map(k => ({ path: 'MSB-1 main incomer/Current and quality/' + k, key: k })),
        ...['kwhDel', 'kwhRec', 'kvarhDel', 'kvahDel', 'kwDem', 'kwPeak'].map(k => ({ path: 'MSB-1 main incomer/Energy and demand/' + k, key: k })),
        ...['speed', 'torque', 'dPower', 'dCurrent', 'dcv', 'freq', 'ref1', 'cw', 'fault', 'boardTemp', 'invTemp', 'gwh', 'mwh', 'kwhD'].map(k => ({ path: 'Line 3 filler drive/' + k, key: k }))
      ] }] }
  ]
};

/* ── i3X packaging line (CESMII i3X 1.0 REST, polled by an edge flow into an HTTP Server subscription) ───────── */
const LINE_STATE = { Running: ['Running', GREEN], MinorStop: ['Minor stop', AMBER], Starved: ['Starved', AMBER], Blocked: ['Blocked', AMBER], Fault: ['Fault', RED], Changeover: ['Changeover', BLUE], Idle: ['Idle', GREY] };
const PACKML = { Execute: ['Execute', GREEN], Held: ['Held', AMBER], Suspended: ['Suspended', AMBER], Aborted: ['Aborted', RED], Stopped: ['Stopped', GREY], Idle: ['Idle', GREY], Starting: ['Starting', BLUE], Completing: ['Completing', BLUE], Complete: ['Complete', GREY], Resetting: ['Resetting', BLUE] };
const MACHINES = [['filler', 'Filler FL-301'], ['capper', 'Capper CP-301'], ['inspector', 'Inspector IN-301'], ['labeler', 'Labeler LB-301'], ['casepacker', 'Case packer CS-301'], ['palletizer', 'Palletizer PZ-301']];
const I3X_SUBS = {
  line3: { label: 'i3X snapshot', note: 'HTTP Server /i3x/line3, posted by simsI3xPoll every 5 s' },
  'line.state': { label: 'Line state', map: LINE_STATE }, 'line.sku': { label: 'SKU' }, 'line.orderNumber': { label: 'Order' },
  'line.plannedRate': { label: 'Planned rate', unit: 'bpm', dp: 0 }, 'line.actualRate': { label: 'Actual rate', unit: 'bpm', dp: 1 },
  'line.availability': { label: 'Availability', unit: '%', dp: 1 }, 'line.performance': { label: 'Performance', unit: '%', dp: 1 }, 'line.quality': { label: 'Quality', unit: '%', dp: 2 }, 'line.oee': { label: 'OEE', unit: '%', dp: 1 },
  'line.goodCount': { label: 'Good count' }, 'line.totalCount': { label: 'Total count' },
  'air.pressure': { label: 'Air header pressure', unit: 'bar', dp: 2 }, 'air.flow': { label: 'Air flow', unit: 'm³/h', dp: 1 },
  'filler.bowlLevel': { label: 'Filler bowl level', unit: '%', dp: 1 }, 'filler.productTemperature': { label: 'Product temperature', unit: '°C', dp: 2 }, 'filler.fillVolume': { label: 'Fill volume', unit: 'mL', dp: 2 },
  'filler.speedSetpoint': { label: 'Filler speed set point', unit: 'bpm', dp: 0 }, 'capper.capTorque': { label: 'Cap torque', unit: 'N·m', dp: 2 },
  'inspector.fillHeight': { label: 'Fill height', unit: 'mm', dp: 2 }, 'inspector.lowFillRejects': { label: 'Low-fill rejects' }, 'inspector.capMissingRejects': { label: 'Cap-missing rejects' },
  'labeler.labelRollRemaining': { label: 'Label roll remaining', unit: '%', dp: 1 }, 'labeler.glueTemperature': { label: 'Glue temperature', unit: '°C', dp: 1 },
  'casepacker.caseRate': { label: 'Case rate', unit: 'cases/s', dp: 2 }, 'palletizer.currentLayer': { label: 'Pallet layer' }, 'palletizer.palletCount': { label: 'Pallets' }, 'palletizer.stretchFilmRemaining': { label: 'Stretch film remaining', unit: '%', dp: 1 }
};
const DRIVES = MACHINES.filter(([a]) => !['inspector', 'palletizer'].includes(a));   /* the inspector and palletizer have no main drive */
MACHINES.forEach(([a, n]) => Object.assign(I3X_SUBS, {
  [a + '.state']: { label: n + ' state', map: PACKML }, [a + '.speed']: { label: n + ' speed', unit: 'bpm', dp: 1 },
  [a + '.goodCount']: { label: n + ' good' }, [a + '.rejectCount']: { label: n + ' rejects' }
}));
DRIVES.forEach(([a, n]) => Object.assign(I3X_SUBS, {
  [a + '.mainDrive.current']: { label: n + ' drive current', unit: 'A', dp: 1 }, [a + '.mainDrive.temperature']: { label: n + ' drive temperature', unit: '°C', dp: 1 },
  [a + '.mainDrive.vibration']: { label: n + ' drive vibration', unit: 'mm/s', dp: 2 }, [a + '.mainDrive.running']: { label: n + ' drive running' }
}));
const I3X_LINE = {
  package: 'simsI3x', module: 'simsI3x', screenId: 'plantSimI3XPackagingLineDashboard', menuIcon: 'diagram-project', device: 'simsI3xLine3', gateway: G,
  driverType: 'client', driver: 'HTTPClient', subType: 'httpEndpoint',
  screen: 'Plant Sim i3X Packaging Line Dashboard', route: 'i3X Packaging Line Dashboard', icon: 'plc',
  title: 'Riverbend Beverage · Line 3 PET 500 mL', subtitle: 'CESMII i3X 1.0 server, read through the i3X REST API (POST /objects/value) by an edge flow every 5 s',
  chips: ['CESMII i3X 1.0', 'HTTP Client', 'Edge poll flow', 'ISA-95 objects', '70 values'],
  streams: [{ kind: 'i3x', driverType: 'server', driver: 'HTTPServer', device: 'simsI3xIngestServer', subType: 'httpEndpoint', subKey: 'line3' }],
  subs: I3X_SUBS,
  sections: [
    { title: 'Line 3', cols: 'g4', widgets: [
      { type: 'state', key: 'line.state', label: 'Line state', map: LINE_STATE },
      { type: 'gauge', key: 'line.oee', label: 'OEE', unit: '%', min: 0, max: 100, dp: 1, bands: [[0, RED], [60, AMBER], [80, TEAL]] },
      { type: 'gauge', key: 'line.actualRate', label: 'Actual rate', unit: 'bpm', min: 0, max: 700, dp: 0, bands: [[0, AMBER], [500, TEAL], [650, AMBER]] },
      { type: 'counter', key: 'line.goodCount', label: 'Good bottles' } ] },
    { title: 'OEE factors and order', cols: 'g4', widgets: [
      { type: 'progress', key: 'line.availability', label: 'Availability', unit: '%', min: 0, max: 100, dp: 1 },
      { type: 'progress', key: 'line.performance', label: 'Performance', unit: '%', min: 0, max: 110, dp: 1 },
      { type: 'progress', key: 'line.quality', label: 'Quality', unit: '%', min: 90, max: 100, dp: 2 },
      { type: 'text', key: 'line.orderNumber', label: 'Order' } ] },
    { title: 'Machines (PackML state)', cols: 'g3', widgets: MACHINES.map(([a, n]) => ({ type: 'state', key: a + '.state', label: n, map: PACKML })) },
    { title: 'Filling and capping', cols: 'g4', widgets: [
      { type: 'gauge', key: 'filler.speed', label: 'Filler speed', unit: 'bpm', min: 0, max: 700, dp: 0 },
      { type: 'gauge', key: 'filler.bowlLevel', label: 'Filler bowl level', unit: '%', min: 0, max: 100, dp: 1, bands: [[0, RED], [30, AMBER], [45, TEAL], [85, AMBER]] },
      { type: 'kpi', key: 'filler.fillVolume', label: 'Fill volume', unit: 'mL', dp: 2 },
      { type: 'kpi', key: 'capper.capTorque', label: 'Cap torque', unit: 'N·m', dp: 2 } ] },
    { title: 'Inspection, labeling and end of line', cols: 'g4', widgets: [
      { type: 'counter', key: 'inspector.lowFillRejects', label: 'Low-fill rejects' },
      { type: 'progress', key: 'labeler.labelRollRemaining', label: 'Label roll remaining', unit: '%', min: 0, max: 100, dp: 1 },
      { type: 'kpi', key: 'labeler.glueTemperature', label: 'Glue temperature', unit: '°C', dp: 1 },
      { type: 'gauge', key: 'air.pressure', label: 'Air header', unit: 'bar', min: 4, max: 8, dp: 2, bands: [[4, RED], [5.5, AMBER], [6.2, TEAL]] } ] },
    { title: 'Main drives', cols: 'g4', widgets: MACHINES.filter(([a]) => !['inspector', 'palletizer'].includes(a)).map(([a, n]) => ({ type: 'kpi', key: a + '.mainDrive.current', label: n.split(' ')[0] + ' drive current', unit: 'A', dp: 1 })) },
    { title: 'Trends', cols: 'g2', widgets: [
      { type: 'trend', label: 'Line rate', unit: 'bpm', series: [{ key: 'line.actualRate', label: 'actual' }, { key: 'line.plannedRate', label: 'planned' }] },
      { type: 'trend', label: 'OEE', unit: '%', series: [{ key: 'line.oee', label: 'OEE' }, { key: 'line.availability', label: 'A' }, { key: 'line.performance', label: 'P' }] },
      { type: 'trend', label: 'Drive temperatures', unit: '°C', series: MACHINES.filter(([a]) => !['inspector', 'palletizer'].includes(a)).map(([a, n]) => ({ key: a + '.mainDrive.temperature', label: n.split(' ')[0] })) },
      { type: 'trend', label: 'Air header', unit: 'bar', series: [{ key: 'air.pressure', label: 'pressure' }] } ] },
    { title: 'Data tree', cols: 'g1', widgets: [{ type: 'tree', label: 'i3X object model', subtitle: 'ISA-95 hierarchy / element / attribute, as the i3X server returns it', source: 'i3x', depth: 3,
      names: { line: 'Columbus Plant/Packaging Hall B/Line 3', air: 'Columbus Plant/Packaging Hall B/Compressed Air Header B',
        filler: 'Columbus Plant/Packaging Hall B/Line 3/Filling Cell/Filler FL-301', capper: 'Columbus Plant/Packaging Hall B/Line 3/Filling Cell/Capper CP-301',
        inspector: 'Columbus Plant/Packaging Hall B/Line 3/Inspection & Labeling/Inspector IN-301', labeler: 'Columbus Plant/Packaging Hall B/Line 3/Inspection & Labeling/Labeler LB-301',
        casepacker: 'Columbus Plant/Packaging Hall B/Line 3/End of Line/Case Packer CS-301', palletizer: 'Columbus Plant/Packaging Hall B/Line 3/End of Line/Palletizer PZ-301' } }] }
  ]
};

/* ── Siemens S7-1516 (its built-in OPC UA server; the gateway has no S7comm driver) ───────────────────────── */
const S7_STATE = { 1: ['Running', GREEN], 2: ['Idle', GREY], 3: ['Starved', AMBER], 4: ['Blocked', AMBER], 5: ['Fault', RED], 6: ['Stopped', GREY] };
const S7_ALARMS = ['Drive -M3 fault', 'E-stop', 'Guard door open', 'Low air', 'Starved', 'Blocked', 'PROFINET device failure', 'HMI battery low'];
const S7 = {
  package: 'simsS7', module: 'simsS7', screenId: 'plantSimSiemensS7Dashboard', menuIcon: 'server', device: 'simsS7Opcua', gateway: G,
  driverType: 'opcua', driver: 'opcuaClient', subType: 'nodeValues',
  screen: 'Plant Sim Siemens S7 Dashboard', route: 'Siemens S7 Dashboard', icon: 'plc',
  title: 'Packaging Line · Siemens S7-1516-3 PN/DP', subtitle: 'The CPU\'s built-in OPC UA server (opc.tcp :4840, TIA node ids in ns=3); the same PLC also serves S7comm on 102',
  chips: ['OPC UA', 'opcuaClient', 'S7-1500 CPU server', 'ns=3 TIA symbols', '24 nodes'],
  subs: {
    lineRunning: { label: 'Line running', map: { true: ['Running', GREEN], false: ['Not running', GREY] } }, lineFaulted: { label: 'Line faulted', map: { true: ['Faulted', RED], false: ['No fault', GREEN] } },
    lineState: { label: 'Line state', map: S7_STATE }, lineSpeed: { label: 'Line speed', unit: 'ppm', dp: 1 }, lineSpeedSetpoint: { label: 'Speed set point', unit: 'ppm', dp: 0 },
    goodCount: { label: 'Good count' }, rejectCount: { label: 'Reject count' }, totalCount: { label: 'Total count' },
    oee: { label: 'OEE', unit: '%', dp: 1 }, availability: { label: 'Availability', unit: '%', dp: 1 }, performance: { label: 'Performance', unit: '%', dp: 1 }, quality: { label: 'Quality', unit: '%', dp: 1 },
    activePower: { label: 'Active power', unit: 'kW', dp: 1 }, energyTotal: { label: 'Energy total', unit: 'kWh', dp: 1 },
    tankLevel: { label: 'Tank level', unit: '%', dp: 1 }, tankTemperature: { label: 'Tank temperature', unit: '°C', dp: 1 }, pressure: { label: 'Process pressure', unit: 'bar', dp: 2 },
    flow: { label: 'Flow', unit: 'l/min', dp: 1 }, vibration: { label: 'Vibration RMS', unit: 'mm/s', dp: 2 },
    m1Current: { label: 'Motor 1 current', unit: 'A', dp: 1 }, m2Current: { label: 'Motor 2 current', unit: 'A', dp: 1 }, m3Current: { label: 'Motor 3 current', unit: 'A', dp: 1 }, m4Current: { label: 'Motor 4 current', unit: 'A', dp: 1 },
    alarmWord0: { label: 'Active alarms word 0' }, alarmBits: { label: 'Active alarms' }
  },
  derive: { alarmWord0: [{ key: 'alarmBits', i: 0, bits: 8 }] },
  sections: [
    { title: 'Line', cols: 'g4', widgets: [
      { type: 'state', key: 'lineState', label: 'Line state', map: S7_STATE },
      { type: 'gauge', key: 'lineSpeed', label: 'Line speed', unit: 'ppm', min: 0, max: 150, dp: 1, bands: [[0, AMBER], [100, TEAL], [130, AMBER]] },
      { type: 'gauge', key: 'oee', label: 'OEE', unit: '%', min: 0, max: 100, dp: 1, bands: [[0, RED], [60, AMBER], [80, TEAL]] },
      { type: 'counter', key: 'goodCount', label: 'Good count' } ] },
    { title: 'OEE factors', cols: 'g4', widgets: [
      { type: 'progress', key: 'availability', label: 'Availability', unit: '%', min: 0, max: 100, dp: 1 },
      { type: 'progress', key: 'performance', label: 'Performance', unit: '%', min: 0, max: 110, dp: 1 },
      { type: 'progress', key: 'quality', label: 'Quality', unit: '%', min: 90, max: 100, dp: 1 },
      { type: 'counter', key: 'rejectCount', label: 'Reject count' } ] },
    { title: 'Process and energy', cols: 'g4', widgets: [
      { type: 'gauge', key: 'tankLevel', label: 'Tank level', unit: '%', min: 0, max: 100, dp: 1, bands: [[0, RED], [15, AMBER], [30, TEAL], [90, AMBER]] },
      { type: 'gauge', key: 'pressure', label: 'Process pressure', unit: 'bar', min: 0, max: 10, dp: 2, bands: [[0, AMBER], [4, TEAL], [8, RED]] },
      { type: 'gauge', key: 'vibration', label: 'Vibration RMS', unit: 'mm/s', min: 0, max: 12, dp: 2, bands: [[0, TEAL], [4.5, AMBER], [7.1, RED]] },
      { type: 'kpi', key: 'activePower', label: 'Active power', unit: 'kW', dp: 1 } ] },
    { title: 'Drives', cols: 'g4', widgets: [1, 2, 3, 4].map(m => ({ type: 'kpi', key: `m${m}Current`, label: `Motor ${m} current`, unit: 'A', dp: 1 })) },
    { title: 'Alarms (DB40 "Alarms".Words[0])', cols: 'g1', widgets: [{ type: 'bits', key: 'alarmBits', label: 'Active alarm bits', names: S7_ALARMS, alarm: S7_ALARMS }] },
    { title: 'Trends', cols: 'g2', widgets: [
      { type: 'trend', label: 'Line speed', unit: 'ppm', series: [{ key: 'lineSpeed', label: 'speed' }, { key: 'lineSpeedSetpoint', label: 'set point' }] },
      { type: 'trend', label: 'OEE', unit: '%', series: [{ key: 'oee', label: 'OEE' }, { key: 'availability', label: 'A' }, { key: 'performance', label: 'P' }] },
      { type: 'trend', label: 'Process', series: [{ key: 'pressure', label: 'bar' }, { key: 'vibration', label: 'mm/s' }] },
      { type: 'trend', label: 'Motor currents', unit: 'A', series: [1, 2, 3, 4].map(m => ({ key: `m${m}Current`, label: `M${m}` })) } ] },
    { title: 'Data tree', cols: 'g1', widgets: [{ type: 'tree', label: 'PLC tags (DataBlocksGlobal)', subtitle: 'TIA symbol: "DB"."member"', source: 'subs', sep: '.', depth: 2 }] }
  ]
};

/* tree leaves read as labels, not keys */
const labelTree = d => d.sections.flatMap(s => s.widgets).filter(w => w.type === 'tree' && w.items)
  .forEach(w => w.items.forEach(it => { it.path = it.path.replace(/[^/]+$/, (d.subs[it.key] || {}).label || it.key); }));
labelTree(ENERGY);

export const EXTRA = [ENERGY, I3X_LINE, S7];
