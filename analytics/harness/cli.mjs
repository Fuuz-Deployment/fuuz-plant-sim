#!/usr/bin/env node
/*
 * cli.mjs — the harness from a shell.
 *
 *   node harness/cli.mjs run [--streams health,usage] [--drain]   POST /run (or drain the backlog)
 *   node harness/cli.mjs score --from <ISO> --to <ISO>            POST /score (sim time)
 *   node harness/cli.mjs offline on|off                           POST /sink/offline
 *   node harness/cli.mjs streams | health | signals               GET …
 *
 * Talks to a running harness at HARNESS_URL (default http://localhost:4853). With --local, run, drain
 * and score execute in-process instead (same env as server.mjs: QDB_*, PLANT_TYPE/SIZE, CLOCK, START_AT).
 * Run with TZ=UTC.
 */
import { parseArgs } from './args.mjs';

const [cmd, ...rest] = process.argv.slice(2);
const a = parseArgs(rest);
const base = (process.env.HARNESS_URL || 'http://localhost:4853').replace(/\/$/, '');

async function call(method, p, body) {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json();
  if (!r.ok) { throw new Error(r.status + ' ' + (j.error || JSON.stringify(j))); }
  return j;
}

async function local() {
  const { Qdb } = await import('./qdb.mjs');
  const { Sink } = await import('./sink.mjs');
  const { Harness } = await import('./streams.mjs');
  const { activePlant, loadPlantConfig, makeClock } = await import('./config.mjs');
  const plant = await activePlant();
  if (!plant) { throw new Error('set PLANT_TYPE (and PLANT_SIZE) or SIM_URL'); }
  const cfg = await loadPlantConfig(plant);
  const qdb = new Qdb();
  const h = new Harness({ qdb, sink: new Sink({ file: process.env.SINK_FILE || null }), cfg, clock: makeClock({ qdb }), maxChunkMin: Number(process.env.MAX_CHUNK_MIN || 60), startAt: process.env.START_AT ? Date.parse(process.env.START_AT) : undefined, log: console.log });
  await h.init();
  return { h, qdb, cfg };
}

const out = x => console.log(JSON.stringify(x, null, 1));
const streams = a.streams ? String(a.streams).split(',') : undefined;
try {
  switch (cmd) {
    case 'run':
      if (a.local) {
        const { h, qdb } = await local();
        if (a.drain) {
          const n = await h.drain({ streams, onRun: (r, k) => { if (k % 24 === 0) { console.log('run ' + k + ': ' + Object.entries(r).map(([s, x]) => s + ' ' + x.windowEnd + (x.ok ? '' : ' FAILED ' + x.message)).join(' | ')); } } });
          console.log('drained in ' + n + ' runs'); out(await h.streams());
        } else { out(await h.run(streams)); }
        await qdb.close();
      } else { out(await call('POST', '/run', streams ? { streams } : {})); }
      break;
    case 'score':
      if (!a.from || !a.to) { throw new Error('score needs --from and --to (ISO, sim time)'); }
      if (a.local) {
        const { qdb, cfg } = await local();
        const { scoreWindow } = await import('../score/service.mjs');
        out((await scoreWindow({ qdb, cfg, from: a.from, to: a.to })).summary);
        await qdb.close();
      } else { const r = await call('POST', '/score', { from: a.from, to: a.to }); out({ summary: r.summary, byFailureMode: r.byFailureMode }); }
      break;
    case 'offline': out(await call('POST', '/sink/offline', { offline: rest[0] === 'on' || rest[0] === 'true' })); break;
    case 'streams': out(await call('GET', '/streams')); break;
    case 'health': out(await call('GET', '/health')); break;
    case 'signals': out(await call('GET', '/signals')); break;
    default:
      console.log('usage: cli.mjs run [--streams a,b] [--drain --local] | score --from ISO --to ISO [--local] | offline on|off | streams | health | signals');
      process.exitCode = cmd ? 2 : 0;
  }
} catch (e) { console.error(e.message); process.exitCode = 1; }
