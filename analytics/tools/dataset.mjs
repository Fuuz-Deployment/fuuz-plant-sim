#!/usr/bin/env node
/*
 * dataset.mjs — build a scoring dataset in QuestDB with the sim's own backfill engine (in-process,
 * the same code path as POST /backfill on the control API, including its `scenarios` extension).
 *
 *   TZ=UTC node tools/dataset.mjs --type metal-fab --size M --days 14 [--to 2026-10-04T00:00:00Z]
 *        [--seed 7] [--faultRate 1] [--scenarios score/scenarios/metal-fab.json] [--reset]
 *        [--qdb http://localhost:9600]
 *
 * --reset drops every contract table and view first (asset_health and sync_state too), so one
 * QuestDB holds one dataset at a time. The backfill re-applies contracts/questdb.sql.
 *
 * Scenario file: [{ machine, failureMode, atDay, remainH, pfHours }]. `remainH` is the target number
 * of RUNNING hours from injection to F; startP is derived from the archetype's mean onset→P time and
 * pfHours. This file is a TEST-DATA generator: it reads the profile (as a scenario author would) but
 * nothing here is visible to the detectors, which see only QuestDB rows.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runBackfill } from '../../sim/src/backfill.mjs';
import { loadPlant } from '../../sim/src/plant.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

export function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { continue; }
    const k = a.slice(2);
    const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    o[k] = v;
  }
  return o;
}

const mean = (r, d) => (r ? (r.min + r.max) / 2 : d);

/* scenario spec → the backfill's {machine, failureMode, at, startP, pfHours} */
export function planScenarios(plant, specs, fromMs) {
  const out = [];
  for (const s of specs) {
    const m = plant.machines.find(x => x.code === s.machine);
    if (!m) { throw new Error('scenario: unknown machine ' + s.machine); }
    const fms = [...m.failureModes, ...m.modules.flatMap(x => x.failureModes || [])];
    const fm = fms.find(f => f.id === s.failureMode);
    if (!fm) { throw new Error('scenario: ' + s.machine + ' has no failure mode ' + s.failureMode); }
    /* startP 0 = a natural onset: the whole onset→P→F curve with the archetype's own pfHours draw */
    const natural = s.startP === 0;
    const pf = s.pfHours ?? (natural ? null : mean(fm.pfHours, 24));
    let totalH;
    if (fm.usageDriven) {
      const half = fm.usageDriven.pAt * 0.5;
      const pP = half / (fm.usageDriven.fAt - half);
      totalH = (pf ?? 24) / Math.max(1e-6, 1 - pP);
    } else {
      totalH = mean(fm.onsetToPHours, 0) + (pf ?? mean(fm.pfHours, 24));
    }
    const remainH = s.remainH ?? Math.min(totalH, 96);
    const startP = s.startP !== undefined ? s.startP : Math.max(0, Math.min(0.97, 1 - remainH / totalH));
    out.push({ machine: s.machine, failureMode: s.failureMode, at: new Date(fromMs + s.atDay * 86400000).toISOString(), startP: Math.round(startP * 1000) / 1000, pfHours: pf, set: natural ? 'natural' : 'lateLife' });
  }
  return out;
}

async function exec(qdb, sql) {
  const r = await fetch(qdb + '/exec?query=' + encodeURIComponent(sql));
  const j = await r.json();
  if (j.error && !/does not exist/i.test(j.error)) { throw new Error(j.error + ' in ' + sql); }
  return j;
}

/* materialised views refresh asynchronously after a backfill: wait until they reach the data's end */
export async function waitViews(qdb, toMs, timeoutMs = 600000) {
  const t0 = Date.now();
  for (;;) {
    let ok = true;
    for (const v of ['signal_1m', 'signal_5m']) {
      const j = await exec(qdb, 'SELECT max(ts) FROM ' + v);
      const t = j.dataset?.[0]?.[0] ? Date.parse(j.dataset[0][0]) : 0;
      if (!(t >= toMs - 15 * 60000)) { ok = false; }
    }
    if (ok) { return true; }
    if (Date.now() - t0 > timeoutMs) { return false; }
    await new Promise(r => setTimeout(r, 2000));
  }
}

export async function resetQdb(qdb) {
  for (const v of ['signal_1h', 'signal_5m', 'signal_1m']) { await exec(qdb, 'DROP MATERIALIZED VIEW IF EXISTS ' + v); }
  for (const t of ['signal_raw', 'machine_state', 'production_event', 'alarm_event', 'quality_measure', 'plc_fact', 'plc_command', 'asset_health', 'sync_state', 'sim_truth']) {
    await exec(qdb, 'DROP TABLE IF EXISTS ' + t);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const a = parseArgs(process.argv.slice(2));
  const qdb = String(a.qdb || process.env.QDB_HTTP || 'http://localhost:9600').replace(/\/$/, '');
  const type = a.type || 'metal-fab', size = a.size || 'M';
  const days = Number(a.days || 14);
  const to = Date.parse(a.to || '2026-10-04T00:00:00Z');
  const from = to - days * 86400000;
  const { plant } = loadPlant(ROOT, type, size);
  const specs = a.scenarios ? JSON.parse(fs.readFileSync(path.resolve(a.scenarios), 'utf8')) : [];
  const scenarios = planScenarios(plant, Array.isArray(specs) ? specs : specs.scenarios || [], from);
  if (a.reset) { await resetQdb(qdb); console.log('reset ' + qdb); }
  console.log(`backfill ${type}/${size} ${new Date(from).toISOString()} → ${new Date(to).toISOString()}, ${scenarios.length} scenarios, faultRate ${a.faultRate || 1}`);
  const t0 = Date.now();
  let last = 0;
  const st = await runBackfill({
    plantRoot: ROOT, type, size, seed: a.seed ?? 7, from, to, qdb, faultRate: Number(a.faultRate || 1), noise: Number(a.noise || 1), scenarios,
    onProgress: s => { if (Date.now() - last > 15000) { last = Date.now(); console.log(`  ${s.simCursor} ${(s.progress * 100).toFixed(0)}% rows ${s.rowsTotal}`); } }
  });
  console.log(JSON.stringify({ status: st.status, error: st.error, wallSec: Math.round((Date.now() - t0) / 1000), rows: st.rows, warnings: st.warnings }, null, 1));
  if (st.status !== 'done') { process.exit(1); }
  console.log('views refreshed: ' + await waitViews(qdb, to));
}
