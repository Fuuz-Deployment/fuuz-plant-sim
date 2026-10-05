/*
 * sql.test.mjs — every analytics SQL file against a real QuestDB 10.0.1 (the test instance; skipped
 * when it is not running): declared parameters bind, the statement runs, and the numbers are right
 * where they can be recomputed independently from signal_raw.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { up, testQdb, DATA_FROM } from './lib/testdb.mjs';
import { SQL_DIR, sql, queryPayload } from '../harness/files.mjs';
import { runContext } from '../harness/sqlfile.mjs';

const T = DATA_FROM + 40 * 3600000;   /* Thursday 16:00Z */
const ctx = { ...runContext({ tEval: T, windowStart: T - 3600000, windowEnd: T }), cursor: new Date(T - 3600000).toISOString(), limit: 50 };

test('every SQL file declares its parameters and runs', { timeout: 300000 }, async t => {
  if (!(await up())) { t.skip('test QuestDB not running'); return; }
  const q = await testQdb();
  for (const f of fs.readdirSync(SQL_DIR).filter(x => x.endsWith('.sql'))) {
    const name = f.replace(/\.sql$/, '');
    const s = sql(name);
    const declared = [...s.text.matchAll(/\$(\d+)/g)].map(m => Number(m[1]));
    assert.ok(declared.every(n => n <= s.params.length), name + ': every $n used is declared');
    const t0 = Date.now();
    const rows = await q.query(queryPayload(name, ctx));
    t.diagnostic(`${name}: ${rows.length} rows in ${Date.now() - t0} ms`);
    if (/^(features_level|features_scatter|usage_counters|aggregate_5m)$/.test(name)) { assert.ok(rows.length > 0, name + ' returns rows'); }
  }
  await q.close();
});

test('features_scatter: the pooled hourly sd equals the sd of the raw good samples', { timeout: 120000 }, async t => {
  if (!(await up())) { t.skip('test QuestDB not running'); return; }
  const q = await testQdb();
  const rows = await q.query(queryPayload('features_scatter', ctx));
  const r = rows.find(x => x.h0 > 0 && x.a0 > -2 && !/Count|Minutes|Hours/.test(x.signal));
  assert.ok(r, 'a scatter row with a recent hour');
  const hStart = new Date(T + Math.round(r.a0 * 3600000)).toISOString();
  const hEnd = new Date(Date.parse(hStart) + 3600000).toISOString();
  /* minutes holding any bad/uncertain sample are excluded by the view query: do the same on raw */
  const raw = await q.query({
    query: `
SELECT stddev_samp(v) sd, count() n FROM signal_raw WHERE path = $1 AND ts >= $2 AND ts < $3 AND q >= 0 AND q < 1073741824 AND v IS NOT NULL`,
    parameters: [{ value: r.path }, { value: hStart }, { value: hEnd }]
  });
  const bad = await q.query({ query: 'SELECT count() n FROM signal_raw WHERE path = $1 AND ts >= $2 AND ts < $3 AND NOT (q >= 0 AND q < 1073741824)', parameters: [{ value: r.path }, { value: hStart }, { value: hEnd }] });
  if (Number(bad[0].n) > 0) { t.diagnostic('hour has bad samples; skipping the exact comparison'); await q.close(); return; }
  assert.ok(Math.abs(raw[0].sd - r.h0) <= 1e-6 * Math.max(1, raw[0].sd), `pooled ${r.h0} vs raw ${raw[0].sd} (${r.signal})`);
  await q.close();
});

test('aggregate_5m: bucket stats equal a direct computation on signal_raw', { timeout: 120000 }, async t => {
  if (!(await up())) { t.skip('test QuestDB not running'); return; }
  const q = await testQdb();
  const rows = await q.query(queryPayload('aggregate_5m', ctx));
  const w = rows.find(x => x.k === 'w' && Number(x.n) > 3 && Number(x.n_bad) === 0 && x.avg_v !== null);
  assert.ok(w);
  const end = new Date(Date.parse(w.ts) + 300000).toISOString();
  const raw = await q.query({ query: 'SELECT avg(v) a, min(v) mn, max(v) mx, count() n FROM signal_raw WHERE path = $1 AND ts >= $2 AND ts < $3', parameters: [{ value: w.path }, { value: w.ts }, { value: end }] });
  assert.ok(Math.abs(raw[0].a - w.avg_v) < 1e-9 * Math.max(1, Math.abs(raw[0].a)));
  assert.equal(raw[0].mn, w.min_v); assert.equal(raw[0].mx, w.max_v); assert.equal(String(raw[0].n), String(w.n));
  await q.close();
});

test('features_level: only running, settled buckets count', { timeout: 120000 }, async t => {
  if (!(await up())) { t.skip('test QuestDB not running'); return; }
  const q = await testQdb();
  const rows = await q.query(queryPayload('features_level', ctx));
  const r = rows.find(x => Number(x.n24) > 0);
  assert.ok(r);
  /* the WorkUnit's Running/Slow minutes in the last 24 h bound the counted 5-minute buckets */
  const st = await q.query({ query: "SELECT ts, state FROM machine_state WHERE workunit = $1 AND ts < $2 ORDER BY ts", parameters: [{ value: r.workunit }, { value: new Date(T).toISOString() }] });
  let runMin = 0;
  for (let k = 0; k < st.length; k++) {
    const a = Math.max(Date.parse(st[k].ts), T - 86400000);
    const b = k + 1 < st.length ? Date.parse(st[k + 1].ts) : T;
    if (b > a && (st[k].state === 'Running' || st[k].state === 'Slow')) { runMin += (b - a) / 60000; }
  }
  assert.ok(Number(r.n24) * 5 <= runMin + 5, `${r.n24} buckets ≤ ${Math.round(runMin)} running minutes / 5`);
  for (const x of rows) { if (x.bm !== null) { assert.equal(typeof x.bm, 'number'); } }
  await q.close();
});
