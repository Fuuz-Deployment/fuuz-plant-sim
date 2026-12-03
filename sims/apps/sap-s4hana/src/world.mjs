/*
 * world.mjs: the simulator's S/4HANA state, in memory, in S/4 shape (rows keyed by their S/4 property names, values
 * canonical as in edm.mjs). Built from the sap-ecc simulator's seeded plant 1000 tables (data/ecc-plant-1000.json,
 * tools/make-seed.mjs), so materials, work centers, production orders, confirmations, material documents and stock
 * are the same story as sap-ecc and sap-odata-mock, then extended with what ECC does not have:
 *
 *   EWM warehouse 1010   manages storage location 0003 (finished goods) of plant 1000: GR zone, high rack, bulk and
 *                        GI zone bins, with the 0003 stock of the finished products spread over the rack bins
 *   outbound deliveries  80000000.. from the sales orders: two delivered (history, matching the 601 documents) and
 *                        two open, waiting to be picked through warehouse tasks
 *
 * Fields that start with "_" are internal (status sets, reservations, picked quantities) and never serialized.
 * Every stored row carries _v (version) and _ts (last change), which make its ETag.
 */
import { alpha, dayMs, ptTime, r3, pad, todayMs, uuid } from './edm.mjs';

export const PLANT = '1000';
export const WAREHOUSE = '1010';
export const EWM_SLOC = '0003';
export const STATUS = {
  CRTD: ['I0001', 'Created'], REL: ['I0002', 'Released'], CNF: ['I0009', 'Confirmed'], PCNF: ['I0010', 'Partially confirmed'],
  DLV: ['I0012', 'Delivered'], PRC: ['I0016', 'Pre-costed'], SETC: ['I0028', 'Settlement rule created'], TECO: ['I0045', 'Technically completed'],
  CLSD: ['I0046', 'Closed'], PDLV: ['I0074', 'Partially delivered'], DLFL: ['I0076', 'Deletion flag'], GMPS: ['I0321', 'Goods movement posted']
};
const BY_ISTAT = Object.fromEntries(Object.entries(STATUS).map(([k, [i]]) => [i, k]));

/* the EWM layout: [storage type, name, bins], and which bins hold which finished product at the start */
export const STORAGE_TYPES = {
  9010: { name: 'GR zone', role: 'gr' }, '0010': { name: 'High rack storage', role: 'stock' }, '0020': { name: 'Bulk storage', role: 'stock' }, 9020: { name: 'GI zone', role: 'gi' }
};
const BINS = [
  ['9010', 'GR-ZONE'],
  ...['01', '02'].flatMap(a => ['01', '02'].flatMap(s => ['A', 'B'].map(l => ['0010', `0010-${a}-${s}-${l}`]))),
  ['0020', 'BULK-01'], ['0020', 'BULK-02'],
  ['9020', 'GI-ZONE']
];
const HOME = { 100001: ['0010-01-01-A', '0010-01-01-B', 'BULK-01'], 100002: ['0010-01-02-A', '0010-01-02-B', 'BULK-02'] };
export const BLOCKED_BIN = '0010-02-02-B';

export function touch(row, now = Date.now()) { row._v = (row._v || 0) + 1; row._ts = now; return row; }
export const etagOf = row => `W/"'${row._ts || 0}.${row._v || 0}'"`;

