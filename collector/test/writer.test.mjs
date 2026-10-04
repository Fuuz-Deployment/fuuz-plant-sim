/* IlpWriter against a fake ILP endpoint: batching, outage buffering + backoff + drain, bounded
   memory with drop counts, event priority, and isolation of a poison line (400). */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { IlpWriter } from '../src/writer.mjs';

const quiet = { log() {}, warn() {}, error() {} };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (pred, ms = 5000) => { const t = Date.now() + ms; while (Date.now() < t) { if (pred()) { return true; } await sleep(20); } return false; };

async function fakeIlp() {
  const st = { mode: 'ok', requests: 0, lines: [], bodies: [] };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      st.requests++;
      if (st.mode === 'down') { res.writeHead(503); return res.end('unavailable'); }
      const lines = body.split('\n').filter(Boolean);
      if (lines.some(l => l.includes('POISON'))) {
        res.writeHead(400, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ code: 'invalid', message: 'failed to parse line protocol: cast error' }));
      }
      st.bodies.push(lines.length);
      st.lines.push(...lines);
      res.writeHead(204); res.end();
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { st, url: 'http://127.0.0.1:' + server.address().port, close: () => new Promise(r => { server.closeAllConnections(); server.close(r); }) };
}

test('batches by size and by time; per-table accounting and rows/s', async t => {
  const f = await fakeIlp();
  t.after(() => f.close());
  const w = new IlpWriter({ url: f.url, batchRows: 100, flushMs: 300, log: quiet }).start();
  for (let i = 0; i < 250; i++) { w.push('signal_raw', `signal_raw v=${i} ${i + 1}`); }
  w.push('plc_fact', 'plc_fact seq=1i 1');
  assert.ok(await until(() => f.st.lines.length === 251));
  assert.ok(Math.max(...f.st.bodies) <= 100, 'no request larger than batchRows');
  const s = w.stats();
  assert.deepEqual(s.written.byTable, { signal_raw: 250, plc_fact: 1 });
  assert.equal(s.buffer.rows, 0);
  assert.ok(s.rowsPerSec.total > 0 && s.rowsPerSec.byTable.signal_raw > 0);
  await w.stop();
});

test('event-class rows are flushed before raw signals', async t => {
  const f = await fakeIlp();
  t.after(() => f.close());
  const w = new IlpWriter({ url: f.url, batchRows: 1000, flushMs: 200, log: quiet });
  for (let i = 0; i < 50; i++) { w.push('signal_raw', `signal_raw v=${i} ${i + 1}`); }
  w.push('plc_fact', 'plc_fact seq=1i 1');
  w.start();
  assert.ok(await until(() => f.st.lines.length === 51));
  assert.equal(f.st.lines[0], 'plc_fact seq=1i 1');
  await w.stop();
});

test('QuestDB down: rows stay buffered, backoff grows, everything drains in order on recovery', async t => {
  const f = await fakeIlp();
  t.after(() => f.close());
  f.st.mode = 'down';
  const w = new IlpWriter({ url: f.url, batchRows: 50, flushMs: 50, backoffMinMs: 50, backoffMaxMs: 200, log: quiet }).start();
  for (let i = 0; i < 120; i++) { w.push('signal_raw', `signal_raw v=${i} ${i + 1}`); }
  assert.ok(await until(() => w.consecutiveFailures >= 3));
  const s = w.stats();
  assert.equal(s.up, false);
  assert.equal(s.buffer.rows, 120);
  assert.match(s.lastError.message, /HTTP 503/);
  assert.ok(s.backoffMs >= 100);
  f.st.mode = 'ok';
  assert.ok(await until(() => f.st.lines.length === 120, 5000));
  assert.deepEqual(f.st.lines.map(l => +l.split(' ')[2]), Array.from({ length: 120 }, (_, i) => i + 1), 'order preserved');
  assert.equal(w.stats().up, true);
  assert.equal(w.stats().dropped.total, 0);
  await w.stop();
});

test('bounded buffer: oldest signals dropped and counted; events kept under their own cap', async () => {
  const w = new IlpWriter({ url: 'http://127.0.0.1:1', batchRows: 10, flushMs: 1e6, maxSignalRows: 100, maxEventRows: 20, log: quiet });
  w.gate = () => false;   /* nothing in flight: pure buffer accounting */
  for (let i = 0; i < 1000; i++) { w.push('signal_raw', `signal_raw v=${i} ${i + 1}`); }
  for (let i = 0; i < 25; i++) { w.push('plc_fact', `plc_fact seq=${i}i ${i + 1}`); }
  const s = w.stats();
  assert.equal(s.buffer.signalRows, 100);
  assert.equal(s.buffer.eventRows, 20);
  assert.deepEqual(s.dropped.byTable, { signal_raw: 900, plc_fact: 5 });
  assert.equal(w.signals.shift().l, 'signal_raw v=900 901', 'the oldest were dropped, the newest kept');
  await w.stop({ drain: false });
});

test('connection refused counts as down, not a crash', async () => {
  const w = new IlpWriter({ url: 'http://127.0.0.1:1', batchRows: 10, flushMs: 10, backoffMinMs: 10, log: quiet }).start();
  w.push('signal_raw', 'signal_raw v=1 1');
  assert.ok(await until(() => w.consecutiveFailures >= 1));
  assert.match(w.stats().lastError.message, /ECONNREFUSED|fetch failed/);
  await w.stop({ drain: false });
});

test('a 400 isolates the poison line, drops it as rejected, writes the rest', async t => {
  const f = await fakeIlp();
  t.after(() => f.close());
  const w = new IlpWriter({ url: f.url, batchRows: 64, flushMs: 20, log: quiet }).start();
  for (let i = 0; i < 40; i++) { w.push('signal_raw', `signal_raw v=${i} ${i + 1}`); }
  w.push('alarm_event', 'alarm_event POISON=1 5');
  for (let i = 40; i < 60; i++) { w.push('signal_raw', `signal_raw v=${i} ${i + 1}`); }
  assert.ok(await until(() => f.st.lines.length === 60));
  const s = w.stats();
  assert.deepEqual(s.rejected.byTable, { alarm_event: 1 });
  assert.equal(s.buffer.rows, 0);
  assert.equal(s.lastError.status, 400);
  await w.stop();
});
