/*
 * plant.mjs — plant catalogue, resolution and the persisted selection.
 *
 * Codes, paths and tags come ONLY from contracts/lib/resolve.mjs (loadCatalog + resolvePlant).
 * profiles/ may be empty or half-written while other agents work: a missing or unparsable catalogue
 * is reported, never fatal — the sim starts with no plant and serves /health.
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadCatalog, resolvePlant, catalogProblems, shapeProblem } from '../../contracts/lib/resolve.mjs';

const EMPTY = () => ({ archetypes: new Map(), profiles: new Map(), bindings: new Map(), snapshot: null, conflicts: [], problems: [] });

export function safeCatalog(root) {
  try {
    const first = Array.isArray(root) ? root[0] : root;
    if (!fs.existsSync(path.join(first, 'profiles'))) { return { ...EMPTY(), error: 'no profiles/ under ' + first }; }
    return { ...loadCatalog(root), error: null };
  } catch (e) {
    return { ...EMPTY(), error: 'catalogue did not load: ' + e.message };
  }
}

const httpError = (status, msg) => Object.assign(new Error(msg), { status });

export function loadPlant(root, type, size = 'M') {
  const cat = safeCatalog(root);
  const profile = cat.profiles.get(type);
  const unread = profile ? null : catalogProblems(cat).find(p => p.kind === 'profile' && p.id === type);
  if (unread) { throw httpError(400, 'plant ' + type + ' cannot run: ' + unread.message); }
  if (!profile) { throw httpError(404, 'unknown plant type ' + type + (cat.error ? ' (' + cat.error + ')' : '')); }
  if (!profile.sizes || !Object.hasOwn(profile.sizes, size)) { throw httpError(400, 'plant type ' + type + ' has no size ' + size); }
  const binding = cat.bindings.get(type) || null;
  let plant;
  try { plant = resolvePlant({ profile, archetypes: cat.archetypes, binding, size }); }
  catch (e) { throw httpError(400, 'plant ' + type + ' cannot run: ' + e.message); }
  return { plant, profile, binding, catalog: cat };
}

export function plantTypes(root) {
  const cat = safeCatalog(root);
  const out = [];
  for (const p of cat.profiles.values()) {
    const sizes = {};
    let error = null;
    for (const s of ['S', 'M', 'L']) {
      if (!p.sizes?.[s]) { continue; }
      try { sizes[s] = resolvePlant({ profile: p, archetypes: cat.archetypes, binding: cat.bindings.get(p.id) || null, size: s }).counts; }
      catch (e) { error = e.message; }
    }
    error ||= shapeProblem('profile', p);
    out.push({ id: p.id, name: p.name || p.id, description: p.description || '', card: p.card || null, unitOfWork: { kind: p.unitOfWork?.kind, label: p.unitOfWork?.label }, bound: cat.bindings.has(p.id), custom: !!p._custom, sizes, ...(error ? { error } : {}) });
  }
  return { types: out, error: cat.error };
}

/* the files of the user's own plants folder that cannot be used, and the plants with a size that cannot run: what is wrong with each */
export function plantProblems(root) {
  const cat = safeCatalog(root);
  if (cat.error) { return [{ kind: 'catalogue', id: null, file: null, message: cat.error }]; }
  const problems = catalogProblems(cat), seen = new Set(problems.map(p => p.file));
  for (const p of cat.profiles.values()) {
    if (!p._custom || seen.has(p._file)) { continue; }
    const wrong = [];
    for (const s of ['S', 'M', 'L']) {
      if (!p.sizes[s]) { continue; }
      try { resolvePlant({ profile: p, archetypes: cat.archetypes, binding: cat.bindings.get(p.id) || null, size: s }); } catch (e) { if (!wrong.includes(e.message)) { wrong.push(e.message); } }
    }
    if (wrong.length) { problems.push({ kind: 'profile', id: p.id, file: p._file, message: wrong.join('; ') }); }
  }
  return problems;
}

/* the preview / active-plant shapes of contracts/control-api.md */
export function previewOf(plant, { tags = false } = {}) {
  return {
    plantType: plant.plantType, size: plant.size, enterprise: plant.enterprise, site: plant.site, counts: plant.counts,
    nodes: plant.nodes.map(n => ({ key: n.key, code: n.code, status: n.status, level: n.level, name: n.name, path: n.path, parentCode: n.parentCode })),
    machines: plant.machines.map(m => ({
      code: m.code, name: m.name, archetype: m.archetype, archetypeName: m.archetypeName, mode: m.mode, process: { type: m.process.type },
      modules: m.modules.map(x => ({ code: x.code, name: x.name, archetype: x.archetype })),
      failureModes: m.failureModes.map(f => ({ id: f.id, name: f.name, category: f.category, moduleCode: f.moduleCode }))
    })),
    ...(tags ? { tags: plant.tags } : {})
  };
}

export function readState(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

export function writeState(file, obj) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
    fs.renameSync(tmp, file);
    return true;
  } catch (e) {
    console.error('[sim] could not persist ' + file + ': ' + e.message);
    return false;
  }
}

export const TAG_CSV_COLUMNS = ['nodeId', 'path', 'site', 'area', 'line', 'workunit', 'module', 'signal', 'dataType', 'unit', 'class', 'lo', 'hi', 'sampleMs', 'deadband', 'push', 'subscription', 'writable', 'standard'];
export function tagsCsv(tags) {
  const esc = v => { if (v === undefined || v === null) { return ''; } const s = String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  return [TAG_CSV_COLUMNS.join(','), ...tags.map(t => TAG_CSV_COLUMNS.map(c => esc(t[c])).join(','))].join('\n') + '\n';
}
