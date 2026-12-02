// E-coat line module for the plant sim: an OPC UA server whose nodes follow the plant sim's convention
//   ns=1;s=ENT-ACME/SITE-DETROIT/<area>/<line>/<unit>/<module>/<Signal>      (equipment codes in the path, signal last)
// so the platform's existing device subscriptions (type nodeValues, gateway device plant-sim-gateway.plantSimOpcua) and edge mapping rules
// can read it exactly like the coil line.
//   node ecoat-sim.mjs [--port 4850] [--path /UA/PlantSim] [--speed 1] [--spec]      --spec prints tags.json and exits
// Speed is a multiplier on the simulated clock (60 = one real minute per simulated hour). Writable nodes under .../Sim: SimSpeed, ScenarioFilmLow.
import fs from 'node:fs';
import { OPCUAServer, DataType, Variant, StatusCodes, SecurityPolicy, MessageSecurityMode } from 'node-opcua';
import { createWorld, TANKS, OVEN } from './world.mjs';

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : d; };
const PORT = Number(arg('--port', 4850)), PATH = arg('--path', '/UA/PlantSim'), SPEC = process.argv.includes('--spec');
const BASE = 'ENT-ACME/SITE-DETROIT/AREA-COATING/MOCK-LN-ECOAT';
const DIP = 'MOCK-ECOAT-DIP', OVN = 'MOCK-ECOAT-OVEN';
const world = createWorld();

// ---- simulated clock
let simSpeed = Number(arg('--speed', 1)), simAcc = 0, lastReal = Date.now();
const simMs = () => simAcc + (Date.now() - lastReal) * simSpeed;
const setSpeed = (v) => { simAcc = simMs(); lastReal = Date.now(); simSpeed = v; };
let snapCache = { k: -1, w: null };
const snap = () => { const ms = simMs(), k = Math.floor(ms / 250); if (snapCache.k !== k) { const min = ms / 60000, round = Math.floor(min / world.cycle.period); snapCache = { k, w: world.snapshot(min, ms / 1000, round), sec: ms / 1000 }; } return snapCache; };

// ---- signal metadata: data type, unit, expected range, and the platform's signal type
const META = {
  State: ['String', '', null, null, 'State'], Occupied: ['Boolean', '', null, null, 'Text'], CarrierId: ['String', '', null, null, 'Text'], DwellSeconds: ['Double', 's', 0, 600, 'Measurement'],
  Temperature: ['Double', 'degC', 0, 220, 'Measurement'], Level: ['Double', '%', 0, 100, 'Measurement'], pH: ['Double', 'pH', 0, 14, 'Measurement'], Conductivity: ['Double', 'uS/cm', 0, 8000, 'Measurement'],
  RectifierVoltage: ['Double', 'V', 0, 400, 'Measurement'], RectifierCurrent: ['Double', 'A', 0, 1500, 'Measurement'], FilmBuild: ['Double', 'um', 0, 40, 'Measurement'], SolidsPct: ['Double', '%', 0, 30, 'Measurement'],
  AnodeCellFlowLpm: ['Double', 'L/min', 0, 80, 'Measurement'], BathTurnovers: ['Double', 'turnovers/h', 0, 10, 'Measurement'], FreeAcidPoints: ['Double', 'points', 0, 3, 'Measurement'], TotalAcidPoints: ['Double', 'points', 0, 40, 'Measurement'],
  AcceleratorPoints: ['Double', 'points', 0, 6, 'Measurement'], AlkalinityPoints: ['Double', 'points', 0, 40, 'Measurement'],
  MotionState: ['String', '', null, null, 'Text'], Position: ['Double', 'm', 0, 90, 'Measurement'], LoadKg: ['Double', 'kg', 0, 6000, 'Measurement'], MovesCompleted: ['Int32', '', null, null, 'CountTotal'],
  Setpoint: ['Double', 'degC', 0, 220, 'Measurement'], BurnerOn: ['Boolean', '', null, null, 'Alarm'], FanSpeedPct: ['Double', '%', 0, 100, 'Speed'],
  CarriersInLine: ['Int32', '', null, null, 'Measurement'], CarriersCompleted: ['Int32', '', null, null, 'CountGood'], ThroughputPerHour: ['Double', 'carriers/h', 0, 20, 'Measurement'], CycleMinutes: ['Int32', 'min', null, null, 'Measurement'],
  ConveyorSpeed: ['Double', 'm/min', 0, 8, 'Speed'], CarriersInOven: ['Int32', '', null, null, 'Measurement'],
  SimSpeed: ['Double', 'x', 0.1, 600, 'Measurement'], ScenarioFilmLow: ['Boolean', '', null, null, 'Text'], SimClock: ['String', '', null, null, 'Text'],
};

