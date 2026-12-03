/* the native Data Mappings: mappings/*.json is what the Fuuz Data Mapper saved for formats/mappings.mjs, and it still
 * gives the values the editor recorded for the sample (tools/mappings.mjs import checks the same at import time) */
import test from 'node:test';
import assert from 'node:assert/strict';
import { MAPPINGS } from '../formats/mappings.mjs';
import { FORMATS } from '../formats/index.mjs';
import { SEEDS } from '../src/flows.mjs';
import { dataMappings } from '../build.mjs';
import { runMapping, formatDate, specGraph, schemaOf, mappingFlow } from '../lib/mapping.mjs';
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

test('mapping flow: Request -> try (Prepare?) -> Data Mapping -> { values }; a failure answers { values: {}, error }', () => {
  const vin = mappingFlow(MAPPINGS.find(m => m.flowId === 'labelMapVinTag'), 'simsLabels');
  assert.deepEqual(vin.nodes.map(n => n.type), ['request', 'tryCatch', 'response', 'transform', 'dataMapping', 'response']);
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
