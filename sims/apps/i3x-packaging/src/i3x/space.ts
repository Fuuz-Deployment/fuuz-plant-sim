/*
 * The i3X address space, built from the config (PROTOCOL.md §3):
 *
 *   settings.namespaces / objectTypes / relationshipTypes / objects   the model the preset ships
 *   tags                                                              the leaf objects (one per tag)
 *
 * Rules applied here so every endpoint sees one consistent graph (i3X 1.0 Implementation Guide):
 *   - every object with a parentId gets HasParent ↔ HasChildren (parentId MUST match HasParent)
 *   - components (every leaf tag, and objects with an `attribute`) also get ComponentOf ↔ HasComponent;
 *     their parent must be a composition (isComposition true)
 *   - graph relationships are stored in both directions: a missing reverse edge is synthesized
 *   - every relationship type's reverseOf is registered (the hierarchy pairs are built in)
 *   - type inheritance (`inherits`) is served as related: { relationshipType: 'InheritsFrom', types }
 *
 * The field types of an address are decoded in ../schemas.ts; the cross-references (model and addresses) are here.
 */
import type { Settings, Tag } from '@fuuz-sims/sdk';
import { addressErrors } from '../schemas.ts';

export const I3X_NS = 'https://cesmii.org/i3x';

/* ── the model as settings carry it (validateModel has checked it before buildSpace reads it) ── */
export interface NamespaceDef { uri: string; displayName: string; [k: string]: unknown }
export interface ObjectTypeDef { elementId: string; displayName?: string; namespaceUri: string; sourceTypeId?: string; version?: string | null; schema: unknown; inherits?: string | string[] }
export interface RelationshipTypeDef { id: string; reverse: string; namespaceUri?: string }
export interface ObjectDef {
  elementId: string; displayName?: string; typeElementId: string; parentId?: string | null; isComposition?: boolean;
  description?: string; attribute?: string | null; relationships?: Record<string, string | string[]>
}

/* ── the graph the server reads ── */
export interface RelType { elementId: string; displayName: string; namespaceUri: string; relationshipId: string; reverseOf: string }
export interface ObjectType {
  elementId: string; displayName: string; namespaceUri: string; sourceTypeId: string; version: string | null; schema: unknown;
  related?: { relationshipType: 'InheritsFrom'; types: string[] };
}
export interface I3xObject {
  elementId: string; displayName: string; typeElementId: string; parentId: string | null; isComposition: boolean; isExtended: boolean;
  description: string; attribute: string | null; graph: Record<string, string | string[]>; tagId: string | null; rel: Record<string, string[]>;
  /* leaves only */
  unit?: string; dataType?: string; writable?: boolean;
}
export interface Space {
  namespaces: NamespaceDef[];
  relTypes: RelType[];
  relTypeById: Map<string, RelType>;
  types: Map<string, ObjectType>;
  objects: Map<string, I3xObject>;
  byTag: Map<string, string>;
  roots: string[];
  owners(id: string): string[];
}
export interface ObjectView {
  elementId: string; displayName: string; typeElementId: string; parentId: string | null; isComposition: boolean; isExtended: boolean;
  metadata?: {
    description: string; typeNamespaceUri: string; sourceTypeId: string; relationships: Record<string, string | string[]>;
    system: Record<string, unknown>;
  };
}
/* what buildSpace and validateModel read of a config */
export interface ModelSource { settings?: Settings | undefined; tags?: readonly Tag[] | undefined }

/* built-in relationship pairs, all in the i3X namespace */
const BUILTIN_REL: ReadonlyArray<readonly [string, string]> = [['HasParent', 'HasChildren'], ['HasComponent', 'ComponentOf'], ['InheritsFrom', 'InheritedBy']];
const SINGLE = new Set(['HasParent', 'ComponentOf']);    /* written as a string in metadata.relationships */

/* leaf type per core data type, when a tag names none */
const LEAF_TYPE_BY_DT = (dt: string) => (dt === 'bool' ? 'discrete-value-type' : dt === 'string' ? 'text-value-type' : dt === 'datetime' ? 'text-value-type' : /int/.test(dt) ? 'counter-type' : 'analog-value-type');
const FALLBACK_TYPES: Record<string, { type: string }> = {
  'analog-value-type': { type: 'number' }, 'counter-type': { type: 'integer' }, 'discrete-value-type': { type: 'boolean' }, 'text-value-type': { type: 'string' }
};
export const UNKNOWN_TYPE = 'UnknownType';

