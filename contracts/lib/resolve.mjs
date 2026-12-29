/*
 * resolve.mjs — profile + archetypes (+ binding) → a resolved plant.
 *
 * The ONE place that decides equipment codes, OPC UA paths, node ids and the tag list. The sim
 * engine builds its address space from this, the validator checks it, the console previews it,
 * the collector and the edge flows read the same tag list. If two components disagree about a
 * path, one of them is not using this file.
 *
 * Pure and synchronous: no I/O except loadCatalog(), which only reads JSON files.
 * Shapes are documented in contracts/profile.md § Resolved plant.
 */
import fs from 'node:fs';
import path from 'node:path';

export const NAMESPACE_URI = 'urn:plant-sim';

/* Machine states. The Int32 published on Status/State is the index into this list. */
export const STATES = ['Idle', 'Starting', 'Running', 'Slow', 'Starved', 'Blocked', 'Changeover', 'PlannedDown', 'Fault', 'Maintenance'];

export const MACHINE_LEVELS = new Set(['WorkUnit', 'Unit', 'ProductionUnit']);
export const MODULE_LEVELS = new Set(['EquipmentModule', 'ControlModule']);
export const LINE_LEVELS = new Set(['ProductionLine', 'ProcessCell', 'WorkCenter']);

const speedUnit = process => ({
  continuousStrip: 'm/min', cyclic: 'cpm', batch: '', continuousFlow: (process.rateUnit || 'unit') + '/min'
}[process.type] ?? '');

/* Tags every WorkUnit publishes regardless of archetype (contracts/namespace.md § Standard nodes). */
export function standardTags(machine) {
  const t = (name, dataType, cls, extra = {}) => ({ name, dataType, class: cls, unit: '', sampleMs: 1000, push: 'none', standard: true, ...extra });
  const tags = [
    t('Status/State', 'Int32', 'ENUM', { states: STATES }),
    t('Status/StateName', 'String', 'STRING'),
    t('Status/Reason', 'String', 'STRING'),
    t('Status/Mode', 'String', 'STRING'),
    t('Status/UowId', 'String', 'STRING'),
    t('Status/JobId', 'String', 'STRING'),
    t('Status/CutLineSeq', 'Int32', 'STATE'),
    t('Status/Speed', 'Double', 'PROCESS', { unit: speedUnit(machine.process), push: '5m', deadband: 0.5 }),
    t('Status/GoodCount', 'UInt32', 'COUNTER', { push: '5m' }),
    t('Status/ScrapCount', 'UInt32', 'COUNTER', { push: '5m' }),
    t('Status/RunHours', 'Double', 'COUNTER', { unit: 'h', push: '5m', deadband: 0.01 })
  ];
  if (machine.process.type === 'batch') { tags.push(t('Status/Phase', 'String', 'STRING')); }
  /* Event mailbox (contracts/data-classes.md § Event ring): local-only, feeds the QuestDB event tables. */
  tags.push(t('Events/Seq', 'UInt32', 'COUNTER'));
  tags.push(t('Events/Ring', 'String', 'STRING'));
  if (machine.plc.facts) {
    tags.push(t('PLC/Facts/Seq', 'UInt32', 'COUNTER', { subscription: 'B' }));
    tags.push(t('PLC/Facts/Ring', 'String', 'STRING', { subscription: 'B' }));
  }
  if (machine.plc.commands) {
    tags.push(t('PLC/Cmd/Request', 'String', 'STRING', { writable: true, subscription: 'none' }));
    tags.push(t('PLC/Cmd/LastSeq', 'UInt32', 'COUNTER'));
    tags.push(t('PLC/Cmd/LastResult', 'String', 'STRING'));
  }
  if (machine.plc.roofing) { tags.push(...roofingTags(t)); }
  return tags;
}

/* plc.roofing defaults (contracts/roll-former-hmi.md § Configuration) */
export const ROOFING_DEFAULTS = {
  watchdogSec: 30,          /* PLC/Cmd/MesWatchdog unchanged this long (wall clock) → Fuuz is gone (D6) */
  watchdogRequired: true,   /* DownloadJob refused (WATCHDOG_LOST) until the watchdog has moved */
  maxLines: 64,             /* DownloadJob TOO_MANY_LINES above this */
  minPanelMm: 300, maxPanelMm: 15000,
  bundlePieces: 50,         /* when the download carries no bundle rule */
  holdDecelMs: 3000,        /* Holding (9) → Held (10) */
  unholdMs: 3000,           /* Unholding (11) → Execute (5) */
  labels: 500,              /* tag printer roll */
  gaugeSigmaMm: 0.003,      /* thickness sensor noise */
  autostartMs: 5000         /* autostart: the simulated operator presses start this long after the permissive */
};

