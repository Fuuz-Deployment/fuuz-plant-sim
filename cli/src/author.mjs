/*
 * author.mjs — offline authoring commands. They read profiles/, hierarchy/ and contracts/ from the
 * repo root and never need a running sim. Paths, codes and counts come only from
 * contracts/lib/resolve.mjs, and checks only from contracts/validate.mjs (README.md rule 3).
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadCatalog, resolvePlant, STATES, MACHINE_LEVELS, MODULE_LEVELS } from '../../contracts/lib/resolve.mjs';
import { FUNCTIONS } from '../../contracts/lib/expr.mjs';
import { validateAll, CONTEXT_ROOTS } from '../../contracts/validate.mjs';
import { SENSOR_FAULTS } from '../../sim/src/util.mjs';
import { EXIT, CliError, usageError } from './errors.mjs';

export { SENSOR_FAULTS };

const SIZES = ['S', 'M', 'L'];
const SCHEMAS = { archetype: 'archetype.schema.json', profile: 'profile.schema.json', binding: 'binding.schema.json' };
/* The Fuuz gateway opens one OPC UA session per subscribed point, so a size whose tag count passes the
   sim's maxSessions (sim/src/opcua.mjs OPCUA_LIMITS) will not fully subscribe. */
export const OPCUA_MAX_SESSIONS = 2000;
/* contracts/profile.md: "S should be small (it is the first gateway test)". */
export const S_TAG_ADVICE = 150;
const ID_RE = /^[a-z][a-zA-Z0-9-]*$/;

const readJson = f => JSON.parse(fs.readFileSync(f, 'utf8'));
const strip = o => Object.fromEntries(Object.entries(o).filter(([k]) => !k.startsWith('_')));
const rel = (root, f) => path.relative(root, f).split(path.sep).join('/');

function catalog(root) {
  if (!fs.existsSync(path.join(root, 'profiles'))) { throw new CliError('NO_REPO', EXIT.IO, 'no profiles/ under ' + root + ' (use --root <plant-sim repo>)'); }
  try { return loadCatalog(root); } catch (e) { throw new CliError('CATALOG', EXIT.IO, 'catalogue did not load: ' + e.message); }
}

function needProfile(cat, id) {
  if (!id) { throw usageError('plant type id required'); }
  const p = cat.profiles.get(id);
  if (!p) { throw new CliError('NOT_FOUND', EXIT.USAGE, 'unknown plant type ' + id + ' (known: ' + [...cat.profiles.keys()].join(', ') + ')'); }
  return p;
}

/* "where: message" strings from validateAll → { where, message } */
const split = s => { const i = s.indexOf(': '); return i < 0 ? { where: '', message: s } : { where: s.slice(0, i), message: s.slice(i + 2) }; };

/* ── ref ── */

