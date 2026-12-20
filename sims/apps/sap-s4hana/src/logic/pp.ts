/*
 * pp.ts: production order logic behind API_PRODUCTION_ORDER_2_SRV and API_PROD_ORDER_CONFIRMATION_2_SRV.
 *
 *   confirm      POST ProdnOrdConf2: yield / scrap / rework on an operation; backflushes the operation's
 *                components (261) unless APIConfHasNoGoodsMovements; operation and order status PCNF / CNF
 *   cancel       CancelProdnOrdConf: a reversal record, quantities and backflush (262) taken back
 *   release      ReleaseOrder: CRTD -> REL, operations released
 *   teco         CompleteTechnically: TECO
 *   change       PATCH A_ProductionOrder_2: quantity, dates, supervisor, MRP controller, priority
 *
 * Rules and messages as in the sap-ecc simulator (BS 013 for an order that is not released, RU 300 nothing to
 * confirm, …). Warnings (RU 150 already finally confirmed, RU 151 over-confirmation) come back in the sap-message
 * header, as Gateway sends them.
 */
import { alpha, r3, pad, todayMs, nowTime, stamp14 } from '../edm.ts';
import type { Detail } from '../edm.ts';
import { setStatus, applyOrderFlags, applyOperationFlags, touch } from '../world.ts';
import type { Confirmation, MatDoc, Operation, Order, OrderItem, World } from '../world.ts';
import type { Body, Ctx, WriteResult } from '../odata.ts';
import { err, orderOf, postGoodsMovement } from './mm.ts';

const warn = (cls: string, no: string, text: string): Detail => ({ code: `${cls}/${no}`, message: text, severity: 'warning' });
const blocked = (o: Order, codes: readonly string[]) => { for (const c of codes) { if (o._status.includes(c)) { throw err('BS', '013', 'System status &1 is active (ORD &2)', [c, o.ManufacturingOrder]); } } };
const opsOf = (S: World, o: Order): Operation[] => S.operations.filter(op => op.ManufacturingOrder === o.ManufacturingOrder).sort((a, b) => (a.ManufacturingOrderOperation < b.ManufacturingOrderOperation ? -1 : 1));

function changed(o: Order, now: number): void { o.LastChangeDateTime = stamp14(now); applyOrderFlags(o); touch(o, now); }

export function refreshConfStatus(S: World, o: Order, now: number): void {
  const ops = opsOf(S, o);
  let all = ops.length > 0, any = false;
  for (const op of ops) {
    const live = S.confirmations.filter(c => c.ConfirmationGroup === op._group && !c.IsReversal && !c.IsReversed);
    const fin = live.some(c => c.IsFinalConfirmation);
    setStatus(op, 'CNF', fin);
    setStatus(op, 'PCNF', live.length > 0 && !fin);
    applyOperationFlags(op);
    if (!fin) { all = false; }
    if (live.length) { any = true; }
  }
  setStatus(o, 'CNF', all);
  setStatus(o, 'PCNF', any && !all);
  const last = ops[ops.length - 1];
  if (last) { o.MfgOrderConfirmedYieldQty = last.OpTotalConfirmedYieldQty; }
  changed(o, now);
}