/* Packaging-line control states (Roll Former HMI-SPEC §1.2, B 4add42b98): Status/PackState carries the code (1-17). */
export const PACK_STATES = ['', 'Stopped', 'Starting', 'Idle', 'Suspended', 'Execute', 'Stopping', 'Aborting', 'Aborted', 'Holding', 'Held', 'Unholding', 'Suspending', 'Unsuspending', 'Resetting', 'Completing', 'Complete', 'Clearing'];
export const PACK_MODES = ['', 'Production', 'Maintenance', 'Manual'];
export const PAUSE_STATES = ['None', 'Requested', 'Holding', 'Paused', 'ResumeRequested'];

/*
 * Roofing control points (contracts/roll-former-hmi.md, HMI-SPEC §3.1). Subscription 'R' = real time with
 * store-and-forward (the brief: S&F on every new L2→L3 roofing point); PLC/Cmd/MesWatchdog is written by Fuuz.
 */
function roofingTags(t) {
  const r = (name, dataType, cls, extra = {}) => t(name, dataType, cls, { subscription: 'R', ...extra });
  return [
    r('Roof/ProfileCode', 'String', 'STRING'),
    r('Tooling/RollSetId', 'String', 'STRING'),
    r('Roof/PanelLengthSp', 'Double', 'SETPOINT', { unit: 'mm' }),
    r('Roof/PanelLengthAct', 'Double', 'PROCESS', { unit: 'mm' }),
    r('Bundle/Number', 'UInt32', 'STATE'),
    r('Bundle/Pieces', 'UInt32', 'STATE', { unit: 'pcs' }),
    r('Bundle/Full', 'Boolean', 'STATE'),
    r('Bundle/WeightKg', 'Double', 'PROCESS', { unit: 'kg' }),
    r('Coil/Id', 'String', 'STRING'),
    r('Coil/ColorCode', 'String', 'STRING'),
    r('Coil/Coating', 'String', 'STRING'),
    r('Coil/GaugeMm', 'Double', 'PROCESS', { unit: 'mm', sampleMs: 5000 }),
    r('Tag/PrintedSeq', 'UInt32', 'STATE'),
    r('Permissive/Granted', 'Boolean', 'STATE'),
    r('Permissive/Seq', 'UInt32', 'STATE'),
    r('Permissive/LimitRemaining', 'Int32', 'STATE', { unit: 'pcs' }),
    r('Pause/Requested', 'Boolean', 'STATE'),
    r('Pause/State', 'Int32', 'ENUM', { states: PAUSE_STATES }),
    r('Job/Id', 'String', 'STRING'),
    r('Job/Checksum', 'UInt32', 'STATE'),
    r('Status/PackState', 'Int32', 'ENUM', { states: PACK_STATES }),
    r('Status/PackMode', 'Int32', 'ENUM', { states: PACK_MODES }),
    r('PLC/Heartbeat', 'UInt32', 'COUNTER'),
    t('PLC/Cmd/MesWatchdog', 'UInt32', 'COUNTER', { writable: true, subscription: 'none' })
  ];
}

/* Merge an archetype with instance overrides: params override, same-name signals/failure modes/alarms replace. */
function mergeSpec(archetype, spec) {
  const byName = (base, extra, key) => {
    const m = new Map(base.map(x => [x[key], x]));
    (extra || []).forEach(x => m.set(x[key], x));
    return [...m.values()];
  };
  const disabled = new Set(spec.disableSignals || []);
  const disabledModes = new Set(spec.disableFailureModes || []);
  return {
    params: { ...(archetype.params || {}), ...(spec.params || {}) },
    signals: byName(archetype.signals || [], spec.signals, 'name').filter(s => !disabled.has(s.name)),
    failureModes: byName(archetype.failureModes || [], spec.failureModes, 'id').filter(f => !disabledModes.has(f.id)),
    alarms: byName(archetype.alarms || [], spec.alarms, 'id')
  };
}

