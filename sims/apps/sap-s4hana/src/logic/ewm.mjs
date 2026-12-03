/*
 * ewm.mjs: the EWM warehouse (1010) and outbound deliveries.
 *
 *   createTask     POST WarehouseTask: product, quantity, source bin -> destination bin (optionally for an outbound
 *                  delivery item). Checks bins, blocks and free stock, reserves the quantity in the source bin and
 *                  opens a warehouse order for it.
 *   confirmTask    ConfirmWarehouseTaskExact / ConfirmWarehouseTaskProduct: moves the stock between bins, closes the
 *                  task and (when all its tasks are done) the warehouse order. A quantity below target needs exception
 *                  code DIFF (the difference leaves the bin and is posted to IM with 711 at once); another destination
 *                  bin needs CHBD. Picking tasks update the delivery's picking status.
 *   piCreate / piCount / piPost
 *                  WhsePhysicalInventoryItem (bin-specific, book quantity frozen, bin blocked), its count items, and
 *                  PostDifferences: the bin takes the counted quantity, IM gets 711 / 712 for the differences.
 *   postGoodsIssue PostGoodsIssue on an outbound delivery: needs every item fully picked into the GI zone; posts 601
 *                  from storage location 0003 and clears the GI zone.
 *
 * The bin stock is this simulator's own table (S.binStock): the real system reads it through
 * API_WHSE_AVAILABLE_STOCK, which is not in the modeled subset; GET /sim/ewm/stock shows it.
 * Messages: class ZSIM_EWM / ZSIM_SHP (this simulator's own, not SAP message numbers).
 */
import { ODataError, fill, alpha, r3, pad, todayMs, uuid } from '../edm.mjs';
import { WAREHOUSE, EWM_SLOC, PLANT, STORAGE_TYPES, touch } from '../world.mjs';
import { postGoodsMovement, addBinStock } from './mm.mjs';

const E = (cls, no, text, args = [], target = '') => new ODataError(400, `${cls}/${no}`, fill(text, args), { target });
const ew = (no, text, args, target) => E('ZSIM_EWM', no, text, args, target);
const PROCESS = { 1010: 'Putaway', 2010: 'Stock removal for outbound delivery', 9999: 'Internal stock movement' };
const OWNER = 'BP1000';

const binOf = (S, wh, bin) => S.bins.find(b => b.Warehouse === wh && b.StorageBin === bin);
export const quant = (S, bin, product) => S.binStock.find(q => q.StorageBin === bin && q.Product === product);
const free = (S, bin, product) => { const q = quant(S, bin, product); return q ? r3(q.Quantity - q.Reserved) : 0; };

function checkWarehouse(S, wh) {
  if (!S.warehouses.some(w => w.Warehouse === wh)) { throw ew('001', 'Warehouse &1 does not exist', [wh || "' '"], 'Warehouse'); }
}
function checkBin(S, wh, bin, target) {
  if (!bin) { throw ew('005', 'Enter a storage bin', [], target); }
  const b = binOf(S, wh, bin);
  if (!b) { throw ew('005', 'Storage bin &1 does not exist in warehouse &2', [bin, wh], target); }
  return b;
}

