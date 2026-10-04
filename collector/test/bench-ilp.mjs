#!/usr/bin/env node
/*
 * Ingest benchmark with a synthetic 1500-tag load, through the collector's own code path.
 *
 *   QDB_HTTP=http://localhost:9200 node test/bench-ilp.mjs [writer|opcua|both]
 *
 * writer: capacity of the write path alone. 1500 tags × 1 sample per sim-second, built with
 *         signalPoint() → pointToIlp() → IlpWriter (5000-row batches over ILP/HTTP), pushed as fast
 *         as the writer drains, for BENCH_SEC (20) seconds. Reports accepted rows/s and how long
 *         QuestDB's WAL apply takes to make them all visible.
 * opcua:  the full collector (OPC UA subscription → deadband → points → ILP) against the mock plant
 *         serving 1500 synthetic analog tags that change every tick, at SAMPLE_MS (1000) sampling.
 *         Reports sustained rows/s written and whether the collector keeps up (buffer depth).
 */
import { fixtureTags } from './fixture.mjs';
import { signalPoint, pointToIlp } from '../src/points.mjs';
import { IlpWriter } from '../src/writer.mjs';
import { applyDdl, rows } from '../src/qdb.mjs';

const QDB = process.env.QDB_HTTP || 'http://localhost:9200';
const SEC = +(process.env.BENCH_SEC || 20);
const N = +(process.env.BENCH_TAGS || 1500);
const mode = process.argv[2] || 'both';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const quiet = { log() {}, warn() {}, error: m => console.error(m) };
const count = async where => Number((await rows(QDB, 'select count() c from signal_raw where ' + where))[0].c);

await applyDdl(QDB);

async function writerBench() {
  const run = Date.now().toString(36);
  const tags = fixtureTags({ synthetic: N }).filter(t => /-SYN\d\d$/.test(t.module)).map(t => ({ ...t, path: 'BENCH-' + run + '/' + t.path }));
  const w = new IlpWriter({ url: QDB, batchRows: 5000, flushMs: 50, maxSignalRows: 50000, log: quiet }).start();
  const base = Date.now() - 86400000;
  let round = 0;
  let pushed = 0;
  const t0 = Date.now();
  while (Date.now() - t0 < SEC * 1000) {
    if (w.depth > 40000) { await sleep(2); continue; }        /* never let the bench itself drop rows */
    const ts = base + round * 1000;
    for (let i = 0; i < tags.length; i++) {
      const p = signalPoint(tags[i], { value: 50 + Math.sin(round / 10 + i) * 10, statusCode: 0, sourceTimestamp: ts }, { rt: Date.now() });
      w.push('signal_raw', pointToIlp(p));
    }
    pushed += tags.length;
    round++;
    if (round % 4 === 0) { await sleep(0); }
  }
  await w.stop({ drain: true, timeoutMs: 60000 });
  const sec = (Date.now() - t0) / 1000;
  const s = w.stats();
  const accepted = s.written.byTable.signal_raw || 0;
  const t1 = Date.now();
  let visible = 0;
  while (Date.now() - t1 < 120000) { visible = await count(`path like 'BENCH-${run}/%'`); if (visible >= accepted) { break; } await sleep(500); }
  return {
    bench: 'writer', tags: tags.length, seconds: +sec.toFixed(1), pushed, accepted, dropped: s.dropped.total, rejected: s.rejected.total,
    rowsPerSecAccepted: Math.round(accepted / sec), visibleInQuestDB: visible, walApplyLagSec: +((Date.now() - t1) / 1000).toFixed(1)
  };
}

async function opcuaBench() {
  const { startMockPlant } = await import('./mock-plant.mjs');
  const { Collector } = await import('../src/collector.mjs');
  const sampleMs = +(process.env.SAMPLE_MS || 1000);
  const plant = await startMockPlant({ synthetic: N });
  const syn = plant.tags.filter(t => /-SYN\d\d$/.test(t.module));
  for (const t of syn) { t.sampleMs = sampleMs; }
  const c = new Collector({ endpoint: plant.endpoint, simControl: plant.simControl, qdbHttp: QDB, plantPollMs: 2000, publishingIntervalMs: Math.min(1000, sampleMs), log: quiet, writer: { flushMs: 1000, batchRows: 5000 } });
  await c.start();
  for (let i = 0; i < 300 && c.tags.length < syn.length; i++) { await sleep(200); }
  let tick = 0;
  const timer = setInterval(() => { tick++; for (let i = 0; i < syn.length; i++) { plant.set(syn[i].path, 50 + ((tick + i) % 100) / 10); } }, Math.max(50, sampleMs / 2));
  await sleep(5000);                                     /* warm-up */
  const w0 = c.stats().totals.written.byTable.signal_raw || 0;
  const t0 = Date.now();
  let maxDepth = 0;
  while (Date.now() - t0 < SEC * 1000) { await sleep(500); maxDepth = Math.max(maxDepth, c.writer.depth); }
  const w1 = c.stats().totals.written.byTable.signal_raw || 0;
  const sec = (Date.now() - t0) / 1000;
  clearInterval(timer);
  const st = c.stats();
  await c.stop();
  await plant.stop();
  return {
    bench: 'opcua', tags: syn.length, subscribed: st.opcua.subscribedTags, sampleMs, seconds: +sec.toFixed(1),
    rowsPerSec: Math.round((w1 - w0) / sec), demandRowsPerSec: Math.round(syn.length * 1000 / sampleMs),
    maxBufferDepth: maxDepth, dropped: st.buffer.dropped.total, lastFlush: st.questdb.lastFlush, deadband: st.totals.deadband
  };
}

const out = [];
if (mode === 'writer' || mode === 'both') { out.push(await writerBench()); console.log(JSON.stringify(out.at(-1))); }
if (mode === 'opcua' || mode === 'both') { out.push(await opcuaBench()); console.log(JSON.stringify(out.at(-1))); }
process.exit(0);