/* every enum in a schema, keyed by a readable path */
function schemaFacts(schema) {
  const enums = {};
  const walk = (o, p) => {
    if (Array.isArray(o)) { o.forEach((v, i) => walk(v, p)); return; }
    if (!o || typeof o !== 'object') { return; }
    if (Array.isArray(o.enum) && !p.endsWith('/oneOf')) { enums[p.replace(/^\//, '') || '/'] = o.enum; }
    for (const [k, v] of Object.entries(o)) { if (!['enum', 'oneOf', 'description'].includes(k)) { walk(v, k === 'properties' || k === '$defs' || k === 'items' ? p : p + '/' + k); } }
    if (Array.isArray(o.oneOf)) { o.oneOf.forEach(v => walk(v, p)); }
  };
  walk(schema, '');
  return enums;
}

/* the oneOf variants of a discriminated def (behaviour, process): type, required fields, all fields */
const variants = def => (def?.oneOf || []).filter(v => v.properties?.type?.const).map(v => ({
  type: v.properties.type.const, required: (v.required || []).filter(r => r !== 'type'),
  fields: Object.keys(v.properties).filter(k => k !== 'type')
}));

export async function ref({ root }) {
  const archSchema = readJson(path.join(root, 'contracts', SCHEMAS.archetype));
  const profSchema = readJson(path.join(root, 'contracts', SCHEMAS.profile));
  const data = {
    files: {
      archetype: 'profiles/_archetypes/<id>.json', profile: 'profiles/<plantType>/profile.json', binding: 'hierarchy/bindings/<plantType>.json',
      semantics: 'contracts/profile.md', example: 'contracts/fixtures/profiles/example/profile.json'
    },
    levels: { machine: [...MACHINE_LEVELS], module: [...MODULE_LEVELS], all: profSchema.$defs?.level?.enum || [] },
    states: STATES,
    behaviors: variants(archSchema.$defs?.behavior),
    processTypes: variants(profSchema.$defs?.process),
    expression: {
      roots: [...CONTEXT_ROOTS].sort(),
      functions: Object.keys(FUNCTIONS),
      notes: 'sig.* and peer.* read the previous tick; peer.<KEY>.<Signal> uses the node key with - written as _; rand()/gauss() are seeded. Comparisons return 1/0.'
    },
    sensorFaults: SENSOR_FAULTS,
    enums: { archetype: schemaFacts(archSchema), profile: schemaFacts(profSchema) }
  };
  const text = [
    'Files: ' + Object.entries(data.files).map(([k, v]) => k + ' ' + v).join('; '),
    'Machine levels: ' + data.levels.machine.join(', ') + '; module levels: ' + data.levels.module.join(', '),
    'States: ' + STATES.join(', '),
    'Behaviours:', ...data.behaviors.map(b => '  ' + b.type.padEnd(10) + ' required ' + (b.required.join(', ') || '-') + '; fields ' + b.fields.join(', ')),
    'Process types:', ...data.processTypes.map(b => '  ' + b.type.padEnd(16) + ' required ' + (b.required.join(', ') || '-')),
    'Expression roots: ' + data.expression.roots.join(' '),
    'Functions: ' + data.expression.functions.join(' '),
    'Sensor faults: ' + SENSOR_FAULTS.join(', '),
    '(--json for every enum in the schemas)'
  ].join('\n');
  return { data, text };
}

export async function schema({ root, args }) {
  const f = SCHEMAS[args[0]];
  if (!f) { throw usageError('schema <' + Object.keys(SCHEMAS).join('|') + '>'); }
  const data = readJson(path.join(root, 'contracts', f));
  return { data, text: JSON.stringify(data, null, 2) };
}

/* ── catalogue ── */

export async function archetypes({ root, opts }) {
  const cat = catalog(root);
  const data = [...cat.archetypes.values()]
    .filter(a => !opts.kind || a.kind === opts.kind)
    .filter(a => !opts.industry || (a.industries || []).includes(opts.industry))
    .map(a => ({
      id: a.id, kind: a.kind, name: a.name, industries: a.industries || [], file: rel(root, a._file),
      params: Object.keys(a.params || {}), signals: (a.signals || []).map(s => s.name),
      failureModes: (a.failureModes || []).map(f => f.id), description: a.description || ''
    }));
  const text = data.map(a => a.id.padEnd(26) + a.kind.padEnd(8) + String(a.signals.length).padStart(3) + ' signals ' + String(a.failureModes.length).padStart(2) + ' modes  ' + a.name).join('\n') + '\n' + data.length + ' archetypes';
  return { data, text };
}

export async function archetype({ root, args }) {
  if (!args[0]) { throw usageError('archetype <id>'); }
  const cat = catalog(root);
  const a = cat.archetypes.get(args[0]);
  if (!a) { throw new CliError('NOT_FOUND', EXIT.USAGE, 'unknown archetype ' + args[0]); }
  const data = { file: rel(root, a._file), ...strip(a) };
  return { data, text: JSON.stringify(data, null, 2) };
}

function countsBySize(cat, p) {
  const sizes = {};
  for (const s of SIZES) {
    if (!p.sizes?.[s]) { continue; }
    try { sizes[s] = resolvePlant({ profile: p, archetypes: cat.archetypes, binding: cat.bindings.get(p.id) || null, size: s }).counts; }
    catch (e) { sizes[s] = { error: e.message }; }
  }
  return sizes;
}

export async function types({ root }) {
  const cat = catalog(root);
  const data = [...cat.profiles.values()].map(p => ({
    id: p.id, name: p.name, version: p.version, file: rel(root, p._file), bound: cat.bindings.has(p.id),
    unitOfWork: p.unitOfWork?.kind, sizes: countsBySize(cat, p)
  }));
  const text = data.map(t => t.id.padEnd(20) + (t.bound ? 'bound  ' : 'UNBOUND') + '  ' +
    Object.entries(t.sizes).map(([s, c]) => s + ': ' + (c.error ? 'ERROR ' + c.error : c.machines + ' machines, ' + c.tags + ' tags')).join(' | ')).join('\n');
  return { data, text };
}

export async function preview({ root, args, opts }) {
  const cat = catalog(root);
  const p = needProfile(cat, args[0]);
  const size = (opts.size || 'M').toUpperCase();
  if (!p.sizes?.[size]) { throw usageError(p.id + ' has no size ' + size + ' (has ' + Object.keys(p.sizes).join(', ') + ')'); }
  let plant;
  try { plant = resolvePlant({ profile: p, archetypes: cat.archetypes, binding: cat.bindings.get(p.id) || null, size }); }
  catch (e) { throw new CliError('INVALID', EXIT.INVALID, 'does not resolve: ' + e.message); }
  const data = {
    plantType: p.id, size, enterprise: plant.enterprise, site: plant.site, counts: plant.counts,
    nodes: plant.nodes.map(n => ({ key: n.key, code: n.code, status: n.status, level: n.level, name: n.name, path: n.path })),
    machines: plant.machines.map(m => ({
      code: m.code, name: m.name, archetype: m.archetype, mode: m.mode, process: m.process?.type,
      modules: m.modules.map(x => ({ code: x.code, archetype: x.archetype })),
      failureModes: m.failureModes.map(f => ({ id: f.id, category: f.category, moduleCode: f.moduleCode || null }))
    })),
    ...(opts.tags ? { tags: plant.tags } : {})
  };
  const c = plant.counts;
  const text = [p.id + ' size ' + size + ': ' + c.machines + ' machines, ' + c.modules + ' modules, ' + c.tags + ' tags, ~' + c.estSamplesPerSec + ' samples/s',
    ...data.machines.map(m => '  ' + m.code.padEnd(22) + (m.archetype || '').padEnd(24) + (m.process || '').padEnd(16) + m.failureModes.map(f => f.id).join(', '))].join('\n');
  return { data, text };
}

/* ── checks ── */

function check(root, only, { lint = false, strict = false } = {}) {
  const cat = catalog(root);
  if (only) { needProfile(cat, only); }
  const report = validateAll({ root, only });
  const errors = report.errors.map(split);
  const warnings = report.warnings.map(split);
  if (lint) {
    for (const t of report.plantTypes) {
      const S = t.sizes.S;
      if (S && S.tags > S_TAG_ADVICE) { warnings.push({ where: 'profile ' + t.id + ' size S', message: S.tags + ' tags: S is the first gateway test and should stay under about ' + S_TAG_ADVICE, rule: 'small-s' }); }
      for (const [s, c] of Object.entries(t.sizes)) {
        if (c.tags > OPCUA_MAX_SESSIONS) { warnings.push({ where: 'profile ' + t.id + ' size ' + s, message: c.tags + ' tags is above the sim\'s ' + OPCUA_MAX_SESSIONS + ' OPC UA sessions (the Fuuz gateway opens one per point): raise OPCUA_LIMITS in sim/src/opcua.mjs', rule: 'opcua-sessions' }); }
      }
      if (!t.sizes.S) { warnings.push({ where: 'profile ' + t.id, message: 'no size S: give the gateway a small first test', rule: 'small-s' }); }
    }
  }
  const failed = errors.length > 0 || (strict && warnings.length > 0);
  const data = { valid: errors.length === 0, ...(lint ? { strict: !!strict } : {}), errors, warnings, plantTypes: report.plantTypes };
  const text = [
    ...report.plantTypes.map(p => p.id.padEnd(20) + (p.bound ? 'bound  ' : 'UNBOUND') + '  ' + Object.entries(p.sizes).map(([s, c]) => s + ': ' + c.machines + ' machines, ' + c.tags + ' tags').join(' | ')),
    ...warnings.map(w => 'warn  ' + (w.where ? w.where + ': ' : '') + w.message),
    ...errors.map(e => 'ERROR ' + (e.where ? e.where + ': ' : '') + e.message),
    '', errors.length ? errors.length + ' error(s)' : (failed ? warnings.length + ' warning(s) (--strict)' : 'valid' + (warnings.length ? ', ' + warnings.length + ' warning(s)' : ''))
  ].join('\n');
  return { data, text, exit: failed ? EXIT.INVALID : EXIT.OK, ...(failed ? { error: { code: 'INVALID', message: errors.length ? errors.length + ' error(s)' : warnings.length + ' warning(s) under --strict' } } : {}) };
}

export async function validate({ root, opts, args }) { return check(root, opts.profile || args[0] || null); }
export async function lint({ root, opts, args }) { return check(root, opts.profile || args[0] || null, { lint: true, strict: opts.strict }); }

/* ── scaffolding ── */

/* The default new plant: one utilities area with a compressor and a chiller, both shared archetypes,
   continuousFlow, no shifts. Small, valid, and something to grow from. */
export function starterProfile(id, name) {
  const flow = (rate, unit) => ({ type: 'continuousFlow', nominalRate: rate, rateUnit: unit, uowDurationMin: { min: 1440, max: 1440 } });
  return {
    $schema: '../../contracts/profile.schema.json',
    id, name: name || id, description: 'New plant type (plant-sim new plant). Replace this with what the plant makes and how.', version: '0.1.0',
    unitOfWork: { kind: 'lot', label: 'Lot', idPrefix: 'L-', attributes: [{ name: 'id', type: 'string' }, { name: 'materialCode', type: 'string' }] },
    shifts: { timeZone: 'America/Detroit', starts: ['06:00', '14:00', '22:00'], plannedDownMinPerShift: 20 },
    ambient: { meanC: 22, dailySwingC: 5 },
    reasons: { BREAKDOWN: 'Breakdown' },
    sizes: { S: { include: ['COMP-01'], description: 'The compressor only' }, M: { include: '*', description: 'Everything' } },
    tree: [{
      key: 'UTIL', level: 'Area', name: 'Utilities',
      children: [
        { key: 'COMP-01', level: 'WorkUnit', name: 'Air compressor 1', machine: { archetype: 'airCompressor', params: { ratedKw: 75, ratedFlowM3min: 12.5, motorFlaA: 130 }, process: flow(12.5, 'm3'), plc: { facts: false }, followsShifts: false } },
        { key: 'CHILLER-01', level: 'WorkUnit', name: 'Process chiller 1', machine: { archetype: 'chiller', params: { ratedKwR: 600, supplySetC: 7, compressorFlaA: 360, baseLoadPct: 65 }, process: flow(10, 'kWh'), plc: { facts: false }, followsShifts: false } }
      ]
    }]
  };
}

function writeNew(root, file, obj, force) {
  if (fs.existsSync(file) && !force) { throw new CliError('EXISTS', EXIT.IO, rel(root, file) + ' already exists (--force to overwrite)'); }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n');
  return rel(root, file);
}

export async function scaffold({ root, args, opts }) {
  const [what, id] = args;
  if (!['plant', 'archetype'].includes(what) || !id) { throw usageError('new plant <id> [--from <plantType>] [--name "..."]  |  new archetype <id> --from <archetype>'); }
  if (!ID_RE.test(id)) { throw usageError('id must start with a lower-case letter and use letters, digits and -: ' + id); }
  const cat = catalog(root);
  if (what === 'plant') {
    if (cat.profiles.has(id) && !opts.force) { throw new CliError('EXISTS', EXIT.IO, 'plant type ' + id + ' already exists (--force to overwrite)'); }
    let prof;
    if (opts.from) {
      const src = needProfile(cat, opts.from);
      prof = { ...strip(src), id, name: opts.name || src.name + ' (copy)', version: '0.1.0' };
      prof.$schema = '../../contracts/profile.schema.json';
    } else { prof = starterProfile(id, opts.name); }
    const file = writeNew(root, path.join(root, 'profiles', id, 'profile.json'), prof, opts.force);
    const next = ['plant-sim validate --profile ' + id + ' --json', 'plant-sim preview ' + id + ' --size S', 'plant-sim start ' + id + ' --size S'];
    return { data: { created: [file], plantType: id, from: opts.from || 'starter', next }, text: 'created ' + file + '\nnext:\n  ' + next.join('\n  ') };
  }
  if (!opts.from) { throw usageError('new archetype <id> --from <archetype> (copy an existing one and edit it)'); }
  const src = cat.archetypes.get(opts.from);
  if (!src) { throw new CliError('NOT_FOUND', EXIT.USAGE, 'unknown archetype ' + opts.from); }
  if (cat.archetypes.has(id) && !opts.force) { throw new CliError('EXISTS', EXIT.IO, 'archetype ' + id + ' already exists (--force to overwrite)'); }
  const arch = { ...strip(src), id, name: opts.name || src.name + ' (copy)' };
  const file = writeNew(root, path.join(root, 'profiles', '_archetypes', id + '.json'), arch, opts.force);
  return { data: { created: [file], archetype: id, from: opts.from }, text: 'created ' + file };
}
