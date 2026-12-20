/*
 * mm.mjs: goods movements (A_MaterialDocumentHeader deep insert, and the movements confirmations, physical inventory
 * and goods issue for deliveries post). All items are checked first; nothing changes unless every item passes.
 *
 * Messages follow ECC / S/4 MM conventions as the sap-ecc simulator uses them (M7 021 deficit, M7 128 movement type
 * not allowed with the goods movement code, BS 013 order status …). Rules of this simulator's EWM integration
 * (storage location 0003 is managed by EWM warehouse 1010) answer with message class ZSIM_EWM.
 */
import { ODataError, fill, alpha, r3, pad, todayMs, nowTime, stamp14 } from '../edm.mjs';
import { PLANT, WAREHOUSE, EWM_SLOC, stockRow, setStatus, applyOrderFlags, touch, isoUnit } from '../world.mjs';

/* movement type: debit/credit, goods movement codes it is allowed with, what it refers to */
export const MVT = {
  101: { shkzg: 'S', codes: ['01', '02'], order: 'gr' }, 102: { shkzg: 'H', codes: ['01', '02', '06'], order: 'gr' },
  201: { shkzg: 'H', codes: ['03'], kostl: true }, 202: { shkzg: 'S', codes: ['03', '06'], kostl: true },
  261: { shkzg: 'H', codes: ['03'], order: 'gi' }, 262: { shkzg: 'S', codes: ['03', '06'], order: 'gi' },
  311: { shkzg: 'H', codes: ['04'], transfer: true }, 312: { shkzg: 'S', codes: ['04', '06'], transfer: true },
  501: { shkzg: 'S', codes: ['05'] }, 502: { shkzg: 'H', codes: ['05', '06'] },
  551: { shkzg: 'H', codes: ['03'], kostl: true }, 552: { shkzg: 'S', codes: ['03', '06'], kostl: true },
  561: { shkzg: 'S', codes: ['05'] }, 562: { shkzg: 'H', codes: ['05', '06'] },
  601: { shkzg: 'H', codes: [], internal: true }, 602: { shkzg: 'S', codes: [], internal: true },
  711: { shkzg: 'H', codes: [], internal: true }, 712: { shkzg: 'S', codes: [], internal: true }
};
const VGART = { 101: 'WF', 102: 'WF', 261: 'WA', 262: 'WA', 201: 'WA', 202: 'WA', 551: 'WA', 552: 'WA', 311: 'WA', 312: 'WA', 501: 'WE', 502: 'WE', 561: 'WI', 562: 'WI', 601: 'WL', 602: 'WL', 711: 'WI', 712: 'WI' };
const SLOCS = new Set(['0001', '0002', '0003', '0004']);

export const err = (cls, no, text, args = [], target = '') => new ODataError(400, `${cls}/${no}`, fill(text, args), { target });

export const stockOf = (S, m, plant, sloc) => S.stock.find(s => s.Material === m && s.Plant === plant && s.StorageLocation === sloc && s.InventoryStockType === '01');
export const productOf = (S, m) => S.products.find(p => p.Product === alpha(m));
export const orderOf = (S, a) => S.orders.find(o => o.ManufacturingOrder === alpha(a));

/*
 * items: S/4 A_MaterialDocumentItem shaped input. opts.internal lets the movement types only the system posts
 * (601 for a delivery, 711/712 for physical inventory, issues from the EWM storage location) through.
 * Returns { header, items } (the stored rows).
 */
