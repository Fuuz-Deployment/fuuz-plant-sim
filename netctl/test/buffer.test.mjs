/* The store-and-forward view: a SQLite queue with the gateway's own schema fills during a cut and drains after it. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { readQueue, createBufferMonitor, QUEUE_FILE } from '../src/buffer.mjs';
import { createNetctl } from '../src/server.mjs';

const SUB = 'bootcamp.simsMesOpcua.MesTimeBuffered';

/* The schema the gateway creates (bootcamp-gw, 2026.9). */
function gatewayQueue(dir) {
  const db = new DatabaseSync(path.join(dir, QUEUE_FILE));
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE "SubscriptionCache" ("id" INTEGER NOT NULL, "subscription_id" TEXT NOT NULL, "occuredAt" TEXT NOT NULL,
      "data" TEXT NOT NULL, PRIMARY KEY("id" AUTOINCREMENT))`);
  const ins = db.prepare('INSERT INTO SubscriptionCache (subscription_id, occuredAt, data) VALUES (?, ?, ?)');
  return {
    db,
    collect(sub, at, value) { ins.run(sub, at, JSON.stringify({ value, nodeId: 'ns=1;s=MES/Info/MesTime' })); },
    sendOldest(n) { db.prepare('DELETE FROM SubscriptionCache WHERE id IN (SELECT id FROM SubscriptionCache ORDER BY id LIMIT ?)').run(n); }
  };
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'netctl-sf-'));
const sec = i => new Date(Date.UTC(2026, 11, 4, 14, 0, i)).toISOString();

test('readQueue: no file yet is reported, not thrown', async () => {
  const q = await readQueue(path.join(tmp(), QUEUE_FILE));
  assert.equal(q.available, false);
  assert.match(q.reason, /no queue file/);
});

test('readQueue: backlog, queued, sent, per subscription and the newest values', async () => {
  const dir = tmp(); const g = gatewayQueue(dir);
  for (let i = 0; i < 30; i++) { g.collect(SUB, sec(i), sec(i)); }
  g.collect('other.sub', sec(5), 42);
  g.sendOldest(10);
  const q = await readQueue(path.join(dir, QUEUE_FILE), { recent: 3 });
  assert.equal(q.available, true);
  assert.equal(q.queued, 31);
  assert.equal(q.backlog, 21);
  assert.equal(q.sent, 10);
  assert.deepEqual(q.subscriptions.map(s => [s.id, s.count]), [[SUB, 20], ['other.sub', 1]]);
  assert.equal(q.subscriptions[0].oldest, sec(10));
  assert.equal(q.oldest, sec(5));
  assert.equal(q.newest, sec(29));
  assert.deepEqual(q.recent.map(r => r.id), [31, 30, 29]);
  assert.equal(q.recent[1].value, sec(29));
  assert.equal(q.recent[1].nodeId, 'ns=1;s=MES/Info/MesTime');
  g.db.close();
});

test('monitor: the backlog climbs during a cut and drains after it, with rates', async () => {
  const dir = tmp(); const g = gatewayQueue(dir);
  let clock = Date.parse(sec(0));
  const m = createBufferMonitor({ dir, rateWindow: 3, now: () => clock });
  /* cut: 1 value a second collected, nothing sent */
  for (let i = 0; i < 6; i++) { g.collect(SUB, sec(i), sec(i)); await m.sample(); clock += 1000; }
  let s = m.snapshot();
  assert.equal(s.backlog, 6);
  assert.equal(s.outPerSec, 0);
  assert.equal(s.inPerSec, 1);
  assert.ok(s.oldestAgeSec >= 5);
  /* restore: 3 values a second go out, 1 still comes in */
  for (let i = 6; i < 9; i++) { g.collect(SUB, sec(i), sec(i)); g.sendOldest(3); await m.sample(); clock += 1000; }
  s = m.snapshot();
  assert.equal(s.backlog, 0);
  assert.equal(s.sent, 9);
  assert.equal(s.outPerSec, 3);
  assert.deepEqual(s.history.map(h => h.backlog), [1, 2, 3, 4, 5, 6, 4, 2, 0]);
  /* above 2 from the 3rd sample, peak 6 at the 6th, back to 2 two seconds later */
  assert.equal(s.settled, true);
  assert.deepEqual({ ...s.lastDrain, at: undefined }, { peak: 6, values: 6, bufferedSec: 3, drainSec: 2, at: undefined });
  g.db.close();
});

test('monitor without GATEWAY_DATA_DIR says how to fix it', async () => {
  const m = createBufferMonitor({ dir: '' });
  await m.sample();
  assert.match(m.snapshot().reason, /GATEWAY_DATA_DIR/);
});

test('HTTP: GET /buffer?fresh and GET /ui', async () => {
  const dir = tmp(); const g = gatewayQueue(dir);
  g.collect(SUB, sec(1), sec(1));
  const n = createNetctl({ exec: async () => ({ code: 1, stdout: '', stderr: '' }), log: { log() {}, warn() {}, error() {} }, buffer: createBufferMonitor({ dir }) });
  const srv = http.createServer(n.handler);
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + srv.address().port;
  try {
    const b = await (await fetch(base + '/buffer?fresh')).json();
    assert.equal(b.available, true);
    assert.equal(b.backlog, 1);
    assert.equal(b.subscriptions[0].id, SUB);
    const ui = await fetch(base + '/ui');
    assert.match(ui.headers.get('content-type'), /text\/html/);
    const html = await ui.text();
    assert.match(html, /Store-and-forward queue/);
    assert.match(html, /fetch\('buffer'\)/);
  } finally { srv.close(); g.db.close(); }
});
