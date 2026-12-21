/*
 * plant.ts — plant catalogue, resolution and the persisted selection.
 *
 * Codes, paths and tags come ONLY from contracts/lib/resolve.mjs (loadCatalog + resolvePlant).
 * profiles/ may be empty or half-written while other agents work: a missing or unparsable catalogue
 * is reported, never fatal — the sim starts with no plant and serves /health.
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadCatalog, resolvePlant } from './contracts/resolve.ts';
import type { Catalog } from './contracts/resolve.ts';
import { httpError, messageOf } from './types.ts';
import type { Binding, PlantCounts, Profile, ResolvedPlant, ResolvedTag } from './types.ts';

const EMPTY = (): Catalog => ({ archetypes: new Map(), profiles: new Map(), bindings: new Map(), snapshot: null });

export type SafeCatalog = Catalog & { error: string | null };
export function safeCatalog(root: string): SafeCatalog {
  try {
    if (!fs.existsSync(path.join(root, 'profiles'))) { return { ...EMPTY(), error: 'no profiles/ under ' + root }; }
    return { ...loadCatalog(root), error: null };
  } catch (e) {
    return { ...EMPTY(), error: 'catalogue did not load: ' + messageOf(e) };
  }
}

export interface LoadedPlant { plant: ResolvedPlant; profile: Profile; binding: Binding | null; catalog: SafeCatalog }
export function loadPlant(root: string, type: string, size = 'M'): LoadedPlant {
  const cat = safeCatalog(root);
  const profile = cat.profiles.get(type);
  if (!profile) { throw httpError(404, 'unknown plant type ' + type + (cat.error ? ' (' + cat.error + ')' : '')); }
  if (!profile.sizes || !profile.sizes[size]) { throw httpError(400, 'plant type ' + type + ' has no size ' + size); }
  const binding = cat.bindings.get(type) || null;
  const plant = resolvePlant({ profile, archetypes: cat.archetypes, binding, size });
  return { plant, profile, binding, catalog: cat };
}

export interface PlantTypeInfo {
  id: string; name: string; description: string; card: unknown; unitOfWork: { kind: string | undefined; label: string | undefined };
  bound: boolean; sizes: Record<string, PlantCounts>; error?: string;
}
export function plantTypes(root: string): { types: PlantTypeInfo[]; error: string | null } {
  const cat = safeCatalog(root);
  const out: PlantTypeInfo[] = [];
  for (const p of cat.profiles.values()) {
    const sizes: Record<string, PlantCounts> = {};
    let error: string | null = null;
    for (const s of ['S', 'M', 'L']) {
      if (!p.sizes?.[s]) { continue; }
      try { sizes[s] = resolvePlant({ profile: p, archetypes: cat.archetypes, binding: cat.bindings.get(p.id) || null, size: s }).counts; }
      catch (e) { error = messageOf(e); }
    }
    out.push({ id: p.id, name: p.name, description: p.description || '', card: p.card || null, unitOfWork: { kind: p.unitOfWork?.kind, label: p.unitOfWork?.label }, bound: cat.bindings.has(p.id), sizes, ...(error ? { error } : {}) });
  }
  return { types: out, error: cat.error };
}

/* the preview / active-plant shapes of contracts/control-api.md */
export function previewOf(plant: ResolvedPlant, { tags = false }: { tags?: boolean } = {}) {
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

/* the engine resume state (live.ts persist()); read back as it was written */
export function readState(file: string | null): unknown {
  try { return JSON.parse(fs.readFileSync(file as string, 'utf8')); } catch { return null; }
}

export function writeState(file: string, obj: unknown): boolean {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
    fs.renameSync(tmp, file);
    return true;
  } catch (e) {
    console.error('[sim] could not persist ' + file + ': ' + messageOf(e));
    return false;
  }
}

export const TAG_CSV_COLUMNS = ['nodeId', 'path', 'site', 'area', 'line', 'workunit', 'module', 'signal', 'dataType', 'unit', 'class', 'lo', 'hi', 'sampleMs', 'deadband', 'push', 'subscription', 'writable', 'standard'];
export function tagsCsv(tags: ResolvedTag[]): string {
  const esc = (v: unknown): string => { if (v === undefined || v === null) { return ''; } const s = String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  return [TAG_CSV_COLUMNS.join(','), ...tags.map(t => TAG_CSV_COLUMNS.map(c => esc((t as unknown as Record<string, unknown>)[c])).join(','))].join('\n') + '\n';
}
