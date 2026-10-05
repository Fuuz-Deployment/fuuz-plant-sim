/*
 * v13.test.mjs — edge store monitoring and the offline model (contracts/harness-api.md § v1.3):
 *   the offline-budget arithmetic (fixed inputs), the netctl link probe (a tiny fake /wan server),
 *   and the facts stream through a cloud outage (exactly once, at the configured rate) on QuestDB.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { computeBudget, STREAM_SOURCES } from '../harness/budget.mjs';
import { Link } from '../harness/link.mjs';
import { Sink } from '../harness/sink.mjs';
import { FactsForwarder } from '../harness/facts.mjs';
import { IngestMonitor, parseMemoryMetrics } from '../harness/ingest.mjs';
import { up, testQdb, resetAnalytics, TEST_HTTP, DATA_FROM, DATA_TO } from './lib/testdb.mjs';

test('offline budget: headroom, retention limit, catch-up hours', () => {
  const b = computeBudget({
    freeBytes: 120e9, reserveBytes: 20e9, growthBytesPerDay: 4e9, outageH: 22, writeRate: 50, ingestRowsPerSec: 300,
    scheduleSec: 300, maxChunkMin: 60,
    retention: [
      { stream: 'health', source: 'asset_health', ttlDays: null, lookbackDays: 0 },
      { stream: 'usage', source: 'signal_5m', ttlDays: 180, lookbackDays: 14 },
      { stream: 'aggregate', source: 'signal_1m', ttlDays: 30, lookbackDays: 1 },
      { stream: 'facts', source: 'plc_fact', ttlDays: null, lookbackDays: 0 }
    ],
    rowsPerHour: { health: 100, usage: 400, aggregate: 1800000 }, factsArrivalPerSec: 10
  });
  assert.equal(b.disk.headroomDays, 25);                                  /* (120 − 20) / 4 */
  assert.deepEqual(b.retention.map(r => r.limitDays), [null, 166, 29, null]);
  assert.equal(b.maxOfflineDays, 25); assert.equal(b.limitedBy, 'disk');
  const by = Object.fromEntries(b.catchUp.map(c => [c.stream, c]));
  assert.equal(by.usage.hours, 2);                                        /* 22 × 300 / (3600 − 300) */
  assert.equal(by.aggregate.hours, 220);                                  /* rows bound: 1.8e6 × 22 / 50 / 3600 */
  assert.equal(by.facts.backlogRows, 792000); assert.equal(by.facts.hours, 5.5);   /* 792000 / (50 − 10) / 3600 */
  assert.equal(b.catchUpHours, 220);
  const r = computeBudget({ freeBytes: 1e12, reserveBytes: 0, growthBytesPerDay: 1e9, outageH: 1, writeRate: 5, ingestRowsPerSec: 0, scheduleSec: 300, maxChunkMin: 60,
    retention: [{ stream: 'aggregate', source: 'signal_1m', ttlDays: 30, lookbackDays: 1 }, { stream: 'facts', source: 'plc_fact', ttlDays: null }], rowsPerHour: {}, factsArrivalPerSec: 8 });
  assert.equal(r.limitedBy, 'retention:aggregate'); assert.equal(r.maxOfflineDays, 29);
  assert.equal(r.catchUp.find(c => c.stream === 'facts').hours, null, 'arrivals faster than the write rate never drain');
  assert.equal(r.catchUpHours, null);
  assert.ok(r.assumptions.some(a => /never drains/.test(a)));
  assert.deepEqual(Object.keys(STREAM_SOURCES).sort(), ['aggregate', 'facts', 'health', 'quality', 'usage']);
});

test('QuestDB memory gauges from Prometheus text; null when missing or unreachable', async () => {
  const text = '# HELP x\nquestdb_memory_mem_used 189133560\nquestdb_memory_rss 1494958080\nquestdb_memory_jvm_free 853854592\nquestdb_memory_jvm_total 1007157248\nquestdb_memory_jvm_max 14941159424\n';
  assert.deepEqual(parseMemoryMetrics(text), { jvmUsedBytes: 1007157248 - 853854592, jvmMaxBytes: 14941159424, nativeBytes: 189133560 });
  assert.equal(parseMemoryMetrics('questdb_memory_mem_used 1\n'), null);
  const m = new IngestMonitor({ qdb: null, metricsUrl: 'http://127.0.0.1:9/metrics' });
  assert.equal(await m.memory(), null);
});

