/*
 * End to end against the MOCK plant (OPC UA + control API, test/mock-plant.mjs) and a fake QuestDB
 * HTTP endpoint (test/fake-qdb.mjs): subscription from /tags, per-tag sampling, deadband with
 * quality edges, event and fact rings → their tables (once each), a loud FactGap, a plant swap that
 * resubscribes, an outage that buffers and drains, and the /stats JSON the console reads.
 * test/qdb-e2e.test.mjs repeats the data path against a real QuestDB.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startMockPlant, freePort, sampleEvents, sampleFacts } from './mock-plant.mjs';
import { startFakeQdb } from './fake-qdb.mjs';
import { Collector } from '../src/collector.mjs';
import { startHttp } from '../src/http.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (pred, ms = 15000, step = 100) => { const t = Date.now() + ms; while (Date.now() < t) { if (await pred()) { return true; } await sleep(step); } return false; };

test('collector end to end on the mock plant', { timeout: 180000 }, async t => {
  const plant = await startMockPlant();
  const qdb = await startFakeQdb();
  const logs = { error: [], log: [], warn: [] };
  const log = { log: m => logs.log.push(m), warn: m => logs.warn.push(m), error: m => logs.error.push(m) };
  const c = new Collector({
    endpoint: plant.endpoint, simControl: plant.simControl, qdbHttp: qdb.url,
    plantPollMs: 300, publishingIntervalMs: 250, log,
    writer: { flushMs: 200, batchRows: 500, backoffMinMs: 100, backoffMaxMs: 400 }
  });
  const port = await freePort();
  const server = await startHttp(c, port, '127.0.0.1');
  t.after(async () => { await c.stop(); server.close(); await plant.stop(); await qdb.close(); });
  await c.start();

  const A = plant.tags.filter(x => x.subscription === 'A').length;
  const B = plant.tags.filter(x => x.signal === 'PLC/Facts/Ring').length;
  const speed = plant.tag('RF01', 'LineSpeed');
  const rowsOf = p => qdb.table('signal_raw').filter(l => l.includes('path=' + p + ',') || l.includes('path=' + p + ' '));

  await t.test('subscribes to every A tag plus each fact ring, at the per-tag sampling interval', async () => {
    assert.ok(await until(() => c.tags.length === A + B), 'subscribed ' + c.tags.length);
    assert.equal(A + B, 54);
    assert.ok(qdb.st.execs.some(q => /CREATE TABLE IF NOT EXISTS signal_raw/.test(q)), 'DDL applied at startup');
    const g = c.stats().opcua.samplingGroups;
    assert.equal(g[1000].items + g[5000].items, 54);
    assert.equal(g[5000].items, 2, 'GearboxTemp (sampleMs 5000) on both WorkUnits');
    assert.equal(g[5000].revisedMs, 5000);
    /* initial values arrive and are stored once each */
    assert.ok(await until(() => rowsOf(speed.path).length >= 1));
  });

  await t.test('deadband suppresses noise but never a quality edge', async () => {
    const before = rowsOf(speed.path).length;
    const step = async (v, opts) => { plant.set(speed.path, v, opts); await sleep(1300); };
    await step(50);                                   /* +1 (0 → 50) */
    await step(50.2);                                 /* suppressed (deadband 0.5) */
    await step(50.6);                                 /* +1 */
    await step(50.6, { status: 0x808A0000 });         /* +1 Good→Bad, same value */
    await step(50.7, { status: 0x808A0000 });         /* suppressed: still Bad, inside deadband */
    await step(50.7);                                 /* +1 Bad→Good */
    await sleep(400);
    const rows = rowsOf(speed.path).slice(before);
    assert.equal(rows.length, 4, rows.join('\n'));
    assert.match(rows[2], / q=-2138439680i,/, 'the Bad sample is stored with its signed status');
    assert.match(rows[3], / q=0i,rt=\d+t,v=50.7 /);
    assert.ok(c.stats().totals.deadband.qualityEdges >= 2);
  });

  await t.test('event ring → machine_state / production_event / alarm_event / quality_measure, once each', async () => {
    plant.append('event', 'RF01', sampleEvents.state('Running', 'Starting'));
    plant.append('event', 'RF01', sampleEvents.production('cut_line_done'));
    plant.append('event', 'RF01', sampleEvents.alarm());
    plant.append('event', 'RF01', sampleEvents.quality());
    plant.append('event', 'RF01', sampleEvents.state('Fault', 'Running', 'JAM'));
    assert.ok(await until(() => qdb.table('machine_state').length === 2 && qdb.table('quality_measure').length === 1));
    /* the same ring republished many times must not duplicate */
    for (let i = 0; i < 3; i++) { plant.publishRing('event', 'RF01'); await sleep(1100); }
    assert.equal(qdb.table('machine_state').length, 2);
    assert.equal(qdb.table('production_event').length, 1);
    assert.equal(qdb.table('alarm_event').length, 1);
    assert.equal(qdb.table('quality_measure').length, 1);
    assert.match(qdb.table('machine_state')[1], /^machine_state,site=SITE-DETROIT,area=AREA-ROLLFORM,line=LINE-RF,workunit=RF01,state=Fault,prev_state=Running,reason=JAM,src=live uow="C-2610-00042",job="TEST-WO-2101",rt=\d+t \d+$/);
    assert.match(qdb.table('alarm_event')[0], /module=RF01-SHEAR,code=BRAKE_TIME.* severity=5i,active=t,text="Brake stopping time 312 ms > 250 ms \\"limit\\"",event_id="RF01:E3"/);
    assert.equal(qdb.table('signal_raw').filter(l => l.includes('signal=Events/Ring')).length, 0, 'the ring itself is not a signal row');
  });

  await t.test('fact ring → plc_fact once per fact; a wrapped ring raises a loud FactGap', async () => {
    plant.append('fact', 'RF02', sampleFacts.Stop());
    plant.append('fact', 'RF02', sampleFacts.Resume());
    plant.append('fact', 'RF02', sampleFacts.Count(10));
    assert.ok(await until(() => qdb.table('plc_fact').length === 3));
    plant.publishRing('fact', 'RF02'); await sleep(1200);
    assert.equal(qdb.table('plc_fact').length, 3, 'republished ring: no duplicates');
    assert.match(qdb.table('plc_fact')[2], /^plc_fact,workunit=RF02,type=Count,src=live seq=3i,fact_id="RF02:3",payload="\{.*\\"postingKey\\":\\"RF02:3\\"\}",rt=\d+t \d+$/);
    /* 70 facts between two reads: the 64-deep ring has lost seq 4..9 */
    for (let i = 0; i < 70; i++) { plant.append('fact', 'RF02', sampleFacts.Count(1), { publish: false }); }
    plant.publishRing('fact', 'RF02');
    assert.ok(await until(() => c.stats().rings.facts.gaps === 1));
    const s = c.stats();
    assert.deepEqual({ from: s.rings.facts.lastGap.from, to: s.rings.facts.lastGap.to }, { from: 4, to: 9 });
    assert.equal(s.rings.perWorkUnit.RF02.lastFactSeq, 73);
    assert.equal(s.rings.perWorkUnit.RF02.factsMissing, 6);
    assert.ok(logs.error.some(m => /FactGap.*RF02: seq 4\.\.9/.test(m)), 'logged loudly');
    assert.ok(await until(() => qdb.table('plc_fact').length === 3 + 64));
  });

  await t.test('QuestDB outage: rows buffer, the error is visible in /stats, then everything drains', async () => {
    qdb.st.mode = 'down';
    plant.append('fact', 'RF01', sampleFacts.CommandAck());
    plant.set(speed.path, 70);
    assert.ok(await until(() => c.stats().questdb.up === false && c.stats().buffer.rows >= 2));
    assert.match(c.stats().questdb.lastError.message, /HTTP 503/);
    qdb.st.mode = 'ok';
    assert.ok(await until(() => c.stats().buffer.rows === 0 && c.stats().questdb.up === true));
    assert.ok(qdb.table('plc_fact').some(l => l.includes('type=CommandAck')));
    assert.equal(c.stats().buffer.dropped.total, 0);
  });

  await t.test('GET /stats and /health over HTTP', async () => {
    const s = await (await fetch(`http://127.0.0.1:${port}/stats`)).json();
    for (const k of ['service', 'now', 'uptimeSec', 'opcua', 'plant', 'questdb', 'buffer', 'rowsPerSec', 'totals', 'rings']) { assert.ok(k in s, 'stats.' + k); }
    assert.equal(s.opcua.subscribedTags, 54);
    assert.equal(s.plant.type, 'example');
    assert.ok(s.questdb.lastFlush.at);
    assert.ok(s.totals.written.byTable.signal_raw > 0);
    assert.equal(typeof s.rowsPerSec.total, 'number');
    assert.ok('RF01' in s.rings.perWorkUnit && 'RF02' in s.rings.perWorkUnit);
    const h = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(h.ok, true);
    assert.equal(h.opcuaConnected, true);
  });

  await t.test('plant swap: resubscribes to the new tag list and resets the sequence state', async () => {
    plant.swapPlant({ seed: 2 }, x => x.workunit === 'RF01');
    assert.ok(await until(() => c.stats().plantSwaps === 1 && c.tags.length === 27), 'tags ' + c.tags.length);
    assert.equal(c.stats().plant.seed, 2);
    assert.equal(c.stats().rings.perWorkUnit.RF02, undefined, 'a new plant starts a new sequence space (per-WorkUnit state cleared)');
    assert.equal(c.stats().rings.facts.gaps, 1, 'lifetime totals are kept across swaps');
    const before = rowsOf(plant.tag('RF02', 'LineSpeed').path).length;
    plant.set(plant.tag('RF02', 'LineSpeed').path, 99);
    plant.set(speed.path, 33);
    assert.ok(await until(() => rowsOf(speed.path).some(l => /,v=33 /.test(l))));
    assert.equal(rowsOf(plant.tag('RF02', 'LineSpeed').path).length, before, 'RF02 is no longer subscribed');
  });
});
