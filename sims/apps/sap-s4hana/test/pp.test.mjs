/* Production: confirmations (ProdnOrdConf2) with backflush and status, cancellation, release, TECO. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, S, imStock } from './lib.mjs';

let t;
before(async () => { t = await start(); });
after(() => t.stop());

const order = no => t.get(S.PO, `/A_ProductionOrder_2('${no}')?$expand=to_ProductionOrderOperation,to_ProductionOrderStatus`);
const op = (o, vornr) => o.to_ProductionOrderOperation.results.find(x => x.ManufacturingOrderOperation === vornr);
const statuses = o => o.to_ProductionOrderStatus.results.map(s => s.StatusShortName).sort();
const conf = body => t.post(S.CONF, '/ProdnOrdConf2', body);

test('an order that is not released refuses confirmations: 400, BS/013, errordetails', async () => {
  const r = await conf({ OrderID: '1000004', OrderOperation: '0010', ConfirmationYieldQuantity: '1' });
  assert.equal(r.status, 400);
  const e = r.body.error;
  assert.equal(e.code, 'BS/013');
  assert.match(e.message.value, /System status CRTD is active \(ORD 1000004\)/);
  assert.equal(e.innererror.errordetails[0].code, 'BS/013');
  assert.equal(e.innererror.errordetails[0].severity, 'error');
});

test('input checks: unknown order, unknown operation, nothing to confirm, wrong unit, negative', async () => {
  assert.equal((await conf({ OrderID: '999999', OrderOperation: '0010', ConfirmationYieldQuantity: '1' })).body.error.code, 'C6/003');
  assert.equal((await conf({ OrderID: '1000002', OrderOperation: '0090', ConfirmationYieldQuantity: '1' })).body.error.code, 'RU/019');
  assert.equal((await conf({ OrderID: '1000002', OrderOperation: '0010' })).body.error.code, 'RU/300');
  assert.equal((await conf({ OrderID: '1000002', OrderOperation: '0010', ConfirmationYieldQuantity: '1', ConfirmationUnit: 'KG' })).body.error.code, 'RU/303');
  assert.equal((await conf({ OrderID: '1000002', OrderOperation: '0010', ConfirmationYieldQuantity: '-1' })).body.error.code, 'RU/301');
  assert.equal((await conf({ OrderOperation: '0010', ConfirmationYieldQuantity: '1' })).body.error.code, 'RU/018');
});

let posted;
test('a partial confirmation: the operation yield goes up, the order stays PCNF, components are backflushed', async () => {
  const before = await order('1000002');
  const seals = await imStock(t, '300003', '0002');
  const r = await conf({ OrderID: '1000002', OrderOperation: '10', ConfirmationYieldQuantity: '5', ConfirmationScrapQuantity: '1', ConfirmationText: 'shift 2', Personnel: '00001234' });
  assert.equal(r.status, 201, r.text);
  posted = r.body.d;
  assert.equal(posted.OrderID, '1000002');
  assert.equal(posted.OrderOperation, '0010');
  assert.equal(posted.ConfirmationYieldQuantity, '5');
  assert.equal(posted.IsFinalConfirmation, false);
  assert.match(posted.ConfirmationCount, /^\d{8}$/);
  assert.match(r.headers.get('location'), /ProdnOrdConf2\(ConfirmationGroup='\d+',ConfirmationCount='\d+'\)$/);
  const after = await order('1000002');
  assert.equal(+op(after, '0010').OpTotalConfirmedYieldQty, +op(before, '0010').OpTotalConfirmedYieldQty + 5);
  assert.deepEqual(statuses(after), ['GMPS', 'PCNF', 'PRC', 'REL', 'SETC']);
  assert.equal(after.OrderIsPartiallyConfirmed, 'X');
  assert.notEqual(after.__metadata.etag, before.__metadata.etag);
  /* seal kit 1 per caliper, 250 per order: 6 pieces (yield + scrap) backflushed from 0002 */
  assert.equal(await imStock(t, '300003', '0002'), seals - 6);
  const docs = await t.get(S.MD, `/A_MaterialDocumentItem?$filter=ManufacturingOrder eq '1000002' and GoodsMovementType eq '261' and Material eq '300003'&$orderby=MaterialDocument desc&$top=1`);
  assert.equal(docs.results[0].QuantityInEntryUnit, '6');
  assert.ok(docs.results[0].Reservation);
  const back = await t.get(S.CONF, `/ProdnOrdConf2(ConfirmationGroup='${posted.ConfirmationGroup}',ConfirmationCount='${posted.ConfirmationCount}')`);
  assert.equal(back.ConfirmationText, 'shift 2');
  assert.equal(back.EnteredByUser, 'RFC_FUUZ');
});

test('confirming an operation that is already finally confirmed works with a warning in sap-message', async () => {
  const r = await conf({ OrderID: '1000001', OrderOperation: '0010', ConfirmationYieldQuantity: '1', APIConfHasNoGoodsMovements: true });
  assert.equal(r.status, 201, r.text);
  const m = JSON.parse(r.headers.get('sap-message'));
  assert.equal(m.code, 'RU/150');
  assert.equal(m.severity, 'warning');
});

