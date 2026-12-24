/* EWM warehouse 1010: warehouse tasks, outbound delivery picking and goods issue, bin physical inventory. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, S, FULL, imStock, binStock, ewmTotal } from './lib.mjs';

let t;
before(async () => { t = await start(); });
after(() => t.stop());

const wt = body => t.post(S.WT, '/WarehouseTask', { Warehouse: '1010', ...body });
/* a rack bin with free stock of the product */
const rackBin = async product => (await (await fetch(`${t.host}/sim/ewm/stock?product=${product}`, { headers: { authorization: FULL } })).json()).stock.find(q => q.StorageBin.startsWith('0010-') && q.Quantity - (q.Reserved || 0) >= 2).StorageBin;
const task = no => t.get(S.WT, `/WarehouseTask(Warehouse='1010',WarehouseTask='${no}',WarehouseTaskItem='0001')`);

test('the warehouse and its bins; IM stock in 0003 equals the EWM bin stock', async () => {
  const wh = await t.get(S.WH, '/Warehouse');
  assert.deepEqual(wh.results.map(w => w.Warehouse), ['1010']);
  const bins = await t.get(S.BIN, "/WarehouseStorageBin?$filter=Warehouse eq '1010' and StorageType eq '0010'");
  assert.equal(bins.results.length, 8);
  const blocked = await t.get(S.BIN, "/WarehouseStorageBin(Warehouse='1010',StorageBin='0010-02-02-B')");
  assert.equal(blocked.StorageBinIsBlockedForPutaway, true);
  assert.equal(blocked.StorageBinIsEmpty, true);
  const full = await t.get(S.BIN, "/WarehouseStorageBin(Warehouse='1010',StorageBin='0010-01-01-A')");
  assert.equal(full.StorageBinIsEmpty, false);
  for (const m of ['100001', '100002']) { assert.equal(await ewmTotal(t, m), await imStock(t, m, '0003'), m); }
});

let putaway;
test('create a warehouse task: it reserves the stock, opens a warehouse order; confirm moves the stock and closes both', async () => {
  const a0 = await binStock(t, '100001', '0010-01-01-A');
  const r = await wt({ ProductName: '100001', TargetQuantityInBaseUnit: '20', BaseUnit: 'EA', SourceStorageBin: '0010-01-01-A', DestinationStorageBin: 'BULK-01' });
  assert.equal(r.status, 201, r.text);
  putaway = r.body.d;
  assert.match(putaway.WarehouseTask, /^\d{12}$/);
  assert.equal(putaway.WarehouseTaskStatus, '');
  assert.equal(putaway.WarehouseProcessType, '9999');
  assert.equal(putaway.SourceStorageType, '0010');
  assert.equal(putaway.DestinationStorageType, '0020');
  const wo = await t.get(S.WT, `/WarehouseOrder(Warehouse='1010',WarehouseOrder='${putaway.WarehouseOrder}')`);
  assert.equal(wo.WarehouseOrderStatus, '');
  /* 20 of the bin's stock is reserved: asking for all of it now fails */
  const over = await wt({ ProductName: '100001', TargetQuantityInBaseUnit: String(a0), SourceStorageBin: '0010-01-01-A', DestinationStorageBin: 'BULK-01' });
  assert.equal(over.body.error.code, 'ZSIM_EWM/009');
  assert.equal(await binStock(t, '100001', '0010-01-01-A'), a0, 'nothing moves before the confirmation');
  const b0 = await binStock(t, '100001', 'BULK-01');
  const c = await t.fn(S.WT, 'ConfirmWarehouseTaskExact', { Warehouse: '1010', WarehouseTask: putaway.WarehouseTask, WarehouseTaskItem: '0001' });
  assert.equal(c.status, 200, c.text);
  assert.equal(c.body.d.WarehouseTaskStatus, 'C');
  assert.equal(c.body.d.ActualQuantityInBaseUnit, '20');
  assert.equal(await binStock(t, '100001', '0010-01-01-A'), a0 - 20);
  assert.equal(await binStock(t, '100001', 'BULK-01'), b0 + 20);
  const wo2 = await t.get(S.WT, `/WarehouseOrder(Warehouse='1010',WarehouseOrder='${putaway.WarehouseOrder}')`);
  assert.equal(wo2.WarehouseOrderStatus, 'C');
  assert.equal(await ewmTotal(t, '100001'), await imStock(t, '100001', '0003'), 'a bin-to-bin move does not touch IM');
  const again = await t.fn(S.WT, 'ConfirmWarehouseTaskExact', { Warehouse: '1010', WarehouseTask: putaway.WarehouseTask, WarehouseTaskItem: '0001' });
  assert.equal(again.body.error.code, 'ZSIM_EWM/031');
});