const SIZES = ['S', 'M', 'L'];
const LISTS = [['signals', 'name'], ['failureModes', 'id'], ['alarms', 'id']];
const isObj = x => !!x && typeof x === 'object' && !Array.isArray(x);
const isText = x => typeof x === 'string' && x !== '';
const listProblem = o => {
  const bad = LISTS.find(([k, key]) => o[k] !== undefined && !(Array.isArray(o[k]) && o[k].every(e => isObj(e) && isText(e[key]))));
  return bad ? '"' + bad[0] + '" must be a list of objects that each have "' + bad[1] + '"' : null;
};
const textProblem = (o, keys) => { const k = keys.find(x => o[x] !== undefined && typeof o[x] !== 'string'); return k ? '"' + k + '" must be a text' : null; };

/*
 * What keeps a document from being used at all, in the user's words (null: nothing). Not a schema check
 * (validate.mjs does that): only the shape that resolvePlant and the pages that list plants rely on.
 */
export function shapeProblem(kind, doc) {
  if (kind === 'binding') {
    return [doc.enterprise, doc.site].every(x => isObj(x) && isText(x.code)) && isObj(doc.nodes) && Object.values(doc.nodes).every(x => isObj(x) && isText(x.code))
      ? null : '"enterprise", "site" and every entry of "nodes" need a "code"';
  }
  if (kind === 'archetype') {
    if (doc.kind !== 'machine' && doc.kind !== 'module') { return '"kind" must be "machine" or "module"'; }
    return textProblem(doc, ['name']) || listProblem(doc) || (doc.params === undefined || isObj(doc.params) ? null : '"params" must be an object');
  }
  if (!isObj(doc.sizes) || !SIZES.some(s => doc.sizes[s])) { return '"sizes" is missing or has none of S, M and L'; }
  const size = SIZES.find(s => doc.sizes[s] && doc.sizes[s].include !== '*' && !Array.isArray(doc.sizes[s].include));
  if (size) { return 'size ' + size + ' needs "include": "*" or a list of node keys'; }
  for (const [k, texts] of [['card', ['tagline']], ['unitOfWork', ['kind', 'label']]]) {
    const p = doc[k] === undefined ? null : isObj(doc[k]) ? textProblem(doc[k], texts) : 'it must be an object';
    if (p) { return '"' + k + '": ' + p; }
  }
  if (!Array.isArray(doc.tree)) { return '"tree" is missing or not a list'; }
  const node = n => {
    if (!isObj(n) || !isText(n.key)) { return 'every node of "tree" must be an object with a "key"'; }
    const at = p => (p ? 'node ' + n.key + ': ' + p : null);
    if (textProblem(n, ['name'])) { return at(textProblem(n, ['name'])); }
    if (n.line !== undefined && !(isObj(n.line) && ['sequence', 'buffers'].every(k => n.line[k] === undefined || Array.isArray(n.line[k])))) { return at('"sequence" and "buffers" of "line" must be lists'); }
    for (const part of ['machine', 'module']) {
      const m = n[part];
      if (m === undefined) { continue; }
      if (!isObj(m) || !isText(m.archetype)) { return at('"' + part + '" needs an "archetype"'); }
      if (part === 'machine' && !(isObj(m.process) && isText(m.process.type))) { return at('"machine" needs a "process" with a "type"'); }
      if (listProblem(m)) { return at(listProblem(m)); }
    }
    if (n.children !== undefined && !Array.isArray(n.children)) { return at('"children" must be a list'); }
    return firstProblem(n.children || []);
  };
  const firstProblem = nodes => { for (const n of nodes) { const p = node(n); if (p) { return p; } } return null; };
  return textProblem(doc, ['name', 'description']) || firstProblem(doc.tree);
}

/* Node keys included by a size preset: listed keys + their ancestors + all their descendants. */
export function includedKeys(profile, size) {
  const preset = profile.sizes[size];
  if (!preset) { throw new Error('profile ' + profile.id + ' has no size ' + size); }
  const all = new Set();
  const parents = new Map();
  const walk = (nodes, parent) => nodes.forEach(n => { all.add(n.key); parents.set(n.key, parent); walk(n.children || [], n.key); });
  walk(profile.tree, null);
  if (preset.include === '*') { return all; }
  const out = new Set();
  const addDesc = n => { out.add(n.key); (n.children || []).forEach(addDesc); };
  const find = (nodes, key) => { for (const n of nodes) { if (n.key === key) { return n; } const f = find(n.children || [], key); if (f) { return f; } } return null; };
  for (const key of preset.include) {
    const n = find(profile.tree, key);
    if (!n) { throw new Error('size ' + size + ' includes unknown node ' + key); }
    addDesc(n);
    for (let p = parents.get(key); p; p = parents.get(p)) { out.add(p); }
  }
  return out;
}

