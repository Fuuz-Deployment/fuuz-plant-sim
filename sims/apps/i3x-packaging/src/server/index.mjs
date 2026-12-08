/*
 * The i3X 1.0 REST server (CESMII i3X, tag 1.0.0, spec/IMPLEMENTATION_GUIDE.md). JSON over HTTP under
 * settings.basePath (default /v1) on the protocol port (default 8000).
 *
 *   GET  /info                     no auth; specVersion 1.0, capabilities
 *   GET  /namespaces               GET /objecttypes[?namespaceUri]     POST /objecttypes/query
 *   GET  /relationshiptypes[?namespaceUri]                             POST /relationshiptypes/query
 *   GET  /objects[?typeElementId&includeMetadata&root]                 POST /objects/list | /objects/related
 *   POST /objects/value            PUT /objects/value (settings.writeMode)  POST /objects/history   PUT /objects/history (into its own history)
 *   POST /subscriptions | /list | /delete | /register | /unregister | /sync | /stream (SSE)
 *
 * Envelopes: { success, result } · { success:false, responseDetail:{ title, status, detail } } ·
 * bulk { success, results:[{ success, elementId|subscriptionId, result|responseDetail }] } (same order and
 * length as the request; HTTP 200 even when items fail). gzip when the client sends Accept-Encoding: gzip.
 * Optional bearer token (settings.authToken / I3X_AUTH_TOKEN) on everything but /info. Open CORS.
 *
 * Core device faults, as an i3X client meets them:
 *   powerOff       port closed          refuse         new connections reset
 *   commLoss/flap  the server answers, every leaf is Bad (its PLC is gone); subscribers get the change
 *   latency        replies delayed      protocolError  500 envelope        notRunning / stop   values freeze
 */
import http from 'node:http';
import zlib from 'node:zlib';
import { buildSpace, objectView } from '../i3x/space.mjs';
import { Values } from '../i3x/values.mjs';
import { Subscriptions } from '../i3x/subscriptions.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const TITLES = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 413: 'Payload Too Large', 500: 'Internal Server Error', 501: 'Not Implemented' };
const err = (status, detail, title) => ({ title: title || TITLES[status] || 'Error', status, detail });
class HttpError extends Error { constructor(status, detail) { super(detail); this.status = status; } }
const ok = (key, id, result) => ({ success: true, [key]: id, result });
const fail = (key, id, status, detail) => ({ success: false, [key]: id, responseDetail: err(status, detail) });
const bulk = results => ({ success: results.every(r => r.success), results });

