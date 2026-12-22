/*
 * The edge data reduction package: its records, its queries against the historian simulator's InfluxDB schema, and its
 * flows against the InfluxDB stand-in (influxdb-stub.mjs) holding ten minutes of raw 10 Hz data. The same flow checks
 * run against a real InfluxDB 3 Core in influxdb.e2e.test.mjs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import jsonata from 'jsonata';
import { build, cfg, MODELS, FLOW_EDGE, FLOW_STORE, FLOW_VOLUME, FLOW_BACKFILL, INGEST_PATH, QUERY_TRANSFORM, VOLUME_TRANSFORM } from '../edge/build.mjs';
import { LAYOUT } from '../../../apps/historian/src/schema.ts';
import { HF_TABLE } from '../../../apps/historian/src/hf-model.ts';
import { packageDefinition, extrasVars } from '../edge/package.mjs';
import { edgeSuite, edgeStub } from './edge.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

test('edge package: devices, subscription, flows and models', () => {
  const p = build();
  assert.deepEqual(p.devices.map(d => [d.id, d.deviceDriverId]), [['simsEdgeHistorian', 'HTTPClient'], ['simsEdgeIngestServer', 'HTTPServer'], ['simsEdgeIngestClient', 'HTTPClient']]);
  /* the historian's InfluxDB runs without a logon: no Authorization header */
  assert.deepEqual(p.devices[0].configuration, { baseUrl: 'http://host.docker.internal:9124', headers: { Accept: 'application/json' } });
  assert.match(p.devices[0].name, /InfluxDB/);
  assert.doesNotMatch(JSON.stringify(p), /QuestDB|\/exec\?|SAMPLE BY|admin:quest|Basic /i);
  assert.equal(p.devices[1].configuration.port, 5744);
  assert.equal(p.devices[2].configuration.baseUrl, 'http://127.0.0.1:5744');
  assert.deepEqual(p.links.map(l => l.id), p.devices.map(d => `sims-gateway.${d.id}`));
  assert.equal(p.subscriptions.length, 1);
  assert.equal(p.subscriptions[0].configuration.path, INGEST_PATH);
  /* every batch is a message of its own: without continuousValues the gateway's store and forward keeps only the
     newest value per subscription, and a cut drops all but the last window (bootcamp-gw, 2026-12-04, two cuts) */
  assert.deepEqual(p.subscriptions[0].configuration, { path: INGEST_PATH, storeAndForward: true, continuousValues: true });
  assert.equal(p.subscriptions[0].deviceGatewayDeviceId, 'sims-gateway.simsEdgeIngestServer');
  assert.deepEqual(p.flows.map(f => [f.id, f.header.dataFlowTypeId, !!f.bindToGateway]),
    [[FLOW_EDGE, 'Edge', true], [FLOW_STORE, 'Integration', false], [FLOW_VOLUME, 'System', false], [FLOW_BACKFILL, 'System', false], ['simsIngestHealth', 'Edge', true]]);
  for (const f of p.flows) { assert.doesNotMatch(f.id, /\d[a-z]/, 'a capital after digits, so Fuuz keeps the id'); }
  const edge = p.flows[0];
  assert.equal(edge.nodes.find(n => n.type === 'cronSchedule').data.schedule, '*/5 * * * *');
  assert.deepEqual(edge.nodes.map(n => n.type), ['cronSchedule', 'tryCatch', 'transform', 'executeDeviceFunction V2', 'transform', 'transform', 'executeDeviceFunction V2']);
  /* every node the flows point at exists */
  for (const f of p.flows) {
    const ids = new Set(f.nodes.map(n => n.id));
    for (const n of f.nodes) {
      for (const k of ['nextNodes', 'tryNextNodes', 'catchNextNodes', 'onTrueNextNodes', 'onFalseNextNodes']) {
        for (const x of n.data[k] || []) { assert.ok(ids.has(x), `${f.id}.${n.id}.${k} -> ${x}`); }
      }
    }
  }
  assert.deepEqual(MODELS.map(m => m.dataModel.id), ['simsEdgeAggregate', 'simsEdgeAggregateBatch']);
  const fields = MODELS[0].version.modelDefinition.fields.map(x => x.name);
  for (const x of ['id', 'site', 'asset', 'tag', 'unit', 'windowStart', 'windowEnd', 'avg', 'min', 'max', 'first', 'last', 'stddev', 'samples', 'goodSamples', 'quality']) { assert.ok(fields.includes(x), x); }
  for (const m of MODELS) {
    assert.equal(m.version.modelDefinition.metadata.mfgx.mutations.upsert, true);
    assert.equal(m.dataModel.moduleId, 'simsEdgeAgg');
  }
});

