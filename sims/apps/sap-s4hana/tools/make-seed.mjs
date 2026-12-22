#!/usr/bin/env node
/*
 * make-seed.mjs: the plant 1000 tables of the sap-ecc simulator, as seeded, for this simulator's start state, so the
 * three SAP simulators (sap-ecc, sap-odata-mock, sap-s4hana) show the same materials, work centers, orders, stock,
 * confirmations and material documents. Seeds a throwaway ECC database with sap-ecc's own seed (every transaction
 * posted through its BAPI logic) and writes the tables this app maps to S/4 entities into data/ecc-plant-1000.json.
 *
 *   node tools/make-seed.mjs      (npm run seed; the tests run it when data/ is missing; the result is committed)
 *
 * Dates are relative to the day it runs (seededAt), as in the ECC seed; the server ages them from that day to the day it
 * starts or resets (src/aging.ts). The EWM warehouse and the outbound deliveries are not
 * in ECC; src/world.ts adds them on top.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store, Luw } from '@fuuz-sims/sap-ecc/src/ecc/store.ts';
import { seed } from '@fuuz-sims/sap-ecc/src/ecc/seed.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, '..', 'data');
/* --if-missing (npm test): keep a seed that is already there */
if (process.argv.includes('--if-missing') && fs.existsSync(path.join(OUT, 'ecc-plant-1000.json'))) { process.exit(0); }
export const TABLES = ['T001W', 'T001L', 'MARA', 'MAKT', 'MARC', 'MARD', 'CRHD', 'CRTX', 'AUFK', 'AFKO', 'AFPO', 'AFVC', 'AFVV', 'RESB', 'JEST',
  'AFRU', 'MKPF', 'MSEG', 'KNA1', 'VBAK', 'VBAP', 'VBUK'];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sap-s4hana-'));
const store = new Store(path.join(tmp, 'ecc.sqlite'));
const now = new Date();
seed(store, { now });
const luw = new Luw(store);
const tables = Object.fromEntries(TABLES.map(t => [t, luw.select(t)]));
store.close();
fs.rmSync(tmp, { recursive: true, force: true });

fs.mkdirSync(OUT, { recursive: true });
/* written whole and renamed, so a reader (parallel test files) never sees half a file */
const part = path.join(OUT, `ecc-plant-1000.json.${process.pid}.part`);
fs.writeFileSync(part, JSON.stringify({ seededAt: now.toISOString(), tables }) + '\n');
fs.renameSync(part, path.join(OUT, 'ecc-plant-1000.json'));
console.log(`data/ecc-plant-1000.json: ${TABLES.map(t => `${t} ${tables[t].length}`).join(', ')}`);
