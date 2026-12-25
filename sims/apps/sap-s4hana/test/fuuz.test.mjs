/*
 * The Fuuz package (fuuz/build.mjs): its records, and every work flow's call transform evaluated with JSONata against
 * the simulator, $executeDeviceFunction bound to real HTTP requests with the HTTP Client device's headers.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import jsonata from 'jsonata';
import { start, httpClientDevice, imStock } from './driver.mjs';
import { build, device, transformOf, failTransform, WORK } from '../fuuz/build.mjs';
import { packageDefinition } from '../fuuz/package.mjs';

let t;
before(async () => { t = await start(); });
after(() => t.stop());

/* lose(request): what the device answers, instead of SAP's reply, after SAP has handled the request */
async function run(id, input, { lose = () => {}, ...opts } = {}) {
  const calls = [];
  const e = jsonata(transformOf(id));
  const dev = httpClientDevice(t, device('Fuuz-Sim-1'), { calls, ...opts });
  e.registerFunction('executeDeviceFunction', async x => { const r = await dev(x); return lose(x.request) || r; });
  try { return { out: await e.evaluate(input), calls }; } catch (err) {
    return { out: await jsonata(failTransform(id)).evaluate(input, { state: { lastError: { message: err.message } } }), calls, thrown: err.message };
  }
}

test('the package: one HTTP Client device on the gateway, nine work flows, 14 samples and the suite', () => {
  const p = build({ passwd: 'x' });
  assert.deepEqual(p.devices.map(d => [d.id, d.deviceDriverId]), [['simsSapS4', 'HTTPClient']]);
  assert.equal(p.devices[0].configuration.baseUrl, 'http://host.docker.internal:8123');
  assert.equal(p.devices[0].configuration.headers.Authorization, 'Basic ' + Buffer.from('RFC_FUUZ:x').toString('base64'));
  assert.deepEqual(p.links, [{ id: 'sims-gateway.simsSapS4', deviceGatewayId: 'sims-gateway', deviceId: 'simsSapS4' }]);
  assert.equal(p.flows.length, Object.keys(WORK).length + 14 + 1);
  assert.equal(Object.keys(WORK).length, 9);
  for (const f of p.flows) {
    assert.equal(f.header.dataFlowTypeId, 'System');
    assert.match(f.id, /^simsSapS4[A-Z]/);
    assert.doesNotMatch(f.id, /\d[a-z]/, 'a capital after digits, so Fuuz keeps the id');
  }
  assert.deepEqual(p.flows[0].nodes.map(n => n.type), ['request', 'tryCatch', 'transform', 'transform', 'response']);
  assert.match(build({ passwd: '<SAP_S4_PASSWORD>' }).devices[0].configuration.headers.Authorization, /^Basic <base64 of RFC_FUUZ:SAP_S4_PASSWORD>$/);
  const d = packageDefinition();
  assert.equal(d.definition.id, 'simsSapS4');
  assert.deepEqual(d.selections.map(s => s.modelName), ['ModuleGroup', 'Module', 'Device', 'DeviceGatewayDevice', 'DataFlow']);
});

test('reads: order list (status filter), order detail, stock, generic GET', async () => {
  const l = (await run('simsSapS4OrderList', { status: 'REL' })).out;
  assert.equal(l.ok, true, JSON.stringify(l));
  assert.ok(l.count >= 3);
  assert.ok(l.orders.every(o => o.status.includes('REL')));
  assert.match(l.orders[0].start, /^\d{4}-\d\d-\d\d$/);
  const all = (await run('simsSapS4OrderList', {})).out;
  assert.ok(all.count > l.count);
  const d = (await run('simsSapS4OrderDetail', { order: '1000003' })).out;
  assert.equal(d.ok, true, JSON.stringify(d));
  assert.equal(d.order, '1000003');
  assert.ok(d.operations.length >= 2);
  assert.equal(typeof d.operations[0].yield, 'number');
  assert.ok(d.status.includes('REL'));
  const s = (await run('simsSapS4Stock', { material: '300007' })).out;
  assert.equal(s.ok, true);
  assert.deepEqual(s.stock.map(x => x.storageLocation).sort(), ['0001', '0002']);
  const g = (await run('simsSapS4Get', { service: 'API_WAREHOUSE_STORAGE_BIN', path: "WarehouseStorageBin?$filter=StorageType eq '9020'" })).out;
  assert.equal(g.ok, true, JSON.stringify(g));
  assert.equal(g.data.results[0].StorageBin, 'GI-ZONE');
  const nf = (await run('simsSapS4OrderDetail', { order: '42' })).out;
  assert.equal(nf.ok, false);
  assert.equal(nf.status, 404);
  assert.equal(nf.error.code, '/IWBEP/CM_MGW_RT/020');
});

