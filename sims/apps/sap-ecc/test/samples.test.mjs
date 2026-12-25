/*
 * The sample BAPI flows (fuuz/samples.mjs) run against the simulator: every positive case passes, every negative
 * case fails the way it should (and so passes), a broken expectation reports pass false, an unreachable SAP goes
 * down the catch path, and the suite flow's nodes (executeFlow, setContext, transform) add the results up.
 *
 * As in fuuz.test.mjs: $executeDeviceFunction is a real HTTP request to the simulator with the HTTP Client device's
 * headers, and the xmlToJson node is emulated with fast-xml-parser (xml2js, explicitArray false).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import jsonata from 'jsonata';
import { XMLParser } from 'fast-xml-parser';
import { start } from './lib.mjs';
import { build } from '../fuuz/build.mjs';
import { soapDevice, SOAP_DEVICE } from '../fuuz/soap.mjs';
import { SAMPLES, SUITE_ID, WRITES, sampleFlow, suiteFlow } from '../fuuz/samples.mjs';

let t;
before(async () => { t = await start(); });
after(async () => { await t.stop(); });

const xml2js = new XMLParser({ ignoreAttributes: true, parseTagValue: false, trimValues: false });
const node = (flow, id) => flow.nodes.find(n => n.id === id);

/* one sample flow, node by node: request -> try { call -> parse } catch { fail } -> response */
async function runSample(id, payload = {}, { unreachable = false } = {}) {
  const flow = sampleFlow(id, 'simsSapEcc');
  const dev = soapDevice('Fuuz-Sim-1');
  const calls = [];
  const call = jsonata(node(flow, 'call').data.transform);
  call.registerFunction('executeDeviceFunction', async ({ deviceId, functionId, request }) => {
    assert.equal(deviceId, SOAP_DEVICE);
    assert.equal(functionId, 'HTTPRequest');
    calls.push(request.data.match(/<urn:([A-Z_0-9]+)/)[1]);
    if (unreachable) { return { error: { message: 'connect ECONNREFUSED host.docker.internal:8121' } }; }
    const r = await fetch(new URL(request.path, t.base).href, { method: request.type, headers: { ...dev.configuration.headers, ...request.headers }, body: request.data });
    const sc = r.headers.get('set-cookie');
    const res = { statusCode: r.status, headers: sc ? { 'set-cookie': [sc] } : {}, body: await r.text() };
    /* as the HTTP Client driver does: a non-2xx status (a SOAP fault is HTTP 500) comes back as an HttpError */
    return r.ok ? { response: res } : { error: { name: 'HttpError', message: `HTTP ${r.status}`, jse_info: { response: res } } };
  });
  let out;
  try {
    const doc = await call.evaluate(payload);
    out = await jsonata(node(flow, 'parse').data.outputTransform).evaluate(xml2js.parse(doc));
  } catch (e) {
    out = await jsonata(node(flow, 'fail').data.transform).evaluate(payload, { state: { lastError: { message: e.message } } });
  }
  return { response: await jsonata(node(flow, 'resp').data.responseTransform).evaluate(out), calls };
}

test('the package carries the sample flows and the suite', () => {
  const p = build({ passwd: 'x' });
  const ids = p.flows.map(f => f.id);
  for (const s of SAMPLES) { assert.ok(ids.includes(s.id), s.id); }
  assert.equal(ids.at(-1), SUITE_ID);
  assert.equal(SAMPLES.filter(s => s.kind === 'positive').length, 7);
  assert.equal(SAMPLES.filter(s => s.kind === 'negative').length, 7);
  for (const s of SAMPLES) {
    const f = sampleFlow(s.id, 'm');
    assert.deepEqual(f.nodes.map(n => n.type), ['request', 'tryCatch', 'transform', 'xmlToJson', 'transform', 'response']);
    assert.equal(f.header.dataFlowTypeId, 'System');
    assert.match(s.id, /^simsSapEccSample[PN]\d\d[A-Z]/, 'a capital after the digits, so Fuuz keeps the id');
  }
  const suite = suiteFlow('m');
  assert.deepEqual(suite.nodes.filter(n => n.type === 'executeFlow').map(n => n.data.flowId), SAMPLES.map(s => s.id));
});

