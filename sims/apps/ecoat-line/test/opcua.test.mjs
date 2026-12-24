/*
 * ecoat-line end to end: the app (core + line runtime + OPC UA server) on a random port, driven by
 * node-opcua's client the way the Fuuz gateway device ecoatSimOpcua drives it (anonymous, security None,
 * reads and subscriptions by string node id).
 *
 * The parity test walks every node of tags.json (the spec the MES wiring was generated from) and checks
 * what the original module served: node class, browse name, data type, access level, minimum sampling
 * interval, value rank, and the object chain up to Objects (BaseObjectType, Organizes from the parent;
 * variables are HasComponent of their object). A full diff of the address space against the original
 * server (155 nodes, 0 differences) was run when porting; see README § Parity.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import * as opcua from 'node-opcua';
import { main } from '../src/main.ts';

const { OPCUAClient, AttributeIds, StatusCodes, DataType, NodeClass, BrowseDirection, ClientSubscription, ClientMonitoredItem, TimestampsToReturn } = opcua;
const TAGS = JSON.parse(fs.readFileSync(new URL('../tags.json', import.meta.url), 'utf8'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ecoat-'));
/* a port the OS says is free (a fixed random range can fall in one Windows reserves for Hyper-V: EACCES) */
const PORT = await new Promise((r, j) => { const s = net.createServer(); s.once('error', j); s.listen(0, '0.0.0.0', () => { const p = s.address().port; s.close(() => r(p)); }); });
const URL_ = `opc.tcp://localhost:${PORT}/UA/PlantSim`;
const BASE = 'ENT-ACME/SITE-DETROIT/AREA-COATING/MOCK-LN-ECOAT';
const N = rel => `ns=1;s=${BASE}/${rel}`;
let ctx, sim, api;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 10000, step = 100) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) { return v; } if (Date.now() - t0 > ms) { return v; } await sleep(step); } };
const portOpen = () => new Promise(r => { const c = net.connect(PORT, '127.0.0.1'); c.once('connect', () => { c.destroy(); r(true); }); c.once('error', () => r(false)); });

async function open() {
  const client = OPCUAClient.create({ applicationName: 'FuuzDeviceGateway', endpointMustExist: false, connectionStrategy: { maxRetry: 0, initialDelay: 100, maxDelay: 200 }, requestedSessionTimeout: 30000 });
  await client.connect(URL_);
  const session = await client.createSession();
  return { client, session, close: async () => { try { await session.close(); } catch { /* gone */ } try { await client.disconnect(); } catch { /* gone */ } } };
}
const read = (s, nodeId, attributeId = AttributeIds.Value) => s.read({ nodeId, attributeId });

