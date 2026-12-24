/* The Gateway front door and the OData V2 protocol a client meets: logon, metadata, queries, CSRF, ETags, $batch. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { start, basic, FULL, READ, ROOT, S } from './lib.mjs';
import { SUBSET } from '../tools/make-metadata.mjs';
import { fromJson, parseDate } from '../src/edm.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const schema = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'service', 'schema.json'), 'utf8'));
let t;
before(async () => { t = await start({ apiKey: 'test-key-123' }); });
after(() => t.stop());

test('logon: no or wrong credentials and an unknown client get 401 with the SAP realm; the API key is a second way in', async () => {
  let r = await t.raw('GET', S.PO, '/A_ProductionOrder_2', { auth: null });
  assert.equal(r.status, 401);
  assert.match(r.headers.get('www-authenticate'), /SAP NetWeaver Application Server \[S4H\/100\]/);
  assert.equal((await t.raw('GET', S.PO, '/A_ProductionOrder_2', { auth: basic('RFC_FUUZ', 'wrong') })).status, 401);
  r = await t.raw('GET', S.PO, '/A_ProductionOrder_2?sap-client=800');
  assert.equal(r.status, 401);
  assert.match(await r.text(), /client 800/);
  assert.equal((await t.raw('GET', S.PO, '/A_ProductionOrder_2?sap-client=100&$top=1')).status, 200);
  assert.equal((await t.raw('GET', S.PO, '/A_ProductionOrder_2?$top=1', { auth: null, headers: { APIKey: 'test-key-123' } })).status, 200);
  assert.equal((await t.raw('GET', S.PO, '/A_ProductionOrder_2?$top=1', { auth: null, headers: { APIKey: 'nope' } })).status, 401);
  /* the API key user is read-only by default */
  const k = await t.raw('GET', S.CONF, '/', { auth: null, headers: { APIKey: 'test-key-123', 'x-csrf-token': 'Fetch' } });
  const kt = k.headers.get('x-csrf-token'), cookie = k.headers.get('set-cookie').split(';')[0];
  const w = await t.raw('POST', S.CONF, '/ProdnOrdConf2', { auth: null, headers: { APIKey: 'test-key-123', 'x-csrf-token': kt, cookie }, body: { OrderID: '1000002', OrderOperation: '0010', ConfirmationYieldQuantity: '1' } });
  assert.equal(w.status, 403);
  assert.match(await w.text(), /not authorized/);
});

test('the API key is off unless configured', async () => {
  const t2 = await start();
  try { assert.equal((await t2.raw('GET', S.PO, '/', { auth: null, headers: { APIKey: 'test-key-123' } })).status, 401); } finally { await t2.stop(); }
});

test('root, health and the service list', async () => {
  const root = await (await fetch(t.host + '/')).json();
  assert.equal(root.system, 'S4H');
  assert.equal(root.client, '100');
  assert.deepEqual(Object.keys(root.services).sort(), Object.keys(SUBSET).sort());
  assert.match(root.services.API_WAREHOUSE_ORDER_TASK.metadata, /\/sap\/opu\/odata\/sap\/API_WAREHOUSE_ORDER_TASK\/\$metadata$/);
  assert.equal((await fetch(t.host + '/health')).status, 200);
  const u = await fetch(`${t.host}${ROOT}ZNOPE_SRV/`, { headers: { authorization: FULL } });
  assert.equal(u.status, 404);
  assert.equal((await u.json()).error.code, '/IWFND/MED/170');
});

