#!/usr/bin/env node
/*
 * make-metadata.mjs: the $metadata of the simulator's S/4HANA OData V2 services, generated from the ace-keyring's
 * S/4 models (fuuz-tools-ace/external/ace-keyring/sap/models/models-core.json, which was generated from an S/4
 * sandbox's own $metadata, 2026-08-09).
 *
 *   node tools/make-metadata.mjs [path/to/models-core.json]      (or S4_MODELS_CORE=…; else it looks for the
 *                                                                 fuuz-tools-ace checkout beside this repository)
 *
 * Writes service/schema.json (what the server reads) and service/<SERVICE>.xml (the EDMX each service answers
 * $metadata with). Both are committed; run this again only to change the subset.
 *
 * Taken from the keyring, per entity set of the SUBSET below and nothing else: the service, the entity set, the key,
 * and each property's S/4 name, Edm type and max length (parsed from the field description "S/4 `Name` (Edm.Type,
 * max N)"). Not taken: any descriptive text (labels, quick info, documentation), other models, or the keyring's own
 * fields (externalId, rawPayload …). The keyring is a condensed working set, so an entity type here has the
 * properties an integration carries, not every property the real service has; Decimal precision and scale are not
 * in it either.
 *
 * Declared here by hand (the keyring has no navigation names, function imports or the stock quantity entity):
 * NAVIGATIONS, FUNCTION_IMPORTS and EXTRA_TYPES below, from general knowledge of the S/4 APIs. Names marked GUESS
 * are this project's best guess at the real name; the README lists them.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, '..', 'service');
const REL = 'fuuz-tools-ace/external/ace-keyring/sap/models/models-core.json';

export const SUBSET = {
  API_PRODUCTION_ORDER_2_SRV: ['A_ProductionOrder_2', 'A_ProductionOrderOperation_2', 'A_ProductionOrderItem_2', 'A_ProductionOrderStatus_2'],
  API_PROD_ORDER_CONFIRMATION_2_SRV: ['ProdnOrdConf2'],
  API_PRODUCT_SRV: ['A_Product', 'A_ProductPlant', 'A_ProductStorageLocation'],
  API_MATERIAL_STOCK_SRV: ['A_MaterialStock'],
  API_MATERIAL_DOCUMENT_SRV: ['A_MaterialDocumentHeader', 'A_MaterialDocumentItem'],
  API_WORK_CENTERS: ['A_WorkCenters'],
  API_WAREHOUSE: ['Warehouse'],
  API_WAREHOUSE_STORAGE_BIN: ['WarehouseStorageBin'],
  API_WAREHOUSE_ORDER_TASK: ['WarehouseOrder', 'WarehouseTask'],
  API_WHSE_PHYSINVENTORYITEM: ['WhsePhysicalInventoryItem', 'WhsePhysicalInventoryCountItem'],
  API_OUTBOUND_DELIVERY_SRV: ['A_OutbDeliveryHeader', 'A_OutbDeliveryItem']
};

/*
 * Not in the keyring. A_MaterialStock there has only Material and MaterialBaseUnit: the quantities of the real
 * API_MATERIAL_STOCK_SRV are in A_MatlStkInAcctMod (navigation to_MatlStkInAcctMod), so that one type is declared by
 * hand, from general knowledge of the service (keys and names as the released API has them, lengths as their data
 * elements). Marked "handDeclared" in schema.json.
 */
const EXTRA_TYPES = {
  API_MATERIAL_STOCK_SRV: [{
    set: 'A_MatlStkInAcctMod',
    keys: ['Material', 'Plant', 'StorageLocation', 'Batch', 'Supplier', 'Customer', 'WBSElementInternalID', 'SDDocument', 'SDDocumentItem', 'InventorySpecialStockType', 'InventoryStockType'],
    props: [['Material', 'Edm.String', 40], ['Plant', 'Edm.String', 4], ['StorageLocation', 'Edm.String', 4], ['Batch', 'Edm.String', 10],
      ['Supplier', 'Edm.String', 10], ['Customer', 'Edm.String', 10], ['WBSElementInternalID', 'Edm.String', 24], ['SDDocument', 'Edm.String', 10],
      ['SDDocumentItem', 'Edm.String', 6], ['InventorySpecialStockType', 'Edm.String', 1], ['InventoryStockType', 'Edm.String', 2],
      ['MaterialBaseUnit', 'Edm.String', 3], ['MatlWrhsStkQtyInMatlBaseUnit', 'Edm.Decimal', null]]
  }]
};

