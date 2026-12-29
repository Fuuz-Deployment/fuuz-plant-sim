/*
 * Re-applying a plant keeps the OPC UA address space (contracts/namespace.md: NodeIds are stable across
 * re-applies). A real node-opcua client holds monitored items while POST /plant runs:
 *   same plant again      → the items keep receiving Good notifications (no BadNodeIdInvalid)
 *   a smaller plant (S)   → nodes that left report Bad; a node present in both keeps streaming
 * Also: typed write status codes, a refused write changes nothing, GET /opcua counters.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as opcua from 'node-opcua';
import { startServer } from '../src/main.mjs';
import { HERE } from './lib/mini.mjs';
import { PLANT_ROOT } from './lib/profile-run.mjs';

const { OPCUAClient, MessageSecurityMode, SecurityPolicy, AttributeIds, DataType, StatusCodes, ClientSubscription, ClientMonitoredItem, TimestampsToReturn, DataChangeFilter, DataChangeTrigger, DeadbandType } = opcua;

const OPC_PORT = 24910, API_PORT = 24911;
const API = 'http://localhost:' + API_PORT;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const post = async (p, body) => fetch(API + p, { method: 'POST', body: JSON.stringify(body) });
const get = async p => (await fetch(API + p)).json();

let srv, client, session, sub;

before(async () => {
  const stateFile = path.join(HERE, '..', '.tmp', 'opcua-reapply-state.json');
  fs.rmSync(stateFile, { force: true });
  srv = await startServer({ plantRoot: PLANT_ROOT, stateFile, opcuaPort: OPC_PORT, controlPort: API_PORT, qdbHttp: null, defaults: { type: 'steel-processing', size: 'M', seed: 5, timeFactor: 1 }, logger: () => {} });
  await post('/params', { faultRate: 0 });
  client = OPCUAClient.create({ applicationName: 'plant-sim-reapply-test', securityMode: MessageSecurityMode.None, securityPolicy: SecurityPolicy.None, endpointMustExist: false, connectionStrategy: { maxRetry: 3, initialDelay: 200 } });
  await client.connect('opc.tcp://localhost:' + OPC_PORT + '/UA/PlantSim');
  session = await client.createSession();
  sub = ClientSubscription.create(session, { requestedPublishingInterval: 100, requestedMaxKeepAliveCount: 20, requestedLifetimeCount: 600, maxNotificationsPerPublish: 1000, publishingEnabled: true });
});

after(async () => {
  try { await sub?.terminate(); } catch { /* ignore */ }
  try { await session?.close(); await client?.disconnect(); } catch { /* ignore */ }
  await srv?.stop();
});

/* a profile signal of a machine: its source timestamp moves every sample, so a StatusValueTimestamp trigger notifies */
const signalOf = async wu => {
  const tags = await get('/tags?workunit=' + wu);
  const t = tags.find(x => !x.standard && x.class === 'PROCESS' && x.dataType === 'Double');
  assert.ok(t, 'a PROCESS signal on ' + wu);
  return t.nodeId;
};

const monitor = nodeId => {
  const seen = [];
  const filter = new DataChangeFilter({ trigger: DataChangeTrigger.StatusValueTimestamp, deadbandType: DeadbandType.None, deadbandValue: 0 });
  const mi = ClientMonitoredItem.create(sub, { nodeId, attributeId: AttributeIds.Value }, { samplingInterval: 100, discardOldest: true, queueSize: 10, filter }, TimestampsToReturn.Both);
  mi.on('changed', dv => seen.push({ at: Date.now(), code: dv.statusCode.value, name: dv.statusCode.name }));
  return seen;
};
const after_ = (seen, t) => seen.filter(x => x.at > t);

test('re-applying the same plant: monitored items keep receiving Good notifications', async () => {
  const rf = monitor(await signalOf('RF01'));
  const bl = monitor(await signalOf('BL01'));
  await sleep(2500);
  assert.ok(rf.length >= 1 && bl.length >= 1, 'initial notifications');
  const t = Date.now();   /* before the POST: a removed node's BadNodeIdInvalid can arrive before the 202 */
  const r = await post('/plant', { type: 'steel-processing', size: 'M', seed: 5 });
  assert.equal(r.status, 202);
  await sleep(3000);
  for (const [name, seen] of [['RF01', rf], ['BL01', bl]]) {
    const later = after_(seen, t);
    assert.ok(later.length >= 2, name + ': still streaming after the re-apply (' + later.length + ' notifications)');
    assert.ok(later.every(x => x.code === StatusCodes.Good.value), name + ': all Good after the re-apply: ' + JSON.stringify(later.map(x => x.name)));
  }
  const st = await get('/opcua');
  assert.equal(st.lastBuild.removed, 0, 'nothing removed');
  assert.equal(st.lastBuild.added, 0, 'nothing added');
});

