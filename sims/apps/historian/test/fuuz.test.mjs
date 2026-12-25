/*
 * The Fuuz package's InfluxDB flows (fuuz/flows.mjs) and the package edit (fuuz/influx-package.mjs), without a
 * database. Running every flow against InfluxDB: test/influxdb.e2e.test.mjs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import jsonata from 'jsonata';
import { WORK, transformOf, FAIL_TRANSFORM, DEVICE, DEVICE_NAME, CALL_NODE_NAME } from '../fuuz/flows.mjs';
import { influxify } from '../fuuz/influx-package.mjs';

const IDS = ['simsHistorianTags', 'simsHistorianHistory', 'simsHistorianLatest', 'simsHistorianEvents', 'simsHistorianQuery', 'simsHistorianWrite'];

test('six flows, every transform is valid JSONata and speaks the InfluxDB 3 API only', () => {
  assert.deepEqual(Object.keys(WORK), IDS);
  for (const id of IDS) {
    const t = transformOf(id);
    assert.doesNotThrow(() => jsonata(t), id);
    assert.doesNotMatch(t, /\/exec|"\/write"|SAMPLE BY|LATEST ON|QuestDB/i, id);
    assert.match(t, /\/api\/v3\/(query_sql|write_lp)/, id);
    assert.doesNotMatch(WORK[id].text, /QuestDB/, id);
  }
  assert.doesNotThrow(() => jsonata(FAIL_TRANSFORM));
});

test('a flow without a device answer fails into the catch path with a message', async () => {
  const e = jsonata(transformOf('simsHistorianTags'));
  e.registerFunction('executeDeviceFunction', async () => ({ error: { message: 'gateway offline' } }));
  await assert.rejects(e.evaluate({}), { message: /GET \/api\/v3\/query_sql: gateway offline/ });
});

test('write: ts null is now, and a line break in a text does not start another line', async () => {
  const sent = [], e = jsonata(transformOf('simsHistorianWrite'));
  e.registerFunction('executeDeviceFunction', async (...a) => { sent.push(JSON.stringify(a)); return { response: { statusCode: 204 } }; });
  const t0 = Date.now();
  assert.equal((await e.evaluate({ site: 'S\nT', tag: 'A.B', value: 1, unit: 'm\r\ns', source: 'x\ny', ts: null })).ok, true);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /tag_history,site=S/);
  assert.equal(sent[0].match(/\\n/g).length, 1, sent[0]);
  const ts = +/ (\d+)000000/.exec(sent[0])[1];
  assert.ok(ts >= t0 - 1000 && ts <= Date.now() + 1000, String(ts));
});

/* the shape of Plant Sim Historian 0.1.0's records (abridged) */
function oldPackage() {
  const LOG = { executionStarted: false, executionSucceeded: false, executionFailed: true, enableTraceLogging: false, executionMetrics: false };
  const flow = id => ({
    header: { id, name: id, description: 'QuestDB …', active: true, dataFlowTypeId: 'System', moduleId: 'simsHistorian' },
    version: { id: `${id}_v1_0_0`, number: '1.0.0', description: `${id} 1.0.0`, dataFlowId: id, diagram: null, flow: { id: `${id}_v1_0_0`, name: id, version: '1.0.0', type: 'System', nodes: [
      { id: 'req', name: 'Request', type: 'request', logging: LOG, data: { nextNodes: ['try'] } },
      { id: 'try', name: 'Try historian', type: 'tryCatch', logging: LOG, data: { tryNextNodes: ['call'], catchNextNodes: ['fail'] } },
      { id: 'call', name: 'Call the historian (QuestDB REST)', type: 'transform', logging: LOG, data: { transform: '(old)', nextNodes: ['resp'] } },
      { id: 'fail', name: 'Historian call failed', type: 'transform', logging: LOG, data: { transform: FAIL_TRANSFORM, nextNodes: ['resp'] } },
      { id: 'resp', name: 'Response', type: 'response', logging: LOG, data: { responseTransform: '{ "data": $ }', nextNodes: [] } }] } }
  });
  const data = {
    dataModels: [], dataFlows: IDS.map(flow), dataMappings: [], documentDesigns: [], screens: [], savedTransforms: [],
    data: [
      { api: 'application', modelName: 'Module', payload: [{ id: 'simsHistorian', name: 'Plant Sim Historian', description: 'QuestDB REST flows', moduleGroupId: 'plantSimulators' }] },
      { api: 'application', modelName: 'Device', payload: [{ id: DEVICE, name: 'sims: plant historian (QuestDB REST, HTTP Client)', deviceDriverId: 'HTTPClient', description: 'QuestDB',
        configuration: { baseUrl: 'http://172.30.0.124:9000', headers: { Authorization: 'Basic YWRtaW46cXVlc3Q=', Accept: 'application/json' } }, active: true }] },
      { api: 'application', modelName: 'DeviceGatewayDevice', payload: [{ id: `sims-gateway.${DEVICE}`, deviceGatewayId: 'sims-gateway', deviceId: DEVICE }] }
    ]
  };
  const definition = { packageDefinitionSelections: [{ modelName: 'Device', selected: [{ id: DEVICE, label: 'sims: plant historian (QuestDB REST, HTTP Client)' }] }] };
  return { data, definition };
}

