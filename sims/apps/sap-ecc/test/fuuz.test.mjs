/*
 * The Fuuz package's flow transforms (fuuz/build.mjs), evaluated with JSONata against the simulator's ECC engine.
 * $executeDeviceFunction is bound the way the sapRfc driver would serve it:
 *   'kept'     one connection for the whole flow run (what the write flows need from a fixed driver)
 *   'per-call' a new connection per call, as sapRfc 2026.9.1 does: the commit cannot see the BAPI's work
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import jsonata from 'jsonata';
import { start, CONN } from '../../../.sims/sap-ecc/test/lib.mjs';
import { XMLParser } from 'fast-xml-parser';
import { build, transformOf, DEVICE, CALL_FN } from '../fuuz/build.mjs';
import { soapCallTransform, soapParseTransform, soapDevice, SOAP_DEVICE } from '../fuuz/soap.mjs';

let t;
before(async () => { t = await start(); });
after(async () => { await t.stop(); });

async function run(flowId, input, mode = 'kept') {
  const sys = t.sys;
  let conn = mode === 'kept' ? sys.open(CONN) : null;
  const calls = [];
  const expr = jsonata(transformOf(flowId));
  expr.registerFunction('executeDeviceFunction', ({ deviceId, functionId, request }) => {
    assert.equal(deviceId, DEVICE);
    assert.equal(functionId, CALL_FN);
    assert.equal(request.functionName, request.remoteFunctionModuleName);
    calls.push(request.functionName);
    const c = conn || sys.open(CONN);
    try { return { response: sys.call(c, request.functionName, request.parameters, request.options) }; } catch (e) { return { error: e.rfc }; } finally { if (!conn) { sys.close(c); } }
  });
  try { return { out: await expr.evaluate(input), calls }; } catch (e) { return { thrown: e.message, calls }; } finally { if (conn) { sys.close(conn); } }
}

test('the package: an HTTP Client (SOAP) device, six work flows, 14 samples and their suite; no SAP RFC device', () => {
  const p = build({ passwd: 'x' });
  assert.deepEqual(p.devices.map(d => d.deviceDriverId), ['HTTPClient']);
  assert.deepEqual(p.links.map(l => l.deviceId), ['simsSapEccSoap']);
  assert.equal(p.flows.length, 6 + 14 + 1);
  assert.ok(!p.flows.some(f => f.nodes.some(n => n.name === 'Call SAP ECC (SAP RFC device)')), 'no flow calls the SAP RFC device');
  const r = build({ passwd: 'x', rfc: true });
  assert.deepEqual(r.devices.map(d => d.deviceDriverId), ['HTTPClient', 'sapRfc']);
  assert.deepEqual(Object.keys(r.devices[1].configuration).sort(), ['ahost', 'ashost', 'client', 'lang', 'options', 'passwd', 'sysnr', 'user']);
  assert.equal(r.flows.length, 12 + 14 + 1);
  for (const f of p.flows) { assert.equal(f.header.dataFlowTypeId, 'System'); }
  assert.deepEqual(p.flows[0].nodes.map(n => n.type), ['request', 'tryCatch', 'transform', 'xmlToJson', 'transform', 'response']);
  assert.deepEqual(r.flows[6].nodes.map(n => n.type), ['request', 'tryCatch', 'transform', 'transform', 'response']);
  assert.match(build({ passwd: '<SAP_ECC_RFC_PASSWORD>' }).devices[0].configuration.headers.Authorization, /^Basic <base64 of RFC_FUUZ:SAP_ECC_RFC_PASSWORD>$/);
});

/*
 * The HTTP (SOAP) flows: the call transform runs with $executeDeviceFunction bound to a real HTTP request against the
 * simulator (device baseUrl + headers, as the HTTP Client driver sends them), and the parse transform runs on the
 * reply parsed the way Fuuz's xmlToJson node (xml2js, explicitArray false) shapes it.
 */