/*
 * resolvePlant({ profile, archetypes, binding?, size = 'M' })
 *   archetypes: Map(id → archetype) or plain object
 *   binding: optional; without it, codes = node keys and status = 'unbound' (picker preview)
 */
export function resolvePlant({ profile, archetypes, binding = null, size = 'M' }) {
  const bad = shapeProblem('profile', profile);
  if (bad) { throw new Error(bad); }
  const all = archetypes instanceof Map ? archetypes : new Map(Object.entries(archetypes));
  const arch = { get: id => { const a = all.get(id), p = a && shapeProblem('archetype', a); if (p) { throw new Error('archetype ' + id + ': ' + p); } return a; } };
  const include = includedKeys(profile, size);
  const bind = key => {
    if (!binding) { return { code: key, status: 'unbound' }; }
    const b = binding.nodes[key];
    if (!b) { throw new Error('binding ' + binding.plantType + ' has no entry for node ' + key); }
    return b;
  };
  const enterprise = binding ? binding.enterprise : { code: 'ENTERPRISE', status: 'unbound' };
  const site = binding ? binding.site : { code: 'SITE', status: 'unbound' };
  const root = [enterprise.code, site.code];

  const nodes = [];
  const machines = [];
  const tags = [];
  const lineSpecs = [];

  const pushTag = (machine, moduleRef, def, relName) => {
    const tagPath = [...(moduleRef ? moduleRef.pathParts : machine.pathParts), ...relName.split('/')].join('/');
    tags.push({
      path: tagPath,
      nodeId: 'ns=1;s=' + tagPath,
      site: site.code, area: machine.areaCode, line: machine.lineCode,
      workunit: machine.code, module: moduleRef ? moduleRef.code : '',
      signal: relName,
      dataType: def.dataType, unit: def.unit || '', lo: def.lo, hi: def.hi, class: def.class,
      states: def.states, decimals: def.decimals,
      sampleMs: def.sampleMs || 1000, deadband: def.deadband ?? 0,
      push: def.push || 'none',
      subscription: def.subscription || 'A',
      writable: !!def.writable,
      standard: !!def.standard
    });
  };

  const walk = (list, parentNode, ctx) => {
    for (const n of list) {
      if (!include.has(n.key)) { continue; }
      const b = bind(n.key);
      const pathParts = [...(parentNode ? parentNode.pathParts : root), b.code];
      const node = {
        key: n.key, code: b.code, status: b.status, level: n.level, name: n.name,
        parentKey: parentNode ? parentNode.key : null,
        parentCode: parentNode ? parentNode.code : site.code,
        path: pathParts.join('/'), pathParts, depth: pathParts.length - 2
      };
      nodes.push(node);
      const next = { ...ctx };
      if (n.level === 'Area') { next.areaCode = b.code; }
      if (LINE_LEVELS.has(n.level)) { next.lineCode = b.code; next.lineKey = n.key; }
      if (n.line && (n.line.sequence || n.line.buffers)) {
        lineSpecs.push({ key: n.key, code: b.code, path: node.path, sequence: n.line.sequence || [], buffers: n.line.buffers || [] });
      }

      if (n.machine) {
        const a = arch.get(n.machine.archetype);
        if (!a) { throw new Error('node ' + n.key + ': unknown archetype ' + n.machine.archetype); }
        const merged = mergeSpec(a, n.machine);
        const m = {
          ...node,
          archetype: a.id, archetypeName: a.name,
          siteCode: site.code, areaCode: next.areaCode || '', lineCode: next.lineCode || '', lineKey: next.lineKey || null,
          params: merged.params,
          process: n.machine.process,
          mode: n.machine.mode || 'autonomous',
          followsShifts: n.machine.followsShifts !== false,
          plc: {
            facts: n.machine.plc?.facts !== false,
            commands: !!n.machine.plc?.commands || n.machine.mode === 'mesDriven',
            countBatchPieces: n.machine.plc?.countBatchPieces ?? 10,
            countBatchSec: n.machine.plc?.countBatchSec ?? 30,
            roofing: n.machine.plc?.roofing ? { ...ROOFING_DEFAULTS, ...n.machine.plc.roofing } : null
          },
          availability: n.machine.availability || {},
          quality: n.machine.quality || {},
          signals: merged.signals,
          failureModes: merged.failureModes.map(f => ({ ...f, scopeKey: n.key, moduleKey: null, moduleCode: '' })),
          alarms: merged.alarms.map(x => ({ ...x, moduleKey: null, moduleCode: '' })),
          modules: []
        };
        machines.push(m);
        next.machine = m;
        m.signals.forEach(s => pushTag(m, null, s, s.name));
        standardTags(m).forEach(s => pushTag(m, null, s, s.name));
      }
      if (n.module) {
        const m = next.machine;
        if (!m) { throw new Error('module node ' + n.key + ' is not under a machine node'); }
        const a = arch.get(n.module.archetype);
        if (!a) { throw new Error('node ' + n.key + ': unknown archetype ' + n.module.archetype); }
        const merged = mergeSpec(a, n.module);
        const mod = { ...node, archetype: a.id, archetypeName: a.name, params: merged.params, signals: merged.signals, failureModes: merged.failureModes, alarms: merged.alarms };
        m.modules.push(mod);
        m.failureModes.push(...merged.failureModes.map(f => ({ ...f, scopeKey: n.key, moduleKey: n.key, moduleCode: b.code })));
        m.alarms.push(...merged.alarms.map(x => ({ ...x, moduleKey: n.key, moduleCode: b.code })));
        mod.signals.forEach(s => pushTag(m, mod, s, s.name));
      }
      walk(n.children || [], node, next);
    }
  };
  walk(profile.tree, null, {});

  /* Line coupling with node keys mapped to codes. Machines not in the active size drop out of the
     sequence; a buffer whose `after` machine dropped out is dropped with it. */
  const codeOf = new Map(machines.map(m => [m.key, m.code]));
  const lines = lineSpecs.map(l => ({
    key: l.key, code: l.code, path: l.path,
    sequence: l.sequence.filter(k => codeOf.has(k)).map(k => codeOf.get(k)),
    buffers: l.buffers.filter(b => codeOf.has(b.after)).map(b => ({ ...b, after: codeOf.get(b.after), afterKey: b.after }))
  })).filter(l => l.sequence.length > 1);

  const numeric = tags.filter(t => t.dataType !== 'String');
  const counts = {
    nodes: nodes.length,
    machines: machines.length,
    modules: machines.reduce((a, m) => a + m.modules.length, 0),
    signals: tags.filter(t => !t.standard).length,
    standard: tags.filter(t => t.standard).length,
    tags: tags.length,
    subscriptionA: tags.filter(t => t.subscription === 'A').length,
    subscriptionB: tags.filter(t => t.subscription === 'B').length,
    push5m: tags.filter(t => t.push === '5m').length,
    estSamplesPerSec: Math.round(numeric.reduce((a, t) => a + 1000 / t.sampleMs, 0)),
    proposed: nodes.filter(n => n.status === 'proposed').length
  };

  return {
    plantType: profile.id, name: profile.name, version: profile.version, size,
    namespaceUri: NAMESPACE_URI,
    enterprise, site, nodes, machines, lines, tags, counts,
    unitOfWork: profile.unitOfWork, materials: profile.materials || [], products: profile.products || [],
    shifts: profile.shifts || {}, ambient: profile.ambient || {}, reasons: profile.reasons || {},
    reasonRoles: profile.reasonRoles || {}
  };
}

