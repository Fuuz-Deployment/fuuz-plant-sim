/*
 * activity.ts: the plant's own SAP users, so the system has fresh data without a client posting anything.
 * Every step does one piece of work through the same business logic the OData services use (src/logic/*), so
 * statuses, material documents, bin stock and deliveries stay consistent with what an integration sees:
 *
 *   PLANNER01  creates production orders (a copy of a seeded order for the same material, new numbers and
 *              quantity), releases them (issuing the non-backflushed components, 261), and completes them
 *              technically (TECO) once everything is received
 *   OPER07     confirms yield operation by operation (an operation never gets more than the one before it);
 *              the confirmation backflushes its components (261)
 *   WHSE01     receives what the last operation confirmed (101 to the order's storage location; into the EWM
 *              GR zone for 0003), puts it away from the GR zone to a rack or bulk bin, confirms open tasks, and
 *              receives components from suppliers (501) when a backflush would run short
 *   SHIP03     creates outbound deliveries for finished products in stock, picks them to the GI zone with
 *              warehouse tasks, and posts goods issue (601)
 *
 * Settings: activity (on/off), activityIntervalS (real seconds between steps, divided by the time acceleration),
 * activityMaxOpenOrders, activityMaxOpenDeliveries, activityKeepDone. Nothing happens while the device is stopped or
 * powered off.
 *
 * Housekeeping (as archiving does on a real system): of what the activity itself created, only the newest
 * activityKeepDone completed orders and goods-issued deliveries are kept, with their operations, components,
 * confirmations, material documents and warehouse tasks. The seeded data is never removed.
 */
import { alpha, pad, r3, todayMs, stamp14 } from './edm.ts';
import { applyOrderFlags, applyOperationFlags, touch, STORAGE_TYPES, EWM_SLOC, PLANT, WAREHOUSE } from './world.ts';
import type { Component, Delivery, DeliveryItem, MatInfo, Operation, Order, OrderItem, Row, World } from './world.ts';
import type { Ctx } from './odata.ts';
import { postGoodsMovement } from './logic/mm.ts';
import { confirm, release, teco } from './logic/pp.ts';
import { createTask, confirmTask, postGoodsIssue, quant } from './logic/ewm.ts';

export const ACTIVITY_DEFAULTS = { activity: true, activityIntervalS: 20, activityMaxOpenOrders: 6, activityMaxOpenDeliveries: 3, activityKeepDone: 100 };
/* the defaults with the settings over them: settings values come as saved (numbers, or numeric strings from a form) */
export type ActivityConfig = { [K in keyof typeof ACTIVITY_DEFAULTS]: unknown };
/* a line in the activity feed */
export interface Note { user: string; text: string; ok: boolean }
type Step = { user: string; text: string };
interface OrderTemplate { order: Order; item: OrderItem; ops: Operation[]; comps: Component[] }
interface DeliveryTemplate { head: Delivery; item: DeliveryItem }
interface Templates { orders: OrderTemplate[]; delivery: DeliveryTemplate | null }

const DAY = 864e5;
const num = (n: unknown) => Number(n) || 0;
const isOpen = (o: Order) => !o._status.includes('TECO') && !o._status.includes('DLFL') && !o._status.includes('CLSD');
const opsOf = (S: World, no: string) => S.operations.filter(op => op.ManufacturingOrder === no).sort((a, b) => (a.ManufacturingOrderOperation < b.ManufacturingOrderOperation ? -1 : 1));
const maxOf = <T>(rows: readonly T[], f: (r: T) => unknown) => rows.reduce((m, r) => Math.max(m, num(f(r))), 0);
const strip = <T extends Row>(row: T): T => Object.fromEntries(Object.entries(row).filter(([k]) => k !== '_v' && k !== '_ts')) as T;

/* the seeded orders, one per material, as copied at the start (before anyone changes them) */
function templates(S: World): Templates {
  const by = new Map<string, OrderTemplate>();
  for (const o of S.orders) {
    if (o._status.includes('DLFL') || by.has(o.Material)) { continue; }
    by.set(o.Material, {
      order: structuredClone(strip(o)),
      item: structuredClone(strip(S.orderItems.find(i => i.ManufacturingOrder === o.ManufacturingOrder) || ({} as OrderItem))),
      ops: opsOf(S, o.ManufacturingOrder).map(op => structuredClone(strip(op))),
      comps: S.components.filter(c => c.ManufacturingOrder === o.ManufacturingOrder).map(c => structuredClone(c))
    });
  }
  const d0 = S.deliveries[0];
  const dlv = d0 ? { head: structuredClone(strip(d0)), item: structuredClone(strip(S.deliveryItems.find(i => i.DeliveryDocument === d0.DeliveryDocument) as DeliveryItem)) } : null;
  return { orders: [...by.values()], delivery: dlv };
}