before(async () => {
  ctx = await main({ env: { STATE_FILE: path.join(tmp, 'config.json'), UI_PORT: '0', UI_HOST: '127.0.0.1', TIME_FACTOR: '60' }, handleSignals: false, protocolPort: PORT });
  sim = ctx.sim;
  api = (p, init) => fetch(`http://127.0.0.1:${ctx.port}${p}`, init).then(r => r.json());
});
after(async () => { await ctx.shutdown(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('endpoint: /UA/PlantSim, security None, anonymous, ns=1, BuildInfo', async () => {
  const c = await open();
  try {
    const nsArr = (await read(c.session, 'i=2255')).value.value;
    assert.equal(nsArr[1], 'urn:plant-sims:ecoat-line');
    assert.equal((await read(c.session, 'i=2261')).value.value, 'EcoatPlantSim', 'BuildInfo.ProductName');
    const eps = await c.client.getEndpoints();
    assert.ok(eps.length && eps.every(e => e.securityPolicyUri.endsWith('#None')), 'security None');
    assert.ok(eps.every(e => e.endpointUrl.endsWith(':' + PORT + '/UA/PlantSim')), eps.map(e => e.endpointUrl).join(' '));
    assert.equal(eps[0].server.applicationName.text, 'MOCK-LN-ECOAT');
  } finally { await c.close(); }
});

test('parity: every node of tags.json is served as the original served it', async () => {
  const c = await open();
  try {
    const s = c.session;
    const ATTRS = [AttributeIds.NodeClass, AttributeIds.BrowseName, AttributeIds.DataType, AttributeIds.AccessLevel, AttributeIds.UserAccessLevel, AttributeIds.MinimumSamplingInterval, AttributeIds.ValueRank, AttributeIds.Value];
    const res = await s.read(TAGS.flatMap(t => ATTRS.map(a => ({ nodeId: t.nodeId, attributeId: a }))));
    const UA = { Double: DataType.Double, Int32: DataType.Int32, Boolean: DataType.Boolean, String: DataType.String };
    TAGS.forEach((t, i) => {
      const [cls, bn, dt, al, ual, msi, vr, val] = res.slice(i * ATTRS.length, (i + 1) * ATTRS.length);
      assert.equal(cls.value.value, NodeClass.Variable, t.nodeId);
      assert.equal(bn.value.value.name, t.name, t.nodeId + ' browse name');
      assert.equal(bn.value.value.namespaceIndex, 1, t.nodeId + ' browse name ns');
      assert.equal(dt.value.value.toString(), 'ns=0;i=' + UA[t.dataType], t.nodeId + ' DataType attribute');
      assert.equal(al.value.value, t.writable ? 3 : 1, t.nodeId + ' AccessLevel');
      assert.equal(ual.value.value, t.writable ? 3 : 1, t.nodeId + ' UserAccessLevel');
      assert.equal(msi.value.value, 500, t.nodeId + ' MinimumSamplingInterval');
      assert.equal(vr.value.value, -1, t.nodeId + ' scalar');
      assert.equal(val.statusCode, StatusCodes.Good, t.nodeId + ' reads Good');
      assert.equal(val.value.dataType, UA[t.dataType], t.nodeId + ' variant type');
    });
    /* the object chain: Objects -Organizes-> ENT-ACME -Organizes-> SITE-DETROIT ... -HasComponent-> variable */
    const objects = new Set(TAGS.flatMap(t => t.path.split('/').slice(0, -1).map((_, i, a) => a.slice(0, i + 1).join('/'))));
    assert.equal(objects.size, 22);
    for (const p of objects) {
      const id = 'ns=1;s=' + p;
      const [cls, bn] = await s.read([{ nodeId: id, attributeId: AttributeIds.NodeClass }, { nodeId: id, attributeId: AttributeIds.BrowseName }]);
      assert.equal(cls.value.value, NodeClass.Object, id);
      assert.equal(bn.value.value.name, p.split('/').pop());
      const inv = await s.browse({ nodeId: id, browseDirection: BrowseDirection.Inverse, includeSubtypes: false, referenceTypeId: 'Organizes', resultMask: 63 });
      const parent = p.includes('/') ? 'ns=1;s=' + p.slice(0, p.lastIndexOf('/')) : 'ns=0;i=85';
      assert.deepEqual(inv.references.map(r => r.nodeId.toString()), [parent], id + ' organized by its parent');
      const td = await s.browse({ nodeId: id, browseDirection: BrowseDirection.Forward, referenceTypeId: 'HasTypeDefinition', resultMask: 63 });
      assert.equal(td.references[0].nodeId.toString(), 'ns=0;i=58', id + ' BaseObjectType');
    }
    const comp = await s.browse({ nodeId: N('MOCK-ECOAT-DIP/MOCK-ECOAT-DIP-T7-E-COAT'), browseDirection: BrowseDirection.Forward, referenceTypeId: 'HasComponent', resultMask: 63 });
    assert.deepEqual(comp.references.map(r => r.browseName.name).sort(), TAGS.filter(t => t.module === 'MOCK-ECOAT-DIP-T7-E-COAT').map(t => t.name).sort());
  } finally { await c.close(); }
});

test('reads follow the process; a subscription delivers changes (as the gateway subscribes)', async () => {
  const c = await open();
  try {
    const clock1 = (await read(c.session, N('Sim/SimClock'))).value.value;
    await sleep(1500);
    const clock2 = (await read(c.session, N('Sim/SimClock'))).value.value;
    assert.ok(clock2 > clock1, `${clock1} → ${clock2}`);
    assert.equal((await read(c.session, N('MOCK-ECOAT-DIP/CycleMinutes'))).value.value, 280);
    const sub = ClientSubscription.create(c.session, { requestedPublishingInterval: 500, requestedLifetimeCount: 60, requestedMaxKeepAliveCount: 10, maxNotificationsPerPublish: 100, publishingEnabled: true, priority: 1 });
    const seen = new Set();
    const mi = ClientMonitoredItem.create(sub, { nodeId: N('MOCK-ECOAT-OVEN/MOCK-ECOAT-OVEN-BAKE-1/Temperature'), attributeId: AttributeIds.Value }, { samplingInterval: 500, discardOldest: true, queueSize: 10 }, TimestampsToReturn.Both);
    mi.on('changed', dv => seen.add(dv.value.value));
    await until(() => seen.size >= 3, 8000);
    assert.ok(seen.size >= 3, 'distinct values: ' + seen.size);
    await sub.terminate();
    const clients = await api('/api/clients');
    assert.ok(clients.some(x => x.protocol === 'OPC UA'), 'session registered as a core client');
  } finally { await c.close(); }
});

test('writes: SimSpeed sets the device time factor, ScenarioFilmLow reaches the line, read-only nodes refuse', async () => {
  const c = await open();
  try {
    const w = await c.session.write({ nodeId: N('Sim/SimSpeed'), attributeId: AttributeIds.Value, value: { value: { dataType: DataType.Double, value: 120 } } });
    assert.equal(w, StatusCodes.Good);
    await until(() => sim.cfg.device.timeFactor === 120, 3000);
    assert.equal(sim.cfg.device.timeFactor, 120);
    assert.equal((await read(c.session, N('Sim/SimSpeed'))).value.value, 120);
    const nan = await c.session.write({ nodeId: N('Sim/SimSpeed'), attributeId: AttributeIds.Value, value: { value: { dataType: DataType.Double, value: NaN } } });
    assert.equal(nan, StatusCodes.BadTypeMismatch);
    assert.equal(sim.get('SimSpeed').value, 120);
    /* the UI's Device page sets the time factor: the node follows */
    await api('/api/device', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ timeFactor: 60 }) });
    assert.equal((await read(c.session, N('Sim/SimSpeed'))).value.value, 60);

    const f = await c.session.write({ nodeId: N('Sim/ScenarioFilmLow'), attributeId: AttributeIds.Value, value: { value: { dataType: DataType.Boolean, value: true } } });
    assert.equal(f, StatusCodes.Good);
    assert.equal(ctx.runtime.line.filmLow, true);
    await until(async () => (await read(c.session, N('MOCK-ECOAT-DIP/MOCK-ECOAT-DIP-T7-E-COAT/SolidsPct'))).value.value < 18.3, 3000);
    assert.ok((await read(c.session, N('MOCK-ECOAT-DIP/MOCK-ECOAT-DIP-T7-E-COAT/SolidsPct'))).value.value < 18.3, 'solids fall with the low-film scenario');
    await c.session.write({ nodeId: N('Sim/ScenarioFilmLow'), attributeId: AttributeIds.Value, value: { value: { dataType: DataType.Boolean, value: false } } });
    assert.equal(ctx.runtime.line.filmLow, false);

    const ro = await c.session.write({ nodeId: N('MOCK-ECOAT-DIP/MOCK-ECOAT-DIP-T7-E-COAT/pH'), attributeId: AttributeIds.Value, value: { value: { dataType: DataType.Double, value: 3 } } });
    assert.equal(ro, StatusCodes.BadNotWritable);
  } finally { await c.close(); }
});

