/*
 * engine.mjs (bootcamp): runs a flow's node list locally, the way the Fuuz flow engine does for the node types this app uses
 * (request, setContext, mergeContext, transform, javascriptTransform, query, mutate, ifElse, switch, tryCatch,
 * executeFlow, executeDeviceFunction V2, response). Copied from sims/fuuz/labels/test/engine.mjs; the tenant below is
 * the Bootcamp one. JSONata is the real library; the tenant is a mock:
 *
 *   tenant = { now, query(statement, variables), mutate(statement, variables), device(deviceId, functionId, request), flows: { id: flow } }
 *
 * JavaScript nodes run with Map, Set, Date, WeakMap and structuredClone shadowed (the Fuuz flow sandbox has no Map, Set or Date).
 */
import jsonata from 'jsonata';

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


/*
 * An in-memory Bootcamp tenant: the Bootcamp models (create, update, the queries the flows send) and the facts
 * query of bootcampCheck, answered from `facts` (GraphQL-shaped: { gateways: { edges: [...] }, ... }).
 */
const edges = rows => ({ edges: rows.map(node => ({ node })) });
const match = (row, w) => Object.entries(w || {}).every(([k, c]) => {
  if (k === '_and') { return c.every(x => match(row, x)); }
  if (k === '_or') { return c.some(x => match(row, x)); }
  const v = row[k];
  if ('_eq' in c) { return v === c._eq; }
  if ('_neq' in c) { return v !== c._neq; }
  if ('_in' in c) { return (c._in || []).includes(v); }
  return true;
});
/* the where clause of a named root field, with $variables substituted (enough for the flows' own queries) */
function whereOf(q, root, vars) {
  const at = q.indexOf(root + '(');
  if (at < 0) { return null; }
  let i = q.indexOf('where:', at) + 6, depth = 0, start = -1;
  for (; i < q.length; i++) {
    if (q[i] === '{') { if (depth++ === 0) { start = i; } }
    else if (q[i] === '}') { if (--depth === 0) { break; } }
  }
  const src = q.slice(start, i + 1)
    .replace(/\$([A-Za-z]+)/g, (_, n) => JSON.stringify(vars[n] === undefined ? null : vars[n]))
    .replace(/([{,]\s*)([A-Za-z_]+)\s*:/g, '$1"$2":');
  return JSON.parse(src);
}

export function bootcampTenant({ now = '2026-12-03T14:05:00.000Z', facts = {} } = {}) {
  const db = { bootcampCourse: [], bootcampStep: [], bootcampProgress: [], bootcampEvidence: [], bootcampSlide: [], bootcampSlideSession: [] };
  const calls = { query: [], mutate: [], device: [] };
  const t = {
    now, db, calls, facts, flows: {}, deviceAnswers: {},
    query(q, v) {
      calls.query.push({ q, v });
      if (/query BootcampFacts/.test(q)) {
        const out = { gateways: edges([]), devices: edges([]), subscriptions: edges([]), flows: edges([]), screens: edges([]), packages: edges([]),
          drivers: edges([]), channels: edges([]), connections: edges([]), mappings: edges([]), designs: edges([]), renders: edges([]), ticks: edges([]),
          ...t.facts };
        const ev = t.db.bootcampEvidence.slice().sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
        out.evidence = edges(ev.filter(r => r.kind !== 'tick'));
        out.ticks = edges(ev.filter(r => r.kind === 'tick'));
        return out;
      }
      const out = {};
      const re = /(\w+): (bootcamp\w+)\(/g;
      let m;
      while ((m = re.exec(q))) {
        const [, alias, model] = m;
        let rows = t.db[model].filter(r => match(r, whereOf(q.slice(m.index), model, v)));
        if (model === 'bootcampEvidence') { rows = rows.slice().sort((a, b) => b.receivedAt.localeCompare(a.receivedAt)); }
        if (model === 'bootcampCourse' || model === 'bootcampStep' || model === 'bootcampSlide') { rows = rows.slice().sort((a, b) => a.number - b.number); }
        out[alias] = edges(rows.map(r => ({ ...r })));
      }
      return out;
    },
    mutate(mu, v) {
      calls.mutate.push({ m: mu, v });
      const m = /(create|update)(Bootcamp\w+)\(/.exec(mu);
      if (!m) { throw new Error('unexpected mutation ' + mu.slice(0, 80)); }
      const model = m[2][0].toLowerCase() + m[2].slice(1);
      const rows = t.db[model];
      const out = (v.p || []).map(x => {
        if (m[1] === 'create') {
          if (rows.some(r => r.id === x.create.id)) { throw new Error(`${model} ${x.create.id} exists`); }
          rows.push(JSON.parse(JSON.stringify(x.create)));
          return { id: x.create.id };
        }
        const r = rows.find(y => y.id === x.where.id);
        if (!r) { throw new Error(`${model} ${x.where.id} missing`); }
        Object.assign(r, JSON.parse(JSON.stringify(x.update)));
        return { id: r.id };
      });
      return { [m[1] + m[2]]: out };
    },
    device(deviceId, functionId, request) {
      calls.device.push({ deviceId, functionId, request });
      const a = t.deviceAnswers[`${deviceId}.${functionId}`] ?? t.deviceAnswers[functionId];
      if (typeof a === 'function') { return a(request, deviceId); }
      return a !== undefined ? a : { error: `no answer for ${deviceId}.${functionId}` };
    }
  };
  return t;
}