const printable = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id === id.trim() && !/[\u0000-\u001f\u007f]/.test(id);
/* x.k of a settings entry that may be anything (undefined for null and primitives, as x?.k was) */
const get = (x: unknown, k: string): unknown => (x !== null && typeof x === 'object' ? (x as Record<string, unknown>)[k] : undefined);
const list = <T>(v: unknown): T[] => (v as T[] | undefined) || [];

/* address defaults for a tag: elementId = tag id, attribute = tag id */
export interface LeafAddress { elementId: string; parentId: string | null; attribute: string; typeElementId: string }
export const leafAddress = (t: Tag): LeafAddress => {
  const a = (t.address || {}) as Record<string, string | undefined>;
  return {
    elementId: a['elementId'] || t.id,
    parentId: a['parentId'] || null,
    attribute: a['attribute'] || t.id,
    typeElementId: a['typeElementId'] || LEAF_TYPE_BY_DT(t.dataType)
  };
};

export function validateAddress(tag: Tag, { tags = [], settings = {} }: { tags?: readonly Tag[]; settings?: Settings } = {}): string[] {
  const errs = addressErrors(tag.address);
  const la = leafAddress(tag);
  if (!printable(la.elementId)) { errs.push('elementId must be printable with no leading or trailing whitespace'); }
  if (!la.parentId) { errs.push('parentId is required (the composition object this value belongs to)'); return errs; }
  const objects: unknown[] = Array.isArray(settings['objects']) ? settings['objects'] : [];
  const parent = objects.find(o => get(o, 'elementId') === la.parentId);
  if (objects.length && !parent) { errs.push(`parentId ${la.parentId} is not an object in settings.objects`); }
  if (parent && !get(parent, 'isComposition')) { errs.push(`parent ${la.parentId} is not a composition (isComposition: false)`); }
  if (objects.some(o => get(o, 'elementId') === la.elementId)) { errs.push(`elementId ${la.elementId} is already an object`); }
  for (const o of tags) {
    const oa = leafAddress(o);
    if (oa.elementId === la.elementId) { errs.push(`elementId ${la.elementId} is already used by tag ${o.id}`); }
    if (oa.parentId === la.parentId && oa.attribute === la.attribute) { errs.push(`attribute ${la.attribute} is already used under ${la.parentId} by tag ${o.id}`); }
  }
  const types: unknown[] = Array.isArray(settings['objectTypes']) ? settings['objectTypes'] : [];
  const typeId = get(tag.address, 'typeElementId');
  const isFallback = typeof typeId === 'string' && typeId in FALLBACK_TYPES;
  if (typeId && types.length && !types.some(t => get(t, 'elementId') === typeId) && !isFallback) { errs.push(`typeElementId ${typeId} is not in settings.objectTypes`); }
  return errs;
}

