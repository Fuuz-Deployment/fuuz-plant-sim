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
 */

export const I3X_NS = 'https://cesmii.org/i3x';

/* built-in relationship pairs, all in the i3X namespace */
const BUILTIN_REL = [['HasParent', 'HasChildren'], ['HasComponent', 'ComponentOf'], ['InheritsFrom', 'InheritedBy']];
const SINGLE = new Set(['HasParent', 'ComponentOf']);    /* written as a string in metadata.relationships */

/* leaf type per core data type, when a tag names none */
const LEAF_TYPE_BY_DT = dt => (dt === 'bool' ? 'discrete-value-type' : dt === 'string' ? 'text-value-type' : dt === 'datetime' ? 'text-value-type' : /int/.test(dt) ? 'counter-type' : 'analog-value-type');
const FALLBACK_TYPES = {
  'analog-value-type': { type: 'number' }, 'counter-type': { type: 'integer' }, 'discrete-value-type': { type: 'boolean' }, 'text-value-type': { type: 'string' }
};
export const UNKNOWN_TYPE = 'UnknownType';

const printable = id => typeof id === 'string' && id.length > 0 && id === id.trim() && !/[\u0000-\u001f\u007f]/.test(id);

/* address defaults for a tag: elementId = tag id, attribute = tag id */
export const leafAddress = t => ({
  elementId: t.address?.elementId || t.id,
  parentId: t.address?.parentId || null,
  attribute: t.address?.attribute || t.id,
  typeElementId: t.address?.typeElementId || LEAF_TYPE_BY_DT(t.dataType)
});

export function validateAddress(tag, { tags = [], settings = {} } = {}) {
  const errs = [];
  const a = tag.address || {};
  for (const k of ['elementId', 'parentId', 'attribute', 'typeElementId']) {
    if (a[k] !== undefined && a[k] !== '' && typeof a[k] !== 'string') { errs.push(`${k} must be a string`); }
  }
  const la = leafAddress(tag);
  if (!printable(la.elementId)) { errs.push('elementId must be printable with no leading or trailing whitespace'); }
  if (!la.parentId) { errs.push('parentId is required (the composition object this value belongs to)'); return errs; }
  const objects = Array.isArray(settings.objects) ? settings.objects : [];
  const parent = objects.find(o => o.elementId === la.parentId);
  if (objects.length && !parent) { errs.push(`parentId ${la.parentId} is not an object in settings.objects`); }
  if (parent && !parent.isComposition) { errs.push(`parent ${la.parentId} is not a composition (isComposition: false)`); }
  if (objects.some(o => o.elementId === la.elementId)) { errs.push(`elementId ${la.elementId} is already an object`); }
  for (const o of tags) {
    const oa = leafAddress(o);
    if (oa.elementId === la.elementId) { errs.push(`elementId ${la.elementId} is already used by tag ${o.id}`); }
    if (oa.parentId === la.parentId && oa.attribute === la.attribute) { errs.push(`attribute ${la.attribute} is already used under ${la.parentId} by tag ${o.id}`); }
  }
  const types = Array.isArray(settings.objectTypes) ? settings.objectTypes : [];
  if (a.typeElementId && types.length && !types.some(t => t.elementId === a.typeElementId) && !FALLBACK_TYPES[a.typeElementId]) { errs.push(`typeElementId ${a.typeElementId} is not in settings.objectTypes`); }
  return errs;
}

