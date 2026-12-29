/*
 * author.mjs — offline authoring commands. They read profiles/, hierarchy/ and contracts/ and never
 * need a running sim.
 *
 * ctx.roots is the catalogue: [the repo] when run from a checkout, or [the built-in plants, the user's
 * own plants folder] in the fuuz-sim binary (contracts/lib/resolve.mjs loadCatalog). New and saved
 * files go to ctx.writeRoot; a shipped plant or archetype is never written over (guardShipped). Paths, codes and counts come only from
 * contracts/lib/resolve.mjs, and checks only from contracts/validate.mjs (README.md rule 3).
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadCatalog, catalogProblems, shapeProblem, usesArchetype, resolvePlant, STATES, MACHINE_LEVELS, MODULE_LEVELS } from '../../contracts/lib/resolve.mjs';
import { FUNCTIONS } from '../../contracts/lib/expr.mjs';
import { validateAll, CONTEXT_ROOTS } from '../../contracts/validate.mjs';
import { SENSOR_FAULTS, OPCUA_LIMITS } from '../../sim/src/util.mjs';
import { EXIT, CliError, usageError } from './errors.mjs';
import SHIPPED from './shipped.json' with { type: 'json' };

export { SENSOR_FAULTS };

const SIZES = ['S', 'M', 'L'];
const SCHEMAS = { archetype: 'archetype.schema.json', profile: 'profile.schema.json', binding: 'binding.schema.json' };
/* The Fuuz gateway opens one OPC UA session per subscribed point, so a size whose tag count passes the
   sim's maxSessions (sim/src/util.mjs OPCUA_LIMITS) will not fully subscribe. */
const { maxSessions } = OPCUA_LIMITS;
/* contracts/profile.md: "S should be small (it is the first gateway test)". */
export const S_TAG_ADVICE = 150;
/* a document's id (also its folder or file name), as contracts/profile.schema.json and archetype.schema.json want it */
const ID = {
  plant: { re: /^[a-z][a-z0-9-]*$/, rule: 'start with a lower-case letter and use lower-case letters, digits and -' },
  archetype: { re: /^[a-z][a-zA-Z0-9]*$/, rule: 'start with a lower-case letter and use letters and digits' }
};

const checkId = (what, id) => { if (typeof id !== 'string' || !ID[what].re.test(id)) { throw usageError(what + ' id must ' + ID[what].rule + ': ' + id); } };

const readJson = f => JSON.parse(fs.readFileSync(f, 'utf8'));
const strip = o => Object.fromEntries(Object.entries(o).filter(([k]) => !k.startsWith('_')));
/* a file's path relative to whichever catalogue root holds it ("custom:" marks the user's own folder) */
function rel(ctx, f) {
  const inside = r => { const x = path.relative(r, f); return x !== '' && !x.startsWith('..') && !path.isAbsolute(x); };
  const own = [...ctx.roots].reverse().find(inside);
  if (!own) { return f; }
  const p = path.relative(own, f).split(path.sep).join('/');
  return own === ctx.roots[0] || ctx.roots.length === 1 ? p : 'custom:' + p;
}

function catalog(ctx) {
  if (!fs.existsSync(path.join(ctx.roots[0], 'profiles'))) { throw new CliError('NO_REPO', EXIT.IO, 'no profiles/ under ' + ctx.roots[0] + ' (use --root <plant-sim repo>)'); }
  try { return loadCatalog(ctx.roots); } catch (e) { throw new CliError('CATALOG', EXIT.IO, 'catalogue did not load: ' + e.message); }
}
const contracts = ctx => path.join(ctx.roots[0], 'contracts');

/*
 * The ids that ship with the simulator. With a folder of the user's own that is everything outside it; in a
 * checkout, what git tracks. Without git (a downloaded copy), shipped.json: the list of the same folders at
 * the last commit that changed them (test/author.test.mjs checks it).
 */
function shippedIds(ctx) {
  const r = spawnSync('git', ['-C', ctx.roots[0], 'ls-files', '--', 'profiles'], { encoding: 'utf8', windowsHide: true });
  const files = r.status === 0 ? r.stdout.split('\n') : [];
  const ids = re => files.map(f => re.exec(f)?.[1]).filter(Boolean);
  const plants = ids(/^profiles\/([^/]+)\/profile\.json$/), archetypes = ids(/^profiles\/_archetypes\/([^/]+)\.json$/);
  return plants.length || archetypes.length ? { plants, archetypes } : SHIPPED;
}
/* entry => is it the user's own? */
function customTest(ctx, what) {
  if (ctx.writeRoot !== ctx.roots[0]) { return e => !!e._custom; }
  const ids = new Set(shippedIds(ctx)[what + 's']);
  return e => !ids.has(e.id);
}

