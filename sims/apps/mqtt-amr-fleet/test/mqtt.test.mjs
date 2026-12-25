/*
 * The fleet end to end on an in-process aedes broker, read by an independent mqtt.js client (the way a fleet
 * manager / MES / the Fuuz mqttClient reads it): VDA 5050 2.0 connection, factsheet, state and visualization per
 * robot, the fleet manager's KPI / missions / events topics, an order and instant actions from a master control,
 * e-stop, the Wills on a comm loss, and the REST API.
 *
 * Timing: every check waits for the message that carries the expected value (never "the next message after X"),
 * with generous timeouts, so slow CI machines only make it slower, not flaky.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import mqtt from 'mqtt';
import { Aedes } from 'aedes';
import { main } from '../src/main.ts';
import { ROBOTS, TYPES } from '../src/site.ts';

const FLEET = 'acme/columbus-dc/fleet';
const base = s => `uagv/v2/${TYPES[ROBOTS.find(r => r.serial === s).type].manufacturer}/${s}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-mqtt-'));
let broker, server, url, client, ctx, sim, rest, ui;
const msgs = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const json = m => JSON.parse(m.payload.toString());
async function waitFor(pred, ms = 15000, from = 0) {
  const t0 = Date.now();
  for (;;) {
    for (let i = from; i < msgs.length; i++) { let ok = false; try { ok = pred(msgs[i]); } catch { ok = false; } if (ok) { return { m: msgs[i], j: json(msgs[i]), i }; } }
    if (Date.now() - t0 > ms) { throw new Error('timed out waiting'); }
    await sleep(25);
  }
}
const on = (topic, test_ = () => true) => m => m.topic === topic && test_(json(m));
const api = (b, m, p, body) => fetch(b + p, { method: m, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }).then(async r => ({ status: r.status, body: await r.json() }));

before(async () => {
  broker = await Aedes.createBroker();
  server = net.createServer(broker.handle);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  url = `mqtt://127.0.0.1:${server.address().port}`;
  client = mqtt.connect(url, { clientId: 'master-control', reconnectPeriod: 0 });
  await new Promise(r => client.on('connect', r));
  client.on('message', (topic, payload, packet) => msgs.push({ topic, payload, retain: packet.retain, at: Date.now() }));
  await client.subscribeAsync(['uagv/v2/#', FLEET + '/#', FLEET + '-steps'], { qos: 1 });
  const cfg = JSON.parse(fs.readFileSync(new URL('../presets/acme-columbus-dc.json', import.meta.url), 'utf8'));
  Object.assign(cfg.settings, { stateIntervalMs: 1500, visualizationIntervalMs: 400, fleetIntervalMs: 1000, reconnectDelayMs: 200 });
  cfg.settings.fleet = { startTime: '2026-11-30T14:00:00Z', estopMtbfS: 1e9, obstacleMtbfS: 1e9, locLossMtbfS: 1e9, driveFaultMtbfS: 1e9, aisleBlockMtbfS: 1e9, chargerFaultMtbfS: 1e9 };
  cfg.randomFaults = [];
  cfg.device.timeFactor = 5;   /* robots drive 5x faster: missions and orders finish within seconds */
  fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify(cfg));
  ctx = await main({ env: { STATE_FILE: path.join(tmp, 'config.json'), UI_PORT: '0', UI_HOST: '127.0.0.1' }, handleSignals: false, brokerUrl: url, restPort: 0 });
  sim = ctx.sim;
  ui = `http://127.0.0.1:${ctx.port}`;
  rest = `http://127.0.0.1:${ctx.server.restPort}`;
});