export function createTask(S, ctx, b) {
  const now = ctx.now;
  const wh = b.Warehouse || WAREHOUSE;
  checkWarehouse(S, wh);
  const product = alpha(b.ProductName || '');
  const prod = S.products.find(p => p.Product === product);
  if (!product || !prod) { throw ew('002', 'Product &1 does not exist', [product || "' '"], 'ProductName'); }
  const qty = +(b.TargetQuantityInBaseUnit || b.TargetQuantityInAltvUnit || 0);
  if (!(qty > 0)) { throw ew('003', 'Enter a quantity greater than zero', [], 'TargetQuantityInBaseUnit'); }
  for (const u of [b.BaseUnit, b.AlternativeUnit]) { if (u && u !== prod.BaseUnit) { throw ew('004', 'Unit &1 is not defined for product &2', [u, product], 'AlternativeUnit'); } }
  const src = checkBin(S, wh, b.SourceStorageBin, 'SourceStorageBin');
  const dst = checkBin(S, wh, b.DestinationStorageBin, 'DestinationStorageBin');
  if (src.StorageBin === dst.StorageBin) { throw ew('006', 'Source and destination bin are the same (&1)', [src.StorageBin], 'DestinationStorageBin'); }
  if (src.StorageBinIsBlockedForRemoval || src.StorageBinIsBlockedDueToPInv) { throw ew('007', 'Storage bin &1 is blocked for stock removal', [src.StorageBin], 'SourceStorageBin'); }
  if (dst.StorageBinIsBlockedForPutaway || dst.StorageBinIsBlockedDueToPInv) { throw ew('008', 'Storage bin &1 is blocked for putaway', [dst.StorageBin], 'DestinationStorageBin'); }
  let item = null;
  if (b.Delivery) {
    const dno = alpha(b.Delivery);
    const d = S.deliveries.find(x => x.DeliveryDocument === dno);
    if (!d) { throw E('ZSIM_SHP', '001', 'Delivery &1 does not exist', [dno], 'Delivery'); }
    if (d.OverallGoodsMovementStatus === 'C') { throw E('ZSIM_SHP', '002', 'Goods issue for delivery &1 has already been posted', [dno], 'Delivery'); }
    item = S.deliveryItems.find(i => i.DeliveryDocument === dno && i.DeliveryDocumentItem === pad(b.DeliveryItem || '10', 6));
    if (!item) { throw E('ZSIM_SHP', '004', 'Item &2 does not exist in delivery &1', [dno, pad(b.DeliveryItem || '', 6)], 'DeliveryItem'); }
    if (item.Material !== product) { throw E('ZSIM_SHP', '005', 'Product &1 is not the material &2 of delivery item &3', [product, item.Material, item.DeliveryDocumentItem], 'ProductName'); }
    if (STORAGE_TYPES[dst.StorageType]?.role !== 'gi') { throw ew('023', 'Picking for delivery &1 must go to the goods issue zone (storage type 9020), not to bin &2', [dno, dst.StorageBin], 'DestinationStorageBin'); }
    const open = S.whTasks.filter(t => t.Delivery === dno && t.DeliveryItem === item.DeliveryDocumentItem && t.WarehouseTaskStatus === '').reduce((n, t) => n + t.TargetQuantityInBaseUnit, 0);
    const left = r3(item.ActualDeliveryQuantity - item._picked - open);
    if (qty > left + 1e-9) { throw ew('024', 'Quantity &1 exceeds the quantity still to be picked for delivery item &2/&3 (&4)', [qty, dno, item.DeliveryDocumentItem, left], 'TargetQuantityInBaseUnit'); }
  }
  const have = free(S, src.StorageBin, product);
  if (have < qty - 1e-9) { throw ew('009', 'Not enough stock of product &1 in bin &2: &3 available, &4 requested', [product, src.StorageBin, have, qty], 'SourceStorageBin'); }
  const type = b.WarehouseProcessType || (item ? '2010' : STORAGE_TYPES[src.StorageType]?.role === 'gr' ? '1010' : '9999');
  const order = String(S.seq.whOrder++);
  const task = String(S.seq.whTask++);
  S.whOrders.push(touch({
    Warehouse: wh, WarehouseOrder: order, WarehouseOrderStatus: '', WarehouseOrderStatusName: 'Open', CreationDateTime: now, WarehouseOrderStartDateTime: null,
    WhseOrderConfirmedDateTime: null, LastChangeDateTime: now, WhseOrderLatestStartDateTime: now + 4 * 3600e3, ExecutingResource: b.ExecutingResource || ''
  }, now));
  const st = t => STORAGE_TYPES[t]?.name || '';
  const row = touch({
    Warehouse: wh, WarehouseTask: task, WarehouseTaskItem: '0001', WarehouseOrder: order, CreationDateTime: now, LastChangeDateTime: now, ConfirmationUTCDateTime: null,
    WhseTaskPlannedClosingDateTime: now + 4 * 3600e3, WhseTaskGoodsReceiptDateTime: null, WarehouseTaskStatus: '', WarehouseTaskStatusName: 'Open',
    WarehouseProcessType: type, WarehouseProcessTypeName: PROCESS[type] || '', IsHandlingUnitWarehouseTask: false, ProductName: product, ProductDescription: S.mat[product]?.text || '',
    Batch: b.Batch || '', BatchChangeIsNotAllowed: false, StockType: 'F2', StockTypeName: 'Unrestricted-use in warehouse', StockOwner: OWNER, EntitledToDisposeParty: OWNER,
    StockDocumentCategory: '', StockDocumentNumber: '', StockItemNumber: '', ExecutingResource: b.ExecutingResource || '', ProductionOrder: b.ProductionOrder || '',
    ProductionSupplyArea: b.ProductionSupplyArea || '', Delivery: item ? item.DeliveryDocument : '', DeliveryItem: item ? item.DeliveryDocumentItem : '',
    SalesDocument: item ? item.ReferenceSDDocument : '', SalesDocumentItem: item ? item.ReferenceSDDocumentItem : '',
    BaseUnit: prod.BaseUnit, EWMBaseUnitISOCode: prod.BaseUnit, AlternativeUnit: prod.BaseUnit, EWMAlternativeUnitISOCode: prod.BaseUnit,
    TargetQuantityInBaseUnit: qty, TargetQuantityInAltvUnit: qty, ActualQuantityInBaseUnit: 0, ActualQuantityInAltvUnit: 0, DifferenceQuantityInBaseUnit: 0, DifferenceQuantityInAltvUnit: 0,
    WhseTaskNetWeightUnitOfMeasure: 'KG', NetWeight: r3((S.mat[product]?.net || 0) * qty), WhseTaskNetVolumeUnitOfMeasure: 'M3', WhseTaskNetVolume: 0,
    SourceStorageType: src.StorageType, SourceStorageTypeName: st(src.StorageType), SourceStorageSection: '0001', SourceStorageBin: src.StorageBin,
    DestinationStorageType: dst.StorageType, DestinationStorageTypeName: st(dst.StorageType), DestinationStorageSection: '0001', DestinationStorageBin: dst.StorageBin,
    DestinationResource: '', ActivityArea: src.StorageType, ActivityAreaName: st(src.StorageType), SourceHandlingUnit: '', DestinationHandlingUnit: '', WarehouseTaskExceptionCode: ''
  }, now);
  S.whTasks.push(row);
  quant(S, src.StorageBin, product).Reserved = r3(quant(S, src.StorageBin, product).Reserved + qty);
  if (item) { refreshDelivery(S, item.DeliveryDocument, now); }
  return { row, warnings: [] };
}