export function confirm(S: World, ctx: Ctx, b: Body): WriteResult & { row: Confirmation } {
  const now = ctx.now;
  let op: Operation | undefined;
  if (b.ConfirmationGroup) {
    op = S.operations.find(x => x._group === pad(b.ConfirmationGroup, 10));
    if (!op) { throw err('RU', '017', 'Confirmation number &1 does not exist', [alpha(b.ConfirmationGroup)], 'ConfirmationGroup'); }
  } else {
    if (!b.OrderID) { throw err('RU', '018', 'Enter an order or a confirmation number', [], 'OrderID'); }
    const o = orderOf(S, b.OrderID);
    if (!o) { throw err('C6', '003', 'Order &1 does not exist', [alpha(b.OrderID)], 'OrderID'); }
    const vornr = pad(b.OrderOperation || '', 4);
    op = S.operations.find(x => x.ManufacturingOrder === o.ManufacturingOrder && x.ManufacturingOrderOperation === vornr && (!b.Sequence || x.ManufacturingOrderSequence === String(Number(b.Sequence))));
    if (!op) { throw err('RU', '019', 'Operation &1 does not exist in order &2', [vornr, o.ManufacturingOrder], 'OrderOperation'); }
  }
  const o = orderOf(S, op.ManufacturingOrder) as Order;
  blocked(o, ['CLSD', 'DLFL']);
  if (!o._status.includes('REL')) { throw err('BS', '013', 'System status &1 is active (ORD &2)', ['CRTD', o.ManufacturingOrder], 'OrderID'); }
  if (b.ConfirmationUnit && b.ConfirmationUnit !== op.OperationUnit) { throw err('RU', '303', 'Unit &1 is not the operation unit &2', [b.ConfirmationUnit, op.OperationUnit], 'ConfirmationUnit'); }
  const yld = Number(b.ConfirmationYieldQuantity) || 0, scrap = Number(b.ConfirmationScrapQuantity) || 0, rework = Number(b.ConfirmationReworkQuantity) || 0;
  if (yld < 0 || scrap < 0 || rework < 0) { throw err('RU', '301', 'Quantities must not be negative', [], 'ConfirmationYieldQuantity'); }
  const acts = [1, 2, 3].map(i => Number(b[`OpConfirmedWorkQuantity${i}`]) || 0);
  const final = b.IsFinalConfirmation === true || ['1', 'X'].includes(b.FinalConfirmationType as string);
  if (!yld && !scrap && !rework && !acts.some(Boolean) && !final) { throw err('RU', '300', 'Enter a quantity or an activity to confirm', [], 'ConfirmationYieldQuantity'); }
  const warnings: Detail[] = [];
  if (op._status.includes('CNF')) { warnings.push(warn('RU', '150', `Operation ${op.ManufacturingOrderOperation} of order ${o.ManufacturingOrder} is already finally confirmed`)); }
  const totYield = r3(op.OpTotalConfirmedYieldQty + yld);
  if (totYield + op._scrap + scrap > op.OpPlannedTotalQuantity * 1.1 + 1e-9) { warnings.push(warn('RU', '151', 'Confirmed quantity exceeds the operation quantity by more than 10%')); }
  const count = pad(op._counter + 1, 8);
  const postDate = (b.PostingDate ?? todayMs(now)) as number;

  /* backflush first: if stock is short, nothing is posted */
  let matDoc: MatDoc | null = null;
  const done = yld + scrap;
  if (!b.APIConfHasNoGoodsMovements && done > 0) {
    const items = S.components
      .filter(c => c.ManufacturingOrder === o.ManufacturingOrder && c.Backflush && c.OrderIntBillOfOperationsItem === op.OrderIntBillOfOperationsItem)
      .map(c => ({ Material: c.Material, Plant: c.Plant, StorageLocation: c.StorageLocation, GoodsMovementType: '261', QuantityInEntryUnit: r3(c.Required * done / (o.TotalQuantity || 1)),
        EntryUnit: c.Unit, ManufacturingOrder: o.ManufacturingOrder, Reservation: c.Reservation, ReservationItem: c.ReservationItem, ReservationIsFinallyIssued: final && !!b.OpenReservationsIsCleared }))
      .filter(i => i.QuantityInEntryUnit > 0);
    if (items.length) {
      matDoc = postGoodsMovement(S, ctx, { GoodsMovementCode: '03', PostingDate: postDate, MaterialDocumentHeaderText: `Conf ${alpha(op._group)}/${+count}` }, items).header;
    }
  }

  const conf = touch<Confirmation>({
    ConfirmationGroup: op._group, ConfirmationCount: count, OrderID: o.ManufacturingOrder, Sequence: op.ManufacturingOrderSequence, OrderOperation: op.ManufacturingOrderOperation,
    OrderSuboperation: '', OrderType: o.ManufacturingOrderType, OrderOperationInternalID: op.OrderIntBillOfOperationsItem, ConfirmationText: b.ConfirmationText || '', Language: b.Language || 'EN',
    Material: o.Material, OrderPlannedTotalQty: o.TotalQuantity, ProductionUnit: o.ProductionUnit, FinalConfirmationType: final ? '1' : '', IsFinalConfirmation: final,
    OpenReservationsIsCleared: !!b.OpenReservationsIsCleared, IsReversed: false, IsReversal: false, APIConfHasNoGoodsMovements: !!b.APIConfHasNoGoodsMovements,
    ConfirmationEntryDate: todayMs(now), ConfirmationEntryTime: nowTime(now), EnteredByUser: ctx.user, LastChangeDate: todayMs(now), LastChangedByUser: ctx.user,
    ConfirmationExternalEntryDate: b.ConfirmationExternalEntryDate ?? null, ConfirmationExternalEntryTime: b.ConfirmationExternalEntryTime || 'PT00H00M00S',
    EnteredByExternalUser: b.EnteredByExternalUser || '', ExternalSystemConfirmation: b.ExternalSystemConfirmation || '',
    Plant: op.ProductionPlant, WorkCenterTypeCode: 'A', WorkCenter: op.WorkCenter, Personnel: b.Personnel || '', PostingDate: postDate,
    ConfirmedExecutionStartDate: (b.ConfirmedExecutionStartDate ?? postDate) as number, ConfirmedExecutionStartTime: (b.ConfirmedExecutionStartTime || nowTime(now)) as string,
    ConfirmedExecutionEndDate: (b.ConfirmedExecutionEndDate ?? postDate) as number, ConfirmedExecutionEndTime: (b.ConfirmedExecutionEndTime || nowTime(now)) as string,
    ConfirmationUnit: op.OperationUnit, ConfirmationUnitISOCode: op.OperationUnitISOCode, ConfirmationUnitSAPCode: op.OperationUnit,
    ConfirmationYieldQuantity: yld, ConfirmationScrapQuantity: scrap, ConfirmationReworkQuantity: rework, VarianceReasonCode: b.VarianceReasonCode || '',
    OpWorkQuantityUnit1: b.OpWorkQuantityUnit1 || op.WorkCenterStandardWorkQtyUnit1, OpConfirmedWorkQuantity1: acts[0],
    OpWorkQuantityUnit2: b.OpWorkQuantityUnit2 || op.WorkCenterStandardWorkQtyUnit2, OpConfirmedWorkQuantity2: acts[1],
    OpWorkQuantityUnit3: b.OpWorkQuantityUnit3 || op.WorkCenterStandardWorkQtyUnit3, OpConfirmedWorkQuantity3: acts[2],
    _matDoc: matDoc ? { year: matDoc.MaterialDocumentYear, doc: matDoc.MaterialDocument } : null, _reverses: ''
  } as Confirmation, now);
  S.confirmations.push(conf);
  op._counter += 1;
  op.OpTotalConfirmedYieldQty = totYield;
  op._scrap = r3(op._scrap + scrap);
  op._rework = r3(op._rework + rework);
  if (!op.OpActualExecutionStartDate) { op.OpActualExecutionStartDate = conf.ConfirmedExecutionStartDate; op.OpActualExecutionStartTime = conf.ConfirmedExecutionStartTime; }
  if (final) { op.OpActualExecutionEndDate = conf.ConfirmedExecutionEndDate; op.OpActualExecutionEndTime = conf.ConfirmedExecutionEndTime; }
  op.LastChangeDateTime = stamp14(now);
  touch(op, now);
  refreshConfStatus(S, o, now);
  return { row: conf, warnings };
}

