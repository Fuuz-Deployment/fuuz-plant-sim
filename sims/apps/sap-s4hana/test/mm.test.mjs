/* Goods movements: A_MaterialDocumentHeader deep insert (101, 261, 311, 201 …) and A_MatlStkInAcctMod. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, S, imStock, binStock } from './lib.mjs';

let t;
before(async () => { t = await start(); });
after(() => t.stop());

const post = (code, items, extra = {}) => t.post(S.MD, '/A_MaterialDocumentHeader', { GoodsMovementCode: code, PostingDate: `/Date(${Date.UTC(2026, 11, 3)})/`, ...extra, to_MaterialDocumentItem: items });
const docCount = async () => +(await (await t.raw('GET', S.MD, '/A_MaterialDocumentHeader/$count')).text());

test('101 goods receipt for a production order: a material document, stock up in 0003 (the EWM GR zone), the order PDLV', async () => {
  const stock0 = await imStock(t, '100001', '0003');
  const gr0 = await binStock(t, '100001', 'GR-ZONE');
  const r = await post('02', [{ Material: '100001', Plant: '1000', StorageLocation: '0003', GoodsMovementType: '101', ManufacturingOrder: '1000002', GoodsMovementRefDocType: 'F', QuantityInEntryUnit: '10', EntryUnit: 'EA' }],
    { MaterialDocumentHeaderText: 'Fuuz GR', ReferenceDocument: 'MES-4711' });
  assert.equal(r.status, 201, r.text);
  const d = r.body.d;
  assert.match(d.MaterialDocument, /^49\d{8}$/);
  assert.equal(d.GoodsMovementCode, '02');
  assert.equal(d.MaterialDocumentHeaderText, 'Fuuz GR');
  assert.equal(d.to_MaterialDocumentItem.results.length, 1);
  assert.equal(d.to_MaterialDocumentItem.results[0].ManufacturingOrder, '1000002');
  assert.equal(d.to_MaterialDocumentItem.results[0].EWMWarehouse, '1010');
  assert.equal(await imStock(t, '100001', '0003'), stock0 + 10);
  assert.equal(await binStock(t, '100001', 'GR-ZONE'), gr0 + 10);
  const o = await t.get(S.PO, "/A_ProductionOrder_2('1000002')?$expand=to_ProductionOrderItem");
  assert.equal(o.to_ProductionOrderItem.results[0].MfgOrderItemGoodsReceiptQty, '10');
  assert.equal(o.OrderIsPartiallyDelivered, 'X');
  const back = await t.get(S.MD, `/A_MaterialDocumentHeader(MaterialDocumentYear='${d.MaterialDocumentYear}',MaterialDocument='${d.MaterialDocument}')`);
  assert.equal(back.ReferenceDocument, 'MES-4711');
  assert.equal(back.CreatedByUser, 'RFC_FUUZ');
});

test('261 goods issue for an order and 311 transfer: stock moves, a transfer has two lines', async () => {
  const h0 = await imStock(t, '200001', '0002');
  let r = await post('03', [{ Material: '200001', Plant: '1000', StorageLocation: '0002', GoodsMovementType: '261', ManufacturingOrder: '1000003', QuantityInEntryUnit: '5' }]);
  assert.equal(r.status, 201, r.text);
  assert.equal(r.body.d.to_MaterialDocumentItem.results[0].Reservation !== '', true, 'the order\'s reservation is found');
  assert.equal(await imStock(t, '200001', '0002'), h0 - 5);
  const a = await imStock(t, '300007', '0001'), b = await imStock(t, '300007', '0002');
  r = await post('04', [{ Material: '300007', Plant: '1000', StorageLocation: '0001', GoodsMovementType: '311', IssuingOrReceivingStorageLoc: '0002', QuantityInEntryUnit: '7' }]);
  assert.equal(r.status, 201, r.text);
  const lines = r.body.d.to_MaterialDocumentItem.results;
  assert.equal(lines.length, 2);
  assert.deepEqual(lines.map(l => [l.StorageLocation, l.DebitCreditCode, l.IsAutomaticallyCreated]), [['0001', 'H', ''], ['0002', 'S', 'X']]);
  assert.equal(await imStock(t, '300007', '0001'), a - 7);
  assert.equal(await imStock(t, '300007', '0002'), b + 7);
});

test('not enough stock: M7/021 Deficit, and nothing is posted (all items or none)', async () => {
  const n = await docCount();
  const s0 = await imStock(t, '300001', '0001');
  const r = await post('03', [
    { Material: '300001', Plant: '1000', StorageLocation: '0001', GoodsMovementType: '201', CostCenter: '4100', QuantityInEntryUnit: '1' },
    { Material: '300001', Plant: '1000', StorageLocation: '0001', GoodsMovementType: '201', CostCenter: '4100', QuantityInEntryUnit: String(s0) }
  ]);
  assert.equal(r.status, 400);
  assert.equal(r.body.error.code, 'M7/021');
  assert.match(r.body.error.message.value, /Deficit of SL Unrestricted-use 1 EA : 300001 1000 0001/);
  assert.equal(await docCount(), n);
  assert.equal(await imStock(t, '300001', '0001'), s0);
});

test('checks: movement type vs code, order movements, cost center, unknown material and storage location, EWM-managed 0003', async () => {
  const it = x => ({ Material: '300001', Plant: '1000', StorageLocation: '0001', QuantityInEntryUnit: '1', ...x });
  const code = async (c, items) => (await post(c, items)).body.error?.code;
  assert.equal(await code('01', [it({ GoodsMovementType: '261', ManufacturingOrder: '1000003' })]), 'M7/128');
  assert.equal(await code('09', [it({ GoodsMovementType: '201', CostCenter: '1' })]), 'M7/128');
  assert.equal(await code('03', [it({ GoodsMovementType: '999' })]), 'M7/091');
  assert.equal(await code('03', [it({ GoodsMovementType: '261' })]), 'M7/102');
  assert.equal(await code('03', [it({ GoodsMovementType: '201' })]), 'KI/235');
  assert.equal(await code('02', [{ Material: '100001', Plant: '1000', StorageLocation: '0003', GoodsMovementType: '101', ManufacturingOrder: '1000002', QuantityInEntryUnit: '1' }]), 'M7/146');
  assert.equal(await code('02', [{ Material: '100002', Plant: '1000', StorageLocation: '0003', GoodsMovementType: '101', ManufacturingOrder: '1000002', GoodsMovementRefDocType: 'F', QuantityInEntryUnit: '1' }]), 'M7/108');
  assert.equal(await code('03', [it({ GoodsMovementType: '261', ManufacturingOrder: '1000004' })]), 'BS/013');
  assert.equal(await code('03', [it({ GoodsMovementType: '201', CostCenter: '1', Material: '999999' })]), 'M3/305');
  assert.equal(await code('03', [it({ GoodsMovementType: '201', CostCenter: '1', StorageLocation: '0099' })]), 'M7/054');
  assert.equal(await code('03', [it({ GoodsMovementType: '201', CostCenter: '1', EntryUnit: 'KG' })]), 'M7/022');
  assert.equal(await code('04', [it({ GoodsMovementType: '311', IssuingOrReceivingStorageLoc: '0001' })]), 'M7/070');
  assert.equal(await code('03', [{ Material: '100001', Plant: '1000', StorageLocation: '0003', GoodsMovementType: '551', CostCenter: '4100', QuantityInEntryUnit: '1' }]), 'ZSIM_EWM/010');
  assert.equal(await code('03', [it({ GoodsMovementType: '601' })]), 'M7/128', 'only a delivery posts 601');
  assert.equal(await code('03', []), 'M7/001');
});

test('A_MaterialStock lists materials with their stock rows; 561 initial entry creates a new stock row', async () => {
  const ms = await t.get(S.STOCK, "/A_MaterialStock('300009')?$expand=to_MatlStkInAcctMod");
  assert.equal(ms.MaterialBaseUnit, 'EA');
  assert.deepEqual(ms.to_MatlStkInAcctMod.results.map(r => r.StorageLocation).sort(), ['0001', '0002']);
  const r = await post('05', [{ Material: '300009', Plant: '1000', StorageLocation: '0004', GoodsMovementType: '561', QuantityInEntryUnit: '12' }]);
  assert.equal(r.status, 201, r.text);
  assert.equal(await imStock(t, '300009', '0004'), 12);
  const psl = await t.get(S.PROD, "/A_ProductStorageLocation(Product='300009',Plant='1000',StorageLocation='0004')");
  assert.equal(psl.StorageLocation, '0004');
});