/* navigations: [from set, name, to set, many?, { fromProp: toProp }]. GUESS = name not certain. */
const NAVIGATIONS = {
  API_PRODUCTION_ORDER_2_SRV: [
    ['A_ProductionOrder_2', 'to_ProductionOrderItem', 'A_ProductionOrderItem_2', true, { ManufacturingOrder: 'ManufacturingOrder' }],
    ['A_ProductionOrder_2', 'to_ProductionOrderOperation', 'A_ProductionOrderOperation_2', true, { ManufacturingOrder: 'ManufacturingOrder' }],
    ['A_ProductionOrder_2', 'to_ProductionOrderStatus', 'A_ProductionOrderStatus_2', true, { ManufacturingOrder: 'ManufacturingOrder' }]
  ],
  API_PRODUCT_SRV: [
    ['A_Product', 'to_Plant', 'A_ProductPlant', true, { Product: 'Product' }],
    ['A_ProductPlant', 'to_StorageLocation', 'A_ProductStorageLocation', true, { Product: 'Product', Plant: 'Plant' }]
  ],
  API_MATERIAL_STOCK_SRV: [
    ['A_MaterialStock', 'to_MatlStkInAcctMod', 'A_MatlStkInAcctMod', true, { Material: 'Material' }]
  ],
  API_MATERIAL_DOCUMENT_SRV: [
    ['A_MaterialDocumentHeader', 'to_MaterialDocumentItem', 'A_MaterialDocumentItem', true, { MaterialDocumentYear: 'MaterialDocumentYear', MaterialDocument: 'MaterialDocument' }],
    ['A_MaterialDocumentItem', 'to_MaterialDocumentHeader', 'A_MaterialDocumentHeader', false, { MaterialDocumentYear: 'MaterialDocumentYear', MaterialDocument: 'MaterialDocument' }]
  ],
  API_WAREHOUSE_ORDER_TASK: [
    ['WarehouseOrder', 'to_WarehouseTask', 'WarehouseTask', true, { Warehouse: 'Warehouse', WarehouseOrder: 'WarehouseOrder' }, 'GUESS']
  ],
  API_WHSE_PHYSINVENTORYITEM: [
    ['WhsePhysicalInventoryItem', 'to_WhsePhysicalInventoryCountItem', 'WhsePhysicalInventoryCountItem', true,
      { PhysicalInventoryDocumentUUID: 'PhysicalInventoryDocumentUUID', PhysicalInventoryItemNumber: 'PhysicalInventoryItemNumber' }, 'GUESS']
  ],
  API_OUTBOUND_DELIVERY_SRV: [
    ['A_OutbDeliveryHeader', 'to_DeliveryDocumentItem', 'A_OutbDeliveryItem', true, { DeliveryDocument: 'DeliveryDocument' }]
  ]
};

/* function imports: name, HTTP method, return entity set, parameters [name, Edm type, max length, nullable]. GUESS as above. */
const FUNCTION_IMPORTS = {
  API_PRODUCTION_ORDER_2_SRV: [
    { name: 'ReleaseOrder', method: 'POST', returns: 'A_ProductionOrder_2', params: [['ManufacturingOrder', 'Edm.String', 12]] },
    { name: 'CompleteTechnically', method: 'POST', returns: 'A_ProductionOrder_2', params: [['ManufacturingOrder', 'Edm.String', 12]], guess: 'GUESS' }
  ],
  API_PROD_ORDER_CONFIRMATION_2_SRV: [
    { name: 'CancelProdnOrdConf', method: 'POST', returns: 'ProdnOrdConf2', params: [['ConfirmationGroup', 'Edm.String', 10], ['ConfirmationCount', 'Edm.String', 8]] }
  ],
  API_WAREHOUSE_ORDER_TASK: [
    { name: 'ConfirmWarehouseTaskExact', method: 'POST', returns: 'WarehouseTask', params: [['Warehouse', 'Edm.String', 4], ['WarehouseTask', 'Edm.String', 12], ['WarehouseTaskItem', 'Edm.String', 4]] },
    { name: 'ConfirmWarehouseTaskProduct', method: 'POST', returns: 'WarehouseTask', params: [['Warehouse', 'Edm.String', 4], ['WarehouseTask', 'Edm.String', 12], ['WarehouseTaskItem', 'Edm.String', 4],
      ['ActualQuantityInAltvUnit', 'Edm.Decimal', null, true], ['AlternativeUnit', 'Edm.String', 3, true], ['DestinationStorageBin', 'Edm.String', 18, true], ['WarehouseTaskExceptionCode', 'Edm.String', 4, true]] }
  ],
  API_WHSE_PHYSINVENTORYITEM: [
    { name: 'PostDifferences', method: 'POST', returns: 'WhsePhysicalInventoryItem', params: [['PhysicalInventoryDocumentUUID', 'Edm.Guid', null], ['PhysicalInventoryItemNumber', 'Edm.String', 6]], guess: 'GUESS' }
  ],
  API_OUTBOUND_DELIVERY_SRV: [
    { name: 'PostGoodsIssue', method: 'POST', returns: 'A_OutbDeliveryHeader', params: [['DeliveryDocument', 'Edm.String', 10]] }
  ]
};