test('a write fetches the CSRF token first and sends it with the cookie', async () => {
  const { out, calls } = await run('simsSapS4Confirm', { order: '1000003', operation: '10', yield: 2, scrap: 1, text: 'from Fuuz' });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.deepEqual(calls, ['GET /sap/opu/odata/sap/API_PROD_ORDER_CONFIRMATION_2_SRV/', 'POST /sap/opu/odata/sap/API_PROD_ORDER_CONFIRMATION_2_SRV/ProdnOrdConf2']);
  assert.equal(out.operation, '0010');
  assert.equal(out.yield, 2);
  assert.match(out.confirmation, /^\d+$/);
  const bad = (await run('simsSapS4Confirm', { order: '1000004', operation: '10', yield: 1 })).out;
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'BS/013');
  assert.match(bad.error.message, /CRTD/);
});

test('goods movements: one item from flat input, several items, an SAP error', async () => {
  const a = await imStock(t, '300007', '0001');
  const r = (await run('simsSapS4GoodsMovement', { movementType: '311', material: '300007', storageLocation: '0001', receivingStorageLocation: '0002', quantity: 3 })).out;
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.code, '04');
  assert.deepEqual(r.items.map(i => i.debitCredit), ['H', 'S']);
  assert.equal(await imStock(t, '300007', '0001'), a - 3);
  const gr = (await run('simsSapS4GoodsMovement', { items: [{ movementType: '101', order: '1000002', material: '100001', storageLocation: '0003', quantity: 2 }], reference: 'MES-1' })).out;
  assert.equal(gr.ok, true, JSON.stringify(gr));
  assert.equal(gr.code, '02');
  assert.equal(gr.items[0].order, '1000002');
  const d = (await run('simsSapS4GoodsMovement', { movementType: '201', material: '300001', storageLocation: '0001', costCenter: '4100', quantity: 1e6 })).out;
  assert.equal(d.ok, false);
  assert.equal(d.error.code, 'M7/021');
});

test('EWM: create and confirm in one flow, confirm with DIFF, pick a delivery and post its goods issue', async () => {
  const c = await run('simsSapS4WarehouseTaskCreate', { product: '100001', quantity: 5, sourceBin: '0010-01-01-A', destinationBin: 'BULK-01', confirm: true });
  assert.equal(c.out.ok, true, JSON.stringify(c.out));
  assert.equal(c.out.status, 'C');
  assert.deepEqual(c.calls.map(x => x.split(' ')[0]), ['GET', 'POST', 'POST'], 'one token for both changes');
  const open = (await run('simsSapS4WarehouseTaskCreate', { product: '100002', quantity: 10, sourceBin: '0010-01-02-A', destinationBin: 'BULK-02' })).out;
  assert.equal(open.status, '');
  const short = (await run('simsSapS4WarehouseTaskConfirm', { task: open.task, quantity: 9 })).out;
  assert.equal(short.ok, false, 'a shortfall without DIFF');
  const diff = (await run('simsSapS4WarehouseTaskConfirm', { task: open.task, quantity: 9, exceptionCode: 'diff' })).out;
  assert.equal(diff.ok, true, JSON.stringify(diff));
  assert.equal(diff.difference, 1);
  assert.equal(diff.messages[0].severity, 'warning');
  /* delivery 80000002: one item of 100002 */
  const items = (await run('simsSapS4Get', { service: 'API_OUTBOUND_DELIVERY_SRV', path: "/A_OutbDeliveryHeader('80000002')/to_DeliveryDocumentItem" })).out.data.results;
  assert.equal((await run('simsSapS4PostGoodsIssue', { delivery: '80000002' })).out.ok, false);
  for (const i of items) {
    const p = (await run('simsSapS4WarehouseTaskCreate', { product: i.Material, quantity: +i.ActualDeliveryQuantity, sourceBin: i.Material === '100001' ? '0010-01-01-B' : '0010-01-02-B',
      destinationBin: 'GI-ZONE', delivery: '80000002', deliveryItem: i.DeliveryDocumentItem, confirm: true })).out;
    assert.equal(p.ok, true, JSON.stringify(p));
  }
  const gi = (await run('simsSapS4PostGoodsIssue', { delivery: '80000002' })).out;
  assert.equal(gi.ok, true, JSON.stringify(gi));
  assert.equal(gi.goodsMovementStatus, 'C');
  assert.match(gi.messages[0].message, /material document/);
});

test('SAP not reachable or logon refused: the flow throws, the catch path answers ok false', async () => {
  const u = await run('simsSapS4OrderList', {}, { unreachable: true });
  assert.match(u.thrown, /ECONNREFUSED host\.docker\.internal:8123/);
  assert.deepEqual({ ...u.out }, { ok: false, error: u.thrown });
  const e = jsonata(transformOf('simsSapS4Stock'));
  e.registerFunction('executeDeviceFunction', httpClientDevice(t, device('wrong-password')));
  await assert.rejects(e.evaluate({}), err => /logon failed \(HTTP 401\)/.test(err.message));
});