test('task checks: product, quantity, bins, blocked bin, same bin, unknown task', async () => {
  const base = { ProductName: '100001', TargetQuantityInBaseUnit: '1', SourceStorageBin: '0010-01-01-A', DestinationStorageBin: 'BULK-01' };
  const code = async x => (await wt({ ...base, ...x })).body.error?.code;
  assert.equal(await code({ Warehouse: '9999' }), 'ZSIM_EWM/001');
  assert.equal(await code({ ProductName: '999999' }), 'ZSIM_EWM/002');
  assert.equal(await code({ TargetQuantityInBaseUnit: '0' }), 'ZSIM_EWM/003');
  assert.equal(await code({ BaseUnit: 'KG' }), 'ZSIM_EWM/004');
  assert.equal(await code({ SourceStorageBin: 'NOPE' }), 'ZSIM_EWM/005');
  assert.equal(await code({ DestinationStorageBin: '0010-01-01-A' }), 'ZSIM_EWM/006');
  assert.equal(await code({ DestinationStorageBin: '0010-02-02-B' }), 'ZSIM_EWM/008');
  assert.equal(await code({ SourceStorageBin: '0010-02-01-A' }), 'ZSIM_EWM/009');
  assert.equal((await t.fn(S.WT, 'ConfirmWarehouseTaskExact', { Warehouse: '1010', WarehouseTask: '999', WarehouseTaskItem: '0001' })).body.error.code, 'ZSIM_EWM/030');
});

test('ConfirmWarehouseTaskProduct: less than target needs DIFF (the difference is posted 711), another bin needs CHBD', async () => {
  const r = await wt({ ProductName: '100002', TargetQuantityInBaseUnit: '10', SourceStorageBin: '0010-01-02-A', DestinationStorageBin: 'BULK-02' });
  assert.equal(r.status, 201, r.text);
  const no = r.body.d.WarehouseTask;
  const p = x => t.fn(S.WT, 'ConfirmWarehouseTaskProduct', { Warehouse: '1010', WarehouseTask: no, WarehouseTaskItem: '0001', ...x });
  assert.equal((await p({ ActualQuantityInAltvUnit: 8 })).body.error.code, 'ZSIM_EWM/035');
  assert.equal((await p({ ActualQuantityInAltvUnit: 11 })).body.error.code, 'ZSIM_EWM/034');
  assert.equal((await p({ DestinationStorageBin: 'BULK-01' })).body.error.code, 'ZSIM_EWM/033');
  assert.equal((await p({ DestinationStorageBin: '0010-02-02-B', WarehouseTaskExceptionCode: 'CHBD' })).body.error.code, 'ZSIM_EWM/008');
  const im0 = await imStock(t, '100002', '0003');
  const ok = await p({ ActualQuantityInAltvUnit: 8, AlternativeUnit: 'EA', DestinationStorageBin: 'BULK-01', WarehouseTaskExceptionCode: 'DIFF' });
  assert.equal(ok.status, 400, 'two exceptions at once: one exception code per confirmation');
  const ok2 = await p({ ActualQuantityInAltvUnit: 8, AlternativeUnit: 'EA', WarehouseTaskExceptionCode: 'DIFF' });
  assert.equal(ok2.status, 200, ok2.text);
  assert.equal(ok2.body.d.DifferenceQuantityInBaseUnit, '2');
  assert.equal(ok2.body.d.WarehouseTaskExceptionCode, 'DIFF');
  assert.equal(JSON.parse(ok2.headers.get('sap-message')).code, 'ZSIM_EWM/036');
  assert.equal(await binStock(t, '100002', 'BULK-02'), 8);
  assert.equal(await imStock(t, '100002', '0003'), im0 - 2);
  assert.equal(await ewmTotal(t, '100002'), im0 - 2);
  const md = await t.get(S.MD, "/A_MaterialDocumentItem?$filter=GoodsMovementType eq '711' and Material eq '100002'");
  assert.equal(md.results.length, 1);
  assert.equal(md.results[0].EWMStorageBin, '0010-01-02-A');
  /* CHBD alone */
  const r2 = await wt({ ProductName: '100002', TargetQuantityInBaseUnit: '5', SourceStorageBin: 'BULK-02', DestinationStorageBin: '0010-01-02-A' });
  const c2 = await t.fn(S.WT, 'ConfirmWarehouseTaskProduct', { Warehouse: '1010', WarehouseTask: r2.body.d.WarehouseTask, WarehouseTaskItem: '0001', DestinationStorageBin: '0010-02-01-A', WarehouseTaskExceptionCode: 'CHBD' });
  assert.equal(c2.status, 200, c2.text);
  assert.equal(c2.body.d.DestinationStorageBin, '0010-02-01-A');
  assert.equal(await binStock(t, '100002', '0010-02-01-A'), 5);
});