export function confirmTask(S, ctx, p, { exact = true } = {}) {
  const now = ctx.now;
  const wh = p.Warehouse || WAREHOUSE;
  checkWarehouse(S, wh);
  const t = S.whTasks.find(x => x.Warehouse === wh && x.WarehouseTask === pad(p.WarehouseTask || '', 12) && x.WarehouseTaskItem === pad(p.WarehouseTaskItem || '1', 4));
  if (!t) { throw ew('030', 'Warehouse task &1 does not exist in warehouse &2', [p.WarehouseTask || "' '", wh], 'WarehouseTask'); }
  if (t.WarehouseTaskStatus === 'C') { throw ew('031', 'Warehouse task &1 is already confirmed', [t.WarehouseTask], 'WarehouseTask'); }
  if (t.WarehouseTaskStatus === 'A') { throw ew('032', 'Warehouse task &1 has been cancelled', [t.WarehouseTask], 'WarehouseTask'); }
  const exc = String(p.WarehouseTaskExceptionCode || '').toUpperCase();
  let dest = binOf(S, wh, t.DestinationStorageBin);
  let actual = t.TargetQuantityInBaseUnit;
  if (!exact) {
    if (p.AlternativeUnit && p.AlternativeUnit !== t.AlternativeUnit) { throw ew('004', 'Unit &1 is not defined for product &2', [p.AlternativeUnit, t.ProductName], 'AlternativeUnit'); }
    if (p.DestinationStorageBin && p.DestinationStorageBin !== t.DestinationStorageBin) {
      if (exc !== 'CHBD') { throw ew('033', 'Destination bin &1 differs from the planned bin &2; confirm with exception code CHBD to change it', [p.DestinationStorageBin, t.DestinationStorageBin], 'DestinationStorageBin'); }
      dest = checkBin(S, wh, p.DestinationStorageBin, 'DestinationStorageBin');
      if (dest.StorageBinIsBlockedForPutaway || dest.StorageBinIsBlockedDueToPInv) { throw ew('008', 'Storage bin &1 is blocked for putaway', [dest.StorageBin], 'DestinationStorageBin'); }
      if (t.Delivery && STORAGE_TYPES[dest.StorageType]?.role !== 'gi') { throw ew('023', 'Picking for delivery &1 must go to the goods issue zone (storage type 9020), not to bin &2', [t.Delivery, dest.StorageBin], 'DestinationStorageBin'); }
    }
    if (p.ActualQuantityInAltvUnit !== undefined && p.ActualQuantityInAltvUnit !== null) {
      actual = +p.ActualQuantityInAltvUnit;
      if (!(actual >= 0)) { throw ew('003', 'Enter a quantity greater than zero', [], 'ActualQuantityInAltvUnit'); }
      if (actual > t.TargetQuantityInBaseUnit + 1e-9) { throw ew('034', 'Actual quantity &1 exceeds the target quantity &2 of warehouse task &3', [actual, t.TargetQuantityInBaseUnit, t.WarehouseTask], 'ActualQuantityInAltvUnit'); }
      if (actual < t.TargetQuantityInBaseUnit - 1e-9 && exc !== 'DIFF') { throw ew('035', 'Actual quantity &1 is less than the target quantity &2; confirm with exception code DIFF', [actual, t.TargetQuantityInBaseUnit], 'ActualQuantityInAltvUnit'); }
    }
  }
  const diff = r3(t.TargetQuantityInBaseUnit - actual);
  const q = quant(S, t.SourceStorageBin, t.ProductName);
  if (!q || q.Quantity < t.TargetQuantityInBaseUnit - 1e-9) { throw ew('009', 'Not enough stock of product &1 in bin &2: &3 available, &4 requested', [t.ProductName, t.SourceStorageBin, q ? q.Quantity : 0, t.TargetQuantityInBaseUnit], 'SourceStorageBin'); }
  /* the difference leaves the warehouse: IM loss (711) out of storage location 0003, posted now */
  if (diff > 0) {
    postGoodsMovement(S, ctx, { GoodsMovementCode: '03', MaterialDocumentHeaderText: `WT ${t.WarehouseTask} difference`, ReferenceDocument: t.WarehouseTask },
      [{ Material: t.ProductName, Plant: PLANT, StorageLocation: EWM_SLOC, GoodsMovementType: '711', QuantityInEntryUnit: diff, _bin: t.SourceStorageBin }], { internal: true });
  }
  q.Reserved = Math.max(0, r3(q.Reserved - t.TargetQuantityInBaseUnit));
  addBinStock(S, t.SourceStorageBin, t.ProductName, -t.TargetQuantityInBaseUnit, t.BaseUnit, ctx);
  if (actual > 0) { addBinStock(S, dest.StorageBin, t.ProductName, actual, t.BaseUnit, ctx); }
  for (const b of [binOf(S, wh, t.SourceStorageBin), dest]) { b.EWMStorageBinLastWarehouseTask = t.WarehouseTask; touch(b, now); }
  Object.assign(t, {
    WarehouseTaskStatus: 'C', WarehouseTaskStatusName: 'Confirmed', ConfirmationUTCDateTime: now, LastChangeDateTime: now, ActualQuantityInBaseUnit: actual, ActualQuantityInAltvUnit: actual,
    DifferenceQuantityInBaseUnit: diff, DifferenceQuantityInAltvUnit: diff, WarehouseTaskExceptionCode: exc, DestinationStorageBin: dest.StorageBin, DestinationStorageType: dest.StorageType,
    DestinationStorageTypeName: STORAGE_TYPES[dest.StorageType]?.name || ''
  });
  touch(t, now);
  const wo = S.whOrders.find(o => o.Warehouse === wh && o.WarehouseOrder === t.WarehouseOrder);
  if (wo) {
    const all = S.whTasks.filter(x => x.WarehouseOrder === wo.WarehouseOrder);
    const done = all.every(x => x.WarehouseTaskStatus === 'C' || x.WarehouseTaskStatus === 'A');
    Object.assign(wo, { WarehouseOrderStatus: done ? 'C' : 'D', WarehouseOrderStatusName: done ? 'Confirmed' : 'In process', WarehouseOrderStartDateTime: wo.WarehouseOrderStartDateTime ?? now,
      WhseOrderConfirmedDateTime: done ? now : null, LastChangeDateTime: now });
    touch(wo, now);
  }
  if (t.Delivery) {
    const item = S.deliveryItems.find(i => i.DeliveryDocument === t.Delivery && i.DeliveryDocumentItem === t.DeliveryItem);
    item._picked = r3(item._picked + actual);
    refreshDelivery(S, t.Delivery, now);
  }
  return { row: t, warnings: diff > 0 ? [{ code: 'ZSIM_EWM/036', message: `Difference of ${diff} ${t.BaseUnit} posted for warehouse task ${t.WarehouseTask}`, severity: 'warning' }] : [] };
}