export function postGoodsMovement(S, ctx, head, items, opts = {}) {
  const code = String(head.GoodsMovementCode || '');
  if (!/^0[1-7]$/.test(code) && !opts.internal) { throw err('M7', '128', 'Goods movement code &1 is not supported', [code || "' '"], 'GoodsMovementCode'); }
  if (!items.length) { throw err('M7', '001', 'Enter at least one item'); }
  const lines = [];
  const delta = new Map();   /* material|plant|sloc -> change */
  items.forEach((it, n) => {
    const e = (cls, no, text, args, target) => { throw err(cls, no, text, args, `to_MaterialDocumentItem(${n + 1})/${target}`); };
    const bwart = String(it.GoodsMovementType || '');
    const t = MVT[bwart];
    if (!t) { e('M7', '091', 'Movement type &1 is not defined', [bwart || "' '"], 'GoodsMovementType'); }
    if (t.internal && !opts.internal) { e('M7', '128', 'Movement type &1 is not allowed with goods movement code &2', [bwart, code], 'GoodsMovementType'); }
    if (!opts.internal && !t.codes.includes(code)) { e('M7', '128', 'Movement type &1 is not allowed with goods movement code &2', [bwart, code], 'GoodsMovementType'); }
    const m = alpha(it.Material);
    const prod = productOf(S, m);
    if (!m || !prod) { e('M3', '305', 'The material &1 does not exist or is not activated', [m || "' '"], 'Material'); }
    if (prod.IsMarkedForDeletion) { e('M3', '347', 'Material &1 is flagged for deletion', [m], 'Material'); }
    const plant = it.Plant || PLANT;
    if (plant !== PLANT) { e('M7', '053', 'Plant &1 does not exist', [plant], 'Plant'); }
    if (!S.productPlants.some(p => p.Product === m && p.Plant === plant)) { e('M7', '052', 'Material &1 is not maintained in plant &2', [m, plant], 'Plant'); }
    const sloc = it.StorageLocation || '';
    if (!sloc) { e('M7', '018', 'Enter storage location', [], 'StorageLocation'); }
    if (!SLOCS.has(sloc)) { e('M7', '054', 'Storage location &1 &2 does not exist', [plant, sloc], 'StorageLocation'); }
    const qty = Number(it.QuantityInEntryUnit ?? it.QuantityInBaseUnit ?? 0);
    if (!(qty > 0)) { e('M7', '076', 'Enter a quantity', [], 'QuantityInEntryUnit'); }
    if (it.EntryUnit && it.EntryUnit !== prod.BaseUnit) { e('M7', '022', 'Unit &1 is not defined for material &2', [it.EntryUnit, m], 'EntryUnit'); }
    if (t.kostl && !it.CostCenter) { e('KI', '235', 'Account &1 requires an assignment to a CO object', [bwart], 'CostCenter'); }
    let order = null, comp = null, to = null;
    if (t.order === 'gi' || (t.order === 'gr' && (code === '02' || it.ManufacturingOrder))) {
      if (!it.ManufacturingOrder) { e('M7', '102', 'Enter an order for movement type &1', [bwart], 'ManufacturingOrder'); }
      if (t.order === 'gr' && it.GoodsMovementRefDocType !== 'F') { e('M7', '146', 'Movement indicator F is required for a goods receipt for order', [], 'GoodsMovementRefDocType'); }
      order = orderOf(S, it.ManufacturingOrder);
      if (!order) { e('C6', '003', 'Order &1 does not exist', [alpha(it.ManufacturingOrder)], 'ManufacturingOrder'); }
      for (const bad of ['CRTD', 'TECO', 'CLSD', 'DLFL']) {
        if (order._status.includes(bad) && !(bad === 'TECO' && t.shkzg === 'S' && t.order === 'gi')) { e('BS', '013', 'System status &1 is active (ORD &2)', [bad, order.ManufacturingOrder], 'ManufacturingOrder'); }
      }
      if (order.ProductionPlant !== plant) { e('M7', '107', 'Order &1 belongs to plant &2', [order.ManufacturingOrder, order.ProductionPlant], 'Plant'); }
      if (t.order === 'gr' && order.Material !== m) { e('M7', '108', 'Material &1 is not the material of order &2', [m, order.ManufacturingOrder], 'Material'); }
      const item = S.orderItems.find(i => i.ManufacturingOrder === order.ManufacturingOrder);
      if (bwart === '102' && item.MfgOrderItemGoodsReceiptQty < qty) { e('M7', '141', 'Quantity &1 exceeds the quantity received for order &2', [qty, order.ManufacturingOrder], 'QuantityInEntryUnit'); }
      if (t.order === 'gi') {
        comp = it.Reservation
          ? S.components.find(c => c.Reservation === pad(it.Reservation, 10) && c.ReservationItem === pad(it.ReservationItem || '', 4))
          : S.components.find(c => c.ManufacturingOrder === order.ManufacturingOrder && c.Material === m);
        if (it.Reservation && !comp) { e('M7', '120', 'Reservation &1 &2 does not exist', [it.Reservation, it.ReservationItem || ''], 'Reservation'); }
        if (comp && comp.Material !== m) { e('M7', '121', 'Material &1 does not match reservation &2', [m, comp.Reservation], 'Material'); }
      }
    }
    if (t.transfer) {
      to = it.IssuingOrReceivingStorageLoc || '';
      if (!to) { e('M7', '018', 'Enter receiving storage location', [], 'IssuingOrReceivingStorageLoc'); }
      if (!SLOCS.has(to)) { e('M7', '054', 'Storage location &1 &2 does not exist', [plant, to], 'IssuingOrReceivingStorageLoc'); }
      if (to === sloc) { e('M7', '070', 'Issuing and receiving storage locations are the same', [], 'IssuingOrReceivingStorageLoc'); }
    }
    /* legs: [storage location, signed quantity] */
    const sign = t.shkzg === 'S' ? 1 : -1;
    const legs = t.transfer ? [[sloc, sign * qty], [to, -sign * qty]] : [[sloc, sign * qty]];
    for (const [l, d] of legs) {
      if (l === EWM_SLOC && d < 0 && !opts.internal) {
        e('ZSIM_EWM', '010', 'Storage location &1 &2 is managed in EWM warehouse &3; remove the stock with a warehouse task or an outbound delivery', [plant, l, WAREHOUSE], 'StorageLocation');
      }
      const k = `${m}|${plant}|${l}`;
      delta.set(k, r3((delta.get(k) || 0) + d));
    }
    lines.push({ it, bwart, t, m, prod, plant, sloc, qty, order, comp, to, legs });
  });
  /* stock check, per material and storage location over all items */
  for (const [k, d] of delta) {
    if (d >= 0) { continue; }
    const [m, plant, l] = k.split('|');
    const have = stockOf(S, m, plant, l)?.MatlWrhsStkQtyInMatlBaseUnit || 0;
    if (have + d < -1e-9) {
      const i = lines.findIndex(L => L.m === m && L.legs.some(([x, q]) => x === l && q < 0));
      throw err('M7', '021', 'Deficit of SL Unrestricted-use &1 &2 : &3 &4 &5', [r3(-(have + d)), productOf(S, m).BaseUnit, m, plant, l], `to_MaterialDocumentItem(${i + 1})/QuantityInEntryUnit`);
    }
  }

  /* post */
  const now = ctx.now;
  const postDate = head.PostingDate ?? todayMs(now);
  const year = String(new Date(postDate).getUTCFullYear());
  const doc = String(S.seq.matDoc++);
  const header = touch({
    MaterialDocumentYear: year, MaterialDocument: doc, InventoryTransactionType: VGART[lines[0].bwart] || 'WA', DocumentDate: head.DocumentDate ?? postDate, PostingDate: postDate,
    CreationDate: todayMs(now), CreationTime: nowTime(now), CreatedByUser: ctx.user, MaterialDocumentHeaderText: head.MaterialDocumentHeaderText || '',
    ReferenceDocument: head.ReferenceDocument || '', GoodsMovementCode: code || '03', VersionForPrintingSlip: head.VersionForPrintingSlip || '', ManualPrintIsTriggered: '', CtrlPostgForExtWhseMgmtSyst: ''
  }, now);
  S.matDocs.push(header);
  const out = [];
  let zeile = 0;
  for (const L of lines) {
    L.legs.forEach(([l, d], legNo) => {
      const row = touch({
        MaterialDocumentYear: year, MaterialDocument: doc, MaterialDocumentItem: pad(++zeile, 4), Material: L.m, Plant: L.plant, StorageLocation: l, Batch: L.it.Batch || '',
        GoodsMovementType: L.bwart, InventoryStockType: '01', ManufacturingOrder: L.order ? L.order.ManufacturingOrder : '', ManufacturingOrderItem: L.order && L.t.order === 'gr' ? '0001' : '',
        GoodsMovementRefDocType: L.it.GoodsMovementRefDocType || '', CostCenter: L.it.CostCenter || '', SalesOrder: L.it.SalesOrder || '', SalesOrderItem: L.it.SalesOrderItem || '',
        Delivery: L.it.Delivery || '', DeliveryItem: L.it.DeliveryItem || '', MaterialBaseUnit: L.prod.BaseUnit, MaterialBaseUnitISOCode: isoUnit(L.prod.BaseUnit), MaterialBaseUnitSAPCode: L.prod.BaseUnit,
        QuantityInBaseUnit: L.qty, EntryUnit: L.it.EntryUnit || L.prod.BaseUnit, EntryUnitISOCode: isoUnit(L.it.EntryUnit || L.prod.BaseUnit), EntryUnitSAPCode: L.it.EntryUnit || L.prod.BaseUnit,
        QuantityInEntryUnit: L.qty, CompanyCodeCurrency: 'USD', GdsMvtExtAmtInCoCodeCrcy: 0, FiscalYear: year, FiscalYearVariant: 'K4',
        IssuingOrReceivingPlant: L.to ? L.plant : '', IssuingOrReceivingStorageLoc: L.to ? (l === L.sloc ? L.to : L.sloc) : '', IsCompletelyDelivered: !!L.it.IsCompletelyDelivered,
        MaterialDocumentItemText: L.it.MaterialDocumentItemText || '', GoodsRecipientName: L.it.GoodsRecipientName || '', UnloadingPointName: L.it.UnloadingPointName || '',
        Reservation: L.comp ? L.comp.Reservation : '', ReservationItem: L.comp ? L.comp.ReservationItem : '', ReservationIsFinallyIssued: !!L.it.ReservationIsFinallyIssued,
        GoodsMovementIsCancelled: false, ReversedMaterialDocumentYear: L.it.ReversedMaterialDocumentYear || '', ReversedMaterialDocument: L.it.ReversedMaterialDocument || '',
        ReversedMaterialDocumentItem: L.it.ReversedMaterialDocumentItem || '', DebitCreditCode: d >= 0 ? 'S' : 'H', EWMWarehouse: l === EWM_SLOC ? WAREHOUSE : '',
        EWMStorageBin: l === EWM_SLOC ? (L.it._bin || (d > 0 ? 'GR-ZONE' : '')) : '', IsAutomaticallyCreated: legNo > 0 ? 'X' : '', MaterialDocumentLine: pad(zeile, 6),
        MaterialDocumentParentLine: legNo > 0 ? pad(zeile - 1, 6) : '000000', HierarchyNodeLevel: legNo > 0 ? '01' : '00'
      }, now);
      S.matDocItems.push(row);
      out.push(row);
      const s = stockOf(S, L.m, L.plant, l);
      if (s) { s.MatlWrhsStkQtyInMatlBaseUnit = r3(s.MatlWrhsStkQtyInMatlBaseUnit + d); touch(s, now); } else {
        S.stock.push(touch(stockRow(L.m, L.plant, l, d, L.prod.BaseUnit), now));
        if (!S.productSlocs.some(p => p.Product === L.m && p.Plant === L.plant && p.StorageLocation === l)) {
          S.productSlocs.push(touch({ Product: L.m, Plant: L.plant, StorageLocation: l, WarehouseStorageBin: '', IsMarkedForDeletion: false, CreationDate: todayMs(now) }, now));
        }
      }
      /* receipts into the EWM storage location arrive in the GR zone (unless the caller says where: PI, deliveries) */
      if (l === EWM_SLOC && d > 0 && !opts.internal) { addBinStock(S, 'GR-ZONE', L.m, d, L.prod.BaseUnit, ctx); }
    });
    if (L.order) {
      const o = L.order;
      if (L.t.order === 'gr') {
        const item = S.orderItems.find(i => i.ManufacturingOrder === o.ManufacturingOrder);
        const wemng = r3(item.MfgOrderItemGoodsReceiptQty + (L.t.shkzg === 'S' ? L.qty : -L.qty));
        const done = !!L.it.IsCompletelyDelivered || wemng >= item.MfgOrderItemPlannedTotalQty - 1e-9;
        Object.assign(item, { MfgOrderItemGoodsReceiptQty: wemng, IsCompletelyDelivered: done, MfgOrderItemActualDeliveryDate: wemng > 0 ? postDate : null });
        touch(item, now);
        setStatus(o, 'DLV', done);
        setStatus(o, 'PDLV', !done && wemng > 0);
      } else if (L.comp) {
        L.comp.Withdrawn = Math.max(0, r3(L.comp.Withdrawn + (L.t.shkzg === 'H' ? L.qty : -L.qty)));
        if (L.it.ReservationIsFinallyIssued) { L.comp.FinalIssue = true; }
      }
      setStatus(o, 'GMPS', true);
      applyOrderFlags(o);
      o.LastChangeDateTime = stamp14(now);
      touch(o, now);
    }
  }
  return { header, items: out };
}

export function addBinStock(S, bin, product, qty, unit, ctx) {
  let q = S.binStock.find(b => b.StorageBin === bin && b.Product === product);
  if (!q) { q = { Warehouse: WAREHOUSE, StorageBin: bin, Product: product, Quantity: 0, Reserved: 0, Unit: unit }; S.binStock.push(q); }
  q.Quantity = r3(q.Quantity + qty);
  const b = S.bins.find(x => x.StorageBin === bin);
  if (b) {
    if (qty > 0 && !b.EWMStorageBinFirstPutawayDate) { b.EWMStorageBinFirstPutawayDate = todayMs(ctx.now); }
    b.EWMStorageBinLastMvtDateTime = ctx.now; b.EWMStorageBinLastChgDateTime = ctx.now; b.EWMStorageBinLastChangedByUser = ctx.user;
    touch(b, ctx.now);
  }
  S.binStock = S.binStock.filter(x => x.Quantity > 1e-9 || x.Reserved > 1e-9);
  return q;
}
