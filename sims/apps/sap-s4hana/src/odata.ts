/*
 * odata.ts: a small OData V2 engine for the simulator's services, driven by service/schema.json and the set
 * handlers in services.ts.
 *
 *   GET   service document, $metadata, entity sets, entities by key, navigation, properties ($value), $count
 *         $filter $select $expand (nested, a/b) $orderby $top $skip $inlinecount=allpages $format=json
 *   POST  create (deep insert through navigation properties), function imports (m:HttpMethod POST)
 *   PATCH / MERGE / PUT    update, If-Match required (428 without, 412 on a stale ETag)
 *   DELETE where a set allows it; POST with X-HTTP-Method: MERGE | PATCH | PUT | DELETE tunnels the change
 *   $batch multipart/mixed with change sets (all or nothing), answered 202
 *
 * Answers are V2 JSON: { d: … } / { d: { results, __count } }, __metadata { id, uri, type, etag }, navigation
 * __deferred, decimals as strings, dates /Date(ms)/. Errors are SAP Gateway's error JSON. Warnings of a successful
 * write come back in the sap-message header.
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { ODataError, errorBody, toJson, fromJson } from './edm.ts';
import type { Detail } from './edm.ts';
import { compileFilter, parseKey, keyEquals } from './filter.ts';
import { etagOf } from './world.ts';
import type { Row, World } from './world.ts';
import { decodeBodyEnvelope, decodeFormat, decodePaging } from './schemas.ts';

export const ODATA_ROOT = '/sap/opu/odata/sap/';
const STATUS_TEXT: Record<number, string> = { 200: 'OK', 201: 'Created', 202: 'Accepted', 204: 'No Content', 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 405: 'Method Not Allowed', 412: 'Precondition Failed', 428: 'Precondition Required', 500: 'Internal Server Error', 501: 'Not Implemented' };

/* service/schema.json (tools/make-metadata.mjs; schemas.ts decodes it) */
export interface PropDef { readonly name: string; readonly type: string; readonly maxLength?: number | undefined; readonly nullable?: boolean | undefined }
export interface NavDef { readonly name: string; readonly target: string; readonly many: boolean; readonly on: Readonly<Record<string, string>> }
export interface SetDef { readonly type: string; readonly keys: readonly string[]; readonly props: readonly PropDef[]; readonly navs: readonly NavDef[] }
export interface FunctionImportDef { readonly name: string; readonly method: string; readonly returns: string; readonly params: readonly PropDef[] }
export interface ServiceDef { readonly sets: Readonly<Record<string, SetDef>>; readonly functionImports: readonly FunctionImportDef[] }
export interface ODataSchema { readonly services: Readonly<Record<string, ServiceDef>> }

/* who calls: a logon user or the API key */
export interface User { user: string; role: string; password?: string | undefined }
/* the business logic's context and answer */
export interface Ctx { user: string; now: number }
export interface WriteResult { row: Row; warnings: Detail[] }
/* a request body after canon(): property -> canonical value, navigation -> list of bodies */
export type Body = Record<string, unknown>;
export interface SetHandler {
  rows(S: World): Row[];
  create?: ((S: World, ctx: Ctx, body: Body) => WriteResult) | undefined;
  update?: ((S: World, ctx: Ctx, row: Row, patch: Body) => WriteResult) | undefined;
  remove?: ((S: World, ctx: Ctx, row: Row) => WriteResult | undefined) | undefined;
}
export interface ServiceHandlers { sets: Record<string, SetHandler>; functions?: Record<string, (S: World, ctx: Ctx, params: Body) => WriteResult> }

export interface ODataRequest { method: string; service: string; path: string; query: URLSearchParams; headers: IncomingHttpHeaders; body: string; user: User; origin: string }
export interface ODataResponse { status: number; headers: Record<string, string>; body: unknown }
/* a serialized entity */
export interface Entity { __metadata: { id: string; uri: string; type: string; etag: string }; [k: string]: unknown }

interface Cursor { set: string; def: SetDef; rows: () => Row[]; entity: Row | null; many: boolean; parent?: Row; nav?: NavDef }
type Tree = { [k: string]: Tree };

