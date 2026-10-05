#!/usr/bin/env node
/*
 * prepare.mjs — build scoring datasets one after another (one QuestDB holds one dataset) and cache
 * the health features + truth of each, so score/replay.mjs can re-score them without QuestDB.
 *
 *   TZ=UTC node tools/prepare.mjs <name>:<plantType>[:size] …   [--keep-first]  (e.g. mf2:metal-fab ps1:plastics-molding)
 * A name whose dataset is already loaded can skip the rebuild with --loaded <name>.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { replay, printReport } from '../score/replay.mjs';
import fs from 'node:fs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const loaded = args.includes('--loaded') ? args[args.indexOf('--loaded') + 1] : null;
const FROM = '2026-09-20T00:00:00Z', TO = '2026-10-04T00:00:00Z';
for (const spec of args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--loaded')) {
  const [name, type, size = 'M'] = spec.split(':');
  if (name !== loaded) {
    const r = spawnSync(process.execPath, [path.join(HERE, 'dataset.mjs'), '--type', type, '--size', size, '--days', '14', '--to', TO, '--reset', '--scenarios', path.join(HERE, '..', 'score', 'scenarios', type + '.json')], { stdio: 'inherit', env: { ...process.env, TZ: 'UTC' } });
    if (r.status !== 0) { console.error('dataset failed for ' + spec); process.exit(1); }
  }
  const { report } = await replay({ name, type, size, from: FROM, to: TO, useCache: false });
  printReport(report);
  fs.mkdirSync(path.join(HERE, '..', 'score', 'reports'), { recursive: true });
  fs.writeFileSync(path.join(HERE, '..', 'score', 'reports', 'replay-' + name + '.json'), JSON.stringify(report, null, 1));
  if (args.includes('--official')) { await official({ name, type, size }); }
}

/*
 * The official numbers: the real harness catches up the whole dataset through all four push streams
 * (watermarks, sink, asset_health written), then POST /score's code scores asset_health vs sim_truth.
 */
async function official({ name, type, size }) {
  const { Qdb } = await import('../harness/qdb.mjs');
  const { Sink } = await import('../harness/sink.mjs');
  const { Harness } = await import('../harness/streams.mjs');
  const { loadPlantConfig } = await import('../harness/config.mjs');
  const { scoreWindow } = await import('../score/service.mjs');
  const qdb = new Qdb();
  for (const t of ['asset_health', 'sync_state']) { await qdb.exec('DROP TABLE IF EXISTS ' + t); }
  const cfg = await loadPlantConfig({ type, size });
  const sink = new Sink();
  const end = Date.parse(TO);
  const h = new Harness({ qdb, sink, cfg, clock: async () => end, maxChunkMin: 60, startAt: Date.parse(FROM), log: console.log });
  await h.init();
  const t0 = Date.now();
  const runs = await h.drain({ onRun: (r, k) => { if (k % 48 === 0) { console.log(`  official ${name}: run ${k} → ${r.health.windowEnd} (${Math.round((Date.now() - t0) / 1000)} s)`); } } });
  const rep = await scoreWindow({ qdb, cfg, from: FROM, to: TO });
  rep.dataset = name; rep.harness = { runs, wallSec: Math.round((Date.now() - t0) / 1000), delivered: Object.fromEntries(['health', 'usage', 'aggregate', 'quality', 'snapshot'].map(s => [s, sink.records[s].size])), windows: sink.windows.length };
  fs.writeFileSync(path.join(HERE, '..', 'score', 'reports', 'official-' + name + '.json'), JSON.stringify(rep, null, 1));
  console.log('OFFICIAL'); printReport(rep);
  console.log('  harness: ' + JSON.stringify(rep.harness));
  await qdb.close();
}