const xml2js = new XMLParser({ ignoreAttributes: true, parseTagValue: false, trimValues: false });
async function runSoap(flowId, input, { cookies = true } = {}) {
  const dev = soapDevice('Fuuz-Sim-1');
  const calls = [];
  const call = jsonata(soapCallTransform(flowId));
  call.registerFunction('executeDeviceFunction', async ({ deviceId, functionId, request }) => {
    assert.equal(deviceId, SOAP_DEVICE);
    assert.equal(functionId, 'HTTPRequest');
    const headers = { ...dev.configuration.headers, ...(cookies ? request.headers : {}) };
    const r = await fetch(new URL(request.path, t.base).href, { method: request.type, headers, body: request.data });
    calls.push(request.data.match(/<urn:([A-Z_0-9]+)/)[1]);
    const sc = r.headers.get('set-cookie');
    const res = { statusCode: r.status, headers: sc ? { 'set-cookie': [sc] } : {}, body: await r.text() };
    /* as the HTTP Client driver does: a non-2xx status (a SOAP fault is HTTP 500) comes back as an HttpError */
    return r.ok ? { response: res } : { error: { name: 'HttpError', message: `HTTP ${r.status}`, jse_info: { response: res } } };
  });
  let doc;
  try { doc = await call.evaluate(input); } catch (e) { return { thrown: e.message, calls }; }
  const out = await jsonata(soapParseTransform(flowId)).evaluate(xml2js.parse(doc));
  return { out, calls };
}

test('HTTP flows: reads over RFC-SOAP', async () => {
  const l = (await runSoap('simsSapEccSoapOrderList', { status: 'REL' })).out;
  assert.equal(l.ok, true, JSON.stringify(l));
  assert.ok(l.count > 3);
  assert.ok(l.orders.every(o => o.status.includes('REL')));
  const d = (await runSoap('simsSapEccSoapOrderDetail', { order: '1000003' })).out;
  assert.equal(d.ok, true, JSON.stringify(d));
  assert.equal(d.operations.length, 3);
  assert.ok(d.components.some(c => c.backflush));
  assert.equal((await runSoap('simsSapEccSoapOrderDetail', { order: '999' })).out.ok, false);
  const s = (await runSoap('simsSapEccSoapStock', { material: '300007' })).out;
  assert.deepEqual(s.stock.map(x => x.storageLocation).sort(), ['0001', '0002']);
  const g = (await runSoap('simsSapEccSoapCall', { functionName: 'BAPI_MATERIAL_GET_DETAIL', parameters: { MATERIAL: '100001' } })).out;
  assert.equal(g.result.MATERIAL_GENERAL_DATA.MATL_TYPE, 'FERT');
  assert.equal(g.ok, true, 'ok is true, not undefined, when there is no fault');
  const nogr = (await runSoap('simsSapEccSoapGoodsReceipt', { order: '999999', quantity: 1 })).out;
  assert.equal(nogr.ok, false, 'a goods receipt for an order that does not exist is not ok');
  const f = (await runSoap('simsSapEccSoapCall', { functionName: 'RFC_READ_TABLE', parameters: { QUERY_TABLE: 'NOPE' } })).out;
  assert.equal(f.ok, false);
  assert.equal(f.fault.faultstring, 'TABLE_NOT_AVAILABLE');
});

test('HTTP flows: confirmation and goods receipt commit in the same SAP session', async () => {
  const before = (await runSoap('simsSapEccSoapOrderDetail', { order: '1000003' })).out.operations[1].yield;
  const c = await runSoap('simsSapEccSoapConfirm', { order: '1000003', operation: '20', yield: 3, text: 'over SOAP' });
  assert.equal(c.out.ok, true, JSON.stringify(c.out));
  assert.equal(c.out.committed, true);
  assert.deepEqual(c.calls, ['BAPI_PRODORDCONF_CREATE_TT', 'BAPI_TRANSACTION_COMMIT']);
  assert.equal((await runSoap('simsSapEccSoapOrderDetail', { order: '1000003' })).out.operations[1].yield, before + 3);
  const g = await runSoap('simsSapEccSoapGoodsReceipt', { order: '1000001', quantity: 4, reference: 'FUUZ-LOT-2' });
  assert.equal(g.out.ok, true, JSON.stringify(g.out));
  assert.match(g.out.materialDocument, /^49\d{8}$/);
  assert.deepEqual(g.calls, ['BAPI_PRODORD_GET_DETAIL', 'BAPI_GOODSMVT_CREATE', 'BAPI_TRANSACTION_COMMIT']);
  const bad = await runSoap('simsSapEccSoapConfirm', { order: '1000004', operation: '10', yield: 5 });
  assert.equal(bad.out.ok, false);
  assert.match(bad.out.messages.map(m => m.message).join(' '), /System status CRTD is active/);
  assert.equal(bad.calls.at(-1), 'BAPI_TRANSACTION_ROLLBACK');
});