export function validateModel(s: Settings = {}, cfg: ModelSource = {}): string[] {
  const errs: string[] = [];
  const arr = (k: string): unknown[] => { const v = s[k]; return v === undefined ? [] : Array.isArray(v) ? v : (errs.push(`${k} must be an array`), []); };
  const namespaces = arr('namespaces'), types = arr('objectTypes'), rels = arr('relationshipTypes'), objects = arr('objects');
  const nsUris = new Set<unknown>([I3X_NS, ...namespaces.map(n => get(n, 'uri'))]);
  for (const [i, n] of namespaces.entries()) {
    const uri = get(n, 'uri');
    if (!n || typeof uri !== 'string' || !uri || typeof get(n, 'displayName') !== 'string') { errs.push(`namespaces[${i}] needs uri and displayName`); }
  }
  const typeIds = new Set<unknown>(Object.keys(FALLBACK_TYPES));
  for (const [i, t] of types.entries()) {
    const id = get(t, 'elementId');
    if (!t || !printable(id)) { errs.push(`objectTypes[${i}].elementId is required`); continue; }
    if (types.findIndex(x => get(x, 'elementId') === id) !== i) { errs.push(`objectTypes: duplicate ${id}`); }
    if (!nsUris.has(get(t, 'namespaceUri'))) { errs.push(`objectTypes ${id}: namespaceUri ${get(t, 'namespaceUri')} is not in namespaces`); }
    const schema = get(t, 'schema');
    if (!schema || typeof schema !== 'object') { errs.push(`objectTypes ${id}: schema (JSON Schema object) is required`); }
    typeIds.add(id);
  }
  for (const t of types) { for (const p of ([] as unknown[]).concat(get(t, 'inherits') || [])) { if (!typeIds.has(p)) { errs.push(`objectTypes ${get(t, 'elementId')}: inherits unknown type ${p}`); } } }
  const relIds = new Set<unknown>(BUILTIN_REL.flat());
  for (const [i, r] of rels.entries()) {
    const id = get(r, 'id'), rev = get(r, 'reverse'), ns = get(r, 'namespaceUri');
    if (!r || !printable(id) || !printable(rev)) { errs.push(`relationshipTypes[${i}] needs id and reverse`); continue; }
    if (ns && !nsUris.has(ns)) { errs.push(`relationshipTypes ${id}: namespaceUri is not in namespaces`); }
    if (relIds.has(id) || relIds.has(rev)) { errs.push(`relationshipTypes ${id}/${rev}: already defined`); }
    relIds.add(id); relIds.add(rev);
  }
  const ids = new Map<unknown, unknown>();
  for (const [i, o] of objects.entries()) {
    const id = get(o, 'elementId');
    if (!o || !printable(id)) { errs.push(`objects[${i}].elementId must be printable`); continue; }
    if (ids.has(id)) { errs.push(`objects: duplicate ${id}`); }
    ids.set(id, o);
    if (types.length && !typeIds.has(get(o, 'typeElementId'))) { errs.push(`objects ${id}: unknown typeElementId ${get(o, 'typeElementId')}`); }
  }
  if (objects.length && !objects.some(o => o && !get(o, 'parentId'))) { errs.push('objects: at least one root object (parentId null) is required'); }
  const tags = cfg.tags || [];
  for (const o of objects) {
    const id = get(o, 'elementId');
    if (!id) { continue; }
    const parentId = get(o, 'parentId');
    if (parentId && !ids.has(parentId)) { errs.push(`objects ${id}: parentId ${parentId} not found`); }
    if (get(o, 'attribute') && parentId && !get(ids.get(parentId), 'isComposition')) { errs.push(`objects ${id}: has an attribute but its parent is not a composition`); }
    /* cycle check */
    let p = parentId, n = 0;
    while (p && n++ < 1000) { if (p === id) { errs.push(`objects ${id}: parent cycle`); break; } p = get(ids.get(p), 'parentId'); }
    for (const [rel, targets] of Object.entries((get(o, 'relationships') || {}) as object) as Array<[string, unknown]>) {
      if (!relIds.has(rel)) { errs.push(`objects ${id}: relationship type ${rel} is not registered`); }
      if (['HasParent', 'HasChildren', 'HasComponent', 'ComponentOf'].includes(rel)) { errs.push(`objects ${id}: ${rel} comes from parentId / attribute, not relationships`); }
      for (const t of ([] as unknown[]).concat(targets)) { if (!ids.has(t) && !tags.some(x => leafAddress(x).elementId === t)) { errs.push(`objects ${id}: ${rel} target ${t} not found`); } }
    }
  }
  return errs;
}

