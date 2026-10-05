/*
 * server.test.mjs — the HTTP API exactly as contracts/harness-api.md specifies (shapes, not numbers),
 * on the test QuestDB. Skipped when it is not running.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { up, testQdb, resetAnalytics, TEST_HTTP, TEST_PG, DATA_TO, DATA_FROM } from './lib/testdb.mjs';
import { createHarnessServer } from '../harness/server.mjs';

const PORT = 4983;
const METRICS = process.env.QDB_TEST_METRICS || 'http://localhost:9653/metrics';   /* the test instance with metrics.enabled=true */
const base = 'http://localhost:' + PORT;
const get = async p => { const r = await fetch(base + p); return { status: r.status, body: await r.json() }; };
const post = async (p, b) => { const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b ?? {}) }); return { status: r.status, body: await r.json() }; };

test('harness API shapes (contracts/harness-api.md)', { timeout: 300000 }, async t => {
  if (!(await up())) { t.skip('test QuestDB not running'); return; }
  const q = await testQdb();
  await resetAnalytics(q);
  await q.close();
  const srv = await createHarnessServer({
    port: PORT,
    env: { QDB_HTTP: TEST_HTTP, QDB_PG: TEST_PG, PLANT_TYPE: 'metal-fab', PLANT_SIZE: 'S', CLOCK: 'data', SCHEDULE_SEC: '0', START_AT: new Date(DATA_TO - 3 * 3600000).toISOString(), SINK_FILE: '/dev/null', NETCTL_URL: '', FACTS_EVERY_SEC: '0', QDB_VOLUME: '/', QDB_METRICS_URL: METRICS }
  });
  try {
    /* an outage first: the cloud is down for the first run, so the 3 h backlog drains as a catch-up */
    assert.equal((await get('/streams')).body.every(s => s.lastCatchUp === null), true, 'no catch-up yet');
    await post('/sink/offline', { offline: true });
    const failed = await post('/run', {});
    if (process.env.DBG) { console.log(JSON.stringify(failed.body)); }
    for (const s of ['health', 'usage', 'aggregate', 'quality']) { assert.equal(failed.body[s].ok, false, s + ' fails while offline'); }
    const during = (await get('/signals')).body;
    assert.ok(Array.isArray(during.open) && Array.isArray(during.pending));
    assert.equal(during.open.length, 0, 'nothing delivered yet');
    await post('/sink/offline', { offline: false });
    for (let k = 0; k < 4; k++) { await post('/run', {}); }
    const cu = (await get('/streams')).body;
    for (const s of cu.filter(x => x.stream !== 'facts')) {
      assert.ok(s.lastCatchUp, s.stream + ': lastCatchUp after the outage');
      assert.deepEqual(Object.keys(s.lastCatchUp).sort(), ['finishedAt', 'from', 'rows', 'startedAt', 'to', 'windows']);
      assert.ok(s.lastCatchUp.windows > 1 && s.lastCatchUp.finishedAt, s.stream + ' drained ' + s.lastCatchUp.windows + ' windows');
      assert.equal(s.lastCatchUp.from, new Date(DATA_TO - 3 * 3600000).toISOString());
    }
    const h = await get('/health');
    assert.equal(h.status, 200);
    for (const k of ['ok', 'qdb', 'schedule', 'sink']) { assert.ok(k in h.body, 'health.' + k); }
    assert.deepEqual(Object.keys(h.body.qdb).sort(), ['lastError', 'up']);
    assert.deepEqual(Object.keys(h.body.schedule).sort(), ['everySec', 'nextRunAt', 'running']);
    assert.deepEqual(Object.keys(h.body.sink).sort(), ['offline', 'since']);
    assert.equal((await get('/api/harness/health')).status, 200, 'the console prefix works too');

    const run = await post('/run', {});
    assert.equal(run.status, 200);
    for (const s of ['health', 'usage', 'aggregate', 'quality']) {
      for (const k of ['at', 'ok', 'windows', 'rows', 'ms', 'message']) { assert.ok(k in run.body[s], 'run.' + s + '.' + k); }
      assert.equal(run.body[s].ok, true, s + ': ' + run.body[s].message);
    }
    const one = await post('/run', { streams: ['usage'] });
    assert.deepEqual(Object.keys(one.body), ['usage']);

    const st = await get('/streams');
    assert.deepEqual(st.body.map(s => s.stream), ['health', 'usage', 'aggregate', 'quality', 'facts']);
    for (const s of st.body) {
      for (const k of ['stream', 'watermark', 'lagSec', 'lastRun', 'pendingWindows', 'lastCatchUp']) { assert.ok(k in s, 'streams.' + k); }
    }

    const ht = await get('/health-table');
    assert.ok(Array.isArray(ht.body) && ht.body.length > 0);
    for (const k of ['workunit', 'module', 'indicator', 'value', 'score', 'status', 'rulH', 'confidence', 'failureMode', 'since', 'detail']) { assert.ok(k in ht.body[0], 'health-table.' + k); }
    const wu = ht.body[0].workunit;
    assert.ok((await get('/health-table?workunit=' + wu)).body.every(r => r.workunit === wu));

    const sg = await get('/signals');
    assert.ok(Array.isArray(sg.body.open) && Array.isArray(sg.body.pending));
    for (const s of sg.body.open) { for (const k of ['id', 'signalType', 'equipmentCode', 'severity', 'confidence', 'state', 'detectedAt', 'payload']) { assert.ok(k in s); } }
    /* pending = computed (in asset_health after the health watermark) but not delivered: record a signal
       opening the way health_state.jsonata does, with the sink offline, and it must show as pending only */
    await post('/sink/offline', { offline: true });
    const wm = Date.parse(st.body.find(s => s.stream === 'health').watermark);
    const at = new Date(wm + 60000).toISOString();
    const sig = { id: 'ps:TEST-WU::baseline.Test:' + at, signalType: 'BaselineDeviation', category: 'Maintenance', equipmentCode: 'TEST-WU', workunit: 'TEST-WU', module: '', severity: 3, confidence: 0.9, state: 'Open', detectedAt: at, updatedAt: at, payload: { indicator: 'baseline.Test', status: 'Alert' } };
    const detail = JSON.stringify({ action: 'open', signal: sig }).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const ilp = `asset_health,workunit=TEST-WU,module=,indicator=baseline.Test,status=Alert score=40,detail="${detail}",run_id="test" ${wm + 60000}\n`;
    const w = await fetch(TEST_HTTP + '/write?precision=ms', { method: 'POST', body: ilp });
    assert.equal(w.status, 204);
    const { Qdb } = await import('../harness/qdb.mjs');
    const q2 = new Qdb({ http: TEST_HTTP, pgUrl: TEST_PG });
    await q2.waitApplied('asset_health');
    await q2.close();
    const pend = (await get('/signals')).body;
    assert.ok(pend.pending.some(s => s.id === sig.id && s.state === 'Open'), 'the undelivered opening is pending');
    assert.ok(!pend.open.some(s => s.id === sig.id), 'and not open in the sink');
    await post('/sink/offline', { offline: false });

    const sk = await get('/sink?stream=aggregate&limit=5');
    assert.ok(sk.body.length <= 5 && sk.body.length > 0);
    assert.equal(sk.body[0].stream, 'aggregate');

    assert.equal((await post('/sink/offline', { offline: 'yes' })).status, 400);
    const off = await post('/sink/offline', { offline: true });
    assert.equal(off.body.offline, true);
    assert.equal((await get('/health')).body.sink.offline, true);
    assert.equal((await post('/sink/offline', { offline: false })).body.offline, false);

    assert.equal((await get('/score/latest')).status, 404);
    assert.equal((await post('/score', {})).status, 400);
    const sc = await post('/score', { from: new Date(DATA_FROM).toISOString(), to: new Date(DATA_TO).toISOString() });
    assert.equal(sc.status, 200);
    for (const k of ['window', 'assetWeeks', 'summary', 'byFailureMode', 'events', 'falseAlertList']) { assert.ok(k in sc.body, 'score.' + k); }
    for (const k of ['failures', 'detectedBeforeF', 'detectedBeforeF24h', 'missed', 'falseAlerts', 'falseAlertsPerAssetWeek', 'medianLeadH']) { assert.ok(k in sc.body.summary, 'summary.' + k); }
    assert.equal((await get('/score/latest')).status, 200);
    assert.equal((await get('/nope')).status, 404);

    /* v1.3: edge store monitoring and the offline model, measured on the test QuestDB */
    await post('/facts/tick', { elapsedSec: 10 });
    const ing = await get('/ingest');
    assert.equal(ing.status, 200);
    const I = ing.body;
    for (const k of ['at', 'link', 'qdb', 'ingest', 'tables', 'forward']) { assert.ok(k in I, 'ingest.' + k); }
    assert.deepEqual(Object.keys(I.link).sort(), ['since', 'source', 'up']);
    assert.equal(I.link.up, true); assert.equal(I.link.source, 'none');
    assert.equal(I.qdb.version, '10.0.1');
    assert.ok(I.qdb.tablesBytes > 0);
    assert.ok(Number.isInteger(I.qdb.walQueueTxns) && I.qdb.walQueueTxns >= 0);
    assert.ok(Array.isArray(I.qdb.suspendedTables));
    assert.ok('memory' in I.qdb);
    const metricsUp = await fetch(METRICS).then(r => r.ok, () => false);
    if (metricsUp) {
      assert.deepEqual(Object.keys(I.qdb.memory).sort(), ['jvmMaxBytes', 'jvmUsedBytes', 'nativeBytes']);
      assert.ok(I.qdb.memory.jvmUsedBytes > 0 && I.qdb.memory.jvmMaxBytes >= I.qdb.memory.jvmUsedBytes && I.qdb.memory.nativeBytes > 0);
    } else {
      t.diagnostic('QuestDB metrics not enabled on the test instance: memory must be null');
      assert.equal(I.qdb.memory, null);
    }
    assert.ok(I.qdb.volume && I.qdb.volume.totalBytes > 0 && I.qdb.volume.freeBytes > 0, 'statfs of QDB_VOLUME');
    for (const k of ['rowsPerSec', 'pointsPerSec', 'arrivalLatencyMs', 'byTable']) { assert.ok(k in I.ingest, 'ingest.ingest.' + k); }
    assert.ok('p50' in I.ingest.arrivalLatencyMs && 'p95' in I.ingest.arrivalLatencyMs);
    assert.equal(I.ingest.arrivalLatencyMs.p50, 0, 'backfilled rows have rt = ts');
    const raw = I.tables.find(x => x.table === 'signal_raw');
    assert.ok(raw.rows > 0 && raw.bytes > 0);
    assert.equal(raw.ttlDays, 14);
    assert.equal(raw.byDay.length, 2, 'two days of data');
    assert.equal(raw.byDay.reduce((s, d) => s + d.rows, 0), raw.rows);
    for (const k of ['table', 'rows', 'bytes', 'ttlDays', 'oldest', 'newest', 'byDay']) { assert.ok(k in raw, 'tables.' + k); }
    assert.equal(I.tables.find(x => x.table === 'signal_1m').ttlDays, 30);
    assert.deepEqual(I.forward.streams.map(s => s.stream), ['health', 'usage', 'aggregate', 'quality', 'facts']);
    for (const s of I.forward.streams) { for (const k of ['stream', 'watermark', 'waitingRows', 'oldestUnsentAgeSec', 'forwardedRows24h', 'lastPushAt']) { assert.ok(k in s, 'forward.' + k); } }
    const fs0 = I.forward.streams.find(s => s.stream === 'facts');
    assert.ok(fs0.forwardedRows24h > 0 && fs0.waitingRows > 0, 'facts: one tick forwarded, a backlog remains');
    assert.equal(I.forward.totalWaitingRows, I.forward.streams.reduce((s, x) => s + x.waitingRows, 0));

    const bud = await get('/offline-budget?outageH=12&writeRate=40&reserveGb=1');
    assert.equal(bud.status, 200);
    const B = bud.body;
    for (const k of ['inputs', 'disk', 'retention', 'maxOfflineDays', 'limitedBy', 'catchUp', 'catchUpHours', 'assumptions']) { assert.ok(k in B, 'budget.' + k); }
    assert.equal(B.inputs.outageH, 12); assert.equal(B.inputs.writeRate, 40); assert.equal(B.inputs.reserveBytes, 1e9);
    assert.equal(B.inputs.freeBytes, I.qdb.volume.freeBytes > 0 ? B.inputs.freeBytes : null);
    assert.deepEqual(B.retention.map(r => [r.stream, r.source]), [['health', 'asset_health'], ['usage', 'signal_5m'], ['aggregate', 'signal_5m'], ['quality', 'quality_measure'], ['facts', 'plc_fact']]);
    assert.equal(B.retention.find(r => r.stream === 'aggregate').limitDays, 179);
    assert.ok(B.assumptions.some(a => /complete data day|less than one complete day/.test(a)), 'growth from complete days, or the extrapolation is stated');
    /* two days of test data (both partial edges): the extrapolation must be the one used and said */
    assert.ok(B.assumptions.some(a => /less than one complete day/.test(a)));
    assert.equal((await get('/offline-budget?outageH=-1')).status, 400);
  } finally { await srv.stop(); }
});