test('HTTP flows: a client that drops the cookie loses the confirmation', async () => {
  const before = (await runSoap('simsSapEccSoapOrderDetail', { order: '1000002' })).out.operations[0].yield;
  const c = await runSoap('simsSapEccSoapConfirm', { order: '1000002', operation: '10', yield: 2 }, { cookies: false });
  assert.equal(c.out.ok, true);
  assert.equal((await runSoap('simsSapEccSoapOrderDetail', { order: '1000002' })).out.operations[0].yield, before);
  /* the abandoned session still holds the order lock until it times out */
  const blocked = await runSoap('simsSapEccSoapConfirm', { order: '1000002', operation: '10', yield: 1 });
  assert.equal(blocked.out.ok, false);
  for (const [id, s] of t.server.sessions) { if (s.soap) { t.sys.close(s.conn); t.server.sessions.delete(id); } }
});

test('order list, detail and stock', async () => {
  const l = (await run('simsSapEccOrderList', { status: 'REL' })).out;
  assert.equal(l.ok, true);
  assert.ok(l.count > 3);
  assert.ok(l.orders.every(o => o.status.includes('REL')));
  const d = (await run('simsSapEccOrderDetail', { order: '1000003' })).out;
  assert.equal(d.ok, true);
  assert.equal(d.order, '000001000003');
  assert.equal(d.operations.length, 3);
  assert.ok(d.components.some(c => c.backflush));
  const nf = (await run('simsSapEccOrderDetail', { order: '999' })).out;
  assert.equal(nf.ok, false);
  const s = (await run('simsSapEccStock', { material: '300007' })).out;
  assert.equal(s.ok, true);
  assert.deepEqual(s.stock.map(x => x.storageLocation).sort(), ['0001', '0002']);
  assert.ok(s.stock.every(x => typeof x.unrestricted === 'number' && x.unrestricted > 0));
});

test('confirm and goods receipt commit on a kept connection', async () => {
  const before = (await run('simsSapEccOrderDetail', { order: '1000003' })).out.operations[0].yield;
  const c = await run('simsSapEccConfirm', { order: '1000003', operation: '10', yield: 5, text: 'from a Fuuz flow' });
  assert.equal(c.out.ok, true, JSON.stringify(c.out));
  assert.equal(c.out.committed, true);
  assert.match(c.out.confirmation, /^\d{10}$/);
  assert.deepEqual(c.calls, ['BAPI_PRODORDCONF_CREATE_TT', 'BAPI_TRANSACTION_COMMIT']);
  assert.equal((await run('simsSapEccOrderDetail', { order: '1000003' })).out.operations[0].yield, before + 5);
  const g = await run('simsSapEccGoodsReceipt', { order: '1000001', quantity: 10, reference: 'FUUZ-LOT-1' });
  assert.equal(g.out.ok, true, JSON.stringify(g.out));
  assert.match(g.out.materialDocument, /^49\d{8}$/);
  const bad = await run('simsSapEccConfirm', { order: '1000004', operation: '10', yield: 5 });
  assert.equal(bad.out.ok, false);
  assert.match(bad.out.messages[0].message, /System status CRTD is active/);
  assert.equal(bad.calls.at(-1), 'BAPI_TRANSACTION_ROLLBACK');
});

test('with a connection per call (sapRfc 2026.9.1) the confirmation is lost', async () => {
  const before = (await run('simsSapEccOrderDetail', { order: '1000003' })).out.operations[0].yield;
  const c = await run('simsSapEccConfirm', { order: '1000003', operation: '10', yield: 7 }, 'per-call');
  assert.equal(c.out.ok, true);                               /* every call answered without an error ... */
  assert.equal((await run('simsSapEccOrderDetail', { order: '1000003' })).out.operations[0].yield, before);   /* ... and nothing was saved */
});

test('generic call flow and RFC errors', async () => {
  const r = (await run('simsSapEccCall', { functionName: 'bapi_material_get_detail', parameters: { MATERIAL: '100001' } })).out;
  assert.equal(r.result.MATERIAL_GENERAL_DATA.MATL_TYPE, 'FERT');
  const e = await run('simsSapEccCall', { functionName: 'Z_NOPE' });
  assert.match(e.thrown, /Z_NOPE: ID:FL Type:E Number:046/);
});
