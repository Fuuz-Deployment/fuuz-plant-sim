#!/usr/bin/env node
/* sqltry.mjs — run an analytics SQL file with the harness's parameter binding (dev helper).
   usage: TZ=UTC node tools/sqltry.mjs sql/features_level.sql 2026-09-25T12:00:00Z [filterRegex] */
import fs from 'node:fs';
import pg from 'pg';
import { loadSql, bindParams } from '../harness/sqlfile.mjs';
const [file, T, filt] = process.argv.slice(2);
const sql = loadSql(fs.readFileSync(file, 'utf8'));
const c = new pg.Client({ connectionString: process.env.QDB_PG || 'postgres://admin:quest@localhost:9601/qdb' });
await c.connect();
const t0 = Date.now();
const params = bindParams(sql, { tEval: T, windowStart: process.env.WS || T, windowEnd: T });
const r = await c.query({ text: sql.text, values: params.map(p => p.value) });
const ms = Date.now() - t0;
let rows = r.rows.map(x => Object.fromEntries(Object.entries(x).map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v])));
if (filt) { const re = new RegExp(filt); rows = rows.filter(x => re.test(JSON.stringify(x))); }
if (process.env.JSON) { console.log(JSON.stringify(rows, null, 1)); } else { console.table(rows.slice(0, Number(process.env.LIMIT || 60))); }
console.error(r.rows.length + ' rows in ' + ms + ' ms');
await c.end();
