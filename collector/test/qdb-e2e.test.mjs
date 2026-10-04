/*
 * The collector's data path into a REAL QuestDB 10.0.1 (mock plant for the source):
 * contract tables written over ILP with the right types, Bad samples stored, awkward strings
 * round-trip, the MVs refresh on their own, and a collector RESTART that replays every ring
 * converges (seeded seq + DEDUP UPSERT KEYS) instead of duplicating.
 *
 *   QDB_HTTP=http://localhost:9200 node --test test/qdb-e2e.test.mjs      (skipped without QDB_HTTP)
 * It TRUNCATEs the contract tables first: never point it at a QuestDB you care about.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startMockPlant, sampleEvents, sampleFacts } from './mock-plant.mjs';
import { Collector } from '../src/collector.mjs';
import { applyDdl, rows, exec } from '../src/qdb.mjs';

const QDB = process.env.QDB_HTTP;
const skip = !QDB && 'set QDB_HTTP to run against a real QuestDB';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (pred, ms = 20000) => { const t = Date.now() + ms; while (Date.now() < t) { if (await pred()) { return true; } await sleep(250); } return false; };
const n = async q => Number((await rows(QDB, q))[0].c);
const quiet = { log() {}, warn() {}, error() {} };

test('collector → real QuestDB', { skip, timeout: 240000 }, async t => {
  await applyDdl(QDB);
  for (const tb of ['signal_raw', 'machine_state', 'production_event', 'alarm_event', 'quality_measure', 'plc_fact']) { await exec(QDB, 'TRUNCATE TABLE ' + tb); }
  const plant = await startMockPlant();
  t.after(() => plant.stop());
  const mk = () => new Collector({ endpoint: plant.endpoint, simControl: plant.simControl, qdbHttp: QDB, plantPollMs: 300, publishingIntervalMs: 250, log: quiet, writer: { flushMs: 200 } });
  let c = mk();
  await c.start();
  assert.ok(await until(() => c.tags.length === 54));

  const speed = plant.tag('RF01', 'LineSpeed');
  plant.set(speed.path, 12.5); await sleep(1300);
  plant.set(speed.path, 12.5, { status: 0x808A0000 }); await sleep(1300);
  plant.set(speed.path, 13.5); await sleep(1300);
  plant.set(plant.tag('RF02', 'Status/StateName').path, 'Line "A", \\ back\nslash');
  for (let i = 0; i < 5; i++) { plant.append('fact', 'RF02', sampleFacts.Count(10)); }
  plant.append('fact', 'RF01', sampleFacts.Stop());
  plant.append('event', 'RF01', sampleEvents.state('Fault', 'Running', 'JAM'));
  plant.append('event', 'RF01', sampleEvents.production('cut_line_done'));
  plant.append('event', 'RF01', sampleEvents.alarm());
  plant.append('event', 'RF01', sampleEvents.quality());

  await t.test('rows land in every table with contract types', async () => {
    assert.ok(await until(async () => await n('select count() c from plc_fact') === 6 && await n('select count() c from quality_measure') === 1), 'facts/events');
    const sp = await rows(QDB, `select v, q from signal_raw where path = '${speed.path}' and v >= 12 order by ts`);
    assert.deepEqual(sp.map(r => [r.v, r.q]), [[12.5, 0], [12.5, -2138439680], [13.5, 0]], 'Bad sample stored with its signed status');
    const s = await rows(QDB, `select vs, module from signal_raw where signal = 'Status/StateName' and workunit = 'RF02' and vs is not null order by ts desc limit 1`);
    assert.equal(s[0].vs, 'Line "A", \\ back\nslash', 'quotes, comma, backslash and a newline round-trip');
    assert.equal(s[0].module, '', 'WorkUnit-level signal: module = empty string');
    const f = await rows(QDB, "select workunit, seq, fact_id, type, payload, src from plc_fact where workunit = 'RF02' order by seq");
    assert.deepEqual(f.map(r => r.fact_id), ['RF02:1', 'RF02:2', 'RF02:3', 'RF02:4', 'RF02:5']);
    assert.equal(JSON.parse(f[0].payload).postingKey, 'RF02:1');
    const a = await rows(QDB, 'select code, severity, active, text, module from alarm_event');
    assert.deepEqual(a[0], { code: 'BRAKE_TIME', severity: 5, active: true, text: 'Brake stopping time 312 ms > 250 ms "limit"', module: 'RF01-SHEAR' });
    const lag = await rows(QDB, 'select max(rt - ts) lag from plc_fact');
    assert.ok(lag[0].lag !== null, 'rt is a TIMESTAMP column (rt - ts arithmetic works)');
  });

  await t.test('signal_1m refreshes on its own (incremental MV, no REFRESH call)', async () => {
    assert.ok(await until(async () => await n(`select count() c from signal_1m where path = '${speed.path}'`) >= 1, 30000));
    const m = await rows(QDB, `select sum(n) n, sum(n_bad) bad from signal_1m where path = '${speed.path}'`);
    assert.ok(Number(m[0].bad) >= 1, 'the Bad sample is counted in n_bad');
  });

  await t.test('restart + full ring replay converges: no duplicate facts or events', async () => {
    await c.stop();
    c = mk();
    await c.start();
    assert.ok(await until(() => c.tags.length === 54));
    assert.equal(c.facts.snapshot().perWorkUnit.RF02?.lastSeq, 5, 'seeded from plc_fact max(seq)');
    for (const wu of ['RF01', 'RF02']) { plant.publishRing('fact', wu); }
    plant.publishRing('event', 'RF01');
    plant.append('fact', 'RF02', sampleFacts.Resume());
    assert.ok(await until(async () => await n('select count() c from plc_fact') === 7));
    await sleep(1500);
    assert.equal(await n('select count() c from plc_fact'), 7, 'exactly the one new fact was added');
    /* force a raw replay of the event rows too: the RF01 ring was re-applied by the fresh tracker
       (events are not seeded), so dedup keys must have absorbed it */
    assert.equal(await n('select count() c from machine_state'), 1);
    assert.equal(await n('select count() c from production_event'), 1);
    assert.equal(await n('select count() c from alarm_event'), 1);
    assert.equal(await n('select count() c from quality_measure'), 1);
    assert.equal(c.stats().rings.facts.gaps, 0);
    await c.stop();
  });
});
