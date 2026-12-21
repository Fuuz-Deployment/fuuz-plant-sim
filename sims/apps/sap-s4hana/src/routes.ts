/*
 * The object browser's API on the UI port (/api/s4/...) and the KPI tags. Reads the live in-memory S/4 data, the
 * same rows the OData services serve.
 *
 *   GET  /api/s4/summary               system, users, counts, request stats, recent OData activity
 *   GET  /api/s4/orders · /orders/:id  production orders / one order with operations, components, confirmations,
 *                                      goods movements and its EWM tasks
 *   GET  /api/s4/stock                 stock per material and storage location
 *   GET  /api/s4/docs                  recent material documents with items
 *   GET  /api/s4/ewm                   warehouse 1010: bins with their quants, warehouse tasks, physical inventory
 *   GET  /api/s4/deliveries            outbound deliveries with items
 *   GET  /api/s4/services              the OData services, their entity sets and row counts
 *   POST /api/s4/call                  { method, path, body, ifMatch? } an OData request as the first full user (no CSRF;
 *                                      If-Match defaults to *)
 *   POST /api/s4/activity/step         one step of the background activity now
 *   POST /api/s4/reset                 back to the seed
 */
import type { Route, Simulator } from '@fuuz-sims/sdk';
import { ODATA_ROOT } from './odata.ts';
import type { User } from './odata.ts';
import { STORAGE_TYPES, WAREHOUSE, EWM_SLOC } from './world.ts';
import type { MatDoc, Order, Row } from './world.ts';
import { errorMessageOf } from './edm.ts';
import type { Note, PlantActivity } from './activity.ts';
import type { RequestNote, S4Server } from './server.ts';
import { decodeCall } from './schemas.ts';

/* an error the SDK's route layer answers with its status */
const bad = (status: number, message: string) => Object.assign(new Error(message), { status });
/* rows without the internal fields (those starting with _), plus the status set as a list */
const clean = (r: Row): Record<string, unknown> => { const o: Record<string, unknown> = {}; for (const [k, v] of Object.entries(r)) { if (!k.startsWith('_')) { o[k] = v; } } if (r['_status']) { o['status'] = [...(r['_status'] as string[])]; } return o; };
const sum = <T>(rows: readonly T[], f: (r: T) => unknown) => rows.reduce((a, r) => a + (Number(f(r)) || 0), 0);

/* one entry of the activity feed: an OData request (or a config UI call), or a background step */
export type ActivityEntry = { at: number; kind?: string } & Partial<RequestNote> & Record<string, unknown>;
export type Users = () => Map<string, User>;
type SrvRef = () => S4Server | null;

/* the last OData requests and the counters, fed by server.ts's onRequest hook */
export class Activity {
  max: number;
  list: ActivityEntry[];
  stats: { requests: number; errors: number; changes: number; batches: number; background: number };
  plant: PlantActivity | null;
  constructor(max = 200) { this.max = max; this.list = []; this.stats = { requests: 0, errors: 0, changes: 0, batches: 0, background: 0 }; this.plant = null; }
  /* a step of the plant's own SAP users (src/activity.ts): in the feed, not in the OData counters */
  background(n: Note): void {
    if (n.ok) { this.stats.background++; }
    this.list.unshift({ at: Date.now(), kind: 'background', user: n.user, remote: 'plant', method: '', service: '', path: n.text, status: n.ok ? 200 : 400, ms: 0, error: n.ok ? null : n.text });
    if (this.list.length > this.max) { this.list.length = this.max; }
  }
  add(r: { user: string; method: string; service: string; path: string; status: number; ms: number; remote: string | undefined; error?: string | null | undefined }): void {
    this.stats.requests++;
    if (r.status >= 400) { this.stats.errors++; }
    if (r.method !== 'GET' && r.method !== 'HEAD' && r.status < 400) { this.stats.changes++; }
    if (/\$batch/.test(r.path)) { this.stats.batches++; }
    this.list.unshift({ at: Date.now(), ...r });
    if (this.list.length > this.max) { this.list.length = this.max; }
  }
}