test('a change whose answer is lost has an unknown outcome, not a failed one', async () => {
  const lost = { timeout: { error: { message: 'timeout of 30000ms exceeded' } }, gateway: { error: { message: 'HTTP 504', jse_info: { response: { statusCode: 504, body: '' } } } }, nothing: {} };
  const post = reply => r => (r.type === 'POST' ? reply : undefined);
  const move = { movementType: '311', material: '300007', storageLocation: '0001', receivingStorageLocation: '0002', quantity: 1 };
  const before = await imStock(t, '300007', '0001');
  for (const [why, reply] of Object.entries(lost)) {
    const { out, thrown } = await run('simsSapS4GoodsMovement', move, { lose: post(reply) });
    assert.equal(thrown, undefined, why);
    assert.deepEqual([out.ok, out.outcome, typeof out.error], [false, 'unknown', 'string'], why);
    assert.match(out.error, /check SAP before you send it again/);
  }
  assert.equal(await imStock(t, '300007', '0001'), before - 3, 'SAP did post all three');
  for (const [id, input] of Object.entries({ simsSapS4Confirm: { order: '1000003', operation: '10', yield: 1 }, simsSapS4PostGoodsIssue: { delivery: '80000001' }, simsSapS4WarehouseTaskConfirm: { task: '1' },
    simsSapS4WarehouseTaskCreate: { product: '100001', quantity: 1, sourceBin: '0010-01-01-A', destinationBin: 'BULK-01' } })) {
    assert.equal((await run(id, input, { lose: post(lost.timeout) })).out.outcome, 'unknown', id);
  }
  /* the task is there, only its confirmation is unknown */
  const half = (await run('simsSapS4WarehouseTaskCreate', { product: '100001', quantity: 1, sourceBin: '0010-01-01-A', destinationBin: 'BULK-01', confirm: true },
    { lose: r => (r.path.includes('/ConfirmWarehouseTask') ? lost.timeout : undefined) })).out;
  assert.deepEqual([half.ok, half.outcome, half.confirmed], [false, 'unknown', false]);
  assert.match(half.task, /^\d+$/);
  /* a device call that throws instead of answering */
  assert.equal((await run('simsSapS4GoodsMovement', move, { lose: r => { if (r.type === 'POST') { throw new Error('function timed out'); } } })).out.outcome, 'unknown');
});

test('a change that never reached SAP, a refusal and a read have a known outcome', async () => {
  const token = r => (r.type === 'GET' ? { error: { message: 'timeout' } } : undefined);
  const a = await run('simsSapS4Confirm', { order: '1000003', operation: '10', yield: 1 }, { lose: token });
  assert.deepEqual([a.out.ok, 'outcome' in a.out, a.calls.length], [false, false, 1], 'the token could not be fetched: nothing was sent');
  assert.equal('outcome' in (await run('simsSapS4Confirm', { order: '1000004', operation: '10', yield: 1 })).out, false);
  assert.equal('outcome' in (await run('simsSapS4Stock', {}, { lose: token })).out, false);
});

test('a quote in a value stays inside the value', async () => {
  const all = (await run('simsSapS4OrderList', {})).out;
  assert.ok(all.count > 0);
  const o = (await run('simsSapS4OrderList', { material: "x' or Material ne 'x" })).out;
  assert.deepEqual([o.ok, o.count], [true, 0]);
  const s = (await run('simsSapS4Stock', { material: '300007', storageLocation: "x' or StorageLocation ne 'x" })).out;
  assert.deepEqual([s.ok, s.count], [true, 0]);
  const paths = [], see = r => { paths.push(decodeURIComponent(r.path)); };
  await run('simsSapS4OrderDetail', { order: "1'2" }, { lose: see });
  await run('simsSapS4PostGoodsIssue', { delivery: "1'2" }, { lose: see });
  await run('simsSapS4WarehouseTaskConfirm', { task: "1'2", quantity: "1&WarehouseTaskExceptionCode='DIFF'", destinationBin: "B'1" }, { lose: r => { paths.push(r.path); } });
  assert.ok(paths.some(p => p.includes("A_ProductionOrder_2('1''2')")));
  assert.ok(paths.some(p => p.includes("DeliveryDocument='1''2'")));
  const c = paths.at(-1);
  assert.match(c, /WarehouseTask='1''2'.*DestinationStorageBin='B''1'/);
  assert.doesNotMatch(c, /&WarehouseTaskExceptionCode/);
});
