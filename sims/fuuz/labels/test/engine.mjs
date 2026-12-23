/*
 * engine.mjs: runs a flow's node list locally, the way the Fuuz flow engine does for the node types this app uses
 * (request, setContext, mergeContext, transform, javascriptTransform, query, mutate, ifElse, switch, tryCatch, dataMapping,
 * executeFlow, executeDeviceFunction V2, response). JSONata is the real library; the tenant is a mock:
 *
 *   tenant = { now, query(statement, variables), mutate(statement, variables), device(deviceId, functionId, request), flows: { id: flow } }
 *
 * JavaScript nodes run with Map, Set, Date, WeakMap and structuredClone shadowed (the Fuuz flow sandbox has no Map, Set or Date).
 */
import jsonata from 'jsonata';
import { runMapping } from '../lib/mapping.mjs';

class Respond { constructor(value) { this.value = value; } }
const SHADOW = ['Map', 'Set', 'Date', 'WeakMap', 'structuredClone'];

export async function runFlow(flow, input, tenant, trace = []) {
  const byId = new Map(flow.nodes.map(n => [n.id, n]));
  const state = { context: {}, lastError: null };
  const bindings = () => ({
    state,
    now: () => tenant.now || '2026-12-03T14:05:00.000Z',
    millis: () => Date.parse(tenant.now || '2026-12-03T14:05:00.000Z'),
    executeDeviceFunction: async (o) => tenant.device(o.deviceId, o.functionId, o.request),
    executeFlow: async (id, payload) => runFlow(tenant.flows[id], payload, tenant, trace)
  });
  const ev = async (expr, payload) => {
    try { return await jsonata(expr).evaluate(payload, bindings()); }
    catch (e) { throw new Error(`${e.message} (code ${e.code || '?'}, position ${e.position ?? '?'}) in: ${String(expr).slice(0, 160)}`); }
  };
  let leaf;
  const go = async (id, payload) => {
    const node = byId.get(id);
    if (!node) { throw new Error(`${flow.id}: no node ${id}`); }
    trace.push(`${flow.id}:${id}`);
    const d = node.data || {};
    const next = async (ids, p) => { if (!ids || !ids.length) { leaf = p; } for (const nid of ids || []) { await go(nid, p); } };
    switch (node.type) {
      case 'request': case 'deviceSubscription': return next(d.nextNodes, payload);
      case 'setContext': state.context = (await ev(d.transform, payload)) ?? {}; return next(d.nextNodes, payload);
      case 'mergeContext': { const v = await ev(d.transform, payload); state.context = { ...state.context, ...(v && typeof v === 'object' ? v : {}) }; return next(d.nextNodes, payload); }
      case 'transform': return next(d.nextNodes, await ev(d.transform, payload));
      case 'javascriptTransform': {
        const fn = new Function('$state', ...SHADOW, d.transform);
        const out = fn(JSON.parse(JSON.stringify({ context: state.context, lastError: state.lastError })));
        return next(d.nextNodes, out);
      }
      case 'query': return next(d.nextNodes, await tenant.query(d.query, await ev(d.variablesTransform, payload)));
      case 'mutate': return next(d.nextNodes, await tenant.mutate(d.mutation, await ev(d.variablesTransform, payload)));
      case 'ifElse': return (await ev(d.transform, payload)) ? next(d.onTrueNextNodes, payload) : next(d.onFalseNextNodes, payload);
      case 'switch': { for (const b of d.branches) { if (await ev(b.transform, payload)) { return next(b.nextNodes, payload); } } return undefined; }
      case 'tryCatch':
        try { return await next(d.tryNextNodes, payload); }
        catch (e) { if (e instanceof Respond) { throw e; } state.lastError = { message: e.message }; return next(d.catchNextNodes, payload); }
      case 'executeFlow': return next(d.nextNodes, await runFlow(tenant.flows[d.flowId], await ev(d.payloadTransform, payload), tenant, trace));
      case 'executeDeviceFunction V2': {
        const req = {};
        for (const [k, x] of Object.entries(d.requestTransform || {})) { req[k] = await ev(x, payload); }
        return next(d.nextNodes, await tenant.device(await ev(d.deviceIdTransform, payload), await ev(d.functionIdTransform, payload), req));
      }
      case 'dataMapping': {
        const m = tenant.dataMappings && tenant.dataMappings[d.dataMappingId.id];
        if (!m) { throw new Error(`Data mapping ${d.dataMappingId.id} not found`); }
        return next(d.nextNodes, await ev(d.responseTransform || '$', runMapping(m, await ev(d.requestTransform || '$', payload))));
      }
      case 'response': throw new Respond(await ev(d.responseTransform, payload));
      default: throw new Error(`${flow.id}: node type ${node.type} is not simulated`);
    }
  };
  const start = flow.nodes.find(x => x.type === 'request') || flow.nodes[0];
  try { await go(start.id, input); } catch (e) { if (e instanceof Respond) { return e.value; } throw e; }
  /* an Integration flow (subscription -> executeFlow) has no response: its last payload is what it did */
  if (flow.header?.dataFlowTypeId === 'Integration') { return leaf; }
  throw new Error(`${flow.id}: ended without a response`);
}

