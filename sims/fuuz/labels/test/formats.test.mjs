/* every sample format: renders cleanly, and each simulator's sample message maps to the expected label values
 * (normalizeSignal -> matchTrigger -> planJobs -> the design's Data Mapping flow, the same steps labelsOnSignal and labelsPrint run) */
import test from 'node:test';
import assert from 'node:assert/strict';
import jsonata from 'jsonata';
import { CORE, SEEDS, EVALUATE, allFlows } from '../src/flows.mjs';
import { dataMappings } from '../build.mjs';
import { runFlow } from './engine.mjs';
import { FORMATS, SOURCES, subscriptionId } from '../formats/index.mjs';
import { renderZpl } from '../lib/render.mjs';
import { validVin } from '../../../.sims/mqtt-auto-plant/src/vin.mjs';

const NOW = '2026-12-03T14:05:00.000Z';
const fmt = (b, v) => (b.format ? CORE.formatValue(v, b.format) : v === null || v === undefined ? v : String(v));

test('5 formats, unique ids with the Label Designer prefix, one per simulator source', () => {
  assert.equal(FORMATS.length, 5);
  assert.equal(new Set(FORMATS.map(f => f.id)).size, 5);
  FORMATS.forEach(f => assert.match(f.id, /^zplLabel_/));
  assert.deepEqual(FORMATS.map(f => f.trigger.device).sort(), SOURCES.map(s => s.device).sort());
});

for (const s of SEEDS) {
  test(`${s.id}: sample values merge and render without problems`, () => {
    const d = s.design;
    const r = CORE.merge(d.template, CORE.sampleValues(d), CORE.formatsOf(d));
    assert.deepEqual(r.missing, [], 'every placeholder has a sample');
    assert.ok(!/\{\{/.test(r.zpl));
    const out = renderZpl(r.zpl, d.stock);
    assert.equal(out.labels, 1);
    assert.deepEqual(out.diagnostics, [], 'no renderer warnings (unknown commands, overflow, barcode errors)');
    assert.ok(out.items.length > 5);
    assert.equal(s.customFields.documentType, 'Zpl');
    assert.equal(s.customFields.labelSourceDevice, d.trigger.device);
  });
}

for (const f of FORMATS) {
  test(`${f.id}: the ${f.trigger.device} sample message gives the expected values`, async () => {
    const seed = SEEDS.find(s => s.id === f.id);
    const ev = CORE.normalizeSignal(f.sample.message, f.trigger.device, NOW);
    const src = SOURCES.find(s => s.device === f.trigger.device);
    assert.equal(ev.subscription, src.key, 'the routing key ends in the subscription key');
    const plan = CORE.planJobs([{ id: f.id, name: f.name, active: true, design: seed.design }], ev, {});
    assert.equal(plan.jobs.length, 1, JSON.stringify(plan.skipped));
    const event = plan.jobs[0].event;
    if (f.sample.read) {
      Object.assign(event.fields, CORE.readFields(f.sample.read, seed.design.trigger.read));
    }
    const flows = Object.fromEntries(allFlows().map(x => [x.id, x]));
    const tenant = { flows, dataMappings: Object.fromEntries(dataMappings().map(m => [m.id, m.version.mapping])) };
    assert.ok(seed.design.mapping && seed.design.mapping.flowId, 'a sample design has a native Data Mapping');
    const { values, mappingError } = await jsonata(EVALUATE).evaluate({}, { state: { context: { event, d: seed.design, input: {} } },
      executeFlow: (id, payload) => runFlow(flows[id], payload, tenant) });
    assert.equal(mappingError, undefined, mappingError);
    for (const [k, want] of Object.entries(f.sample.expect)) {
      const b = seed.design.bindings.find(x => x.name === k);
      assert.ok(b, `binding ${k}`);
      assert.equal(fmt(b, values[k]), want, k);
    }
    /* the same message again does not print a second label (change), or the counter has not moved on (everyN) */
    const again = CORE.planJobs([{ id: f.id, active: true, design: seed.design }], ev, { [f.id]: event });
    assert.equal(again.jobs.length, 0);
    /* and the whole label merges */
    const merged = CORE.merge(seed.design.template, values, CORE.formatsOf(seed.design));
    assert.deepEqual(merged.missing, []);
    assert.deepEqual(renderZpl(merged.zpl, seed.design.stock).diagnostics, []);
  });
}

test('the VIN tag sample is a valid VIN of the auto plant simulator', () => {
  const f = FORMATS.find(x => x.trigger.device === 'simsAutoPlantMqtt');
  assert.ok(validVin(f.sample.expect.vin));
});

test('a message of another subscription or topic does not print', () => {
  const f = FORMATS.find(x => x.trigger.topicFilter && x.trigger.device === 'simsMqttFactory');
  const seed = SEEDS.find(s => s.id === f.id);
  const m = JSON.parse(JSON.stringify(f.sample.message));
  const v = typeof m.value === 'string' ? JSON.parse(m.value) : m.value;
  v.topic = 'acme/detroit/assembly/line2/asm-01/PostProduction';
  m.value = v;
  const plan = CORE.planJobs([{ id: f.id, active: true, design: seed.design }], CORE.normalizeSignal(m, f.trigger.device, NOW), {});
  assert.equal(plan.jobs.length, 0);
  assert.match(plan.skipped[0].reason, /topic/);
});

test('subscription ids follow sims.<device>.<key>', () => {
  for (const s of SOURCES) { assert.equal(subscriptionId(s), `sims.${s.device}.${s.key}`); }
});
