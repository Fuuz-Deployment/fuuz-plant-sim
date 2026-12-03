/*
 * mapping.mjs: a label design's placeholder mapping as a native Fuuz Data Mapping (the Data Mapper's model).
 *
 *   specGraph(spec, inputSchema)   -> { inputSchema, outputSchema, nodes, edges }   what tools/data-mapper.browser.js builds in the editor
 *   runMapping(mapping, payload)   -> { placeholder: value }                        a compiled DataMappingVersion.mapping, run locally
 *   schemaOf(value)                -> JSON schema                                    the input schema of a sample event
 *   fitToSchema(value, schema)     -> value                                          a live event made to pass the input schema
 *   mappingFlow(spec, moduleId, inputSchema)
 *                                  -> flow    Request -> [try] Prepare? -> Fit -> Data Mapping -> { values } | [catch] { values: {}, error }
 *
 * spec (formats/mappings.mjs): { designId, dataMappingId, flowId, name, prepare?, tables?, outputs: { placeholder: source } }
 *   source: { from: 'fields.sku' } | { constant: 'X' } | { lookup: '<table>', from } | { date: { from, format, addDays? } }
 *           | { formula: 'floor(count / 12)', vars: { count: 'count' } }
 * The Data Mapper has no string functions, so string work (substrings, padding inside a value, joins) is done by the
 * flow's Prepare transform, which adds a `prep` object to the event before the Data Mapping node runs. The label's
 * formats (upper, digits:N, gs1, ...) still apply in labelsPrint after the mapping.
 *
 * A compiled mapping (what DataMappingVersion.mapping holds and the platform runs) is
 *   { id, inputSchema, outputSchema, nodes: { <nodeId>: { id, type, name, data: { ...nodeData, mappings: [edge] } } } }
 *   edge = { id, sourceNode, sourceDataPath: [...], targetNode, targetDataPath: [...] }   (the edges INTO that node)
 */

const path = p => (Array.isArray(p) ? p : String(p).split('.').filter(Boolean));

export function schemaOf(v) {
  if (v === null || v === undefined) { return {}; }
  if (Array.isArray(v)) {
    /* items typed only when every element has the same type (an event key can be ["ASM01_Label", 12]) */
    const kinds = new Set(v.map(x => JSON.stringify(schemaOf(x))));
    return { type: 'array', items: kinds.size === 1 ? schemaOf(v[0]) : {} };
  }
  if (typeof v === 'object') { return { type: 'object', properties: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, schemaOf(x)])) }; }
  if (typeof v === 'number') { return { type: Number.isInteger(v) ? 'integer' : 'number' }; }
  if (typeof v === 'boolean') { return { type: 'boolean' }; }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v)) { return { type: 'string', format: 'date-time' }; }
  return { type: 'string' };
}
/*
 * The input schema comes from a sample event, but live gateway events vary: a value the sample had as a number can come
 * as text (or the other way round), the routing key is null when the message has no topic, and a payload can be an
 * object. The Data Mapping node validates its input against the schema and fails the whole label on any mismatch, so
 * the mapping flow first fits the event to the schema: matching values pass, numbers and booleans become text where the
 * schema wants text, numeric text becomes a number where it wants a number, and anything else (null, another shape) is
 * left out. A placeholder whose source was left out is then reported missing by labelsPrint, instead of no label at all.
 * fitToSchema is also the source of the flow's JavaScript node (FIT_JS), so keep it plain ES5 with no outside names.
 */