test('link: netctl /wan down stops forwarding; unreachable means up', async () => {
  let state = 'up';
  const srv = http.createServer((req, res) => { res.writeHead(req.url === '/wan' ? 200 : 404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ state })); });
  await new Promise(r => srv.listen(0, r));
  const sink = new Sink();
  const link = new Link({ sink, netctlUrl: 'http://127.0.0.1:' + srv.address().port, pollMs: 0 });
  try {
    assert.deepEqual((await link.state()).up, true);
    state = 'down';
    const d = await link.state();
    assert.equal(d.up, false); assert.equal(d.source, 'netctl');
    await assert.rejects(link.assertUp(), /WAN down/);
    state = 'up';
    sink.setOffline(true);
    assert.equal((await link.state()).source, 'sink');
    sink.setOffline(false);
    assert.equal((await link.state()).up, true);
    /* polled at most every pollMs: a fresh answer is not fetched inside the interval */
    const slow = new Link({ sink, netctlUrl: 'http://127.0.0.1:' + srv.address().port, pollMs: 5000 });
    assert.equal((await slow.state()).up, true);
    state = 'down';
    assert.equal((await slow.state()).up, true, 'cached for 5 s');
  } finally { srv.close(); }
  const gone = new Link({ sink, netctlUrl: 'http://127.0.0.1:9', pollMs: 0, timeoutMs: 300 });
  assert.equal((await gone.state()).up, true, 'unreachable netctl = up');
  assert.equal(gone.netctlReachable, false);
});

test('facts stream: outage, growing backlog, rate-limited drain, exactly once', { timeout: 300000 }, async t => {
  if (!(await up())) { t.skip('test QuestDB not running'); return; }
  const q = await testQdb();
  await resetAnalytics(q);
  /* facts that arrive DURING the outage (fixed ts/seq: re-runs upsert the same rows) */
  const base = DATA_TO + 3600000;
  const extra = Array.from({ length: 120 }, (_, k) => `plc_fact,workunit=TEST-WU,type=Count,src=test seq=${k + 1}i,fact_id="TEST-WU:${k + 1}",payload="{}",rt=${(base + k * 1000) * 1000}t ${base + k * 1000}`).join('\n') + '\n';
  const existed = Number((await q.query({ query: "SELECT count() n FROM plc_fact WHERE workunit = 'TEST-WU'", parameters: [] }))[0].n);
  const total = Number((await q.query({ query: 'SELECT count() n FROM plc_fact WHERE ts > $1 AND workunit != $2', parameters: [{ value: new Date(DATA_FROM).toISOString() }, { value: 'TEST-WU' }] }))[0].n);
  const sink = new Sink();
  const link = new Link({ sink, netctlUrl: null });
  const rate = 100;
  const f = new FactsForwarder({ qdb: q, sink, link, rate, startAt: DATA_FROM, clock: async () => base + 7200000 });
  await f.init();
  const first = await f.tick({ elapsedSec: 10 });
  assert.equal(first.ok, true); assert.ok(first.rows > 0 && first.rows <= rate * 10);

  sink.setOffline(true);
  const before = (await f.backlog()).rows;
  const down = await f.tick({ elapsedSec: 10 });
  assert.equal(down.ok, false); assert.match(down.message, /link down \(sink\)/);
  const w = await fetch(TEST_HTTP + '/write?precision=ms', { method: 'POST', body: extra });
  assert.equal(w.status, 204);
  await q.waitApplied('plc_fact');
  const grown = (await f.backlog()).rows;
  assert.equal(grown, before + 120 - existed, 'the backlog grows while the link is down');
  assert.equal(sink.windows.filter(x => x.stream === 'facts').length, 1, 'nothing forwarded while down');

  sink.setOffline(false);
  const ticks = [];
  for (let k = 0; k < 500; k++) {
    const r = await f.tick({ elapsedSec: 10 });
    assert.equal(r.ok, true, r.message);
    if (!r.rows) { break; }
    ticks.push(r.rows);
  }
  t.diagnostic(`drained ${grown} facts in ${ticks.length} ticks of ≤ ${rate * 10} rows (10 s at ${rate}/s): [${ticks.slice(0, 6).join(', ')}${ticks.length > 6 ? ', …' : ''}]`);
  for (const n of ticks) { assert.ok(n <= rate * 10, 'at most the rate budget per tick: ' + n); }
  assert.ok(ticks.length >= Math.ceil(grown / (rate * 10)), 'the drain takes backlog ÷ (rate × tick) ticks');
  assert.equal((await f.backlog()).rows, 0);
  /* exactly once, per WorkUnit in seq order */
  const delivered = [...sink.records.facts.values()];   /* insertion order = delivery order */
  assert.equal(delivered.length, total + 120);
  for (const [k, n] of sink.pushCount) { if (k.startsWith('facts|')) { assert.equal(n, 1, 'delivered once: ' + k); } }
  const lastSeq = new Map();
  for (const r of delivered) { assert.ok(r.seq > (lastSeq.get(r.workunit) ?? -1), r.workunit + ' in seq order'); lastSeq.set(r.workunit, r.seq); }
  /* the cursor lives in sync_state and a fresh forwarder resumes from it */
  await q.waitApplied('sync_state');
  const f2 = new FactsForwarder({ qdb: q, sink, link, rate, clock: async () => base + 7200000 });
  await f2.init();
  assert.equal(f2.cursor, base + 119000);
  assert.equal((await f2.tick({ elapsedSec: 10 })).rows, 0);
  const s = await f.stream();
  assert.ok(s.lastCatchUp && s.lastCatchUp.finishedAt, 'lastCatchUp recorded');
  assert.equal(s.lastCatchUp.rows, grown);
  assert.equal(s.waitingRows, 0);
  await q.close();
});