test('$metadata: every service of the subset with the keyring\'s keys, names, types and lengths; no SAP labels', async () => {
  for (const [srv, sets] of Object.entries(SUBSET)) {
    const r = await t.raw('GET', srv, '/$metadata', { headers: { accept: 'application/xml' } });
    assert.equal(r.status, 200);
    const xml = await r.text();
    assert.match(xml, /m:DataServiceVersion="2.0"/);
    assert.doesNotMatch(xml, /sap:label|sap:quickinfo/);
    for (const set of sets) {
      assert.match(xml, new RegExp(`<EntitySet Name="${set}" EntityType="${srv}.${set}Type"/>`), `${srv} ${set}`);
      const def = schema.services[srv].sets[set];
      for (const k of def.keys) { assert.match(xml, new RegExp(`<PropertyRef Name="${k}"/>`)); }
    }
  }
  const xml = await (await t.raw('GET', S.WT, '/$metadata')).text();
  assert.match(xml, /<Property Name="Warehouse" Type="Edm.String" Nullable="false" MaxLength="4"\/>/);
  assert.match(xml, /<Property Name="TargetQuantityInBaseUnit" Type="Edm.Decimal"\/>/);
  assert.match(xml, /<FunctionImport Name="ConfirmWarehouseTaskExact" ReturnType="API_WAREHOUSE_ORDER_TASK.WarehouseTaskType" EntitySet="WarehouseTask" m:HttpMethod="POST">/);
  assert.match(await (await t.raw('GET', S.PO, '/$metadata')).text(), /<NavigationProperty Name="to_ProductionOrderOperation"/);
  assert.equal(schema.missing.length, 0);
  assert.equal(schema.services.API_MATERIAL_STOCK_SRV.sets.A_MatlStkInAcctMod.handDeclared, true);
  const svc = await t.get(S.PI, '/');
  assert.deepEqual(svc.EntitySets, ['WhsePhysicalInventoryItem', 'WhsePhysicalInventoryCountItem']);
});

