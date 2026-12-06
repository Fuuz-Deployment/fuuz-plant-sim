/*
 * lines.mjs: dashboard layouts for the coil processing plant (apps/coil-line) and the e-coat line (apps/ecoat-line),
 * both OPC UA. Same shape as extra.mjs; devices.mjs appends them to DEVICES. Subscription keys: tools/fuuz-wire-lines.mjs.
 */
const G = 'sims-gateway';
const GREEN = '#2e7d32', AMBER = '#ed6c02', RED = '#d32f2f', BLUE = '#0288d1', GREY = '#757575', TEAL = '#00897b', PURPLE = '#7b1fa2';

/* the machines' and lines' state names (the sims' own) */
const STATE = { Running: ['Running', GREEN], Productive: ['Productive', GREEN], Idle: ['Idle', GREY], Stopped: ['Stopped', GREY], Starved: ['Starved', AMBER],
  Blocked: ['Blocked', AMBER], Changeover: ['Changeover', BLUE], Maintenance: ['Maintenance', PURPLE], Fault: ['Fault', RED] };
const MOTION = { Idle: ['Idle', GREY], Travelling: ['Travelling', BLUE], Lifting: ['Lifting', TEAL], Lowering: ['Lowering', TEAL], Dwelling: ['Dwelling', AMBER] };

/* ── coil processing plant: roll formers RF01 / RF02, cut-to-length CTL01, slitter SL01 ─────────────────────────── */
const MACHINES = [['RF01', 'Roll former RF01', 150], ['RF02', 'Roll former RF02', 150], ['CTL01', 'Cut-to-length CTL01', 150], ['SL01', 'Slitter SL01', 400]];
const COIL = {
  package: 'simsCoilLine', module: 'simsCoilLine', screenId: 'plantSimCoilLineDashboard', menuIcon: 'industry', device: 'simsCoilLine', gateway: G,
  driverType: 'opcua', driver: 'opcuaClient', subType: 'nodeValues',
  screen: 'Plant Sim Coil Line Dashboard', route: 'Coil Line Dashboard', icon: 'opcua',
  title: 'Coil Processing · ACME Detroit', subtitle: 'Two roll formers, a cut-to-length line and a slitter on one OPC UA server (opc.tcp :4850, ISA-95 node ids in ns=1)',
  chips: ['OPC UA', 'opcuaClient', 'ISA-95 address space', '24 nodes'],
  subs: {
    ...Object.fromEntries(MACHINES.flatMap(([m, label, max]) => [
      [`${m}_State`, { label: `${m} state`, map: STATE }], [`${m}_Speed`, { label: `${m} speed`, unit: 'm/min', dp: 1 }],
      [`${m}_Good`, { label: `${m} good count` }], [`${m}_Scrap`, { label: `${m} scrap count` }], [`${m}_CoilLeft`, { label: `${m} coil remaining`, unit: 'm', dp: 0 }]])),
    RF01_Torque: { label: 'RF01 stands drive torque', unit: '%', dp: 1 }, CTL01_Strokes: { label: 'CTL01 shear strokes', unit: 'spm', dp: 1 },
    SL01_Tension: { label: 'SL01 recoil tension', unit: 'kN', dp: 1 }, RF01_Labels: { label: 'RF01 tag printer labels left' }
  },
  sections: [
    ...MACHINES.map(([m, label, max]) => ({ title: label, cols: 'g4', widgets: [
      { type: 'state', key: `${m}_State`, label: 'State', map: STATE },
      { type: 'gauge', key: `${m}_Speed`, label: 'Line speed', unit: 'm/min', min: 0, max, dp: 1, bands: [[0, GREY], [max * 0.1, TEAL], [max * 0.9, AMBER]] },
      { type: 'counter', key: `${m}_Good`, label: 'Good' },
      { type: 'kpi', key: `${m}_CoilLeft`, label: 'Coil remaining', unit: 'm', dp: 0 } ] })),
    { title: 'Machine detail', cols: 'g4', widgets: [
      { type: 'gauge', key: 'RF01_Torque', label: 'RF01 stands torque', unit: '%', min: 0, max: 200, dp: 1, bands: [[0, TEAL], [120, AMBER], [160, RED]] },
      { type: 'kpi', key: 'CTL01_Strokes', label: 'CTL01 shear strokes', unit: 'spm', dp: 1 },
      { type: 'gauge', key: 'SL01_Tension', label: 'SL01 recoil tension', unit: 'kN', min: 0, max: 80, dp: 1, bands: [[0, TEAL], [60, AMBER], [72, RED]] },
      { type: 'kpi', key: 'RF01_Labels', label: 'RF01 tag labels left' } ] },
    { title: 'Scrap', cols: 'g4', widgets: MACHINES.map(([m]) => ({ type: 'counter', key: `${m}_Scrap`, label: `${m} scrap` })) },
    { title: 'Trends', cols: 'g2', widgets: [
      { type: 'trend', label: 'Line speeds', unit: 'm/min', series: MACHINES.map(([m], i) => ({ key: `${m}_Speed`, label: m, color: [TEAL, BLUE, PURPLE, AMBER][i] })) },
      { type: 'trend', label: 'Coil remaining', unit: 'm', series: MACHINES.map(([m], i) => ({ key: `${m}_CoilLeft`, label: m, color: [TEAL, BLUE, PURPLE, AMBER][i] })) } ] }
  ]
};

