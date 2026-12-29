#!/usr/bin/env node
/*
 * validate.mjs — schema + semantic validation of every archetype, profile and binding.
 *
 *   node contracts/validate.mjs                 # everything, exit 1 on any error
 *   node contracts/validate.mjs --json          # machine-readable report (the console uses it)
 *   node contracts/validate.mjs --profile steel-processing
 *
 * Schema checks catch shape errors; the semantic checks below catch what a schema cannot:
 * dangling archetype references, signals that collide after overrides, expressions that do not
 * parse or read names that do not exist, failure modes that affect missing signals, bindings that
 * disagree with the app's hierarchy snapshot. A profile that passes here is one the engine can run.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';
import { parse, identifiers, compile } from './lib/expr.mjs';
import { loadCatalog, catalogProblems, resolvePlant, includedKeys, MACHINE_LEVELS, MODULE_LEVELS, STATES } from './lib/resolve.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');

/* Roots an expression may read (contracts/profile.md § Expression context). */
export const CONTEXT_ROOTS = new Set(['speed', 'speedPct', 'running', 'state', 'load', 'ambient', 't', 'hour', 'shift', 'phase', 'uow', 'job', 'param', 'sig', 'wu', 'sp', 'cutLength', 'peer', 'product', 'roof']);

/* signal.sensor: every sensor effect a profile may set is numeric (sim/src/sensor.mjs) */
const sensorErrors = s => ((s.sensor || []).length && (s.dataType === 'String' || s.dataType === 'Boolean') ? [s.name + ': sensor effects (' + s.sensor.map(e => e.type).join(', ') + ') need a numeric signal, not ' + s.dataType] : []);

