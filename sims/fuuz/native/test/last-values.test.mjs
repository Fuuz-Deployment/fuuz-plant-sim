/*
 * The MQTT Native tabs' last values (native/last-values.mjs): the store flow, its merge step, the seed flow's stored
 * branch and the tab's starting values, run the way Fuuz runs them (ES5 script bodies without Date, JSONata steps).
 *   node --test sims/fuuz/native/test/last-values.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { DEVICES } from '../../dashboards/devices.mjs';
import { liveFlow, seedFlow, nativeTab, names } from '../generic.mjs';
import { MODEL, MODEL_ID, STORE_MS, HIST_MS, stored, storeFlow, storeSystemFlow, STORE_FLOW, STORED_READ } from '../last-values.mjs';

const jsonata = createRequire(import.meta.url)('jsonata');
const dev = id => DEVICES.find(d => d.device === id);
const GLOBALS = ['Date', 'isNaN', 'isFinite', 'parseFloat', 'parseInt', 'Infinity', 'NaN', 'Boolean', 'Buffer', 'console'];
const runJs = (body, context) => JSON.parse(JSON.stringify(vm.runInContext('(function(' + GLOBALS.join(',') + '){' + body + '\n})()', vm.createContext({ $state: { context } }))));
const MQTT = ['simsMqttFactory', 'simsAutoPlantMqtt', 'simsAmrFleetMqtt'];
const refsResolve = f => {
  const by = Object.fromEntries(f.nodes.map(n => [n.id, n]));
  for (const n of f.nodes) {
    for (const k of [].concat(n.data.nextNodes || [], n.data.onTrueNextNodes || [], n.data.onFalseNextNodes || [], n.data.tryNextNodes || [], n.data.catchNextNodes || [])) { assert.ok(by[k], `${f.header.name}: ${n.id} -> missing ${k}`); }
  }
  return by;
};

test('only the MQTT dashboards keep their last values', () => {
  assert.deepEqual(DEVICES.filter(stored).map(d => d.device).sort(), [...MQTT].sort());
});

test('the model: one record per dashboard, the data as a JSON string', () => {
  const m = MODEL.version.modelDefinition;
  assert.equal(m.name, 'PlantSimNativeValue');
  assert.equal(MODEL.dataModel.id, MODEL_ID);
  assert.equal(m.metadata.mongo.collection, MODEL_ID);
  assert.deepEqual(m.fields.map(f => f.name), ['id', 'data', 'rowCount', 'storedAt']);
  assert.equal(m.fields[0].type, 'ID!');
});

test('the gateway collector listens to the same subscriptions as the live flow and hands 10 s of messages to the store', async () => {
  for (const id of MQTT) {
    const d = dev(id), f = storeFlow(d), by = refsResolve(f);
    /* on the gateway: ~52 messages a second as platform executions fell minutes behind */
    assert.equal(f.header.dataFlowTypeId, 'Edge');
    assert.equal(f.bindToGateway, true);
    const subs = n => n.filter(x => x.type === 'deviceSubscription').map(x => x.data.deviceSubscription.id);
    assert.deepEqual(subs(f.nodes), subs(liveFlow(d).nodes), id);
    assert.equal(by.collect.data.batchTimeMs, STORE_MS);
    assert.equal(by.send.data.flowId, STORE_FLOW);
    assert.ok(!f.nodes.some(n => ['query', 'mutate', 'javascriptTransform'].includes(n.type)), 'no platform calls or scripts on the gateway');
    const body = await jsonata(by.send.data.payloadTransform).evaluate([{ a: 1 }, { a: 2 }]);
    assert.equal(body.dash, d.device); assert.equal(body.msgs.length, 2);
  }
  const s = storeSystemFlow(DEVICES), by = refsResolve(s);
  assert.equal(s.header.name, STORE_FLOW); assert.equal(s.header.dataFlowTypeId, 'System');
  assert.match(by.save.data.mutation, /upsertPlantSimNativeValue/);
});

