#!/usr/bin/env node
/*
 * build-config.mjs — the plant configuration the 5-minute flow runs with (data, not code).
 *
 *   node tools/build-config.mjs <plantType> [size]      → config/plants/<plantType>-<size>.json
 *   node tools/build-config.mjs --all                   → every validated plant type, every size
 *
 * Source: the resolved plant (contracts/lib/resolve.mjs: paths, codes, tag metadata) and the
 * archetypes' failure modes read as an FMEA: which signals a failure mode moves, in which direction,
 * how much at F, and which counter drives a usage-based mode. It does NOT read sim_truth or anything
 * the sim does at run time. Engineering equivalent: the CM engineer's FMEA plus the OEM limits.
 *
 * Output shape (documented in analytics/README.md § Plant config):
 *   { plantType, size, site, generatedFrom, detectors (config/detectors.json),
 *     assets:   [{ workunit, module, equipmentCode, archetype, kind }],
 *     monitors: [{ id, path, workunit, module, equipmentCode, signal, unit, lo, hi, archetype, kind:'level'|'scatter',
 *                  algo, signalType, dir, mag, magMode, conditional, modes:[…], isoClass? }],
 *     usage:    [{ id, path, workunit, module, equipmentCode, signal, failureMode, pAt, fAt, unit }],
 *     push5m:   [{ path, workunit, module, equipmentCode, signal, class, unit }],
 *     counters: [{ path, workunit, module, equipmentCode, signal, unit }] }
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCatalog, resolvePlant } from '../../contracts/lib/resolve.mjs';
import { parse, identifiers, compile } from '../../contracts/lib/expr.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '..', '..');
export const DETECTORS = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'config', 'detectors.json'), 'utf8'));

const NUMERIC = new Set(['Double', 'Float', 'Int16', 'Int32', 'Int64', 'UInt16', 'UInt32', 'UInt64', 'Byte', 'SByte']);

/* Strings that appear as literals in an expression (phase names, states). */
const literals = src => [...String(src).matchAll(/'([^']*)'|"([^"]*)"/g)].map(m => m[1] ?? m[2]);

/*
 * The at-F magnitude of an effect, evaluated with the machine running at rate and the instance's
 * params. Conditional effects (phase == 'Ramp' ? … : 0, sp.x > 0 ? … : 0) are evaluated over each
 * branch; the largest |value| is the magnitude and `conditional` marks that it only shows in some
 * phases (the detector then has a diluted signal; see README § Known limits).
 */
export function effectMagnitude(mag, params, signalDef = null) {
  if (typeof mag === 'number') { return { mag, conditional: false }; }
  const ids = [...identifiers(parse(String(mag)))];
  /* a magnitude written against another signal's previous value (sig.TonnageReference / 4 * 0.24) is
     taken RELATIVE to the signal's own base value evaluated the same way: mode 'mul' */
  if (ids.some(i => i.startsWith('sig.')) && signalDef) {
    const b = signalDef.behavior || {};
    const baseSrc = b.value ?? b.target ?? b.expr;
    if (baseSrc !== undefined) {
      const sig = new Proxy({}, { get: () => 1, has: () => true, getOwnPropertyDescriptor: () => ({ value: 1, enumerable: true, configurable: true }) });
      const ctx = { running: 1, speedPct: 1, load: 1, speed: 1, state: 'Running', phase: '', ambient: 21, param: params, sp: {}, uow: {}, job: {}, product: {}, sig, wu: {}, peer: {} };
      const rng = { rand: () => 0.5, gauss: () => 0 };
      try {
        const m = Number(compile(String(mag), rng)(ctx));
        const base = typeof baseSrc === 'number' ? baseSrc : Number(compile(String(baseSrc), rng)(ctx));
        if (Number.isFinite(m) && Number.isFinite(base) && base !== 0 && m !== 0) { return { mag: m / Math.abs(base), conditional: false, relative: true }; }
      } catch { /* fall through */ }
    }
  }
  const spNames = ids.filter(i => i.startsWith('sp.')).map(i => i.slice(3));
  const phases = ids.includes('phase') ? ['', ...literals(mag)] : [''];
  const states = ids.includes('state') ? ['Running', ...literals(mag)] : ['Running'];
  const spVals = spNames.length ? [-1, 1] : [0];
  const f = compile(String(mag), { rand: () => 0.5, gauss: () => 0 });
  const vals = [];
  for (const phase of phases) {
    for (const state of states) {
      for (const sv of spVals) {
        const sp = Object.fromEntries(spNames.map(n => [n, sv]));
        const v = Number(f({ running: 1, speedPct: 1, load: 1, speed: 1, state, phase, ambient: 21, param: params, sp, uow: {}, job: {}, product: {}, sig: {}, wu: {}, peer: {} }));
        if (Number.isFinite(v)) { vals.push(v); }
      }
    }
  }
  if (!vals.length) { return { mag: null, conditional: true }; }
  const best = vals.reduce((a, b) => (Math.abs(b) > Math.abs(a) ? b : a), 0);
  const conditional = vals.some(v => Math.abs(v - best) > 1e-12);
  return { mag: best === 0 ? null : best, conditional };
}