/* a new production order, copied from a template, in status CRTD */
export function createOrder(S: World, ctx: Ctx, t: OrderTemplate, qty: number): Order {
  const now = ctx.now, today = todayMs(now);
  const no = String(maxOf(S.orders, o => o.ManufacturingOrder) + 1);
  const aufpl = pad(maxOf(S.operations, op => op.OrderInternalBillOfOperations) + 1, 10);
  const rsnum = pad(Math.max(maxOf(S.orders, o => o._rsnum), maxOf(S.components, c => c.Reservation)) + 1, 10);
  let group = maxOf(S.operations, op => op._group) + 1;
  const scale = qty / (t.order.TotalQuantity || 1);
  const o = touch({
    ...structuredClone(t.order), ManufacturingOrder: no, OrderInternalBillOfOperations: aufpl, MfgOrderCreationDate: today, MfgOrderCreationTime: hhmm(now),
    LastChangeDateTime: stamp14(now), SalesOrder: '', SalesOrderItem: '', CustomerName: '', TotalQuantity: qty, MfgOrderPlannedScrapQty: 0, MfgOrderConfirmedYieldQty: 0,
    MfgOrderPlannedStartDate: today + DAY, MfgOrderPlannedEndDate: today + 3 * DAY, MfgOrderScheduledStartDate: today + DAY, MfgOrderScheduledEndDate: today + 3 * DAY,
    MfgOrderActualReleaseDate: null, _status: ['CRTD'], _rsnum: rsnum
  }, now);
  applyOrderFlags(o);
  S.orders.push(o);
  S.orderItems.push(touch({
    ...structuredClone(t.item), ManufacturingOrder: no, IsCompletelyDelivered: false, MfgOrderItemPlndDeliveryDate: today + 3 * DAY, MfgOrderItemActualDeliveryDate: null,
    MfgOrderItemPlannedTotalQty: qty, MfgOrderItemPlannedScrapQty: 0, MfgOrderItemGoodsReceiptQty: 0
  }, now));
  t.ops.forEach((src, i) => {
    const op = touch({
      ...structuredClone(src), ManufacturingOrder: no, OrderInternalBillOfOperations: aufpl, OpPlannedTotalQuantity: qty, OpTotalConfirmedYieldQty: 0,
      OpErlstSchedldExecStrtDte: today + (1 + i) * DAY, OpErlstSchedldExecEndDte: today + (1 + i) * DAY,
      OpActualExecutionStartDate: null, OpActualExecutionStartTime: 'PT00H00M00S', OpActualExecutionEndDate: null, OpActualExecutionEndTime: 'PT00H00M00S',
      LastChangeDateTime: o.LastChangeDateTime, _status: ['CRTD'], _scrap: 0, _rework: 0, _group: pad(group++, 10), _counter: 0
    }, now);
    applyOperationFlags(op);
    S.operations.push(op);
  });
  for (const c of t.comps) { S.components.push({ ...structuredClone(c), ManufacturingOrder: no, Reservation: rsnum, Required: r3(c.Required * scale), Withdrawn: 0, FinalIssue: false }); }
  return o;
}

