/*
 * profile-run.mjs — run a real plant type through the engine headless and summarise what it did:
 * state-time mix per machine, production, facts, failure onsets, NaNs, warnings, signals that never
 * moved or sat at their EURange limits. Used by test/profiles.test.mjs and `node test/lib/profile-run.mjs <type> <size> <hours>`.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPlant } from '../../src/engine/plant.mjs';
import { Engine } from '../../src/engine/engine.mjs';

export const PLANT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'plant');

export function runProfile(type, size, hours, { root = PLANT_ROOT, seed = 20261004, faultRate = 1, injectAll = false, startMs = Date.UTC(2026, 8, 28, 4) } = {}) {
  const { plant, profile } = loadPlant(root, type, size);
  const e = new Engine(plant, { seed, startMs, profile, faultRate, autoMes: true });
  const stateMs = new Map(e.machines.map(m => [m.code, {}]));
  const ev = {}, facts = {}, truth = new Map();
  let counted = new Map(e.machines.map(m => [m.code, 0]));
  e.on('event', (m, r) => { const k = r.kind === 'production' ? 'production:' + r.data.kind : r.kind; ev[k] = (ev[k] || 0) + 1; });
  e.on('fact', (m, f) => { facts[f.type] = (facts[f.type] || 0) + 1; if (f.type === 'Count') { counted.set(m.code, counted.get(m.code) + f.payload.pieces); } });
  e.on('truth', r => truth.set(r.truth_id, r));
  const sig = e.signals.map(s => ({ s, min: Infinity, max: -Infinity, atLo: 0, atHi: 0, n: 0 }));
  if (injectAll) { for (const m of e.machines) { for (const f of m.failures) { e.inject({ machine: m.code, failureMode: f.id, startP: 1 }); } } }
  const t0 = performance.now();
  const end = e.startMs + hours * 3600000;
  while (e.now < end) {
    e.step();
    for (const m of e.machines) { const s = stateMs.get(m.code); s[m.stateName] = (s[m.stateName] || 0) + e.stepMs; }
    if (e.stepIdx % 10 === 0) {
      for (const x of sig) {
        const v = e.val[x.s.i];
        if (typeof v !== 'number') { continue; }
        x.n++; if (v < x.min) { x.min = v; } if (v > x.max) { x.max = v; }
        if (typeof x.s.def.lo === 'number' && v <= x.s.def.lo) { x.atLo++; }
        if (typeof x.s.def.hi === 'number' && v >= x.s.def.hi) { x.atHi++; }
      }
    }
  }
  const wallS = (performance.now() - t0) / 1000;
  const machines = e.machines.map(m => {
    const s = stateMs.get(m.code);
    const tot = Object.values(s).reduce((a, b) => a + b, 0) || 1;
    return {
      code: m.code, ptype: m.ptype, mode: m.mode,
      states: Object.fromEntries(Object.entries(s).sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, Math.round(v / tot * 1000) / 10])),
      good: m.goodCount, scrap: m.scrapCount, counted: counted.get(m.code), cmds: m.cmdLastSeq
    };
  });
  const flat = sig.filter(x => x.n > 0 && x.max === x.min && x.s.def.behavior.type !== 'constant' && x.s.def.behavior.type !== 'setpoint').map(x => x.s.tag.path.split('/').slice(-2).join('/') + '=' + x.max);
  const pinned = sig.filter(x => x.n > 0 && (x.atHi / x.n > 0.2)).map(x => x.s.tag.path.split('/').slice(-2).join('/') + ' at hi ' + Math.round(x.atHi / x.n * 100) + '%');
  return { type, size, hours, tags: plant.counts.tags, machinesN: plant.counts.machines, stepMs: e.stepMs, wallS, simPerWall: Math.round(hours * 3600 / wallS), nan: e.nanCount, warnings: e.warnings, machines, events: ev, facts, truth: [...truth.values()], flat, pinned, engine: e };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const [type, size = 'M', hours = '24'] = process.argv.slice(2);
  const r = runProfile(type, size, Number(hours), { injectAll: process.env.INJECT === '1' });
  delete r.engine;
  console.log(JSON.stringify({ ...r, truth: r.truth.map(t => [t.workunit, t.module, t.failure_mode, t.injected_by, t.p_ts ? 'P' : '-', t.f_ts ? 'F' : '-', t.cleared_ts ? 'C' : '-']) }, null, 1));
}
