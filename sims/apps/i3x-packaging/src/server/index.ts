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
 * Query parameters and request-body fields are decoded in ../schemas.ts.
 *
 * Core device faults, as an i3X client meets them:
 *   powerOff       port closed          refuse         new connections reset
 *   commLoss/flap  the server answers, every leaf is Bad (its PLC is gone); subscribers get the change
 *   latency        replies delayed      protocolError  500 envelope        notRunning / stop   values freeze
 */
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import zlib from 'node:zlib';
import { coerce, isNumericType } from '@fuuz-sims/sdk';
import type { ClientHandle, Link, SettingsEvent, Sim, StructureEvent, Tag, ValueChange } from '@fuuz-sims/sdk';
import { buildSpace, objectView } from '../i3x/space.ts';
import type { I3xObject, Space } from '../i3x/space.ts';
import { Values } from '../i3x/values.ts';
import { Subscriptions } from '../i3x/subscriptions.ts';
import type { Stream, Update } from '../i3x/subscriptions.ts';
import { decodeQuery, historyWriteOf, idsOf, maxDepthOf, relationshipTypeOf, requiredOf, timeOf, updatesOf, valueWriteOf } from '../schemas.ts';
import type { Body, Decoded } from '../schemas.ts';

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const TITLES: Partial<Record<number, string>> = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 413: 'Payload Too Large', 500: 'Internal Server Error', 501: 'Not Implemented' };
const err = (status: number, detail: unknown, title?: string) => ({ title: title || TITLES[status] || 'Error', status, detail });
class HttpError extends Error {
  status: number;
  constructor(status: number, detail: string) { super(detail); this.status = status; }
}
const ok = (key: string, id: unknown, result: unknown) => ({ success: true, [key]: id, result });
const fail = (key: string, id: unknown, status: number, detail: unknown) => ({ success: false, [key]: id, responseDetail: err(status, detail) });
const bulk = (results: Array<{ success: boolean }>) => ({ success: results.every(r => r.success), results });
/* a field of the request body, or a 400 with the schema's message */
const must = <A>(d: Decoded<A>): A => { if (!d.ok) { throw new HttpError(400, d.error); } return d.value; };
/* x.k of an updates[] item that may be anything (as x?.k) */
const get = (x: unknown, k: string): unknown => (x !== null && typeof x === 'object' ? (x as Record<string, unknown>)[k] : undefined);
const statusOf = (e: unknown): unknown => get(e, 'status');
const messageOf = (e: unknown): unknown => get(e, 'message');
/* a value a numeric tag can hold: finite numbers, also as text or a boolean (the core's rule for a client write) */
const fitsNumber = (t: Tag, value: unknown): boolean => {
  const given = [value].flat();
  return given.length > 0 && given.every(v => (typeof v === 'string' ? v.trim() !== '' : typeof v === 'number' || typeof v === 'boolean'))
    && [coerce(t, value)].flat().every(v => Number.isFinite(Number(v)));
};
/* an SSE client this far behind is dropped: its updates would pile up in memory */
const STREAM_BACKLOG = 4 << 20;

/* a route's answer: a body (200), [status, body], or null when the route has answered itself (SSE) */
type Reply = object | [number, object] | null;
type Handler = (req: IncomingMessage, url: URL, body: Body, res: ServerResponse, client: ClientHandle | undefined) => Reply;

export interface ServerOptions {
  /* the i3X port; default settings.port (8000) */
  port?: number | undefined;
  host?: string | undefined;
  /* I3X_AUTH_TOKEN (overrides settings.authToken); '' = none */
  authToken?: string | undefined;
}
export interface I3xServer {
  readonly port: number;
  readonly space: Space;
  values: Values;
  subs: Subscriptions;
  whenSettled(): Promise<void>;
  close(): Promise<void>;
}