/* a new outbound delivery for one finished product, copied from a template */
export function createDelivery(S: World, ctx: Ctx, t: DeliveryTemplate, material: string, qty: number): string {
  const now = ctx.now, today = todayMs(now);
  const no = String(S.seq.delivery++);
  const m: Partial<MatInfo> = S.mat[material] || {};
  const item = touch({
    ...structuredClone(t.item), DeliveryDocument: no, DeliveryDocumentItem: '000010', DeliveryDocumentItemText: m.text || '', Material: material, MaterialGroup: m.group || '',
    Plant: PLANT, StorageLocation: EWM_SLOC, ActualDeliveryQuantity: qty, DeliveryQuantityUnit: m.unit || 'EA', BaseUnit: m.unit || 'EA', ActualDeliveredQtyInBaseUnit: qty,
    OriginalDeliveryQuantity: qty, ItemGrossWeight: r3((m.gross || 0) * qty), ItemNetWeight: r3((m.net || 0) * qty), PickingStatus: 'A', PickingConfirmationStatus: 'A',
    GoodsMovementStatus: 'A', WarehouseActivityStatus: 'A', SDProcessStatus: 'A', IsCompletelyDelivered: false, CreationDate: today, CreationTime: hhmm(now),
    CreatedByUser: ctx.user, LastChangeDate: today, _picked: 0
  }, now);
  S.deliveryItems.push(item);
  S.deliveries.push(touch({
    ...structuredClone(t.head), DeliveryDocument: no, CreationDate: today, CreationTime: hhmm(now), CreatedByUser: ctx.user, DocumentDate: today,
    DeliveryDate: today + 2 * DAY, PlannedGoodsIssueDate: today + DAY, PickingDate: today, LoadingDate: today + DAY, TransportationPlanningDate: today,
    ActualGoodsMovementDate: null, ActualGoodsMovementTime: 'PT00H00M00S', OverallPickingStatus: 'A', OverallPickingConfStatus: 'A', OverallGoodsMovementStatus: 'A',
    OverallWarehouseActivityStatus: 'A', OverallSDProcessStatus: 'A', HeaderGrossWeight: item.ItemGrossWeight, HeaderNetWeight: item.ItemNetWeight,
    LastChangeDate: today, LastChangedByUser: ctx.user
  }, now));
  return no;
}
const hhmm = (ms: number) => { const d = new Date(ms); return `PT${String(d.getUTCHours()).padStart(2, '0')}H${String(d.getUTCMinutes()).padStart(2, '0')}M00S`; };

/* free stock of a component in its storage location */
const slocStock = (S: World, m: string, l: string) => S.stock.find(s => s.Material === m && s.Plant === PLANT && s.StorageLocation === l && s.InventoryStockType === '01')?.MatlWrhsStkQtyInMatlBaseUnit || 0;

export interface PlantActivityOptions {
  world: () => World;
  settings: () => Record<string, unknown> | null | undefined;
  note?: (n: Note) => void;
  rng?: () => number;
  clock?: () => number;
}

export class PlantActivity {
  world: () => World;
  settings: () => Record<string, unknown> | null | undefined;
  note: (n: Note) => void;
  rng: () => number;
  clock: () => number;
  S: World | null;
  t: Templates | null;
  turn: number;
  steps: number;
  failures: number;
  seed!: { orders: Set<string>; deliveries: Set<string>; docs: Set<string> };

  /* world: () => S (the live state; replaced on reset); settings: () => sim settings; note: ({ user, text, ok }) */
  constructor({ world, settings, note = () => {}, rng = Math.random, clock = () => Date.now() }: PlantActivityOptions) {
    this.world = world; this.settings = settings; this.note = note; this.rng = rng; this.clock = clock;
    this.S = null; this.t = null; this.turn = 0; this.steps = 0; this.failures = 0;
  }
  cfg(): ActivityConfig { return { ...ACTIVITY_DEFAULTS, ...Object.fromEntries(Object.entries(this.settings() || {}).filter(([k, v]) => k in ACTIVITY_DEFAULTS && v !== undefined && v !== '')) }; }
  private tpl(): Templates { return this.t as Templates; }
  state(): World {
    const S = this.world();
    if (S !== this.S) {
      this.S = S; this.t = templates(S);
      this.seed = { orders: new Set(S.orders.map(o => o.ManufacturingOrder)), deliveries: new Set(S.deliveries.map(d => d.DeliveryDocument)), docs: new Set(S.matDocs.map(h => h.MaterialDocument)) };
    }
    return S;
  }