test('the store flow end to end: decode a batch, stamp it, merge it with the stored record, write one upsert', async () => {
  const d = dev('simsMqttFactory'), by = Object.fromEntries(storeSystemFlow(DEVICES).nodes.map(n => [n.id, n]));
  const ctx0 = JSON.parse(JSON.stringify(await jsonata(by.ctx.data.transform).evaluate({ dash: d.device, msgs: [] })));
  assert.deepEqual(ctx0, { dash: d.device, msg: [] });
  const t = 'mfgx.tenant.x.deviceSubscription.mqtt.mqttClient.simsMqttFactory.sims-gateway.mqttTopics.sims.simsMqttFactory.uns';
  const msg = (topic, v) => ({ topic: t, value: { topic, message: JSON.stringify({ value: v }) } });
  const decoded = runJs(by.decode.data.transform, { dash: d.device, msg: [msg('acme/detroit/molding/IMM-01/cycleTime', 31.2), msg('acme/detroit/molding/IMM-02/cycleTime', 29.9)] });
  const batch = (await jsonata(by.stamp.data.transform).evaluate(decoded)).batch;
  assert.ok(batch.rows.every(r => r.ms === batch.ms) && batch.rows.length >= 2);
  const now = batch.ms;
  const old = { [MODEL_ID]: { edges: [{ node: { id: d.device, data: JSON.stringify({
    rows: [{ id: 'uns:molding/IMM-01/cycleTime', num: 30, ms: now - 50000 }, { id: 'uns:molding/IMM-09/cycleTime', num: 44, ms: now - 50000 }, { id: '__stream', ms: now - 1 }],
    hist: [{ k: 'x', v: 1, ms: now - HIST_MS - 5000 }, { k: 'y', v: 2, ms: now - 60000 }] }) } }] } };
  /* the flow context is read-only to a script: freeze the batch as the platform does */
  const deepFreeze = o => { if (o && typeof o === 'object') { Object.values(o).forEach(deepFreeze); Object.freeze(o); } return o; };
  const merged = runJs(by.merge.data.transform, { dash: d.device, batch: deepFreeze(JSON.parse(JSON.stringify({ ...batch, hist: [...batch.hist, { k: 'z', v: 3, s: '3', ms: now }] }))), old });
  assert.ok(merged.hist.every(h => typeof h.id === 'string' && h.id.length), 'every stored sample has an id');
  assert.ok(merged.hist.some(h => h.id === 'z_' + (Math.floor(now / 1000) % 120)), 'the new batch keeps its own samples');
  const row = id => merged.rows.find(r => r.id === id);
  assert.equal(row('uns:molding/IMM-01/cycleTime').num, 31.2, 'the new value wins');
  assert.equal(row('uns:molding/IMM-09/cycleTime').num, 44, 'a value not in this batch is kept');
  assert.ok(!row('__stream'), 'the heartbeat is not stored');
  assert.equal(new Set(merged.rows.map(r => r.id)).size, merged.rows.length);
  assert.ok(!merged.hist.some(h => h.k === 'x'), 'samples older than the trends span are dropped');
  assert.ok(merged.hist.some(h => h.k === 'y' && /^y_\d+$/.test(h.id)));
  assert.equal(merged.count, merged.rows.length);
  const vars = JSON.parse(JSON.stringify(await jsonata(by.save.data.variablesTransform).evaluate(merged, { state: { context: { dash: d.device } } })));
  const p = vars.p[0];
  assert.deepEqual(p.where, { id: d.device });
  assert.equal(p.create.id, d.device);
  assert.equal(JSON.parse(p.update.data).rows.length, merged.rows.length);
  /* the first write: nothing stored yet */
  assert.equal(runJs(by.merge.data.transform, { batch, old: { [MODEL_ID]: { edges: [] } } }).rows.length, batch.rows.filter(r => r.id !== '__stream').length);
  /* what the tab reads back */
  const back = await jsonata(STORED_READ).evaluate({ [MODEL_ID]: { edges: [{ node: { data: p.update.data } }] } });
  assert.ok(back.rows.every(r => /^\d\d:\d\d:\d\d$/.test(r.updated)));
  assert.equal(back.rows.length, merged.rows.length);
  assert.deepEqual(JSON.parse(JSON.stringify(await jsonata(STORED_READ).evaluate({ [MODEL_ID]: { edges: [] } }))), { rows: [], hist: [] });
});

test('simsNativeSeed answers {dash, stored: true} from the record, and the MQTT tabs start from it', () => {
  const f = seedFlow(DEVICES), by = refsResolve(f);
  assert.deepEqual(by.smode.data.onTrueNextNodes, ['stry']);
  assert.deepEqual(by.smode.data.onFalseNextNodes, ['try'], 'every other dashboard reads through the gateway as before');
  for (const d of DEVICES) {
    const des = nativeTab(d).props.design, n = names(d);
    const rows = des[n.table].props.query.dataTransform, hist = des[n.hist].props.query.dataTransform;
    if (stored(d)) {
      assert.match(rows.transform, /"stored": true/); assert.match(rows.transform, /\.data\.rows/);
      assert.match(hist.transform, /\.data\.hist/); assert.equal(hist.remote, true);
    } else {
      assert.doesNotMatch(rows.transform, /"stored"/, d.device); assert.equal(hist.remote, false, d.device);
    }
  }
});
