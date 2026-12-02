/*
 * The Fuuz package's flow transforms (fuuz/build.mjs), evaluated with JSONata against the simulator's ECC engine.
 * $executeDeviceFunction is bound the way the sapRfc driver would serve it:
 *   'kept'     one connection for the whole flow run (what the write flows need from a fixed driver)
 *   'per-call' a new connection per call, as sapRfc 2026.9.1 does: the commit cannot see the BAPI's work
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import jsonata from 'jsonata';
import { start, CONN } from './lib.mjs';
import { build, transformOf, DEVICE, CALL_FN } from '../fuuz/build.mjs';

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

test('the package: one SAP RFC device, six System flows, no secrets in dist', () => {
  const p = build({ passwd: 'x' });
  assert.equal(p.devices[0].deviceDriverId, 'sapRfc');
  assert.deepEqual(Object.keys(p.devices[0].configuration).sort(), ['ahost', 'ashost', 'client', 'lang', 'options', 'passwd', 'sysnr', 'user']);
  assert.equal(p.flows.length, 6);
  for (const f of p.flows) { assert.equal(f.header.dataFlowTypeId, 'System'); assert.deepEqual(f.nodes.map(n => n.type), ['request', 'tryCatch', 'transform', 'transform', 'response']); }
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