export function validateAll({ root = ROOT, only = null } = {}) {
  const ajv = new Ajv2020({ allErrors: true, strict: true, allowUnionTypes: true });
  const load = f => JSON.parse(fs.readFileSync(path.join(HERE, f), 'utf8'));
  ajv.addSchema(load('archetype.schema.json'), 'archetype.schema.json');
  ajv.addSchema(load('profile.schema.json'), 'profile.schema.json');
  ajv.addSchema(load('binding.schema.json'), 'binding.schema.json');
  const vArch = ajv.getSchema('archetype.schema.json');
  const vProf = ajv.getSchema('profile.schema.json');
  const vBind = ajv.getSchema('binding.schema.json');

  const cat = loadCatalog(root);
  const report = { errors: [], warnings: [], plantTypes: [] };
  const err = (where, msg) => report.errors.push(where + ': ' + msg);
  const warn = (where, msg) => report.warnings.push(where + ': ' + msg);
  const raw = f => JSON.parse(fs.readFileSync(f, 'utf8'));
  /* files that did not load, and ids used twice. Checking one plant: only what is wrong with that one */
  const mine = c => !only || (c.kind === 'profile' && c.id === only);
  for (const c of (cat.problems || []).filter(mine)) { err(c.kind + ' ' + c.id, c.file + ': ' + c.message); }
  for (const c of cat.conflicts.filter(x => mine(x) && !cat.problems.some(p => p.file === x.file))) { err(c.kind + ' ' + c.id, c.file + ' uses an id that ' + c.existing + ' already has: pick another id'); }
  /* checking one plant: of the archetypes, only those it uses */
  const uses = only ? JSON.stringify(cat.profiles.get(only)?.tree || []) : null;
  const schemaErrors = (v, where) => (v.errors || []).forEach(e => err(where, 'schema ' + (e.instancePath || '/') + ' ' + e.message + (e.params && e.params.additionalProperty ? ' (' + e.params.additionalProperty + ')' : '')));

  /* expression check: parses, and every identifier is a known root (and, where checkable, a known name) */
  const checkExpr = (where, value, known) => {
    if (typeof value !== 'string') { return; }
    let ast;
    try { ast = parse(value); } catch (e) { err(where, 'expression does not parse: ' + e.message); return; }
    for (const id of identifiers(ast)) {
      const [head, ...rest] = id.split('.');
      if (!CONTEXT_ROOTS.has(head)) { err(where, "expression reads unknown name '" + id + "' in: " + value); continue; }
      const sub = rest.join('.');
      if (head === 'sig' && known.sig && !known.sig.has(sub)) { err(where, "sig." + sub + ' is not a signal in this scope'); }
      if (head === 'wu' && known.wu && !known.wu.has(sub)) { err(where, "wu." + sub + ' is not a WorkUnit-level signal'); }
      if (head === 'param' && known.param && !known.param.has(sub)) { err(where, "param." + sub + ' is not a param of this instance'); }
      if (head === 'uow' && known.uow && !known.uow.has(sub)) { err(where, "uow." + sub + ' is not a unitOfWork attribute'); }
      if (head === 'sp' && known.sp && !known.sp.has(sub)) { err(where, "sp." + sub + ' is not a phase setpoint of this machine'); }
      if (head === 'product' && known.product && !known.product.has(sub)) { err(where, 'product.' + sub + ' is not an attribute of any product in this profile'); }
      if (head === 'peer' && known.peer && !known.peer.has(sub)) { err(where, 'peer.' + sub + ' is not <NODE_KEY with - as _>.<WorkUnit-level signal> of an included machine'); }
    }
  };
  const walkExprs = (where, obj, known) => {
    /* every string-valued numeric field in behaviours / effects / process is an expression */
    const visit = (o, p) => {
      if (o === null || typeof o !== 'object') { return; }
      for (const [k, v] of Object.entries(o)) {
        /* batch phase setpoints: every value is an expression, keyed by setpoint name */
        if (k === 'setpoints' && v && typeof v === 'object') {
          for (const [sk, sv] of Object.entries(v)) { if (typeof sv === 'string') { checkExpr(where + p + '.setpoints.' + sk, sv, known); } }
          continue;
        }
        if (typeof v === 'string' && ['value', 'expr', 'target', 'ambient', 'rise', 'load', 'rate', 'increment', 'start', 'magnitude', 'shift', 'nominalSpeed', 'nominalCpm', 'nominalRate', 'when', 'lsl', 'usl'].includes(k)) {
          checkExpr(where + p + '.' + k, v, known);
        } else if (typeof v === 'object') { visit(v, p + '.' + k); }
      }
    };
    visit(obj, '');
  };

  /* ── archetypes ── */
  for (const a of cat.archetypes.values()) {
    if (uses !== null && !uses.includes('"archetype":"' + a.id + '"')) { continue; }
    const where = 'archetype ' + a.id;
    const data = raw(a._file);
    if (!vArch(data)) { schemaErrors(vArch, where); continue; }
    if (path.basename(a._file, '.json') !== a.id) { err(where, 'id must equal the file name'); }
    const names = new Set();
    for (const s of a.signals) {
      if (names.has(s.name)) { err(where, 'duplicate signal ' + s.name); }
      names.add(s.name);
      if (s.class === 'ENUM' && !(s.states && s.states.length)) { err(where, s.name + ': ENUM needs states'); }
      if (s.dataType === 'String' && s.class !== 'STRING') { err(where, s.name + ': String dataType must be class STRING'); }
      if (s.class === 'COUNTER' && s.push === '5m') { /* fine: counters are pushed as deltas */ }
      if (typeof s.lo === 'number' && typeof s.hi === 'number' && s.hi <= s.lo) { err(where, s.name + ': hi must be > lo'); }
      for (const e of sensorErrors(s)) { err(where, e); }
    }
    const alarmIds = new Set((a.alarms || []).map(x => x.id));
    for (const f of a.failureModes || []) {
      if (!f.mtbfHours && !f.usageDriven) { err(where, f.id + ': needs mtbfHours or usageDriven'); }
      if (f.mtbfHours && !f.pfHours) { err(where, f.id + ': time-driven failure modes need pfHours'); }
      for (const e of f.effects) { if (!names.has(e.signal)) { err(where, f.id + ': effect on unknown signal ' + e.signal); } }
      if (f.usageDriven) {
        const s = a.signals.find(x => x.name === f.usageDriven.signal);
        if (!s) { err(where, f.id + ': usageDriven signal ' + f.usageDriven.signal + ' does not exist'); }
        else if (s.class !== 'COUNTER') { err(where, f.id + ': usageDriven signal must be a COUNTER'); }
        if (f.usageDriven.fAt <= f.usageDriven.pAt) { err(where, f.id + ': usageDriven fAt must be > pAt'); }
      }
      if (f.atFailure.alarm && !alarmIds.has(f.atFailure.alarm)) { err(where, f.id + ': atFailure.alarm ' + f.atFailure.alarm + ' is not an alarm id'); }
      for (const r of (f.repair && f.repair.resetsSignals) || []) { if (!names.has(r)) { err(where, f.id + ': repair resets unknown signal ' + r); } }
    }
    walkExprs(where, { signals: a.signals, failureModes: a.failureModes, alarms: a.alarms },
      { sig: names, param: new Set(Object.keys(a.params || {})) });
  }

  /* ── profiles ── */
  for (const p of cat.profiles.values()) {
    if (only && p.id !== only) { continue; }
    const where = 'profile ' + p.id;
    const data = raw(p._file);
    if (!vProf(data)) { schemaErrors(vProf, where); continue; }
    if (p._dir !== p.id) { err(where, 'id must equal the folder name'); }
    /* engine-provided unit-of-work fields + the profile's declared attributes */
    const uowAttrs = new Set(['id', 'materialCode', 'mults', 'lengthM', 'weightKg', ...(p.unitOfWork.attributes || []).map(x => x.name)]);
    const keys = new Set();
    const materialCodes = new Set((p.materials || []).map(m => m.code));
    for (const pr of p.products || []) { for (const mc of pr.materialCodes || []) { if (!materialCodes.has(mc)) { err(where, 'product ' + pr.code + ' references unknown material ' + mc); } } }
    for (const m of p.materials || []) { for (const k of Object.keys(m.attributes)) { if (!uowAttrs.has(k)) { warn(where, 'material ' + m.code + ' attribute ' + k + ' is not a unitOfWork attribute'); } } }

    const visit = (nodes, machine) => {
      for (const n of nodes) {
        const w = where + ' node ' + n.key;
        if (keys.has(n.key)) { err(w, 'duplicate node key'); }
        keys.add(n.key);
        if (n.machine && !MACHINE_LEVELS.has(n.level)) { err(w, 'machine must be at WorkUnit/Unit/ProductionUnit level, not ' + n.level); }
        if (n.module && !MODULE_LEVELS.has(n.level)) { err(w, 'module must be at EquipmentModule/ControlModule level'); }
        if (n.module && !machine) { err(w, 'module node must sit under a machine node'); }
        if (n.machine && n.module) { err(w, 'a node is a machine or a module, not both'); }
        let m = machine;
        if (n.machine) {
          const a = cat.archetypes.get(n.machine.archetype);
          if (!a) { err(w, 'unknown archetype ' + n.machine.archetype); }
          else if (a.kind !== 'machine') { err(w, 'archetype ' + a.id + ' is a ' + a.kind + ', not a machine'); }
          if (n.machine.mode === 'mesDriven' && n.machine.plc && n.machine.plc.commands === false) { err(w, 'mesDriven requires plc.commands'); }
          m = n;
        }
        if (n.module) {
          const a = cat.archetypes.get(n.module.archetype);
          if (!a) { err(w, 'unknown archetype ' + n.module.archetype); }
          else if (a.kind !== 'module') { err(w, 'archetype ' + a.id + ' is a ' + a.kind + ', not a module'); }
        }
        visit(n.children || [], m);
      }
    };
    visit(p.tree, null);

    for (const s of ['S', 'M', 'L']) {
      if (!p.sizes[s]) { continue; }
      try { includedKeys(p, s); } catch (e) { err(where, e.message); }
    }

    /* resolve every size (unbound) and check the resolved scopes */
    let resolved;
    try { resolved = resolvePlant({ profile: p, archetypes: cat.archetypes, size: p.sizes.L ? 'L' : 'M' }); }
    catch (e) { err(where, 'does not resolve: ' + e.message); continue; }
    /* peer.<KEY>.<Signal>: node keys with '-' written as '_' (identifiers cannot hold '-'); machine-level signals + standard Status names */
    const STD = ['State', 'StateName', 'Speed', 'GoodCount', 'ScrapCount', 'RunHours', 'CutLineSeq', 'Reason', 'Mode', 'UowId', 'JobId'];
    const peerNames = new Set(resolved.machines.flatMap(pm => [...pm.signals.map(s => s.name), ...STD].map(s => pm.key.replace(/-/g, '_') + '.' + s)));
    const productAttrs = new Set((p.products || []).flatMap(pr => Object.keys(pr.attributes || {})).concat(['code', 'toolingCode']));
    for (const m of resolved.machines) {
      const w = where + ' machine ' + m.key;
      const wuNames = new Set([...m.signals.map(s => s.name), 'State', 'StateName', 'Speed', 'GoodCount', 'ScrapCount', 'RunHours', 'CutLineSeq', 'Reason', 'Mode', 'UowId', 'JobId']);
      const sp = new Set(m.process.type === 'batch' ? m.process.phases.flatMap(ph => Object.keys(ph.setpoints || {})) : []);
      const sigNames = new Set(m.signals.map(s => s.name));
      if (sigNames.size !== m.signals.length) { err(w, 'duplicate signal names after overrides'); }
      for (const e of [...m.signals, ...m.modules.flatMap(x => x.signals)].flatMap(sensorErrors)) { err(w, e); }
      walkExprs(w, { signals: m.signals, process: m.process, quality: m.quality, failureModes: m.failureModes.filter(f => !f.moduleKey), alarms: m.alarms.filter(x => !x.moduleKey) },
        { sig: sigNames, wu: wuNames, param: new Set(Object.keys(m.params)), uow: uowAttrs, sp, product: productAttrs, peer: peerNames });
      for (const f of m.failureModes.filter(x => !x.moduleKey)) { for (const e of f.effects) { if (!sigNames.has(e.signal)) { err(w, f.id + ': effect on unknown signal ' + e.signal); } } }
      for (const mod of m.modules) {
        const wm = w + ' module ' + mod.key;
        const names = new Set(mod.signals.map(s => s.name));
        if (names.size !== mod.signals.length) { err(wm, 'duplicate signal names after overrides'); }
        walkExprs(wm, { signals: mod.signals, failureModes: mod.failureModes, alarms: mod.alarms },
          { sig: names, wu: wuNames, param: new Set(Object.keys(mod.params)), uow: uowAttrs, sp, product: productAttrs, peer: peerNames });
        for (const f of mod.failureModes) { for (const e of f.effects) { if (!names.has(e.signal)) { err(wm, f.id + ': effect on unknown signal ' + e.signal); } } }
      }
      if (!m.failureModes.length) { warn(w, 'no failure modes — the analytics have nothing to find here'); }
      /* fact budget (plc-interface.md § Count batching): ≤ 30 facts per sim-minute per WorkUnit at nominal rate */
      if (m.plc.facts) {
        const pr = m.process;
        /* a rate may be an expression of uow/product/param: take the worst case over every material x product */
        const rng = { rand: () => 0.5, gauss: () => 0 };
        const contexts = [];
        for (const mat of (p.materials && p.materials.length ? p.materials : [{ code: '', attributes: {} }])) {
          for (const prod of (p.products && p.products.length ? p.products : [{ code: '', attributes: {} }])) {
            contexts.push({ uow: { materialCode: mat.code, ...mat.attributes }, product: { code: prod.code, toolingCode: prod.toolingCode, ...(prod.attributes || {}) }, param: m.params, running: 1, speedPct: 1, load: 1, state: 'Running' });
          }
        }
        const lit = v => {
          if (typeof v === 'number') { return v; }
          if (typeof v !== 'string') { return null; }
          try { const f = compile(v, rng); const xs = contexts.map(c => Number(f(c))).filter(Number.isFinite); return xs.length ? Math.max(...xs) : null; } catch { return null; }
        };
        let ppm = null;
        if (pr.type === 'continuousStrip' && lit(pr.nominalSpeed) !== null && pr.pieceLengthM) { ppm = lit(pr.nominalSpeed) / pr.pieceLengthM.min * (pr.multsPerPass ? pr.multsPerPass.max : 1); }
        if (pr.type === 'cyclic' && lit(pr.nominalCpm) !== null) { ppm = lit(pr.nominalCpm) * (pr.partsPerCycle || 1); }
        if (pr.type === 'continuousFlow' && lit(pr.nominalRate) !== null) { ppm = lit(pr.nominalRate); }
        if (ppm !== null) {
          const fpm = ppm / m.plc.countBatchPieces + Math.min(ppm, 60 / m.plc.countBatchSec);
          if (fpm > 30) { warn(w, 'about ' + Math.round(fpm) + ' Count facts per sim-minute (budget 30): raise plc.countBatchPieces, or set plc.facts false for a utility'); }
        }
      }
    }
    const paths = new Set();
    for (const t of resolved.tags) { if (paths.has(t.path)) { err(where, 'duplicate tag path ' + t.path); } paths.add(t.path); }

    /* ── binding ── */
    const binding = cat.bindings.get(p.id);
    const sizes = {};
    if (!binding) { warn(where, 'no binding in hierarchy/bindings/' + p.id + '.json'); }
    else {
      const bw = 'binding ' + p.id;
      if (!vBind(raw(binding._file))) { schemaErrors(vBind, bw); }
      else if (!cat.snapshot) { err(bw, 'no hierarchy snapshot (run tools/pull-hierarchy.mjs)'); }
      else {
        const snap = new Map(cat.snapshot.equipment.map(e => [e.code, e]));
        const levelOf = { enterprise: 'Enterprise', site: 'Site' };
        for (const k of ['enterprise', 'site']) {
          const b = binding[k], e = snap.get(b.code);
          if (b.status === 'existing' && (!e || e.level !== levelOf[k])) { err(bw, k + ' ' + b.code + ' is not an existing ' + levelOf[k] + ' in the snapshot'); }
          if (b.status === 'proposed' && e) { err(bw, k + ' ' + b.code + ' is marked proposed but exists in the snapshot'); }
        }
        if (binding.site.status === 'existing' && snap.get(binding.site.code)?.parentCode !== binding.enterprise.code) { err(bw, 'site ' + binding.site.code + ' is not under ' + binding.enterprise.code + ' in the snapshot'); }
        const codes = new Map();
        for (const k of keys) { if (!binding.nodes[k]) { err(bw, 'node ' + k + ' is not bound'); } }
        for (const k of Object.keys(binding.nodes)) { if (!keys.has(k)) { err(bw, 'binds unknown node ' + k); } }
        let full;
        try { full = resolvePlant({ profile: p, archetypes: cat.archetypes, binding, size: p.sizes.L ? 'L' : 'M' }); } catch (e) { err(bw, e.message); }
        for (const n of full ? full.nodes : []) {
          if (codes.has(n.code)) { err(bw, 'code ' + n.code + ' used by both ' + codes.get(n.code) + ' and ' + n.key); }
          codes.set(n.code, n.key);
          const e = snap.get(n.code);
          if (n.status === 'existing') {
            if (!e) { err(bw, n.key + ' → ' + n.code + ' is marked existing but is not in the snapshot'); continue; }
            if (e.level !== n.level) { err(bw, n.key + ' → ' + n.code + ' is ' + e.level + ' in the app, profile says ' + n.level); }
            if (e.parentCode !== n.parentCode) { err(bw, n.key + ' → ' + n.code + ' sits under ' + e.parentCode + ' in the app, profile puts it under ' + n.parentCode); }
          } else if (e) { err(bw, n.key + ' → ' + n.code + ' is marked proposed but already exists in the app (' + e.path + ')'); }
        }
        for (const s of ['S', 'M', 'L']) {
          if (!p.sizes[s]) { continue; }
          try { sizes[s] = resolvePlant({ profile: p, archetypes: cat.archetypes, binding, size: s }).counts; } catch (e) { err(bw, 'size ' + s + ': ' + e.message); }
        }
      }
    }
    if (!binding) {
      for (const s of ['S', 'M', 'L']) {
        if (!p.sizes[s]) { continue; }
        try { sizes[s] = resolvePlant({ profile: p, archetypes: cat.archetypes, size: s }).counts; } catch { /* a size that includes an unknown node: reported above */ }
      }
    }

    /* peer.* reads that fall silent at a smaller size: the reader is included, the peer is not, so it reads 0 */
    for (const s of ['S', 'M']) {
      if (!p.sizes[s]) { continue; }
      let small;
      try { small = resolvePlant({ profile: p, archetypes: cat.archetypes, size: s }); } catch { continue; }
      const present = new Set(small.machines.map(m => m.key.replace(/-/g, '_')));
      for (const m of small.machines) {
        const ids = new Set();
        const grab = o => { if (o && typeof o === 'object') { for (const v of Object.values(o)) { if (typeof v === 'string') { try { identifiers(parse(v), ids); } catch { /* reported elsewhere */ } } else { grab(v); } } } };
        grab({ signals: m.signals, failureModes: m.failureModes, quality: m.quality, process: m.process, modules: m.modules.map(x => x.signals) });
        /* meters that SUM their peers are right to read an absent machine as 0 (it draws nothing) */
        if (m.archetype === 'plantPowerMeter') { continue; }
        const missing = [...new Set([...ids].filter(id => id.startsWith('peer.') && !present.has(id.split('.')[1])).map(id => id.split('.')[1]))];
        if (missing.length) { warn(where + ' size ' + s + ' machine ' + m.key, 'peer.' + missing.join(', peer.') + ' read 0 (not in size ' + s + '): check the expression is guarded'); }
      }
    }
    report.plantTypes.push({ id: p.id, name: p.name, bound: !!binding, sizes });
  }

  /* orphan bindings */
  for (const b of cat.bindings.values()) { if (!cat.profiles.has(b.plantType)) { err('binding ' + b.plantType, 'no profile with this id'); } }
  return report;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const i = process.argv.indexOf('--profile');
  const r = process.argv.indexOf('--root');
  const report = validateAll({ only: i > -1 ? process.argv[i + 1] : null, root: r > -1 ? path.resolve(process.argv[r + 1]) : ROOT });
  if (process.argv.includes('--json')) { console.log(JSON.stringify(report, null, 2)); }
  else {
    for (const p of report.plantTypes) {
      console.log(p.id.padEnd(20) + (p.bound ? 'bound  ' : 'UNBOUND') + '  ' +
        Object.entries(p.sizes).map(([s, c]) => s + ': ' + c.machines + ' machines, ' + c.tags + ' tags (' + c.subscriptionB + ' B), ~' + c.estSamplesPerSec + '/s' + (c.proposed ? ', ' + c.proposed + ' proposed' : '')).join(' | '));
    }
    report.warnings.forEach(w => console.log('warn  ' + w));
    report.errors.forEach(e => console.log('ERROR ' + e));
    console.log(report.errors.length ? '\n' + report.errors.length + ' error(s)' : '\nvalid');
  }
  process.exit(report.errors.length ? 1 : 0);
}
export { STATES };
