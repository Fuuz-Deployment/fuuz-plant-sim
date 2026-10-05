/*
 * catchup.test.mjs — the local rehearsal of the 5-minute half of the WAN-cut demo.
 *
 * Live-ish: a controlled sim clock advances 5 minutes per run over real backfilled data. The sink goes
 * offline for 30 runs (2.5 h), comes back, and the harness catches up. Asserted, per stream:
 *   - every window is delivered exactly once (delivered windows tile the timeline: no gap, no overlap);
 *   - ids are stable (each aggregate/quality id is delivered once; each signal episode keeps its id);
 *   - the watermark never skips (each ok sync_state row starts where the previous ok row ended);
 *   - the outage drains in maxChunk steps (catch-up runs ≤ maxChunk each, ceil(backlog / maxChunk) runs);
 *   - health keeps evaluating locally during the outage; lastCatchUp records the drain.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { up, testQdb, resetAnalytics, DATA_FROM } from './lib/testdb.mjs';
import { Sink } from '../harness/sink.mjs';
import { Harness, STREAMS } from '../harness/streams.mjs';
import { loadPlantConfig } from '../harness/config.mjs';

const FIVE = 300000;
const iso = ms => new Date(ms).toISOString();

test('catch-up after a cloud outage: exactly once, stable ids, no skipped watermark, maxChunk steps', { timeout: 900000 }, async t => {
  if (!(await up())) { t.skip('test QuestDB not running (tools/qdb-local.sh start agentF-test 9650)'); return; }
  const q = await testQdb();
  await resetAnalytics(q);
  const cfg = await loadPlantConfig({ type: 'metal-fab', size: 'S' });
  let now = DATA_FROM + 36 * 3600000 + 120000;       /* Thursday 12:02Z sim time: plenty of baseline */
  const start = now - 120000 - 30 * 60000;           /* first watermark: 30 min of backlog */
  const sink = new Sink();
  const h = new Harness({ qdb: q, sink, cfg, clock: async () => now, maxChunkMin: 60, startAt: start });
  await h.init();
  const runs = [];
  const step = async () => { const r = await h.run(); runs.push({ now, offline: sink.offline, r }); now += FIVE; return r; };

  /* online: the 30-minute backlog in one run, then one window per run */
  for (let k = 0; k < 3; k++) { const r = await step(); for (const s of STREAMS) { assert.equal(r[s].ok, true, s + ': ' + r[s].message); } }
  assert.equal(runs[0].r.aggregate.windows, 6);
  assert.equal(runs[1].r.aggregate.windows, 1);
  const evalBefore = h.lastEvalTs;

  /* outage: 30 runs (2.5 h of sim time) */
  sink.setOffline(true);
  const wmAtCut = Object.fromEntries(STREAMS.map(s => [s, h.wm.get(s)]));
  for (let k = 0; k < 30; k++) {
    const r = await step();
    for (const s of STREAMS) { assert.equal(r[s].ok, false, s + ' must fail while offline'); }
  }
  for (const s of STREAMS) { assert.equal(h.wm.get(s), wmAtCut[s], s + ': the watermark holds while offline'); }
  assert.ok(h.lastEvalTs > evalBefore + 2 * 3600000, 'health keeps evaluating locally during the outage');
  const streamsOffline = await h.streams();
  for (const s of streamsOffline) { assert.ok(s.pendingWindows >= 29, s.stream + ' backlog visible: ' + s.pendingWindows); }
  const pend = await h.signals();
  assert.ok(Array.isArray(pend.open) && Array.isArray(pend.pending));

  /* restore: drain in maxChunk steps while the clock keeps moving */
  sink.setOffline(false);
  const backlog = Object.fromEntries(STREAMS.map(s => [s, Math.floor((Math.floor((now - 120000) / FIVE) * FIVE - h.wm.get(s)) / FIVE)]));
  const catchRuns = [];
  for (let k = 0; k < 10; k++) {
    const r = await step();
    catchRuns.push(r);
    for (const s of STREAMS) { assert.equal(r[s].ok, true, s + ': ' + r[s].message); assert.ok(r[s].windows <= 12, s + ' drains at most maxChunk (12 windows) per run'); }
    if (STREAMS.every(s => r[s].windows <= 1)) { break; }
  }
  for (const s of STREAMS) {
    const big = catchRuns.filter(r => r[s].windows > 1).length;
    /* the clock keeps moving 5 min per run while draining, so allow one extra run */
    const min = Math.ceil(backlog[s] / 12);
    t.diagnostic(`${s}: backlog ${backlog[s]} windows at restore → drained in ${big} runs of ≤ 12 windows: [${catchRuns.map(r => r[s].windows).join(', ')}]`);
    assert.ok(big >= min && big <= min + 1, s + ': backlog of ' + backlog[s] + ' windows drained in ' + big + ' maxChunk runs (expected ' + min + '…' + (min + 1) + ')');
  }
  const st = await h.streams();
  for (const s of st) {
    assert.ok(s.lastCatchUp, s.stream + ' has a lastCatchUp record');
    assert.ok(s.lastCatchUp.windows >= 30, s.stream + ' catch-up drained the outage: ' + s.lastCatchUp.windows);
    assert.ok(s.lastCatchUp.finishedAt);
    assert.ok(s.pendingWindows <= 1);
  }

  /* exactly once: delivered windows tile [start, final watermark) */
  for (const s of STREAMS) {
    const w = sink.windows.filter(x => x.stream === s).map(x => [Date.parse(x.windowStart), Date.parse(x.windowEnd)]);
    assert.equal(w[0][0], Math.floor(start / FIVE) * FIVE, s + ' starts at the first watermark');
    for (let k = 1; k < w.length; k++) { assert.equal(w[k][0], w[k - 1][1], s + ': window ' + k + ' starts where the previous ended (no gap, no overlap)'); }
    assert.equal(w[w.length - 1][1], h.wm.get(s));
  }
  /* stable ids: every aggregate / quality record id delivered exactly once (one id per tag × 5-min bucket) */
  for (const [k, n] of sink.pushCount) { if (k.startsWith('aggregate|')) { assert.equal(n, 1, 'aggregate id delivered once: ' + k); } }
  assert.ok([...sink.pushCount.keys()].some(k => k.startsWith('aggregate|')), 'aggregates were delivered');
  /* signal ids: one id per (asset, indicator, openedAt); re-delivery is an upsert of the same id */
  const sigIds = [...sink.records.health.keys()];
  assert.equal(new Set(sigIds).size, sigIds.length);
  for (const id of sigIds) { assert.match(id, /^ps:[^:]+:[^:]*:[^:]+:\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/); }

  /* the watermark never skips: ok rows chain */
  await q.waitApplied('sync_state');
  for (const s of STREAMS) {
    const rows = await q.query({ query: 'SELECT window_start, window_end, ok FROM sync_state WHERE stream = $1 ORDER BY ts', parameters: [{ value: s }] });
    const ok = rows.filter(r => r.ok);
    for (let k = 1; k < ok.length; k++) { assert.equal(ok[k].window_start, ok[k - 1].window_end, s + ' ok rows chain'); }
    assert.ok(rows.some(r => r.ok === false), s + ' recorded the failed pushes');
  }
  await q.close();
});