// ---- tag list: one entry per node
const tags = [];
const add = (unit, mod, name, getter, extra) => { const m = META[name] || ['Double', '', null, null, 'Measurement']; const p = [BASE, unit, mod, name].filter(Boolean).join('/'); tags.push(Object.assign({ path: p, nodeId: 'ns=1;s=' + p, unit, module: mod || null, equipmentCode: mod || unit, name, dataType: m[0], unitText: m[1], min: m[2], max: m[3], signalType: m[4], writable: false, get: getter }, extra || {})); };
TANKS.forEach(k => { ['State', 'Occupied', 'CarrierId', 'DwellSeconds', 'Temperature', 'Level', 'pH', 'Conductivity'].concat(k.kind === 'ecoat' ? ['RectifierVoltage', 'RectifierCurrent', 'FilmBuild', 'SolidsPct', 'AnodeCellFlowLpm', 'BathTurnovers'] : k.kind === 'phosphate' ? ['FreeAcidPoints', 'TotalAcidPoints', 'AcceleratorPoints'] : k.kind === 'clean' ? ['AlkalinityPoints'] : []).forEach(n => add(DIP, k.code, n, () => { const s = snap(); return world.tankSignals(k, s.w, s.sec)[n]; })); });
[0, 1].forEach(c => ['State', 'MotionState', 'Position', 'CarrierId', 'LoadKg', 'MovesCompleted'].forEach(n => add(DIP, 'MOCK-ECOAT-HOIST' + (c + 1), n, () => { const s = snap(); return world.craneSignals(c, s.w, s.sec)[n]; })));
['State', 'CarriersInLine', 'CarriersCompleted', 'ThroughputPerHour', 'CycleMinutes'].forEach(n => add(DIP, null, n, () => { const s = snap(); return world.unitSignals(s.w, s.sec)['DIP'][n]; }));
OVEN.forEach((z, i) => ['State', 'Occupied', 'CarrierId', 'Setpoint', 'Temperature', 'BurnerOn', 'FanSpeedPct'].forEach(n => add(OVN, z.code, n, () => { const s = snap(); return world.ovenSignals(z, i, s.w, s.sec)[n]; })));
['State', 'ConveyorSpeed', 'CarriersInOven'].forEach(n => add(OVN, null, n, () => { const s = snap(); return world.unitSignals(s.w, s.sec)['OVEN'][n]; }));
add('Sim', null, 'SimSpeed', () => simSpeed, { writable: true, set: (v) => setSpeed(Math.max(0.1, Math.min(600, Number(v) || 1))) });
add('Sim', null, 'ScenarioFilmLow', () => world.state.filmLow, { writable: true, set: (v) => { world.state.filmLow = !!v; } });
add('Sim', null, 'SimClock', () => new Date(Date.UTC(2026, 10, 11, 11, 0, 0) + simMs()).toISOString());
tags.forEach(t => { t.equipmentCode = t.unit === 'Sim' ? null : t.equipmentCode; });