/* the user's files that cannot be used: every list says so, with the file and what is wrong. Without those of `except`,
   the one plant being checked: they are its errors */
const withProblems = (ctx, cat, res, except = null) => {
  const problems = catalogProblems(cat).filter(p => p.kind === 'archetype' || !except || p.id !== except).map(p => ({ ...p, file: rel(ctx, p.file) }));
  return problems.length ? { ...res, problems, text: res.text + '\n' + problems.map(p => 'PROBLEM ' + p.file + ': ' + p.message).join('\n') } : res;
};

const unreadFile = (cat, what, id) => cat.problems.find(p => p.kind === (what === 'plant' ? 'profile' : what) && p.id === id);
function needProfile(ctx, cat, id) {
  if (!id) { throw usageError('plant type id required'); }
  const p = cat.profiles.get(id), unread = unreadFile(cat, 'plant', id);
  if (!p && unread) { throw new CliError('INVALID', EXIT.INVALID, 'plant ' + id + ' cannot be used: ' + unread.message + ' (' + rel(ctx, unread.file) + ')'); }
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

export async function ref(ctx) {
  /* the binary's contracts are in its runtime folder, not in the user's: say where */
  const at = f => (ctx.roots.length > 1 ? path.join(ctx.roots[0], f) : f);
  const archSchema = readJson(path.join(contracts(ctx), SCHEMAS.archetype));
  const profSchema = readJson(path.join(contracts(ctx), SCHEMAS.profile));
  const data = {
    files: {
      archetype: 'profiles/_archetypes/<id>.json', profile: 'profiles/<plantType>/profile.json', binding: 'hierarchy/bindings/<plantType>.json',
      semantics: at('contracts/profile.md'), example: at('contracts/fixtures/profiles/example/profile.json')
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

export async function schema(ctx) {
  const f = SCHEMAS[ctx.args[0]];
  if (!f) { throw usageError('schema <' + Object.keys(SCHEMAS).join('|') + '>'); }
  const data = readJson(path.join(contracts(ctx), f));
  return { data, text: JSON.stringify(data, null, 2) };
}

/* ── catalogue ── */

/* the names in a list that a user's file may hold in the wrong shape */
const names = (list, key) => (Array.isArray(list) ? list.map(x => x?.[key]).filter(Boolean) : []);

export async function archetypes(ctx) {
  const { opts } = ctx;
  const cat = catalog(ctx), custom = customTest(ctx, 'archetype');
  const data = [...cat.archetypes.values()]
    .filter(a => !opts.kind || a.kind === opts.kind)
    .filter(a => !opts.industry || (Array.isArray(a.industries) ? a.industries : []).includes(opts.industry))
    .map(a => ({
      id: a.id, kind: a.kind, name: a.name, industries: a.industries || [], file: rel(ctx, a._file), custom: custom(a),
      params: Object.keys(a.params || {}), signals: names(a.signals, 'name'),
      failureModes: names(a.failureModes, 'id'), description: a.description || ''
    }));
  const text = data.map(a => a.id.padEnd(26) + String(a.kind).padEnd(8) + String(a.signals.length).padStart(3) + ' signals ' + String(a.failureModes.length).padStart(2) + ' modes  ' + a.name).join('\n') + '\n' + data.length + ' archetypes';
  return withProblems(ctx, cat, { data, text });
}

export async function archetype(ctx) {
  const { args } = ctx;
  if (!args[0]) { throw usageError('archetype <id>'); }
  const cat = catalog(ctx);
  const a = cat.archetypes.get(args[0]);
  if (!a) { throw new CliError('NOT_FOUND', EXIT.USAGE, 'unknown archetype ' + args[0]); }
  const data = { file: rel(ctx, a._file), custom: customTest(ctx, 'archetype')(a), ...strip(a) };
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

export async function types(ctx) {
  const cat = catalog(ctx), custom = customTest(ctx, 'plant');
  const data = [...cat.profiles.values()].map(p => ({
    id: p.id, name: p.name, version: p.version, file: rel(ctx, p._file), custom: custom(p), bound: cat.bindings.has(p.id),
    unitOfWork: p.unitOfWork?.kind, sizes: countsBySize(cat, p)
  }));
  const text = data.map(t => t.id.padEnd(20) + (t.custom ? 'custom ' : t.bound ? 'bound  ' : 'UNBOUND') + '  ' +
    Object.entries(t.sizes).map(([s, c]) => s + ': ' + (c.error ? 'ERROR ' + c.error : c.machines + ' machines, ' + c.tags + ' tags')).join(' | ')).join('\n');
  return withProblems(ctx, cat, { data, text });
}

export async function profile(ctx) {
  const cat = catalog(ctx);
  const p = needProfile(ctx, cat, ctx.args[0]);
  const data = { file: rel(ctx, p._file), custom: customTest(ctx, 'plant')(p), profile: strip(p) };
  return { data, text: JSON.stringify(data.profile, null, 2) };
}

export async function preview(ctx) {
  const { args, opts } = ctx;
  const cat = catalog(ctx);
  const p = needProfile(ctx, cat, args[0]);
  const size = (opts.size || 'M').toUpperCase();
  const wrong = shapeProblem('profile', p);
  if (wrong) { throw new CliError('INVALID', EXIT.INVALID, 'plant ' + p.id + ' cannot be used: ' + wrong); }
  if (!p.sizes[size]) { throw usageError(p.id + ' has no size ' + size + ' (has ' + Object.keys(p.sizes).join(', ') + ')'); }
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

function check(ctx, only, { lint = false, strict = false } = {}) {
  const cat = catalog(ctx);
  if (only && !unreadFile(cat, 'plant', only)) { needProfile(ctx, cat, only); }
  const report = validateAll({ root: ctx.roots, only });
  const errors = report.errors.map(split);
  const warnings = report.warnings.map(split);
  if (lint) {
    for (const t of report.plantTypes) {
      const S = t.sizes.S;
      if (S && S.tags > S_TAG_ADVICE) { warnings.push({ where: 'profile ' + t.id + ' size S', message: S.tags + ' tags: S is the first gateway test and should stay under about ' + S_TAG_ADVICE, rule: 'small-s' }); }
      for (const [s, c] of Object.entries(t.sizes)) {
        if (c.tags > maxSessions) { warnings.push({ where: 'profile ' + t.id + ' size ' + s, message: c.tags + ' tags is above the sim\'s ' + maxSessions + ' OPC UA sessions (the Fuuz gateway opens one per point): raise OPCUA_LIMITS in sim/src/util.mjs', rule: 'opcua-sessions' }); }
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
  const res = { data, text, exit: failed ? EXIT.INVALID : EXIT.OK, ...(failed ? { error: { code: 'INVALID', message: errors.length ? errors.length + ' error(s)' : warnings.length + ' warning(s) under --strict' } } : {}) };
  return only ? withProblems(ctx, cat, res, only) : res;
}

export async function validate(ctx) { return check(ctx, ctx.opts.profile || ctx.args[0] || null); }
export async function lint(ctx) { return check(ctx, ctx.opts.profile || ctx.args[0] || null, { lint: true, strict: ctx.opts.strict }); }

/* ── scaffolding ── */

/* The default new plant: one utilities area with a compressor and a chiller, both shared archetypes,
   continuousFlow, no shifts. Small, valid, and something to grow from. */
export function starterProfile(id, name) {
  const flow = (rate, unit) => ({ type: 'continuousFlow', nominalRate: rate, rateUnit: unit, uowDurationMin: { min: 1440, max: 1440 } });
  return {
    $schema: '../../contracts/profile.schema.json',
    id, name: name || id, description: 'New plant type. Replace this with what the plant makes and how.', version: '0.1.0',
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

/* over MCP there is no --force: an existing one is changed with its save tool */
const exists = (ctx, what, id) => new CliError('EXISTS', EXIT.IO, what + ' ' + id + ' already exists (' + (ctx.mcp ? 'change it with save_' + what : '--force to overwrite') + ')');

function writeNew(ctx, file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n');
  return rel(ctx, file);
}

/* a shipped entry is read-only; --shipped lets the author of a checkout change one, never over MCP */
function guardShipped(ctx, entry, what, id) {
  if (!entry || customTest(ctx, what)(entry)) { return; }
  const checkout = ctx.writeRoot === ctx.roots[0] && !ctx.mcp;
  if (checkout && ctx.opts.shipped) { return; }
  throw new CliError('READ_ONLY', EXIT.USAGE, what + ' ' + id + ' ships with fuuz-sim and cannot be changed: copy it under a new id (' +
    (ctx.mcp ? 'create_' + what + ' with from ' + id : 'new ' + what + ' <id> --from ' + id) + ')' + (checkout ? ', or pass --shipped to change it in this checkout' : ''));
}
const profileFile = (ctx, id) => path.join(ctx.writeRoot, 'profiles', id, 'profile.json');
const archetypeFile = (ctx, id) => path.join(ctx.writeRoot, 'profiles', '_archetypes', id + '.json');

/* a folder or file not named after its id: writing here would overwrite another one, or keep this one twice.
   Case aside, as on Windows and macOS */
function checkNamed(ctx, what, entries, id, file) {
  const other = [...entries.values()].find(e => (e._file.toLowerCase() === file.toLowerCase()) !== (e.id === id));
  if (other) { throw new CliError('MISNAMED', EXIT.USAGE, rel(ctx, other._file) + ' holds ' + what + ' ' + other.id + ': rename its ' + (what === 'plant' ? 'folder' : 'file') + ' to match first'); }
}

export async function scaffold(ctx) {
  const { args, opts } = ctx;
  const [what, id] = args;
  if (!['plant', 'archetype'].includes(what) || !id) { throw usageError('new plant <id> [--from <plantType>] [--name "..."]  |  new archetype <id> --from <archetype>'); }
  checkId(what, id);
  const cat = catalog(ctx);
  if (what === 'plant') {
    guardShipped(ctx, cat.profiles.get(id), 'plant', id);
    if ((cat.profiles.has(id) || fs.existsSync(profileFile(ctx, id))) && !opts.force) { throw exists(ctx, 'plant', id); }
    let prof;
    if (opts.from) {
      const src = needProfile(ctx, cat, opts.from);
      prof = { ...strip(src), id, name: opts.name || src.name + ' (copy)', version: '0.1.0' };
      prof.$schema = '../../contracts/profile.schema.json';
    } else { prof = starterProfile(id, opts.name); }
    checkNamed(ctx, what, cat.profiles, id, profileFile(ctx, id));
    const file = writeNew(ctx, profileFile(ctx, id), prof);
    const prog = ctx.prog || 'plant-sim';
    const next = [prog + ' validate --profile ' + id + ' --json', prog + ' preview ' + id + ' --size S', prog + ' start ' + id + ' --size S'];
    return { data: { created: [file], plantType: id, from: opts.from || 'starter', next }, text: 'created ' + file + '\nnext:\n  ' + next.join('\n  ') };
  }
  if (!opts.from) { throw usageError('new archetype <id> --from <archetype> (copy an existing one and edit it)'); }
  const src = cat.archetypes.get(opts.from);
  if (!src) { throw new CliError('NOT_FOUND', EXIT.USAGE, 'unknown archetype ' + opts.from); }
  guardShipped(ctx, cat.archetypes.get(id), 'archetype', id);
  if ((cat.archetypes.has(id) || fs.existsSync(archetypeFile(ctx, id))) && !opts.force) { throw exists(ctx, 'archetype', id); }
  const arch = { ...strip(src), id, name: opts.name || src.name + ' (copy)' };
  checkNamed(ctx, what, cat.archetypes, id, archetypeFile(ctx, id));
  const file = writeNew(ctx, archetypeFile(ctx, id), arch);
  return { data: { created: [file], archetype: id, from: opts.from }, text: 'created ' + file };
}

/* ── save / delete: whole documents, for agents without file access (the MCP server) ── */

/* the document comes from ctx.input (MCP) or a JSON file argument ("-" reads stdin) */
async function readDoc(ctx, fileArg) {
  if (ctx.input !== undefined) { return ctx.input; }
  if (!fileArg) { throw usageError('save <plant|archetype> <file.json|->'); }
  let text;
  try { text = fileArg === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(fileArg, 'utf8'); }
  catch (e) { throw new CliError('IO', EXIT.IO, 'cannot read ' + fileArg + ': ' + e.message); }
  try { return JSON.parse(text); } catch (e) { throw new CliError('INVALID_JSON', EXIT.INVALID, fileArg + ' is not JSON: ' + e.message); }
}

/* a document as `profile`, `archetype` and get_plant give it, with or without the --json envelope, or on its own */
function unwrap(what, raw) {
  const doc = raw?.ok === true && raw.data ? raw.data : raw;
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) { throw new CliError('INVALID', EXIT.INVALID, 'the ' + what + ' must be a JSON object'); }
  if (what === 'plant') { return !doc.id && doc.profile ? doc.profile : doc; }
  const { file, custom, ...archetype } = doc;
  return archetype;
}
const usersOf = (cat, id) => [...cat.profiles.values()].filter(p => usesArchetype(p, id)).map(p => p.id);

/*
 * save plant|archetype: write the whole document under its id, then validate. An invalid document
 * is still saved (so it can be fixed step by step) and the result says why it will not run.
 */
export async function save(ctx) {
  const what = ctx.args[0];
  if (!['plant', 'archetype'].includes(what)) { throw usageError('save <plant|archetype> <file.json|->'); }
  const doc = unwrap(what, await readDoc(ctx, ctx.args[1]));
  const id = doc.id;
  checkId(what, id);
  const cat = catalog(ctx);
  const entries = what === 'plant' ? cat.profiles : cat.archetypes;
  guardShipped(ctx, entries.get(id), what, id);
  const file = what === 'plant' ? profileFile(ctx, id) : archetypeFile(ctx, id);
  checkNamed(ctx, what, entries, id, file);
  const replaced = fs.existsSync(file);
  const body = strip(doc);
  body.$schema = what === 'plant' ? '../../contracts/profile.schema.json' : '../../../contracts/archetype.schema.json';
  writeNew(ctx, file, body);
  /* a plant is checked on its own; an archetype with every plant that uses it (only plants exercise archetypes) */
  const checked = check(ctx, what === 'plant' ? id : null);
  const users = what === 'archetype' ? usersOf(cat, id) : [];
  const about = where => { const [kind, name] = where.split(' '); return kind === 'archetype' ? name === id : users.includes(name); };
  const mine = what === 'plant' ? checked.data.errors : checked.data.errors.filter(e => about(e.where));
  const data = { saved: rel(ctx, file), [what === 'plant' ? 'plantType' : 'archetype']: id, replaced, valid: mine.length === 0, errors: mine, warnings: what === 'plant' ? checked.data.warnings : [], plantTypes: what === 'plant' ? checked.data.plantTypes : undefined };
  const text = 'saved ' + data.saved + (mine.length ? '\n' + mine.map(e => 'ERROR ' + (e.where ? e.where + ': ' : '') + e.message).join('\n') : '\nvalid');
  return { data, text, exit: mine.length ? EXIT.INVALID : EXIT.OK, ...(mine.length ? { error: { code: 'INVALID', message: mine.length + ' error(s); the file is saved, fix and save again' } } : {}) };
}

export async function remove(ctx) {
  const [what, id] = ctx.args;
  if (!['plant', 'archetype'].includes(what) || !id) { throw usageError('delete <plant|archetype> <id>'); }
  const cat = catalog(ctx);
  /* a file of the user's that does not load can be deleted too, unless another of the user's files has that id */
  const loaded = (what === 'plant' ? cat.profiles : cat.archetypes).get(id), unread = unreadFile(cat, what, id);
  if (loaded?._custom && unread) { throw new CliError('AMBIGUOUS', EXIT.USAGE, 'both ' + rel(ctx, loaded._file) + ' and ' + rel(ctx, unread.file) + ' go by ' + id + ': delete the one you mean yourself'); }
  const entry = unread ? { id, _file: unread.file, _custom: true } : loaded;
  if (!entry) { throw new CliError('NOT_FOUND', EXIT.USAGE, 'unknown ' + what + ' ' + id); }
  /* a problem with the profiles folder itself goes by its name too: deleting that would delete every plant */
  if (path.extname(entry._file) !== '.json') { throw new CliError('NOT_FOUND', EXIT.USAGE, entry._file + ' is not a ' + what + ': ' + unread.message + '. Correct it yourself'); }
  guardShipped(ctx, entry, what, id);
  if (what === 'archetype') {
    const users = unread ? [] : usersOf(cat, id);
    if (users.length) { throw new CliError('IN_USE', EXIT.USAGE, 'archetype ' + id + ' is used by ' + users.join(', ')); }
    fs.rmSync(entry._file);
  } else {
    fs.rmSync(path.dirname(entry._file), { recursive: true });
  }
  return { data: { deleted: rel(ctx, entry._file), [what === 'plant' ? 'plantType' : 'archetype']: id }, text: 'deleted ' + what + ' ' + id };
}