export function validateModel(s = {}, cfg = {}) {
  const errs = [];
  const arr = k => (s[k] === undefined ? [] : Array.isArray(s[k]) ? s[k] : (errs.push(`${k} must be an array`), []));
  const namespaces = arr('namespaces'), types = arr('objectTypes'), rels = arr('relationshipTypes'), objects = arr('objects');
  const nsUris = new Set([I3X_NS, ...namespaces.map(n => n?.uri)]);
  for (const [i, n] of namespaces.entries()) { if (!n || typeof n.uri !== 'string' || !n.uri || typeof n.displayName !== 'string') { errs.push(`namespaces[${i}] needs uri and displayName`); } }
  const typeIds = new Set(Object.keys(FALLBACK_TYPES));
  for (const [i, t] of types.entries()) {
    if (!t || !printable(t.elementId)) { errs.push(`objectTypes[${i}].elementId is required`); continue; }
    if (types.findIndex(x => x?.elementId === t.elementId) !== i) { errs.push(`objectTypes: duplicate ${t.elementId}`); }
    if (!nsUris.has(t.namespaceUri)) { errs.push(`objectTypes ${t.elementId}: namespaceUri ${t.namespaceUri} is not in namespaces`); }
    if (!t.schema || typeof t.schema !== 'object') { errs.push(`objectTypes ${t.elementId}: schema (JSON Schema object) is required`); }
    typeIds.add(t.elementId);
  }
  for (const t of types) { for (const p of [].concat(t?.inherits || [])) { if (!typeIds.has(p)) { errs.push(`objectTypes ${t.elementId}: inherits unknown type ${p}`); } } }
  const relIds = new Set(BUILTIN_REL.flat());
  for (const [i, r] of rels.entries()) {
    if (!r || !printable(r.id) || !printable(r.reverse)) { errs.push(`relationshipTypes[${i}] needs id and reverse`); continue; }
    if (r.namespaceUri && !nsUris.has(r.namespaceUri)) { errs.push(`relationshipTypes ${r.id}: namespaceUri is not in namespaces`); }
    if (relIds.has(r.id) || relIds.has(r.reverse)) { errs.push(`relationshipTypes ${r.id}/${r.reverse}: already defined`); }
    relIds.add(r.id); relIds.add(r.reverse);
  }
  const ids = new Map();
  for (const [i, o] of objects.entries()) {
    if (!o || !printable(o.elementId)) { errs.push(`objects[${i}].elementId must be printable`); continue; }
    if (ids.has(o.elementId)) { errs.push(`objects: duplicate ${o.elementId}`); }
    ids.set(o.elementId, o);
    if (types.length && !typeIds.has(o.typeElementId)) { errs.push(`objects ${o.elementId}: unknown typeElementId ${o.typeElementId}`); }
  }
  if (objects.length && !objects.some(o => o && !o.parentId)) { errs.push('objects: at least one root object (parentId null) is required'); }
  for (const o of objects) {
    if (!o?.elementId) { continue; }
    if (o.parentId && !ids.has(o.parentId)) { errs.push(`objects ${o.elementId}: parentId ${o.parentId} not found`); }
    if (o.attribute && o.parentId && !ids.get(o.parentId)?.isComposition) { errs.push(`objects ${o.elementId}: has an attribute but its parent is not a composition`); }
    /* cycle check */
    let p = o.parentId, n = 0;
    while (p && n++ < 1000) { if (p === o.elementId) { errs.push(`objects ${o.elementId}: parent cycle`); break; } p = ids.get(p)?.parentId; }
    for (const [rel, targets] of Object.entries(o.relationships || {})) {
      if (!relIds.has(rel)) { errs.push(`objects ${o.elementId}: relationship type ${rel} is not registered`); }
      if (['HasParent', 'HasChildren', 'HasComponent', 'ComponentOf'].includes(rel)) { errs.push(`objects ${o.elementId}: ${rel} comes from parentId / attribute, not relationships`); }
      for (const t of [].concat(targets)) { if (!ids.has(t) && !(cfg.tags || []).some(x => leafAddress(x).elementId === t)) { errs.push(`objects ${o.elementId}: ${rel} target ${t} not found`); } }
    }
  }
  return errs;
}