test('outbound delivery: picking tasks to the GI zone update the picking status, then PostGoodsIssue posts 601', async () => {
  const open = await t.get(S.DLV, "/A_OutbDeliveryHeader?$filter=OverallGoodsMovementStatus eq 'A'&$orderby=DeliveryDocument desc&$top=1&$expand=to_DeliveryDocumentItem");
  const d = open.results[0];
  assert.ok(d, 'an open delivery is seeded');
  assert.equal(d.OverallPickingStatus, 'A');
  const items = d.to_DeliveryDocumentItem.results;
  /* not picked: no goods issue */
  assert.equal((await t.fn(S.DLV, 'PostGoodsIssue', { DeliveryDocument: d.DeliveryDocument })).body.error.code, 'ZSIM_SHP/003');
  /* picking must go to the GI zone and not exceed the delivery quantity */
  const it0 = items[0];
  const src = it0.Material === '100001' ? '0010-01-01-B' : '0010-01-02-B';
  const pick = x => wt({ ProductName: it0.Material, SourceStorageBin: src, DestinationStorageBin: 'GI-ZONE', Delivery: d.DeliveryDocument, DeliveryItem: it0.DeliveryDocumentItem, ...x });
  assert.equal((await pick({ TargetQuantityInBaseUnit: '1', DestinationStorageBin: 'BULK-01' })).body.error.code, 'ZSIM_EWM/023');
  assert.equal((await pick({ TargetQuantityInBaseUnit: String(+it0.ActualDeliveryQuantity + 1) })).body.error.code, 'ZSIM_EWM/024');
  assert.equal((await pick({ TargetQuantityInBaseUnit: '1', ProductName: it0.Material === '100001' ? '100002' : '100001' })).body.error.code, 'ZSIM_SHP/005');
  assert.equal((await pick({ TargetQuantityInBaseUnit: '1', DeliveryItem: '990' })).body.error.code, 'ZSIM_SHP/004');
  const im0 = Object.fromEntries(await Promise.all(items.map(async i => [i.Material, await imStock(t, i.Material, '0003')])));
  /* pick the first item partly: picking status B */
  const half = Math.floor(+it0.ActualDeliveryQuantity / 2);
  let r = await pick({ TargetQuantityInBaseUnit: String(half) });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.body.d.WarehouseProcessType, '2010');
  assert.equal(r.body.d.Delivery, d.DeliveryDocument);
  await t.fn(S.WT, 'ConfirmWarehouseTaskExact', { Warehouse: '1010', WarehouseTask: r.body.d.WarehouseTask, WarehouseTaskItem: '0001' });
  let h = await t.get(S.DLV, `/A_OutbDeliveryHeader('${d.DeliveryDocument}')`);
  assert.equal(h.OverallPickingStatus, 'B');
  /* pick the rest of every item */
  for (const i of items) {
    const done = i === it0 ? half : 0;
    const from = i.Material === '100001' ? '0010-01-01-B' : '0010-01-02-B';
    r = await wt({ ProductName: i.Material, TargetQuantityInBaseUnit: String(+i.ActualDeliveryQuantity - done), SourceStorageBin: from, DestinationStorageBin: 'GI-ZONE', Delivery: d.DeliveryDocument, DeliveryItem: i.DeliveryDocumentItem });
    assert.equal(r.status, 201, r.text);
    const c = await t.fn(S.WT, 'ConfirmWarehouseTaskExact', { Warehouse: '1010', WarehouseTask: r.body.d.WarehouseTask, WarehouseTaskItem: '0001' });
    assert.equal(c.status, 200, c.text);
  }
  h = await t.get(S.DLV, `/A_OutbDeliveryHeader('${d.DeliveryDocument}')?$expand=to_DeliveryDocumentItem`);
  assert.equal(h.OverallPickingStatus, 'C');
  assert.ok(h.to_DeliveryDocumentItem.results.every(i => i.PickingStatus === 'C'));
  const g = await t.fn(S.DLV, 'PostGoodsIssue', { DeliveryDocument: d.DeliveryDocument });
  assert.equal(g.status, 200, g.text);
  assert.equal(g.body.d.OverallGoodsMovementStatus, 'C');
  for (const i of items) {
    assert.equal(await imStock(t, i.Material, '0003'), im0[i.Material] - +i.ActualDeliveryQuantity, i.Material);
    assert.equal(await ewmTotal(t, i.Material), await imStock(t, i.Material, '0003'));
  }
  assert.equal(await binStock(t, items[0].Material, 'GI-ZONE'), 0);
  const md = await t.get(S.MD, `/A_MaterialDocumentItem?$filter=Delivery eq '${d.DeliveryDocument}'`);
  assert.equal(md.results.length, items.length);
  assert.ok(md.results.every(x => x.GoodsMovementType === '601'));
  assert.equal((await t.fn(S.DLV, 'PostGoodsIssue', { DeliveryDocument: d.DeliveryDocument })).body.error.code, 'ZSIM_SHP/002');
  assert.equal((await t.fn(S.DLV, 'PostGoodsIssue', { DeliveryDocument: '1' })).body.error.code, 'ZSIM_SHP/001');
});