for (const s of SAMPLES) {
  test(`${s.kind}: ${s.id.replace('simsSapEccSample', '')} ${s.title}`, async () => {
    const { response, calls } = await runSample(s.id);
    const d = response.data;
    assert.equal(d.case, s.id);
    assert.equal(d.kind, s.kind);
    assert.equal(d.pass, true, JSON.stringify(d, null, 1).slice(0, 1500));
    assert.equal(calls[0], s.calls[0].split(' ')[0], 'the first function module called');
  });
}

test('negative cases really are failures: rollback instead of commit, faults, no posting', async () => {
  const n2 = await runSample('simsSapEccSampleN02ConfirmNotReleased');
  assert.deepEqual(n2.calls, ['BAPI_PRODORDCONF_CREATE_TT', 'BAPI_TRANSACTION_ROLLBACK']);
  assert.match(n2.response.data.result.messages.map(m => m.message).join(' '), /CRTD/);
  const n7 = await runSample('simsSapEccSampleN07GoodsReceiptNoOrder');
  assert.deepEqual(n7.calls, ['BAPI_PRODORD_GET_DETAIL'], 'no goods movement attempted');
  const n5 = await runSample('simsSapEccSampleN05ValueTooLong');
  assert.equal(n5.response.data.result.fault.faultstring, 'RFC_CONVERSION_FAILURE');
  const n6 = await runSample('simsSapEccSampleN06MissingParameter');
  assert.match(JSON.stringify(n6.response.data.result.fault), /NUMBER/);
});

test('a payload overrides the sample input, and a broken expectation reports pass false', async () => {
  const ok = await runSample('simsSapEccSampleP02OrderDetail', { order: '1000001' });
  assert.equal(ok.response.data.pass, true);
  assert.equal(ok.response.data.result.order, '000001000001');
  const wrong = await runSample('simsSapEccSampleP02OrderDetail', { order: '999999' });
  assert.equal(wrong.response.data.pass, false);
  const notNegative = await runSample('simsSapEccSampleN01OrderNotFound', { order: '1000003' });
  assert.equal(notNegative.response.data.pass, false, 'an order that exists does not satisfy the negative case');
});

test('SAP not reachable: the catch path answers pass false with the error', async () => {
  const { response } = await runSample('simsSapEccSampleP01OrderList', {}, { unreachable: true });
  assert.equal(response.data.pass, false);
  assert.match(response.data.error, /BAPI_PRODORD_GET_LIST: connect ECONNREFUSED/);
  assert.equal(response.data.case, 'simsSapEccSampleP01OrderList');
});

test('posting samples change the data; read-only samples do not', async () => {
  const yieldOf = async () => (await runSample('simsSapEccSampleP02OrderDetail')).response.data.result.operations[0].yield;
  const y0 = await yieldOf();
  assert.equal((await runSample('simsSapEccSampleP05ConfirmTestRun')).response.data.pass, true);
  assert.equal(await yieldOf(), y0, 'a test run posts nothing');
  assert.equal((await runSample(WRITES[0])).response.data.pass, true);
  assert.equal(await yieldOf(), y0 + 1);
});

/* the suite flow, walked node by node; executeFlow runs the named sample flow, setContext replaces the context */
test('the suite flow runs every sample and adds up the results', async () => {
  const flow = suiteFlow('simsSapEcc');
  let state = { context: {} }, payload = {}, cur = 'req', ran = [], answer;
  for (let guard = 0; cur && guard < 200; guard++) {
    const n = node(flow, cur);
    const ev = expr => { const e = jsonata(expr); e.assign('state', state); return e.evaluate(payload); };
    if (n.type === 'request') { /* payload as sent */ } else if (n.type === 'setContext') { state = { ...state, context: await ev(n.data.transform) }; } else if (n.type === 'executeFlow') {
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
  assert.deepEqual(d.results.map(r => r.kind), SAMPLES.map(s => s.kind));
});