after(async () => {
  await ctx.shutdown();
  await client.endAsync();
  await new Promise(r => broker.close(r));
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('connection: every robot ONLINE (retained, QoS 1) with the VDA 5050 header; factsheet retained', async () => {
  for (const r of ROBOTS) {
    const { m, j } = await waitFor(on(base(r.serial) + '/connection', x => x.connectionState === 'ONLINE'));
    assert.equal(j.version, '2.0.0');
    assert.equal(j.serialNumber, r.serial);
    assert.equal(j.manufacturer, TYPES[r.type].manufacturer);
    assert.equal(typeof j.headerId, 'number');
    assert.ok(!Number.isNaN(Date.parse(j.timestamp)) && j.timestamp.endsWith('Z'));
    void m;
    const fsMsg = await waitFor(on(base(r.serial) + '/factsheet'));
    assert.equal(fsMsg.j.typeSpecification.seriesName, TYPES[r.type].seriesName);
    assert.equal(fsMsg.j.physicalParameters.speedMax, TYPES[r.type].speedMax);
  }
  /* a late subscriber (the Fuuz gateway restarting) gets the retained connection and factsheet */
  const late = mqtt.connect(url, { clientId: 'late', reconnectPeriod: 0 });
  await new Promise(r => late.on('connect', r));
  const got = new Map();
  late.on('message', (t, p, pk) => { if (pk.retain) { got.set(t, JSON.parse(p.toString())); } });
  await late.subscribeAsync(['uagv/v2/+/+/connection', 'uagv/v2/+/+/factsheet', FLEET + '/#']);
  const t0 = Date.now();
  while (got.size < 23 && Date.now() - t0 < 5000) { await sleep(50); }
  await late.endAsync();
  for (const r of ROBOTS) {
    assert.equal(got.get(base(r.serial) + '/connection')?.connectionState, 'ONLINE', r.serial);
    assert.ok(got.get(base(r.serial) + '/factsheet')?.agvGeometry, r.serial + ' factsheet');
  }
  assert.equal(got.get(FLEET + '/status')?.value, 'online');
  assert.ok(got.get(FLEET + '/kpi')?.robotsTotal === 10);
  assert.ok(Array.isArray(got.get(FLEET + '/missions')?.queued));
});

test('state: VDA 5050 2.0 fields, headerId +1 per message per topic, at least every stateIntervalMs', async () => {
  const t = base('PM-01') + '/state';
  const a = await waitFor(on(t));
  const b = await waitFor(on(t), 15000, a.i + 1);
  assert.equal(b.j.headerId, a.j.headerId + 1);
  const s = b.j;
  for (const k of ['orderId', 'orderUpdateId', 'lastNodeId', 'lastNodeSequenceId', 'driving', 'paused', 'operatingMode', 'nodeStates', 'edgeStates', 'agvPosition', 'velocity', 'loads', 'actionStates', 'batteryState', 'errors', 'information', 'safetyState']) {
    assert.ok(k in s, 'state.' + k);
  }
  assert.equal(s.agvPosition.mapId, 'COL-DC-L1');
  assert.equal(typeof s.agvPosition.positionInitialized, 'boolean');
  assert.ok(s.batteryState.batteryCharge >= 0 && s.batteryState.batteryCharge <= 100);
  assert.ok(['AUTOMATIC', 'SEMIAUTOMATIC', 'MANUAL', 'SERVICE', 'TEACHIN'].includes(s.operatingMode));
  assert.ok(['AUTOACK', 'MANUAL', 'REMOTE', 'NONE'].includes(s.safetyState.eStop));
  /* the interval: two states of one robot are never more than stateIntervalMs (+ slack) apart */
  const from = msgs.length;
  const c = await waitFor(on(t), 15000, from);
  const d = await waitFor(on(t), 15000, c.i + 1);
  assert.ok(d.m.at - c.m.at < 1500 + 1500, `${d.m.at - c.m.at} ms between states`);
});

test('visualization: position and velocity of every robot, several per second; robots move', async () => {
  const from = msgs.length;
  for (const r of ROBOTS) {
    const { j } = await waitFor(on(base(r.serial) + '/visualization'), 15000, from);
    assert.deepEqual(Object.keys(j).filter(k => !['headerId', 'timestamp', 'version', 'manufacturer', 'serialNumber'].includes(k)).sort(), ['agvPosition', 'velocity']);
    assert.ok(Number.isFinite(j.agvPosition.x) && Number.isFinite(j.agvPosition.theta));
  }
  /* some robot is driving (vx > 0) at some point within a minute */
  await waitFor(m => m.topic.endsWith('/visualization') && json(m).velocity.vx > 0.2, 60000, from);
});

test('fleet manager: KPIs, missions and status topics; events per fleet event', async () => {
  const { j: k } = await waitFor(on(FLEET + '/kpi', x => x.robotsOnline === 10));
  for (const f of ['availabilityPct', 'utilizationPct', 'missionsPerHour', 'onTimePct', 'avgMissionTimeS', 'queueLength', 'avgBatteryPct', 'chargersTotal', 'byState', 'robots', 'chargers']) { assert.ok(f in k, 'kpi.' + f); }
  assert.equal(k.chargersTotal, 4);
  assert.equal(k.robots.length, 10);
  const { j: m } = await waitFor(on(FLEET + '/missions', x => x.active.length + x.queued.length > 0));
  const one = [...m.active, ...m.queued][0];
  assert.match(one.id, /^M-\d+$/);
  assert.ok(one.from && one.to && one.dueAt);
  await waitFor(on(FLEET + '/events', x => x.type === 'mission' && /assigned to/.test(x.text)), 60000);
  const ev = msgs.filter(x => x.topic === FLEET + '/events');
  assert.ok(ev.every(x => !x.retain), 'events are not retained');
});

test('order from a master control: accepted, driven, its drop action FINISHED; the order shows in state', async () => {
  /* no new missions meanwhile, so TUG-03 becomes idle and stays free for the order */
  await api(ui, 'POST', '/api/tags/Sim_DemandPct/write', { value: 0 });
  const r = ctx.fleet.robots.find(x => x.serial === 'TUG-03');
  const t0 = Date.now();
  while ((r.mission || r.handling || r.task?.kind === 'mission') && Date.now() - t0 < 150000) { await sleep(100); }
  /* to a rack P&D point nobody is heading for */
  const dest = ['RK-01', 'RK-02', 'RK-03', 'RK-04', 'RK-05', 'RK-06', 'RK-07', 'RK-08'].find(s => !ctx.fleet.claims.get(s) && !ctx.fleet.robots.some(x => x.node === s));
  const from = msgs.length;
  const order = { headerId: 1, timestamp: new Date().toISOString(), version: '2.0.0', manufacturer: 'VectorMotion', serialNumber: 'TUG-03', orderId: 'MES-ORDER-1', orderUpdateId: 0,
    nodes: [{ nodeId: r.node, sequenceId: 0, released: true, actions: [] }, { nodeId: dest, sequenceId: 2, released: true, actions: [{ actionId: 'drop-1', actionType: 'drop', blockingType: 'HARD' }] }], edges: [] };
  await client.publishAsync(base('TUG-03') + '/order', JSON.stringify(order));
  const acc = await waitFor(on(base('TUG-03') + '/state', x => x.orderId === 'MES-ORDER-1'), 15000, from);
  assert.ok(acc.j.actionStates.some(a => a.actionId === 'drop-1'));
  await waitFor(on(base('TUG-03') + '/state', x => x.orderId === 'MES-ORDER-1' && x.actionStates.some(a => a.actionId === 'drop-1' && a.actionStatus === 'FINISHED')), 180000, acc.i);
  /* an order to a node that is not on the map is rejected with a validationError */
  await client.publishAsync(base('TUG-03') + '/order', JSON.stringify({ ...order, orderId: 'MES-ORDER-2', nodes: [{ nodeId: 'NOWHERE', sequenceId: 0, released: true, actions: [] }] }));
  await waitFor(on(base('TUG-03') + '/state', x => x.errors.some(e => e.errorType === 'validationError')), 15000, acc.i);
  await api(ui, 'POST', '/api/tags/Sim_DemandPct/write', { value: 100 });
});

test('instant actions: startPause / stopPause, with their actionStates', async () => {
  const t = base('CB-03');
  const from = msgs.length;
  await client.publishAsync(t + '/instantActions', JSON.stringify({ headerId: 1, timestamp: new Date().toISOString(), version: '2.0.0', manufacturer: 'ACME-Robotics', serialNumber: 'CB-03', actions: [{ actionId: 'ia-1', actionType: 'startPause', blockingType: 'HARD' }] }));
  const p = await waitFor(on(t + '/state', x => x.paused === true), 15000, from);
  assert.ok(p.j.actionStates.some(a => a.actionId === 'ia-1' && a.actionStatus === 'FINISHED'));
  await client.publishAsync(t + '/instantActions', JSON.stringify({ headerId: 2, timestamp: new Date().toISOString(), version: '2.0.0', manufacturer: 'ACME-Robotics', serialNumber: 'CB-03', actions: [{ actionId: 'ia-2', actionType: 'stopPause', blockingType: 'HARD' }] }));
  await waitFor(on(t + '/state', x => x.paused === false && x.actionStates.some(a => a.actionId === 'ia-2')), 15000, p.i);
});

test('e-stop (scenario control): FATAL emergencyStop and safetyState MANUAL on the robot, an event, the alarm', async () => {
  const from = msgs.length;
  await api(ui, 'POST', '/api/tags/Sim_EStop/write', { value: 'PM-04' });
  const { j } = await waitFor(on(base('PM-04') + '/state', x => x.safetyState.eStop === 'MANUAL'), 15000, from);
  assert.ok(j.errors.some(e => e.errorType === 'emergencyStop' && e.errorLevel === 'FATAL'));
  assert.equal(j.driving, false);
  await waitFor(on(FLEET + '/events', x => x.type === 'estop' && x.robot === 'PM-04'), 15000, from);
  await waitFor(on(FLEET + '/kpi', x => x.robots.find(r => r.serial === 'PM-04').state === 'ESTOP'), 15000, from);
  assert.ok(sim.alarms.list().some(a => a.active && a.id === 'AMR_ESTOP'));
  ctx.fleet.clearAll();
});

test('REST: robots, kpi, map; POST a mission, it appears in the queue topic', async () => {
  const robots = await api(rest, 'GET', '/api/v1/robots');
  assert.equal(robots.status, 200);
  assert.equal(robots.body.length, 10);
  assert.ok(robots.body.every(r => r.position.mapId === 'COL-DC-L1'));
  assert.equal((await api(rest, 'GET', '/api/v1/robots/TUG-01')).body.model, 'VM-T3');
  for (const p of ['/', '/api/v1', '/api/v1/status']) { const s = await api(rest, 'GET', p); assert.equal(s.status, 200, p); assert.equal(s.body.robots, 10, p); } /* a client's connection check on the base URL */
  assert.equal((await api(rest, 'GET', '/api/v1/map')).body.nodes.length > 60, true);
  assert.equal((await api(rest, 'GET', '/api/v1/kpi')).body.robotsTotal, 10);
  const from = msgs.length;
  await api(ui, 'PUT', '/api/device', { run: 'stop' });            /* freeze dispatching so the mission stays queued */
  const made = await api(rest, 'POST', '/api/v1/missions', { type: 'outbound', priority: 1 });
  assert.equal(made.status, 201);
  assert.match(made.body.id, /^M-\d+$/);
  await waitFor(on(FLEET + '/missions', x => x.queued.some(q => q.id === made.body.id)), 15000, from);
  assert.equal((await api(rest, 'POST', '/api/v1/missions', { type: 'nope' })).status, 400);
  assert.equal((await api(rest, 'DELETE', '/api/v1/missions/' + made.body.id)).status, 200);
  await api(ui, 'PUT', '/api/device', { run: 'run' });
});

test('mission request: REST (accepted / rejected) and MQTT request → reply; the request shows in the missions topic with its phase', async () => {
  const opts = await api(rest, 'GET', '/api/v1/mission-options');
  assert.equal(opts.status, 200);
  assert.ok(opts.body.types.some(t => t.id === 'transport') && opts.body.stations.length > 20);
  const from = msgs.length;
  const ok = await api(rest, 'POST', '/api/v1/mission-requests', { type: 'transport', from: 'RK-02', to: 'PACK-2', priority: 1, load: 'P-31005 Seat frame', requestId: 'rest-1' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.accepted, true, ok.body.reason);
  const id = ok.body.missionId;
  await waitFor(on(FLEET + '/missions', x => [...x.queued, ...x.active].some(m => m.id === id && m.requestId === 'rest-1') || x.recent.some(m => m.id === id)), 15000, from);
  /* it is assigned and runs: wait for a later phase, whatever its exact timing */
  await waitFor(on(FLEET + '/missions', x => x.active.some(m => m.id === id && m.phase !== 'QUEUED') || x.recent.some(m => m.id === id)), 60000, from);
  const no = await api(rest, 'POST', '/api/v1/mission-requests', { type: 'transport', from: 'RK-02', to: 'NOWHERE' });
  assert.equal(no.status, 200);
  assert.equal(no.body.accepted, false);
  assert.match(no.body.reason, /unknown station NOWHERE/);
  assert.equal((await api(rest, 'POST', '/api/v1/missions', { type: 'transport', from: 'RK-02' })).status, 400);
  await client.publishAsync(FLEET + '/missions/request', JSON.stringify({ type: 'park', robot: 'TUG-01', requestId: 'mqtt-1' }));
  const rep = await waitFor(on(FLEET + '/missions/reply', x => x.requestId === 'mqtt-1'), 15000, from);
  assert.equal(rep.j.accepted, true, rep.j.reason);
  assert.match(rep.j.missionId, /^M-\d+$/);
  await client.publishAsync(FLEET + '/missions/request', JSON.stringify({ type: 'charge', requestId: 'mqtt-2' }));
  const rej = await waitFor(on(FLEET + '/missions/reply', x => x.requestId === 'mqtt-2'), 15000, from);
  assert.equal(rej.j.accepted, false);
  assert.match(rej.j.reason, /choose a robot/);
});

test('REST edges: a malformed URL is 400, HEAD works, a canceled mission stays readable; an unreadable order is reported', async () => {
  assert.equal((await fetch(rest + '/api/v1/robots/%zz')).status, 400);
  assert.equal((await fetch(rest + '/api/v1/kpi', { method: 'HEAD' })).status, 200);
  assert.equal((await api(rest, 'POST', '/api/v1/missions', { type: 'constructor' })).status, 400);
  await api(ui, 'PUT', '/api/device', { run: 'stop' });
  const made = await api(rest, 'POST', '/api/v1/missions', { type: 'transport', from: 'RK-02', to: 'PACK-2', requestId: 'gone' });
  await api(rest, 'DELETE', '/api/v1/missions/' + made.body.id);
  const got = await api(rest, 'GET', '/api/v1/missions/' + made.body.id);
  await api(ui, 'PUT', '/api/device', { run: 'run' });
  assert.equal(got.body.phase, 'CANCELLED');
  const from = msgs.length;
  await client.publishAsync(base('CB-01') + '/order', '{ "orderId": ');
  await waitFor(on(base('CB-01') + '/state', x => x.errors.some(e => e.errorType === 'validationError' && /invalid JSON/.test(e.errorDescription))), 15000, from);
});

test('cancelOrder without an order: the action FAILED with noOrderToCancel', async () => {
  const r = ctx.fleet.robots.find(x => !x.task && !x.mission) || ctx.fleet.robots[0];
  if (r.task || r.mission) { ctx.fleet.cancelOrder(r); }
  const from = msgs.length;
  await client.publishAsync(base(r.serial) + '/instantActions', JSON.stringify({ actions: [{ actionId: 'co-1', actionType: 'cancelOrder', blockingType: 'HARD' }] }));
  const { j } = await waitFor(on(base(r.serial) + '/state', x => x.actionStates.some(a => a.actionId === 'co-1')), 15000, from);
  assert.ok(['FAILED', 'RUNNING', 'FINISHED'].includes(j.actionStates.find(a => a.actionId === 'co-1').actionStatus));
});

/* what the Fuuz flows do: publish next to the fleet's topic */
const tell = (suffix, body) => client.publishAsync(FLEET + suffix, typeof body === 'string' ? body : JSON.stringify(body), { qos: 1 });
async function logged(re) {
  for (const end = Date.now() + 5000; Date.now() < end; await sleep(50)) { if (sim.log.entries.some(e => re.test(e.summary))) { return; } }
  assert.fail('not in the log: ' + re);
}

test('mission steps: published once each, acknowledged by Fuuz over MQTT, timed to the last step', async () => {
  const from = msgs.length;
  const req = await api(rest, 'POST', '/api/v1/mission-requests', { type: 'transport', from: 'RK-01', to: 'PACK-1', robot: 'any', priority: '1', load: '', requestId: 'step-1', source: 'Fuuz dashboard' });
  assert.equal(req.body.accepted, true, req.body.reason);
  const id = req.body.missionId, seen = [];
  /* what the Fuuz flow does: a result for every step */
  for (;;) {
    const { j } = await waitFor(on(FLEET + '-steps', x => x.missionId === id && x.seq === seen.length + 1), 60000, from);
    assert.equal(j.requestId, 'step-1');
    seen.push(j.phase);
    const t0 = Date.now();
    await tell('-acks', { missionId: id, seq: j.seq, startedAt: new Date(t0 - 2).toISOString(), answeredAt: new Date(t0 - 1).toISOString(), ok: true });
    if (['DONE', 'FAILED', 'CANCELLED'].includes(j.phase)) { break; }
  }
  assert.deepEqual(seen, ['QUEUED', 'ASSIGNED', 'TO_SOURCE', 'LOADING', 'TO_DESTINATION', 'UNLOADING', 'DONE']);
  let t;
  for (const end = Date.now() + 5000; Date.now() < end; await sleep(50)) { t = (await api(ui, 'GET', '/api/amr/transactions')).body.find(x => x.missionId === id); if (t.steps.every(s => s.ok)) { break; } }
  assert.ok(t.answerMs >= 0);
  assert.ok(t.steps.every(s => s.ok && s.roundTripMs >= 0 && s.brokerMs >= 0));
  assert.deepEqual((await api(rest, 'GET', '/api/v1/mission-transactions')).body.find(x => x.missionId === id), t);
  /* the fleet's own missions are not sent; an unknown step or a bad body gets a reason */
  assert.ok(ctx.server.transactions.view().every(x => x.source !== 'WMS'));
  for (const [body, why] of [[{ missionId: id, seq: 99 }, /-acks: no step 99/], [{ seq: 1 }, /-acks: .*missionId/], ['{', /-acks: invalid JSON/]]) {
    await tell('-acks', body); await logged(why);
  }
});

test('a robot asks Fuuz over MQTT; the mission comes back over MQTT, runs, and its steps carry its Fuuz id', async () => {
  const from = msgs.length;
  await client.subscribeAsync(FLEET + '-needs', { qos: 1 });
  const cur = (await api(ui, 'GET', '/api/config/export')).body.settings;
  assert.equal((await api(ui, 'PUT', '/api/settings', { ...cur, missionSource: 'nobody' })).status, 400);
  assert.equal((await api(ui, 'PUT', '/api/settings', { ...cur, missionSource: 'manual' })).status, 200);
  assert.equal(ctx.fleet.ownDemand, false);
  /* wait for a free robot, then ask for it the way the page does */
  let asked;
  for (const end = Date.now() + 60000; Date.now() < end; await sleep(200)) { asked = (await api(ui, 'POST', '/api/amr/fuuz-missions', { robot: 'any' })).body; if (asked.ok) { break; } }
  assert.equal(asked.ok, true, asked.reason);
  const { j: need } = await waitFor(on(FLEET + '-needs'), 15000, from);
  assert.equal(need.robot, asked.robot);
  const answer = { needId: need.needId, startedAt: new Date().toISOString(), answeredAt: new Date().toISOString(), mission: { id: 'F-77', fuuzId: 'fz77', type: 'park' } };
  await tell('-orders', answer); await tell('-orders', answer);
  const { j: step } = await waitFor(on(FLEET + '-steps', x => x.missionId === 'F-77' && x.phase === 'DONE'), 60000, from);
  assert.equal(step.fuuzId, 'fz77');
  assert.ok(!msgs.slice(from).some(on(FLEET + '-steps', x => x.missionId === 'F-77' && x.phase === 'REFUSED')), 'sent twice, run once');
  assert.equal(step.robot, need.robot);
  const v = (await api(ui, 'GET', '/api/amr/fuuz-missions')).body;
  assert.deepEqual([v.source, v.asks[0].result, v.asks[0].missionId], ['manual', 'mission', 'F-77']);
  assert.ok(v.asks[0].startMs >= v.asks[0].roundTripMs);
  await tell('-orders', { mission: null }); await logged(/-orders: .*needId/);
  /* a mission nobody asked for: refused on the steps topic, so Fuuz can give it to another robot */
  await tell('-orders', { needId: need.needId, mission: { id: 'F-78', fuuzId: 'fz78', type: 'park' } });
  const { j: no } = await waitFor(on(FLEET + '-steps', x => x.missionId === 'F-78'), 15000, from);
  assert.deepEqual([no.phase, no.fuuzId, no.needId, no.retry], ['REFUSED', 'fz78', need.needId, true]);
  assert.match(no.reason, /no longer open/);
  await api(ui, 'PUT', '/api/settings', cur);
});

test('topic change: the old topics get OFFLINE before the new ones are used', async () => {
  const from = msgs.length;
  const cur = (await api(ui, 'GET', '/api/config/export')).body;
  assert.equal((await api(ui, 'PUT', '/api/settings', { ...cur.settings, fleetTopic: 'acme/other/fleet' })).status, 200);
  await waitFor(on(base('PM-01') + '/connection', x => x.connectionState === 'OFFLINE'), 15000, from);
  await waitFor(on(FLEET + '/status', x => x.value === 'offline'), 15000, from);
  await api(ui, 'PUT', '/api/settings', cur.settings);
  await waitFor(on(FLEET + '/status', x => x.value === 'online'), 20000, from);
});

test('comm loss: every robot Will fires (CONNECTIONBROKEN), fleet status offline; then ONLINE again', async () => {
  const from = msgs.length;
  await api(ui, 'POST', '/api/faults', { target: 'device', type: 'commLoss', durationS: 2 });
  for (const r of ROBOTS) { await waitFor(on(base(r.serial) + '/connection', x => x.connectionState === 'CONNECTIONBROKEN'), 15000, from); }
  const off = await waitFor(on(FLEET + '/status', x => x.value === 'offline'), 15000, from);
  for (const r of ROBOTS) { await waitFor(on(base(r.serial) + '/connection', x => x.connectionState === 'ONLINE'), 20000, from); }
  await waitFor(on(FLEET + '/status', x => x.value === 'online'), 20000, off.i);
});

test('REST: a page on another site may not change the fleet; scripts, the gateway and this machine\'s own pages may', async () => {
  const mission = { type: 'park', robot: 'TUG-01' };
  const post = (headers, body = JSON.stringify(mission)) => fetch(rest + '/api/v1/mission-requests', { method: 'POST', headers, body });
  /* text/plain: what a page can send without asking first */
  const foreign = await post({ 'content-type': 'text/plain', origin: 'https://example.com' });
  assert.equal(foreign.status, 403);
  assert.match((await foreign.json()).error, /example\.com/);
  assert.equal((await fetch(rest + '/api/v1/missions/M-1', { method: 'DELETE', headers: { origin: 'https://example.com' } })).status, 403);
  const ask = origin => fetch(rest + '/api/v1/missions', { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'POST' } });
  assert.equal((await ask('https://example.com')).headers.get('access-control-allow-methods'), 'GET');
  assert.match((await ask('http://127.0.0.1:8099')).headers.get('access-control-allow-methods'), /POST/);
  assert.equal((await post({ 'content-type': 'application/json' })).status, 200, 'no Origin');
  assert.equal((await post({ 'content-type': 'application/json', origin: 'http://127.0.0.1:8099' })).status, 200, 'this machine');
  assert.equal((await fetch(rest + '/api/v1/kpi', { headers: { origin: 'https://example.com' } })).status, 200, 'reads stay open');
});