test('tag fault from the core reaches OPC UA: bad quality on a process node', async () => {
  const c = await open();
  try {
    const f = await api('/api/faults', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ target: 'T7_RectifierCurrent', type: 'quality', params: { quality: 'bad' } }) });
    await until(async () => (await read(c.session, N('MOCK-ECOAT-DIP/MOCK-ECOAT-DIP-T7-E-COAT/RectifierCurrent'))).statusCode !== StatusCodes.Good, 3000);
    assert.equal((await read(c.session, N('MOCK-ECOAT-DIP/MOCK-ECOAT-DIP-T7-E-COAT/RectifierCurrent'))).statusCode, StatusCodes.Bad);
    await fetch(`http://127.0.0.1:${ctx.port}/api/faults/${f.id}`, { method: 'DELETE' });
    await until(async () => (await read(c.session, N('MOCK-ECOAT-DIP/MOCK-ECOAT-DIP-T7-E-COAT/RectifierCurrent'))).statusCode === StatusCodes.Good, 3000);
    assert.equal((await read(c.session, N('MOCK-ECOAT-DIP/MOCK-ECOAT-DIP-T7-E-COAT/RectifierCurrent'))).statusCode, StatusCodes.Good);
  } finally { await c.close(); }
});

test('device faults: protocol errors, then power off closes the endpoint and power on reopens it', async () => {
  const c = await open();
  const pe = sim.injectFault({ target: 'device', type: 'protocolError', params: { rate: 1 } });
  try {
    assert.equal((await read(c.session, N('MOCK-ECOAT-DIP/State'))).statusCode, StatusCodes.BadCommunicationError);
  } finally { sim.clearFault(pe.id); await c.close(); }
  const off = sim.injectFault({ target: 'device', type: 'powerOff' });
  assert.ok(await until(async () => !(await portOpen()), 5000), 'port closed on power off');
  assert.equal(sim.isRunning(), false);
  sim.clearFault(off.id);
  assert.ok(await until(() => portOpen(), 10000), 'port open again');
  const c2 = await open();
  try { assert.equal((await read(c2.session, N('Sim/SimSpeed'))).statusCode, StatusCodes.Good); } finally { await c2.close(); }
});