export class Engine {
  schema: ODataSchema;
  handlers: Record<string, ServiceHandlers>;
  world: { S: World };
  clock: () => number;
  xml: Record<string, string>;
  props: Record<string, Map<string, PropDef>>;

  /* world: { S } (the state, put back in place on rollback); handlers: services.ts; metadataDir: service/*.xml */
  constructor({ schema, handlers, world, metadataDir, clock = () => Date.now() }: { schema: ODataSchema; handlers: Record<string, ServiceHandlers>; world: { S: World }; metadataDir: string; clock?: () => number }) {
    this.schema = schema; this.handlers = handlers; this.world = world; this.clock = clock;
    this.xml = Object.fromEntries(Object.keys(schema.services).map(s => [s, fs.readFileSync(`${metadataDir}/${s}.xml`, 'utf8')]));
    this.props = {};
    for (const [srv, d] of Object.entries(schema.services)) {
      for (const [set, t] of Object.entries(d.sets)) { this.props[`${srv}/${set}`] = new Map(t.props.map(p => [p.name, p])); }
    }
  }
  services(): string[] { return Object.keys(this.schema.services); }
  private srv(service: string): ServiceDef { return this.schema.services[service] as ServiceDef; }
  private propsOf(service: string, set: string): Map<string, PropDef> { return this.props[`${service}/${set}`] as Map<string, PropDef>; }
  private setHandler(service: string, set: string): SetHandler { return (this.handlers[service] as ServiceHandlers).sets[set] as SetHandler; }

  /* req: { method, service, path, query: URLSearchParams, headers (lower-case), body, user: { user, role }, origin } */
  async handle(req: ODataRequest): Promise<ODataResponse> {
    try {
      return await this.dispatch(req);
    } catch (err) {
      const e = err instanceof ODataError ? err : new ODataError(500, '/IWBEP/CM_MGW_RT/500', `Internal error: ${(err as Error).message}`);
      return { status: e.status, headers: { 'content-type': 'application/json', ...e.headers }, body: errorBody(e, req.service) };
    }
  }