export function refreshDelivery(S, dno, now) {
  const d = S.deliveries.find(x => x.DeliveryDocument === dno);
  const items = S.deliveryItems.filter(i => i.DeliveryDocument === dno);
  const agg = sts => (sts.every(s => s === 'C') ? 'C' : sts.every(s => s === 'A' || s === '') ? 'A' : 'B');
  for (const i of items) {
    if (i.GoodsMovementStatus === 'C') { continue; }
    const open = S.whTasks.some(t => t.Delivery === dno && t.DeliveryItem === i.DeliveryDocumentItem && t.WarehouseTaskStatus === '');
    const pick = i._picked >= i.ActualDeliveryQuantity - 1e-9 ? 'C' : i._picked > 0 ? 'B' : 'A';
    i.PickingStatus = pick;
    i.PickingConfirmationStatus = pick;
    i.WarehouseActivityStatus = pick === 'C' && !open ? 'C' : (pick !== 'A' || open) ? 'B' : 'A';
    i.LastChangeDate = todayMs(now);
    touch(i, now);
  }
  d.OverallPickingStatus = agg(items.map(i => i.PickingStatus));
  d.OverallPickingConfStatus = d.OverallPickingStatus;
  d.OverallWarehouseActivityStatus = agg(items.map(i => i.WarehouseActivityStatus));
  d.LastChangeDate = todayMs(now);
  touch(d, now);
}

