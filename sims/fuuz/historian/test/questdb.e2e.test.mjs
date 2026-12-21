/*
 * Against a real QuestDB (questdb/questdb:10.0.1), for what still runs on QuestDB here: the QuestDB-era historian's
 * feeder (factory-sim-historian v1.0.1) filling only the missing minutes after a restart, the high-rate table (hourly
 * partitions, TTL, dedup) and every check of the edge aggregation package (test/edge.mjs) on ten minutes of 10 Hz data.
 *
 * That historian is not in this repo: sims/apps/historian is the InfluxDB 3 historian (its own
 * test/influxdb.e2e.test.mjs), with a different feeder and no QuestDB backend. So these checks run only against a
 * checkout of the old release: HISTORIAN_QDB_DIR=<factory-sim-historian at v1.0.1, npm ci-ed> plus HISTORIAN_E2E=1
 * (starts a QuestDB in Docker for the run and removes it) or HISTORIAN_TEST_URL pointing at a QuestDB:
 *
 *   HISTORIAN_QDB_DIR=../factory-sim-historian npm run test:historian:e2e
 *   HISTORIAN_QDB_DIR=... HISTORIAN_TEST_URL=http://127.0.0.1:9124 node --test fuuz/historian/test/questdb.e2e.test.mjs
 *                                                                   (drops and refills the historian's tables there!)
 * Otherwise every test here skips with the reason. Port the edge checks to InfluxDB before that release is retired.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { edgeSuite, edgeModel, RAW_FROM, RAW_TO } from './edge.mjs';

const OLD = process.env.HISTORIAN_QDB_DIR ? path.resolve(process.env.HISTORIAN_QDB_DIR) : null;
const oldOk = OLD && fs.existsSync(path.join(OLD, 'src', 'feeder.mjs')) && fs.existsSync(path.join(OLD, 'test', 'lib.mjs'));
const want = () => (process.env.HISTORIAN_TEST_URL ? 'url' : process.env.HISTORIAN_E2E === '1' ? 'start' : null);
const skip = !OLD ? 'needs the QuestDB-era historian (factory-sim-historian v1.0.1, no longer in this repo): set HISTORIAN_QDB_DIR to a checkout of it'
  : !oldOk ? `HISTORIAN_QDB_DIR=${OLD} is not a factory-sim-historian v1.0.1 checkout (no src/feeder.mjs, test/lib.mjs)`
  : !want() ? 'set HISTORIAN_E2E=1 (Docker) or HISTORIAN_TEST_URL to run against a real QuestDB' : false;
const load = f => import(pathToFileURL(path.join(OLD, f)).href);
const { questdbBackend, TO, model, M1 } = skip ? {} : await load('test/lib.mjs');
const { run, lastFed } = skip ? {} : await load('src/feeder.mjs');
const { runHf, ensureHfSchema, fillRaw, rawApplied, lastRaw } = skip ? {} : await load('src/hf-feeder.mjs');
/* The package's flows (fuuz/flows.mjs) speak InfluxDB 3 now (Plant Sim Historian 0.2.0); sims/apps/historian runs
   them against a real InfluxDB (test/influxdb.e2e.test.mjs). The edge package (fuuz-edge) still reads QuestDB. */
let qdbBackend = null;
const backend = () => qdbBackend;
before(async () => { if (!skip) { qdbBackend = await questdbBackend(); } });
after(async () => { if (qdbBackend) { await qdbBackend.stop(); } });

test('QuestDB: the feeder fills only what is missing, then reports ready', { skip }, async () => {
  const b = backend();
  assert.equal(await lastFed(b.qdb), M1 - 1);
  const end = new Date(Date.parse(TO) + 86400000).toISOString();
  const { server, status } = await run({ QDB_URL: b.url, QDB_USER: b.user, QDB_PASSWORD: b.password, HISTORY_END: end, HISTORY_DAYS: '10', HISTORY_TTL_HOURS: '0', STATUS_PORT: '0' });
  try {
    assert.equal(status.state, 'ready');
    assert.equal(status.live, false);
    assert.equal(status.backfill.from, TO);
    assert.equal(status.backfill.rows, model.generate(M1, M1 + 1440).rows.length);
    assert.equal(await lastFed(b.qdb), M1 + 1439);
    const port = server.address().port;
    const h = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(h.status, 200);
    const tags = await b.qdb.rows('SELECT count() AS n FROM tags');
    assert.equal(tags[0].n, 41);
  } finally { server.close(); }
});

/* the edge package's checks, on tag_raw in the same QuestDB */
edgeSuite('QuestDB', async () => {
  /* the root before hooks start together: wait for the QuestDB above */
  for (let i = 0; i < 600 && !backend(); i++) { await new Promise(r => setTimeout(r, 200)); }
  const b = backend();
  await ensureHfSchema(b.qdb, { reset: true, ttlHours: 4 });
  await fillRaw(b.qdb, edgeModel, RAW_FROM, RAW_TO);
  await rawApplied(b.qdb);
  return { url: b.url, password: b.password };
}, { skip });

test('QuestDB: the high-rate feeder makes tag_raw (hourly, TTL), fills its backfill and resumes after the last sample', { skip }, async () => {
  const b = backend();
  /* right after a DROP / CREATE the WAL view can lag: wait for the count to settle on what was written */
  const countRaw = async want => {
    let n;
    for (let i = 0; i < 100; i++) { n = (await b.qdb.rows('SELECT count() AS n FROM tag_raw'))[0].n; if (n === want) { break; } await new Promise(r => setTimeout(r, 200)); }
    return n;
  };
  const env = { QDB_URL: b.url, QDB_USER: b.user, QDB_PASSWORD: b.password, HF_RESET: '1', HF_ASSETS: '2', HF_RATE_HZ: '10', HF_TTL_HOURS: '6',
    HF_BACKFILL_MINUTES: '2', HF_END: '2026-12-02T08:00:00Z', STATUS_PORT: '0' };
  const first = await runHf(env);
  first.server.close();
  assert.equal(first.status.state, 'ready');
  assert.equal(first.status.backfill.rows, 24 * 10 * 120);
  await rawApplied(b.qdb);
  assert.equal(await countRaw(24 * 10 * 120), 24 * 10 * 120);
  const [t] = await b.qdb.rows("SELECT partitionBy, ttlValue, ttlUnit, dedup FROM tables() WHERE table_name = 'tag_raw'");
  assert.equal(t.partitionBy, 'HOUR');
  assert.equal(t.dedup, true);
  assert.equal(`${t.ttlValue} ${t.ttlUnit}`.toUpperCase(), '6 HOUR');
  /* a restart a minute later fills only that minute */
  const second = await runHf({ ...env, HF_RESET: '0', HF_END: '2026-12-02T08:01:00Z' });
  second.server.close();
  assert.equal(second.status.backfill.rows, 24 * 10 * 60);
  await rawApplied(b.qdb);
  assert.equal(await countRaw(24 * 10 * 180), 24 * 10 * 180);
  assert.equal(await lastRaw(b.qdb), Date.parse('2026-12-02T08:01:00Z') - 100);
});
