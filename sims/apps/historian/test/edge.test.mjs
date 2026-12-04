/*
 * The edge data reduction package: its records, and its flows against the QuestDB stand-in (test/stub.mjs) holding ten
 * minutes of raw 10 Hz data. The same flow checks run against a real QuestDB in questdb.e2e.test.mjs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, MODELS, FLOW_EDGE, FLOW_STORE, FLOW_VOLUME, FLOW_BACKFILL, INGEST_PATH } from '../fuuz-edge/build.mjs';
import { packageDefinition, extrasVars } from '../fuuz-edge/package.mjs';
import { edgeSuite, edgeStub } from './edge.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

test('edge package: devices, subscription, flows and models', () => {
  const p = build({ passwd: 'quest' });
  assert.deepEqual(p.devices.map(d => [d.id, d.deviceDriverId]), [['simsEdgeHistorian', 'HTTPClient'], ['simsEdgeIngestServer', 'HTTPServer'], ['simsEdgeIngestClient', 'HTTPClient']]);
  assert.equal(p.devices[0].configuration.baseUrl, 'http://172.30.0.124:9000');
  assert.equal(p.devices[0].configuration.headers.Authorization, 'Basic ' + Buffer.from('admin:quest').toString('base64'));
  assert.equal(p.devices[1].configuration.port, 5744);
  assert.equal(p.devices[2].configuration.baseUrl, 'http://127.0.0.1:5744');
  assert.deepEqual(p.links.map(l => l.id), p.devices.map(d => `plant-sim-gateway.${d.id}`));
  assert.equal(p.subscriptions.length, 1);
  assert.equal(p.subscriptions[0].configuration.path, INGEST_PATH);
  /* every batch is a message of its own: without continuousValues the gateway's store and forward keeps only the
     newest value per subscription, and a cut drops all but the last window (bootcamp-gw, 2026-12-04, two cuts) */
  assert.deepEqual(p.subscriptions[0].configuration, { path: INGEST_PATH, storeAndForward: true, continuousValues: true });
  assert.equal(p.subscriptions[0].deviceGatewayDeviceId, 'plant-sim-gateway.simsEdgeIngestServer');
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
  assert.deepEqual(d.bindings.map(b => b.id), ['plant-sim-gateway.simsEdgeAggregate', 'plant-sim-gateway.simsIngestHealth']);
  const x = extrasVars(build({ passwd: '' }), d);
  assert.equal(x.s.length, 1);
  assert.equal(x.b.length, 2);
});

test('no gateway image version is pinned in the historian app', () => {
  const files = ['../docker-compose.yml', '../README.md', '../fuuz-edge/README.md', '../fuuz-edge/config.json'].map(f => path.join(HERE, f)).filter(f => fs.existsSync(f));
  for (const f of files) { assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /device-gateway[\w/.-]*:(?!latest\b)[\w.-]+/, f); }
});

edgeSuite('stub', edgeStub);