  async dispatch(req: ODataRequest): Promise<ODataResponse> {
    const srv = this.srv(req.service);
    const segs = splitPath(req.path);
    const tunnelled = req.method === 'POST' ? String(req.headers['x-http-method'] || '').toUpperCase() : '';
    const method = req.method === 'HEAD' ? 'GET' : ['MERGE', 'PATCH', 'PUT', 'DELETE'].includes(tunnelled) ? tunnelled : req.method;
    const first = segs[0];
    if (!first) {
      if (method !== 'GET') { throw new ODataError(405, '/IWBEP/CM_MGW_RT/021', 'Method not allowed on the service document'); }
      return json(200, { d: { EntitySets: Object.keys(srv.sets) } });
    }
    if (first.name === '$metadata') { return { status: 200, headers: { 'content-type': 'application/xml' }, body: this.xml[req.service] }; }
    if (first.name === '$batch') {
      if (method !== 'POST') { throw new ODataError(405, '/IWBEP/CM_MGW_RT/021', '$batch requires POST'); }
      return this.batch(req);
    }
    const fn = srv.functionImports.find(f => f.name === first.name);
    if (fn) { return this.functionImport(req, fn, method); }
    const setDef = Object.hasOwn(srv.sets, first.name) ? srv.sets[first.name] : undefined;
    if (!setDef) { throw new ODataError(404, '/IWBEP/CM_MGW_RT/020', `Resource not found for segment '${first.name}'`); }
    const H = (this.handlers[req.service] as ServiceHandlers).sets[first.name] || ({} as SetHandler);
    const S = this.world.S;
    const fmt = decodeFormat(req.query.get('$format'));
    if (!fmt.ok) { throw new ODataError(415, '/IWBEP/CM_MGW_RT/018', fmt.error); }

    /* walk: set -> (key) -> nav -> (key) ... */
    let cur: Cursor = { set: first.name, def: setDef, rows: () => H.rows(S), entity: null, many: true };
    if (first.key !== undefined) { cur = { ...cur, entity: this.byKey(cur, first.key), many: false }; }
    let tail: null | '$count' | '$value' | { prop: PropDef } = null;
    for (const seg of segs.slice(1)) {
      if (seg.name === '$value' && tail && typeof tail === 'object') { continue; }
      if (seg.name === '$count' || seg.name === '$value') { tail = seg.name; continue; }
      if (!cur.entity) { throw new ODataError(400, '/IWBEP/CM_MGW_RT/020', `Segment '${seg.name}' needs a key on '${cur.set}'`); }
      const nav = cur.def.navs.find(n => n.name === seg.name);
      if (nav) {
        const src = cur.entity;
        const def = srv.sets[nav.target] as SetDef;
        const rows = () => this.navRows(req.service, nav, src);
        cur = { set: nav.target, def, rows, entity: null, many: nav.many, parent: src, nav };
        if (!nav.many) { cur.entity = rows()[0] || null; if (!cur.entity) { return json(200, { d: null }); } }
        if (seg.key !== undefined) { cur = { ...cur, entity: this.byKey(cur, seg.key), many: false }; }
        continue;
      }
      const prop = cur.def.props.find(p => p.name === seg.name);
      if (prop) { tail = { prop }; continue; }
      throw new ODataError(404, '/IWBEP/CM_MGW_RT/020', `Resource not found for segment '${seg.name}'`);
    }

    if (method === 'GET') {
      if (tail && typeof tail === 'object') {
        const v = toJson(tail.prop.type, (cur.entity as Row)[tail.prop.name]);
        if (segs.at(-1)?.name === '$value') { return { status: 200, headers: { 'content-type': 'text/plain' }, body: v === null ? '' : String(v) }; }
        return json(200, { d: { [tail.prop.name]: v } });
      }
      if (cur.many && !cur.entity) {
        const rows = this.query(req, cur);
        if (tail === '$count') { return { status: 200, headers: { 'content-type': 'text/plain' }, body: String(rows.total) }; }
        const out: { results: Entity[]; __count?: string } = { results: rows.page.map(r => this.serialize(req, cur.set, r)) };
        if (rows.count) { out.__count = String(rows.total); }
        return json(200, { d: out });
      }
      if (tail === '$count') { return { status: 200, headers: { 'content-type': 'text/plain' }, body: '1' }; }
      const entity = cur.entity as Row;
      return json(200, { d: this.serialize(req, cur.set, entity) }, { etag: etagOf(entity) });
    }
    const handler = (this.handlers[req.service] as ServiceHandlers).sets[cur.set] || ({} as SetHandler);
    if (method === 'POST') {
      if (cur.entity && !cur.many) { throw new ODataError(405, '/IWBEP/CM_MGW_RT/021', 'POST is not allowed on a single entity'); }
      const create = handler.create;
      if (!create) { throw notImplemented(cur.set, 'CREATE_ENTITY'); }
      this.mustWrite(req);
      const body = this.readBody(req, req.service, cur.set);
      const parent = cur.parent;
      if (parent && cur.nav) { for (const [f, t] of Object.entries(cur.nav.on)) { body[t] = parent[f]; } }
      const r = this.write(() => create(this.world.S, this.ctx(req), body));
      const ent = this.serialize(req, cur.set, r.row, { expand: deepExpand(body, cur.def) });
      return json(201, { d: ent }, { etag: etagOf(r.row), location: ent.__metadata.uri, ...sapMessage(r.warnings) });
    }
    if (['PATCH', 'MERGE', 'PUT'].includes(method)) {
      const entity = cur.entity;
      if (!entity) { throw new ODataError(405, '/IWBEP/CM_MGW_RT/021', `${method} needs an entity key`); }
      const update = handler.update;
      if (!update) { throw notImplemented(cur.set, 'UPDATE_ENTITY'); }
      this.mustWrite(req);
      this.checkEtag(req, entity);
      const body = this.readBody(req, req.service, cur.set, { forbidNav: true });
      for (const k of cur.def.keys) { if (k in body && !keyEquals(body[k], entity[k])) { throw new ODataError(400, '/IWBEP/CM_MGW_RT/024', `Key property '${k}' cannot be changed`, { target: k }); } delete body[k]; }
      const key = keyOf(cur.def, entity);
      const set = cur.set;
      const r = this.write(() => update(this.world.S, this.ctx(req), this.refind(req.service, set, key) as Row, body));
      return { status: 204, headers: { etag: etagOf(r.row), ...sapMessage(r.warnings) }, body: '' };
    }
    if (method === 'DELETE') {
      const entity = cur.entity;
      if (!entity) { throw new ODataError(405, '/IWBEP/CM_MGW_RT/021', 'DELETE needs an entity key'); }
      const remove = handler.remove;
      if (!remove) { throw notImplemented(cur.set, 'DELETE_ENTITY'); }
      this.mustWrite(req);
      this.checkEtag(req, entity);
      const key = keyOf(cur.def, entity);
      const set = cur.set;
      const r = this.write(() => remove(this.world.S, this.ctx(req), this.refind(req.service, set, key) as Row));
      return { status: 204, headers: sapMessage(r?.warnings), body: '' };
    }
    throw new ODataError(405, '/IWBEP/CM_MGW_RT/021', `Method ${method} is not supported`);
  }

