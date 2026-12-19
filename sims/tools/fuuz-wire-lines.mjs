/*
 * fuuz-wire-lines.mjs: Fuuz devices and subscriptions for the coil processing plant (apps/coil-line) and the e-coat
 * line (apps/ecoat-line), appended to fuuz-wire.mjs's DEVICES (same shape as fuuz-wire-extra.mjs). Both are OPC UA
 * servers with string node ids ns=1;s=<ISA-95 path>; the ids are read from the running sim's own tag list (GET
 * /api/tags, each tag's address.path), so a renamed path fails here, not in the tenant. Subscription ids are
 * sims.<device>.<key>; the keys are the ones fuuz/dashboards/lines.mjs shows.
 *
 * The gateway opens one OPC UA session per subscription, so each device gets a representative set (24 and 24 nodes),
 * not every tag. The MES wiring of the same servers (devices plantSimOpcua / ecoatSimOpcua, subscriptions ps.*) is a
 * different, unrelated set.
 */

/* [key, tag name in the sim, description] */
export const COIL_NODES = ['RF01', 'RF02', 'CTL01', 'SL01'].flatMap(m => [
  [`${m}_State`, `${m}/Status/StateName`, `${m} machine state`],
  [`${m}_Speed`, `${m}/Status/Speed`, `${m} line speed (m/min)`],
  [`${m}_Good`, `${m}/Status/GoodCount`, `${m} good count`],
  [`${m}_Scrap`, `${m}/Status/ScrapCount`, `${m} scrap count`],
  [`${m}_CoilLeft`, `${m}/CoilLengthRemaining`, `${m} coil length remaining (m)`]
]).concat([
  ['RF01_Torque', 'RF01-STANDS/DriveTorque', 'RF01 roll-former stands drive torque (%)'],
  ['CTL01_Strokes', 'CTL01/StrokesPerMin', 'CTL01 shear strokes per minute'],
  ['SL01_Tension', 'SL01-RECOILER/RecoilTension', 'SL01 recoiler tension (kN)'],
  ['RF01_Labels', 'RF01-TAGPRN/LabelsRemaining', 'RF01 tag printer labels remaining']
]);

export const ECOAT_NODES = [
  ['Line_State', 'Dip line State', 'Dip line state'],
  ['Line_InLine', 'Dip line CarriersInLine', 'Carriers in the dip line'],
  ['Line_Done', 'Dip line CarriersCompleted', 'Carriers completed'],
  ['Line_Rate', 'Dip line ThroughputPerHour', 'Throughput (carriers/h)'],
  ['T1_Temp', 'Tank T1 Alkaline clean Temperature', 'T1 alkaline clean temperature (°C)'],
  ['T3_Temp', 'Tank T3 Phosphate Temperature', 'T3 phosphate temperature (°C)'],
  ['T3_pH', 'Tank T3 Phosphate pH', 'T3 phosphate pH'],
  ['T7_State', 'Tank T7 E-coat State', 'T7 e-coat tank state'],
  ['T7_Temp', 'Tank T7 E-coat Temperature', 'T7 e-coat bath temperature (°C)'],
  ['T7_pH', 'Tank T7 E-coat pH', 'T7 e-coat bath pH'],
  ['T7_Cond', 'Tank T7 E-coat Conductivity', 'T7 e-coat bath conductivity (µS/cm)'],
  ['T7_Volts', 'Tank T7 E-coat RectifierVoltage', 'T7 rectifier voltage (V)'],
  ['T7_Amps', 'Tank T7 E-coat RectifierCurrent', 'T7 rectifier current (A)'],
  ['T7_Film', 'Tank T7 E-coat FilmBuild', 'T7 film build (µm)'],
  ['T7_Solids', 'Tank T7 E-coat SolidsPct', 'T7 bath solids (%)'],
  ['H1_State', 'Hoist 1 MotionState', 'Hoist 1 motion state'],
  ['H1_Pos', 'Hoist 1 Position', 'Hoist 1 position (m)'],
  ['H2_State', 'Hoist 2 MotionState', 'Hoist 2 motion state'],
  ['H2_Pos', 'Hoist 2 Position', 'Hoist 2 position (m)'],
  ['Oven_State', 'Cure oven State', 'Cure oven state'],
  ['Oven_Flash', 'Oven FLASH Temperature', 'Flash-off zone temperature (°C)'],
  ['Oven_Bake1', 'Oven BAKE-1 Temperature', 'Bake zone 1 temperature (°C)'],
  ['Oven_Bake1Sp', 'Oven BAKE-1 Setpoint', 'Bake zone 1 set point (°C)'],
  ['Oven_Bake2', 'Oven BAKE-2 Temperature', 'Bake zone 2 temperature (°C)']
];

const nodeSubs = (sub, device, nodes, tags, prefix) => nodes.map(([key, name, d]) => {
  const t = (tags || []).find(x => x.name === name);
  if (!t || !t.address?.path) { throw new Error(`${device}: the sim has no tag "${name}" (is it running with its default preset?)`); }
  const nodeId = `ns=1;s=${t.address.path}`;
  return { t: { id: key }, row: sub(device, key, `${prefix} ${name}`, 'nodeValues', { nodes: [nodeId], storeAndForward: false, continuousValues: true }, d) };
});

export const lineDevices = sub => [
  {
    id: 'simsCoilLine', name: 'sims: Coil processing plant (OPC UA)', driver: 'opcuaClient', uiPort: 7131, opcuaPort: 4850, opcuaPath: '/UA/PlantSim',
    description: 'Coil processing plant simulator (sims/apps/coil-line, opc.tcp://host.docker.internal:4850/UA/PlantSim): roll formers RF01 and RF02, cut-to-length line CTL01 and slitter SL01, each with its state, speed, counts and coil length remaining.',
    configuration: { endpoint: 'opc.tcp://host.docker.internal:4850/UA/PlantSim', applicationName: 'FuuzDeviceGateway', securityMode: 'None', securityPolicy: 'None' },
    async subscriptions(tags) { return nodeSubs(sub, this.id, COIL_NODES, tags, 'Coil plant'); }
  },
  {
    id: 'simsEcoatLine', name: 'sims: E-coat line (OPC UA)', driver: 'opcuaClient', uiPort: 7132, opcuaPort: 4870, opcuaPath: '/UA/PlantSim',
    description: 'E-coat line simulator (sims/apps/ecoat-line, opc.tcp://host.docker.internal:4870/UA/PlantSim): the dip line with its pretreatment and e-coat tanks and two hoists, and the cure oven zones.',
    configuration: { endpoint: 'opc.tcp://host.docker.internal:4870/UA/PlantSim', applicationName: 'FuuzDeviceGateway', securityMode: 'None', securityPolicy: 'None' },
    async subscriptions(tags) { return nodeSubs(sub, this.id, ECOAT_NODES, tags, 'E-coat'); }
  }
];
