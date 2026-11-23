// Connects to the e-coat module the way the device gateway would (anonymous, no security), reads nodes by id, subscribes to a few, and checks
// that the values are alive: the e-coat rectifier current follows the carrier in the tank, the hoists move, bath chemistry sits in range.
//   node client-check.mjs [opc.tcp://localhost:4850/UA/PlantSim] [seconds]
import { OPCUAClient, AttributeIds, TimestampsToReturn, SecurityPolicy, MessageSecurityMode, ClientSubscription, ClientMonitoredItem } from 'node-opcua';
import fs from 'node:fs';
const url = process.argv[2] || 'opc.tcp://localhost:4850/UA/PlantSim', seconds = Number(process.argv[3] || 25);
const tags = JSON.parse(fs.readFileSync(new URL('./tags.json', import.meta.url), 'utf8'));
const client = OPCUAClient.create({ applicationName: 'FuuzDeviceGateway', securityMode: MessageSecurityMode.None, securityPolicy: SecurityPolicy.None, endpointMustExist: false, connectionStrategy: { maxRetry: 2, initialDelay: 500 } });
await client.connect(url);
const session = await client.createSession();
const read = async (list) => (await session.read(list.map(t => ({ nodeId: t.nodeId, attributeId: AttributeIds.Value })))).map(r => r.value.value);
let fails = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };

// 1. every tag in tags.json exists and reads Good
const all = await session.read(tags.map(t => ({ nodeId: t.nodeId, attributeId: AttributeIds.Value })));
const bad = all.map((r, i) => (r.statusCode.isGood() ? null : tags[i].path)).filter(Boolean);
ok(bad.length === 0, tags.length + ' tags read Good' + (bad.length ? ' (bad: ' + bad.slice(0, 3).join(', ') + ')' : ''));

// 2. values sampled over time: the hoists move, the e-coat tank takes current when a carrier is in it, chemistry in range
const pick = (re) => tags.filter(t => re.test(t.path));
const t7 = pick(/T7-E-COAT\/(Occupied|RectifierCurrent|RectifierVoltage|FilmBuild|CarrierId|pH|Conductivity|Temperature)$/);
const hoist = pick(/HOIST[12]\/(Position|MotionState)$/);
const samples = [];
const end = Date.now() + seconds * 1000;
while (Date.now() < end) { samples.push({ t7: await read(t7), hoist: await read(hoist), at: Date.now() }); await new Promise(r => setTimeout(r, 1000)); }
const col = (arr, i) => arr.map(s => s[i]);
const hoistPos = hoist.map((_, i) => col(samples.map(s => s.hoist), i));
const moved = hoist.map((t, i) => (/Position/.test(t.name) ? new Set(hoistPos[i].map(v => Math.round(v))).size : 0)).some(n => n > 3);
ok(moved, 'hoist positions change over ' + seconds + ' s (' + hoist.filter(t => /Position/.test(t.name)).map((t, i) => t.module + ' ' + Math.min(...hoistPos[hoist.indexOf(t)]).toFixed(0) + '..' + Math.max(...hoistPos[hoist.indexOf(t)]).toFixed(0) + ' m').join(', ') + ')');
const idx = (n) => t7.findIndex(t => t.name === n);
const occ = samples.filter(s => s.t7[idx('Occupied')]), empty = samples.filter(s => !s.t7[idx('Occupied')]);
const aOcc = occ.length ? Math.max(...occ.map(s => s.t7[idx('RectifierCurrent')])) : 0, aEmpty = empty.length ? Math.max(...empty.map(s => s.t7[idx('RectifierCurrent')])) : 0;
ok(occ.length === 0 || aOcc > 50, 'e-coat rectifier current follows the carrier (occupied samples ' + occ.length + ', peak ' + aOcc.toFixed(0) + ' A; empty samples ' + empty.length + ', peak ' + aEmpty.toFixed(0) + ' A)');
ok(empty.length === 0 || aEmpty < 1, 'rectifier current is zero when the tank is empty');
const ph = samples.map(s => s.t7[idx('pH')]), cond = samples.map(s => s.t7[idx('Conductivity')]);
ok(Math.min(...ph) > 5.6 && Math.max(...ph) < 6.1, 'e-coat pH within 5.6 to 6.1 (' + Math.min(...ph).toFixed(2) + '..' + Math.max(...ph).toFixed(2) + ')');
ok(Math.min(...cond) > 1200 && Math.max(...cond) < 1800, 'e-coat conductivity within 1200 to 1800 uS/cm (' + Math.min(...cond).toFixed(0) + '..' + Math.max(...cond).toFixed(0) + ')');

// 3. a subscription (as the gateway uses) delivers changes
const sub = ClientSubscription.create(session, { requestedPublishingInterval: 500, requestedLifetimeCount: 60, requestedMaxKeepAliveCount: 10, maxNotificationsPerPublish: 100, publishingEnabled: true, priority: 1 });
let got = 0; const seen = new Set();
const mi = ClientMonitoredItem.create(sub, { nodeId: pick(/OVEN-BAKE-1\/Temperature$/)[0].nodeId, attributeId: AttributeIds.Value }, { samplingInterval: 500, discardOldest: true, queueSize: 10 }, TimestampsToReturn.Both);
mi.on('changed', (dv) => { got++; seen.add(dv.value.value.toFixed(2)); });
await new Promise(r => setTimeout(r, 6000));
ok(got >= 3 && seen.size >= 2, 'subscription on BAKE-1 temperature delivered ' + got + ' notifications, ' + seen.size + ' distinct values');
await sub.terminate();

// 4. control nodes are writable
const speedNode = tags.find(t => t.name === 'SimSpeed'), before = (await read([speedNode]))[0];
const w = await session.write({ nodeId: speedNode.nodeId, attributeId: AttributeIds.Value, value: { value: { dataType: 11, value: before } } });
ok(w.isGood(), 'SimSpeed is writable (rewrote ' + before + ')');
await session.close(); await client.disconnect();
console.log(fails ? fails + ' check(s) failed' : 'all checks passed');
process.exit(fails ? 1 : 0);