/* the resolved signal definition of a machine or module signal */
const sigDef = (m, mod, name) => ((mod || m).signals || []).find(s => s.name === name) || null;

/*
 * Running gate of a monitor. 'running' (default): only buckets where the machine ran the whole time
 * (features_level.sql). 'none': the value is latched at an event that happens when the machine is NOT
 * running (a brake stopping time is measured at each stop), so it is read hour by hour without the gate
 * (features_scatter.sql hourly means).
 */
export const gateOf = s => {
  const b = s && s.behavior;
  return b && b.type === 'perCycle' && !/^(cycle|piece|stack|bundle|uowStart|uowEnd)$/.test(String(b.on)) ? 'none' : 'running';
};

const matches = (rule, ctx) => Object.entries(rule.match || {}).every(([k, re]) => new RegExp(re).test(String(ctx[k] ?? '')));

export function pickAlgo(ctx, det = DETECTORS) {
  return det.algorithms.find(r => matches(r, ctx)) || det.algorithms[det.algorithms.length - 1];
}

export function buildPlantConfig({ root = ROOT, type, size = 'M', catalog = null, det = DETECTORS }) {
  const cat = catalog || loadCatalog(root);
  const profile = cat.profiles.get(type);
  if (!profile) { throw new Error('unknown plant type ' + type); }
  const plant = resolvePlant({ profile, archetypes: cat.archetypes, binding: cat.bindings.get(type) || null, size });
  const tagBy = new Map(plant.tags.map(t => [t.workunit + '|' + (t.module || '') + '|' + t.signal, t]));
  const assets = [];
  const mons = new Map();
  const usage = [];
  for (const m of plant.machines) {
    const hier = { site: m.siteCode, area: m.areaCode, line: m.lineCode || '' };
    assets.push({ ...hier, workunit: m.code, module: '', equipmentCode: m.code, archetype: m.archetype, kind: 'machine' });
    const modBy = new Map(m.modules.map(x => [x.code, x]));
    for (const x of m.modules) { assets.push({ ...hier, workunit: m.code, module: x.code, equipmentCode: x.code, archetype: x.archetype, kind: 'module' }); }
    for (const f of m.failureModes) {
      const mod = f.moduleCode ? modBy.get(f.moduleCode) : null;
      const params = (mod || m).params || {};
      const archetype = (mod || m).archetype;
      if (f.usageDriven) {
        const t = tagBy.get(m.code + '|' + (f.moduleCode || '') + '|' + f.usageDriven.signal);
        if (t) {
          usage.push({ id: t.path + '#' + f.id, path: t.path, workunit: m.code, module: f.moduleCode || '', equipmentCode: f.moduleCode || m.code, signal: t.signal, failureMode: f.id, pAt: f.usageDriven.pAt, fAt: f.usageDriven.fAt, unit: t.unit || '' });
        }
      }
      for (const e of f.effects || []) {
        const t = tagBy.get(m.code + '|' + (f.moduleCode || '') + '|' + e.signal);
        if (!t || !NUMERIC.has(t.dataType) || t.class === 'COUNTER') { continue; }
        const kind = e.shape === 'noise' ? 'scatter' : 'level';
        const key = t.path + '#' + kind;
        const sdef = sigDef(m, mod, e.signal);
        const { mag, conditional, relative } = effectMagnitude(e.magnitude, params, sdef);
        if (!mons.has(key)) {
          const ctx = { unit: t.unit || '', signal: t.signal, archetype };
          const a = kind === 'scatter' ? det.scatterAlgo : pickAlgo(ctx, det);
          const mon = {
            id: key, path: t.path, workunit: m.code, module: f.moduleCode || '', equipmentCode: f.moduleCode || m.code, signal: t.signal,
            unit: t.unit || '', lo: t.lo ?? null, hi: t.hi ?? null, archetype, kind, algo: a.algo, signalType: a.signalType,
            indicator: a.algo + '.' + t.signal, effects: []
          };
          if (a.algo === 'vibration_zone') { mon.isoClass = det.iso10816.byArchetype[archetype] || det.iso10816.default; }
          mon.gate = gateOf(sdef);
          if (kind === 'scatter') { mon.perCycle = !!(sdef && sdef.behavior && sdef.behavior.type === 'perCycle'); }
          mons.set(key, mon);
        }
        mons.get(key).effects.push({ failureMode: f.id, shape: e.shape || 'linear', mode: relative ? 'mul' : (e.mode || 'add'), mag, conditional });
      }
    }
    /* derived monitors: signals the engine computes from others (corner imbalance, current imbalance,
       parallelism) are not effect targets but carry the failure; watch them on assets with failure modes */
    for (const rule of det.derived || []) {
      for (const scope of [null, ...m.modules]) {
        const code = scope ? scope.code : '';
        const scopeModes = m.failureModes.filter(f => (f.moduleCode || '') === code).map(f => f.id);
        if (!scopeModes.length) { continue; }
        for (const s of (scope || m).signals || []) {
          if (!new RegExp(rule.signal).test(s.name)) { continue; }
          const t = tagBy.get(m.code + '|' + code + '|' + s.name);
          if (!t || !NUMERIC.has(t.dataType) || mons.has(t.path + '#level')) { continue; }
          mons.set(t.path + '#level', {
            id: t.path + '#level', path: t.path, workunit: m.code, module: code, equipmentCode: code || m.code, signal: s.name, unit: t.unit || '',
            lo: t.lo ?? null, hi: t.hi ?? null, archetype: (scope || m).archetype, kind: 'level', algo: rule.algo, signalType: rule.signalType,
            indicator: rule.algo + '.' + s.name, gate: gateOf(s), derived: true, fixedDir: rule.dir ?? 0,
            effects: scopeModes.map(id => ({ failureMode: id, shape: 'exp', mode: 'add', mag: null, conditional: true }))
          });
        }
      }
    }
  }
  /* one threshold per monitor: the most sensitive effect (smallest |magnitude|) sets mag/dir; a
     signal pushed both ways by different modes is watched two-sided (dir 0) */
  /* thermal peers: the other temperatures in the same scope. Their median deviation is the scope's
     common mode (a lot's new melt / mould setpoint moves every zone; ambient moves them all), which the
     thermal-rise indicator removes. The plant has no setpoint or ambient tags to do this directly. */
  const peersOf = mon => plant.tags.filter(t => t.workunit === mon.workunit && (t.module || '') === mon.module && t.signal !== mon.signal
    && t.unit === 'degC' && NUMERIC.has(t.dataType) && !t.standard).map(t => t.path);
  for (const mon of mons.values()) { if (mon.algo === 'thermal_rise') { mon.peers = peersOf(mon); } }
  const monitors = [...mons.values()].map(mon => {
    const eff = mon.effects.filter(e => e.mag !== null);
    const dirs = new Set(eff.map(e => Math.sign(e.mag)));
    const best = eff.reduce((a, b) => (!a || Math.abs(b.mag) < Math.abs(a.mag) ? b : a), null);
    return {
      ...mon,
      dir: mon.fixedDir !== undefined ? mon.fixedDir : (dirs.size === 1 ? [...dirs][0] : 0),
      fixedDir: undefined,
      mag: best ? Math.abs(best.mag) : null,
      magMode: best ? best.mode : 'add',
      conditional: eff.length ? eff.every(e => e.conditional) : true,
      modes: [...new Set(mon.effects.map(e => e.failureMode))],
      effects: undefined
    };
  });
  const tagOut = t => ({ path: t.path, workunit: t.workunit, module: t.module || '', equipmentCode: t.module || t.workunit, signal: t.signal, class: t.class, unit: t.unit || '' });
  const push5m = plant.tags.filter(t => t.push === '5m').map(tagOut);
  const counters = plant.tags.filter(t => t.push === '5m' && t.class === 'COUNTER' && !/^Status\/(GoodCount|ScrapCount)$/.test(t.signal)).map(tagOut);
  return {
    plantType: type, size, site: plant.site?.code || plant.site, enterprise: plant.enterprise?.code || plant.enterprise,
    generatedFrom: { profile: type, archetypes: [...new Set(assets.map(a => a.archetype))].sort() },
    detectors: det, assets, monitors, usage, push5m, counters
  };
}

export function writePlantConfig(cfg, dir = path.join(HERE, '..', 'config', 'plants')) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, cfg.plantType + '-' + cfg.size + '.json');
  fs.writeFileSync(file, JSON.stringify({ ...cfg, detectors: undefined }, null, 1) + '\n');
  return file;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  const cat = loadCatalog(ROOT);
  const jobs = args[0] === '--all'
    ? [...cat.profiles.values()].flatMap(p => ['S', 'M', 'L'].filter(s => p.sizes?.[s]).map(s => [p.id, s]))
    : [[args[0] || 'metal-fab', args[1] || 'M']];
  for (const [type, size] of jobs) {
    try {
      const cfg = buildPlantConfig({ type, size, catalog: cat });
      const file = writePlantConfig(cfg);
      console.log(`${type}/${size}: ${cfg.assets.length} assets, ${cfg.monitors.length} monitors (${cfg.monitors.filter(m => m.kind === 'scatter').length} scatter, ${cfg.monitors.filter(m => m.mag === null).length} without magnitude), ${cfg.usage.length} usage, ${cfg.push5m.length} push tags → ${path.relative(process.cwd(), file)}`);
    } catch (e) { console.log(`${type}/${size}: FAILED ${e.message}`); }
  }
}