/* Build the graph. Returns a view the server reads; rebuild after any config change. */
export function buildSpace(cfg: ModelSource): Space {
  const s = cfg.settings || {};
  const namespaces: NamespaceDef[] = [{ uri: I3X_NS, displayName: 'I3X' }, ...list<NamespaceDef>(s['namespaces']).filter(n => n.uri !== I3X_NS)];

  const relTypes: RelType[] = [];
  const addPair = (a: string, b: string, ns: string) => {
    relTypes.push({ elementId: a, displayName: a, namespaceUri: ns, relationshipId: a, reverseOf: b });
    relTypes.push({ elementId: b, displayName: b, namespaceUri: ns, relationshipId: b, reverseOf: a });
  };
  for (const [a, b] of BUILTIN_REL) { addPair(a, b, I3X_NS); }
  for (const r of list<RelationshipTypeDef>(s['relationshipTypes'])) { addPair(r.id, r.reverse, r.namespaceUri || I3X_NS); }
  const reverse = new Map(relTypes.map(r => [r.elementId, r.reverseOf]));

  const types = new Map<string, ObjectType>();
  for (const [id, schema] of Object.entries(FALLBACK_TYPES)) { types.set(id, { elementId: id, displayName: id, namespaceUri: I3X_NS, sourceTypeId: id, version: '1.0.0', schema }); }
  for (const t of list<ObjectTypeDef>(s['objectTypes'])) {
    const out: ObjectType = { elementId: t.elementId, displayName: t.displayName || t.elementId, namespaceUri: t.namespaceUri, sourceTypeId: t.sourceTypeId || t.elementId, version: t.version ?? null, schema: t.schema };
    if (t.inherits?.length) { out.related = { relationshipType: 'InheritsFrom', types: ([] as string[]).concat(t.inherits) }; }
    types.set(t.elementId, out);
  }
  const usesUnknown = () => { if (!types.has(UNKNOWN_TYPE)) { types.set(UNKNOWN_TYPE, { elementId: UNKNOWN_TYPE, displayName: 'Unknown Type', namespaceUri: I3X_NS, sourceTypeId: UNKNOWN_TYPE, version: null, schema: { type: 'object' } }); } return UNKNOWN_TYPE; };

  /* objects: settings objects first, then one leaf per tag */
  const objects = new Map<string, I3xObject>();
  for (const o of list<ObjectDef>(s['objects'])) {
    objects.set(o.elementId, {
      elementId: o.elementId, displayName: o.displayName || o.elementId, typeElementId: types.has(o.typeElementId) ? o.typeElementId : usesUnknown(),
      parentId: o.parentId || null, isComposition: !!o.isComposition, isExtended: false,
      description: o.description || '', attribute: o.attribute || null, graph: o.relationships || {}, tagId: null, rel: {}
    });
  }
  for (const t of cfg.tags || []) {
    const a = leafAddress(t);
    if (objects.has(a.elementId)) { continue; }
    objects.set(a.elementId, {
      elementId: a.elementId, displayName: t.name || t.id, typeElementId: types.has(a.typeElementId) ? a.typeElementId : usesUnknown(),
      parentId: a.parentId && objects.has(a.parentId) ? a.parentId : null, isComposition: false, isExtended: false,
      description: t.description || t.name || '', attribute: a.attribute, graph: {}, tagId: t.id, rel: {},
      unit: t.unit || '', dataType: t.dataType, writable: !!t.writable
    });
  }

  /* edges, both directions */
  const edge = (from: string, rel: string, to: string) => {
    const o = objects.get(from);
    if (!o || !objects.has(to)) { return; }
    let edges = o.rel[rel];
    if (!edges) { edges = []; o.rel[rel] = edges; }
    if (!edges.includes(to)) { edges.push(to); }
  };
  for (const o of objects.values()) {
    if (o.parentId) {
      edge(o.elementId, 'HasParent', o.parentId); edge(o.parentId, 'HasChildren', o.elementId);
      if (o.attribute && objects.get(o.parentId)?.isComposition) { edge(o.elementId, 'ComponentOf', o.parentId); edge(o.parentId, 'HasComponent', o.elementId); }
    }
    for (const [rel, targets] of Object.entries(o.graph)) {
      for (const t of ([] as string[]).concat(targets)) { edge(o.elementId, rel, t); const r = reverse.get(rel); if (r) { edge(t, r, o.elementId); } }
    }
  }
  /* a composition with no components is not a composition */
  for (const o of objects.values()) { if (o.isComposition && !o.rel['HasComponent']?.length) { o.isComposition = false; } }

  const byTag = new Map<string, string>();
  for (const o of objects.values()) { if (o.tagId) { byTag.set(o.tagId, o.elementId); } }

  return {
    namespaces,
    relTypes,
    relTypeById: new Map(relTypes.map(r => [r.elementId, r])),
    types,
    objects,
    byTag,
    roots: [...objects.values()].filter(o => !o.parentId).map(o => o.elementId),
    /* ancestors through ComponentOf (the compositions whose value includes this element) */
    owners(id: string): string[] {
      const out: string[] = [];
      let o = objects.get(id), n = 0;
      while (o?.rel['ComponentOf'] && n++ < 100) { const p = o.rel['ComponentOf'][0]; if (p === undefined) { break; } out.push(p); o = objects.get(p); }
      return out;
    }
  };
}

/* the wire form of an Object */
export function objectView(space: Space, o: I3xObject, includeMetadata: boolean): ObjectView {
  const out: ObjectView = { elementId: o.elementId, displayName: o.displayName, typeElementId: o.typeElementId, parentId: o.parentId, isComposition: o.isComposition, isExtended: o.isExtended };
  if (includeMetadata) {
    const t = space.types.get(o.typeElementId);
    const relationships: Record<string, string | string[]> = {};
    for (const [rel, targets] of Object.entries(o.rel)) { const one = targets[0]; relationships[rel] = SINGLE.has(rel) && targets.length === 1 && one !== undefined ? one : [...targets]; }
    out.metadata = {
      description: o.description,
      typeNamespaceUri: t?.namespaceUri || I3X_NS,
      sourceTypeId: t?.sourceTypeId || UNKNOWN_TYPE,
      relationships,
      system: o.tagId
        ? { source: 'plant-sim', tagId: o.tagId, attribute: o.attribute, dataType: o.dataType, unit: o.unit || null, writable: o.writable }
        : { source: 'plant-sim', ...(o.attribute ? { attribute: o.attribute } : {}) }
    };
  }
  return out;
}