export function postGoodsIssue(S, ctx, dno) {
  const now = ctx.now;
  dno = alpha(dno || '');
  const d = S.deliveries.find(x => x.DeliveryDocument === dno);
  if (!d) { throw E('ZSIM_SHP', '001', 'Delivery &1 does not exist', [dno || "' '"], 'DeliveryDocument'); }
  if (d.OverallGoodsMovementStatus === 'C') { throw E('ZSIM_SHP', '002', 'Goods issue for delivery &1 has already been posted', [dno], 'DeliveryDocument'); }
  const items = S.deliveryItems.filter(i => i.DeliveryDocument === dno);
  for (const i of items) {
    if (i._picked < i.ActualDeliveryQuantity - 1e-9) { throw E('ZSIM_SHP', '003', 'Delivery &1 is not completely picked (item &2: &3 of &4 picked)', [dno, i.DeliveryDocumentItem, i._picked, i.ActualDeliveryQuantity], 'DeliveryDocument'); }
  }
  const gi = S.bins.find(b => STORAGE_TYPES[b.StorageType]?.role === 'gi').StorageBin;
  const need = new Map();
  for (const i of items) { need.set(i.Material, r3((need.get(i.Material) || 0) + i.ActualDeliveryQuantity)); }
  for (const [m, n] of need) {
    const have = free(S, gi, m);
    if (have < n - 1e-9) { throw ew('009', 'Not enough stock of product &1 in bin &2: &3 available, &4 requested', [m, gi, have, n], 'DeliveryDocument'); }
  }
  const r = postGoodsMovement(S, ctx, { GoodsMovementCode: '03', MaterialDocumentHeaderText: `Delivery ${dno}`, ReferenceDocument: dno }, items.map(i => ({
    Material: i.Material, Plant: i.Plant, StorageLocation: i.StorageLocation, GoodsMovementType: '601', QuantityInEntryUnit: i.ActualDeliveryQuantity, EntryUnit: i.DeliveryQuantityUnit,
    SalesOrder: i.ReferenceSDDocument, SalesOrderItem: i.ReferenceSDDocumentItem, Delivery: dno, DeliveryItem: i.DeliveryDocumentItem, _bin: gi
  })), { internal: true });
  for (const [m, n] of need) { addBinStock(S, gi, m, -n, S.products.find(p => p.Product === m)?.BaseUnit || 'EA', ctx); }
  for (const i of items) { Object.assign(i, { GoodsMovementStatus: 'C', SDProcessStatus: 'C', IsCompletelyDelivered: true, LastChangeDate: todayMs(now) }); touch(i, now); }
  Object.assign(d, { OverallGoodsMovementStatus: 'C', OverallSDProcessStatus: 'C', ActualGoodsMovementDate: todayMs(now), ActualGoodsMovementTime: `PT${new Date(now).toISOString().slice(11, 13)}H${new Date(now).toISOString().slice(14, 16)}M00S`, LastChangeDate: todayMs(now), LastChangedByUser: ctx.user });
  touch(d, now);
  return { row: d, warnings: [{ code: 'ZSIM_SHP/010', message: `Goods issue posted for delivery ${dno}: material document ${r.header.MaterialDocument}`, severity: 'info' }] };
}

