#!/usr/bin/env node
/*
 * Applies contracts/questdb.sql to a running QuestDB and proves the properties the rest of the
 * build relies on: idempotent DDL, dedup on replay, MV cascade, quality-aware aggregates, and the
 * watermark query. Run against a THROWAWAY instance — it drops the tables first.
 *
 *   QDB_HTTP=http://localhost:9000 node contracts/test/questdb-ddl.test.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { splitSql } from '../lib/sql.mjs';

const QDB = process.env.QDB_HTTP || 'http://localhost:9000';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DDL = fs.readFileSync(path.join(HERE, '..', 'questdb.sql'), 'utf8');

const exec = async q => {
  const r = await fetch(QDB + '/exec?query=' + encodeURIComponent(q));
  const j = await r.json();
  if (j.error) { throw new Error(j.error + '\n  in: ' + q.slice(0, 200)); }
  return j;
};
const rows = async q => { const j = await exec(q); return j.dataset.map(r => Object.fromEntries(j.columns.map((c, i) => [c.name, r[i]]))); };
const ilp = async lines => {
  const r = await fetch(QDB + '/write?precision=ms', { method: 'POST', body: lines.join('\n') + '\n' });
  if (r.status !== 204) { throw new Error('ILP ' + r.status + ' ' + await r.text()); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
/* WAL apply is asynchronous; wait until a query's row count settles at the expected value. */
const waitFor = async (q, pred, label) => {
  for (let i = 0; i < 60; i++) { const r = await rows(q); if (pred(r)) { return r; } await sleep(250); }
  throw new Error('timed out waiting for: ' + label);
};
let failures = 0;
const check = (cond, msg) => { console.log((cond ? 'ok   ' : 'FAIL ') + msg); if (!cond) { failures++; } };

/* 0. clean slate */
for (const v of ['signal_1h', 'signal_5m', 'signal_1m']) { await exec('DROP MATERIALIZED VIEW IF EXISTS ' + v); }
for (const t of ['signal_raw', 'machine_state', 'production_event', 'alarm_event', 'quality_measure', 'plc_fact', 'plc_command', 'asset_health', 'sync_state', 'sim_truth']) {
  await exec('DROP TABLE IF EXISTS ' + t);
}

/* 1. apply twice — must be idempotent */
const stmts = splitSql(DDL);
for (let pass = 1; pass <= 2; pass++) { for (const s of stmts) { await exec(s); } }
check(true, 'DDL applies cleanly twice (' + stmts.length + ' statements)');

/* 2. ILP write in the driver's shape (measurement=table, tags=symbols, fields) + dedup on replay */
const P = 'ENT-ACME/SITE-DETROIT/AREA-ROLLFORM/LINE-RF/WC-RF01/RF01/RF01-STANDS/Stand1Torque';
const t0 = Date.UTC(2026, 9, 4, 12, 0, 0);
const line = (ms, v, q = 0) =>
  `signal_raw,site=SITE-DETROIT,area=AREA-ROLLFORM,line=LINE-RF,workunit=RF01,module=RF01-STANDS,signal=Stand1Torque,path=${P},src=live v=${v},q=${q}i,rt=${(ms + 40) * 1000}t ${ms}`;
const batch = [];
for (let i = 0; i < 120; i++) { batch.push(line(t0 + i * 1000, 50 + (i % 10))); }
batch.push(line(t0 + 120000, 999, -2138374144));    /* 0x808A0000 BadNotConnected, stored not dropped */
batch.push(line(t0 + 121000, 51, 1083179008));      /* 0x40900000 Uncertain/LastUsable */
await ilp(batch);
await ilp(batch);                                    /* replay: must converge, not duplicate */
const n = await waitFor('select count() c from signal_raw', r => r[0].c === 122, 'raw rows');
check(n[0].c === 122, 'replayed batch deduplicated (122 rows, not 244)');

/* 3. MV cascade + quality-aware aggregates */
await exec('REFRESH MATERIALIZED VIEW signal_1m INCREMENTAL');
const m1 = await waitFor("select * from signal_1m where ts = '2026-10-04T12:02:00.000000Z'", r => r.length === 1, 'signal_1m minute 3');
check(m1[0].n === 2 && m1[0].n_bad === 1 && m1[0].n_uncertain === 1, 'signal_1m counts bad/uncertain separately (n=2 bad=1 unc=1)');
check(m1[0].avg_v === null, 'signal_1m avg excludes bad/uncertain (no good samples -> null)');
await exec('REFRESH MATERIALIZED VIEW signal_5m INCREMENTAL');
const m5 = await waitFor('select * from signal_5m', r => r.length === 1 && r[0].n === 122, 'signal_5m');
check(Math.abs(m5[0].avg_v - 54.5) < 1e-9, 'signal_5m good-weighted mean = 54.5 (got ' + m5[0].avg_v + ')');
check(m5[0].max_v === 59, 'signal_5m max ignores the bad 999 spike');
await exec('REFRESH MATERIALIZED VIEW signal_1h INCREMENTAL');
const h1 = await waitFor('select * from signal_1h', r => r.length === 1, 'signal_1h');
check(h1[0].n === 122, 'signal_1h cascades from signal_5m');

/* 4. watermark query: latest ok row per stream; a failed run must not move it */
await ilp([
  `sync_state,stream=push5m window_start=${(t0) * 1000}t,window_end=${(t0 + 300000) * 1000}t,rows=10i,ok=t,run_id="a" ${t0 + 301000}`,
  `sync_state,stream=push5m window_start=${(t0 + 300000) * 1000}t,window_end=${(t0 + 600000) * 1000}t,rows=0i,ok=f,message="wan down",run_id="b" ${t0 + 601000}`,
  `sync_state,stream=facts window_start=${(t0) * 1000}t,window_end=${(t0 + 60000) * 1000}t,rows=3i,ok=t,run_id="c" ${t0 + 61000}`
]);
const wm = await waitFor('select stream, window_end from sync_state where ok latest on ts partition by stream order by stream',
  r => r.length === 2, 'watermarks');
check(wm.find(r => r.stream === 'push5m').window_end === '2026-10-04T12:05:00.000000Z', 'failed run does not advance the push5m watermark');

/* 5. positional bind parameters as the questdb driver's `query` sends them ($1..$n) are a PG-wire
      feature; /exec has none, so that half is proven by analytics/harness over PG wire. */

console.log(failures ? '\n' + failures + ' FAILED' : '\nall checks passed');
process.exit(failures ? 1 : 0);