test('start on a port in use fails', async () => {
  await assert.rejects(main({ env: { STATE_FILE: path.join(tmp, 'second.json'), UI_PORT: '0', UI_HOST: '127.0.0.1' }, handleSignals: false, protocolPort: PORT }), /EADDRINUSE|in use|listen/i);
});

test('OPC UA port taken while the power is off: tried again until it is free', async () => {
  const server = ctx.server, port = PORT, squatter = net.createServer();
  const f = sim.injectFault({ target: 'device', type: 'powerOff' });
  try {
    assert.ok(await until(() => !server.running));
    assert.ok(await until(() => new Promise(r => { squatter.once('error', () => r(false)); squatter.listen(port, () => r(true)); })));
    sim.clearFault(f.id);
    assert.ok(await until(() => sim.log.since(0).some(e => /OPC UA server:.*EADDRINUSE/.test(e.summary))), 'logged');
    assert.equal(server.running, false);
    await new Promise(r => squatter.close(r));
    assert.ok(await until(() => server.running), 'listening again');
  } finally { squatter.close(); }
});

test('health, line view, spec route, and reset to the preset', async () => {
  const h = await api('/api/health');
  assert.equal(h.ok, true);
  assert.equal(h.app, 'ecoat-line');
  const line = await api('/api/ecoat/line');
  assert.equal(line.cycle.carriers, 14);
  assert.deepEqual(await api('/api/ecoat/spec'), TAGS);
  const r = await fetch(`http://127.0.0.1:${ctx.port}/api/config/reset`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ preset: 'ecoat-line' }) });
  assert.equal(r.status, 200);
  assert.equal(sim.cfg.device.timeFactor, 1);
  assert.ok(ctx.runtime.processMs < 5000, 'line restarted');
  /* the server restarts on reload; the nodes are back */
  assert.ok(await until(async () => { try { const c = await open(); const ok = (await read(c.session, N('Sim/SimSpeed'))).value.value === 1; await c.close(); return ok; } catch { return false; } }, 10000));
});