export function cancel(S: World, ctx: Ctx, group: unknown, count: unknown): WriteResult {
  const now = ctx.now;
  const conf = S.confirmations.find(c => c.ConfirmationGroup === pad(group || '', 10) && c.ConfirmationCount === pad(count || '', 8));
  if (!conf) { throw err('RU', '017', 'Confirmation &1 counter &2 does not exist', [alpha(group), Number(count) || 0], 'ConfirmationGroup'); }
  if (conf.IsReversal) { throw err('RU', '125', 'Confirmation &1/&2 is itself a cancellation', [alpha(group), Number(count)]); }
  if (conf.IsReversed) { throw err('RU', '126', 'Confirmation &1/&2 has already been cancelled', [alpha(group), Number(count)]); }
  const op = S.operations.find(x => x._group === conf.ConfirmationGroup) as Operation;
  const o = orderOf(S, op.ManufacturingOrder) as Order;
  blocked(o, ['CLSD', 'DLFL']);
  let matDoc: MatDoc | null = null;
  const md = conf._matDoc;
  if (md) {
    const items = S.matDocItems.filter(i => i.MaterialDocument === md.doc && i.MaterialDocumentYear === md.year && i.GoodsMovementType === '261');
    if (items.length) {
      matDoc = postGoodsMovement(S, ctx, { GoodsMovementCode: '03', MaterialDocumentHeaderText: `Canc conf ${alpha(conf.ConfirmationGroup)}/${+conf.ConfirmationCount}` }, items.map(i => ({
        Material: i.Material, Plant: i.Plant, StorageLocation: i.StorageLocation, GoodsMovementType: '262', QuantityInEntryUnit: i.QuantityInEntryUnit, EntryUnit: i.EntryUnit,
        ManufacturingOrder: i.ManufacturingOrder, Reservation: i.Reservation, ReservationItem: i.ReservationItem,
        ReversedMaterialDocumentYear: i.MaterialDocumentYear, ReversedMaterialDocument: i.MaterialDocument, ReversedMaterialDocumentItem: i.MaterialDocumentItem
      }))).header;
      for (const i of items) { i.GoodsMovementIsCancelled = true; touch(i, now); }
    }
  }
  const rev = touch<Confirmation>({
    ...(Object.fromEntries(Object.entries(conf).filter(([k]) => !k.startsWith('_'))) as Confirmation),
    ConfirmationCount: pad(op._counter + 1, 8), IsReversal: true, IsReversed: false, ConfirmationEntryDate: todayMs(now), ConfirmationEntryTime: nowTime(now),
    EnteredByUser: ctx.user, LastChangeDate: todayMs(now), LastChangedByUser: ctx.user, PostingDate: todayMs(now),
    _matDoc: matDoc ? { year: matDoc.MaterialDocumentYear, doc: matDoc.MaterialDocument } : null, _reverses: conf.ConfirmationCount, _v: 0
  } as Confirmation, now);
  S.confirmations.push(rev);
  conf.IsReversed = true;
  conf.LastChangeDate = todayMs(now); conf.LastChangedByUser = ctx.user;
  touch(conf, now);
  op._counter += 1;
  op.OpTotalConfirmedYieldQty = Math.max(0, r3(op.OpTotalConfirmedYieldQty - conf.ConfirmationYieldQuantity));
  op._scrap = Math.max(0, r3(op._scrap - conf.ConfirmationScrapQuantity));
  op._rework = Math.max(0, r3(op._rework - conf.ConfirmationReworkQuantity));
  touch(op, now);
  refreshConfStatus(S, o, now);
  return { row: rev, warnings: [] };
}