export async function startServer(sim: Sim, opts: ServerOptions = {}): Promise<I3xServer> {
  const settings = () => sim.cfg.settings || {};
  const log = (dir: string, summary: string) => sim.log.add({ dir, summary });
  const host = opts.host || '0.0.0.0';
  const envPort = opts.port;
  let port = envPort ?? Number(settings()['port'] || 8000);
  const token = () => opts.authToken || String(settings()['authToken'] || '');
  /* '' when the API is served at the root */
  const base = () => { const p = String(settings()['basePath'] ?? '/v1').replace(/^\/+|\/+$/g, ''); return p && '/' + p; };

  let space = buildSpace(sim.cfg);
  const getSpace = () => space;
  const values = new Values(sim, getSpace);
  const subs = new Subscriptions({ settings, values, space: getSpace, log: m => log('info', m) });

  /* ── value changes → history + subscriptions ── */
  const ownersOf = (ids: string[]) => { const out = new Set(ids); for (const id of ids) { for (const p of space.owners(id)) { out.add(p); } } return out; };
  const recordAll = (changed: Set<string>) => { for (const id of changed) { const v = values.vqt(id); if (v) { values.record(id, v); } } };
  const onValues = (batch: ValueChange[]) => {
    const leaves: string[] = [];
    for (const c of batch) { const id = space.byTag.get(c.id); if (id) { leaves.push(id); } }
    if (!leaves.length) { return; }
    const changed = ownersOf(leaves);
    recordAll(changed);
    subs.changed(changed);
  };
  const everything = () => new Set([...space.objects.values()].filter(o => o.tagId || o.isComposition).map(o => o.elementId));
  const rebuild = (why: string) => {
    space = buildSpace(sim.cfg);
    values.forget(new Set(space.objects.keys()));
    log('info', `address space rebuilt (${why}): ${space.objects.size} objects, ${space.types.size} types`);
  };
  const onStructure = (e: StructureEvent) => rebuild(e.op === 'reload' ? 'config reload' : `tag ${e.op}: ${e.tag?.id}`);
  const onSettings = () => rebuild('settings');
  sim.on('values', onValues);
  sim.on('structure', onStructure);
  sim.on('settings', onSettings);
  /* seed history with the start values */
  recordAll(everything());

  /* ── HTTP plumbing ── */
  const gzipAsked = (req: IncomingMessage) => /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
  const send = (req: IncomingMessage, res: ServerResponse, status: number, body: unknown) => {
    let payload = Buffer.from(JSON.stringify(body));
    const headers: Record<string, string | number> = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', Vary: 'Accept-Encoding' };
    if (gzipAsked(req)) { payload = zlib.gzipSync(payload); headers['Content-Encoding'] = 'gzip'; }
    headers['Content-Length'] = payload.length;
    res.writeHead(status, headers);
    res.end(payload);
  };
  const readJson = (req: IncomingMessage) => new Promise<Body>((resolve, reject) => {
    const chunks: Buffer[] = []; let n = 0;
    /* over the limit: read on without keeping it, so the client gets the 413 and not a reset */
    req.on('data', (c: Buffer) => { n += c.length; if (n > 1 << 20) { chunks.length = 0; reject(new HttpError(413, 'Request body over 1 MB')); return; } chunks.push(c); });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) { resolve({}); return; }
      let v: unknown;
      try { v = JSON.parse(text); } catch { reject(new HttpError(400, 'Request body is not valid JSON')); return; }
      if (v && typeof v === 'object' && !Array.isArray(v)) { resolve(v as Body); } else { reject(new HttpError(400, 'Request body must be a JSON object')); }
    });
    req.on('error', reject);
  });
  const ids = (body: Body, key: 'elementIds' | 'subscriptionIds' = 'elementIds') => must(idsOf(body, key));
  const depthOf = (body: Body) => must(maxDepthOf(body));
  const needClient = (body: Body) => must(requiredOf(body, 'clientId'));
  const ownedOr404 = (clientId: string, body: Body) => {
    const id = must(requiredOf(body, 'subscriptionId'));
    const sub = subs.owned(clientId, id);
    if (!sub) { throw new HttpError(404, `Subscription not found: ${id}`); }
    sub.lastSeen = Date.now();
    return sub;
  };
  const notFound = (id: unknown) => `Element not found: ${id}`;
  const info = () => {
    const i = sim.cfg.device.identity || {};
    return {
      specVersion: '1.0',
      serverVersion: i['serverVersion'] || sim.app.version,
      serverName: i['serverName'] || sim.cfg.device.name,
      capabilities: { query: { history: true }, update: { current: true, history: settings()['historyWrites'] !== 'off' }, subscribe: { stream: settings()['stream'] !== 'refuse' } }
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
  type Write = [tagId: string, value: unknown, source: string];
  const writePlan = (o: I3xObject, value: unknown, depth = 0): Write[] => {
    const strict = settings()['writeMode'] === 'writable';
    if (o.tagId) {
      const tag = sim.tag(o.tagId);
      if (tag && isNumericType(tag.dataType) && (o.writable || !strict) && !fitsNumber(tag, value)) { throw new HttpError(400, `${o.elementId} takes ${tag.arrayLength ? 'finite numbers' : 'a finite number'}`); }
      if (o.writable) { return [[o.tagId, value, 'client']]; }
      if (strict) { throw new HttpError(403, `Element is read-only: ${o.elementId}`); }
      return [[o.tagId, value, 'i3x-override']];
    }
    if (!o.isComposition) { throw new HttpError(403, `Element has no value to write: ${o.elementId}`); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) { throw new HttpError(400, `${o.elementId} is a composition: the value must be an object of its attributes`); }
    if (depth > 20) { throw new HttpError(400, 'composition too deep'); }
    const byAttr = new Map((o.rel['HasComponent'] || []).map(cid => space.objects.get(cid)).filter((c): c is I3xObject => !!c).map(c => [c.attribute || c.elementId, c] as const));
    const out: Write[] = [];
    for (const [attr, v] of Object.entries(value)) {
      const c = byAttr.get(attr);
      if (!c) { throw new HttpError(400, `${o.elementId} has no attribute ${attr}`); }
      if (strict && !c.writable && JSON.stringify(values.vqt(c.elementId)?.value) === JSON.stringify(v)) { continue; }   /* unchanged read-only part */
      out.push(...writePlan(c, v, depth + 1));
    }
    return out;
  };

  /* ── routes (paths after the base path) ── */
  const routes: Record<string, Handler> = {
    'GET /info': () => ({ success: true, result: info() }),
    'GET /namespaces': () => ({ success: true, result: space.namespaces }),
    'GET /objecttypes': (req, url) => { const ns = decodeQuery(url.searchParams).namespaceUri; return { success: true, result: [...space.types.values()].filter(t => !ns || t.namespaceUri === ns) }; },
    'POST /objecttypes/query': (req, url, body) => bulk(ids(body).map(id => { const t = space.types.get(id); return t ? ok('elementId', id, t) : fail('elementId', id, 404, `Object type not found: ${id}`); })),
    'GET /relationshiptypes': (req, url) => { const ns = decodeQuery(url.searchParams).namespaceUri; return { success: true, result: space.relTypes.filter(t => !ns || t.namespaceUri === ns) }; },
    'POST /relationshiptypes/query': (req, url, body) => bulk(ids(body).map(id => { const t = space.relTypeById.get(id); return t ? ok('elementId', id, t) : fail('elementId', id, 404, `Relationship type not found: ${id}`); })),
    'GET /objects': (req, url) => {
      const q = decodeQuery(url.searchParams);
      const list = [...space.objects.values()].filter(o => (!q.typeElementId || o.typeElementId === q.typeElementId) && (!q.root || !o.parentId));
      return { success: true, result: list.map(o => objectView(space, o, q.includeMetadata)) };
    },
    'POST /objects/list': (req, url, body) => bulk(ids(body).map(id => { const o = space.objects.get(id); return o ? ok('elementId', id, objectView(space, o, body['includeMetadata'] === true)) : fail('elementId', id, 404, notFound(id)); })),
    'POST /objects/related': (req, url, body) => {
      const want = must(relationshipTypeOf(body));
      return bulk(ids(body).map(id => {
        const o = space.objects.get(id);
        if (!o) { return fail('elementId', id, 404, notFound(id)); }
        const out: Array<{ sourceRelationship: string; object: unknown }> = [];
        for (const [rel, targets] of Object.entries(o.rel)) {
          if (want && rel !== want) { continue; }
          for (const t of targets) { const to = space.objects.get(t); if (to) { out.push({ sourceRelationship: rel, object: objectView(space, to, body['includeMetadata'] === true) }); } }
        }
        return ok('elementId', id, out);
      }));
    },
    'POST /objects/value': (req, url, body) => {
      const depth = depthOf(body);
      return bulk(ids(body).map(id => {
        const o = space.objects.get(id);
        if (!o) { return fail('elementId', id, 404, notFound(id)); }
        const r: Record<string, unknown> = { isComposition: o.isComposition, ...values.vqt(id) };
        const c = values.components(id, depth);
        if (c) { r['components'] = c; }
        return ok('elementId', id, r);
      }));
    },
    'PUT /objects/value': (req, url, body) => {
      const updates = must(updatesOf(body));
      return bulk(updates.map(u => {
        const id = get(u, 'elementId');
        const o = typeof id === 'string' ? space.objects.get(id) : null;
        if (!o) { return fail('elementId', id ?? null, 404, notFound(id)); }
        const w = valueWriteOf(u);
        if (!w.ok) { return fail('elementId', id, 400, w.error); }
        let plan: Write[];
        try { plan = writePlan(o, w.value); } catch (e) { return fail('elementId', id, Number(statusOf(e)) || 400, messageOf(e)); }
        try { for (const [tagId, v, source] of plan) { sim.write(tagId, v, source); } } catch (e) { return fail('elementId', id, statusOf(e) === 403 ? 403 : 400, messageOf(e)); }
        log('info', `write ${id} = ${JSON.stringify(w.value)} (${plan.length} value${plan.length === 1 ? '' : 's'})`);
        return ok('elementId', id, null);
      }));
    },
    'POST /objects/history': (req, url, body) => {
      const list = ids(body);
      let lo = must(timeOf(body, 'startTime')), hi = must(timeOf(body, 'endTime'));
      if (lo > hi) { [lo, hi] = [hi, lo]; }
      const depth = depthOf(body);
      return bulk(list.map(id => {
        const o = space.objects.get(id);
        if (!o) { return fail('elementId', id, 404, notFound(id)); }
        const r: Record<string, unknown> = { isComposition: o.isComposition, values: values.range(id, lo, hi) };
        /* components in history are not defined by the spec (issues/history-components-shape-undefined.md); shape of the demo */
        const c = values.components(id, depth, cid => ({ values: values.range(cid, lo, hi) }));
        if (c) { r['components'] = c; }
        return ok('elementId', id, r);
      }));
    },
    /* writes into this server's own (in-memory) history: create or replace the record at that timestamp */
    'PUT /objects/history': (req, url, body) => {
      if (settings()['historyWrites'] === 'off') { throw new HttpError(501, 'Operation not implemented'); }
      const updates = must(updatesOf(body));
      return bulk(updates.map(u => {
        const id = get(u, 'elementId');
        const o = typeof id === 'string' ? space.objects.get(id) : null;
        if (!o) { return fail('elementId', id ?? null, 404, notFound(id)); }
        const w = historyWriteOf(get(u, 'value'));
        if (!w.ok) { return fail('elementId', id, 400, w.error); }
        if (!o.tagId && !o.isComposition) { return fail('elementId', id, 403, `Element has no value history: ${id}`); }
        if (Date.parse(w.value.timestamp) > Date.now() + 60000) { return fail('elementId', id, 400, 'timestamp is in the future'); }
        if (!values.put(o.elementId, w.value)) { return fail('elementId', id, 400, 'timestamp is older than the history this server keeps'); }
        log('info', `history write ${id} @ ${w.value.timestamp}`);
        return ok('elementId', id, null);
      }));
    },

    'POST /subscriptions': (req, url, body) => {
      const clientId = needClient(body);
      const s = subs.create(clientId, typeof body['displayName'] === 'string' ? body['displayName'] : null);
      return { success: true, result: { clientId, subscriptionId: s.subscriptionId, displayName: s.displayName } };
    },
    'POST /subscriptions/list': (req, url, body) => { const clientId = needClient(body); return bulk(ids(body, 'subscriptionIds').map(id => { const s = subs.owned(clientId, id); return s ? ok('subscriptionId', id, subs.view(s)) : fail('subscriptionId', id, 404, `Subscription not found: ${id}`); })); },
    'POST /subscriptions/delete': (req, url, body) => { const clientId = needClient(body); return bulk(ids(body, 'subscriptionIds').map(id => { const s = subs.owned(clientId, id); if (!s) { return fail('subscriptionId', id, 404, `Subscription not found: ${id}`); } subs.delete(s); return ok('subscriptionId', id, null); })); },
    'POST /subscriptions/register': (req, url, body) => {
      const sub = ownedOr404(needClient(body), body); const depth = depthOf(body);
      return bulk(ids(body).map(id => { if (!space.objects.has(id)) { return fail('elementId', id, 404, notFound(id)); } subs.register(sub, id, depth); return ok('elementId', id, null); }));
    },
    'POST /subscriptions/unregister': (req, url, body) => {
      const sub = ownedOr404(needClient(body), body);
      return bulk(ids(body).map(id => (subs.unregister(sub, id) ? ok('elementId', id, null) : fail('elementId', id, 404, `Element not registered: ${id}`))));
    },
    'POST /subscriptions/sync': (req, url, body) => {
      const sub = ownedOr404(needClient(body), body);
      const r = subs.sync(sub, body['lastSequenceNumber']);
      if (r.status === 400) { throw new HttpError(400, r.detail); }
      if (r.status === 206) { return [206, { success: true, result: r.batches, responseDetail: err(206, `${r.dropped} updates dropped (queue limit ${subs.limit()})`, 'Updates dropped due to queue overflow') }]; }
      return { success: true, result: r.batches };
    },
    'POST /subscriptions/stream': (req, url, body, res, client) => {
      const sub = ownedOr404(needClient(body), body);
      if (settings()['stream'] === 'refuse') { throw new HttpError(501, 'Streaming is not supported by this server; use /subscriptions/sync'); }
      const gzip = gzipAsked(req);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'Access-Control-Allow-Origin': '*', ...(gzip ? { 'Content-Encoding': 'gzip' } : {}) });
      res.flushHeaders();   /* send the headers now: the first event may be a while */
      const out = gzip ? zlib.createGzip() : null;
      if (out) { out.pipe(res); }
      const write = (s: string) => {
        if (res.writableLength + (out ? out.writableLength + out.readableLength : 0) > STREAM_BACKLOG) { log('error', `stream of subscription ${sub.subscriptionId} closed: the client does not read it`); res.destroy(); return; }
        if (out) { out.write(s); out.flush(zlib.constants.Z_SYNC_FLUSH); } else { res.write(s); }
      };
      let closed = false;
      const closers: Array<() => void> = [];
      const keepAlive = setInterval(() => write(': keep-alive\n\n'), 15000);
      const stream: Stream = {
        send: (updates: Update[]) => { if (!closed) { write(`data: ${JSON.stringify(updates)}\n\n`); } },
        close: () => { if (closed) { return; } closed = true; clearInterval(keepAlive); if (out) { out.end(); } else { res.end(); } closers.forEach(f => f()); },
        onClose: f => { closers.push(f); }
      };
      res.on('close', () => { if (!closed) { closed = true; clearInterval(keepAlive); closers.forEach(f => f()); } client?.update({ info: { stream: null } }); });
      client?.update({ info: { stream: sub.subscriptionId, clientId: sub.clientId } });
      subs.attachStream(sub, stream);
      log('info', `stream opened for subscription ${sub.subscriptionId}`);
      return null;   /* the response stays open */
    }
  };

  const conns = new Map<Socket, ClientHandle>();   /* socket -> client handle */
  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const client = conns.get(req.socket);
    client?.request();
    const t0 = Date.now();
    let url: URL;   /* a malformed request line answers 400 and must not end the process */
    try { url = new URL(req.url || '', 'http://x'); } catch { res.writeHead(400, { 'content-type': 'text/plain' }); res.end('bad request'); return; }
    if (sim.log.on) { sim.log.add({ dir: 'in', client: client?.id, summary: `${req.method} ${url.pathname}${url.search}` }); }
    res.on('finish', () => { if (sim.log.on) { sim.log.add({ dir: res.statusCode >= 400 ? 'error' : 'out', client: client?.id, summary: `${res.statusCode} ${req.method} ${url.pathname} (${Date.now() - t0} ms)` }); } });
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Accept, Authorization, Accept-Encoding', 'Access-Control-Max-Age': '600' });
      res.end();
      return;
    }
    const l = sim.link();
    if (l.latencyMs) { await sleep(l.latencyMs); }
    if (!sim.link().powered || req.socket.destroyed) { req.socket.destroy(); return; }
    const b = base();
    const route = url.pathname === b || url.pathname.startsWith(b + '/') ? `${req.method} ${url.pathname.slice(b.length) || '/'}`.replace(/\/+$/, '') : null;
    try {
      /* the root answers with where the API is: HTTP clients (the Fuuz HTTP Client driver's status check) GET the base URL */
      if (url.pathname === '/' && (req.method === 'GET' || req.method === 'HEAD')) { send(req, res, 200, { service: 'i3X', api: b || '/', info: b + '/info' }); return; }
      if (!route) { throw new HttpError(404, `Unknown path ${url.pathname}: endpoints are under ${b}`); }
      const fn = Object.hasOwn(routes, route) ? routes[route] : undefined;
      if (!fn) { throw new HttpError(404, `No such endpoint: ${route}`); }
      if (route !== 'GET /info' && token() && String(req.headers.authorization || '') !== `Bearer ${token()}`) { throw new HttpError(401, 'Missing or invalid bearer token'); }
      if (l.error) { client?.error('injected protocol error'); throw new HttpError(500, 'Internal server error (injected fault)'); }
      const body = req.method === 'GET' ? {} : await readJson(req);
      if (body['clientId'] && client) { client.update({ info: { clientId: body['clientId'] } }); }
      const out = await fn(req, url, body, res, client);
      if (out === null) { return; }
      if (Array.isArray(out)) { send(req, res, out[0], out[1]); return; }
      send(req, res, 200, out);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500 && !(e instanceof HttpError)) { log('error', 'handler error: ' + String(get(e, 'stack'))); }
      if (!res.headersSent) { send(req, res, status, { success: false, responseDetail: err(status, messageOf(e)) }); }
    }
  };

  let server: http.Server | null = null;
  const listen = () => new Promise<void>((res, rej) => {
    const s = http.createServer(handler);
    server = s;
    s.keepAliveTimeout = 5000;
    s.on('connection', (sock: Socket) => {
      if (!sim.link().powered || sim.faults.device('refuse')) { sock.destroy(); return; }
      const c = sim.clients.add({ protocol: 'i3X HTTP', remote: `${sock.remoteAddress}:${sock.remotePort}`, kick: () => sock.destroy() });
      conns.set(sock, c);
      sock.on('close', () => { conns.delete(sock); c.close(); });
    });
    s.once('error', e => { server = null; rej(e); });
    s.listen(port, host, () => { port = (s.address() as AddressInfo).port; res(); });
  });
  const unlisten = () => new Promise<void>(res => {
    if (!server) { res(); return; }
    const s = server; server = null;
    for (const sock of conns.keys()) { sock.destroy(); }
    s.close(() => res());
    s.closeAllConnections();
  });

  /* power: port closed while off; source loss: every leaf goes Bad and subscribers hear about it */
  let powering: Promise<void> = Promise.resolve();
  let wasUp = sim.link().up;
  /* a port taken while the power was off is tried again until it is free */
  let retry: NodeJS.Timeout | undefined;
  const tryAgain = (e: unknown) => {
    log('error', `cannot listen on ${port}: ${messageOf(e)}; trying again`);
    clearTimeout(retry);
    retry = setTimeout(onPower, 2000);
  };
  const onPower = () => {
    clearTimeout(retry);
    powering = powering.then(async () => {
      const { powered } = sim.link();
      if (!powered && server) { await unlisten(); log('info', 'power off: i3X port closed'); }
      else if (powered && !server) { await listen(); log('info', `power on: i3X listening on ${port}`); }
    }).catch(tryAgain);
  };
  const onLink = (l: Link) => {
    if (l.up !== wasUp) {
      wasUp = l.up;
      const all = everything();
      recordAll(all);
      subs.changed(all);
      log('info', l.up ? 'source link restored: values Good again' : 'source link lost: every value Bad');
    }
    onPower();
  };
  sim.on('link', onLink);
  const onPort = (e: SettingsEvent) => {
    const np = Number(e.settings['port'] || 8000);
    if (envPort === undefined && np !== port) {
      powering = powering.then(async () => {
        if (!server) { port = np; return; }   /* used at power on, or by the next try */
        const old = port;
        await unlisten();
        port = np;
        try { await listen(); log('info', 'i3X port moved to ' + port); } catch (e) {
          log('error', `cannot listen on port ${np} (${messageOf(e)}); staying on ${old}`);
          port = old;
          await listen();
        }
      }).catch(tryAgain);
    }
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
      clearTimeout(retry); await powering; clearTimeout(retry);
      await unlisten();
    }
  };
}