  ctx(req: ODataRequest): Ctx { return { user: req.user.user, now: this.clock() }; }
  mustWrite(req: ODataRequest): void {
    if (req.user.role !== 'full') { throw new ODataError(403, '/IWBEP/CM_MGW_RT/003', `User ${req.user.user} is not authorized to change data in service ${req.service}`); }
  }
  /* run a change on the state; any error puts the state back as it was. The World object stays the same one: only a
     reset replaces it, which is how the plant's activity recognizes a reset */
  write<T>(fn: () => T): T {
    const snap = structuredClone(this.world.S);
    try { return fn(); } catch (e) { Object.assign(this.world.S, snap); throw e; }
  }
  checkEtag(req: ODataRequest, row: Row): void {
    const m = req.headers['if-match'];
    if (!m) { throw new ODataError(428, '/IWBEP/CM_MGW_RT/098', 'Precondition required: send the entity\'s ETag in If-Match'); }
    if (m.trim() !== '*' && !m.split(',').map(s => s.trim()).includes(etagOf(row))) {
      throw new ODataError(412, '/IWBEP/CM_MGW_RT/099', 'Precondition failed: the entity was changed by someone else since it was read (ETag mismatch)');
    }
  }
  refind(srv: string, set: string, key: Record<string, unknown>): Row | undefined { return this.setHandler(srv, set).rows(this.world.S).find(r => Object.entries(key).every(([k, v]) => keyEquals(r[k], v))); }

  byKey(cur: Cursor, keyText: string): Row {
    const k = parseKey(keyText, cur.def.keys);
    const row = cur.rows().find(r => cur.def.keys.every(name => keyEquals(r[name], k[name])));
    if (!row) { throw new ODataError(404, '/IWBEP/CM_MGW_RT/020', `Resource not found for segment '${cur.def.type}'`, { target: cur.set }); }
    return row;
  }
  navRows(srv: string, nav: NavDef, src: Row): Row[] {
    const rows = this.setHandler(srv, nav.target).rows(this.world.S);
    return rows.filter(r => Object.entries(nav.on).every(([f, t]) => keyEquals(r[t], src[f])));
  }

  query(req: ODataRequest, cur: Cursor): { page: Row[]; total: number; count: boolean } {
    const q = req.query;
    let rows = [...cur.rows()];
    const props = this.propsOf(req.service, cur.set);
    const f = q.get('$filter');
    if (f) { const pred = compileFilter(f, props, cur.def.type); rows = rows.filter(pred); }
    const total = rows.length;
    const ob = q.get('$orderby');
    const order: Array<[string, number]> = ob ? ob.split(',').map(s => s.trim().split(/\s+/)).map(([p = '', dir]): [string, number] => {
      if (!props.has(p)) { throw new ODataError(400, '/IWBEP/CM_MGW_RT/021', `Property '${p}' not found in type '${cur.def.type}'`); }
      return [p, /^desc$/i.test(dir || '') ? -1 : 1];
    }) : cur.def.keys.map((k): [string, number] => [k, 1]);
    rows.sort((a, b) => { for (const [p, d] of order) { const c = cmp(a[p], b[p]); if (c) { return c * d; } } return 0; });
    const paging = decodePaging(q);
    if (!paging.ok) { throw new ODataError(400, '/IWBEP/CM_MGW_RT/021', paging.error); }
    const { skip, top, count } = paging.value;
    return { page: rows.slice(skip, skip + top), total, count };
  }