  /* keep the newest activityKeepDone completed orders and deliveries the activity made; drop the rest with what hangs on them */
  prune(S: World): number {
    const keep = Math.max(10, Number(this.cfg().activityKeepDone) || 100);
    const ordersDone = S.orders.filter(o => !this.seed.orders.has(o.ManufacturingOrder) && o._status.includes('TECO'));
    const dropO = new Set(ordersDone.slice(0, Math.max(0, ordersDone.length - keep)).map(o => o.ManufacturingOrder));
    const dlvDone = S.deliveries.filter(d => !this.seed.deliveries.has(d.DeliveryDocument) && d.OverallGoodsMovementStatus === 'C');
    const dropD = new Set(dlvDone.slice(0, Math.max(0, dlvDone.length - keep)).map(d => d.DeliveryDocument));
    /* documents tied to no order or delivery (supplier receipts, differences): the newest keep × 2 */
    const linked = new Set(S.matDocItems.filter(i => i.ManufacturingOrder || i.Delivery).map(i => i.MaterialDocument));
    const loose = S.matDocs.filter(h => !this.seed.docs.has(h.MaterialDocument) && !linked.has(h.MaterialDocument));
    const dropL = new Set(loose.slice(0, Math.max(0, loose.length - keep * 2)).map(h => h.MaterialDocument));
    if (!dropO.size && !dropD.size && !dropL.size) { return 0; }
    const groups = new Set(S.operations.filter(op => dropO.has(op.ManufacturingOrder)).map(op => op._group));
    const docs = new Set([...dropL, ...S.matDocItems.filter(i => !this.seed.docs.has(i.MaterialDocument) && (dropO.has(i.ManufacturingOrder) || dropD.has(i.Delivery))).map(i => i.MaterialDocument)]);
    const keepRow = <T>(list: T[], drop: (r: T) => boolean) => { const n = list.length; const out = list.filter(r => !drop(r)); list.length = 0; list.push(...out); return n - out.length; };
    keepRow(S.orders, o => dropO.has(o.ManufacturingOrder));
    keepRow(S.orderItems, i => dropO.has(i.ManufacturingOrder));
    keepRow(S.operations, op => dropO.has(op.ManufacturingOrder));
    keepRow(S.components, c => dropO.has(c.ManufacturingOrder));
    keepRow(S.confirmations, c => groups.has(c.ConfirmationGroup));
    keepRow(S.deliveries, d => dropD.has(d.DeliveryDocument));
    keepRow(S.deliveryItems, i => dropD.has(i.DeliveryDocument));
    keepRow(S.matDocs, h => docs.has(h.MaterialDocument));
    keepRow(S.matDocItems, i => docs.has(i.MaterialDocument));
    /* confirmed tasks: the newest keep × 3 */
    const done = S.whTasks.filter(t => t.WarehouseTaskStatus === 'C');
    const dropT = new Set(done.slice(0, Math.max(0, done.length - keep * 3)).map(t => t.WarehouseTask));
    const orders = new Set(S.whTasks.filter(t => dropT.has(t.WarehouseTask)).map(t => t.WarehouseOrder));
    keepRow(S.whTasks, t => dropT.has(t.WarehouseTask));
    keepRow(S.whOrders, o => orders.has(o.WarehouseOrder) && !S.whTasks.some(t => t.WarehouseOrder === o.WarehouseOrder));
    return dropO.size + dropD.size + dropL.size;
  }
  pick<T>(list: readonly T[]): T | undefined { return list[Math.floor(this.rng() * list.length) % Math.max(1, list.length)]; }
  between(lo: number, hi: number, step = 5): number { return Math.max(step, Math.round((lo + this.rng() * (hi - lo)) / step) * step); }

  /* one step: the first action (in turn) that finds work does it. Returns the note, or null if nothing to do. */
  step(): Note | null {
    const S = this.state();
    const now = this.clock();
    const actions: Array<(S: World, now: number) => Step | null> = [this.confirmTasks, this.confirmOps, this.receipt, this.putaway, this.pickDelivery, this.goodsIssue, this.releaseOrder, this.createOrder, this.createDelivery, this.completeOrder];
    for (let i = 0; i < actions.length; i++) {
      const a = actions[(this.turn + i) % actions.length] as (S: World, now: number) => Step | null;
      let r: Step | null;
      try { r = a.call(this, S, now); } catch (err) {
        this.failures++;
        const e = err as { user?: string; message?: string };
        const n = { user: e.user || 'SYSTEM', text: `${a.name}: ${e.message}`, ok: false };
        this.note(n);
        continue;
      }
      if (r) {
        this.turn = (this.turn + i + 1) % actions.length; this.steps++;
        if (this.steps % 25 === 0) { this.prune(S); }
        const n = { ok: true, ...r }; this.note(n); return n;
      }
    }
    this.turn = (this.turn + 1) % actions.length;
    return null;
  }
  ctx(user: string, now: number): Ctx { return { user, now }; }