export async function startServer(sim, opts = {}) {
  const settings = () => sim.cfg.settings || {};
  const log = (dir, summary) => sim.log.add({ dir, summary });
  const host = opts.host || '0.0.0.0';
  const envPort = opts.port;
  let port = envPort ?? +(settings().port || 8000);
  const token = () => opts.env?.I3X_AUTH_TOKEN || process.env.I3X_AUTH_TOKEN || settings().authToken || '';
  const base = () => '/' + String(settings().basePath ?? '/v1').replace(/^\/+|\/+$/g, '');

  let space = buildSpace(sim.cfg);
  const getSpace = () => space;
  const values = new Values(sim, getSpace);
  const subs = new Subscriptions({ settings, values, space: getSpace, log: m => log('info', m) });

  /* ── value changes → history + subscriptions ── */
  const ownersOf = ids => { const out = new Set(ids); for (const id of ids) { for (const p of space.owners(id)) { out.add(p); } } return out; };
  const recordAll = changed => { for (const id of changed) { const v = values.vqt(id); if (v) { values.record(id, v); } } };
  const onValues = batch => {
    const leaves = [];
    for (const c of batch) { const id = space.byTag.get(c.id); if (id) { leaves.push(id); } }
    if (!leaves.length) { return; }
    const changed = ownersOf(leaves);
    recordAll(changed);
    subs.changed(changed);
  };
  const everything = () => new Set([...space.objects.values()].filter(o => o.tagId || o.isComposition).map(o => o.elementId));
  const rebuild = why => {
    space = buildSpace(sim.cfg);
    values.forget(new Set(space.objects.keys()));
    log('info', `address space rebuilt (${why}): ${space.objects.size} objects, ${space.types.size} types`);
  };
  const onStructure = e => rebuild(e.op === 'reload' ? 'config reload' : `tag ${e.op}: ${e.tag?.id}`);
  const onSettings = () => rebuild('settings');
  sim.on('values', onValues);
  sim.on('structure', onStructure);
  sim.on('settings', onSettings);
  /* seed history with the start values */
  recordAll(everything());

  /* ── HTTP plumbing ── */
  const send = (req, res, status, body) => {
    let payload = Buffer.from(JSON.stringify(body));
    const headers = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', Vary: 'Accept-Encoding' };
    if (/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) { payload = zlib.gzipSync(payload); headers['Content-Encoding'] = 'gzip'; }
    headers['Content-Length'] = payload.length;
    res.writeHead(status, headers);
    res.end(payload);
  };
  const readJson = req => new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > 1 << 20) { reject(new HttpError(413, 'Request body over 1 MB')); req.destroy(); return; } chunks.push(c); });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) { return resolve({}); }
      try { const v = JSON.parse(text); resolve(v && typeof v === 'object' && !Array.isArray(v) ? v : Promise.reject(new HttpError(400, 'Request body must be a JSON object'))); } catch { reject(new HttpError(400, 'Request body is not valid JSON')); }
    });
    req.on('error', reject);
  });
  const ids = (body, key = 'elementIds') => {
    const v = body[key];
    if (!Array.isArray(v) || !v.every(x => typeof x === 'string')) { throw new HttpError(400, `${key}: array of strings required`); }
    return v;
  };
  const depthOf = body => {
    const d = body.maxDepth === undefined || body.maxDepth === null ? 1 : body.maxDepth;
    if (!Number.isInteger(d) || d < 0) { throw new HttpError(400, 'maxDepth must be an integer >= 0 (0 = infinite)'); }
    return d;
  };
  const time = (body, k) => {
    const v = body[k];
    const ms = typeof v === 'string' ? Date.parse(v) : NaN;
    if (Number.isNaN(ms)) { throw new HttpError(400, `${k}: RFC 3339 timestamp required`); }
    return ms;
  };
  const needClient = body => { if (typeof body.clientId !== 'string' || !body.clientId) { throw new HttpError(400, 'clientId: Field required'); } return body.clientId; };
  const ownedOr404 = body => {
    if (typeof body.subscriptionId !== 'string' || !body.subscriptionId) { throw new HttpError(400, 'subscriptionId: Field required'); }
    const sub = subs.owned(body.clientId, body.subscriptionId);
    if (!sub) { throw new HttpError(404, `Subscription not found: ${body.subscriptionId}`); }
    sub.lastSeen = Date.now();
    return sub;
  };
  const notFound = id => `Element not found: ${id}`;
  const flag = (url, k) => url.searchParams.get(k) === 'true';
  const info = () => {
    const i = sim.cfg.device.identity || {};
    return {
      specVersion: '1.0',
      serverVersion: i.serverVersion || sim.app.version,
      serverName: i.serverName || sim.cfg.device.name,
      capabilities: { query: { history: true }, update: { current: true, history: settings().historyWrites !== 'off' }, subscribe: { stream: settings().stream !== 'refuse' } }
    };
  };

  /*
   * PUT /objects/value is a full-value replace. settings.writeMode:
   *   'override' (default)  any leaf takes the value as a manual override: a writable tag (a set point) keeps it,
   *                         a simulated one carries on from it at its next update. A composition's value is split
   *                         into its components by attribute, recursively.
   *   'writable'            only writable leaves (and compositions whose changed parts are all writable); else 403.
   * The value is checked against the attributes first, so a bad write changes nothing.
   */
  const writePlan = (o, value, depth = 0) => {
    const strict = settings().writeMode === 'writable';
    if (o.tagId) {
      if (o.writable) { return [[o.tagId, value, 'client']]; }
      if (strict) { throw new HttpError(403, `Element is read-only: ${o.elementId}`); }
      return [[o.tagId, value, 'i3x-override']];
    }
    if (!o.isComposition) { throw new HttpError(403, `Element has no value to write: ${o.elementId}`); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) { throw new HttpError(400, `${o.elementId} is a composition: the value must be an object of its attributes`); }
    if (depth > 20) { throw new HttpError(400, 'composition too deep'); }
    const byAttr = new Map((o.rel.HasComponent || []).map(cid => space.objects.get(cid)).filter(Boolean).map(c => [c.attribute || c.elementId, c]));
    const out = [];
    for (const [attr, v] of Object.entries(value)) {
      const c = byAttr.get(attr);
      if (!c) { throw new HttpError(400, `${o.elementId} has no attribute ${attr}`); }
      if (strict && !c.writable && JSON.stringify(values.vqt(c.elementId)?.value) === JSON.stringify(v)) { continue; }   /* unchanged read-only part */
      out.push(...writePlan(c, v, depth + 1));
    }
    return out;
  };

  /* ── routes (paths after the base path) ── */
  const routes = {
    'GET /info': () => ({ success: true, result: info() }),
    'GET /namespaces': () => ({ success: true, result: space.namespaces }),
    'GET /objecttypes': (req, url) => { const ns = url.searchParams.get('namespaceUri'); return { success: true, result: [...space.types.values()].filter(t => !ns || t.namespaceUri === ns) }; },
    'POST /objecttypes/query': (req, url, body) => bulk(ids(body).map(id => (space.types.has(id) ? ok('elementId', id, space.types.get(id)) : fail('elementId', id, 404, `Object type not found: ${id}`)))),
    'GET /relationshiptypes': (req, url) => { const ns = url.searchParams.get('namespaceUri'); return { success: true, result: space.relTypes.filter(t => !ns || t.namespaceUri === ns) }; },
    'POST /relationshiptypes/query': (req, url, body) => bulk(ids(body).map(id => (space.relTypeById.has(id) ? ok('elementId', id, space.relTypeById.get(id)) : fail('elementId', id, 404, `Relationship type not found: ${id}`)))),
    'GET /objects': (req, url) => {
      const type = url.searchParams.get('typeElementId');
      const root = flag(url, 'root');
      const list = [...space.objects.values()].filter(o => (!type || o.typeElementId === type) && (!root || !o.parentId));
      return { success: true, result: list.map(o => objectView(space, o, flag(url, 'includeMetadata'))) };
    },
    'POST /objects/list': (req, url, body) => bulk(ids(body).map(id => { const o = space.objects.get(id); return o ? ok('elementId', id, objectView(space, o, body.includeMetadata === true)) : fail('elementId', id, 404, notFound(id)); })),
    'POST /objects/related': (req, url, body) => {
      const want = body.relationshipType ?? null;
      if (want !== null && typeof want !== 'string') { throw new HttpError(400, 'relationshipType must be a string or null'); }
      return bulk(ids(body).map(id => {
        const o = space.objects.get(id);
        if (!o) { return fail('elementId', id, 404, notFound(id)); }
        const out = [];
        for (const [rel, targets] of Object.entries(o.rel)) {
          if (want && rel !== want) { continue; }
          for (const t of targets) { const to = space.objects.get(t); if (to) { out.push({ sourceRelationship: rel, object: objectView(space, to, body.includeMetadata === true) }); } }
        }
        return ok('elementId', id, out);
      }));
    },
    'POST /objects/value': (req, url, body) => {
      const depth = depthOf(body);
      return bulk(ids(body).map(id => {
        const o = space.objects.get(id);
        if (!o) { return fail('elementId', id, 404, notFound(id)); }
        const r = { isComposition: o.isComposition, ...values.vqt(id) };
        const c = values.components(id, depth);
        if (c) { r.components = c; }
        return ok('elementId', id, r);
      }));
    },
    'PUT /objects/value': (req, url, body) => {
      if (!Array.isArray(body.updates)) { throw new HttpError(400, 'updates: array required'); }
      return bulk(body.updates.map(u => {
        const id = u?.elementId;
        const o = typeof id === 'string' ? space.objects.get(id) : null;
        if (!o) { return fail('elementId', id ?? null, 404, notFound(id)); }
        if (!u.value || typeof u.value !== 'object' || !('value' in u.value)) { return fail('elementId', id, 400, 'updates[].value.value is required'); }
        let plan;
        try { plan = writePlan(o, u.value.value); } catch (e) { return fail('elementId', id, e.status || 400, e.message); }
        try { for (const [tagId, v, source] of plan) { sim.write(tagId, v, source); } } catch (e) { return fail('elementId', id, e.status === 403 ? 403 : 400, e.message); }
        log('info', `write ${id} = ${JSON.stringify(u.value.value)} (${plan.length} value${plan.length === 1 ? '' : 's'})`);
        return ok('elementId', id, null);
      }));
    },
    'POST /objects/history': (req, url, body) => {
      const list = ids(body);
      let lo = time(body, 'startTime'), hi = time(body, 'endTime');
      if (lo > hi) { [lo, hi] = [hi, lo]; }
      const depth = depthOf(body);
      return bulk(list.map(id => {
        const o = space.objects.get(id);
        if (!o) { return fail('elementId', id, 404, notFound(id)); }
        const r = { isComposition: o.isComposition, values: values.range(id, lo, hi) };
        /* components in history are not defined by the spec (issues/history-components-shape-undefined.md); shape of the demo */
        const c = values.components(id, depth, cid => ({ values: values.range(cid, lo, hi) }));
        if (c) { r.components = c; }
        return ok('elementId', id, r);
      }));
    },
    /* writes into this server's own (in-memory) history: create or replace the record at that timestamp */
    'PUT /objects/history': (req, url, body) => {
      if (settings().historyWrites === 'off') { throw new HttpError(501, 'Operation not implemented'); }
      if (!Array.isArray(body.updates)) { throw new HttpError(400, 'updates: array required'); }
      return bulk(body.updates.map(u => {
        const id = u?.elementId;
        const o = typeof id === 'string' ? space.objects.get(id) : null;
        if (!o) { return fail('elementId', id ?? null, 404, notFound(id)); }
        const v = u.value;
        if (!v || typeof v !== 'object' || !('value' in v) || typeof v.quality !== 'string' || typeof v.timestamp !== 'string') { return fail('elementId', id, 400, 'updates[].value needs value, quality and timestamp'); }
        if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(v.timestamp) || Number.isNaN(Date.parse(v.timestamp))) { return fail('elementId', id, 400, 'timestamp must be RFC 3339 UTC (…Z)'); }
        if (!['Good', 'GoodNoData', 'Bad', 'Uncertain'].includes(v.quality)) { return fail('elementId', id, 400, 'quality must be Good, GoodNoData, Bad or Uncertain'); }
        if ((v.value === null) !== ['Bad', 'GoodNoData'].includes(v.quality)) { return fail('elementId', id, 400, 'null values go with Bad / GoodNoData, and only those'); }
        if (!o.tagId && !o.isComposition) { return fail('elementId', id, 403, `Element has no value history: ${id}`); }
        values.put(id, { value: v.value, quality: v.quality, timestamp: v.timestamp });
        log('info', `history write ${id} @ ${v.timestamp}`);
        return ok('elementId', id, null);
      }));
    },

    'POST /subscriptions': (req, url, body) => {
      const clientId = needClient(body);
      const s = subs.create(clientId, typeof body.displayName === 'string' ? body.displayName : null);
      return { success: true, result: { clientId, subscriptionId: s.subscriptionId, displayName: s.displayName } };
    },
    'POST /subscriptions/list': (req, url, body) => { needClient(body); return bulk(ids(body, 'subscriptionIds').map(id => { const s = subs.owned(body.clientId, id); return s ? ok('subscriptionId', id, subs.view(s)) : fail('subscriptionId', id, 404, `Subscription not found: ${id}`); })); },
    'POST /subscriptions/delete': (req, url, body) => { needClient(body); return bulk(ids(body, 'subscriptionIds').map(id => { const s = subs.owned(body.clientId, id); if (!s) { return fail('subscriptionId', id, 404, `Subscription not found: ${id}`); } subs.delete(s); return ok('subscriptionId', id, null); })); },
    'POST /subscriptions/register': (req, url, body) => {
      needClient(body); const sub = ownedOr404(body); const depth = depthOf(body);
      return bulk(ids(body).map(id => { if (!space.objects.has(id)) { return fail('elementId', id, 404, notFound(id)); } subs.register(sub, id, depth); return ok('elementId', id, null); }));
    },
    'POST /subscriptions/unregister': (req, url, body) => {
      needClient(body); const sub = ownedOr404(body);
      return bulk(ids(body).map(id => (subs.unregister(sub, id) ? ok('elementId', id, null) : fail('elementId', id, 404, `Element not registered: ${id}`))));
    },
    'POST /subscriptions/sync': (req, url, body) => {
      needClient(body); const sub = ownedOr404(body);
      const r = subs.sync(sub, body.lastSequenceNumber);
      if (r.status === 400) { throw new HttpError(400, r.detail); }
      if (r.status === 206) { return [206, { success: true, result: r.batches, responseDetail: err(206, `${r.dropped} updates dropped (queue limit ${subs.limit()})`, 'Updates dropped due to queue overflow') }]; }
      return { success: true, result: r.batches };
    },
    'POST /subscriptions/stream': (req, url, body, res, client) => {
      needClient(body); const sub = ownedOr404(body);
      if (settings().stream === 'refuse') { throw new HttpError(501, 'Streaming is not supported by this server; use /subscriptions/sync'); }
      const gzip = /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'Access-Control-Allow-Origin': '*', ...(gzip ? { 'Content-Encoding': 'gzip' } : {}) });
      res.flushHeaders();   /* send the headers now: the first event may be a while */
      const out = gzip ? zlib.createGzip() : null;
      if (out) { out.pipe(res); }
      const write = s => { if (out) { out.write(s); out.flush(zlib.constants.Z_SYNC_FLUSH); } else { res.write(s); } };
      let closed = false;
      const closers = [];
      const keepAlive = setInterval(() => write(': keep-alive\n\n'), 15000);
      const stream = {
        send: updates => { if (!closed) { write(`data: ${JSON.stringify(updates)}\n\n`); } },
        close: () => { if (closed) { return; } closed = true; clearInterval(keepAlive); if (out) { out.end(); } else { res.end(); } closers.forEach(f => f()); },
        onClose: f => closers.push(f)
      };
      res.on('close', () => { if (!closed) { closed = true; clearInterval(keepAlive); closers.forEach(f => f()); } client?.update({ info: { stream: null } }); });
      client?.update({ info: { stream: sub.subscriptionId, clientId: sub.clientId } });
      subs.attachStream(sub, stream);
      log('info', `stream opened for subscription ${sub.subscriptionId}`);
      return null;   /* the response stays open */
    }
  };

  const conns = new Map();   /* socket -> client handle */
  const handler = async (req, res) => {
    const client = conns.get(req.socket);
    client?.request();
    const t0 = Date.now();
    let url;   /* a malformed request line answers 400 and must not end the process */
    try { url = new URL(req.url, 'http://x'); } catch { res.writeHead(400, { 'content-type': 'text/plain' }); return res.end('bad request'); }
    if (sim.log.on) { sim.log.add({ dir: 'in', client: client?.id, summary: `${req.method} ${url.pathname}${url.search}` }); }
    res.on('finish', () => { if (sim.log.on) { sim.log.add({ dir: res.statusCode >= 400 ? 'error' : 'out', client: client?.id, summary: `${res.statusCode} ${req.method} ${url.pathname} (${Date.now() - t0} ms)` }); } });
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Accept, Authorization, Accept-Encoding', 'Access-Control-Max-Age': '600' });
      return res.end();
    }
    const l = sim.link();
    if (l.latencyMs) { await sleep(l.latencyMs); }
    if (!sim.link().powered || req.socket.destroyed) { req.socket.destroy(); return; }
    const b = base();
    const route = url.pathname === b || url.pathname.startsWith(b + '/') ? `${req.method} ${url.pathname.slice(b.length) || '/'}`.replace(/\/+$/, '') : null;
    try {
      /* the root answers with where the API is: HTTP clients (the Fuuz HTTP Client driver's status check) GET the base URL */
      if (!route && url.pathname === '/' && (req.method === 'GET' || req.method === 'HEAD')) { return send(req, res, 200, { service: 'i3X', api: b, info: b + '/info' }); }
      if (!route) { throw new HttpError(404, `Unknown path ${url.pathname}: endpoints are under ${b}`); }
      const fn = routes[route];
      if (!fn) { throw new HttpError(404, `No such endpoint: ${route}`); }
      if (route !== 'GET /info' && token() && String(req.headers.authorization || '') !== `Bearer ${token()}`) { throw new HttpError(401, 'Missing or invalid bearer token'); }
      if (l.error) { client?.error('injected protocol error'); throw new HttpError(500, 'Internal server error (injected fault)'); }
      const body = req.method === 'GET' ? {} : await readJson(req);
      if (body.clientId && client) { client.update({ info: { clientId: body.clientId } }); }
      const out = await fn(req, url, body, res, client);
      if (out === null) { return; }
      if (Array.isArray(out)) { return send(req, res, out[0], out[1]); }
      send(req, res, 200, out);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500 && !(e instanceof HttpError)) { log('error', 'handler error: ' + e.stack); }
      if (!res.headersSent) { send(req, res, status, { success: false, responseDetail: err(status, e.message) }); }
    }
  };

  let server = null;
  const listen = () => new Promise((res, rej) => {
    server = http.createServer(handler);
    server.keepAliveTimeout = 5000;
    server.on('connection', sock => {
      if (!sim.link().powered || sim.faults.device('refuse')) { sock.destroy(); return; }
      const c = sim.clients.add({ protocol: 'i3X HTTP', remote: `${sock.remoteAddress}:${sock.remotePort}`, kick: () => sock.destroy() });
      conns.set(sock, c);
      sock.on('close', () => { conns.delete(sock); c.close(); });
    });
    server.once('error', rej);
    server.listen(port, host, () => { port = server.address().port; res(); });
  });
  const unlisten = () => new Promise(res => {
    if (!server) { return res(); }
    const s = server; server = null;
    for (const sock of conns.keys()) { sock.destroy(); }
    s.close(() => res());
    s.closeAllConnections?.();
  });

  /* power: port closed while off; source loss: every leaf goes Bad and subscribers hear about it */
  let powering = Promise.resolve();
  let wasUp = sim.link().up;
  const onLink = l => {
    if (l.up !== wasUp) {
      wasUp = l.up;
      const all = everything();
      recordAll(all);
      subs.changed(all);
      log('info', l.up ? 'source link restored: values Good again' : 'source link lost: every value Bad');
    }
    powering = powering.then(async () => {
      if (!l.powered && server) { await unlisten(); log('info', 'power off: i3X port closed'); }
      else if (l.powered && !server) { await listen(); log('info', `power on: i3X listening on ${port}`); }
    }).catch(e => log('error', 'power change failed: ' + e.message));
  };
  sim.on('link', onLink);
  const onPort = e => {
    const np = +(e.settings.port || 8000);
    if (envPort === undefined && np !== port && server) { powering = powering.then(async () => { await unlisten(); port = np; await listen(); log('info', 'i3X port moved to ' + port); }); }
  };
  sim.on('settings', onPort);

  if (sim.link().powered) { await listen(); }
  log('info', `i3X 1.0 server on http://${host === '0.0.0.0' ? 'localhost' : host}:${port}${base()}`);
  console.log(`[${sim.app.id}] i3X 1.0 server on http://${host === '0.0.0.0' ? 'localhost' : host}:${port}${base()} (${space.objects.size} objects)`);

  return {
    get port() { return port; },
    get space() { return space; },
    values, subs,
    whenSettled: () => powering,
    close: async () => {
      sim.off('values', onValues); sim.off('structure', onStructure); sim.off('settings', onSettings); sim.off('link', onLink); sim.off('settings', onPort);
      subs.close();
      await unlisten();
    }
  };
}