test('final confirmation of the last open operation makes the order CNF; the yield is the last operation\'s', async () => {
  const r = await conf({ OrderID: '1000006', OrderOperation: '0020', ConfirmationYieldQuantity: '146', IsFinalConfirmation: true });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.body.d.IsFinalConfirmation, true);
  assert.equal(r.body.d.FinalConfirmationType, '1');
  const o = await order('1000006');
  assert.ok(statuses(o).includes('CNF'));
  assert.ok(!statuses(o).includes('PCNF'));
  assert.equal(o.OrderIsConfirmed, 'X');
  assert.equal(o.MfgOrderConfirmedYieldQty, '396');
  assert.equal(op(o, '0020').OperationIsConfirmed, 'X');
});

test('CancelProdnOrdConf reverses a confirmation, its quantities and its backflush; twice is refused', async () => {
  const seals = await imStock(t, '300003', '0002');
  const before = await order('1000002');
  const r = await t.fn(S.CONF, 'CancelProdnOrdConf', { ConfirmationGroup: posted.ConfirmationGroup, ConfirmationCount: posted.ConfirmationCount });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.d.IsReversal, true);
  assert.equal(await imStock(t, '300003', '0002'), seals + 6);
  const after = await order('1000002');
  assert.equal(+op(after, '0010').OpTotalConfirmedYieldQty, +op(before, '0010').OpTotalConfirmedYieldQty - 5);
  const orig = await t.get(S.CONF, `/ProdnOrdConf2(ConfirmationGroup='${posted.ConfirmationGroup}',ConfirmationCount='${posted.ConfirmationCount}')`);
  assert.equal(orig.IsReversed, true);
  const again = await t.fn(S.CONF, 'CancelProdnOrdConf', { ConfirmationGroup: posted.ConfirmationGroup, ConfirmationCount: posted.ConfirmationCount });
  assert.equal(again.body.error.code, 'RU/126');
  const rev = await t.fn(S.CONF, 'CancelProdnOrdConf', { ConfirmationGroup: r.body.d.ConfirmationGroup, ConfirmationCount: r.body.d.ConfirmationCount });
  assert.equal(rev.body.error.code, 'RU/125');
  assert.equal((await t.fn(S.CONF, 'CancelProdnOrdConf', { ConfirmationGroup: '9', ConfirmationCount: '1' })).body.error.code, 'RU/017');
});

test('ReleaseOrder: CRTD -> REL, operations released, then confirmations are accepted; releasing again only warns', async () => {
  const r = await t.fn(S.PO, 'ReleaseOrder', { ManufacturingOrder: '1000004' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.d.OrderIsReleased, 'X');
  assert.equal(r.body.d.OrderIsCreated, '');
  assert.equal(JSON.parse(r.headers.get('sap-message')).code, 'CO/093');
  const o = await order('1000004');
  assert.ok(o.to_ProductionOrderOperation.results.every(x => x.OperationIsReleased === 'X'));
  assert.equal((await conf({ OrderID: '1000004', OrderOperation: '0010', ConfirmationYieldQuantity: '1' })).status, 201);
  const again = await t.fn(S.PO, 'ReleaseOrder', { ManufacturingOrder: '1000004' });
  assert.equal(again.status, 200);
  assert.equal(JSON.parse(again.headers.get('sap-message')).code, 'CO/094');
  assert.equal((await t.fn(S.PO, 'ReleaseOrder', { ManufacturingOrder: '1000009' })).body.error.code, 'BS/013', 'deletion flag');
  assert.equal((await t.fn(S.PO, 'ReleaseOrder', { ManufacturingOrder: '42' })).body.error.code, 'C6/003');
});

test('CompleteTechnically sets TECO; the order cannot be changed afterwards', async () => {
  const r = await t.fn(S.PO, 'CompleteTechnically', { ManufacturingOrder: '1000008' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.d.OrderIsTechnicallyCompleted, 'X');
  const p = await t.send('PATCH', S.PO, "/A_ProductionOrder_2('1000008')", { TotalQuantity: '10' }, { headers: { 'if-match': '*' } });
  assert.equal(p.body.error.code, 'BS/013');
});

test('order changes are checked: quantity below what was received, end before start', async () => {
  const o = await t.get(S.PO, "/A_ProductionOrder_2('1000002')");
  let r = await t.send('PATCH', S.PO, "/A_ProductionOrder_2('1000006')", { TotalQuantity: '1' }, { headers: { 'if-match': '*' } });
  assert.equal(r.body.error.code, 'CO/222');
  r = await t.send('PATCH', S.PO, "/A_ProductionOrder_2('1000002')", { MfgOrderPlannedEndDate: '/Date(0)/' }, { headers: { 'if-match': o.__metadata.etag } });
  assert.equal(r.body.error.code, 'CO/064');
});
