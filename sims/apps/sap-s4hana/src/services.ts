/*
 * services.ts: what each entity set reads and which changes it takes. rows(S) gives the set's rows (stored, or
 * derived from the state); create / update / remove and the function imports call the business logic and answer
 * { row, warnings }. A set without create / update / remove answers 501, as a Gateway service whose data provider
 * does not implement the method.
 */
import { STATUS, STORAGE_TYPES } from './world.ts';
import type { Order, Row, World } from './world.ts';
import { r3 } from './edm.ts';
import type { Body, ServiceHandlers } from './odata.ts';
import { postGoodsMovement } from './logic/mm.ts';
import { confirm, cancel, release, teco, changeOrder } from './logic/pp.ts';
import { createTask, confirmTask, piCreate, piCount, piPost, postGoodsIssue } from './logic/ewm.ts';

const statusRows = (S: World): Row[] => S.orders.flatMap(o => o._status.flatMap(c => {
  const st = STATUS[c];
  return st ? [{ ManufacturingOrder: o.ManufacturingOrder, StatusCode: st[0], IsUserStatus: false, StatusShortName: c, StatusName: st[1], _v: o._v, _ts: o._ts }] : [];
}));

const materialStock = (S: World): Row[] => {
  const seen = new Map<string, Row>();
  for (const s of S.stock) { if (!seen.has(s.Material)) { seen.set(s.Material, { Material: s.Material, MaterialBaseUnit: s.MaterialBaseUnit, _v: 1, _ts: 0 }); } }
  return [...seen.values()];
};

/* bins with what is in them (empty, weight, last movement) */
const bins = (S: World): Row[] => S.bins.map(b => {
  const q = S.binStock.filter(x => x.StorageBin === b.StorageBin && x.Quantity > 1e-9);
  const kg = q.reduce((n, x) => n + x.Quantity * (S.mat[x.Product]?.net || 0), 0);
  return { ...b, StorageBinIsEmpty: q.length === 0, StorageBinIsFull: STORAGE_TYPES[b.StorageType]?.role === 'stock' && kg >= b.LoadCapacityOfStorageBin, WeightOfMaterialsInStorageBin: r3(kg),
    StorageBinOccupiedVolume: 0, EWMStorBinNumberOfHndlgUnits: 0 };
});

export const HANDLERS: Record<string, ServiceHandlers> = {
  API_PRODUCTION_ORDER_2_SRV: {
    sets: {
      A_ProductionOrder_2: { rows: S => S.orders, update: (S, ctx, row, patch) => changeOrder(S, ctx, row as Order, patch) },
      A_ProductionOrderOperation_2: { rows: S => S.operations },
      A_ProductionOrderItem_2: { rows: S => S.orderItems },
      A_ProductionOrderStatus_2: { rows: statusRows }
    },
    functions: {
      ReleaseOrder: (S, ctx, p) => release(S, ctx, p.ManufacturingOrder),
      CompleteTechnically: (S, ctx, p) => teco(S, ctx, p.ManufacturingOrder)
    }
  },
  API_PROD_ORDER_CONFIRMATION_2_SRV: {
    sets: { ProdnOrdConf2: { rows: S => S.confirmations, create: (S, ctx, b) => confirm(S, ctx, b) } },
    functions: { CancelProdnOrdConf: (S, ctx, p) => cancel(S, ctx, p.ConfirmationGroup, p.ConfirmationCount) }
  },
  API_PRODUCT_SRV: {
    sets: { A_Product: { rows: S => S.products }, A_ProductPlant: { rows: S => S.productPlants }, A_ProductStorageLocation: { rows: S => S.productSlocs } }
  },
  API_MATERIAL_STOCK_SRV: {
    sets: { A_MaterialStock: { rows: materialStock }, A_MatlStkInAcctMod: { rows: S => S.stock } }
  },
  API_MATERIAL_DOCUMENT_SRV: {
    sets: {
      A_MaterialDocumentHeader: {
        rows: S => S.matDocs,
        create: (S, ctx, b) => {
          const { to_MaterialDocumentItem: items = [], ...head } = b;
          return { row: postGoodsMovement(S, ctx, head, items as Body[]).header, warnings: [] };
        }
      },
      A_MaterialDocumentItem: { rows: S => S.matDocItems }
    }
  },
  API_WORK_CENTERS: { sets: { A_WorkCenters: { rows: S => S.workCenters } } },
  API_WAREHOUSE: { sets: { Warehouse: { rows: S => S.warehouses } } },
  API_WAREHOUSE_STORAGE_BIN: { sets: { WarehouseStorageBin: { rows: bins } } },
  API_WAREHOUSE_ORDER_TASK: {
    sets: { WarehouseOrder: { rows: S => S.whOrders }, WarehouseTask: { rows: S => S.whTasks, create: (S, ctx, b) => createTask(S, ctx, b) } },
    functions: {
      ConfirmWarehouseTaskExact: (S, ctx, p) => confirmTask(S, ctx, p, { exact: true }),
      ConfirmWarehouseTaskProduct: (S, ctx, p) => confirmTask(S, ctx, p, { exact: false })
    }
  },
  API_WHSE_PHYSINVENTORYITEM: {
    sets: {
      WhsePhysicalInventoryItem: { rows: S => S.piItems, create: (S, ctx, b) => piCreate(S, ctx, b) },
      WhsePhysicalInventoryCountItem: { rows: S => S.piCounts, create: (S, ctx, b) => piCount(S, ctx, b) }
    },
    functions: { PostDifferences: (S, ctx, p) => piPost(S, ctx, p.PhysicalInventoryDocumentUUID, p.PhysicalInventoryItemNumber) }
  },
  API_OUTBOUND_DELIVERY_SRV: {
    sets: { A_OutbDeliveryHeader: { rows: S => S.deliveries }, A_OutbDeliveryItem: { rows: S => S.deliveryItems } },
    functions: { PostGoodsIssue: (S, ctx, p) => postGoodsIssue(S, ctx, p.DeliveryDocument) }
  }
};
