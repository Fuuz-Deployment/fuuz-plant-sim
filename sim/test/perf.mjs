#!/usr/bin/env node
/*
 * perf.mjs — measured engine performance (not part of npm test; run `npm run perf`).
 *
 *  1. live budget: a ~1500-tag synthetic plant stepped for 2 sim-hours. Reports the sim-seconds per
 *     wall-second one core sustains, and the CPU share timeFactor 60 needs.
 *  2. backfill: a ~300-tag synthetic plant, 1 sim-day into QuestDB (QDB_HTTP, default the agent-A
 *     instance on :9100) — sim-days per wall-minute and rows/s. Skipped when QuestDB is not up.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeSynthPlant } from './lib/synth.mjs';
import { loadPlant } from '../src/plant.mjs';
import { Engine } from '../src/engine.mjs';
import { runBackfill } from '../src/backfill.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const QDB = process.env.QDB_HTTP || 'http://localhost:9100';
const live = Number(process.env.LIVE_MACHINES || 29);
const bf = Number(process.env.BF_MACHINES || 6);
const bfDays = Number(process.env.BF_DAYS || 1);

{
  const root = writeSynthPlant(path.join(HERE, '.tmp', 'perf-live'), live);
  const { plant, profile } = loadPlant(root, 'synth', 'M');
  const e = new Engine(plant, { seed: 1, startMs: Date.UTC(2026, 9, 4, 6), profile });
  const simH = 2;
  const t0 = process.cpuUsage(); const w0 = performance.now();
  e.advanceTo(e.startMs + simH * 3600000);
  const wall = (performance.now() - w0) / 1000; const cpu = process.cpuUsage(t0); const cpuS = (cpu.user + cpu.system) / 1e6;
  const factor = simH * 3600 / wall;
  console.log(`live: ${plant.counts.tags} tags, ${plant.counts.machines} machines, step ${e.stepMs} ms`);
  console.log(`  ${simH} sim-h in ${wall.toFixed(2)} s wall (${cpuS.toFixed(2)} s CPU) → sustains timeFactor ≈ ${Math.round(factor)} on one core; timeFactor 60 needs ≈ ${(60 / factor * 100).toFixed(1)}% of a core`);
  console.log(`  signal samples/s at 60x: ${Math.round(plant.counts.estSamplesPerSec * 60)}; nan=${e.nanCount}`);
}

{
  let up = false;
  try { up = (await fetch(QDB + '/exec?query=select%201')).ok; } catch { /* down */ }
  if (!up) { console.log('backfill: QuestDB not reachable at ' + QDB + ' — skipped'); }
  else {
    const root = writeSynthPlant(path.join(HERE, '.tmp', 'perf-bf'), bf);
    const to = Date.UTC(2026, 8, 20);
    const st = await runBackfill({ plantRoot: root, type: 'synth', size: 'M', seed: 3, from: to - bfDays * 86400000, to, qdb: QDB });
    console.log(`backfill: ${st.tags} tags, ${bfDays} sim-day(s): ${st.status} in ${st.wallSec} s → ${st.simDaysPerWallMin} sim-days/wall-min, ${st.rowsPerSec} rows/s, rows ${JSON.stringify(st.rows)}${st.error ? ' error ' + st.error : ''}`);
  }
}