export function fitToSchema(v, s) {
  if (v === null || v === undefined) { return undefined; }
  if (!s || typeof s !== 'object' || !s.type) { return v; }
  var t = s.type, k;
  if (t === 'object') {
    if (typeof v !== 'object' || Array.isArray(v)) { return undefined; }
    var o = {}, props = s.properties || {};
    for (k in v) {
      if (!Object.prototype.hasOwnProperty.call(v, k)) { continue; }
      var x = Object.prototype.hasOwnProperty.call(props, k) ? fitToSchema(v[k], props[k]) : v[k];
      if (x !== undefined) { o[k] = x; }
    }
    return o;
  }
  if (t === 'array') {
    if (!Array.isArray(v)) { return undefined; }
    var a = [];
    for (k = 0; k < v.length; k++) { var y = fitToSchema(v[k], s.items); if (y !== undefined) { a.push(y); } }
    return a;
  }
  if (t === 'string') { return typeof v === 'string' ? v : (typeof v === 'number' || typeof v === 'boolean') ? String(v) : undefined; }
  if (t === 'number' || t === 'integer') {
    var n = typeof v === 'number' ? v : (typeof v === 'string' && /^\s*-?\d+(\.\d+)?\s*$/.test(v)) ? Number(v) : NaN;
    if (n !== n) { return undefined; }
    return t === 'integer' && Math.floor(n) !== n ? undefined : n;
  }
  if (t === 'boolean') { return typeof v === 'boolean' ? v : v === 'true' ? true : v === 'false' ? false : undefined; }
  return v;
}
const FIT_JS = schema => `${fitToSchema.toString()}
var out = fitToSchema($state.context.ev, ${JSON.stringify(schema)});
return out === undefined ? {} : out;
`;

const schemaAt = (s, p) => path(p).reduce((x, k) => (x && x.properties ? x.properties[k] : undefined), s);

/* the editor graph: schema nodes 'in' and 'out', helper nodes keyed by a readable name, edges between data paths */
export function specGraph(spec, inputSchema) {
  const nodes = [], edges = [], out = {}, keyOf = {};
  const node = (key, type, name, data) => { if (!keyOf[key]) { keyOf[key] = 1; nodes.push({ key, type, name, data }); } return key; };
  for (const [t, table] of Object.entries(spec.tables || {})) { node('table:' + t, 'lookupTable', t, { lookupTable: table }); }
  for (const [ph, src] of Object.entries(spec.outputs)) {
    const to = { node: 'out', path: [ph] };
    if (src.from && !src.lookup) {
      edges.push({ from: { node: 'in', path: path(src.from) }, to });
      const s = schemaAt(inputSchema, src.from);
      out[ph] = s && s.type ? { type: s.type } : {};
    } else if ('constant' in src) {
      edges.push({ from: { node: node('const:' + ph, 'constant', ph, { value: src.constant }), path: [] }, to });
      out[ph] = { type: 'string' };
    } else if (src.lookup) {
      const k = node('lookup:' + src.lookup + ':' + src.from, 'lookup', src.lookup, { source: 'table:' + src.lookup });
      edges.push({ from: { node: 'in', path: path(src.from) }, to: { node: k, path: [] } });
      edges.push({ from: { node: k, path: [] }, to });
      out[ph] = { type: 'string' };
    } else if (src.date) {
      const d = src.date;
      let from = { node: 'in', path: path(d.from) };
      if (d.addDays) {
        const a = node(`add:${d.from}:${d.addDays}`, 'date', `${d.from} + ${d.addDays} days`, { mode: 'add', amount: d.addDays, unit: 'days' });
        if (!edges.some(e => e.to.node === a)) { edges.push({ from, to: { node: a, path: [] } }); }
        from = { node: a, path: [] };
      }
      const f = node('date:' + ph, 'date', ph, { mode: 'format', format: 'custom', customFormat: d.format, timezone: 'UTC' });
      edges.push({ from, to: { node: f, path: [] } });
      edges.push({ from: { node: f, path: [] }, to });
      out[ph] = { type: 'string' };
    } else if (src.formula) {
      const f = node('formula:' + ph, 'formula', ph, { expression: src.formula, variables: Object.fromEntries(Object.keys(src.vars).map(v => [v, ''])) });
      for (const [v, p] of Object.entries(src.vars)) { edges.push({ from: { node: 'in', path: path(p) }, to: { node: f, path: ['variables', v] } }); }
      edges.push({ from: { node: f, path: [] }, to });
      out[ph] = { type: 'number' };
    } else {
      throw new Error(`${spec.designId}: placeholder ${ph} has no source`);
    }
  }
  return { inputSchema, outputSchema: { type: 'object', properties: out }, nodes, edges };
}