export function buildWorld(seed, { now = Date.now() } = {}) {
  const t = seed.tables;
  const S = {
    sid: '', seededAt: seed.seededAt,
    seq: {}, mat: {},
    products: [], productPlants: [], productSlocs: [], stock: [], workCenters: [],
    orders: [], orderItems: [], operations: [], components: [], confirmations: [],
    matDocs: [], matDocItems: [],
    warehouses: [], bins: [], binStock: [], whOrders: [], whTasks: [], piItems: [], piCounts: [],
    deliveries: [], deliveryItems: []
  };
  const add = (list, row) => { list.push(touch(row, now)); return row; };
  const text = new Map(t.MAKT.filter(r => r.SPRAS === 'E').map(r => [r.MATNR, r.MAKTX]));
  const mara = new Map(t.MARA.map(r => [r.MATNR, r]));
  const arbpl = new Map(t.CRHD.map(r => [r.OBJID, r.ARBPL]));
  const kna1 = new Map(t.KNA1.map(r => [r.KUNNR, r]));

  /* products */
  for (const m of t.MARA) {
    const p = alpha(m.MATNR);
    S.mat[p] = { text: text.get(m.MATNR) || '', unit: m.MEINS, type: m.MTART, group: m.MATKL, net: m.NTGEW, gross: m.BRGEW, weightUnit: m.GEWEI };
    add(S.products, {
      Product: p, ProductType: m.MTART, ProductGroup: m.MATKL, BaseUnit: m.MEINS, GrossWeight: m.BRGEW, NetWeight: m.NTGEW, WeightUnit: m.GEWEI,
      ProductOldID: m.BISMT, IndustrySector: m.MBRSH, CreationDate: dayMs(m.ERSDA), CreatedByUser: m.ERNAM, LastChangeDate: dayMs(m.LAEDA),
      LastChangedByUser: m.AENAM, IsMarkedForDeletion: m.LVORM === 'X', ItemCategoryGroup: m.MTART === 'FERT' ? 'NORM' : '', Division: '00',
      IsBatchManagementRequired: false, WarehouseProductGroup: m.MTART === 'FERT' ? 'FG' : ''
    });
  }
  for (const c of t.MARC) {
    add(S.productPlants, {
      Product: alpha(c.MATNR), Plant: c.WERKS, PurchasingGroup: c.EKGRP, MRPType: c.DISMM, MRPResponsible: c.DISPO, ProcurementType: c.BESKZ,
      GoodsReceiptDuration: c.WEBAZ, ProductionInvtryManagedLoc: c.LGPRO, BaseUnit: mara.get(c.MATNR)?.MEINS || '', IsMarkedForDeletion: c.LVORM === 'X',
      AvailabilityCheckType: '02', ProfitCenter: 'YB110', IsBatchManagementRequired: false, IsNegativeStockAllowed: false
    });
  }
  for (const d of t.MARD) {
    add(S.productSlocs, { Product: alpha(d.MATNR), Plant: d.WERKS, StorageLocation: d.LGORT, WarehouseStorageBin: d.LGPBE || '', IsMarkedForDeletion: d.LVORM === 'X', CreationDate: dayMs(mara.get(d.MATNR)?.ERSDA) });
    add(S.stock, stockRow(alpha(d.MATNR), d.WERKS, d.LGORT, d.LABST, mara.get(d.MATNR)?.MEINS || 'EA'));
  }

  /* work centers */
  const crtx = new Map(t.CRTX.map(r => [r.OBJID, r.KTEXT]));
  for (const w of t.CRHD) {
    add(S.workCenters, {
      WorkCenterInternalID: w.OBJID, WorkCenterTypeCode: 'A', WorkCenter: w.ARBPL, WorkCenterDesc: crtx.get(w.OBJID) || '', Plant: w.WERKS,
      WorkCenterCategoryCode: w.VERWE, WorkCenterResponsible: w.VERAN, WorkCenterUsage: w.PLANV, OperationControlProfile: w.STEUS,
      WorkCenterIsToBeDeleted: w.LVORM === 'X', MatlCompIsMarkedForBackflush: false, ValidityStartDate: Date.UTC(2020, 0, 1), ValidityEndDate: Date.UTC(9999, 11, 31),
      WorkCenterStandardWorkQtyUnit1: 'MIN', WorkCenterStandardWorkQtyUnit2: 'MIN', WorkCenterStandardWorkQtyUnit3: 'MIN', StandardWorkFormulaParamGroup: 'SAP1',
      WorkCenterLastChangeDateTime: now
    });
  }

  /* production orders */
  const jest = new Map();
  for (const j of t.JEST) { if (j.INACT !== 'X' && BY_ISTAT[j.STAT]) { (jest.get(j.OBJNR) || jest.set(j.OBJNR, []).get(j.OBJNR)).push(BY_ISTAT[j.STAT]); } }
  const afko = new Map(t.AFKO.map(r => [r.AUFNR, r]));
  const afpo = new Map(t.AFPO.map(r => [r.AUFNR, r]));
  const vbak = new Map(t.VBAK.map(r => [r.VBELN, r]));
  for (const a of t.AUFK) {
    const k = afko.get(a.AUFNR), p = afpo.get(a.AUFNR);
    const so = p.KDAUF ? vbak.get(p.KDAUF) : null;
    const o = add(S.orders, {
      ManufacturingOrder: alpha(a.AUFNR), ManufacturingOrderCategory: a.AUTYP, ManufacturingOrderType: a.AUART, ManufacturingOrderImportance: k.APRIO,
      MfgOrderCreationDate: dayMs(a.ERDAT), MfgOrderCreationTime: 'PT09H00M00S', LastChangeDateTime: (a.AEDAT && !/^0+$/.test(a.AEDAT) ? a.AEDAT : a.ERDAT) + '120000',
      Material: alpha(k.PLNBEZ), StorageLocation: p.LGORT, ProductionPlant: a.WERKS, Plant: a.WERKS, MRPArea: a.WERKS, MRPController: k.DISPO,
      ProductionSupervisor: k.FEVOR, SalesOrder: p.KDAUF ? alpha(p.KDAUF) : '', SalesOrderItem: p.KDAUF ? p.KDPOS : '', OrderInternalBillOfOperations: k.AUFPL,
      CompanyCode: '1000', BasicSchedulingType: '1',
      MfgOrderPlannedStartDate: dayMs(k.GSTRP), MfgOrderPlannedStartTime: ptTime(k.GSUZP), MfgOrderPlannedEndDate: dayMs(k.GLTRP), MfgOrderPlannedEndTime: ptTime(k.GLUZP),
      MfgOrderScheduledStartDate: dayMs(k.GSTRS), MfgOrderScheduledStartTime: ptTime(k.GSUZS), MfgOrderScheduledEndDate: dayMs(k.GLTRS), MfgOrderScheduledEndTime: ptTime(k.GLUZS),
      MfgOrderActualReleaseDate: dayMs(k.FTRMI), ProductionUnit: k.GMEIN, ProductionUnitISOCode: isoUnit(k.GMEIN), ProductionUnitSAPCode: k.GMEIN,
      TotalQuantity: k.GAMNG, MfgOrderPlannedScrapQty: k.GASMG, MfgOrderConfirmedYieldQty: k.IGMNG,
      CustomerName: so ? (kna1.get(so.KUNNR)?.NAME1 || '') : '',
      _status: jest.get(a.OBJNR) || ['CRTD'], _rsnum: k.RSNUM
    });
    applyOrderFlags(o);
    add(S.orderItems, {
      ManufacturingOrder: o.ManufacturingOrder, ManufacturingOrderItem: p.POSNR, ManufacturingOrderCategory: a.AUTYP, ManufacturingOrderType: a.AUART,
      IsCompletelyDelivered: p.ELIKZ === 'X', Material: alpha(p.MATNR), ProductionPlant: p.DWERK, Plant: p.DWERK, MRPArea: p.DWERK, StorageLocation: p.LGORT,
      MfgOrderItemPlndDeliveryDate: dayMs(p.DGLTP), MfgOrderItemActualDeliveryDate: dayMs(p.LTRMI), ProductionUnit: p.MEINS, ProductionUnitISOCode: isoUnit(p.MEINS),
      ProductionUnitSAPCode: p.MEINS, MfgOrderItemPlannedTotalQty: p.PSMNG, MfgOrderItemPlannedScrapQty: p.PSAMG, MfgOrderItemGoodsReceiptQty: p.WEMNG,
      MfgOrderItemActualDeviationQty: 0, MaterialGoodsReceiptDuration: 1
    });
  }
  const afvv = new Map(t.AFVV.map(r => [r.AUFPL + r.APLZL, r]));
  for (const c of t.AFVC) {
    const v = afvv.get(c.AUFPL + c.APLZL);
    const o = S.orders.find(x => x.ManufacturingOrder === alpha(c.AUFNR));
    const op = add(S.operations, {
      OrderInternalBillOfOperations: c.AUFPL, OrderIntBillOfOperationsItem: c.APLZL, ManufacturingOrder: o.ManufacturingOrder, ManufacturingOrderSequence: '0',
      MfgOrderSequenceText: 'Standard sequence', ManufacturingOrderOperation: c.VORNR, ManufacturingOrderSubOperation: '', ManufacturingOrderCategory: o.ManufacturingOrderCategory,
      ManufacturingOrderType: o.ManufacturingOrderType, MfgOrderOperationText: c.LTXA1, ProductionPlant: c.WERKS, WorkCenterInternalID: c.ARBID, WorkCenterTypeCode: 'A',
      WorkCenter: arbpl.get(c.ARBID) || '', OperationControlProfile: c.STEUS,
      OpErlstSchedldExecStrtDte: dayMs(v.FSAVD), OpErlstSchedldExecStrtTme: 'PT07H00M00S', OpErlstSchedldExecEndDte: dayMs(v.FSEDD), OpErlstSchedldExecEndTme: 'PT15H30M00S',
      OpActualExecutionStartDate: dayMs(v.ISDD), OpActualExecutionStartTime: v.ISDD && !/^0+$/.test(v.ISDD) ? 'PT07H00M00S' : 'PT00H00M00S',
      OpActualExecutionEndDate: dayMs(v.IEDD), OpActualExecutionEndTime: v.IEDD && !/^0+$/.test(v.IEDD) ? 'PT15H30M00S' : 'PT00H00M00S',
      OperationUnit: v.MEINH, OperationUnitISOCode: isoUnit(v.MEINH), OperationUnitSAPCode: v.MEINH, OpPlannedTotalQuantity: v.MGVRG, OpTotalConfirmedYieldQty: v.LMNGA,
      WorkCenterStandardWorkQtyUnit1: v.VGE01, WorkCenterStandardWorkQty1: v.VGW01, WorkCenterStandardWorkQtyUnit2: v.VGE02, WorkCenterStandardWorkQty2: v.VGW02,
      WorkCenterStandardWorkQtyUnit3: v.VGE03, WorkCenterStandardWorkQty3: v.VGW03, LastChangeDateTime: o.LastChangeDateTime,
      _status: jest.get(c.OBJNR) || ['CRTD'], _scrap: v.XMNGA, _rework: v.RMNGA, _group: c.RUECK, _counter: +c.RMZHL, _bmsch: v.BMSCH
    });
    applyOperationFlags(op);
  }
  for (const r of t.RESB) {
    S.components.push({ Reservation: r.RSNUM, ReservationItem: r.RSPOS, ManufacturingOrder: alpha(r.AUFNR), Material: alpha(r.MATNR), Plant: r.WERKS, StorageLocation: r.LGORT,
      OrderIntBillOfOperationsItem: r.APLZL, Required: r.BDMNG, Withdrawn: r.ENMNG, Unit: r.MEINS, Backflush: r.RGEKZ === 'X', FinalIssue: r.KZEAR === 'X' });
  }

  /* confirmations */
  for (const f of t.AFRU) {
    const o = S.orders.find(x => x.ManufacturingOrder === alpha(f.AUFNR));
    add(S.confirmations, {
      ConfirmationGroup: f.RUECK, ConfirmationCount: f.RMZHL, OrderID: o.ManufacturingOrder, Sequence: '0', OrderOperation: f.VORNR, OrderSuboperation: '',
      OrderType: o.ManufacturingOrderType, OrderOperationInternalID: f.APLZL, ConfirmationText: f.LTXA1, Language: 'EN', Material: o.Material,
      OrderPlannedTotalQty: o.TotalQuantity, ProductionUnit: o.ProductionUnit, FinalConfirmationType: f.AUERU === 'X' ? '1' : '', IsFinalConfirmation: f.AUERU === 'X',
      OpenReservationsIsCleared: f.AUSOR === 'X', IsReversed: false, IsReversal: f.STOKZ === 'X', APIConfHasNoGoodsMovements: !f.WABLNR,
      ConfirmationEntryDate: dayMs(f.ERSDA), ConfirmationEntryTime: ptTime(f.ERZET), EnteredByUser: f.ERNAM, LastChangeDate: dayMs(f.ERSDA), LastChangedByUser: f.ERNAM,
      Plant: f.WERKS, WorkCenterTypeCode: 'A', WorkCenter: arbpl.get(f.ARBID) || '', PostingDate: dayMs(f.BUDAT),
      ConfirmedExecutionStartDate: dayMs(f.ISDD), ConfirmedExecutionStartTime: ptTime(f.ISDZ), ConfirmedExecutionEndDate: dayMs(f.IEDD), ConfirmedExecutionEndTime: ptTime(f.IEDZ),
      ConfirmationUnit: f.MEINH, ConfirmationUnitISOCode: isoUnit(f.MEINH), ConfirmationUnitSAPCode: f.MEINH,
      ConfirmationYieldQuantity: f.LMNGA, ConfirmationScrapQuantity: f.XMNGA, ConfirmationReworkQuantity: f.RMNGA, VarianceReasonCode: f.GRUND,
      OpWorkQuantityUnit1: f.ILE01, OpConfirmedWorkQuantity1: f.ISM01, OpWorkQuantityUnit2: f.ILE02, OpConfirmedWorkQuantity2: f.ISM02, OpWorkQuantityUnit3: f.ILE03, OpConfirmedWorkQuantity3: f.ISM03,
      _matDoc: f.WABLNR ? { year: f.MJAHR, doc: f.WABLNR } : null, _reverses: f.STOKZ === 'X' ? f.STZHL : ''
    });
  }
  for (const c of S.confirmations) { if (c.IsReversal) { const o = S.confirmations.find(x => x.ConfirmationGroup === c.ConfirmationGroup && x.ConfirmationCount === c._reverses); if (o) { o.IsReversed = true; } } }

  /* deliveries come before the material documents, so the 601 items can point at them */
  let dlv = 80000000;
  const vbap = t.VBAP;
  const deliveredBy = new Map();
  for (const m of t.MSEG.filter(x => x.BWART === '601' && x.KDAUF)) {
    const head = t.MKPF.find(h => h.MBLNR === m.MBLNR && h.MJAHR === m.MJAHR);
    const item = vbap.find(i => i.VBELN === m.KDAUF && i.POSNR === m.KDPOS);
    const so = vbak.get(m.KDAUF);
    const no = String(dlv++);
    deliveryRows(S, add, { no, so, items: [{ item, qty: m.MENGE }], kna1, created: head.BUDAT, gi: head.BUDAT, done: true, now });
    deliveredBy.set(m.MBLNR + m.ZEILE, { no, item: '000010' });
  }
  /* open deliveries: what is left of a partly delivered order, and the newest order's two items */
  const openLeft = vbap.filter(i => i.VBELN === t.VBUK.find(u => u.LFSTK === 'B')?.VBELN && !t.MSEG.some(m => m.BWART === '601' && m.KDAUF === i.VBELN && m.KDPOS === i.POSNR));
  const newest = [...t.VBAK].sort((a, b) => (a.ERDAT < b.ERDAT ? 1 : -1))[0];
  for (const [items, so] of [[openLeft, openLeft[0] && vbak.get(openLeft[0].VBELN)], [vbap.filter(i => i.VBELN === newest.VBELN), newest]]) {
    if (!items.length || !so) { continue; }
    deliveryRows(S, add, { no: String(dlv++), so, items: items.map(item => ({ item, qty: item.KWMENG })), kna1, created: ymd(todayMs(now)), done: false, now });
  }

  /* material documents */
  for (const h of t.MKPF) {
    const items = t.MSEG.filter(m => m.MBLNR === h.MBLNR && m.MJAHR === h.MJAHR);
    const first = items[0];
    add(S.matDocs, {
      MaterialDocumentYear: h.MJAHR, MaterialDocument: h.MBLNR, InventoryTransactionType: h.VGART, DocumentDate: dayMs(h.BLDAT), PostingDate: dayMs(h.BUDAT),
      CreationDate: dayMs(h.CPUDT), CreationTime: ptTime(h.CPUTM), CreatedByUser: h.USNAM, MaterialDocumentHeaderText: h.BKTXT, ReferenceDocument: h.XBLNR,
      GoodsMovementCode: gmCode(first?.BWART, first?.KZBEW), VersionForPrintingSlip: '', ManualPrintIsTriggered: '', CtrlPostgForExtWhseMgmtSyst: ''
    });
    for (const m of items) {
      const d = deliveredBy.get(m.MBLNR + m.ZEILE);
      add(S.matDocItems, {
        MaterialDocumentYear: m.MJAHR, MaterialDocument: m.MBLNR, MaterialDocumentItem: m.ZEILE, Material: alpha(m.MATNR), Plant: m.WERKS, StorageLocation: m.LGORT,
        Batch: m.CHARG, GoodsMovementType: m.BWART, InventoryStockType: '01', ManufacturingOrder: m.AUFNR ? alpha(m.AUFNR) : '',
        ManufacturingOrderItem: m.AUFNR && /^10[12]$/.test(m.BWART) ? '0001' : '', GoodsMovementRefDocType: m.KZBEW, CostCenter: m.KOSTL,
        SalesOrder: m.KDAUF ? alpha(m.KDAUF) : '', SalesOrderItem: m.KDAUF ? m.KDPOS : '', Delivery: d ? d.no : '', DeliveryItem: d ? d.item : '',
        MaterialBaseUnit: m.MEINS, MaterialBaseUnitISOCode: isoUnit(m.MEINS), MaterialBaseUnitSAPCode: m.MEINS, QuantityInBaseUnit: m.MENGE,
        EntryUnit: m.ERFME, EntryUnitISOCode: isoUnit(m.ERFME), EntryUnitSAPCode: m.ERFME, QuantityInEntryUnit: m.ERFMG,
        CompanyCodeCurrency: m.WAERS, GdsMvtExtAmtInCoCodeCrcy: m.DMBTR, FiscalYear: m.MJAHR, FiscalYearVariant: 'K4',
        IssuingOrReceivingPlant: m.UMWRK, IssuingOrReceivingStorageLoc: m.UMLGO, IsCompletelyDelivered: m.ELIKZ === 'X', MaterialDocumentItemText: m.SGTXT,
        Reservation: /^0*$/.test(m.RSNUM || '') ? '' : m.RSNUM, ReservationItem: /^0*$/.test(m.RSPOS || '') ? '' : m.RSPOS, GoodsMovementIsCancelled: false,
        ReversedMaterialDocumentYear: m.SMBLN ? m.SJAHR : '', ReversedMaterialDocument: m.SMBLN || '', ReversedMaterialDocumentItem: m.SMBLN ? m.SMBLP : '',
        DebitCreditCode: m.SHKZG, EWMWarehouse: m.LGORT === EWM_SLOC ? WAREHOUSE : '', IsAutomaticallyCreated: ''
      });
    }
  }
  for (const i of S.matDocItems) {
    if (i.ReversedMaterialDocument) { for (const o of S.matDocItems) { if (o.MaterialDocument === i.ReversedMaterialDocument && o.MaterialDocumentYear === i.ReversedMaterialDocumentYear) { o.GoodsMovementIsCancelled = true; } } }
  }
  const last = t.MKPF.map(h => +h.MBLNR).sort((a, b) => b - a)[0] || 4899999999;
  S.seq.matDoc = last + 1;
  S.seq.delivery = dlv;

  /* EWM warehouse 1010 */
  add(S.warehouses, { Warehouse: WAREHOUSE });
  for (const [type, bin] of BINS) {
    const [, a, s, l] = /^0010-(\d+)-(\d+)-(\w)$/.exec(bin) || [];
    add(S.bins, {
      Warehouse: WAREHOUSE, StorageBin: bin, StorageType: type, StorageBinIsBlockedForRemoval: false, StorageBinIsBlockedForPutaway: bin === BLOCKED_BIN,
      StorageBinIsBlockedDueToPInv: false, StorageBinFreeDefinedAisleText: a || '', StorageBinFreeDefinedStackText: s || '', StorageBinFreeDefinedLevelText: l || '',
      WeightUnit: 'KG', LoadCapacityOfStorageBin: type === '0010' ? 1000 : 5000, VolumeUnit: 'M3', StorageBinMaxVolume: type === '0010' ? 2 : 20,
      StorageBinRowPositionInWhse: 0, StorageBinStackPositionInWhse: 0, StorageBinLevelPositionInWhse: 0, EWMStorageBinFixedBinType: '', EWMStorBinMaxNmbrOfHndlgUnits: '000000',
      PhysicalInventoryDocNumber: '', PhysicalInventoryItemNumber: '', EWMPhysicalInventoryType: '', EWMStorageBinLastChangedByUser: 'EWM_INIT',
      EWMStorageBinLastChgDateTime: now, EWMStorageBinLastWarehouseTask: '', EWMStorageBinFirstPutawayDate: null, EWMStorageBinLastMvtDateTime: null
    });
  }
  for (const s of S.stock.filter(x => x.StorageLocation === EWM_SLOC && x.MatlWrhsStkQtyInMatlBaseUnit > 0)) {
    const home = HOME[s.Material] || ['BULK-01'];
    let left = s.MatlWrhsStkQtyInMatlBaseUnit;
    home.forEach((bin, i) => {
      const q = i === home.length - 1 ? left : Math.min(100, left);
      if (q > 0) {
        S.binStock.push({ Warehouse: WAREHOUSE, StorageBin: bin, Product: s.Material, Quantity: q, Reserved: 0, Unit: s.MaterialBaseUnit });
        const b = S.bins.find(x => x.StorageBin === bin);
        b.EWMStorageBinFirstPutawayDate = todayMs(now) - 30 * 864e5; b.EWMStorageBinLastMvtDateTime = now - 7 * 864e5;
      }
      left = r3(left - q);
    });
  }
  S.seq.whTask = 100000000001;
  S.seq.whOrder = 2000000001;
  S.seq.piDoc = 300000000001;
  return S;
}