  readBody(req: ODataRequest, srv: string, set: string, { forbidNav = false }: { forbidNav?: boolean } = {}): Body {
    const raw = decodeBodyEnvelope(req.body);
    if (!raw.ok) { throw new ODataError(400, '/IWBEP/CM_MGW_RT/004', raw.error); }
    return this.canon(srv, set, raw.value, forbidNav);
  }
  canon(srv: string, set: string, raw: unknown, forbidNav: boolean): Body {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { throw new ODataError(400, '/IWBEP/CM_MGW_RT/004', 'Malformed request body: expected a JSON object'); }
    const def = this.srv(srv).sets[set] as SetDef;
    const props = this.propsOf(srv, set);
    const out: Body = {};
    for (const [k, v] of Object.entries(raw)) {
      if (k.startsWith('__')) { continue; }
      const nav = def.navs.find(n => n.name === k);
      if (nav) {
        if (forbidNav) { throw new ODataError(400, '/IWBEP/CM_MGW_RT/021', `Navigation property '${k}' cannot be changed with this request`); }
        const results = (v as { results?: unknown } | null | undefined)?.results;
        const list: unknown[] = Array.isArray(v) ? v : Array.isArray(results) ? results : v ? [v] : [];
        out[k] = list.map(x => this.canon(srv, nav.target, x, true));
        continue;
      }
      const p = props.get(k);
      if (!p) { throw new ODataError(400, '/IWBEP/CM_MGW_RT/021', `Property '${k}' is invalid for type '${def.type}'`, { target: k }); }
      out[k] = fromJson(p, v);
    }
    return out;
  }

  serialize(req: ODataRequest, set: string, row: Row, { expand: forced = null }: { expand?: Tree | null } = {}): Entity {
    const srv = this.srv(req.service);
    const def = srv.sets[set] as SetDef;
    const sel = tree(req.query.get('$select'));
    const exp = forced || tree(req.query.get('$expand'));
    const walk = (set: string, def: SetDef, row: Row, sel: Tree | null, exp: Tree | null | undefined): Entity => {
      const uri = `${req.origin}${ODATA_ROOT}${req.service}/${set}(${keyText(def, row)})`;
      const o: Entity = { __metadata: { id: uri, uri, type: `${req.service}.${def.type}`, etag: etagOf(row) } };
      const all = !sel || sel['*'];
      for (const p of def.props) { if (all || sel?.[p.name]) { o[p.name] = toJson(p.type, row[p.name]); } }
      for (const n of def.navs) {
        const e = exp?.[n.name];
        if (e) {
          const tdef = srv.sets[n.target] as SetDef;
          const rows = this.navRows(req.service, n, row).sort((a, b) => { for (const k of tdef.keys) { const c = cmp(a[k], b[k]); if (c) { return c; } } return 0; });
          const s = sel?.[n.name];
          const sub = s && Object.keys(s).length ? s : null;
          const items = rows.map(r => walk(n.target, tdef, r, sub, e));
          o[n.name] = n.many ? { results: items } : (items[0] || null);
        } else if (all || sel?.[n.name]) {
          o[n.name] = { __deferred: { uri: `${uri}/${n.name}` } };
        }
      }
      if (sel) {
        for (const k of Object.keys(sel)) {
          if (k !== '*' && !def.props.some(p => p.name === k) && !def.navs.some(n => n.name === k)) { throw new ODataError(400, '/IWBEP/CM_MGW_RT/021', `Property '${k}' not found in type '${def.type}'`); }
        }
      }
      return o;
    };
    if (exp) { for (const [k, sub] of Object.entries(exp)) { checkNavPath(srv, def, k, sub); } }
    return walk(set, def, row, sel, exp);
  }

