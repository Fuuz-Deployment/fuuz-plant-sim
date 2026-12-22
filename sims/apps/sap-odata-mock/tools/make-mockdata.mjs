#!/usr/bin/env node
/*
 * make-mockdata.mjs: the OData mock's data, taken from the sap-ecc simulator's seeded plant 1000, so both
 * simulators show the same orders, materials and stock. Seeds a throwaway ECC database, reads it through the
 * same BAPIs Fuuz calls (BAPI_PRODORD_GET_LIST / _GET_DETAIL) and the tables (MARA, MAKT, MARD), and writes one
 * JSON file per entity set into data/ (the mock server's mockdataPath).
 *
 *   node tools/make-mockdata.mjs          (npm run data; the result is committed in data/)
 *
 * Dates are relative to the day it runs, as in the ECC seed, so freshly made data has orders due this week. That day goes
 * into service/mockdata.json (madeOn), and the server ages the dates from it to the day it starts (src/aging.ts).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store, Luw } from '@fuuz-sims/sap-ecc/src/ecc/store.ts';
import { seed } from '@fuuz-sims/sap-ecc/src/ecc/seed.ts';
import { EccSystem } from '@fuuz-sims/sap-ecc/src/ecc/system.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, '..', 'data');
/* the sap-ecc app's plant 1000 preset (its users), from the workspace package (npm hoists it to sims/node_modules) */
const preset = JSON.parse(fs.readFileSync(new URL('presets/ecc-plant-1000.json', import.meta.resolve('@fuuz-sims/sap-ecc/package.json')), 'utf8'));
const users = preset.settings?.users || [];
const full = users.find(u => u.role === 'full') || users[0];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sap-odata-mock-'));
const store = new Store(path.join(tmp, 'ecc.sqlite'));
const now = new Date();
seed(store, { now });
const sys = new EccSystem({ store, settings: () => preset.settings || {} });
const conn = sys.open({ user: full.user, passwd: full.password, client: '100', lang: 'EN' });

/* ABAP values → OData V2 JSON: dates as /Date(ms)/, numbers as strings for Edm.Decimal, no leading zeros on materials */
const date = d => (d && d !== '00000000' ? `/Date(${Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8))})/` : null);
const dec = v => String(Number(v || 0));
const matnr = m => String(m || '').replace(/^0+(?=\d)/, '');
const aufnr = a => String(a || '').replace(/^0+(?=\d)/, '');

const orders = [], operations = [];
const list = sys.call(conn, 'BAPI_PRODORD_GET_LIST', { PRODUCTION_PLANT_RANGE: [{ SIGN: 'I', OPTION: 'EQ', LOW: '1000' }] });
for (const h of list.ORDER_HEADER) {
  orders.push({
    OrderNumber: aufnr(h.ORDER_NUMBER), OrderType: h.ORDER_TYPE, Plant: h.PRODUCTION_PLANT, MrpController: h.MRP_CONTROLLER,
    Material: matnr(h.MATERIAL), MaterialText: h.MATERIAL_TEXT,
    TargetQuantity: dec(h.TARGET_QUANTITY), ConfirmedQuantity: dec(h.CONFIRMED_QUANTITY), ScrapQuantity: dec(h.CONFIRMED_SCRAP),
    DeliveredQuantity: dec(h.DELIVERED_QUANTITY), Unit: h.UNIT,
    StartDate: date(h.START_DATE), FinishDate: date(h.FINISH_DATE), SystemStatus: h.SYSTEM_STATUS, DeletionFlag: h.DELETION_FLAG === 'X'
  });
  const d = sys.call(conn, 'BAPI_PRODORD_GET_DETAIL', { NUMBER: h.ORDER_NUMBER, ORDER_OBJECTS: { HEADER: 'X', OPERATIONS: 'X' } });
  for (const o of d.OPERATION || []) {
    operations.push({
      OrderNumber: aufnr(h.ORDER_NUMBER), OperationNumber: o.OPERATION_NUMBER, WorkCenter: o.WORK_CENTER, Plant: o.PLANT,
      Description: o.DESCRIPTION, ControlKey: o.CONTROL_KEY, Quantity: dec(o.QUANTITY), Unit: o.UNIT,
      ConfirmedYield: dec(o.CONFIRMED_YIELD), ConfirmedScrap: dec(o.CONFIRMED_SCRAP),
      ScheduledStart: date(o.EARL_SCHED_START_DATE), ScheduledFinish: date(o.EARL_SCHED_FINISH_DATE)
    });
  }
}

const luw = new Luw(store);
const text = new Map(luw.select('MAKT', r => r.SPRAS === 'E').map(r => [r.MATNR, r.MAKTX]));
const materials = luw.select('MARA').map(r => ({
  Material: matnr(r.MATNR), Description: text.get(r.MATNR) || '', MaterialType: r.MTART, MaterialGroup: r.MATKL, BaseUnit: r.MEINS
}));
const unit = new Map(luw.select('MARA').map(r => [r.MATNR, r.MEINS]));
const stock = luw.select('MARD').map(r => ({
  Material: matnr(r.MATNR), Plant: r.WERKS, StorageLocation: r.LGORT,
  Unrestricted: dec(r.LABST), QualityInspection: dec(r.INSME), Blocked: dec(r.SPEME), Unit: unit.get(r.MATNR) || ''
}));

sys.close(conn);
store.close();
fs.rmSync(tmp, { recursive: true, force: true });

fs.mkdirSync(OUT, { recursive: true });
const write = (set, rows) => { fs.writeFileSync(path.join(OUT, set + '.json'), JSON.stringify(rows, null, 2) + '\n'); return `${set} ${rows.length}`; };
console.log([
  write('ProductionOrderSet', orders), write('OperationSet', operations), write('MaterialSet', materials),
  write('StockSet', stock), write('ConfirmationSet', [])
].join(', '));
/* the day the dates are relative to (the ECC seed's local day), outside data/ so the mock server does not read it */
const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
fs.writeFileSync(path.join(HERE, '..', 'service', 'mockdata.json'), JSON.stringify({ madeOn: day, by: 'tools/make-mockdata.mjs', note: 'the day data/ was made: the server ages its dates from this day to today (src/aging.ts)' }) + '\n');
console.log(`service/mockdata.json: made on ${day}`);