test('queries: $filter, $select, $orderby, $top, $skip, $inlinecount, $count, key access with or without leading zeros', async () => {
  const all = await t.get(S.PO, "/A_ProductionOrder_2?$format=json&$inlinecount=allpages&$filter=ProductionPlant eq '1000'");
  assert.equal(all.__count, '11');
  const rel = await t.get(S.PO, "/A_ProductionOrder_2?$filter=OrderIsReleased eq 'X' and Material eq '100001'&$select=ManufacturingOrder,Material,TotalQuantity&$orderby=ManufacturingOrder desc&$top=2");
  assert.equal(rel.results.length, 2);
  assert.ok(rel.results.every(o => o.Material === '100001' && o.MaterialGoodsReceiptDuration === undefined));
  assert.equal(typeof rel.results[0].TotalQuantity, 'string', 'decimals as strings');
  assert.ok(+rel.results[0].ManufacturingOrder > +rel.results[1].ManufacturingOrder);
  const page = await t.get(S.PO, '/A_ProductionOrder_2?$skip=10&$top=5');
  assert.equal(page.results.length, 1);
  assert.equal((await (await t.raw('GET', S.PO, "/A_ProductionOrder_2/$count?$filter=OrderIsCreated eq 'X'")).text()), '3');
  const one = await t.get(S.PO, "/A_ProductionOrder_2('000001000003')");
  assert.equal(one.ManufacturingOrder, '1000003');
  assert.match(one.MfgOrderPlannedStartDate, /^\/Date\(\d+\)\/$/);
  assert.match(one.MfgOrderPlannedStartTime, /^PT\d\dH\d\dM\d\dS$/);
  assert.match(one.__metadata.etag, /^W\/"/);
  assert.equal(one.to_ProductionOrderOperation.__deferred.uri, `${one.__metadata.uri}/to_ProductionOrderOperation`);
  const sub = await t.get(S.PROD, "/A_Product?$filter=startswith(Product,'3') and substringof('Brake',ProductGroup) eq false&$select=Product");
  assert.ok(sub.results.length >= 9);
  /* the seed plans orders relative to the day it was made (aged to today on start, src/aging.ts) and the scheduler
     moved them onto workdays: compare the datetime filter with the planned dates themselves, from the
     middle planned date on */
  const dates = await t.get(S.PO, '/A_ProductionOrder_2?$select=ManufacturingOrder,MfgOrderPlannedStartDate');
  const planned = dates.results.map(o => +o.MfgOrderPlannedStartDate.match(/\d+/)[0]).sort((a, b) => a - b);
  const since = new Date(planned[Math.floor(planned.length / 2)]);
  const want = planned.filter(ms => ms >= +since - since.getMilliseconds()).length;
  const dt = await t.get(S.PO, `/A_ProductionOrder_2?$filter=MfgOrderPlannedStartDate ge datetime'${since.toISOString().slice(0, 19)}'&$select=ManufacturingOrder`);
  assert.ok(want >= 1, 'some orders start on or after the middle planned date');
  assert.equal(dt.results.length, want);
  const prop = await t.get(S.PO, "/A_ProductionOrder_2('1000003')/TotalQuantity");
  assert.equal(prop.TotalQuantity, '300');
  assert.equal(await (await t.raw('GET', S.PO, "/A_ProductionOrder_2('1000003')/Material/$value")).text(), '100001');
});

test('$expand: one and two levels, with $select into the expansion; navigation by URL', async () => {
  const o = await t.get(S.PO, "/A_ProductionOrder_2('1000002')?$expand=to_ProductionOrderOperation,to_ProductionOrderStatus,to_ProductionOrderItem");
  assert.equal(o.to_ProductionOrderOperation.results.length, 3);
  assert.deepEqual(o.to_ProductionOrderStatus.results.map(s => s.StatusShortName).sort(), ['GMPS', 'PCNF', 'PRC', 'REL', 'SETC']);
  assert.equal(o.to_ProductionOrderItem.results[0].ManufacturingOrderItem, '0001');
  const p = await t.get(S.PROD, "/A_Product('100001')?$expand=to_Plant/to_StorageLocation&$select=Product,to_Plant/Plant,to_Plant/to_StorageLocation");
  assert.equal(p.to_Plant.results[0].Plant, '1000');
  assert.equal(p.to_Plant.results[0].to_StorageLocation.results[0].StorageLocation, '0003');
  const nav = await t.get(S.MD, "/A_MaterialDocumentHeader?$top=1&$expand=to_MaterialDocumentItem");
  const h = nav.results[0];
  const items = await t.get(S.MD, `/A_MaterialDocumentHeader(MaterialDocumentYear='${h.MaterialDocumentYear}',MaterialDocument='${h.MaterialDocument}')/to_MaterialDocumentItem`);
  assert.equal(items.results.length, h.to_MaterialDocumentItem.results.length);
  const back = await t.get(S.MD, `/A_MaterialDocumentItem(MaterialDocumentYear='${h.MaterialDocumentYear}',MaterialDocument='${h.MaterialDocument}',MaterialDocumentItem='0001')/to_MaterialDocumentHeader`);
  assert.equal(back.MaterialDocument, h.MaterialDocument);
  const bin = await t.get(S.BIN, "/WarehouseStorageBin(Warehouse='1010',StorageBin='0010-01-01-A')");
  assert.equal(bin.StorageBinIsEmpty, false);
});

test('errors in SAP shape: unknown set, unknown key, bad filter, unknown property, unsupported method', async () => {
  let r = await t.raw('GET', S.PO, '/A_Nope');
  assert.equal(r.status, 404);
  let e = (await r.json()).error;
  assert.equal(e.code, '/IWBEP/CM_MGW_RT/020');
  assert.equal(e.message.lang, 'en');
  assert.ok(Array.isArray(e.innererror.errordetails));
  assert.equal(e.innererror.application.service_id, S.PO);
  r = await t.raw('GET', S.PO, "/A_ProductionOrder_2('999999')");
  assert.equal(r.status, 404);
  r = await t.raw('GET', S.PO, "/A_ProductionOrder_2?$filter=Material eq");
  assert.equal(r.status, 400);
  r = await t.raw('GET', S.PO, "/A_ProductionOrder_2?$filter=NoSuchField eq 'x'");
  assert.equal(r.status, 400);
  assert.match((await r.json()).error.message.value, /NoSuchField/);
  r = await t.send('DELETE', S.PROD, "/A_Product('100001')", undefined, { headers: { 'if-match': '*' } });
  assert.equal(r.status, 501);
  r = await t.post(S.PROD, '/A_Product', { Product: 'X1' });
  assert.equal(r.status, 501);
  r = await t.raw('GET', S.WT, "/ConfirmWarehouseTaskExact?Warehouse='1010'&WarehouseTask='1'&WarehouseTaskItem='0001'");
  assert.equal(r.status, 405);
});

test('names and literals from the URL that JavaScript knows are only names: 404 or 400, and nothing leaks into later requests', async () => {
  const status = async (srv, p) => (await t.raw('GET', srv, p)).status;
  assert.equal(await status(S.PROD, '/constructor'), 404);
  assert.equal(await status(S.PROD, "/A_Product?$filter=constructor('a') eq 'a'"), 400);
  assert.equal(await status(S.PO, "/A_ProductionOrder_2?$filter=MfgOrderPlannedStartTime eq time'abc'"), 400);
  assert.equal(await status(S.PO, "/A_ProductionOrder_2?$filter=MfgOrderPlannedStartDate ge datetime'2026-02-31T00:00:00'"), 400);
  await status(S.PROD, '/A_Product?$top=1&$select=__proto__/Leaked');
  await status(S.PROD, '/A_Product?$top=1&$expand=__proto__/Leaked');
  assert.equal({}.Leaked, undefined, 'the server runs in this process: Object.prototype is untouched');
});

test('CSRF: a change without the fetched token is refused 403 Required; a token belongs to its user', async () => {
  const body = { OrderID: '1000002', OrderOperation: '0010', ConfirmationYieldQuantity: '1' };
  let r = await t.raw('POST', S.CONF, '/ProdnOrdConf2', { body });
  assert.equal(r.status, 403);
  assert.equal(r.headers.get('x-csrf-token'), 'Required');
  assert.equal(await r.text(), 'CSRF token validation failed');
  r = await t.raw('POST', S.CONF, '/ProdnOrdConf2', { body, headers: { 'x-csrf-token': 'not-a-token' } });
  assert.equal(r.status, 403);
  const f = await t.raw('GET', S.CONF, '/', { headers: { 'x-csrf-token': 'Fetch', cookie: '' } });
  const tok = f.headers.get('x-csrf-token');
  assert.ok(tok);
  assert.match(f.headers.get('set-cookie'), /^SAP_SESSIONID_S4H_100=/);
  const cookie = f.headers.get('set-cookie').split(';')[0];
  r = await t.raw('POST', S.CONF, '/ProdnOrdConf2', { body, auth: READ, headers: { 'x-csrf-token': tok, cookie } });
  assert.equal(await r.text(), 'CSRF token validation failed', 'another user');
  /* and to its session: without the cookie the token is refused; fetching with the cookie returns the same one */
  r = await t.raw('POST', S.CONF, '/ProdnOrdConf2', { body, headers: { 'x-csrf-token': tok, cookie: '' } });
  assert.equal(await r.text(), 'CSRF token validation failed', 'no session cookie');
  const again = await t.raw('GET', S.CONF, '/', { headers: { 'x-csrf-token': 'Fetch', cookie } });
  assert.equal(again.headers.get('x-csrf-token'), tok);
  assert.equal(again.headers.get('set-cookie'), null);
  r = await t.raw('POST', S.CONF, '/ProdnOrdConf2', { body: { ...body, Bogus: 1 }, headers: { 'x-csrf-token': tok, cookie } });
  assert.equal(r.status, 400, 'past the CSRF check');
});

test('the read-only user reads, fetches a token, and is refused every change with an SAP error body', async () => {
  assert.ok((await t.get(S.PROD, '/A_Product?$top=1', READ)).results.length);
  const r = await t.post(S.CONF, '/ProdnOrdConf2', { OrderID: '1000002', OrderOperation: '0010', ConfirmationYieldQuantity: '1' }, { auth: READ });
  assert.equal(r.status, 403);
  assert.match(r.body.error.message.value, /not authorized/);
  const f = await t.fn(S.PO, 'ReleaseOrder', { ManufacturingOrder: '1000004' }, { auth: READ });
  assert.equal(f.status, 403);
});

test('write payloads are checked against the metadata: unknown property, wrong type, too long', async () => {
  let r = await t.post(S.CONF, '/ProdnOrdConf2', { OrderID: '1000002', OrderOperation: '0010', Bogus: 1 });
  assert.equal(r.status, 400);
  assert.match(r.body.error.message.value, /Bogus/);
  r = await t.post(S.CONF, '/ProdnOrdConf2', { OrderID: '1000002', OrderOperation: '0010', ConfirmationYieldQuantity: 'many' });
  assert.equal(r.status, 400);
  r = await t.post(S.CONF, '/ProdnOrdConf2', { OrderID: '10000020000000', OrderOperation: '0010', ConfirmationYieldQuantity: '1' });
  assert.equal(r.status, 400);
  assert.match(r.body.error.message.value, /maximum length 12/);
  /* a quantity is DEC 13,3; a date must exist, and an offset counts */
  for (const q of ['0.0004', '99999999999']) {
    r = await t.post(S.CONF, '/ProdnOrdConf2', { OrderID: '1000002', OrderOperation: '0010', ConfirmationYieldQuantity: q });
    assert.equal(r.status, 400, q);
  }
  for (const d of ['2026-02-31', '/Date(99999999999999999)/', '2026-13-01T00:00:00']) {
    r = await t.post(S.CONF, '/ProdnOrdConf2', { OrderID: '1000002', OrderOperation: '0010', ConfirmationYieldQuantity: '1', PostingDate: d });
    assert.equal(r.status, 400, d);
  }
  assert.equal(parseDate('2026-12-03T10:00:00+02:00'), Date.UTC(2026, 11, 3, 8));
  assert.equal(fromJson({ name: 'Q', type: 'Edm.Decimal' }, 0.1 + 0.2), 0.1 + 0.2, 'binary noise is no extra decimal');
  r = await t.post(S.CONF, '/ProdnOrdConf2', '{not json');
  assert.equal(r.status, 400);
});

test('ETag: PATCH without If-Match is 428, with a stale ETag 412, with the current one 204 and a new ETag', async () => {
  const o = await t.get(S.PO, "/A_ProductionOrder_2('1000003')");
  let r = await t.send('PATCH', S.PO, "/A_ProductionOrder_2('1000003')", { ProductionSupervisor: '002' });
  assert.equal(r.status, 428);
  r = await t.send('PATCH', S.PO, "/A_ProductionOrder_2('1000003')", { ProductionSupervisor: '002' }, { headers: { 'if-match': 'W/"\'1.1\'"' } });
  assert.equal(r.status, 412);
  r = await t.send('PATCH', S.PO, "/A_ProductionOrder_2('1000003')", { TotalQuantity: '320', ProductionSupervisor: '002' }, { headers: { 'if-match': o.__metadata.etag } });
  assert.equal(r.status, 204, r.text);
  assert.notEqual(r.headers.get('etag'), o.__metadata.etag);
  const after = await t.get(S.PO, "/A_ProductionOrder_2('1000003')?$expand=to_ProductionOrderOperation,to_ProductionOrderItem");
  assert.equal(after.TotalQuantity, '320');
  assert.equal(after.ProductionSupervisor, '002');
  assert.equal(after.to_ProductionOrderItem.results[0].MfgOrderItemPlannedTotalQty, '320');
  assert.ok(after.to_ProductionOrderOperation.results.every(op => op.OpPlannedTotalQuantity === '320'));
  r = await t.send('PATCH', S.PO, "/A_ProductionOrder_2('1000003')", { TotalQuantity: '330' }, { headers: { 'if-match': o.__metadata.etag } });
  assert.equal(r.status, 412, 'the old ETag no longer matches');
  r = await t.send('MERGE', S.PO, "/A_ProductionOrder_2('1000003')", { Material: '100002' }, { headers: { 'if-match': after.__metadata.etag } });
  assert.equal(r.status, 400);
  assert.equal(r.body.error.code, 'CO/102');
  /* the same through a POST with X-HTTP-Method, for clients that cannot send MERGE */
  r = await t.post(S.PO, "/A_ProductionOrder_2('1000003')", { Material: '100002' }, { headers: { 'x-http-method': 'MERGE', 'if-match': after.__metadata.etag } });
  assert.equal(r.body.error.code, 'CO/102');
  r = await t.send('PATCH', S.PO, "/A_ProductionOrder_2('1000000')", { TotalQuantity: '10' }, { headers: { 'if-match': '*' } });
  assert.equal(r.status, 400, 'TECO order');
  assert.equal(r.body.error.code, 'BS/013');
});

const batchBody = (boundary, parts) => parts.map(p => `--${boundary}\r\n${p}`).join('\r\n') + `\r\n--${boundary}--\r\n`;
const httpReq = (method, url, body) => `Content-Type: application/http\r\nContent-Transfer-Encoding: binary\r\n\r\n${method} ${url} HTTP/1.1\r\nAccept: application/json\r\n${body ? 'Content-Type: application/json\r\n' : ''}\r\n${body ? JSON.stringify(body) : ''}\r\n`;

test('$batch: reads, and a change set that is all or nothing', async () => {
  const tok = await t.token(S.CONF);
  const okCs = batchBody('cs1', [httpReq('POST', 'ProdnOrdConf2', { OrderID: '1000002', OrderOperation: '0010', ConfirmationYieldQuantity: '2', APIConfHasNoGoodsMovements: true })]);
  const badCs = batchBody('cs2', [
    httpReq('POST', 'ProdnOrdConf2', { OrderID: '1000002', OrderOperation: '0010', ConfirmationYieldQuantity: '3', APIConfHasNoGoodsMovements: true }),
    httpReq('POST', 'ProdnOrdConf2', { OrderID: '1000004', OrderOperation: '0010', ConfirmationYieldQuantity: '1' })
  ]);
  const body = batchBody('b1', [
    httpReq('GET', "ProdnOrdConf2?$filter=OrderID eq '1000002'&$inlinecount=allpages&$top=0"),
    `Content-Type: multipart/mixed; boundary=cs1\r\n\r\n${okCs}`,
    `Content-Type: multipart/mixed; boundary=cs2\r\n\r\n${badCs}`,
    httpReq('GET', "ProdnOrdConf2?$filter=OrderID eq '1000002'&$inlinecount=allpages&$top=0")
  ]);
  const r = await t.raw('POST', S.CONF, '/$batch', { body, headers: { 'x-csrf-token': tok, 'content-type': 'multipart/mixed; boundary=b1' } });
  assert.equal(r.status, 202);
  const text = await r.text();
  const counts = [...text.matchAll(/"__count":"(\d+)"/g)].map(m => +m[1]);
  assert.equal(counts.length, 2);
  assert.equal(counts[1], counts[0] + 1, 'the good change set posted one confirmation, the bad one none');
  assert.match(text, /HTTP\/1\.1 201 Created/);
  assert.match(text, /HTTP\/1\.1 400 Bad Request/);
  assert.match(text, /BS\/013/);
  /* a URL that does not decode fails its change set like any other error: nothing of it stays */
  const bad = batchBody('cs4', [httpReq('POST', 'ProdnOrdConf2', { OrderID: '1000002', OrderOperation: '0010', ConfirmationYieldQuantity: '2', APIConfHasNoGoodsMovements: true }), httpReq('POST', 'Prodn%ZZ', {})]);
  const count = async () => (await t.get(S.CONF, "/ProdnOrdConf2?$filter=OrderID eq '1000002'&$inlinecount=allpages&$top=0")).__count;
  const n0 = await count();
  const rb = await t.raw('POST', S.CONF, '/$batch', { body: batchBody('b4', [`Content-Type: multipart/mixed; boundary=cs4\r\n\r\n${bad}`]), headers: { 'x-csrf-token': tok, 'content-type': 'multipart/mixed; boundary=b4' } });
  assert.equal(rb.status, 202);
  assert.match(await rb.text(), /HTTP\/1\.1 400 Bad Request/);
  assert.equal(await count(), n0);
  /* a GET inside a change set is refused */
  const r2 = await t.raw('POST', S.CONF, '/$batch', { body: batchBody('b2', [`Content-Type: multipart/mixed; boundary=cs3\r\n\r\n${batchBody('cs3', [httpReq('GET', 'ProdnOrdConf2')])}`]), headers: { 'x-csrf-token': tok, 'content-type': 'multipart/mixed; boundary=b2' } });
  assert.match(await r2.text(), /GET is not allowed inside a change set/);
  /* the read-only user can read in a batch, but not change */
  const rt = await t.token(S.CONF, READ);
  const r3 = await t.raw('POST', S.CONF, '/$batch', { auth: READ, body: batchBody('b3', [httpReq('GET', 'ProdnOrdConf2?$top=1'), `Content-Type: multipart/mixed; boundary=cs1\r\n\r\n${okCs}`]), headers: { 'x-csrf-token': rt, 'content-type': 'multipart/mixed; boundary=b3' } });
  const t3 = await r3.text();
  assert.match(t3, /HTTP\/1\.1 200 OK/);
  assert.match(t3, /HTTP\/1\.1 403 Forbidden/);
});

test('reset puts the seed back', async () => {
  const t2 = await start();
  try {
    await t2.fn(S.PO, 'ReleaseOrder', { ManufacturingOrder: '1000004' });
    assert.equal((await t2.get(S.PO, "/A_ProductionOrder_2('1000004')")).OrderIsReleased, 'X');
    assert.equal((await fetch(t2.host + '/sim/reset', { method: 'POST', headers: { authorization: READ } })).status, 403);
    assert.equal((await fetch(t2.host + '/sim/reset', { method: 'POST', headers: { authorization: FULL } })).status, 200);
    assert.equal((await t2.get(S.PO, "/A_ProductionOrder_2('1000004')")).OrderIsReleased, '');
  } finally { await t2.stop(); }
});