if (SPEC) {
  const spec = tags.map(t => ({ nodeId: t.nodeId, path: t.path, equipmentCode: t.equipmentCode, unit: t.unit, module: t.module, name: t.name, dataType: t.dataType, unitText: t.unitText, min: t.min, max: t.max, signalType: t.signalType, writable: t.writable }));
  fs.writeFileSync(new URL('./tags.json', import.meta.url), JSON.stringify(spec, null, 1) + '\n');
  console.log('wrote tags.json: ' + spec.length + ' tags, ' + new Set(spec.map(t => t.equipmentCode)).size + ' equipment codes');
  process.exit(0);
}

// ---- the server
const server = new OPCUAServer({ port: PORT, alternateHostname: (process.env.ECOAT_HOSTS || "ecoat-sim,localhost").split(","), maxAllowedSessionNumber: 500, maxConnectionsPerEndpoint: 500,
  // the Fuuz gateway opens one OPC UA subscription per device subscription (130 dip + 31 oven tags), and node-opcua's
  // default caps the whole server at 100: the 101st never completes, so the device never finishes initializing and
  // the gateway retries it every sync ("Logger ecoatSimOpcua already exists")
  serverCapabilities: { maxSubscriptions: 2000, maxSubscriptionsPerSession: 1000, maxMonitoredItems: 100000, maxMonitoredItemsPerSubscription: 10000 },
resourcePath: PATH, buildInfo: { productName: 'EcoatPlantSim', buildNumber: '0.1.0' }, securityPolicies: [SecurityPolicy.None], securityModes: [MessageSecurityMode.None], allowAnonymous: true });
await server.initialize();
const as = server.engine.addressSpace, ns = as.getOwnNamespace();
const objs = new Map();
const objFor = (path) => {
  if (objs.has(path)) return objs.get(path);
  const i = path.lastIndexOf('/'), name = i < 0 ? path : path.slice(i + 1), parent = i < 0 ? as.rootFolder.objects : objFor(path.slice(0, i));
  const o = ns.addObject({ organizedBy: parent, browseName: name, nodeId: 's=' + path });
  objs.set(path, o); return o;
};
const DT = { Double: DataType.Double, Boolean: DataType.Boolean, String: DataType.String, Int32: DataType.Int32 };
tags.forEach(t => {
  const parent = objFor(t.path.slice(0, t.path.lastIndexOf('/'))), dt = DT[t.dataType];
  const cast = (v) => (t.dataType === 'Int32' ? Math.round(v) | 0 : t.dataType === 'Boolean' ? !!v : t.dataType === 'String' ? String(v) : Number(v));
  const value = { get: () => new Variant({ dataType: dt, value: cast(t.get()) }) };
  if (t.writable) value.set = (variant) => { t.set(variant.value); return StatusCodes.Good; };
  ns.addVariable({ componentOf: parent, nodeId: 's=' + t.path, browseName: t.name, dataType: t.dataType, minimumSamplingInterval: 500, value, accessLevel: t.writable ? 'CurrentRead | CurrentWrite' : 'CurrentRead', userAccessLevel: t.writable ? 'CurrentRead | CurrentWrite' : 'CurrentRead' });
});
await server.start();
console.log('E-coat plant sim module up: ' + server.getEndpointUrl() + ' with ' + tags.length + ' tags (ns=1;s=' + BASE + '/...), simulated speed x' + simSpeed + ', cycle ' + world.cycle.period + ' simulated minutes (' + world.cycle.planned + ' carriers).');
setInterval(() => {
  const s = snap(), w = s.w, t7 = TANKS.find(k => k.kind === 'ecoat'), e = world.tankSignals(t7, w, s.sec);
  console.log('sim ' + new Date(Date.UTC(2026, 10, 11, 11, 0, 0) + simMs()).toISOString().slice(11, 19) + '  carriers in line ' + w.carriersInLine + '  hoists ' + w.cranes.map(c => c.state + '@' + c.pos.toFixed(1)).join(' / ') + '  e-coat ' + (e.Occupied ? e.CarrierId + ' ' + e.RectifierCurrent.toFixed(0) + ' A film ' + e.FilmBuild.toFixed(1) + ' um' : 'empty'));
}, 10000).unref?.();
process.on('SIGINT', async () => { await server.shutdown(1000); process.exit(0); });