export function release(S: World, ctx: Ctx, order: unknown): WriteResult {
  const o = orderOf(S, order);
  if (!o) { throw err('C6', '003', 'Order &1 does not exist', [alpha(order)], 'ManufacturingOrder'); }
  if (o._status.includes('REL')) { return { row: o, warnings: [warn('CO', '094', `Order ${o.ManufacturingOrder} has already been released`)] }; }
  blocked(o, ['TECO', 'CLSD', 'DLFL']);
  setStatus(o, 'CRTD', false);
  setStatus(o, 'REL', true);
  o.MfgOrderActualReleaseDate = todayMs(ctx.now);
  for (const op of opsOf(S, o)) { setStatus(op, 'CRTD', false); setStatus(op, 'REL', true); applyOperationFlags(op); touch(op, ctx.now); }
  changed(o, ctx.now);
  return { row: o, warnings: [warn('CO', '093', `Order ${o.ManufacturingOrder} released`)] };
}

export function teco(S: World, ctx: Ctx, order: unknown): WriteResult {
  const o = orderOf(S, order);
  if (!o) { throw err('C6', '003', 'Order &1 does not exist', [alpha(order)], 'ManufacturingOrder'); }
  if (o._status.includes('TECO')) { return { row: o, warnings: [warn('CO', '095', `Order ${o.ManufacturingOrder} is already technically completed`)] }; }
  blocked(o, ['CLSD', 'DLFL']);
  setStatus(o, 'TECO', true);
  for (const op of opsOf(S, o)) { setStatus(op, 'TECO', true); applyOperationFlags(op); touch(op, ctx.now); }
  changed(o, ctx.now);
  return { row: o, warnings: [warn('CO', '096', `Order ${o.ManufacturingOrder} technically completed`)] };
}

