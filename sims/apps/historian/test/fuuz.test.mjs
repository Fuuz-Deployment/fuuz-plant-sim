/*
 * The Fuuz package (fuuz/build.mjs, Plant Sim Historian 0.2.0): its records, every transform valid JSONata that calls
 * the InfluxDB 3 HTTP API only, and the catch path. Every flow against a real InfluxDB 3 Core runs in
 * factory-sim-historian (npm run test:e2e); the historian pinned in sources.json is still the QuestDB one.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import jsonata from 'jsonata';
import { build, WORK, transformOf, FAIL_TRANSFORM } from '../fuuz/build.mjs';
import { packageDefinition } from '../fuuz/package.mjs';

const IDS = ['simsHistorianTags', 'simsHistorianHistory', 'simsHistorianLatest', 'simsHistorianEvents', 'simsHistorianQuery', 'simsHistorianWrite'];

test('the package: one HTTP Client device on the gateway, no logon, and six System flows', () => {
  const p = build();
  assert.deepEqual(p.devices.map(d => [d.id, d.deviceDriverId]), [['simsHistorian', 'HTTPClient']]);
  assert.deepEqual(p.devices[0].configuration, { baseUrl: 'http://host.docker.internal:9124', headers: { Accept: 'application/json' } });
  assert.match(p.devices[0].name, /InfluxDB/);
  assert.deepEqual(p.links, [{ id: 'sims-gateway.simsHistorian', deviceGatewayId: 'sims-gateway', deviceId: 'simsHistorian' }]);
  assert.deepEqual(p.flows.map(f => f.id), IDS);
  for (const f of p.flows) {
    assert.equal(f.header.dataFlowTypeId, 'System');
    assert.doesNotMatch(f.id, /\d[a-z]/, 'a capital after digits, so Fuuz keeps the id');
    assert.deepEqual(f.nodes.map(n => n.type), ['request', 'tryCatch', 'transform', 'transform', 'response']);
    assert.equal(f.nodes[2].data.transform, transformOf(f.id));
    assert.doesNotMatch(JSON.stringify(f), /QuestDB/i, f.id);
  }
  const d = packageDefinition();
  assert.equal(d.definition.id, 'simsHistorian');
  assert.equal(d.version.version, '0.2.0');
  assert.ok(d.definition.tags.includes('influxdb'));
  assert.deepEqual(d.selections.map(s => s.modelName), ['ModuleGroup', 'Module', 'Device', 'DeviceGatewayDevice', 'DataFlow']);
});

test('every transform is valid JSONata and speaks the InfluxDB 3 API only', () => {
  assert.deepEqual(Object.keys(WORK), IDS);
  for (const id of IDS) {
    const t = transformOf(id);
    assert.doesNotThrow(() => jsonata(t), id);
    assert.doesNotMatch(t, /\/exec|"\/write"|SAMPLE BY|LATEST ON|QuestDB/i, id);
    assert.match(t, /\/api\/v3\/(query_sql|write_lp)/, id);
  }
  assert.doesNotThrow(() => jsonata(FAIL_TRANSFORM));
});

test('a flow without a device answer fails into the catch path with a message', async () => {
  const e = jsonata(transformOf('simsHistorianTags'));
  e.registerFunction('executeDeviceFunction', async () => ({ error: { message: 'gateway offline' } }));
  await assert.rejects(e.evaluate({}), { message: /GET \/api\/v3\/query_sql: gateway offline/ });
  assert.deepEqual(JSON.parse(JSON.stringify(await jsonata(FAIL_TRANSFORM).evaluate({ message: "x" }))), { ok: false, error: "x" });
});