test('re-applying a smaller plant: removed nodes report Bad, a node present in both keeps streaming', async () => {
  const rf = monitor(await signalOf('RF01'));
  const bl = monitor(await signalOf('BL01'));
  await sleep(2500);
  const t = Date.now();   /* before the POST: a removed node's BadNodeIdInvalid can arrive before the 202 */
  const r = await post('/plant', { type: 'steel-processing', size: 'S', seed: 5 });
  assert.equal(r.status, 202);
  await sleep(3000);
  const rfLater = after_(rf, t);
  assert.ok(rfLater.length >= 2 && rfLater.every(x => x.code === StatusCodes.Good.value), 'RF01 keeps streaming Good: ' + JSON.stringify(rfLater.map(x => x.name)));
  /* a value sampled before the POST can still arrive after it: Good may come first, never after the first Bad */
  const blLater = after_(bl, t), isBad = x => (x.code & 0x80000000) !== 0, bad = blLater.findIndex(isBad);
  assert.ok(bad >= 0 && blLater.slice(bad).every(isBad), 'BL01 reports Bad: ' + JSON.stringify(blLater.map(x => x.name)));
  const st = await get('/opcua');
  assert.ok(st.lastBuild.removed > 0, 'BL01 and the utility nodes removed');
  const blRead = await session.read({ nodeId: await (async () => 'ns=1;s=' + (await get('/plant-types/steel-processing/tags?size=M&workunit=BL01'))[0].path)(), attributeId: AttributeIds.Value });
  assert.equal(blRead.statusCode.value, StatusCodes.BadNodeIdUnknown.value, 'gone from the address space');
  /* back to M: BL01 is served again under the same NodeId */
  await post('/plant', { type: 'steel-processing', size: 'M', seed: 5 });
  const back = await session.read({ nodeId: await signalOf('BL01'), attributeId: AttributeIds.Value });
  assert.equal(back.statusCode.value, StatusCodes.Good.value);
});

test('writes: typed status codes, a refused write changes nothing, counters on GET /opcua', async () => {
  await post('/machines/RF01/mode', { mode: 'mesDriven' });
  const req = (await get('/tags?workunit=RF01')).find(t => t.signal === 'PLC/Cmd/Request').nodeId;
  const lastSeq = req.replace('Request', 'LastSeq');
  const before = (await session.read({ nodeId: req, attributeId: AttributeIds.Value })).value.value;
  const seq0 = (await session.read({ nodeId: lastSeq, attributeId: AttributeIds.Value })).value.value;
  const w = async (nodeId, dataType, value) => (await session.write({ nodeId, attributeId: AttributeIds.Value, value: { value: { dataType, value } } })).value;

  assert.equal(await w(req, DataType.String, '{not json'), StatusCodes.BadInvalidArgument.value, 'malformed JSON');
  assert.equal(await w(req, DataType.String, JSON.stringify({ type: 'CoilOn' })), StatusCodes.BadInvalidArgument.value, 'no seq');
  assert.equal(await w(req, DataType.Double, 3.5), StatusCodes.BadTypeMismatch.value, 'a Double into the String mailbox');
  assert.equal(await w(req, DataType.String, 'x'.repeat(70000)), StatusCodes.BadOutOfRange.value, 'over 64 KiB');
  const speed = (await get('/tags?workunit=RF01')).find(t => t.signal === 'Status/Speed').nodeId;
  assert.equal(await w(speed, DataType.Double, 1), StatusCodes.BadNotWritable.value, 'a read-only node');
  assert.equal(await w('ns=1;s=NOPE/NOT/THERE', DataType.String, 'x'), StatusCodes.BadNodeIdUnknown.value);

  assert.equal((await session.read({ nodeId: req, attributeId: AttributeIds.Value })).value.value, before, 'mailbox unchanged by refused writes');
  assert.equal((await session.read({ nodeId: lastSeq, attributeId: AttributeIds.Value })).value.value, seq0, 'LastSeq unchanged');

  const st = await get('/opcua');
  assert.ok(st.sessions >= 1 && st.subscriptions >= 1 && st.monitoredItems >= 1, 'session / subscription / monitored item counts: ' + JSON.stringify(st));
  assert.ok(st.nodes > 100);
  assert.equal(st.rejectedWrites.byReason['invalid-argument'], 2);
  /* a wrong Variant type and a read-only node are answered by node-opcua itself before our setter (not counted here) */
  assert.equal(st.rejectedWrites.byReason['out-of-range'], 1);
  assert.equal(st.endpoint, 'opc.tcp://' + st.endpoint.split('//')[1]);
});