export const ORDER_CHANGEABLE = ['TotalQuantity', 'MfgOrderPlannedStartDate', 'MfgOrderPlannedStartTime', 'MfgOrderPlannedEndDate', 'MfgOrderPlannedEndTime',
  'ProductionSupervisor', 'MRPController', 'ManufacturingOrderImportance', 'OrderLongText'];

export function changeOrder(S: World, ctx: Ctx, o: Order, patch: Body): WriteResult {
  for (const k of Object.keys(patch)) {
    if (!ORDER_CHANGEABLE.includes(k) && patch[k] !== o[k]) { throw err('CO', '102', 'Field &1 cannot be changed through this API', [k], k); }
  }
  blocked(o, ['TECO', 'CLSD', 'DLFL']);
  const item = S.orderItems.find(i => i.ManufacturingOrder === o.ManufacturingOrder) as OrderItem;
  if ('TotalQuantity' in patch) {
    const q = Number(patch.TotalQuantity);
    if (!(q > 0)) { throw err('CO', '220', 'Enter an order quantity greater than zero', [], 'TotalQuantity'); }
    if (q < item.MfgOrderItemGoodsReceiptQty) { throw err('CO', '222', 'Order quantity &1 is less than the quantity already delivered &2', [q, item.MfgOrderItemGoodsReceiptQty], 'TotalQuantity'); }
    const f = q / (o.TotalQuantity || 1);
    for (const op of opsOf(S, o)) { op.OpPlannedTotalQuantity = r3(op.OpPlannedTotalQuantity * f); touch(op, ctx.now); }
    for (const c of S.components.filter(c => c.ManufacturingOrder === o.ManufacturingOrder)) { c.Required = r3(c.Required * f); }
    item.MfgOrderItemPlannedTotalQty = q;
    touch(item, ctx.now);
  }
  /* canonical Edm.DateTime values: ms or null */
  const start = (patch.MfgOrderPlannedStartDate ?? o.MfgOrderPlannedStartDate) as number | null, end = (patch.MfgOrderPlannedEndDate ?? o.MfgOrderPlannedEndDate) as number | null;
  if (start !== null && end !== null && end < start) { throw err('CO', '064', 'Basic finish date &1 is before the basic start date &2', [new Date(end).toISOString().slice(0, 10), new Date(start).toISOString().slice(0, 10)], 'MfgOrderPlannedEndDate'); }
  Object.assign(o, patch);
  if ('MfgOrderPlannedEndDate' in patch) { item.MfgOrderItemPlndDeliveryDate = patch.MfgOrderPlannedEndDate as number | null; }
  changed(o, ctx.now);
  return { row: o, warnings: [] };
}