test('influx-package: the call nodes, the device and the module change; nothing else does', () => {
  const { data, definition } = oldPackage();
  const before = structuredClone(data);
  const changed = influxify(data, definition);
  assert.equal(changed.length, IDS.length + 3);
  for (const [i, f] of data.dataFlows.entries()) {
    const was = before.dataFlows[i];
    const call = f.version.flow.nodes.find(n => n.id === 'call');
    assert.equal(call.data.transform, transformOf(f.header.id));
    assert.equal(call.name, CALL_NODE_NAME);
    assert.equal(f.header.description, WORK[f.header.id].text);
    /* everything else in the flow as it was */
    const strip = x => { const c = structuredClone(x); delete c.header.description; const n = c.version.flow.nodes.find(y => y.id === 'call'); delete n.data.transform; delete n.name; return c; };
    assert.deepEqual(strip(f), strip(was));
  }
  const dev = data.data.find(d => d.modelName === 'Device').payload[0];
  assert.equal(dev.name, DEVICE_NAME);
  assert.deepEqual(dev.configuration, { baseUrl: 'http://172.30.0.124:9000', headers: { Accept: 'application/json' } }, 'the address is left to package-retarget');
  assert.deepEqual(data.data[2], before.data[2], 'the gateway binding stays');
  assert.equal(definition.packageDefinitionSelections[0].selected[0].label, DEVICE_NAME);
  const { data: d2, definition: def2 } = oldPackage();
  d2.dataFlows.pop();
  assert.throws(() => influxify(d2, def2), /no DataFlow simsHistorianWrite/);
});

/* the statements a flow sends, and what it makes of n rows, or as many as its own LIMIT lets through */
async function ask(id, input, n = 0) {
  const sql = [], e = jsonata(transformOf(id));
  e.registerFunction('executeDeviceFunction', async ({ request }) => {
    const q = new URL(request.path, 'http://x').searchParams.get('q');
    sql.push(q);
    const most = /^SELECT count\(\*\) AS n FROM \(/.test(q) ? null : Math.min(n, +(/\bLIMIT (\d+)$/.exec(q)?.[1] ?? Infinity));
    return { response: { statusCode: 200, body: most === null ? [{ n }] : Array.from({ length: most }, (_, i) => ({ ts: new Date(i * 1000).toISOString(), value: i })) } };
  });
  return { sql, out: JSON.parse(JSON.stringify(await e.evaluate(input))) };
}

test('query: InfluxDB limits the rows, not the flow; the total is counted there too', async () => {
  const q = 'SELECT time, value FROM tag_history ORDER BY time';
  const big = await ask('simsHistorianQuery', { query: q }, 20000);
  assert.deepEqual(big.sql, [`${q}\nLIMIT 10001`, `SELECT count(*) AS n FROM (${q}\n) AS q`]);
  assert.deepEqual([big.out.count, big.out.rows.length, big.out.total], [10000, 10000, 20000]);
  const few = await ask('simsHistorianQuery', { query: q, limit: 3 }, 3);
  assert.deepEqual([few.sql.length, few.out.count, few.out.total], [1, 3, 3]);
  assert.equal((await ask('simsHistorianQuery', { query: q, limit: 1e9 })).sql[0], `${q}\nLIMIT 100001`);
  /* a LIMIT of its own is kept; one in a comment, a sub-query or a text is not taken for it */
  const own = 'SELECT value FROM tag_history ORDER BY time LIMIT 9000000 OFFSET 5';
  assert.equal((await ask('simsHistorianQuery', { query: own })).sql[0], `SELECT * FROM (${own}\n) AS q LIMIT 10001`);
  for (const other of ['SELECT * FROM (SELECT * FROM tag_history LIMIT 5)', "SELECT * FROM events WHERE message = 'over limit 5'", 'WITH a AS (SELECT 1) SELECT * FROM a -- all']) {
    assert.equal((await ask('simsHistorianQuery', { query: other })).sql[0], `${other}\nLIMIT 10001`);
  }
  assert.match((await ask('simsHistorianQuery', { query: 'SELECT * FROM events -- limit 5' })).sql[0], /\n\) AS q LIMIT 10001$/);
  for (const other of ['SHOW TABLES', 'EXPLAIN SELECT 1', 'DESCRIBE events']) { assert.deepEqual((await ask('simsHistorianQuery', { query: other })).sql, [other]); }
});

test('history: intervals are limited too, and a fill that would make too many is refused', async () => {
  const day = { tag: 'T', from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' };
  const h = await ask('simsHistorianHistory', { ...day, interval: '1m' }, 1440);
  assert.match(h.sql[0], / GROUP BY 1 ORDER BY 1 LIMIT 100000$/);
  assert.deepEqual([h.out.count, h.out.limitReached], [1440, false]);
  assert.match((await ask('simsHistorianHistory', { ...day, interval: '1m', limit: 10 })).sql[0], / LIMIT 10$/);
  assert.equal((await ask('simsHistorianHistory', day, 86400)).out.limitReached, true, 'raw samples stop at 10000');
  const fine = { tag: 'T', from: '2026-01-01T00:00:00Z', to: '2027-01-01T00:00:00Z', interval: '1s' };
  await assert.rejects(ask('simsHistorianHistory', { ...fine, fill: 'NULL' }), { message: /too many intervals \(31536000, at most 100000\)/ });
  assert.equal((await ask('simsHistorianHistory', fine)).sql.length, 1, 'without fill only intervals with samples come back');
  assert.equal((await ask('simsHistorianHistory', { ...day, interval: '1s', fill: 'PREV' })).sql.length, 1);
});

test('latest: from limits how far back it reads; without it, as before', async () => {
  assert.match((await ask('simsHistorianLatest', { site: 'A', from: '2026-12-01T00:00:00Z' })).sql[0], /site = 'A' AND time >= '2026-12-01T00:00:00.000Z' ORDER BY/);
  assert.doesNotMatch((await ask('simsHistorianLatest', {})).sql[0], /time >=/);
});