/* the editor serializes x/y only for nodes it placed itself, so the builder's helpers would all open stacked at 0,0:
 * lay the diagram out in columns, left to right as the data flows (input, lookup tables, helpers, output) */
const COLUMN = { inputSchema: 0, lookupTable: 380, outputSchema: 1100 };
export function layoutDiagram(diagram) {
  const layer = diagram.layers.find(l => l.type === 'diagram-nodes');
  const fieldsOf = m => Object.keys((m.fields && m.fields.fieldPaths) || {}).length;
  const height = m => (m.type === 'lookupTable' ? 70 + 22 * Object.keys((m.data && m.data.lookupTable) || {}).length
    : m.type === 'inputSchema' || m.type === 'outputSchema' ? 60 + 26 * fieldsOf(m) : 150);
  const next = {};
  for (const m of Object.values(layer.models)) {
    const x = COLUMN[m.type] ?? 740;
    m.x = x;
    m.y = next[x] ?? 0;
    next[x] = m.y + height(m) + 30;
  }
  Object.assign(diagram, { offsetX: 40, offsetY: 40 });
  return diagram;
}

/* ------------------------------------------------------------------ running a compiled mapping (tests, flow engine) */

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'].map(m => m[0] + m.slice(1).toLowerCase());
const p2 = n => String(n).padStart(2, '0');
/* the moment.js tokens the label mappings use (UTC): [literal] YYYY YY MMM MM DDDD DD HH mm ss */
export function formatDate(iso, fmt) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) { return null; }
  const doy = Math.floor((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - Date.UTC(d.getUTCFullYear(), 0, 1)) / 86400000) + 1;
  const tok = { YYYY: String(d.getUTCFullYear()), YY: String(d.getUTCFullYear()).slice(2), MMM: MONTHS[d.getUTCMonth()], MM: p2(d.getUTCMonth() + 1),
    DDDD: String(doy).padStart(3, '0'), DD: p2(d.getUTCDate()), HH: p2(d.getUTCHours()), mm: p2(d.getUTCMinutes()), ss: p2(d.getUTCSeconds()) };
  return fmt.replace(/\[([^\]]*)\]|YYYY|YY|MMM|MM|DDDD|DD|HH|mm|ss/g, (m, lit) => (lit !== undefined ? lit : tok[m]));
}
function formula(expr, vars) {
  const names = Object.keys(vars);
  const body = expr.replace(/\b(floor|ceil|round|abs|min|max)\(/g, 'Math.$1(');
  if (/[^\w\s.+\-*/%(),]/.test(body)) { throw new Error(`formula ${expr}: unsupported characters`); }
  return new Function(...names, `return (${body});`)(...names.map(n => vars[n]));
}
const getAt = (o, p) => p.reduce((x, k) => (x === null || x === undefined ? undefined : x[k]), o);
function setAt(o, p, v) { let c = o; p.slice(0, -1).forEach(k => { c = c[k] ?? (c[k] = {}); }); c[p[p.length - 1]] = v; }

export function runMapping(mapping, payload) {
  const nodes = mapping.nodes, cache = {};
  const into = id => (nodes[id].data.mappings || []);
  const value = id => {
    if (id in cache) { return cache[id]; }
    const n = nodes[id], d = n.data || {};
    const src = m => getAt(value(m.sourceNode), m.sourceDataPath);
    const first = () => (into(id)[0] ? src(into(id)[0]) : undefined);
    let v;
    switch (n.type) {
      case 'inputSchema': v = payload; break;
      case 'constant': v = d.value; break;
      case 'lookupTable': v = d.lookupTable || {}; break;
      case 'lookup': { const k = first(); v = k === undefined || k === null ? undefined : (value(d.source) || {})[k]; break; }
      case 'date': {
        const x = first();
        if (x === undefined || x === null) { v = undefined; break; }
        if (d.mode === 'add') { v = new Date(new Date(x).getTime() + (d.unit === 'days' ? d.amount * 86400000 : 0)).toISOString(); }
        else if (d.mode === 'format') { v = formatDate(x, d.format === 'custom' ? d.customFormat : 'YYYY-MM-DD'); }
        else { throw new Error(`date mode ${d.mode} is not simulated`); }
        break;
      }
      case 'formula': {
        const vars = {};
        for (const m of into(id)) { vars[m.targetDataPath[1]] = src(m); }
        v = formula(d.expression, vars);
        break;
      }
      case 'outputSchema': { v = {}; for (const m of into(id)) { const x = src(m); if (x !== undefined) { setAt(v, m.targetDataPath, x); } } break; }
      default: throw new Error(`node type ${n.type} is not simulated`);
    }
    cache[id] = v;
    return v;
  };
  const out = Object.values(nodes).find(n => n.type === 'outputSchema');
  return value(out.id);
}

/* ------------------------------------------------------------------ the mapping flow of a design */

const LOG = { executionStarted: false, executionSucceeded: false, executionFailed: true, enableTraceLogging: false, executionMetrics: false };
export function mappingFlow(spec, moduleId, inputSchema) {
  const n = (id, name, type, data, note) => ({ id, name, type, logging: LOG, data, ...(note ? { note } : {}) });
  const nodes = [
    n('req', 'Request', 'request', { nextNodes: ['try'] }),
    n('try', 'Try the mapping', 'tryCatch', { tryNextNodes: [spec.prepare ? 'prep' : 'keep'], catchNextNodes: ['fail'] },
      'An event the mapping cannot take (no event for a manual print, a field of another type than the input schema) gives no values and the reason.'),
    n('fail', 'Respond: no values', 'response', { responseTransform: '{ "values": {}, "error": $state.lastError.message ? $state.lastError.message : "The Data Mapping failed." }', nextNodes: [] }),
    ...(spec.prepare ? [n('prep', 'Prepare (string work)', 'transform', { transform: spec.prepare, nextNodes: ['keep'] },
      'The Data Mapper has no string functions: this adds a "prep" object (substrings, padded serials, joined text) to the event.')] : []),
    n('keep', 'Keep the event', 'setContext', { transform: '{ "ev": $ }', nextNodes: ['fit'] }),
    n('fit', 'Fit the event to the input schema', 'javascriptTransform', { transform: FIT_JS(inputSchema || {}), nextNodes: ['map'] },
      'Live events differ from the sample the schema came from (text vs number, a null routing key, an object payload): values that cannot be made to match are left out, so the Data Mapping does not reject the event.'),
    n('map', spec.name, 'dataMapping', { dataMappingId: { id: spec.dataMappingId, name: spec.name }, transformScriptLanguage: 'JSONata',
      requestTransform: '$', responseTransform: '$', enableAdvancedConfiguration: false, nextNodes: ['res'] },
    'Edit the mapping in the Data Mapper (Orchestration > Data Mapping): event fields -> label placeholders.'),
    n('res', 'Respond', 'response', { responseTransform: '{ "values": $ }', nextNodes: [] })
  ];
  return { id: spec.flowId, header: { name: spec.flowId, dataFlowTypeId: 'System', moduleId, active: true, logLevelId: 'Info',
    description: `Labels: the placeholder values of ${spec.designId}. Input: the label event (labelsPrint "Shape the event"). Output { values } or, when the mapping cannot take the event, { values: {}, error }.` }, nodes };
}