export function s4Routes(route: Route, sim: Simulator, srv: SrvRef, activity: Activity, users: Users): void {
  const W = () => { const s = srv(); if (!s) { throw bad(503, 'starting'); } return s.world.S; };
  const live = () => srv() as S4Server;

  route('GET', '/api/s4/summary', () => {
    const S = W();
    const s = sim.cfg.settings || {};
    const open = (t: { WarehouseTaskStatus: string }) => t.WarehouseTaskStatus === '';
    return {
      sid: s.sid || 'S4H', client: s.client || '100', plant: '1000', warehouse: WAREHOUSE, ewmSloc: EWM_SLOC, seededAt: S.seededAt,
      port: srv()?.port, services: srv()?.engine.services().length || 0,
      users: [...users().values()].map(u => ({ user: u.user, role: u.role })),
      counts: {
        products: S.products.length, workCenters: S.workCenters.length, orders: S.orders.length,
        released: S.orders.filter((o: Order) => o._status?.includes('REL') && !o._status.includes('TECO')).length,
        confirmations: S.confirmations.length, matDocs: S.matDocs.length, bins: S.bins.length,
        openTasks: S.whTasks.filter(open).length, tasks: S.whTasks.length,
        openDeliveries: S.deliveries.filter(d => d.OverallGoodsMovementStatus !== 'C').length, deliveries: S.deliveries.length,
        piOpen: S.piItems.filter(i => i.PhysicalInventoryStatusText !== 'POST').length
      },
      stats: activity.stats,
      live: { ...(activity.plant?.cfg() || {}), steps: activity.plant?.steps || 0, running: !!sim.link().running && !!sim.link().powered },
      activity: activity.list.slice(0, 80)
    };
  });

  route('GET', '/api/s4/orders', () => {
    const S = W();
    return S.orders.map(o => {
      const ops = S.operations.filter(op => op.ManufacturingOrder === o.ManufacturingOrder);
      const item = S.orderItems.find(i => i.ManufacturingOrder === o.ManufacturingOrder);
      return {
        ManufacturingOrder: o.ManufacturingOrder, ManufacturingOrderType: o.ManufacturingOrderType, Material: o.Material, MaterialText: S.mat[o.Material]?.text || '',
        TotalQuantity: o.TotalQuantity, MfgOrderConfirmedYieldQty: o.MfgOrderConfirmedYieldQty, GoodsReceiptQty: item?.MfgOrderItemGoodsReceiptQty || 0, ProductionUnit: o.ProductionUnit,
        MfgOrderPlannedStartDate: o.MfgOrderPlannedStartDate, MfgOrderPlannedEndDate: o.MfgOrderPlannedEndDate, StorageLocation: o.StorageLocation,
        opsDone: ops.filter(op => op._status?.includes('CNF')).length, ops: ops.length, status: [...(o._status || [])]
      };
    }).reverse();
  });
  route('GET', '/api/s4/orders/:id', ({ params }) => {
    const S = W();
    const id = String(params['id']).replace(/^0+(?=\d)/, '');
    const o = S.orders.find(x => x.ManufacturingOrder === id);
    if (!o) { throw bad(404, 'no order ' + params['id']); }
    const docs = S.matDocItems.filter(i => i.ManufacturingOrder === id);
    return {
      header: { ...clean(o), MaterialText: S.mat[o.Material]?.text || '' },
      item: clean(S.orderItems.find(i => i.ManufacturingOrder === id) || {}),
      operations: S.operations.filter(x => x.ManufacturingOrder === id).map(clean),
      components: S.components.filter(x => x.ManufacturingOrder === id).map(c => ({ ...clean(c), MaterialText: S.mat[c.Material]?.text || '' })),
      confirmations: S.confirmations.filter(x => x.OrderID === id).map(clean),
      goodsMovements: docs.map(clean),
      warehouseTasks: S.whTasks.filter(t => t.ProductionOrder === id).map(clean)
    };
  });
  route('GET', '/api/s4/stock', () => { const S = W(); return S.stock.map(s => ({ ...clean(s), MaterialText: S.mat[s.Material]?.text || '', ewm: s.StorageLocation === EWM_SLOC })); });
  route('GET', '/api/s4/docs', ({ q }) => {
    const S = W();
    const max = Math.min(500, +(q.get('max') || 50));
    return [...S.matDocs].sort((a, b) => (a.MaterialDocument < b.MaterialDocument ? 1 : -1)).slice(0, max).map(h => ({
      ...clean(h),
      items: S.matDocItems.filter(i => i.MaterialDocument === h.MaterialDocument && i.MaterialDocumentYear === h.MaterialDocumentYear).map(i => ({ ...clean(i), MaterialText: S.mat[i.Material]?.text || '' }))
    }));
  });
  route('GET', '/api/s4/ewm', () => {
    const S = W();
    return {
      warehouse: WAREHOUSE, sloc: EWM_SLOC,
      storageTypes: Object.entries(STORAGE_TYPES).map(([id, t]) => ({ id, ...t })),
      bins: S.bins.map(b => {
        const quants = S.binStock.filter(q => q.StorageBin === b.StorageBin).map(q => ({ ...q, ProductText: S.mat[q.Product]?.text || '' }));
        return {
          StorageBin: b.StorageBin, StorageType: b.StorageType, blockedRemoval: b.StorageBinIsBlockedForRemoval, blockedPutaway: b.StorageBinIsBlockedForPutaway,
          blockedPI: b.StorageBinIsBlockedDueToPInv, quants, total: sum(quants, q => q.Quantity), reserved: sum(quants, q => q.Reserved),
          openTasks: S.whTasks.filter(t => t.WarehouseTaskStatus === '' && (t.SourceStorageBin === b.StorageBin || t.DestinationStorageBin === b.StorageBin)).length
        };
      }),
      tasks: [...S.whTasks].reverse().map(clean),
      orders: [...S.whOrders].reverse().map(clean),
      physicalInventory: [...S.piItems].reverse().map(i => ({ ...clean(i), counts: S.piCounts.filter(c => c.PhysicalInventoryDocumentUUID === i.PhysicalInventoryDocumentUUID).map(clean) }))
    };
  });
  route('GET', '/api/s4/deliveries', () => {
    const S = W();
    return [...S.deliveries].reverse().map(d => ({ ...clean(d), items: S.deliveryItems.filter(i => i.DeliveryDocument === d.DeliveryDocument).map(clean) }));
  });
  route('GET', '/api/s4/services', () => {
    const s = live();
    const S = W();
    const sizes: Record<string, readonly unknown[]> = {
      A_ProductionOrder_2: S.orders, A_ProductionOrderOperation_2: S.operations, A_ProductionOrderItem_2: S.orderItems, ProdnOrdConf2: S.confirmations,
      A_Product: S.products, A_ProductPlant: S.productPlants, A_ProductStorageLocation: S.productSlocs, A_MatlStkInAcctMod: S.stock,
      A_MaterialDocumentHeader: S.matDocs, A_MaterialDocumentItem: S.matDocItems, A_WorkCenters: S.workCenters, Warehouse: S.warehouses,
      WarehouseStorageBin: S.bins, WarehouseOrder: S.whOrders, WarehouseTask: S.whTasks, WhsePhysicalInventoryItem: S.piItems,
      WhsePhysicalInventoryCountItem: S.piCounts, A_OutbDeliveryHeader: S.deliveries, A_OutbDeliveryItem: S.deliveryItems
    };
    return s.engine.services().map(name => ({
      name, url: `${ODATA_ROOT}${name}/`,
      sets: Object.keys(s.engine.schema.services[name]?.sets ?? {}).map(set => ({ name: set, rows: sizes[set]?.length ?? null }))
    }));
  });
  route('POST', '/api/s4/call', async ({ body: b }) => {
    const s = live();
    const u = [...users().values()].find(x => x.role === 'full');
    if (!u) { throw bad(409, 'no full user configured'); }
    const call = decodeCall(b);
    if (!call.ok) { throw bad(400, call.error); }
    const body = call.value;
    const method = body.method;
    const raw = body.path.replace(/^\/+/, '').replace(/^sap\/opu\/odata\/sap\//i, '');
    const url = new URL('http://x/' + raw);
    const parts = url.pathname.slice(1).split('/');
    const service = ((parts.shift() || '').split(';')[0] as string).toUpperCase();
    if (!s.engine.services().includes(service)) { throw bad(404, `no service ${service || '(none)'}: start the path with one of ${s.engine.services().join(', ')}`); }
    let p = '/' + parts.join('/');
    try { p = decodeURIComponent(p); } catch { /* as typed */ }
    const text: string = body.body === undefined || body.body === '' ? '' : typeof body.body === 'string' ? body.body : JSON.stringify(body.body);
    const t0 = Date.now();
    const r = await s.engine.handle({ method, service, path: p, query: url.searchParams, headers: { accept: 'application/json', 'content-type': 'application/json', 'if-match': body.ifMatch }, body: text, user: u, origin: `http://${process.env.ADVERTISE_HOST || 'localhost'}:${process.env.ADVERTISE_PORT || s.port}` });
    activity.add({ user: u.user + ' (UI)', method, service, path: p + url.search, status: r.status, ms: Date.now() - t0, remote: 'config UI', error: r.status >= 400 ? errorMessageOf(r.body) || null : null });
    return { status: r.status, headers: r.headers, body: r.body };
  });
  route('POST', '/api/s4/activity/step', () => { const n = activity.plant?.step(); return { step: n || null }; });
  route('POST', '/api/s4/reset', () => { live().reset(); activity.add({ user: 'config UI', method: 'POST', service: '', path: '/sim/reset', status: 200, ms: 0, remote: 'config UI' }); return { reset: true }; });
}

/* KPI tags: from the in-memory data every 2 s */
export function kpis(sim: Simulator, srv: SrvRef, activity: Activity): () => void {
  const set = (id: string, v: unknown) => { if (sim.tag(id)) { try { sim.write(id, v, 'sim'); } catch { /* tag type changed by the user */ } } };
  const update = () => {
    const s = srv();
    if (!s) { return; }
    const S = s.world.S;
    const has = (o: Order, c: string) => o._status?.includes(c);
    set('OrdersCreated', S.orders.filter(o => has(o, 'CRTD') && !has(o, 'DLFL')).length);
    set('OrdersReleased', S.orders.filter(o => has(o, 'REL') && !has(o, 'TECO') && !has(o, 'DLFL')).length);
    set('OrdersTeco', S.orders.filter(o => has(o, 'TECO')).length);
    set('Confirmations', S.confirmations.length);
    const lastDoc = S.matDocs.reduce<MatDoc | null>((a, h) => (!a || h.MaterialDocument > a.MaterialDocument ? h : a), null);
    set('LastMaterialDocument', lastDoc ? lastDoc.MaterialDocument : '');
    set('FinishedGoodsStock', sum(S.stock.filter(r => r.StorageLocation === EWM_SLOC), r => r.MatlWrhsStkQtyInMatlBaseUnit));
    set('EwmBinStock', sum(S.binStock, q => q.Quantity));
    set('OpenWarehouseTasks', S.whTasks.filter(t => t.WarehouseTaskStatus === '').length);
    set('ConfirmedWarehouseTasks', S.whTasks.filter(t => t.WarehouseTaskStatus === 'C').length);
    set('OpenDeliveries', S.deliveries.filter(d => d.OverallGoodsMovementStatus !== 'C').length);
    set('ODataRequests', activity.stats.requests);
    set('ODataErrors', activity.stats.errors);
    set('ODataChanges', activity.stats.changes);
  };
  update();
  const t = setInterval(update, 2000);
  t.unref?.();
  return () => clearInterval(t);
}