const typeName = set => `${set}Type`;


function findModels() {
  const arg = process.argv[2] || process.env.S4_MODELS_CORE;
  if (arg) { return arg; }
  for (let d = HERE; ; d = path.dirname(d)) {
    const p = path.join(d, REL);
    if (fs.existsSync(p)) { return p; }
    if (path.dirname(d) === d) { break; }
  }
  throw new Error(`models-core.json not found: pass its path, or set S4_MODELS_CORE (looked for …/${REL} above ${HERE})`);
}

/* "S/4 `TotalQuantity` (Edm.Decimal) …" / "S/4 `Warehouse` (Edm.String, max 4) — KEY PROPERTY" */
const FIELD = /S\/4 `([A-Za-z0-9_]+)` \((Edm\.[A-Za-z0-9]+)(?:, max (\d+))?\)/;

export function parseModels(json) {
  const bySet = new Map();
  for (const m of json.models) {
    const d = m.header.description || '';
    const set = /entity set `([A-Za-z0-9_]+)`/.exec(d)?.[1];
    const srv = /\nService: ([A-Z0-9_]+)/.exec(d)?.[1];
    const key = /\nKey: ([^\n(]+)/.exec(d)?.[1];
    if (!set || !srv || !key) { continue; }
    const props = [];
    for (const f of m.modelDefinition.fields) {
      const x = FIELD.exec(f.description || '');
      if (x) { props.push([x[1], x[2], x[3] ? +x[3] : null]); }
    }
    bySet.set(`${srv}/${set}`, { srv, set, keys: key.split('+').map(s => s.trim()), props });
  }
  return bySet;
}

export function buildSchema(json, source) {
  const bySet = parseModels(json);
  const missing = [];
  const services = {};
  for (const [srv, sets] of Object.entries(SUBSET)) {
    const types = {};
    for (const set of sets) {
      const m = bySet.get(`${srv}/${set}`);
      if (!m) { missing.push(`${srv}/${set}`); continue; }
      for (const k of m.keys) { if (!m.props.some(p => p[0] === k)) { throw new Error(`${srv}/${set}: key ${k} has no property`); } }
      types[set] = { type: typeName(set), keys: m.keys, props: m.props.map(([name, type, maxLength]) => ({ name, type, ...(maxLength ? { maxLength } : {}) })), navs: [] };
    }
    for (const x of EXTRA_TYPES[srv] || []) {
      types[x.set] = { type: typeName(x.set), keys: x.keys, props: x.props.map(([name, type, maxLength]) => ({ name, type, ...(maxLength ? { maxLength } : {}) })), navs: [], handDeclared: true };
    }
    for (const [from, name, to, many, on, guess] of NAVIGATIONS[srv] || []) {
      if (!types[from] || !types[to]) { continue; }
      types[from].navs.push({ name, target: to, many, on, ...(guess ? { guess: true } : {}) });
    }
    const fns = (FUNCTION_IMPORTS[srv] || []).map(f => ({ name: f.name, method: f.method, returns: f.returns,
      params: f.params.map(([name, type, maxLength, nullable]) => ({ name, type, ...(maxLength ? { maxLength } : {}), ...(nullable ? { nullable: true } : {}) })), ...(f.guess ? { guess: true } : {}) }));
    services[srv] = { namespace: srv, container: `${srv}_Entities`, sets: types, functionImports: fns };
  }
  return { source, generatedFrom: json._dictionaryStamp || null, missing, services };
}

export function edmx(srvName, srv) {
  const L = [];
  L.push('<?xml version="1.0" encoding="utf-8"?>');
  L.push('<edmx:Edmx Version="1.0" xmlns:edmx="http://schemas.microsoft.com/ado/2007/06/edmx" xmlns:m="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata" xmlns:sap="http://www.sap.com/Protocols/SAPData">');
  L.push(' <edmx:DataServices m:DataServiceVersion="2.0">');
  L.push(`  <Schema Namespace="${srvName}" xml:lang="en" sap:schema-version="1" xmlns="http://schemas.microsoft.com/ado/2008/09/edm">`);
  const assocs = [];
  for (const [set, t] of Object.entries(srv.sets)) {
    L.push(`   <EntityType Name="${t.type}">`);
    L.push(`    <Key>${t.keys.map(k => `<PropertyRef Name="${k}"/>`).join('')}</Key>`);
    for (const p of t.props) {
      const key = t.keys.includes(p.name);
      L.push(`    <Property Name="${p.name}" Type="${p.type}"${key ? ' Nullable="false"' : ''}${p.maxLength ? ` MaxLength="${p.maxLength}"` : ''}${p.type === 'Edm.DateTime' || p.type === 'Edm.DateTimeOffset' || p.type === 'Edm.Time' ? ' Precision="0"' : ''}/>`);
    }
    for (const n of t.navs) {
      const a = `assoc_${set}_${n.name}`;
      assocs.push({ a, from: t.type, to: srv.sets[n.target].type, many: n.many, on: n.on, fromSet: set, toSet: n.target });
      L.push(`    <NavigationProperty Name="${n.name}" Relationship="${srvName}.${a}" FromRole="FromRole_${a}" ToRole="ToRole_${a}"/>`);
    }
    L.push('   </EntityType>');
  }
  for (const x of assocs) {
    L.push(`   <Association Name="${x.a}">`);
    L.push(`    <End Type="${srvName}.${x.from}" Multiplicity="1" Role="FromRole_${x.a}"/>`);
    L.push(`    <End Type="${srvName}.${x.to}" Multiplicity="${x.many ? '*' : '1'}" Role="ToRole_${x.a}"/>`);
    L.push('   </Association>');
  }
  L.push(`   <EntityContainer Name="${srv.container}" m:IsDefaultEntityContainer="true" sap:supported-formats="json">`);
  for (const [set, t] of Object.entries(srv.sets)) { L.push(`    <EntitySet Name="${set}" EntityType="${srvName}.${t.type}"/>`); }
  for (const x of assocs) {
    L.push(`    <AssociationSet Name="${x.a}Set" Association="${srvName}.${x.a}"><End EntitySet="${x.fromSet}" Role="FromRole_${x.a}"/><End EntitySet="${x.toSet}" Role="ToRole_${x.a}"/></AssociationSet>`);
  }
  for (const f of srv.functionImports) {
    L.push(`    <FunctionImport Name="${f.name}" ReturnType="${srvName}.${srv.sets[f.returns].type}" EntitySet="${f.returns}" m:HttpMethod="${f.method}">`);
    for (const p of f.params) { L.push(`     <Parameter Name="${p.name}" Type="${p.type}" Mode="In"${p.maxLength ? ` MaxLength="${p.maxLength}"` : ''}${p.nullable ? ' Nullable="true"' : ''}/>`); }
    L.push('    </FunctionImport>');
  }
  L.push('   </EntityContainer>');
  L.push('  </Schema>');
  L.push(' </edmx:DataServices>');
  L.push('</edmx:Edmx>');
  return L.join('\n') + '\n';
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = findModels();
  const json = JSON.parse(fs.readFileSync(file, 'utf8'));
  const schema = buildSchema(json, 'ace-keyring sap/models/models-core.json (generated from S/4 sandbox $metadata, s4-sandbox-2026-08-09)');
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'schema.json'), JSON.stringify(schema, null, 1) + '\n');
  for (const [name, srv] of Object.entries(schema.services)) { fs.writeFileSync(path.join(OUT, `${name}.xml`), edmx(name, srv)); }
  const sets = Object.values(schema.services).reduce((n, s) => n + Object.keys(s.sets).length, 0);
  console.log(`service/: ${Object.keys(schema.services).length} services, ${sets} entity sets${schema.missing.length ? `; missing in the keyring: ${schema.missing.join(', ')}` : ''}`);
}