  /* ── production ─────────────────────────────────────────────────────────────────────────── */
  createOrder(S: World, now: number): Step | null {
    const c = this.cfg();
    if (S.orders.filter(o => isOpen(o) && !o._status.includes('DLV')).length >= Number(c.activityMaxOpenOrders)) { return null; }
    const t = this.pick(this.tpl().orders);
    if (!t) { return null; }
    const qty = this.between(t.order.TotalQuantity * 0.5, t.order.TotalQuantity * 1.5, 10);
    const o = createOrder(S, this.ctx('PLANNER01', now), t, qty);
    return { user: 'PLANNER01', text: `created production order ${o.ManufacturingOrder}: ${qty} ${o.ProductionUnit} of ${o.Material} (${S.mat[o.Material]?.text || ''})` };
  }
  releaseOrder(S: World, now: number): Step | null {
    const o = S.orders.find(x => x._status.includes('CRTD') && !x._status.includes('DLFL'));
    if (!o) { return null; }
    const ctx = this.ctx('PLANNER01', now);
    /* the components that are not backflushed are issued to the order at release */
    const issue = S.components.filter(c => c.ManufacturingOrder === o.ManufacturingOrder && !c.Backflush && c.Required > c.Withdrawn);
    for (const c of issue) { this.ensureStock(S, now, c.Material, c.StorageLocation, r3(c.Required - c.Withdrawn)); }
    release(S, ctx, o.ManufacturingOrder);
    let doc = '';
    if (issue.length) {
      doc = postGoodsMovement(S, ctx, { GoodsMovementCode: '03', MaterialDocumentHeaderText: `Issue for order ${o.ManufacturingOrder}` }, issue.map(c => ({
        Material: c.Material, Plant: c.Plant, StorageLocation: c.StorageLocation, GoodsMovementType: '261', QuantityInEntryUnit: r3(c.Required - c.Withdrawn), EntryUnit: c.Unit,
        ManufacturingOrder: o.ManufacturingOrder, Reservation: c.Reservation, ReservationItem: c.ReservationItem
      }))).header.MaterialDocument;
    }
    return { user: 'PLANNER01', text: `released order ${o.ManufacturingOrder}${doc ? `; components issued, material document ${doc}` : ''}` };
  }
  confirmOps(S: World, now: number): Step | null {
    for (const o of S.orders.filter(x => x._status.includes('REL') && isOpen(x) && !x._status.includes('CNF'))) {
      const ops = opsOf(S, o.ManufacturingOrder);
      for (let i = 0; i < ops.length; i++) {
        const op = ops[i] as Operation;
        const prev = ops[i - 1];
        if (op._status.includes('CNF')) { continue; }
        const cap = i === 0 || !prev ? o.TotalQuantity : prev.OpTotalConfirmedYieldQty;
        const left = r3(cap - op.OpTotalConfirmedYieldQty);
        const prevDone = i === 0 || !!prev?._status.includes('CNF');
        if (left <= 0) { if (prevDone) { continue; } else { break; } }
        const chunk = Math.min(left, this.between(o.TotalQuantity * 0.2, o.TotalQuantity * 0.5, 5));
        const final = prevDone && r3(op.OpTotalConfirmedYieldQty + chunk) >= o.TotalQuantity - 1e-9;
        /* the backflush must not run short: suppliers deliver first */
        for (const c of S.components.filter(x => x.ManufacturingOrder === o.ManufacturingOrder && x.Backflush && x.OrderIntBillOfOperationsItem === op.OrderIntBillOfOperationsItem)) {
          this.ensureStock(S, now, c.Material, c.StorageLocation, r3(c.Required * chunk / (o.TotalQuantity || 1)));
        }
        const r = confirm(S, this.ctx('OPER07', now), { OrderID: o.ManufacturingOrder, OrderOperation: op.ManufacturingOrderOperation, ConfirmationYieldQuantity: chunk, FinalConfirmationType: final ? '1' : '' });
        return { user: 'OPER07', text: `confirmed ${chunk} ${o.ProductionUnit} on order ${o.ManufacturingOrder} operation ${op.ManufacturingOrderOperation} (${op.WorkCenter})${final ? ', final' : ''}; confirmation ${alpha(r.row.ConfirmationGroup)}/${Number(r.row.ConfirmationCount)}` };
      }
    }
    return null;
  }
  receipt(S: World, now: number): Step | null {
    for (const o of S.orders.filter(x => x._status.includes('REL') && isOpen(x) && !x._status.includes('DLV'))) {
      const ops = opsOf(S, o.ManufacturingOrder);
      const item = S.orderItems.find(i => i.ManufacturingOrder === o.ManufacturingOrder) as OrderItem;
      const made = ops.length ? (ops[ops.length - 1] as Operation).OpTotalConfirmedYieldQty : 0;
      const due = r3(made - item.MfgOrderItemGoodsReceiptQty);
      if (due <= 0) { continue; }
      const doc = postGoodsMovement(S, this.ctx('WHSE01', now), { GoodsMovementCode: '02', MaterialDocumentHeaderText: `GR order ${o.ManufacturingOrder}` }, [{
        Material: o.Material, Plant: PLANT, StorageLocation: o.StorageLocation, GoodsMovementType: '101', ManufacturingOrder: o.ManufacturingOrder, GoodsMovementRefDocType: 'F',
        QuantityInEntryUnit: due, EntryUnit: o.ProductionUnit
      }]).header.MaterialDocument;
      return { user: 'WHSE01', text: `goods receipt ${due} ${o.ProductionUnit} for order ${o.ManufacturingOrder} to storage location ${o.StorageLocation}${o.StorageLocation === EWM_SLOC ? ' (EWM GR zone)' : ''}; material document ${doc}` };
    }
    return null;
  }
  completeOrder(S: World, now: number): Step | null {
    const o = S.orders.find(x => isOpen(x) && x._status.includes('DLV') && x._status.includes('CNF'));
    if (!o) { return null; }
    teco(S, this.ctx('PLANNER01', now), o.ManufacturingOrder);
    return { user: 'PLANNER01', text: `technically completed order ${o.ManufacturingOrder}` };
  }
  /* a supplier delivery (501) when a component would run short */
  ensureStock(S: World, now: number, material: string, sloc: string, need: number): void {
    const have = slocStock(S, material, sloc);
    if (have >= need - 1e-9) { return; }
    const qty = Math.max(this.between(need * 4, need * 8, 50), 200);
    const doc = postGoodsMovement(S, this.ctx('WHSE01', now), { GoodsMovementCode: '05', MaterialDocumentHeaderText: 'Supplier delivery' }, [{
      Material: material, Plant: PLANT, StorageLocation: sloc, GoodsMovementType: '501', QuantityInEntryUnit: qty
    }]).header.MaterialDocument;
    this.note({ ok: true, user: 'WHSE01', text: `received ${qty} of component ${material} from a supplier into ${sloc} (501); material document ${doc}` });
  }