/* physical inventory */
export function piCreate(S, ctx, b) {
  const now = ctx.now;
  const wh = b.Warehouse || WAREHOUSE;
  checkWarehouse(S, wh);
  const bin = checkBin(S, wh, b.StorageBin, 'StorageBin');
  if (bin.StorageBinIsBlockedDueToPInv) { throw ew('040', 'Storage bin &1 is already in physical inventory document &2', [bin.StorageBin, bin.PhysicalInventoryDocNumber], 'StorageBin'); }
  const busy = S.whTasks.some(t => t.WarehouseTaskStatus === '' && (t.SourceStorageBin === bin.StorageBin || t.DestinationStorageBin === bin.StorageBin));
  if (busy) { throw ew('041', 'Storage bin &1 has open warehouse tasks', [bin.StorageBin], 'StorageBin'); }
  const product = b.Product ? alpha(b.Product) : '';
  if (product && !S.products.some(p => p.Product === product)) { throw ew('002', 'Product &1 does not exist', [product], 'Product'); }
  const book = Object.fromEntries(S.binStock.filter(q => q.StorageBin === bin.StorageBin).map(q => [q.Product, q.Quantity]));
  const doc = String(S.seq.piDoc++);
  const row = touch({
    PhysicalInventoryDocumentUUID: uuid(), PhysicalInventoryItemNumber: '000001', PhysicalInventoryDocNumber: doc, PhysicalInventoryDocYear: String(new Date(now).getUTCFullYear()),
    PhysicalInventoryDocumentType: b.PhysicalInventoryDocumentType || 'HL', ReasonForPhysInvtryDifference: b.ReasonForPhysInvtryDifference || '', PriorityCode: b.PriorityCode || '',
    PhysicalInventoryStatusText: 'ACTI', PhysInventoryCrtnUTCDateTime: now, PInvCountedUTCDateTime: null, PhysicalInventoryCountUserName: '', WarehouseOrder: '',
    PInvDocumentItemIsPrinted: false, PhysicalInventoryIsBlock: true, PInvBookQuantityIsFreeze: true, Warehouse: wh, StorageType: bin.StorageType, StorageBin: bin.StorageBin,
    PhysicalInventoryArea: bin.StorageType, ActivityArea: bin.StorageType, ProductUUID: '', Product: product, BatchUUID: '', Batch: '', StockType: 'F2', StockUsage: '',
    StockOwner: OWNER, StockOwnerName: 'Plant 1000', EntitledToDisposeParty: OWNER, NameOfEntitledToDisposeParty: 'Plant 1000', PInvFreeDefinedRefText: b.PInvFreeDefinedRefText || '',
    PInvItemChgUTCDateTime: now, _book: book
  }, now);
  S.piItems.push(row);
  Object.assign(bin, { StorageBinIsBlockedDueToPInv: true, PhysicalInventoryDocNumber: doc, PhysicalInventoryItemNumber: '000001', EWMPhysicalInventoryType: row.PhysicalInventoryDocumentType });
  touch(bin, now);
  return { row, warnings: [] };
}