export const stockRow = (material, plant, sloc, qty, unit) => ({
  Material: material, Plant: plant, StorageLocation: sloc, Batch: '', Supplier: '', Customer: '', WBSElementInternalID: '', SDDocument: '', SDDocumentItem: '',
  InventorySpecialStockType: '', InventoryStockType: '01', MaterialBaseUnit: unit, MatlWrhsStkQtyInMatlBaseUnit: qty
});

function deliveryRows(S, add, { no, so, items, created, gi, done }) {
  const cust = alpha(so.KUNNR);
  let net = 0, gross = 0;
  items.forEach(({ item, qty }, i) => {
    const m = S.mat[alpha(item.MATNR)];
    net += (m?.net || 0) * qty; gross += (m?.gross || 0) * qty;
    add(S.deliveryItems, {
      DeliveryDocument: no, DeliveryDocumentItem: pad((i + 1) * 10, 6), DeliveryDocumentItemCategory: 'TAN', SalesDocumentItemType: '', DeliveryDocumentItemText: item.ARKTX,
      Material: alpha(item.MATNR), MaterialGroup: m?.group || '', Plant: item.WERKS, StorageLocation: item.LGORT, ActualDeliveryQuantity: qty, DeliveryQuantityUnit: item.VRKME,
      BaseUnit: item.VRKME, ActualDeliveredQtyInBaseUnit: qty, OriginalDeliveryQuantity: qty, DeliveryToBaseQuantityDnmntr: 1, DeliveryToBaseQuantityNmrtr: 1,
      ReferenceSDDocument: alpha(item.VBELN), ReferenceSDDocumentItem: item.POSNR, ReferenceSDDocumentCategory: 'C', DistributionChannel: so.VTWEG, Division: so.SPART,
      ItemGrossWeight: r3((m?.gross || 0) * qty), ItemNetWeight: r3((m?.net || 0) * qty), ItemWeightUnit: m?.weightUnit || 'KG', GoodsMovementType: '601',
      PickingControl: '', PickingStatus: done ? 'C' : 'A', PickingConfirmationStatus: done ? 'C' : 'A', GoodsMovementStatus: done ? 'C' : 'A', WarehouseActivityStatus: done ? 'C' : 'A',
      SDProcessStatus: done ? 'C' : 'A', IsCompletelyDelivered: done, ItemIsBillingRelevant: 'A', PartialDeliveryIsAllowed: '', StockType: '', InventorySpecialStockType: '',
      CreationDate: dayMs(created), CreationTime: 'PT10H15M00S', CreatedByUser: 'SHIP03', LastChangeDate: dayMs(gi || created),
      _picked: done ? qty : 0
    });
  });
  add(S.deliveries, {
    DeliveryDocument: no, DeliveryDocumentType: 'LF', SDDocumentCategory: 'J', SalesOrganization: so.VKORG, ShippingPoint: '1000', ShippingCondition: '01',
    SoldToParty: cust, ShipToParty: cust, CreationDate: dayMs(created), CreationTime: 'PT10H15M00S', CreatedByUser: 'SHIP03', DocumentDate: dayMs(created),
    DeliveryDate: dayMs(so.VDATU), PlannedGoodsIssueDate: dayMs(so.VDATU) - 864e5, PickingDate: dayMs(so.VDATU) - 2 * 864e5, LoadingDate: dayMs(so.VDATU) - 864e5,
    TransportationPlanningDate: dayMs(so.VDATU) - 2 * 864e5, ActualGoodsMovementDate: done ? dayMs(gi) : null, ActualGoodsMovementTime: done ? 'PT14H00M00S' : 'PT00H00M00S',
    OverallPickingStatus: done ? 'C' : 'A', OverallPickingConfStatus: done ? 'C' : 'A', OverallGoodsMovementStatus: done ? 'C' : 'A', OverallWarehouseActivityStatus: done ? 'C' : 'A',
    OverallSDProcessStatus: done ? 'C' : 'A', OverallDelivConfStatus: '', OverallPackingStatus: '', TotalBlockStatus: '', TotalCreditCheckStatus: '',
    HeaderGrossWeight: r3(gross), HeaderNetWeight: r3(net), HeaderWeightUnit: 'KG', TransactionCurrency: so.WAERK, LastChangeDate: dayMs(gi || created), LastChangedByUser: 'SHIP03',
    Warehouse: '', IsDeliveryForSingleWarehouse: 'X'
  });
}

