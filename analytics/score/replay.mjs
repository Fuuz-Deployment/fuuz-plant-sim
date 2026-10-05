#!/usr/bin/env node
/*
 * replay.mjs — fast detector iteration: run the SAME SQL + JSONata health pipeline every `step`
 * minutes across a dataset, carrying state in memory instead of writing asset_health, then score.
 * Feature query results are cached per tEval under analytics/.cache/<name>/ so changing only the
 * JSONata or detectors.json re-scores in about a minute.
 *
 *   TZ=UTC node score/replay.mjs --name mf1 --type metal-fab --size M \
 *        --from 2026-09-20T00:00:00Z --to 2026-10-04T00:00:00Z [--step 60] [--nocache] [--out file]
 *
 * The official numbers come from the real harness (catch-up through the push streams, asset_health
 * written) scored by POST /score; tools/run-scoring.mjs runs both and checks they agree.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Qdb } from '../harness/qdb.mjs';
import { healthFeatures, evaluateHealth, rowsAsPrev } from '../harness/pipeline.mjs';
import { buildPlantConfig } from '../tools/build-config.mjs';
import { parseArgs } from '../harness/args.mjs';
import { score, TRUTH_SQL } from './score.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export async function replay({ name, type, size = 'M', from, to, stepMin = 60, useCache = true, qdb, log = console.log, cfg = null }) {
  const q = qdb || new Qdb();
  const config = cfg || buildPlantConfig({ type, size });
  const dir = path.join(HERE, '..', '.cache', name);
  fs.mkdirSync(dir, { recursive: true });
  const F0 = Date.parse(from), F1 = Date.parse(to);
  const times = [];
  for (let t = F0 + stepMin * 60000; t <= F1; t += stepMin * 60000) { times.push(t); }
  const file = t => path.join(dir, new Date(t).toISOString().replace(/[:.]/g, '-') + '.json');
  /* prefetch features with bounded concurrency */
  const todo = times.filter(t => !(useCache && fs.existsSync(file(t))));
  let done = 0;
  const t0 = Date.now();
  const worker = async () => {
    for (;;) {
      const t = todo.shift();
      if (t === undefined) { return; }
      const f = await healthFeatures(q, new Date(t).toISOString());
      fs.writeFileSync(file(t), JSON.stringify(f));
      if (++done % 24 === 0) { log(`  features ${done}/${done + todo.length} (${Math.round((Date.now() - t0) / 1000)} s)`); }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  /* evaluate sequentially (state carries forward) */
  let prev = [];
  const rows = [];
  const signals = [];
  for (const t of times) {
    const features = JSON.parse(fs.readFileSync(file(t), 'utf8'));
    const out = await evaluateHealth({ cfg: config, tEval: t, runId: 'replay', features, prev });
    for (const r of out.rows) { rows.push({ ts: r.ts, workunit: r.workunit, module: r.module, indicator: r.indicator, status: r.status, failure_mode: r.failure_mode ?? null, score: r.score, modes: r.detail?.modes || null }); }
    for (const s of out.signals || []) { if (s.action !== 'update') { signals.push({ at: new Date(t).toISOString(), action: s.action, id: s.signal.id, severity: s.signal.severity }); } }
    prev = rowsAsPrev(out.rows);
  }
  const tfile = path.join(dir, 'truth.json');
  let truthRows;
  if (useCache && fs.existsSync(tfile)) { truthRows = JSON.parse(fs.readFileSync(tfile, 'utf8')); }
  else { truthRows = await q.query({ query: TRUTH_SQL, parameters: [{ value: from }, { value: to }] }); fs.writeFileSync(tfile, JSON.stringify(truthRows)); }
  const workunits = [...new Set(config.assets.map(a => a.workunit))];
  const report = score({ truthRows, healthRows: rows, from, to, workunits });
  report.plantType = type; report.size = size; report.dataset = name; report.stepMin = stepMin; report.signalActions = signals.length;
  if (!qdb) { await q.close(); }
  return { report, rows, signals };
}

export function printReport(rep, log = console.log) {
  const s = rep.summary;
  log(`${rep.plantType}/${rep.size} ${rep.window.from} → ${rep.window.to}: ${s.failures} failures, detected before F ${s.detectedBeforeF}, ≥24 h ${s.detectedBeforeF24h}/${s.eligible24h} eligible (${s.pctDetected24hOfEligible} %), missed ${s.missed}, false alerts ${s.falseAlerts} (${s.falseAlertsPerAssetWeek}/asset-week over ${rep.assetWeeks} asset-weeks), median lead ${s.medianLeadH} h; unexplained (strict) ${s.unexplainedAlerts} = ${s.unexplainedPerAssetWeek}/asset-week`);
  for (const m of rep.byFailureMode) {
    log(`  ${m.failureMode.padEnd(26)} n=${m.n} det=${m.detected} 24h=${m.detected24h}/${m.eligible24h} shortPF=${m.shortPF} medLead=${m.medianLeadH}`);
  }
  if (rep.unexplainedList?.length) { log('  unexplained: ' + rep.unexplainedList.map(f => `${f.workunit}/${f.module || '-'}@${f.at.slice(5, 16)}[${f.indicators.join(',')}]`).join('; ')); }
  if (rep.falseAlertList.length) { log('  false: ' + rep.falseAlertList.map(f => `${f.workunit}/${f.module || '-'}@${f.at.slice(5, 16)}`).join(', ')); }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const a = parseArgs(process.argv.slice(2));
  const { report } = await replay({ name: a.name, type: a.type, size: a.size || 'M', from: a.from, to: a.to, stepMin: Number(a.step || 60), useCache: !a.nocache });
  printReport(report);
  const out = a.out || path.join(HERE, 'reports', 'replay-' + a.name + '.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(report, null, 1));
  if (a.events) { for (const e of report.events) { console.log(`  ${e.workunit}/${e.module || '-'} ${e.failureMode} ${e.injectedBy} onset ${e.onset.slice(5, 16)} P ${e.p?.slice(5, 16)} F ${e.f.slice(5, 16)} pf=${e.pfH} first=${e.firstAlert?.slice(5, 16) ?? '-'} lead=${e.leadH} ${e.indicator ?? ''}`); } }
}
