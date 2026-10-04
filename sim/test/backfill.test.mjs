/*
 * Backfill into a private QuestDB (agent A: tools/qdb-local.sh start agentA 9100, pg 9101), through the
 * control API (POST /backfill → worker thread). Asserts rows in every table, a converging re-run
 * (DEDUP UPSERT KEYS), the rate, and the live sim_truth / plc_command ILP path.
 * Starts the QuestDB instance if it is not up, and stops it at the end if it started it.
 * Skips (loudly) when no QuestDB runtime is available.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { startServer } from '../src/main.mjs';
import { IlpQueue } from '../src/ilp.mjs';
import { LiveSim } from '../src/live.mjs';
import { FIXTURES, HERE } from './lib/mini.mjs';

const QDB = process.env.QDB_HTTP || 'http://localhost:9100';
const QDB_TOOL = path.resolve(HERE, '..', '..', '..', 'tools', 'qdb-local.sh');
const API = 'http://localhost:24881';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const up = async () => { try { return (await fetch(QDB + '/exec?query=select%201')).ok; } catch { return false; } };
const q = async sql => { const j = await (await fetch(QDB + '/exec?query=' + encodeURIComponent(sql))).json(); if (j.error) { throw new Error(j.error + ' in ' + sql); } return (j.dataset || []).map(r => Object.fromEntries(j.columns.map((c, i) => [c.name, r[i]]))); };
const post = async (p, body) => { const r = await fetch(API + p, { method: 'POST', body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
const TABLES = ['signal_raw', 'machine_state', 'production_event', 'alarm_event', 'quality_measure', 'plc_fact', 'plc_command', 'sim_truth'];

let srv = null, startedQdb = false, skip = null;

/* WAL apply is asynchronous: wait until every table's writer has caught up with its sequencer */
async function walSettled() {
  for (let k = 0; k < 120; k++) {
    const w = await q('select name, writerTxn, sequencerTxn from wal_tables()');
    if (w.every(r => r.writerTxn === r.sequencerTxn)) { return; }
    await sleep(250);
  }
  throw new Error('WAL did not settle');
}
async function counts() {
  await walSettled();
  const out = {};
  for (const t of TABLES) { out[t] = (await q('select count() n from ' + t))[0].n; }
  return out;
}
async function runJob(body) {
  const r = await post('/backfill', body);
  assert.equal(r.status, 202, JSON.stringify(r.body));
  let job;
  for (let k = 0; k < 600; k++) {
    job = await (await fetch(API + '/backfill/' + r.body.jobId)).json();
    if (job.status !== 'running') { break; }
    await sleep(200);
  }
  assert.equal(job.status, 'done', 'job: ' + JSON.stringify(job));
  return job;
}

before(async () => {
  if (!(await up())) {
    if (!fs.existsSync(QDB_TOOL)) { skip = 'no tools/qdb-local.sh'; return; }
    const port = new URL(QDB).port || '9100';
    const r = spawnSync('bash', [QDB_TOOL, 'start', 'agentA', port], { encoding: 'utf8', timeout: 60000 });
    if (r.status !== 0 || !(await up())) { skip = 'QuestDB could not be started: ' + (r.stderr || r.stdout); return; }
    startedQdb = true;
  }
  /* clean slate on this private instance */
  for (const v of ['signal_1h', 'signal_5m', 'signal_1m']) { await q('DROP MATERIALIZED VIEW IF EXISTS ' + v); }
  for (const t of [...TABLES, 'asset_health', 'sync_state']) { await q('DROP TABLE IF EXISTS ' + t); }
  const stateFile = path.join(HERE, '..', '.tmp', 'backfill-test-state.json');
  fs.rmSync(stateFile, { force: true });
  srv = await startServer({ plantRoot: FIXTURES, stateFile, opcuaPort: 24880, controlPort: 24881, qdbHttp: QDB, defaults: { type: 'example', size: 'M', seed: 77, timeFactor: 1 }, logger: () => {} });
});

after(async () => {
  await srv?.stop();
  if (startedQdb) { spawnSync('bash', [QDB_TOOL, 'stop', 'agentA'], { timeout: 60000 }); }
});

