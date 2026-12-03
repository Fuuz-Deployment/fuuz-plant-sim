/* The simulator wrapper (src/main.mjs): config UI API, KPI tags, the OData console, users from settings, the device
 * faults (application server stopped, power off) on the OData port, and background steps on demand. The timed
 * background activity is off here so the counts stay predictable. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main } from '../src/main.mjs';
import { basic, ROOT } from './lib.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 's4sim-'));
let ctx, ui, od;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const api = async (m, p, b) => { const r = await fetch(ui + p, { method: m, headers: { 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }); return { status: r.status, body: await r.json().catch(() => null) }; };
const get = async p => (await api('GET', p)).body;
const odata = (p, auth = basic('RFC_FUUZ')) => fetch(`${od}${ROOT}${p}`, { headers: { authorization: auth, accept: 'application/json' } });

before(async () => {
  ctx = await main({ env: { STATE_FILE: path.join(tmp, 'c.json'), UI_PORT: '0', UI_HOST: '127.0.0.1' }, handleSignals: false, protocolPort: 0, protocolHost: '127.0.0.1', activity: false });
  ui = `http://127.0.0.1:${ctx.port}`;
  od = `http://127.0.0.1:${ctx.server.port}`;
});
after(async () => { await ctx.shutdown(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('meta: the sap-s4hana view, the preset, the OData endpoints', async () => {
  const m = await get('/api/meta');
  assert.equal(m.app.id, 'sap-s4hana');
  assert.ok(m.endpoints.some(e => e.url.includes('API_PRODUCTION_ORDER_2_SRV')));
});

test('summary, orders, order detail, EWM, deliveries, services', async () => {
  const s = await get('/api/s4/summary');
  assert.equal(s.sid, 'S4H');
  assert.equal(s.warehouse, '1010');
  assert.equal(s.services, 11);
  assert.deepEqual(s.users.map(u => u.user), ['RFC_FUUZ', 'RFC_READ']);
  assert.ok(!JSON.stringify(s).includes('Fuuz-Sim-1'), 'no passwords in the summary');
  const orders = await get('/api/s4/orders');
  assert.equal(orders.length, 11);
  const d = await get('/api/s4/orders/1000001');
  assert.equal(d.header.ManufacturingOrder, '1000001');
  assert.ok(d.operations.length && d.confirmations.length && d.goodsMovements.length);
  assert.ok(!Object.keys(d.header).some(k => k.startsWith('_')), 'internal fields stay hidden');
  assert.equal((await api('GET', '/api/s4/orders/999')).status, 404);
  const ewm = await get('/api/s4/ewm');
  assert.equal(ewm.bins.length, 12);
  assert.ok(ewm.bins.find(b => b.StorageBin === '0010-02-02-B').blockedPutaway);
  assert.equal((await get('/api/s4/deliveries')).length, 4);
  const svc = await get('/api/s4/services');
  assert.equal(svc.find(x => x.name === 'API_PRODUCTION_ORDER_2_SRV').sets.find(x => x.name === 'A_ProductionOrder_2').rows, 11);
});

test('OData requests land in the activity feed and the KPI tags', async () => {
  const r = await odata("API_PRODUCTION_ORDER_2_SRV/A_ProductionOrder_2('1000002')");
  assert.equal(r.status, 200);
  assert.equal((await odata('API_PRODUCTION_ORDER_2_SRV/A_ProductionOrder_2', basic('NOBODY'))).status, 401);
  const s = await get('/api/s4/summary');
  assert.ok(s.activity.some(a => a.status === 200 && a.user === 'RFC_FUUZ' && a.service === 'API_PRODUCTION_ORDER_2_SRV'));
  assert.ok(s.activity.some(a => a.status === 401));
  await sleep(2100);
  assert.ok((await get('/api/tags/ODataRequests')).value >= 2);
  assert.equal((await get('/api/tags/OrdersReleased')).value, 5);
});

test('console: a warehouse task, its confirmation; reset goes back to the seed', async () => {
  const c = await api('POST', '/api/s4/call', { method: 'POST', path: 'API_WAREHOUSE_ORDER_TASK/WarehouseTask', body: { Warehouse: '1010', ProductName: '100001', TargetQuantityInBaseUnit: '20', BaseUnit: 'EA', SourceStorageBin: '0010-01-01-A', DestinationStorageBin: 'BULK-01' } });
  assert.equal(c.body.status, 201, JSON.stringify(c.body));
  const no = c.body.body.d.WarehouseTask;
  assert.equal((await get('/api/s4/summary')).counts.openTasks, 1);
  const k = await api('POST', '/api/s4/call', { method: 'POST', path: `API_WAREHOUSE_ORDER_TASK/ConfirmWarehouseTaskExact?Warehouse='1010'&WarehouseTask='${no}'&WarehouseTaskItem='0001'` });
  assert.equal(k.body.status, 200, JSON.stringify(k.body));
  assert.equal((await get('/api/s4/ewm')).tasks[0].WarehouseTaskStatus, 'C');
  const p = await api('POST', '/api/s4/call', { method: 'PATCH', path: "/sap/opu/odata/sap/API_PRODUCTION_ORDER_2_SRV/A_ProductionOrder_2('1000008')", body: { TotalQuantity: '120' } });
  assert.ok(p.body.status < 300, JSON.stringify(p.body));
  assert.equal((await api('POST', '/api/s4/call', { method: 'GET', path: 'NOPE_SRV/X' })).status, 404);
  await api('POST', '/api/s4/reset', {});
  assert.equal((await get('/api/s4/summary')).counts.tasks, 0);
});

test('users come from Protocol settings', async () => {
  const r = await api('PUT', '/api/settings', { users: [{ user: 'MES_IF', password: 'Other-Pw-2', role: 'read' }, { user: 'RFC_FUUZ', password: 'Fuuz-Sim-1', role: 'full' }] });
  assert.ok(r.status < 300, JSON.stringify(r.body));
  assert.equal((await odata('API_WORK_CENTERS/A_WorkCenters', basic('MES_IF', 'Other-Pw-2'))).status, 200);
  assert.equal((await api('PUT', '/api/settings', { users: [{ user: 'X', role: 'admin' }] })).status, 400);
});

test('device faults: application server stopped answers 503; power off refuses connections', async () => {
  await api('POST', '/api/faults', { target: 'device', type: 'notRunning' });
  assert.equal((await odata('API_WORK_CENTERS/A_WorkCenters')).status, 503);
  await api('DELETE', '/api/faults');
  assert.equal((await odata('API_WORK_CENTERS/A_WorkCenters')).status, 200);
  await api('POST', '/api/faults', { target: 'device', type: 'powerOff' });
  await assert.rejects(odata('API_WORK_CENTERS/A_WorkCenters'));
  await api('DELETE', '/api/faults');
  assert.equal((await odata('API_WORK_CENTERS/A_WorkCenters')).status, 200);
});

test('background activity: steps on demand show in the feed and in the OData data', async () => {
  const before = (await get('/api/s4/summary')).counts;
  const done = [];
  for (let i = 0; i < 40; i++) { const r = (await api('POST', '/api/s4/activity/step', {})).body.step; if (r) { done.push(r.text); } }
  assert.ok(done.length >= 30, done.join(' | '));
  const s = await get('/api/s4/summary');
  assert.ok(s.activity.some(a => a.kind === 'background' && a.user === 'OPER07'), 'operators confirm');
  assert.ok(s.counts.confirmations > before.confirmations);
  assert.ok(s.counts.matDocs > before.matDocs);
  assert.ok(s.stats.background >= done.length, 'supplier receipts are noted too');
  assert.ok(s.live.activity === true && s.live.steps === done.length);
  /* what the plant users did is what a client reads */
  const conf = await (await odata('API_PROD_ORDER_CONFIRMATION_2_SRV/ProdnOrdConf2?$orderby=ConfirmationEntryDate desc&$top=200')).json();
  assert.ok(conf.d.results.some(c => c.EnteredByUser === 'OPER07' && /^\/Date\(/.test(c.ConfirmationEntryDate)));
});
