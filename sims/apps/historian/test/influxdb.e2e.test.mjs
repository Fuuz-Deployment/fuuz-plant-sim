/*
 * Against a real InfluxDB 3 Core (opt-in: HISTORIAN_E2E=1 or HISTORIAN_TEST_URL, see test/lib.mjs; `npm run test:e2e`):
 * every Fuuz flow (test/flows.mjs), and both feeders writing and resuming.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flowSuite } from './flows.mjs';
import { influxBackend, influxServer, influxWanted } from './lib.mjs';
import { run as runFeeder, lastFed } from '../src/feeder.ts';
import { runHf, lastRaw } from '../src/hf-feeder.ts';
import { minuteOf } from '../src/model.ts';
import { DB, RAW_DB } from '../src/schema.ts';

const skip = influxWanted() ? false : 'set HISTORIAN_E2E=1 (starts InfluxDB 3 Core) or HISTORIAN_TEST_URL';

flowSuite('influxdb', influxBackend, { skip });

test('feeders: backfill, resume after a restart, the 10 Hz table', { skip }, async () => {
  const s = await influxServer();
  try {
    const env = { HISTORIAN_URL: s.url, HISTORY_END: '2026-12-01T06:00:00Z', HISTORY_TTL_HOURS: '0', HISTORY_DAYS: '1', RESET: '1', SEED: '20261203' };
    const a = await runFeeder(env);
    assert.equal(a.status.state, 'ready');
    assert.equal(a.status.backfill.rows, 41 * 1440);
    assert.equal(await lastFed(s.idb), minuteOf(Date.parse('2026-12-01T05:59:00Z')));
    const b = await runFeeder({ ...env, RESET: '0', HISTORY_END: '2026-12-01T07:00:00Z' });
    assert.equal(b.status.backfill.rows, 41 * 61, 'a restart fills only the missing hour, and the last minute again');
    const [n] = await s.idb.query(DB, 'SELECT count(*) AS n FROM tag_history');
    assert.equal(Number(n.n), 41 * (1440 + 60));
    /* tag_raw keeps HF_TTL_HOURS (at least an hour): a recent minute */
    const end = Math.floor(Date.now() / 60000) * 60000 - 60000;
    const hf = await runHf({ HISTORIAN_URL: s.url, HF_END: new Date(end).toISOString(), HF_BACKFILL_MINUTES: '1', HF_RESET: '1' });
    assert.equal(hf.status.backfill.rows, 96 * 600);
    assert.equal(await lastRaw(s.idb), end - 100);
    const [r] = await s.idb.query(RAW_DB, "SELECT count(*) AS n, count(DISTINCT tag) AS tags FROM tag_raw");
    assert.deepEqual([Number(r.n), Number(r.tags)], [96 * 600, 96]);
  } finally { await s.stop(); }
});
