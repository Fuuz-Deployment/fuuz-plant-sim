/*
 * The sample flows (fuuz/samples.mjs) run against the simulator: every positive case passes, every negative case
 * fails the way it should (and so passes), a broken expectation reports pass false, an unreachable SAP goes down the
 * catch path, and the suite flow's nodes (executeFlow, setContext, transform) add the results up.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import jsonata from 'jsonata';
import { start, httpClientDevice } from './driver.mjs';
import { build, device } from '../fuuz/build.mjs';
import { SAMPLES, SUITE_ID, WRITES, sampleFlow, suiteFlow } from '../fuuz/samples.mjs';

let t;
before(async () => { t = await start(); });
after(() => t.stop());

const node = (flow, id) => flow.nodes.find(n => n.id === id);

/* one sample flow, node by node: request -> try { call } catch { fail } -> response */
async function runSample(id, payload = {}, opts = {}) {
  const flow = sampleFlow(id, 'simsSapS4');
  const calls = [];
  const call = jsonata(node(flow, 'call').data.transform);
  call.registerFunction('executeDeviceFunction', httpClientDevice(t, device('Fuuz-Sim-1'), { calls, ...opts }));
  let out;
  try { out = await call.evaluate(payload); } catch (e) { out = await jsonata(node(flow, 'fail').data.transform).evaluate(payload, { state: { lastError: { message: e.message } } }); }
  return { response: await jsonata(node(flow, 'resp').data.responseTransform).evaluate(out), calls };
}

test('the package carries the sample flows and the suite', () => {
  const ids = build({ passwd: 'x' }).flows.map(f => f.id);
  for (const s of SAMPLES) { assert.ok(ids.includes(s.id), s.id); }
  assert.equal(ids.at(-1), SUITE_ID);
  assert.equal(SAMPLES.filter(s => s.kind === 'positive').length, 7);
  assert.equal(SAMPLES.filter(s => s.kind === 'negative').length, 7);
  for (const s of SAMPLES) {
    assert.deepEqual(sampleFlow(s.id, 'm').nodes.map(n => n.type), ['request', 'tryCatch', 'transform', 'transform', 'response']);
    assert.match(s.id, /^simsSapS4Sample[PN]\d\d[A-Z]/, 'a capital after the digits, so Fuuz keeps the id');
  }
  assert.deepEqual(suiteFlow('m').nodes.filter(n => n.type === 'executeFlow').map(n => n.data.flowId), SAMPLES.map(s => s.id));
});

for (const s of SAMPLES) {
  test(`${s.kind}: ${s.id.replace('simsSapS4Sample', '')} ${s.title}`, async () => {
    const { response, calls } = await runSample(s.id);
    const d = response.data;
    assert.equal(d.case, s.id);
    assert.equal(d.kind, s.kind);
    assert.equal(d.pass, true, JSON.stringify(d, null, 1).slice(0, 1500));
    assert.ok(calls.length >= 1);
  });
}

test('a payload overrides the sample input, and a broken expectation reports pass false', async () => {
  const ok = await runSample('simsSapS4SampleP02OrderDetail', { order: '1000001' });
  assert.equal(ok.response.data.pass, true);
  assert.equal(ok.response.data.result.order, '1000001');
  const wrong = await runSample('simsSapS4SampleP02OrderDetail', { order: '999999' });
  assert.equal(wrong.response.data.pass, false);
  const notNegative = await runSample('simsSapS4SampleN01OrderNotFound', { order: '1000003' });
  assert.equal(notNegative.response.data.pass, false, 'an order that exists does not satisfy the negative case');
});

test('SAP not reachable: the catch path answers pass false with the error', async () => {
  const { response } = await runSample('simsSapS4SampleP01OrderList', {}, { unreachable: true });
  assert.equal(response.data.pass, false);
  assert.match(response.data.error, /GET \/sap\/opu\/odata\/sap\/API_PRODUCTION_ORDER_2_SRV\/A_ProductionOrder_2.*ECONNREFUSED/);
  assert.equal(response.data.case, 'simsSapS4SampleP01OrderList');
});

test('posting samples change the data', async () => {
  const yieldOf = async () => (await runSample('simsSapS4SampleP02OrderDetail')).response.data.result.operations[0].yield;
  const y0 = await yieldOf();
  assert.equal((await runSample(WRITES[0])).response.data.pass, true);
  assert.equal(await yieldOf(), y0 + 1);
});

/* the suite flow, walked node by node; executeFlow runs the named sample flow, setContext replaces the context */
test('the suite flow runs every sample and adds up the results', async () => {
  const flow = suiteFlow('simsSapS4');
  let state = { context: {} }, payload = {}, cur = 'req', answer;
  const ran = [];
  for (let guard = 0; cur && guard < 200; guard++) {
    const n = node(flow, cur);
    const ev = expr => { const e = jsonata(expr); e.assign('state', state); return e.evaluate(payload); };
    if (n.type === 'setContext') { state = { ...state, context: await ev(n.data.transform) }; } else if (n.type === 'executeFlow') {
      ran.push(n.data.flowId);
      payload = (await runSample(n.data.flowId, await ev(n.data.payloadTransform))).response;
    } else if (n.type === 'transform') { payload = await ev(n.data.transform); } else if (n.type === 'response') { answer = await ev(n.data.responseTransform); }
    cur = n.data.nextNodes?.[0];
  }
  assert.deepEqual(ran, SAMPLES.map(s => s.id));
  const d = answer.data;
  assert.equal(d.total, SAMPLES.length);
  assert.equal(d.failed, 0, JSON.stringify(d.failures, null, 1).slice(0, 1500));
  assert.equal(d.passed, SAMPLES.length);
  assert.equal(d.ok, true);
});