test('backfill 2 sim-days of the fixture into every table, then a re-run converges (dedup)', async t => {
  if (skip) { t.skip(skip); return; }
  const plant = await (await fetch(API + '/plant')).json();
  const to = Date.parse(plant.startSimTime);
  const from = to - 2 * 86400000;
  const body = { from: new Date(from).toISOString(), to: new Date(to).toISOString(), chunkHours: 6,
    /* extension: a scheduled failure so sim_truth has a full onset → P → F → cleared row */
    scenarios: [{ machine: 'RF01', failureMode: 'gearboxBearingWear', at: new Date(from + 3 * 3600000).toISOString(), startP: 0.99, pfHours: 6 }] };
  const job = await runJob(body);
  console.log('# backfill: ' + JSON.stringify({ wallSec: job.wallSec, rowsPerSec: job.rowsPerSec, simDaysPerWallMin: job.simDaysPerWallMin, rows: job.rows }));
  assert.ok(job.rowsPerSec > 0);
  const c1 = await counts();
  for (const tbl of ['signal_raw', 'machine_state', 'production_event', 'quality_measure', 'plc_fact', 'plc_command', 'sim_truth']) { assert.ok(c1[tbl] > 0, tbl + ' has rows'); }
  assert.equal(c1.signal_raw, job.rows.signal_raw, 'every signal row landed');
  assert.equal(c1.plc_fact, job.rows.plc_fact);
  /* content checks */
  const src = await q("select count() n from signal_raw where src != 'backfill'");
  assert.equal(src[0].n, 0);
  const tr = await q("select * from sim_truth where failure_mode = 'gearboxBearingWear' and injected_by = 'scenario'");
  assert.equal(tr.length, 1, 'one truth row per episode (upserted)');
  assert.ok(tr[0].p_ts && tr[0].f_ts && tr[0].cleared_ts, 'P, F and cleared stamped: ' + JSON.stringify(tr[0]));
  assert.equal(tr[0].module, 'RF01-STANDS');
  const faults = await q("select count() n from machine_state where state = 'Fault' and reason = 'BREAKDOWN'");
  assert.ok(faults[0].n >= 1, 'the failure faulted the machine');
  const range = await q("select min(ts) a, max(ts) b from signal_raw");
  assert.ok(Date.parse(range[0].a) >= from && Date.parse(range[0].b) < to, 'inside [from, to)');
  const acks = await q("select count() n from plc_fact where type = 'CommandAck'");
  const cmds = await q('select count() n from plc_command');
  assert.equal(acks[0].n + (await q("select count() n from plc_fact where type = 'CommandFailed'"))[0].n, cmds[0].n, 'one ack fact per command');
  /* Count facts vs GoodCount growth (the open batch at `to` may still be unposted) */
  const sum = (await q("select sum(cast(json_extract(payload, '$.pieces') as long)) s from plc_fact where type = 'Count'"))[0].s;
  const g = (await q("select min(v) a, max(v) b from signal_raw where signal = 'Status/GoodCount'"))[0];
  assert.ok(g.b - g.a - sum >= 0 && g.b - g.a - sum < 10, 'Count sum ' + sum + ' vs GoodCount growth ' + (g.b - g.a));
  const bad = await q('select count() n from signal_raw where q < 0');
  console.log('# bad-quality samples stored: ' + bad[0].n);

  /* the same backfill again: DEDUP UPSERT KEYS make it converge */
  await runJob(body);
  const c2 = await counts();
  assert.deepEqual(c2, c1, 're-run converges');
});

test('live sim_truth and plc_command go to QuestDB over ILP', async t => {
  if (skip) { t.skip(skip); return; }
  const inj = await post('/scenarios/inject', { machine: 'RF01', failureMode: 'lubePumpWear', startP: 0.2 });
  assert.equal(inj.status, 200);
  const cmd = await post('/machines/RF01/command', { type: 'LoadJob', payload: { workOrderNumber: 'LIVE-WO' } });
  assert.equal(cmd.body.status, 'Acknowledged');
  let truth = [], c = [];
  for (let k = 0; k < 40; k++) {
    await sleep(250);
    truth = await q("select * from sim_truth where src = 'live'");
    c = await q("select * from plc_command where code = '" + cmd.body.code + "'");
    if (truth.length && c.length) { break; }
  }
  assert.equal(truth[0].truth_id, inj.body.truthId);
  assert.equal(c[0].result, 'Acknowledged');
  const h = await (await fetch(API + '/')).json();
  assert.equal(h.questdb.dropped, 0);
});

test('E3: with sim_truth missing, the live sim creates it from the DDL (DEDUP on), not by ILP auto-create', async t => {
  if (skip) { t.skip(skip); return; }
  await q('DROP TABLE IF EXISTS sim_truth');
  await q('DROP TABLE IF EXISTS plc_command');
  const sim = new LiveSim({ plantRoot: FIXTURES, stateFile: null, opcua: null, qdbHttp: QDB, defaults: { type: 'example', size: 'M', seed: 3 }, log: () => {} });
  await sim.startup();
  const truthId = sim.engine.inject({ machine: 'RF01', failureMode: 'gearboxBearingWear', startP: 0.3 });
  sim.engine.command('RF01', { type: 'LoadJob', payload: { workOrderNumber: 'E3' } });
  sim.start();
  let rows = [];
  for (let k = 0; k < 60 && !rows.length; k++) { await sleep(250); try { rows = await q("select truth_id from sim_truth where truth_id = '" + truthId + "'"); } catch { /* table not there yet */ } }
  await sim.shutdown();
  assert.equal(rows.length, 1);
  const tbl = await q("select table_name, dedup from tables() where table_name in ('sim_truth', 'plc_command')");
  assert.deepEqual(tbl.map(r => [r.table_name, r.dedup]).sort(), [['plc_command', true], ['sim_truth', true]], 'created by the DDL, with DEDUP UPSERT KEYS');
});

test('an unreachable QuestDB buffers (bounded) and never throws', async () => {
  const log = [];
  const qq = new IlpQueue('http://127.0.0.1:1', { maxLines: 3, flushMs: 1e9, log: m => log.push(m) });
  for (let k = 0; k < 5; k++) { qq.push('x v=1 ' + k + '\n'); }
  await qq.flush();
  const s = qq.status();
  assert.equal(s.queued, 3);
  assert.equal(s.dropped, 2);
  assert.equal(s.failures, 1);
  assert.ok(s.lastError);
  assert.equal(log.length, 1);
  qq.close();
});
