/*
 * testdb.mjs — the QuestDB the SQL and catch-up tests use. Defaults to a dedicated instance so the
 * tests never touch the scoring dataset:  tools/qdb-local.sh start agentF-test 9650
 * Override with QDB_TEST_HTTP / QDB_TEST_PG. When it is not reachable the tests skip.
 * The first run fills it with a 2-day metal-fab S backfill (the sim's own engine, in-process).
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Qdb } from '../../harness/qdb.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '..', '..', '..');
export const TEST_HTTP = process.env.QDB_TEST_HTTP || 'http://localhost:9650';
export const TEST_PG = process.env.QDB_TEST_PG || 'postgres://admin:quest@localhost:9651/qdb';
export const DATA_TO = Date.parse('2026-10-02T00:00:00Z');   /* Friday 00:00Z: Wed + Thu of data */
export const DATA_FROM = DATA_TO - 2 * 86400000;

export async function up() {
  try { return (await fetch(TEST_HTTP + '/exec?query=select%201')).ok; } catch { return false; }
}

export async function testQdb() {
  const q = new Qdb({ http: TEST_HTTP, pgUrl: TEST_PG });
  await q.applyDdl();
  const n = await q.query({ query: 'SELECT count() n FROM signal_raw', parameters: [] });
  if (Number(n[0].n) === 0) {
    const { runBackfill } = await import('../../../sim/src/backfill.mjs');
    const st = await runBackfill({ plantRoot: ROOT, type: 'metal-fab', size: 'S', seed: 11, from: DATA_FROM, to: DATA_TO, qdb: TEST_HTTP, faultRate: 1 });
    if (st.status !== 'done') { throw new Error('test backfill failed: ' + st.error); }
    for (const t of ['signal_raw', 'machine_state', 'quality_measure']) { await q.waitApplied(t, 60000); }
    /* materialised views refresh asynchronously: wait for signal_5m to reach the end of the data */
    const t0 = Date.now();
    for (;;) {
      const r = await q.query({ query: 'SELECT max(ts) ts FROM signal_5m', parameters: [] });
      if (r[0].ts && Date.parse(r[0].ts) >= DATA_TO - 600000) { break; }
      if (Date.now() - t0 > 120000) { throw new Error('signal_5m did not refresh'); }
      await new Promise(res => setTimeout(res, 500));
    }
  }
  return q;
}

/* drop the analytics outputs so a test starts from no watermark and no health state */
export async function resetAnalytics(q) {
  for (const t of ['asset_health', 'sync_state']) { await q.exec('DROP TABLE IF EXISTS ' + t); }
  await q.applyDdl();
}