/* Build the graph. Returns a frozen view the server reads; rebuild after any config change. */
export function buildSpace(cfg) {
  const s = cfg.settings || {};
  const namespaces = [{ uri: I3X_NS, displayName: 'I3X' }, ...(s.namespaces || []).filter(n => n.uri !== I3X_NS)];

  const relTypes = [];
  const addPair = (a, b, ns) => {
    relTypes.push({ elementId: a, displayName: a, namespaceUri: ns, relationshipId: a, reverseOf: b });
    relTypes.push({ elementId: b, displayName: b, namespaceUri: ns, relationshipId: b, reverseOf: a });
  };
  for (const [a, b] of BUILTIN_REL) { addPair(a, b, I3X_NS); }
  for (const r of s.relationshipTypes || []) { addPair(r.id, r.reverse, r.namespaceUri || I3X_NS); }
  const reverse = new Map(relTypes.map(r => [r.elementId, r.reverseOf]));

  const types = new Map();
  for (const [id, schema] of Object.entries(FALLBACK_TYPES)) { types.set(id, { elementId: id, displayName: id, namespaceUri: I3X_NS, sourceTypeId: id, version: '1.0.0', schema }); }
  for (const t of s.objectTypes || []) {
    const out = { elementId: t.elementId, displayName: t.displayName || t.elementId, namespaceUri: t.namespaceUri, sourceTypeId: t.sourceTypeId || t.elementId, version: t.version ?? null, schema: t.schema };
    if (t.inherits?.length) { out.related = { relationshipType: 'InheritsFrom', types: [].concat(t.inherits) }; }
    types.set(t.elementId, out);
  }
  const usesUnknown = () => { if (!types.has(UNKNOWN_TYPE)) { types.set(UNKNOWN_TYPE, { elementId: UNKNOWN_TYPE, displayName: 'Unknown Type', namespaceUri: I3X_NS, sourceTypeId: UNKNOWN_TYPE, version: null, schema: { type: 'object' } }); } return UNKNOWN_TYPE; };

  /* objects: settings objects first, then one leaf per tag */
  const objects = new Map();
  for (const o of s.objects || []) {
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
  const edge = (from, rel, to) => {
    const o = objects.get(from);
    if (!o || !objects.has(to)) { return; }
    const list = o.rel[rel] || (o.rel[rel] = []);
    if (!list.includes(to)) { list.push(to); }
  };
  for (const o of objects.values()) {
    if (o.parentId) {
      edge(o.elementId, 'HasParent', o.parentId); edge(o.parentId, 'HasChildren', o.elementId);
      if (o.attribute && objects.get(o.parentId).isComposition) { edge(o.elementId, 'ComponentOf', o.parentId); edge(o.parentId, 'HasComponent', o.elementId); }
    }
    for (const [rel, targets] of Object.entries(o.graph)) {
      for (const t of [].concat(targets)) { edge(o.elementId, rel, t); const r = reverse.get(rel); if (r) { edge(t, r, o.elementId); } }
    }
  }
  /* a composition with no components is not a composition */
  for (const o of objects.values()) { if (o.isComposition && !o.rel.HasComponent?.length) { o.isComposition = false; } }

  const byTag = new Map();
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
    owners(id) {
      const out = [];
      let o = objects.get(id), n = 0;
      while (o?.rel.ComponentOf && n++ < 100) { const p = o.rel.ComponentOf[0]; out.push(p); o = objects.get(p); }
      return out;
    }
  };
}

/* the wire form of an Object */
export function objectView(space, o, includeMetadata) {
  const out = { elementId: o.elementId, displayName: o.displayName, typeElementId: o.typeElementId, parentId: o.parentId, isComposition: o.isComposition, isExtended: o.isExtended };
  if (includeMetadata) {
    const t = space.types.get(o.typeElementId);
    const relationships = {};
    for (const [rel, list] of Object.entries(o.rel)) { relationships[rel] = SINGLE.has(rel) && list.length === 1 ? list[0] : [...list]; }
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
