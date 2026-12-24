/*
 * OPC UA integration: a node-opcua client against the fixture plant (RF01, MES-driven).
 *   browse path + node ids, EU/EURange on an analog item, quality Bad under an injected COMMS fault,
 *   a subscription on PLC/Facts/Ring, and RF01 driven CoilOn → LoadJob → LoadCutLine by WRITING
 *   PLC/Cmd/Request (as the gateway's opcuaWrite will): acks, Count facts summing to GoodCount
 *   growth, CutLineDone, a repeated seq ignored, a refused command → CommandFailed.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as opcua from 'node-opcua';
import { startServer } from '../src/main.mjs';
import { FIXTURES, HERE } from './lib/mini.mjs';

const { OPCUAClient, MessageSecurityMode, SecurityPolicy, AttributeIds, DataType, StatusCodes, makeBrowsePath, ClientSubscription, ClientMonitoredItem, TimestampsToReturn, NodeClass } = opcua;

const OPC_PORT = 24870, API_PORT = 24871;
const API = 'http://localhost:' + API_PORT;
const ENDPOINT = 'opc.tcp://localhost:' + OPC_PORT + '/UA/PlantSim';
const WU = 'ENT-ACME/SITE-DETROIT/AREA-ROLLFORM/LINE-RF/WC-RF01/RF01';
const id = p => 'ns=1;s=' + WU + '/' + p;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const post = async (p, body) => (await fetch(API + p, { method: 'POST', body: JSON.stringify(body) })).json();
const get = async p => (await fetch(API + p)).json();

let srv, client, session, sub;
const facts = new Map();       /* fact id → fact, from the Facts/Ring subscription */
let snapshots = 0;

const logged = [];
before(async () => {
  const stateFile = path.join(HERE, '..', '.tmp', 'opcua-test-state.json');
  fs.rmSync(stateFile, { force: true });
  srv = await startServer({ plantRoot: FIXTURES, stateFile, opcuaPort: OPC_PORT, controlPort: API_PORT, qdbHttp: null, defaults: { type: 'example', size: 'M', seed: 5, timeFactor: 60 }, logger: line => logged.push(String(line)) });
  /* no random failures or sensor faults during the protocol test */
  await post('/params', { faultRate: 0 });
  client = OPCUAClient.create({ applicationName: 'plant-sim-test', securityMode: MessageSecurityMode.None, securityPolicy: SecurityPolicy.None, endpointMustExist: false, connectionStrategy: { maxRetry: 3, initialDelay: 200 } });
  await client.connect(ENDPOINT);
  session = await client.createSession();
});

after(async () => {
  try { if (sub) { await sub.terminate(); } } catch { /* ignore */ }
  try { await session?.close(); await client?.disconnect(); } catch { /* ignore */ }
  await srv?.stop();
});

const read = async nodeId => session.read({ nodeId, attributeId: AttributeIds.Value });
const write = async (nodeId, value) => session.write({ nodeId, attributeId: AttributeIds.Value, value: { value: { dataType: DataType.String, value } } });

test('namespace index 1 is urn:plant-sim; browse path = Equipment codes; node id = ns=1;s=<path>', async () => {
  const nsArray = await read('ns=0;i=2255');
  assert.equal(nsArray.value.value[1], 'urn:plant-sim');
  const r = await session.translateBrowsePath(makeBrowsePath('RootFolder', '/Objects/1:ENT-ACME/1:SITE-DETROIT/1:AREA-ROLLFORM/1:LINE-RF/1:WC-RF01/1:RF01/1:RF01-STANDS/1:GearboxVibration'));
  assert.equal(r.statusCode.value, StatusCodes.Good.value);
  assert.equal(r.targets[0].targetId.toString(), 'ns=1;s=' + WU + '/RF01-STANDS/GearboxVibration');
  const st = await session.translateBrowsePath(makeBrowsePath('RootFolder', '/Objects/1:ENT-ACME/1:SITE-DETROIT/1:AREA-ROLLFORM/1:LINE-RF/1:WC-RF01/1:RF01/1:Status/1:StateName'));
  assert.equal(st.targets[0].targetId.toString(), id('Status/StateName'));
  const desc = await session.read({ nodeId: 'ns=1;s=' + WU, attributeId: AttributeIds.Description });
  assert.equal(desc.value.value.text, 'Roll forming line (fixture)', 'WorkUnit description = archetype name');
});