const ymd = ms => new Date(ms).toISOString().slice(0, 10).replace(/-/g, '');
export const isoUnit = u => ({ EA: 'EA', KG: 'KGM', MIN: 'MIN', H: 'HUR', PC: 'H87' }[u] || u);
export function gmCode(bwart, kzbew) {
  if (/^10[12]$/.test(bwart)) { return kzbew === 'F' ? '02' : '01'; }
  if (/^(26[12]|20[12]|55[12]|60[12])$/.test(bwart)) { return '03'; }
  if (/^31[12]$/.test(bwart)) { return '04'; }
  if (/^(50[12]|56[12]|70[12]|71[12])$/.test(bwart)) { return '05'; }
  return '03';
}

/* the S/4 OrderIs… flags from the system status set */
export function applyOrderFlags(o) {
  const s = new Set(o._status);
  const f = c => (s.has(c) ? 'X' : '');
  Object.assign(o, {
    OrderIsCreated: f('CRTD'), OrderIsReleased: f('REL'), OrderIsPrinted: '', OrderIsConfirmed: f('CNF'), OrderIsPartiallyConfirmed: f('PCNF'), OrderIsDelivered: f('DLV'),
    OrderIsDeleted: '', OrderIsPreCosted: f('PRC'), SettlementRuleIsCreated: f('SETC'), OrderIsPartiallyReleased: '', OrderIsLocked: '', OrderIsTechnicallyCompleted: f('TECO'),
    OrderIsClosed: f('CLSD'), OrderIsPartiallyDelivered: f('PDLV'), OrderIsMarkedForDeletion: f('DLFL'), SettlementRuleIsCrtedManually: '', OrderIsScheduled: 'X',
    OrderHasGeneratedOperations: '', OrderIsToBeHandledInBatches: '', MaterialAvailyIsNotChecked: ''
  });
}
export function applyOperationFlags(op) {
  const s = new Set(op._status);
  const f = c => (s.has(c) ? 'X' : '');
  Object.assign(op, {
    OperationIsCreated: f('CRTD'), OperationIsReleased: f('REL'), OperationIsPrinted: '', OperationIsConfirmed: f('CNF'), OperationIsPartiallyConfirmed: f('PCNF'),
    OperationIsDeleted: '', OperationIsTechlyCompleted: f('TECO'), OperationIsClosed: f('CLSD'), OperationIsScheduled: 'X', OperationIsPartiallyDelivered: '', OperationIsDelivered: ''
  });
}
export const setStatus = (row, code, on) => { const s = new Set(row._status); if (on) { s.add(code); } else { s.delete(code); } row._status = [...s]; };
export { uuid };