/* an in-memory tenant with DocumentDesign / Version / Deployment / Render, devices and calls recorded */
export function memoryTenant({ designs = [], printers = [], now } = {}) {
  const db = { designs: new Map(), versions: [], deployments: [], renders: [], formats: new Set(['Zpl']), fields: [] };
  const calls = { device: [], mutate: [], query: [] };
  let seq = 0;
  const id = p => `${p}${++seq}`;
  const t = {
    db, calls, now, flows: {},
    deviceAnswers: {},
    addDesign(x) {
      db.designs.set(x.id, { id: x.id, name: x.name, description: x.description || '', active: x.active !== false, customFields: {} });
      const v = { id: id('ver'), number: '1.0.0', description: 'test', documentDesignId: x.id, design: x.design, deployed: true, createdAt: `2026-12-01T00:00:${String(seq).padStart(2, '0')}.000Z` };
      db.versions.push(v);
      db.deployments.push({ id: id('dep'), documentDesignId: x.id, documentDesignVersionId: v.id, design: x.design });
    },
    eff(designId) { return [...db.deployments].reverse().find(d => d.documentDesignId === designId) || null; },
    node(dz) { const e = t.eff(dz.id); return { id: dz.id, name: dz.name, description: dz.description, active: dz.active, updatedAt: '2026-12-01T00:00:00.000Z', effectiveDeployment: e ? { id: e.id, documentDesignVersionId: e.documentDesignVersionId, design: e.design } : null }; },
    query(q, v) {
      calls.query.push({ q, v });
      const edges = rows => ({ edges: rows.map(node => ({ node })) });
      const match = (row, w) => Object.entries(w || {}).every(([k, c]) => {
        if (k === '_and') { return c.every(x => match(row, x)); }
        if (k === '_or') { return c.some(x => match(row, x)); }
        const val = row[k];
        if ('_eq' in c) { return val === c._eq; }
        if ('_in' in c) { return c._in.includes(val); }
        if ('_startsWith' in c) { return String(val).startsWith(c._startsWith); }
        if ('_contains' in c) { return String(val).includes(c._contains); }
        return true;
      });
      const out = {};
      if (/designs: documentDesign\(/.test(q)) { out.designs = edges([...db.designs.values()].filter(r => match(r, v.where)).map(t.node)); }
      if (/design: documentDesign\(/.test(q)) { out.design = edges([...db.designs.values()].filter(r => match(r, v.dw)).map(t.node)); }
      if (/versions: documentDesignVersion\(/.test(q)) { out.versions = edges(db.versions.filter(r => match(r, v.vw)).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(r => ({ ...r, documentDesignVersion: undefined }))); }
      if (/renders: documentRender\(/.test(q)) {
        const w = v.where || v.rw;
        out.renders = edges(db.renders.filter(r => match(r, w)).slice().reverse().map(r => ({ ...r, documentDesignVersion: { number: '1.0.0' } })));
      }
      if (/formats: documentRenderFormat/.test(q)) { out.formats = edges(db.formats.has('Zpl') ? [{ id: 'Zpl' }] : []); }
      if (/fields: dataModelCustomField\(/.test(q)) { out.fields = edges(db.fields.filter(r => match(r, v.where))); }
      if (/printers: device\(/.test(q)) { out.printers = edges(printers); }
      if (/subs: deviceSubscription/.test(q)) { out.subs = edges([]); }
      return out;
    },
    mutate(m, v) {
      calls.mutate.push({ m, v });
      const out = {};
      if (/updateDocumentRender\(/.test(m)) { out.updateDocumentRender = v.payload.map(p => { const r = db.renders.find(x => x.id === p.where.id); Object.assign(r, p.update); return { id: r.id }; }); }
      if (/createDocumentRender\(/.test(m)) { out.createDocumentRender = v.payload.map(p => { if (p.create.id && db.renders.some(x => x.id === p.create.id)) { throw new Error('Unique constraint failed on the fields: (`id`)'); } const r = { id: id('render'), createdAt: `2026-12-03T14:05:${String(seq).padStart(2, '0')}.000Z`, ...p.create }; db.renders.push(r); return { id: r.id }; }); }
      if (/createDocumentRenderFormat\(/.test(m)) { v.f.forEach(f => db.formats.add(f.create.id)); out.createDocumentRenderFormat = v.f.map(f => ({ id: f.create.id })); }
      if (/createDataModelCustomField\(/.test(m)) {
        if (t.fieldsRefused) { throw new Error('Not authorized to create DataModelCustomField'); }
        out.fieldsCreated = v.c.map(x => { if (db.fields.some(r => r.dataModelName === x.create.dataModelName && r.apiFieldName === x.create.apiFieldName)) { throw new Error('Unique constraint failed'); } const r = { id: id('field'), ...x.create }; db.fields.push(r); return { id: r.id }; });
      }
      if (/createDocumentDesign\(/.test(m)) { const p = v.d || v.p; out.createDocumentDesign = p.map(x => { db.designs.set(x.create.id, { ...x.create, customFields: {} }); return { id: x.create.id }; }); }
      if (/createDocumentDesignVersion\(/.test(m)) {
        const p = v.v || v.p;
        const made = p.map(x => { const r = { id: id('ver'), deployed: false, createdAt: `2026-12-03T14:05:${String(seq).padStart(2, '0')}.000Z`, ...x.create }; db.versions.push(r); return { id: r.id, number: r.number, documentDesignId: r.documentDesignId }; });
        out[/versions: createDocumentDesignVersion/.test(m) ? 'versions' : 'version'] = made;
      }
      if (/updateDocumentDesignVersion\(/.test(m)) { out.version = v.p.map(x => { const r = db.versions.find(y => y.id === x.where.id); Object.assign(r, x.update); return { id: r.id, number: r.number }; }); }
      if (/deployDocumentDesignVersion\(/.test(m)) {
        out.deployed = v.p.map(x => { const r = db.versions.find(y => y.id === x.documentDesignVersionId); r.deployed = true; const dep = { id: id('dep'), documentDesignId: r.documentDesignId, documentDesignVersionId: r.id, design: r.design }; db.deployments.push(dep); return { id: dep.id }; });
      }
      if (/updateDocumentDesign\(/.test(m)) {
        const p = v.u || v.p, key = /meta: updateDocumentDesign/.test(m) ? 'meta' : 'updateDocumentDesign';
        if (p.some(x => x.update._customFields) && t.customFieldsMissing) { throw new Error('Field "labelSite" is not defined by type "DocumentDesign_CustomFieldsUpdateInput".'); }
        out[key] = p.map(x => { const r = db.designs.get(x.where.id); const { _customFields, ...rest } = x.update; Object.assign(r, rest); if (_customFields) { r.customFields = { ...r.customFields, ..._customFields }; } return { id: r.id, active: r.active }; });
      }
      return out;
    },
    device(deviceId, functionId, request) {
      calls.device.push({ deviceId, functionId, request });
      const a = t.deviceAnswers[functionId];
      if (typeof a === 'function') { return a(deviceId, request); }
      return a !== undefined ? a : { response: { ok: true } };
    }
  };
  designs.forEach(t.addDesign);
  return t;
}