const piItem = (S, id, no) => S.piItems.find(i => i.PhysicalInventoryDocumentUUID === String(id || '').toLowerCase() && i.PhysicalInventoryItemNumber === pad(no || '1', 6));

export function piCount(S, ctx, b) {
  const now = ctx.now;
  const it = piItem(S, b.PhysicalInventoryDocumentUUID, b.PhysicalInventoryItemNumber);
  if (!it) { throw ew('042', 'Physical inventory item &1/&2 does not exist', [b.PhysicalInventoryDocumentUUID || "' '", b.PhysicalInventoryItemNumber || ''], 'PhysicalInventoryDocumentUUID'); }
  if (it.PhysicalInventoryStatusText === 'POST') { throw ew('043', 'Physical inventory document &1 is already posted', [it.PhysicalInventoryDocNumber], 'PhysicalInventoryDocumentUUID'); }
  const empty = b.PInvIsZeroCount === true || b.StorageBinIsEmpty === true;
  const product = b.Product ? alpha(b.Product) : it.Product;
  if (!empty) {
    if (!product || !S.products.some(p => p.Product === product)) { throw ew('002', 'Product &1 does not exist', [product || "' '"], 'Product'); }
    if (it.Product && product !== it.Product) { throw ew('044', 'Product &1 is not the product &2 of physical inventory item &3', [product, it.Product, it.PhysicalInventoryDocNumber], 'Product'); }
  }
  const qty = empty ? 0 : +(b.RequestedQuantity ?? NaN);
  if (!(qty >= 0)) { throw ew('003', 'Enter a counted quantity (0 or more), or PInvIsZeroCount', [], 'RequestedQuantity'); }
  const unit = S.products.find(p => p.Product === product)?.BaseUnit || 'EA';
  if (b.RequestedQuantityUnit && !empty && b.RequestedQuantityUnit !== unit) { throw ew('004', 'Unit &1 is not defined for product &2', [b.RequestedQuantityUnit, product], 'RequestedQuantityUnit'); }
  /* a recount of the same product replaces the earlier line */
  S.piCounts = S.piCounts.filter(c => !(c.PhysicalInventoryDocumentUUID === it.PhysicalInventoryDocumentUUID && c.PhysicalInventoryItemNumber === it.PhysicalInventoryItemNumber && c.Product === (empty ? '' : product)));
  const line = S.piCounts.filter(c => c.PhysicalInventoryDocumentUUID === it.PhysicalInventoryDocumentUUID).reduce((n, c) => Math.max(n, c.LineIndexOfPInvItem), 0) + 1;
  const row = touch({
    PhysicalInventoryDocumentUUID: it.PhysicalInventoryDocumentUUID, PhysicalInventoryItemNumber: it.PhysicalInventoryItemNumber, LineIndexOfPInvItem: line, PInvQuantitySequence: 1,
    PhysicalInventoryItemLevel: 1, PInvItemParentType: 'B', StorageBin: it.StorageBin, StorageType: it.StorageType, ParentHandlingUnitNumber: '', PhysicalInventoryItemType: empty ? 'B' : 'P',
    HandlingUnitNumber: '', Product: empty ? '' : product, ProductUUID: '', BatchUUID: '', Batch: b.Batch || '', StockType: 'F2', StockOwner: OWNER, StockOwnerPartnerRole: '',
    StockUsage: '', EntitledToDisposeParty: OWNER, EntitledToDisposePartnerRole: '', StorageBinIsEmpty: empty, PInvIsZeroCount: empty,
    RequestedQuantityUnit: unit, RequestedQuantity: qty, PInvItemChgUTCDateTime: now
  }, now);
  S.piCounts.push(row);
  Object.assign(it, { PhysicalInventoryStatusText: 'COUN', PInvCountedUTCDateTime: now, PhysicalInventoryCountUserName: ctx.user, PInvItemChgUTCDateTime: now });
  touch(it, now);
  return { row, warnings: [] };
}