  async functionImport(req: ODataRequest, fn: FunctionImportDef, method: string): Promise<ODataResponse> {
    if (method !== fn.method) { throw new ODataError(405, '/IWBEP/CM_MGW_RT/021', `Function import ${fn.name} must be called with ${fn.method}`); }
    const params: Body = {};
    for (const p of fn.params) {
      const raw = req.query.get(p.name);
      if (raw === null) {
        if (!p.nullable) { throw new ODataError(400, '/IWBEP/CM_MGW_RT/021', `Parameter '${p.name}' of function import ${fn.name} is missing`, { target: p.name }); }
        continue;
      }
      params[p.name] = fromJson(p, literal(raw, p.type));
    }
    for (const k of req.query.keys()) { if (!k.startsWith('$') && !k.startsWith('sap-') && !fn.params.some(p => p.name === k)) { throw new ODataError(400, '/IWBEP/CM_MGW_RT/021', `Parameter '${k}' is not a parameter of function import ${fn.name}`); } }
    const impl = this.handlers[req.service]?.functions?.[fn.name];
    if (!impl) { throw notImplemented(fn.name, 'FUNCTION'); }
    if (fn.method !== 'GET') { this.mustWrite(req); }
    const r = this.write(() => impl(this.world.S, this.ctx(req), params));
    return json(200, { d: this.serialize({ ...req, query: new URLSearchParams() }, fn.returns, r.row) }, sapMessage(r.warnings));
  }

