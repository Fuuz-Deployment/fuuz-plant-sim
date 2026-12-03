/*
 * Against a real QuestDB (questdb/questdb:10.0.1): the feeder's schema and backfill, every Fuuz flow check of
 * test/flows.mjs, and the feeder filling only the missing minutes after a restart. Skipped unless
 * HISTORIAN_TEST_URL points at a QuestDB or HISTORIAN_E2E=1 (starts one in Docker for the run and removes it):
 *
 *   npm run test:e2e
 *   HISTORIAN_TEST_URL=http://127.0.0.1:9124 npm test        (drops and refills the historian's tables there!)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flowSuite } from './flows.mjs';
import { questdbBackend, questdbWanted, TO, model, M1 } from './lib.mjs';
import { run, lastFed } from '../src/feeder.mjs';

const how = questdbWanted();
const skip = how ? false : 'set HISTORIAN_E2E=1 (Docker) or HISTORIAN_TEST_URL to run against a real QuestDB';
const backend = flowSuite('QuestDB', questdbBackend, { skip });

test('QuestDB: the feeder fills only what is missing, then reports ready', { skip }, async () => {
  const b = backend();
  assert.equal(await lastFed(b.qdb), M1 - 1);
  const end = new Date(Date.parse(TO) + 86400000).toISOString();
  const { server, status } = await run({ QDB_URL: b.url, QDB_USER: b.user, QDB_PASSWORD: b.password, HISTORY_END: end, HISTORY_DAYS: '10', STATUS_PORT: '0' });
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