export function piPost(S, ctx, id, no) {
  const now = ctx.now;
  const it = piItem(S, id, no);
  if (!it) { throw ew('042', 'Physical inventory item &1/&2 does not exist', [id || "' '", no || ''], 'PhysicalInventoryDocumentUUID'); }
  if (it.PhysicalInventoryStatusText === 'POST') { throw ew('043', 'Physical inventory document &1 is already posted', [it.PhysicalInventoryDocNumber], 'PhysicalInventoryDocumentUUID'); }
  if (it.PhysicalInventoryStatusText !== 'COUN') { throw ew('045', 'Physical inventory document &1 has not been counted', [it.PhysicalInventoryDocNumber], 'PhysicalInventoryDocumentUUID'); }
  const counted = {};
  for (const c of S.piCounts.filter(c => c.PhysicalInventoryDocumentUUID === it.PhysicalInventoryDocumentUUID && c.PhysicalInventoryItemNumber === it.PhysicalInventoryItemNumber && c.Product)) {
    counted[c.Product] = r3((counted[c.Product] || 0) + c.RequestedQuantity);
  }
  const products = new Set([...Object.keys(it._book), ...Object.keys(counted)]);
  const gains = [], losses = [];
  for (const m of products) {
    const d = r3((counted[m] || 0) - (it._book[m] || 0));
    if (Math.abs(d) < 1e-9) { continue; }
    const row = { Material: m, Plant: PLANT, StorageLocation: EWM_SLOC, QuantityInEntryUnit: Math.abs(d), _bin: it.StorageBin, MaterialDocumentItemText: `PI ${it.PhysicalInventoryDocNumber}` };
    (d > 0 ? gains : losses).push({ ...row, GoodsMovementType: d > 0 ? '712' : '711' });
  }
  const docs = [];
  for (const items of [losses, gains]) {
    if (items.length) { docs.push(postGoodsMovement(S, ctx, { GoodsMovementCode: '05', MaterialDocumentHeaderText: `PI ${it.PhysicalInventoryDocNumber}`, ReferenceDocument: it.PhysicalInventoryDocNumber }, items, { internal: true }).header.MaterialDocument); }
  }
  for (const m of products) {
    const d = r3((counted[m] || 0) - (it._book[m] || 0));
    if (Math.abs(d) > 1e-9) { addBinStock(S, it.StorageBin, m, d, S.products.find(p => p.Product === m)?.BaseUnit || 'EA', ctx); }
  }
  Object.assign(it, { PhysicalInventoryStatusText: 'POST', PhysicalInventoryIsBlock: false, PInvBookQuantityIsFreeze: false, PInvItemChgUTCDateTime: now });
  touch(it, now);
  const bin = binOf(S, it.Warehouse, it.StorageBin);
  Object.assign(bin, { StorageBinIsBlockedDueToPInv: false, PInvCountedUTCDateTime: it.PInvCountedUTCDateTime });
  touch(bin, now);
  return { row: it, warnings: [{ code: 'ZSIM_EWM/046', message: docs.length ? `Differences posted: material document ${docs.join(', ')}` : 'No differences; nothing posted', severity: 'info' }] };
}