test('one session can hold one subscription per data point (the Fuuz gateway does this; node-opcua allows 10)', async () => {
  const caps = srv.opcua.server.engine.serverCapabilities;
  assert.ok(caps.maxSubscriptionsPerSession >= 400 && caps.maxSubscriptions >= caps.maxSubscriptionsPerSession, 'room for size L (346) on one session');
  const subs = [];
  try {
    for (let i = 0; i < 120; i++) {
      subs.push(await session.createSubscription2({ requestedPublishingInterval: 1000, requestedLifetimeCount: 100, requestedMaxKeepAliveCount: 10, publishingEnabled: false }));
    }
    assert.equal(subs.length, 120);
  } finally {
    for (const s of subs) { await s.terminate().catch(() => {}); }
  }
});

test('analog items carry EngineeringUnits and EURange', async () => {
  const br = await session.browse({ nodeId: id('RF01-STANDS/GearboxVibration'), referenceTypeId: 'HasProperty', includeSubtypes: true, nodeClassMask: 0, resultMask: 63 });
  const props = Object.fromEntries(br.references.map(r => [r.browseName.name, r.nodeId.toString()]));
  assert.ok(props.EURange && props.EngineeringUnits, 'has EURange and EngineeringUnits');
  const eu = await read(props.EngineeringUnits);
  assert.equal(eu.value.value.displayName.text, 'mm/s');
  const range = await read(props.EURange);
  assert.equal(range.value.value.low, 0);
  assert.equal(range.value.value.high, 20);
  const typeDef = await session.browse({ nodeId: id('RF01-STANDS/GearboxVibration'), referenceTypeId: 'HasTypeDefinition', resultMask: 63 });
  assert.equal(typeDef.references[0].nodeId.toString(), 'ns=0;i=2368', 'AnalogItemType');
});

test('a MES-driven line with no cut line is Starved / WAIT_JOB; values carry sim-time source timestamps', async () => {
  /* the live server starts on the wall clock: inside a planned shift break the line is PlannedDown instead (time of day,
     not a defect; seen 2026-10-07 at 09:00 Detroit) */
  const name = (await read(id('Status/StateName'))).value.value;
  const inBreak = name === 'PlannedDown';
  assert.equal(name, inBreak ? 'PlannedDown' : 'Starved');
  if (!inBreak) { assert.equal((await read(id('Status/Reason'))).value.value, 'WAIT_JOB'); }
  assert.equal((await read(id('Status/Mode'))).value.value, 'MesDriven');
  const st = await read(id('Status/State'));
  assert.equal(st.value.value, inBreak ? 7 : 4);
  assert.ok(st.sourceTimestamp instanceof Date);
});

test('quality goes Bad (BadNotConnected) under an injected COMMS fault, Good after NONE', async () => {
  const p = WU + '/RF01-STANDS/GearboxVibration';
  const r = await post('/sensor-fault', { path: p, fault: 'COMMS', holdSec: 3600 });
  assert.deepEqual(r.paths, [p]);
  let dv;
  for (let k = 0; k < 40; k++) { dv = await read('ns=1;s=' + p); if (dv.statusCode.value === StatusCodes.BadNotConnected.value) { break; } await sleep(50); }
  assert.equal(dv.statusCode.value, StatusCodes.BadNotConnected.value);
  await post('/sensor-fault', { path: p, fault: 'STALE', holdSec: 3600 });
  for (let k = 0; k < 40; k++) { dv = await read('ns=1;s=' + p); if (dv.statusCode.value === StatusCodes.UncertainLastUsableValue.value) { break; } await sleep(50); }
  assert.equal(dv.statusCode.value, StatusCodes.UncertainLastUsableValue.value);
  await post('/sensor-fault', { path: p, fault: 'NONE' });
  for (let k = 0; k < 40; k++) { dv = await read('ns=1;s=' + p); if (dv.statusCode.value === 0) { break; } await sleep(50); }
  assert.equal(dv.statusCode.value, 0);
});