test('bin physical inventory: create (bin blocked), count, PostDifferences posts the gain or loss to IM', async () => {
  const bin = '0010-01-01-A';
  const book = await binStock(t, '100001', bin);
  const im0 = await imStock(t, '100001', '0003');
  const r = await t.post(S.PI, '/WhsePhysicalInventoryItem', { Warehouse: '1010', StorageBin: bin, Product: '100001' });
  assert.equal(r.status, 201, r.text);
  const pi = r.body.d;
  assert.equal(pi.PhysicalInventoryStatusText, 'ACTI');
  const b = await t.get(S.BIN, `/WarehouseStorageBin(Warehouse='1010',StorageBin='${bin}')`);
  assert.equal(b.StorageBinIsBlockedDueToPInv, true);
  assert.equal((await wt({ ProductName: '100001', TargetQuantityInBaseUnit: '1', SourceStorageBin: bin, DestinationStorageBin: 'BULK-01' })).body.error.code, 'ZSIM_EWM/007');
  assert.equal((await t.post(S.PI, '/WhsePhysicalInventoryItem', { Warehouse: '1010', StorageBin: bin })).body.error.code, 'ZSIM_EWM/040');
  const post = () => t.fn(S.PI, 'PostDifferences', { PhysicalInventoryDocumentUUID: pi.PhysicalInventoryDocumentUUID, PhysicalInventoryItemNumber: '000001' });
  assert.equal((await post()).body.error.code, 'ZSIM_EWM/045');
  const cnt = x => t.post(S.PI, '/WhsePhysicalInventoryCountItem', { PhysicalInventoryDocumentUUID: pi.PhysicalInventoryDocumentUUID, PhysicalInventoryItemNumber: '000001', ...x });
  assert.equal((await cnt({ Product: '100002', RequestedQuantity: '1' })).body.error.code, 'ZSIM_EWM/044');
  assert.equal((await cnt({ Product: '100001' })).body.error.code, 'ZSIM_EWM/003');
  let c = await cnt({ Product: '100001', RequestedQuantity: String(book + 5), RequestedQuantityUnit: 'EA' });
  assert.equal(c.status, 201, c.text);
  c = await cnt({ Product: '100001', RequestedQuantity: String(book - 3) });
  assert.equal(c.status, 201, 'a recount replaces the first count');
  const counts = await t.get(S.PI, `/WhsePhysicalInventoryItem(PhysicalInventoryDocumentUUID=guid'${pi.PhysicalInventoryDocumentUUID}',PhysicalInventoryItemNumber='000001')/to_WhsePhysicalInventoryCountItem`);
  assert.equal(counts.results.length, 1);
  const p = await post();
  assert.equal(p.status, 200, p.text);
  assert.equal(p.body.d.PhysicalInventoryStatusText, 'POST');
  assert.equal(await binStock(t, '100001', bin), book - 3);
  assert.equal(await imStock(t, '100001', '0003'), im0 - 3);
  assert.equal(await ewmTotal(t, '100001'), im0 - 3);
  assert.equal((await t.get(S.BIN, `/WarehouseStorageBin(Warehouse='1010',StorageBin='${bin}')`)).StorageBinIsBlockedDueToPInv, false);
  assert.equal((await post()).body.error.code, 'ZSIM_EWM/043');
});

