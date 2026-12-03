/* the native Data Mappings: mappings/*.json is what the Fuuz Data Mapper saved for formats/mappings.mjs, and it still
 * gives the values the editor recorded for the sample (tools/mappings.mjs import checks the same at import time) */
import test from 'node:test';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { MAPPINGS } from '../formats/mappings.mjs';
import { FORMATS } from '../formats/index.mjs';
import { SEEDS } from '../src/flows.mjs';
import { dataMappings } from '../build.mjs';
import { runMapping, formatDate, specGraph, schemaOf, mappingFlow, fitToSchema } from '../lib/mapping.mjs';
import { allFlows } from '../src/flows.mjs';
import { sampleInput } from '../tools/mappings.mjs';

const canon = o => JSON.stringify(Object.keys(o).sort().map(k => [k, o[k]]));

test('one Data Mapping and one mapping flow per sample design, every placeholder mapped', () => {
  assert.deepEqual(MAPPINGS.map(m => m.designId).sort(), FORMATS.map(f => f.id).sort());
  for (const m of MAPPINGS) {
    const seed = SEEDS.find(s => s.id === m.designId);
    assert.deepEqual(seed.design.mapping, { flowId: m.flowId, dataMappingId: m.dataMappingId });
    assert.deepEqual(Object.keys(m.outputs).sort(), seed.design.bindings.map(b => b.name).sort(), `${m.designId}: outputs = placeholders`);
    assert.ok(!seed.design.bindings.some(b => b.path !== b.name), `${m.designId}: no JSONata paths left in the bindings`);
  }
});

for (const dm of dataMappings()) {
  test(`${dm.id}: the saved mapping matches the spec and still gives the editor's sample result`, async () => {
    const spec = MAPPINGS.find(m => m.dataMappingId === dm.id);
    const payload = await sampleInput(spec);
    /* the routing key names the gateway (SIMS_GATEWAY), which the mappings never read */
    const noKey = o => { const c = JSON.parse(JSON.stringify(o)); delete c.routingKey; return c; };
    assert.deepEqual(noKey(dm.testCases[0].payload), noKey(payload), 'the sample input has not changed since the import (rerun tools/mappings.mjs)');
    assert.equal(canon(runMapping(dm.version.mapping, payload)), canon(dm.testCases[0].result));
    const graph = specGraph(spec, schemaOf(payload));
    const nodes = Object.values(dm.version.mapping.nodes);
    assert.equal(nodes.length, graph.nodes.length + 2, 'schema nodes + the spec helpers (rerun tools/mappings.mjs after changing formats/mappings.mjs)');
    assert.deepEqual(dm.version.mapping.outputSchema, graph.outputSchema);
    assert.ok(dm.version.diagram.layers.some(l => l.type === 'diagram-nodes' && Object.keys(l.models).length === nodes.length), 'the editor diagram has every node');
    const models = Object.values(dm.version.diagram.layers.find(l => l.type === 'diagram-nodes').models);
    assert.ok(models.every(m => Number.isFinite(m.x) && Number.isFinite(m.y)), 'every node has a position (layoutDiagram)');
    assert.equal(new Set(models.map(m => `${m.x},${m.y}`)).size, models.length, 'no two nodes open on top of each other');
  });
}

test('mapping flow: Request -> try (Prepare?) -> Fit -> Data Mapping -> { values }; a failure answers { values: {}, error }', () => {
  const vin = mappingFlow(MAPPINGS.find(m => m.flowId === 'labelMapVinTag'), 'simsLabels');
  assert.deepEqual(vin.nodes.map(n => n.type), ['request', 'tryCatch', 'response', 'transform', 'setContext', 'javascriptTransform', 'dataMapping', 'response']);
  assert.deepEqual(vin.nodes.find(n => n.type === 'dataMapping').data.dataMappingId, { id: 'labelMap_VinTag', name: 'Label: VIN tag (Spartanburg)' });
  const milk = mappingFlow(MAPPINGS.find(m => m.flowId === 'labelMapMilkCase'), 'simsLabels');
  assert.ok(!milk.nodes.some(n => n.id === 'prep'), 'no Prepare step when the Data Mapper does it all');
});

test('formatDate: the moment tokens the mappings use, in UTC', () => {
  assert.equal(formatDate('2026-12-03T14:05:09.000Z', 'YYYY-MM-DD HH:mm'), '2026-12-03 14:05');
  assert.equal(formatDate('2026-12-24T14:05:00.000Z', 'MMM DD YYYY'), 'Dec 24 2026');
  assert.equal(formatDate('2026-12-03T14:05:00.000Z', '[D]YYDDDD[F1]'), 'D26337F1');
  assert.equal(formatDate('nope', 'YYYY'), null);
});

/* a live gateway event is not the sample: the OPC UA count arrives without a routing key and the payload can be the
   node's object. The Data Mapping node rejects an input that fails its schema, which stopped every signal label. */
test('fitToSchema: a live event passes the input schema and maps to the same values as the sample', async () => {
  const milk = MAPPINGS.find(m => m.flowId === 'labelMapMilkCase');
  const doc = JSON.parse(fs.readFileSync(new URL('../mappings/labelMapMilkCase.json', import.meta.url), 'utf8'));
  const sample = await sampleInput(milk);
  const live = { ...sample, subscription: null, routingKey: null, value: String(sample.value), payload: { value: sample.value, nodeId: 'ns=1;s=x' }, count: sample.count };
  const fitted = fitToSchema(live, doc.mapping.inputSchema);
  assert.equal(fitted.routingKey, undefined, 'a null routing key is left out');
  assert.equal(fitted.payload, undefined, 'an object payload where the schema wants a number is left out');
  assert.equal(fitted.value, sample.value, 'numeric text becomes the number the schema wants');
  assert.equal(canon(runMapping(doc.mapping, fitted)), canon(runMapping(doc.mapping, sample)));
  assert.deepEqual(fitToSchema({ a: 12, b: true, c: 'x', d: [1, '2', 'z'] },
    { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' }, c: { type: 'integer' }, d: { type: 'array', items: { type: 'integer' } } } }),
    { a: '12', b: 'true', d: [1, 2] });
});

test('the Fit node runs fitToSchema on the kept event (the deployed JavaScript, run here)', () => {
  const doc = JSON.parse(fs.readFileSync(new URL('../mappings/labelMapMilkCase.json', import.meta.url), 'utf8'));
  const flow = allFlows().find(f => f.id === 'labelMapMilkCase');
  const fit = flow.nodes.find(n => n.id === 'fit');
  assert.equal(flow.nodes.find(n => n.id === 'keep').data.nextNodes[0], 'fit');
  assert.equal(fit.data.nextNodes[0], 'map');
  const ev = { device: 'simsFoodPlantOpcua', subscription: null, routingKey: null, value: 40001, count: '40001', fields: {} };
  const run = new Function('$state', fit.data.transform);
  assert.deepEqual(run({ context: { ev } }), fitToSchema(ev, doc.mapping.inputSchema));
  assert.deepEqual(run({ context: { ev: null } }), {});
});