  /* multipart/mixed $batch */
  async batch(req: ODataRequest): Promise<ODataResponse> {
    const ct = req.headers['content-type'] || '';
    const boundary = /boundary=("?)([^";]+)\1/i.exec(ct)?.[2];
    if (!/^multipart\/mixed/i.test(ct) || !boundary) { throw new ODataError(400, '/IWBEP/CM_MGW_RT/004', '$batch needs Content-Type multipart/mixed with a boundary'); }
    const outB = `batch_${crypto.randomUUID()}`;
    const out: string[] = [];
    for (const part of parseMultipart(req.body || '', boundary)) {
      const pct = part.headers['content-type'] || '';
      const cs = /boundary=("?)([^";]+)\1/i.exec(pct)?.[2];
      if (/^multipart\/mixed/i.test(pct) && cs) {
        const snap = structuredClone(this.world.S);
        const answers: Array<{ r: ODataResponse; id: string | undefined }> = [];
        let failed: ODataResponse | null = null;
        for (const sub of parseMultipart(part.body, cs)) {
          const r = await this.inner(req, sub.body, true);
          if (r.status >= 400) { failed = r; break; }
          answers.push({ r, id: sub.headers['content-id'] });
        }
        if (failed) {
          Object.assign(this.world.S, snap);
          out.push(httpPart(failed));
        } else {
          const csB = `changeset_${crypto.randomUUID()}`;
          out.push(`Content-Type: multipart/mixed; boundary=${csB}\r\n\r\n` + answers.map(a => `--${csB}\r\n${httpPart(a.r, a.id)}`).join('\r\n') + `\r\n--${csB}--`);
        }
      } else {
        out.push(httpPart(await this.inner(req, part.body, false)));
      }
    }
    const body = out.map(p => `--${outB}\r\n${p}`).join('\r\n') + `\r\n--${outB}--\r\n`;
    return { status: 202, headers: { 'content-type': `multipart/mixed; boundary=${outB}` }, body };
  }
  async inner(req: ODataRequest, text: string, inChangeset: boolean): Promise<ODataResponse> {
    const [head = '', ...rest] = text.split(/\r?\n\r?\n/);
    const lines = head.split(/\r?\n/);
    const line0 = lines[0] as string;
    const m = /^(GET|POST|PUT|PATCH|MERGE|DELETE)\s+(.+?)\s+HTTP\/1\.[01]$/i.exec(line0.trim());
    if (!m) { return { status: 400, headers: { 'content-type': 'application/json' }, body: errorBody(new ODataError(400, '/IWBEP/CM_MGW_RT/004', `Invalid request line in $batch part: '${line0.slice(0, 80)}'`), req.service) }; }
    const headers: Record<string, string> = {};
    for (const l of lines.slice(1)) { const i = l.indexOf(':'); if (i > 0) { headers[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim(); } }
    const method = (m[1] as string).toUpperCase();
    if (inChangeset && method === 'GET') {
      return { status: 400, headers: { 'content-type': 'application/json' }, body: errorBody(new ODataError(400, '/IWBEP/CM_MGW_RT/021', 'GET is not allowed inside a change set'), req.service) };
    }
    let target = m[2] as string, path: string;
    try {
      const root = `${ODATA_ROOT}${req.service}/`;
      if (/^https?:/.test(target)) { target = new URL(target).pathname + new URL(target).search; }
      if (target.startsWith(root)) { target = target.slice(root.length); }
      target = target.replace(/^\//, '');
      path = '/' + decodeURIComponent(target.split('?', 1)[0] as string);
    } catch {
      return { status: 400, headers: { 'content-type': 'application/json' }, body: errorBody(new ODataError(400, '/IWBEP/CM_MGW_RT/004', `Malformed URL in $batch part: '${line0.slice(0, 80)}'`), req.service) };
    }
    const qi = target.indexOf('?');
    const query = new URLSearchParams(qi < 0 ? '' : target.slice(qi + 1));
    return this.handle({ ...req, method, path, query, headers: { ...req.headers, ...headers }, body: rest.join('\r\n\r\n').replace(/\r?\n$/, '') });
  }
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): ODataResponse => ({ status, headers: { 'content-type': 'application/json', ...headers }, body });
const notImplemented = (set: string, op: string) => new ODataError(501, '/IWBEP/CM_MGW_RT/001', `Method '${set.toUpperCase()}_${op}' not implemented in data provider class`);

export function sapMessage(warnings: readonly Detail[] | undefined): Record<string, string> {
  if (!warnings || !warnings.length) { return {}; }
  const [w, ...rest] = warnings as [Detail, ...Detail[]];
  const one = (x: Detail) => ({ code: x.code, message: x.message, target: x.target || '', severity: x.severity || 'warning' });
  return { 'sap-message': JSON.stringify({ ...one(w), details: rest.map(one) }) };
}

function httpPart(r: ODataResponse, id?: string): string {
  const body = typeof r.body === 'string' ? r.body : JSON.stringify(r.body);
  const hs = Object.entries(r.headers || {}).map(([k, v]) => `${k}: ${v}`).join('\r\n');
  return `Content-Type: application/http\r\nContent-Transfer-Encoding: binary\r\n${id ? `Content-ID: ${id}\r\n` : ''}\r\nHTTP/1.1 ${r.status} ${STATUS_TEXT[r.status] || ''}\r\n${hs}${hs ? '\r\n' : ''}content-length: ${Buffer.byteLength(body)}\r\ndataserviceversion: 2.0\r\n\r\n${body}`;
}

export function parseMultipart(body: string, boundary: string): Array<{ headers: Record<string, string>; body: string }> {
  const parts: Array<{ headers: Record<string, string>; body: string }> = [];
  const chunks = body.split(`--${boundary}`);
  for (const c of chunks.slice(1)) {
    if (c.startsWith('--')) { break; }
    const t = c.replace(/^\r?\n/, '');
    const i = t.search(/\r?\n\r?\n/);
    const headText = i < 0 ? t : t.slice(0, i);
    const rest = i < 0 ? '' : t.slice(i).replace(/^\r?\n\r?\n/, '');
    const headers: Record<string, string> = {};
    for (const l of headText.split(/\r?\n/)) { const k = l.indexOf(':'); if (k > 0) { headers[l.slice(0, k).trim().toLowerCase()] = l.slice(k + 1).trim(); } }
    parts.push({ headers, body: rest.replace(/\r?\n$/, '') });
  }
  return parts;
}

/* "A_Set('x')/to_Nav" -> [{ name, key }] ; quotes may hold '/' and ')' */
export function splitPath(p: string): Array<{ name: string; key: string | undefined }> {
  const s = p.replace(/^\/+/, '');
  const out: Array<{ name: string; key: string | undefined }> = [];
  let i = 0;
  while (i < s.length) {
    let name = '';
    while (i < s.length && s[i] !== '(' && s[i] !== '/') { name += s[i++]; }
    let key: string | undefined;
    if (s[i] === '(') {
      i++;
      let depth = 1, q = false;
      key = '';
      while (i < s.length) {
        const c = s[i++];
        if (c === "'") { q = !q; }
        if (!q && c === '(') { depth++; }
        if (!q && c === ')') { depth--; if (!depth) { break; } }
        key += c;
      }
    }
    if (s[i] === '/') { i++; }
    if (name || key !== undefined) { out.push({ name, key }); }
  }
  return out;
}

const tree = (text: string | null): Tree | null => {
  if (!text) { return null; }
  const node = (): Tree => Object.create(null) as Tree;   /* the names come from the URL: __proto__ must be a plain key */
  const t = node();
  for (const path of text.split(',').map(s => s.trim()).filter(Boolean)) {
    let n = t;
    for (const seg of path.split('/')) { n = n[seg] ??= node(); }
  }
  return t;
};
function checkNavPath(srv: ServiceDef, def: SetDef, name: string, sub: Tree): void {
  const nav = def.navs.find(n => n.name === name);
  if (!nav) { throw new ODataError(400, '/IWBEP/CM_MGW_RT/021', `Navigation property '${name}' not found in type '${def.type}'`); }
  for (const [k, s] of Object.entries(sub)) { checkNavPath(srv, srv.sets[nav.target] as SetDef, k, s); }
}
const deepExpand = (body: Body, def: SetDef): Tree | null => { const e: Tree = {}; for (const n of def.navs) { if (n.name in body) { e[n.name] = {}; } } return Object.keys(e).length ? e : null; };

function cmp(a: unknown, b: unknown): number {
  if (a === b) { return 0; }
  if (a === null || a === undefined) { return -1; }
  if (b === null || b === undefined) { return 1; }
  if (typeof a === 'string' && typeof b === 'string' && /^\d+$/.test(a) && /^\d+$/.test(b)) { const x = BigInt(a), y = BigInt(b); return x < y ? -1 : x > y ? 1 : 0; }
  /* JavaScript's own ordering of two canonical values */
  return (a as number) < (b as number) ? -1 : 1;
}
const keyOf = (def: SetDef, row: Row): Record<string, unknown> => Object.fromEntries(def.keys.map(k => [k, row[k]]));
const lit = (p: PropDef | undefined, v: unknown): string => {
  switch (p?.type) {
    case 'Edm.Guid': return `guid'${String(v)}'`;
    case 'Edm.Int32': case 'Edm.Byte': case 'Edm.Int16': return String(v);
    case 'Edm.DateTime': return `datetime'${new Date(v as number).toISOString().slice(0, 19)}'`;
    default: return `'${encodeURIComponent(String(v ?? '').replace(/'/g, "''")).replace(/%2F/gi, '%2F')}'`;
  }
};
function keyText(def: SetDef, row: Row): string {
  const props = new Map(def.props.map(p => [p.name, p]));
  const [only] = def.keys;
  if (def.keys.length === 1 && only !== undefined) { return lit(props.get(only), row[only]); }
  return def.keys.map(k => `${k}=${lit(props.get(k), row[k])}`).join(',');
}
/* a function import parameter in the URL: 'text', 123, guid'…', datetime'…', or bare text (lenient) */
function literal(raw: string, type: string): unknown {
  let m = /^'(.*)'$/s.exec(raw);
  if (m) { return (m[1] as string).replace(/''/g, "'"); }
  m = /^(guid|datetime|datetimeoffset|time)'(.*)'$/s.exec(raw);
  if (m) { return m[2]; }
  if (/Decimal|Double|Int|Byte/.test(type) && /^-?\d+(\.\d+)?[mMdD]?$/.test(raw)) { return Number(raw.replace(/[mMdD]$/, '')); }
  if (type === 'Edm.Boolean') { return raw === 'true'; }
  return raw;
}