const unreadable = e => (e instanceof SyntaxError ? 'not valid JSON (' + e.message + ')' : 'cannot be read (' + (e.code || e.message) + ')');
const tooDeep = (x, left = 100) => !!x && typeof x === 'object' && (left === 0 || Object.values(x).some(v => tooDeep(v, left - 1)));

/*
 * Read every archetype, profile and binding under the plant-sim root.
 *
 * root may be a list: [built-in root, custom root, ...]. The first is the shipped catalogue and must
 * have profiles/; later ones (a user's own plants folder) are optional and add to it, and can never
 * change a shipped plant or archetype. Each entry carries _root (its folder) and _custom (true when it
 * came from a later root). The hierarchy snapshot comes from the first root only.
 *
 * One bad file in a later root never hides the rest: a file that cannot be read, has no id or reuses an id
 * is left out and listed in problems [{ kind, id, file, message }], for the user to correct. id is the
 * folder or file name. A bad file in the first root throws, and an id used twice there is listed in conflicts.
 */
export function loadCatalog(root) {
  const roots = Array.isArray(root) ? root : [root];
  const archetypes = new Map();
  const profiles = new Map();
  const bindings = new Map();
  const conflicts = [];
  const problems = [];
  const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { throw new Error(f + ': ' + unreadable(e)); } };
  /* the names in a folder; one of the user's that cannot be read is a problem, not the end */
  const names = (dir, kind, meta, keep) => {
    if (!fs.existsSync(dir) && (meta._custom || kind !== 'profile')) { return []; }   /* only the shipped profiles/ must exist */
    try { return fs.readdirSync(dir).filter(keep).sort(); }
    catch (e) {
      if (!meta._custom) { throw e; }
      problems.push({ kind, id: path.basename(dir), file: dir, message: unreadable(e) });
      return [];
    }
  };
  const add = (map, kind, file, name, meta, key = 'id') => {
    if (!meta._custom) {
      const doc = readJson(file), first = map.get(doc[key]);
      if (first) { conflicts.push({ kind, id: doc[key], file, existing: first._file }); return; }
      map.set(doc[key], { ...doc, _file: file, _dir: name, ...meta });
      return;
    }
    const problem = message => { problems.push({ kind, id: name, file, message }); };
    let doc;
    try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { problem(unreadable(e)); return; }
    if (!isObj(doc)) { problem('the file must hold one JSON object ({ ... })'); return; }
    if (!isText(doc[key])) { problem('"' + key + '" is missing or not a text'); return; }
    if (tooDeep(doc)) { problem('nested too deep'); return; }
    const first = map.get(doc[key]);
    if (first) {
      problem('its ' + key + ' ' + doc[key] + ' is already used by ' + (first._custom ? first._file : 'one that ships with the simulator') + (kind === 'binding' ? '' : ': give it another id and rename its ' + (kind === 'profile' ? 'folder' : 'file') + ' to match'));
      return;
    }
    if (kind === 'binding' && shapeProblem(kind, doc)) { problem(shapeProblem(kind, doc)); return; }   /* its plant runs without it */
    map.set(doc[key], { ...doc, _file: file, _dir: name, ...meta });
  };
  roots.forEach((r, i) => {
    const meta = { _root: r, _custom: i > 0 };
    const json = f => f.endsWith('.json');
    const aDir = path.join(r, 'profiles', '_archetypes');
    for (const f of names(aDir, 'archetype', meta, json)) { add(archetypes, 'archetype', path.join(aDir, f), f.slice(0, -5), meta); }
    const pDir = path.join(r, 'profiles');
    for (const d of names(pDir, 'profile', meta, x => !x.startsWith('_'))) {
      const f = path.join(pDir, d, 'profile.json');
      if (fs.existsSync(f)) { add(profiles, 'profile', f, d, meta); }
    }
    const bDir = path.join(r, 'hierarchy', 'bindings');
    for (const f of names(bDir, 'binding', meta, json)) { add(bindings, 'binding', path.join(bDir, f), f.slice(0, -5), meta, 'plantType'); }
  });
  const snapFile = path.join(roots[0], 'hierarchy', 'mesIsa95.equipment.json');
  const snapshot = fs.existsSync(snapFile) ? readJson(snapFile) : null;
  return { archetypes, profiles, bindings, snapshot, conflicts, problems };
}

/* the user's own files that cannot be used, or whose plant has a size that cannot run: [{ kind, id, file, message }] */
export function catalogProblems(cat) {
  const out = [...cat.problems];
  const add = (kind, e, messages) => { if (messages.length) { out.push({ kind, id: e.id, file: e._file, message: [...new Set(messages)].join('; ') }); } };
  for (const a of cat.archetypes.values()) { if (a._custom) { add('archetype', a, [shapeProblem('archetype', a)].filter(Boolean)); } }
  for (const p of cat.profiles.values()) {
    if (!p._custom) { continue; }
    const shape = shapeProblem('profile', p);
    add('profile', p, shape ? [shape] : SIZES.filter(s => p.sizes[s]).flatMap(size => {
      try { resolvePlant({ profile: p, archetypes: cat.archetypes, binding: cat.bindings.get(p.id) || null, size }); return []; } catch (e) { return [e.message]; }
    }));
  }
  return out;
}

/* does a machine or module of this plant use the archetype? */
export const usesArchetype = (profile, id) => JSON.stringify(profile.tree || []).includes('"archetype":"' + id + '"');