  /* ── warehouse ──────────────────────────────────────────────────────────────────────────── */
  bins(S: World, role: string) { return S.bins.filter(b => STORAGE_TYPES[b.StorageType]?.role === role); }
  busy(S: World, bin: string): boolean { return S.whTasks.some(t => t.WarehouseTaskStatus === '' && (t.SourceStorageBin === bin || t.DestinationStorageBin === bin)); }
  putaway(S: World, now: number): Step | null {
    const gr = this.bins(S, 'gr')[0]?.StorageBin;
    const q = S.binStock.find(x => x.StorageBin === gr && r3(x.Quantity - x.Reserved) > 0);
    if (!q) { return null; }
    const ok = (b: { StorageBinIsBlockedForPutaway: boolean; StorageBinIsBlockedDueToPInv: boolean }) => !b.StorageBinIsBlockedForPutaway && !b.StorageBinIsBlockedDueToPInv;
    const stock = this.bins(S, 'stock').filter(ok);
    const own = stock.filter(b => (quant(S, b.StorageBin, q.Product)?.Quantity ?? 0) > 0);
    const empty = stock.filter(b => !S.binStock.some(x => x.StorageBin === b.StorageBin && x.Quantity > 0));
    const dst = this.pick(own.length ? own : empty.length ? empty : stock);
    if (!dst) { return null; }
    const qty = r3(q.Quantity - q.Reserved);
    const r = createTask(S, this.ctx('WHSE01', now), { Warehouse: WAREHOUSE, ProductName: q.Product, TargetQuantityInBaseUnit: qty, SourceStorageBin: gr, DestinationStorageBin: dst.StorageBin });
    return { user: 'WHSE01', text: `putaway task ${r.row.WarehouseTask}: ${qty} of ${q.Product} from ${gr} to ${dst.StorageBin}` };
  }
  confirmTasks(S: World, now: number): Step | null {
    const minAge = Math.max(1, Number(this.cfg().activityIntervalS)) * 1000;
    const t = S.whTasks.find(x => x.WarehouseTaskStatus === '' && now - x.CreationDateTime >= minAge);
    if (!t) { return null; }
    confirmTask(S, this.ctx('WHSE01', now), { Warehouse: t.Warehouse, WarehouseTask: t.WarehouseTask, WarehouseTaskItem: t.WarehouseTaskItem });
    return { user: 'WHSE01', text: `confirmed warehouse task ${t.WarehouseTask} (${t.WarehouseProcessTypeName}): ${t.TargetQuantityInBaseUnit} of ${t.ProductName} ${t.SourceStorageBin} → ${t.DestinationStorageBin}` };
  }