/* ── e-coat line: the dip line (pretreatment, e-coat tank T7, two hoists) and the cure oven ──────────────────────── */
const ECOAT = {
  package: 'simsEcoat', module: 'simsEcoat', screenId: 'plantSimEcoatLineDashboard', menuIcon: 'fill-drip', device: 'simsEcoatLine', gateway: G,
  driverType: 'opcua', driver: 'opcuaClient', subType: 'nodeValues',
  screen: 'Plant Sim E-coat Line Dashboard', route: 'E-coat Line Dashboard', icon: 'opcua',
  title: 'E-coat Line · ACME Detroit', subtitle: 'Hoist-driven dip line (pretreatment, e-coat tank, rinses) and cure oven on one OPC UA server (opc.tcp :4870, ISA-95 node ids in ns=1)',
  chips: ['OPC UA', 'opcuaClient', 'ISA-95 address space', '24 nodes'],
  subs: {
    Line_State: { label: 'Dip line state', map: STATE }, Line_InLine: { label: 'Carriers in line' }, Line_Done: { label: 'Carriers completed' }, Line_Rate: { label: 'Throughput', unit: 'carriers/h', dp: 1 },
    T1_Temp: { label: 'T1 alkaline clean temperature', unit: '°C', dp: 1 }, T3_Temp: { label: 'T3 phosphate temperature', unit: '°C', dp: 1 }, T3_pH: { label: 'T3 phosphate pH', dp: 2 },
    T7_State: { label: 'E-coat tank state', map: STATE }, T7_Temp: { label: 'E-coat bath temperature', unit: '°C', dp: 1 }, T7_pH: { label: 'E-coat bath pH', dp: 2 },
    T7_Cond: { label: 'E-coat bath conductivity', unit: 'µS/cm', dp: 0 }, T7_Volts: { label: 'Rectifier voltage', unit: 'V', dp: 0 }, T7_Amps: { label: 'Rectifier current', unit: 'A', dp: 0 },
    T7_Film: { label: 'Film build', unit: 'µm', dp: 1 }, T7_Solids: { label: 'Bath solids', unit: '%', dp: 1 },
    H1_State: { label: 'Hoist 1', map: MOTION }, H1_Pos: { label: 'Hoist 1 position', unit: 'm', dp: 1 }, H2_State: { label: 'Hoist 2', map: MOTION }, H2_Pos: { label: 'Hoist 2 position', unit: 'm', dp: 1 },
    Oven_State: { label: 'Cure oven state', map: STATE }, Oven_Flash: { label: 'Flash-off zone', unit: '°C', dp: 1 }, Oven_Bake1: { label: 'Bake zone 1', unit: '°C', dp: 1 },
    Oven_Bake1Sp: { label: 'Bake zone 1 set point', unit: '°C', dp: 0 }, Oven_Bake2: { label: 'Bake zone 2', unit: '°C', dp: 1 }
  },
  sections: [
    { title: 'Line', cols: 'g4', widgets: [
      { type: 'state', key: 'Line_State', label: 'Dip line', map: STATE },
      { type: 'kpi', key: 'Line_Rate', label: 'Throughput', unit: 'carriers/h', dp: 1 },
      { type: 'kpi', key: 'Line_InLine', label: 'Carriers in line' },
      { type: 'counter', key: 'Line_Done', label: 'Carriers completed' } ] },
    { title: 'E-coat tank T7', cols: 'g4', widgets: [
      { type: 'state', key: 'T7_State', label: 'Tank', map: STATE },
      { type: 'gauge', key: 'T7_Temp', label: 'Bath temperature', unit: '°C', min: 20, max: 40, dp: 1, bands: [[20, AMBER], [29, TEAL], [35, RED]] },
      { type: 'gauge', key: 'T7_Volts', label: 'Rectifier voltage', unit: 'V', min: 0, max: 400, dp: 0, bands: [[0, GREY], [150, TEAL], [350, AMBER]] },
      { type: 'kpi', key: 'T7_Film', label: 'Film build', unit: 'µm', dp: 1 },
      { type: 'kpi', key: 'T7_pH', label: 'Bath pH', dp: 2 },
      { type: 'kpi', key: 'T7_Cond', label: 'Conductivity', unit: 'µS/cm', dp: 0 },
      { type: 'kpi', key: 'T7_Amps', label: 'Rectifier current', unit: 'A', dp: 0 },
      { type: 'progress', key: 'T7_Solids', label: 'Bath solids', unit: '%', min: 0, max: 30, dp: 1 } ] },
    { title: 'Pretreatment and hoists', cols: 'g4', widgets: [
      { type: 'kpi', key: 'T1_Temp', label: 'T1 alkaline clean', unit: '°C', dp: 1 },
      { type: 'kpi', key: 'T3_Temp', label: 'T3 phosphate', unit: '°C', dp: 1 },
      { type: 'state', key: 'H1_State', label: 'Hoist 1', map: MOTION },
      { type: 'state', key: 'H2_State', label: 'Hoist 2', map: MOTION } ] },
    { title: 'Cure oven', cols: 'g4', widgets: [
      { type: 'state', key: 'Oven_State', label: 'Oven', map: STATE },
      { type: 'gauge', key: 'Oven_Flash', label: 'Flash-off zone', unit: '°C', min: 0, max: 250, dp: 1, bands: [[0, GREY], [90, TEAL], [140, AMBER]] },
      { type: 'gauge', key: 'Oven_Bake1', label: 'Bake zone 1', unit: '°C', min: 0, max: 250, dp: 1, bands: [[0, GREY], [165, TEAL], [195, RED]] },
      { type: 'gauge', key: 'Oven_Bake2', label: 'Bake zone 2', unit: '°C', min: 0, max: 250, dp: 1, bands: [[0, GREY], [165, TEAL], [195, RED]] } ] },
    { title: 'Trends', cols: 'g2', widgets: [
      { type: 'trend', label: 'Oven zones', unit: '°C', series: [{ key: 'Oven_Flash', label: 'Flash', color: AMBER }, { key: 'Oven_Bake1', label: 'Bake 1', color: RED }, { key: 'Oven_Bake2', label: 'Bake 2', color: PURPLE }, { key: 'Oven_Bake1Sp', label: 'Bake 1 set point', color: GREY, step: true }] },
      { type: 'trend', label: 'Hoist positions', unit: 'm', series: [{ key: 'H1_Pos', label: 'Hoist 1', color: TEAL }, { key: 'H2_Pos', label: 'Hoist 2', color: BLUE }] },
      { type: 'trend', label: 'E-coat bath', series: [{ key: 'T7_Temp', label: '°C', color: TEAL }, { key: 'T7_pH', label: 'pH', color: BLUE }, { key: 'T7_Solids', label: 'solids %', color: PURPLE }] },
      { type: 'trend', label: 'Rectifier', series: [{ key: 'T7_Volts', label: 'V', color: AMBER }, { key: 'T7_Amps', label: 'A', color: RED }] } ] }
  ]
};

export const LINES = [COIL, ECOAT];