test('subscribe to PLC/Facts/Ring and drive RF01 through the command mailbox', async () => {
  sub = ClientSubscription.create(session, { requestedPublishingInterval: 100, requestedMaxKeepAliveCount: 20, requestedLifetimeCount: 600, maxNotificationsPerPublish: 100, publishingEnabled: true, priority: 1 });
  const mi = ClientMonitoredItem.create(sub, { nodeId: id('PLC/Facts/Ring'), attributeId: AttributeIds.Value }, { samplingInterval: 100, discardOldest: true, queueSize: 100 }, TimestampsToReturn.Both);
  mi.on('changed', dv => { snapshots++; for (const f of JSON.parse(dv.value.value || '[]')) { facts.set(f.id, f); } });
  await sleep(500);
  assert.ok(snapshots >= 1, 'got the initial ring snapshot');

  const good0 = (await read(id('Status/GoodCount'))).value.value;
  const last0 = (await read(id('PLC/Cmd/LastSeq'))).value.value;
  const s = last0 + 1;
  const cmd = (seq, type, payload) => JSON.stringify({ seq, code: 'CMD-' + seq, type, payload });
  const lastResult = async () => JSON.parse((await read(id('PLC/Cmd/LastResult'))).value.value);

  let w = await write(id('PLC/Cmd/Request'), cmd(s, 'CoilOn', { lotNumber: 'TEST-LOT-1', materialCode: 'COIL-048-PM-CHAR', weightKg: 3000, thicknessMm: 0.48, widthMm: 1220 }));
  assert.equal(w.value, StatusCodes.Good.value);
  assert.equal((await read(id('PLC/Cmd/LastSeq'))).value.value, s);
  assert.equal((await lastResult()).status, 'Acknowledged');
  await write(id('PLC/Cmd/Request'), cmd(s + 1, 'LoadJob', { workOrderNumber: 'TEST-WO-2101', productCode: 'TRIM-048-CHAR' }));
  assert.equal((await lastResult()).status, 'Acknowledged');
  await write(id('PLC/Cmd/Request'), cmd(s + 2, 'LoadCutLine', { workOrderNumber: 'TEST-WO-2101', sequence: 1, lengthM: 3.6, quantity: 25 }));
  assert.equal((await lastResult()).status, 'Acknowledged');
  assert.equal((await read(id('Status/JobId'))).value.value, 'TEST-WO-2101');

  /* a gateway retry: same seq again (different body) → ignored */
  w = await write(id('PLC/Cmd/Request'), cmd(s + 2, 'CompleteJob', { workOrderNumber: 'TEST-WO-2101' }));
  assert.equal(w.value, StatusCodes.Good.value);
  assert.equal((await read(id('PLC/Cmd/LastSeq'))).value.value, s + 2, 'LastSeq unchanged');
  assert.equal((await read(id('Status/JobId'))).value.value, 'TEST-WO-2101', 'job still loaded');
  assert.ok(logged.some(x => /PLC\/Cmd\/Request: ignored, repeat \(seq /.test(x)), 'the ignored repeat is in the log');
  /* 0 never runs (LastSeq starts there): refused like any other bad seq */
  w = await write(id('PLC/Cmd/Request'), cmd(0, 'CompleteJob', { workOrderNumber: 'TEST-WO-2101' }));
  assert.equal(w.value, StatusCodes.BadInvalidArgument.value);

  /* refused: a coil is already mounted */
  await write(id('PLC/Cmd/Request'), cmd(s + 3, 'CoilOn', { lotNumber: 'TEST-LOT-2', weightKg: 3000, thicknessMm: 0.48, widthMm: 1220 }));
  const refused = await lastResult();
  assert.equal(refused.status, 'Failed');
  assert.equal(refused.seq, s + 3);
  /* malformed JSON is rejected at the write */
  w = await write(id('PLC/Cmd/Request'), '{not json');
  assert.equal(w.value, StatusCodes.BadInvalidArgument.value);

  /* run it fast: setup (12–25 sim-min) + thread + 25 pieces */
  await post('/params', { timeFactor: 600 });
  let done = null;
  for (let k = 0; k < 300 && !done; k++) { await sleep(100); done = [...facts.values()].find(f => f.type === 'CutLineDone'); }
  assert.ok(done, 'CutLineDone fact arrived through the subscription');
  assert.deepEqual({ wo: done.payload.workOrderNumber, seq: done.payload.sequence, pieces: done.payload.pieces }, { wo: 'TEST-WO-2101', seq: 1, pieces: 25 });
  await sleep(400);
  assert.equal((await read(id('Status/StateName'))).value.value, 'Starved', 'waits for the next cut line');
  assert.equal((await read(id('Status/Reason'))).value.value, 'WAIT_JOB');

  const all = [...facts.values()].sort((a, b) => a.seq - b.seq);
  const acks = all.filter(f => f.type === 'CommandAck' || f.type === 'CommandFailed');
  const bySeq = new Map();
  for (const a of acks) { bySeq.set(a.payload.commandSeq, (bySeq.get(a.payload.commandSeq) || []).concat(a.type)); }
  assert.deepEqual(bySeq.get(s), ['CommandAck']);
  assert.deepEqual(bySeq.get(s + 1), ['CommandAck']);
  assert.deepEqual(bySeq.get(s + 2), ['CommandAck'], 'the repeated seq produced no second ack');
  assert.deepEqual(bySeq.get(s + 3), ['CommandFailed']);
  assert.equal(all.find(f => f.payload.commandSeq === s + 3).payload.commandCode, 'CMD-' + (s + 3));

  const good1 = (await read(id('Status/GoodCount'))).value.value;
  const counts = all.filter(f => f.type === 'Count');
  const sum = counts.reduce((a, f) => a + f.payload.pieces, 0);
  assert.equal(sum, good1 - good0, 'sum of Count.pieces == GoodCount growth');
  assert.equal(good1 - good0, 25);
  for (const c of counts) {
    assert.equal(c.payload.workOrderNumber, 'TEST-WO-2101');
    assert.equal(c.payload.postingKey, c.id);
    assert.ok(c.payload.pieces + c.payload.scrapPieces <= 10, 'batches of at most countBatchPieces');
    assert.match(c.occurredAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  }
  /* fact ids: <WorkUnit>:<seq>, seq strictly increasing, no gaps in what we saw */
  for (let k = 1; k < all.length; k++) { assert.equal(all[k].seq, all[k - 1].seq + 1, 'contiguous seq'); }
  for (const f of all) { assert.equal(f.id, 'RF01:' + f.seq); assert.equal(f.workUnit, 'RF01'); }
  const factsSeq = (await read(id('PLC/Facts/Seq'))).value.value;
  assert.ok(factsSeq >= all[all.length - 1].seq);
  const ring = JSON.parse((await read(id('PLC/Facts/Ring'))).value.value);
  assert.ok(ring.length <= 64);
  const ev = JSON.parse((await read(id('Events/Ring'))).value.value);
  assert.ok(ev.length > 0 && ev.length <= 128);
  assert.match(ev[0].id, /^RF01:E\d+$/);
});

test('control API views agree with the wire', async () => {
  const m = await get('/machines/RF01');
  assert.equal(m.code, 'RF01');
  assert.equal(m.mode, 'mesDriven');
  assert.ok(m.signals.length === 29);
  assert.ok(m.commands.length >= 4);
  const csv = await (await fetch(API + '/tags?format=csv&subscription=B')).text();
  assert.equal(csv.trim().split('\n').length, 3, 'header + Facts/Seq + Facts/Ring');
  const tree = await get('/tree');
  assert.equal(tree.enterprise.code, 'ENT-ACME');
  assert.equal(tree.nodes[0].code, 'AREA-ROLLFORM');
  const health = await get('/');
  assert.equal(health.ok, true);
  assert.equal(health.plant.type, 'example');
  const host = await get('/host');
  assert.equal(host.simulator, true);
  assert.equal(host.sim.plant.type, 'example', '/host carries the active plant');
  assert.ok(host.hostLabel && host.container.cpu.cores >= 1);
});

test('control API v1.1: /state.plant, SSE state == /state body, plant event, unapplied tag list, CSV order, workUnit on records, limits', async () => {
  const st = await get('/state');
  assert.deepEqual(st.plant, { type: 'example', size: 'M', seed: 5 });
  const m = st.machines[0];
  assert.equal(m.nominalSpeed, 60, 'uow.thicknessMm 0.48 → 60 m/min');
  for (const k of ['code', 'name', 'path', 'areaCode', 'lineCode', 'archetype', 'mode', 'state', 'stateIndex', 'reason', 'stateSince', 'speed', 'nominalSpeed', 'speedUnit', 'phase', 'uow', 'job', 'goodCount', 'scrapCount', 'runHours', 'activeFailures', 'alarms', 'sensorFaults', 'factsSeq', 'eventsSeq', 'cmdLastSeq']) { assert.ok(k in m, 'MachineSummary.' + k); }
  /* SSE: first `state` event has exactly the /state keys */
  const ctl = new AbortController();
  const res = await fetch(API + '/stream', { signal: ctl.signal });
  const reader = res.body.getReader();
  let buf = '';
  while (!buf.includes('\n\n', buf.indexOf('event: state'))) { const { value } = await reader.read(); buf += new TextDecoder().decode(value); }
  const data = JSON.parse(buf.slice(buf.indexOf('event: state')).split('\n')[1].slice(6));
  assert.deepEqual(Object.keys(data), Object.keys(st));
  assert.deepEqual(Object.keys(data.machines[0]), Object.keys(st.machines[0]));
  ctl.abort();
  const csv = await (await fetch(API + '/tags?format=csv')).text();
  assert.equal(csv.split('\n')[0], 'nodeId,path,site,area,line,workunit,module,signal,dataType,unit,class,lo,hi,sampleMs,deadband,push,subscription,writable,standard');
  const unapplied = await get('/plant-types/example/tags?size=S&subscription=B');
  assert.equal(unapplied.length, 2);
  const ucsv = await (await fetch(API + '/plant-types/example/tags?size=S&format=csv')).text();
  assert.equal(ucsv.trim().split('\n').length, 30);
  for (const kind of ['events', 'facts', 'commands']) {
    const recs = await get('/' + kind + '?machine=RF01&limit=99999');
    assert.ok(recs.length > 0 && recs.length <= 2000);
    assert.ok(recs.every(r => r.workUnit === 'RF01'), kind + ' records carry workUnit');
  }
});

test('POST /plant rebuilds the address space (old nodes dropped, new plant served); SSE `plant` event after the swap', async () => {
  const ctl = new AbortController();
  const sse = await fetch(API + '/stream', { signal: ctl.signal });
  const reader = sse.body.getReader();
  const r = await fetch(API + '/plant', { method: 'POST', body: JSON.stringify({ type: 'example', size: 'S', seed: 9, modes: { RF01: 'autonomous' } }) });
  assert.equal(r.status, 202);
  const j = await r.json();
  assert.equal(j.size, 'S');
  let buf = '';
  while (!/event: plant\ndata: .*\n\n/.test(buf)) { const { value } = await reader.read(); buf += new TextDecoder().decode(value); }
  ctl.abort();
  assert.deepEqual(JSON.parse(buf.match(/event: plant\ndata: (.*)\n/)[1]), { type: 'example', size: 'S', seed: 9 });
  assert.equal((await read(id('Status/Mode'))).value.value, 'Autonomous');
  assert.equal((await read(id('PLC/Cmd/LastSeq'))).value.value, 0, 'fresh mailbox');
  const bad = await fetch(API + '/plant', { method: 'POST', body: JSON.stringify({ type: 'nope' }) });
  assert.equal(bad.status, 404);
});