  /* ── shipping ───────────────────────────────────────────────────────────────────────────── */
  freeInStock(S: World, product: string): Array<{ bin: string; free: number }> {
    return this.bins(S, 'stock').filter(b => !b.StorageBinIsBlockedForRemoval && !b.StorageBinIsBlockedDueToPInv)
      .flatMap(b => { const q = quant(S, b.StorageBin, product); return q && q.Quantity - q.Reserved > 1e-9 ? [{ bin: b.StorageBin, free: r3(q.Quantity - q.Reserved) }] : []; });
  }
  createDelivery(S: World, now: number): Step | null {
    const c = this.cfg();
    const t = this.tpl().delivery;
    if (!t || S.deliveries.filter(d => d.OverallGoodsMovementStatus !== 'C').length >= Number(c.activityMaxOpenDeliveries)) { return null; }
    const committed = (p: string) => S.deliveryItems.filter(i => i.Material === p && i.GoodsMovementStatus !== 'C').reduce((n, i) => n + i.ActualDeliveryQuantity - i._picked, 0);
    /* ship only from a buffer: the rack keeps some stock, so the warehouse never runs empty */
    const fert = S.products.filter(p => p.ProductType === 'FERT').map(p => ({ p: p.Product, free: r3(this.freeInStock(S, p.Product).reduce((n, x) => n + x.free, 0) - committed(p.Product)) })).filter(x => x.free >= 60);
    const f = this.pick(fert);
    if (!f) { return null; }
    const qty = Math.min(Math.floor(f.free / 2 / 5) * 5, this.between(10, 60, 5));
    const no = createDelivery(S, this.ctx('SHIP03', now), t, f.p, qty);
    return { user: 'SHIP03', text: `created outbound delivery ${no}: ${qty} of ${f.p} (${S.mat[f.p]?.text || ''})` };
  }
  pickDelivery(S: World, now: number): Step | null {
    const gi = this.bins(S, 'gi')[0]?.StorageBin;
    for (const d of S.deliveries.filter(x => x.OverallGoodsMovementStatus !== 'C')) {
      for (const i of S.deliveryItems.filter(x => x.DeliveryDocument === d.DeliveryDocument && x.GoodsMovementStatus !== 'C')) {
        const open = S.whTasks.filter(t => t.Delivery === i.DeliveryDocument && t.DeliveryItem === i.DeliveryDocumentItem && t.WarehouseTaskStatus === '').reduce((n, t) => n + t.TargetQuantityInBaseUnit, 0);
        const left = r3(i.ActualDeliveryQuantity - i._picked - open);
        if (left <= 0) { continue; }
        const src = this.freeInStock(S, i.Material).sort((a, b) => b.free - a.free)[0];
        if (!src) { continue; }
        const qty = Math.min(left, src.free);
        const r = createTask(S, this.ctx('WHSE01', now), { Warehouse: WAREHOUSE, ProductName: i.Material, TargetQuantityInBaseUnit: qty, SourceStorageBin: src.bin, DestinationStorageBin: gi, Delivery: i.DeliveryDocument, DeliveryItem: i.DeliveryDocumentItem });
        return { user: 'WHSE01', text: `picking task ${r.row.WarehouseTask} for delivery ${i.DeliveryDocument}/${Number(i.DeliveryDocumentItem)}: ${qty} of ${i.Material} from ${src.bin} to ${gi}` };
      }
    }
    return null;
  }
  goodsIssue(S: World, now: number): Step | null {
    const d = S.deliveries.find(x => x.OverallGoodsMovementStatus !== 'C' && x.OverallPickingStatus === 'C');
    if (!d) { return null; }
    const r = postGoodsIssue(S, this.ctx('SHIP03', now), d.DeliveryDocument);
    return { user: 'SHIP03', text: r.warnings[0]?.message || `goods issue posted for delivery ${d.DeliveryDocument}` };
  }
}