test('edge package: Package Builder selections in dependency order, extras for the subscription and binding', () => {
  const d = packageDefinition();
  assert.equal(d.definition.id, 'simsEdgeAgg');
  assert.deepEqual(d.selections.map(s => s.modelName), ['ModuleGroup', 'Module', 'DataModel', 'DataModelVersion', 'Device', 'DeviceGatewayDevice', 'DeviceSubscription', 'DataFlow', 'DeviceGatewayDataFlow']);
  assert.deepEqual(d.selections.find(s => s.modelName === 'DataModelVersion').selected.map(s => s.id), ['simsEdgeAggregate_v1', 'simsEdgeAggregateBatch_v1']);
  assert.deepEqual(d.bindings.map(b => b.id), ['sims-gateway.simsEdgeAggregate', 'sims-gateway.simsIngestHealth']);
  assert.equal(d.version.version, '0.2.0');
  assert.ok(d.definition.tags.includes('influxdb'));
  const x = extrasVars(build(), d);
  assert.equal(x.s.length, 1);
  assert.equal(x.b.length, 2);
});

test('no gateway image version is pinned in the historian app', () => {
  const files = ['../docker-compose.yml', '../README.md', '../edge/README.md', '../edge/config.json'].map(f => path.join(HERE, f)).filter(f => fs.existsSync(f));
  for (const f of files) { assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /device-gateway[\w/.-]*:(?!latest\b)[\w.-]+/, f); }
});

test('edge package: its queries go to the historian simulator\'s InfluxDB database and table (sims/apps/historian schema.ts)', async () => {
  assert.equal(cfg.historian.table, HF_TABLE);
  assert.equal(cfg.historian.database, LAYOUT[HF_TABLE].db);
  const { path: p } = await jsonata(QUERY_TRANSFORM).evaluate({ windowEnd: '2026-12-01T10:05:00Z' });
  const u = new URL(p, 'http://x');
  assert.equal(u.pathname, '/api/v3/query_sql');
  assert.equal(u.searchParams.get('db'), 'historian_raw');
  assert.equal(u.searchParams.get('format'), 'json');
  const q = u.searchParams.get('q');
  assert.match(q, /FROM tag_raw WHERE time >= '2026-12-01T10:00:00.000Z' AND time < '2026-12-01T10:05:00.000Z'/);
  assert.match(q, /date_bin\(INTERVAL '300 seconds', time\)/);
  /* every column the query reads is one the simulator writes into tag_raw */
  const used = new Set([...q.matchAll(/\b(?:avg|min|max|first_value|last_value|stddev_samp|count)\((\w+)/g)].map(m => m[1]));
  for (const c of ['site', 'asset', 'tag']) { used.add(c); }
  used.add((q.match(/CASE WHEN (\w+) =/) || [])[1]);
  const cols = new Set(['time', ...LAYOUT.tag_raw.tags, ...LAYOUT.tag_raw.fields]);
  for (const c of used) { assert.ok(cols.has(c), `${c} is not a column of tag_raw`); }
  assert.ok(LAYOUT.tag_raw.tags.includes('tag') && LAYOUT.tag_raw.fields.includes('quality'));
  assert.match(VOLUME_TRANSFORM, /historian_raw/);
});

const backend = edgeSuite('stub', edgeStub);
test('stub: every query the flows sent was one the stand-in accepted against the schema', () => {
  const qs = backend().queries;
  assert.ok(qs.length > 5);
  assert.ok(qs.every(x => x.db === 'historian_raw'));
});