test('bin physical inventory: one for a product leaves the other products of the bin alone; a product count replaces an empty one', async () => {
  const bin = 'BULK-01';
  for (const m of ['100001', '100002']) {
    const p = await wt({ ProductName: m, TargetQuantityInBaseUnit: '2', SourceStorageBin: await rackBin(m), DestinationStorageBin: bin });
    assert.equal(p.status, 201, p.text);
    await t.fn(S.WT, 'ConfirmWarehouseTaskExact', { Warehouse: '1010', WarehouseTask: p.body.d.WarehouseTask, WarehouseTaskItem: '0001' });
  }
  const other = await binStock(t, '100002', bin), mine = await binStock(t, '100001', bin);
  assert.ok(other >= 2);
  const pi = (await t.post(S.PI, '/WhsePhysicalInventoryItem', { Warehouse: '1010', StorageBin: bin, Product: '100001' })).body.d;
  const key = { PhysicalInventoryDocumentUUID: pi.PhysicalInventoryDocumentUUID, PhysicalInventoryItemNumber: '000001' };
  const empty = await t.post(S.PI, '/WhsePhysicalInventoryCountItem', { ...key, PInvIsZeroCount: true });
  assert.equal(empty.status, 201, empty.text);
  const c = await t.post(S.PI, '/WhsePhysicalInventoryCountItem', { ...key, Product: '100001', RequestedQuantity: String(mine) });
  assert.equal(c.status, 201, c.text);
  const lines = await t.get(S.PI, `/WhsePhysicalInventoryItem(PhysicalInventoryDocumentUUID=guid'${pi.PhysicalInventoryDocumentUUID}',PhysicalInventoryItemNumber='000001')/to_WhsePhysicalInventoryCountItem`);
  assert.deepEqual(lines.results.map(l => l.Product), ['100001']);
  assert.equal((await t.fn(S.PI, 'PostDifferences', key)).status, 200);
  assert.equal(await binStock(t, '100002', bin), other);
  assert.equal(await binStock(t, '100001', bin), mine);
});

test('goods receipt into 0003 lands in the GR zone; a putaway task moves it into the rack', async () => {
  const r = await t.post(S.MD, '/A_MaterialDocumentHeader', { GoodsMovementCode: '05', to_MaterialDocumentItem: [{ Material: '100002', Plant: '1000', StorageLocation: '0003', GoodsMovementType: '561', QuantityInEntryUnit: '4' }] });
  assert.equal(r.status, 201, r.text);
  assert.equal(await binStock(t, '100002', 'GR-ZONE'), 4);
  const p = await wt({ ProductName: '100002', TargetQuantityInBaseUnit: '4', SourceStorageBin: 'GR-ZONE', DestinationStorageBin: '0010-02-01-B' });
  assert.equal(p.body.d.WarehouseProcessType, '1010');
  await t.fn(S.WT, 'ConfirmWarehouseTaskExact', { Warehouse: '1010', WarehouseTask: p.body.d.WarehouseTask, WarehouseTaskItem: '0001' });
  assert.equal(await binStock(t, '100002', 'GR-ZONE'), 0);
  assert.equal(await binStock(t, '100002', '0010-02-01-B'), 4);
  assert.equal((await task(p.body.d.WarehouseTask)).WarehouseTaskStatus, 'C');
});
