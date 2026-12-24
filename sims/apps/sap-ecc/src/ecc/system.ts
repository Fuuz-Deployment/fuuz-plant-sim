/*
 * The ECC application server as RFC callers see it: logon, connections (one LUW and one set of
 * enqueue locks each), the function module registry and the node-rfc style parameter handling.
 *
 *   const sys = new EccSystem({ store, settings: () => sim.cfg.settings });
 *   const conn = sys.open({ user, passwd, client, lang });      // RfcError RFC_LOGON_FAILURE …
 *   const result = sys.call(conn, 'BAPI_MATERIAL_GET_DETAIL', { MATERIAL: '100001', PLANT: '1000' });
 *   sys.close(conn);                                            // open LUW rolled back, locks released
 */
import { EventEmitter } from 'node:events';
import type { Settings } from '@fuuz-sims/sdk';
import { STRUCTS } from './ddic.ts';
import type { AbapType, Field, StructName, Value } from './ddic.ts';
import { Luw } from './store.ts';
import type { Store } from './store.ts';
import { RfcError, RFC_RC, RFC_GROUP, toRfc, fromRfc, initial, invalidParameter, logonFailure, abapRuntime, abapException, abapMessage, msg, ret1, ret2, retOld } from './abap.ts';
import type { RfcInfo } from './abap.ts';
import { FUNCTIONS } from './fm/index.ts';
import type { Dir, FmCtx, FmOut, FunctionSpec } from './fm/define.ts';

/* an RFC user of settings.users (validated by validateSettings: user 1-12 characters, role full | display) */
export interface EccUser { user?: unknown; password?: unknown; role?: unknown; locked?: unknown }
/* the system settings with their defaults (the rest of settings passes through as given) */
export type EccConfig = Settings & { sid: unknown; client: unknown; sysnr: unknown; users?: unknown };
export const usersOf = (c: Settings): readonly EccUser[] => (c['users'] || []) as readonly EccUser[];

/* one RFC connection: its logon, its LUW and the enqueue locks it holds */
export interface Conn {
  id: number; user: string; client: string; lang: string; role: unknown; remote: string;
  luw: Luw; locks: Set<string>; calls: number; openedAt: Date; lastAt: Date; last: string | null; ended?: boolean;
}
export interface Lock { conn: number; user: string; object: string; arg: string; at: Date }
export interface LogonData { user?: unknown; passwd?: unknown; client?: unknown; lang?: unknown; remote?: string }
export interface CallOptions { notRequested?: readonly unknown[] | null | undefined }

/* a parameter as the registry holds it: a structure (fields) or a scalar (field) */
interface PreparedBase { name: string; dir: Dir; optional: boolean; default?: Value; text?: string }
export type PreparedParam = (PreparedBase & { struct: StructName; fields: readonly Field[]; field?: undefined })
  | (PreparedBase & { struct?: undefined; fields?: undefined; field: Field });
export interface FunctionDef extends Omit<FunctionSpec, 'params'> { params: PreparedParam[]; byName: Readonly<Record<string, PreparedParam>> }

export type EccEvents = {
  call: [{ conn: Conn; name: string; ok: boolean; result?: FmOut; error?: RfcInfo }];
  update: [{ conn: Conn; ok: boolean; rows: number }];
  rollback: [{ conn: Conn; rows: number }];
  close: [{ conn: Conn; lost: number }];
  logon: [{ ok: boolean; user: unknown; remote: string; message: string }];
  open: [Conn];
  locks: [];
};

const LANGS: Readonly<Record<string, string>> = { EN: 'E', E: 'E', DE: 'D', D: 'D' };

/* scalar type spec 'C 18', 'P 13.3', 'N 10' */
const scalar = (spec: string): { type: AbapType; len: number; dec: number } => { const m = /^([CNDTPIX])\s+(\d+)(?:\.(\d+))?$/.exec(spec)!; return { type: m[1] as AbapType, len: +m[2]!, dec: m[3] ? +m[3] : 0 }; };

/* a function's parameter list normalised: { name, dir: I|E|C|T, struct?, field?, optional, default, text } */
function prepare(def: FunctionSpec): FunctionDef {
  const params = def.params.map((p): PreparedParam => {
    const optional = p.dir === 'T' || p.dir === 'E' || p.dir === 'C' ? true : (p.optional ?? false);
    if (p.struct) {
      if (!STRUCTS[p.struct]) { throw new Error(`${def.name}.${p.name}: unknown structure ${p.struct}`); }
      return { ...p, optional, struct: p.struct, fields: STRUCTS[p.struct] };
    }
    return { ...p, optional, struct: undefined, field: { name: p.name, ...scalar(p.type), text: p.text || p.name } };
  });
  /* no prototype: the names a caller asks for include "constructor" */
  return { ...def, params, byName: Object.assign(Object.create(null) as Record<string, PreparedParam>, Object.fromEntries(params.map(p => [p.name, p]))) };
}
const REGISTRY: Readonly<Partial<Record<string, FunctionDef>>> = Object.fromEntries(FUNCTIONS.map(d => [d.name, prepare(d)]));

let connSeq = 0;
const DIRECTIONS = { I: 'RFC_IMPORT', E: 'RFC_EXPORT', C: 'RFC_CHANGING', T: 'RFC_TABLES' } as const;
export interface FunctionDescription {
  name: string; text: string; write: boolean;
  parameters: { name: string; direction: string; type: string; optional: boolean; default: Value | undefined; text: string; fields: { name: string; type: string; length: number; decimals: number; text: string }[] | undefined }[];
  exceptions: readonly string[];
}

export class EccSystem extends EventEmitter<EccEvents> {
  store: Store;
  settings: () => Settings;
  clock: () => Date;
  connections: Map<number, Conn>;
  locks: Map<string, Lock>;
  failedLogons: Map<string, number>;
  lockedUsers: Set<string>;
  stats: { calls: number; errors: number; commits: number; rollbacks: number; updateFailures: number; abapMessages: number; logons: number; logonFailures: number };

  constructor({ store, settings = () => ({}), clock = () => new Date() }: { store: Store; settings?: () => Settings; clock?: () => Date }) {
    super();
    this.store = store;
    this.settings = settings;
    this.clock = clock;
    this.connections = new Map();
    this.locks = new Map();          /* lock key -> { conn, user, object, arg, at } */
    this.failedLogons = new Map();   /* user -> count */
    this.lockedUsers = new Set();
    this.stats = { calls: 0, errors: 0, commits: 0, rollbacks: 0, updateFailures: 0, abapMessages: 0, logons: 0, logonFailures: 0 };
  }

  get functions(): Readonly<Partial<Record<string, FunctionDef>>> { return REGISTRY; }
  cfg(): EccConfig { return { sid: 'EC1', client: '100', sysnr: '00', users: [], ...this.settings() }; }

  /* ── logon ──────────────────────────────────────────────────────────────────────────────── */
  open({ user = '', passwd = '', client = '', lang = 'EN', remote = '' }: LogonData = {}): Conn {
    const c = this.cfg();
    const fail = (m: string): never => { this.stats.logonFailures++; this.emit('logon', { ok: false, user, remote, message: m }); throw logonFailure(m); };
    const cl = String(client ?? '').trim();
    if (!cl) { return fail('Client is missing'); }
    if (cl !== String(c.client)) { return fail(`Client ${cl} is not available in this system`); }
    const u = String(user || '').toUpperCase();
    const def = usersOf(c).find(x => String(x.user).toUpperCase() === u);
    if (!u || !def) { return fail('Name or password is incorrect (repeat logon)'); }
    if (def.locked || this.lockedUsers.has(u)) { return fail('User is locked. Please notify the person responsible'); }
    if (String(def.password ?? '') !== String(passwd ?? '')) {
      const n = (this.failedLogons.get(u) || 0) + 1;
      this.failedLogons.set(u, n);
      if (n >= (+(c['failedLogonLimit'] as number) || 5)) { this.lockedUsers.add(u); }
      return fail('Name or password is incorrect (repeat logon)');
    }
    const L = LANGS[String(lang || 'EN').toUpperCase()];
    if (!L) { return fail(`Language ${lang} is not installed`); }
    this.failedLogons.delete(u);
    const conn: Conn = { id: ++connSeq, user: u, client: cl, lang: L, role: def.role || 'full', remote, luw: new Luw(this.store), locks: new Set(), calls: 0, openedAt: this.clock(), lastAt: this.clock(), last: null };
    this.connections.set(conn.id, conn);
    this.stats.logons++;
    this.emit('open', conn);
    return conn;
  }

  unlockUser(user: unknown): void { const u = String(user).toUpperCase(); this.lockedUsers.delete(u); this.failedLogons.delete(u); }

  close(conn: Conn): void {
    if (!this.connections.has(conn.id)) { return; }
    const lost = conn.luw.rollback();
    this.releaseLocks(conn);
    this.connections.delete(conn.id);
    this.emit('close', { conn, lost });
  }

  /* ── enqueue ────────────────────────────────────────────────────────────────────────────── */
  /* take an exclusive lock; returns null or the owner's user when someone else holds it */
  lock(conn: Conn, object: string, arg: string): string | null {
    const key = `${object}|${arg}`;
    const cur = this.locks.get(key);
    if (cur && cur.conn !== conn.id) { return cur.user; }
    if (!cur) {
      this.locks.set(key, { conn: conn.id, user: conn.user, object, arg, at: this.clock() });
      conn.locks.add(key);
      this.emit('locks');
    }
    return null;
  }
  releaseLocks(conn: Conn): void {
    if (!conn.locks.size) { return; }
    for (const k of conn.locks) { const l = this.locks.get(k); if (l && l.conn === conn.id) { this.locks.delete(k); } }
    conn.locks.clear();
    this.emit('locks');
  }
  /* a lock held by a simulated SAP GUI user (Live View / tests: "someone has the order open in CO02") */
  foreignLock(object: string, arg: string, user = 'PLANNER01'): void {
    const key = `${object}|${arg}`;
    this.locks.set(key, { conn: 0, user, object, arg, at: this.clock() });
    this.emit('locks');
  }
  dropLock(object: unknown, arg: unknown): void { this.locks.delete(`${object}|${arg}`); this.emit('locks'); }

  /* ── LUW end ────────────────────────────────────────────────────────────────────────────── */
  commit(conn: Conn, wait = false): ReturnType<typeof msg> | null {
    const c = this.cfg();
    const n = conn.luw.dirty;
    if (n && +(c['updateFailureRate'] as number) > 0 && Math.random() < +(c['updateFailureRate'] as number)) {
      conn.luw.rollback();
      this.releaseLocks(conn);
      this.stats.updateFailures++;
      this.emit('update', { conn, ok: false, rows: n });
      return wait ? msg('E', '00', 377, 'Update was terminated (simulated update task failure)') : null;
    }
    const rows = conn.luw.commit();
    this.releaseLocks(conn);
    this.stats.commits++;
    this.emit('update', { conn, ok: true, rows });
    return null;
  }
  rollback(conn: Conn): void {
    const n = conn.luw.rollback();
    this.releaseLocks(conn);
    this.stats.rollbacks++;
    this.emit('rollback', { conn, rows: n });
  }

  /* ── calling ────────────────────────────────────────────────────────────────────────────── */
  call(conn: Conn, name: unknown, parameters: unknown = {}, options: CallOptions = {}): FmOut {
    const fname = String(name || '').toUpperCase();
    conn.calls++; conn.lastAt = this.clock(); conn.last = fname;
    this.stats.calls++;
    try {
      const def = REGISTRY[fname];
      if (!def) {
        throw new RfcError({ name: 'ABAPError', group: RFC_GROUP.ABAP_RUNTIME_FAILURE, code: RFC_RC.RFC_ABAP_RUNTIME_FAILURE, key: 'FU_NOT_FOUND', message: `ID:FL Type:E Number:046 ${fname}`, abapMsgClass: 'FL', abapMsgType: 'E', abapMsgNumber: '046', abapMsgV1: fname });
      }
      if (parameters === null || typeof parameters !== 'object' || Array.isArray(parameters)) { throw invalidParameter('parameters must be an object'); }
      const p = this._imports(def, parameters as Readonly<Record<string, unknown>>);
      const ctx: FmCtx<Readonly<Record<string, unknown>>> = { p, conn, sys: this, luw: conn.luw, store: this.store, now: this.clock(), settings: this.cfg() };
      if (def.write && conn.role === 'display') {
        /* a display-only user: the BAPI answers with its RETURN, as an authority check failure does */
        const m = msg('E', 'S#', '000', 'User &1 has no authorization to post with &2', conn.user, fname);
        const rp = def.byName.RETURN;
        if (!rp) { throw abapException('NOT_AUTHORIZED', m); }
        const row = rp.struct === 'BAPIRETURN' ? retOld(m) : rp.struct === 'BAPIRET2' ? ret2(m) : ret1(m);
        const res = this._exports(def, { RETURN: rp.dir === 'T' ? [row] : row }, options);
        this.emit('call', { conn, name: fname, ok: true, result: res });
        return res;
      }
      /* simulated MESSAGE type E/A/X without RAISING in a posting BAPI (the "abapMessageRate" setting) */
      const am = +(ctx.settings['abapMessageRate'] as number);
      if (def.write && am > 0 && Math.random() < am) {
        const type = ['E', 'A', 'X'].includes(String(ctx.settings['abapMessageType'] || '').toUpperCase()) ? String(ctx.settings['abapMessageType']).toUpperCase() : 'A';
        throw abapMessage(msg(type, 'ZSIM', '001', 'Simulated MESSAGE type &1 in &2: the session was ended', type, fname));
      }
      const out = def.fn(ctx) || {};
      /* BAPIs that end with their own COMMIT WORK (the production order BAPIs): everything in the LUW is posted, and
         the locks go even when there was nothing to post */
      if (def.commits) { if (conn.luw.dirty) { this.commit(conn, false); } else { this.releaseLocks(conn); } }
      const res = this._exports(def, out, options);
      this.emit('call', { conn, name: fname, ok: true, result: res });
      return res;
    } catch (e) {
      this.stats.errors++;
      const err = e instanceof RfcError ? e : abapRuntime('RFC_ERROR_SYSTEM_FAILURE', `${(e as Error).message}`);
      if (!(e instanceof RfcError)) { console.error(`[sap-ecc] ${fname}: ${(e as Error).stack}`); }
      /* an ABAP message ends the session: the open LUW is rolled back and the locks go with it */
      if (err.rfc.code === RFC_RC.RFC_ABAP_MESSAGE) { this.stats.abapMessages++; conn.ended = true; this.rollback(conn); }
      this.emit('call', { conn, name: fname, ok: false, error: err.rfc });
      throw err;
    }
  }

  _imports(def: FunctionDef, given: Readonly<Record<string, unknown>>): Record<string, unknown> {
    const p: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(given)) {
      const par = def.byName[k.toUpperCase()];
      if (!par) { throw invalidParameter(`field '${k}' not found`); }
      if (par.dir === 'E') { continue; }   /* EXPORTING parameters cannot be passed in; ignored */
      p[par.name] = this._in(par, v, `${def.name}.${par.name}`);
    }
    for (const par of def.params) {
      if (par.name in p) { continue; }
      if ((par.dir === 'I' || par.dir === 'C') && !par.optional && par.default === undefined) {
        throw abapRuntime('CALL_FUNCTION_PARM_MISSING', `Mandatory parameter ${par.name} of function module ${def.name} was not supplied`);
      }
      if (par.dir === 'T') { p[par.name] = []; continue; }
      if (par.dir === 'E') { continue; }
      p[par.name] = par.fields ? this._struct(par.fields, {}, '') : (par.default !== undefined ? par.default : initial(par.field));
    }
    return p;
  }
  _struct(fields: readonly Field[], obj: unknown, where: string): Record<string, Value> {
    if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) { throw invalidParameter(`${where}: structure expected`); }
    const out: Record<string, Value> = {};
    const known = new Set(fields.map(f => f.name));
    for (const k of Object.keys(obj)) { if (!known.has(k.toUpperCase())) { throw invalidParameter(`${where}: field '${k}' not found`); } }
    const up: Record<string, unknown> = Object.fromEntries(Object.entries(obj).map(([k, v]) => [k.toUpperCase(), v]));
    for (const f of fields) { out[f.name] = fromRfc(f, up[f.name], `${where}-${f.name}`); }
    return out;
  }
  _in(par: PreparedParam, v: unknown, where: string): unknown {
    if (par.dir === 'T') {
      if (!Array.isArray(v)) { throw invalidParameter(`${where}: table (array) expected`); }
      const fields = par.fields!;
      return v.map((row: unknown, i) => this._struct(fields, row, `${where}[${i + 1}]`));
    }
    if (par.fields) { return this._struct(par.fields, v, where); }
    return fromRfc(par.field, v, where);
  }

  _exports(def: FunctionDef, out: FmOut, options: CallOptions = {}): Record<string, unknown> {
    const res: Record<string, unknown> = {};
    const skip = new Set((options.notRequested || []).map(s => String(s).toUpperCase()));
    for (const par of def.params) {
      if (par.dir === 'I' || skip.has(par.name)) { continue; }
      const v = out[par.name];
      if (par.dir === 'T') {
        const fields = par.fields!;
        res[par.name] = ((v || []) as readonly Readonly<Record<string, unknown>>[]).map(r => Object.fromEntries(fields.map(f => [f.name, toRfc(f, r[f.name])])));
      } else if (par.fields) {
        const s = v as Readonly<Record<string, unknown>> | null | undefined;
        res[par.name] = Object.fromEntries(par.fields.map(f => [f.name, toRfc(f, s?.[f.name])]));
      } else {
        res[par.name] = toRfc(par.field, v);
      }
    }
    return res;
  }

  /* metadata in the shape of RFC_GET_FUNCTION_INTERFACE / node-rfc's function description */
  describe(name: unknown): FunctionDescription | null {
    const def = REGISTRY[String(name).toUpperCase()];
    if (!def) { return null; }
    return {
      name: def.name, text: def.text, write: !!def.write,
      parameters: def.params.map(p => ({
        name: p.name, direction: DIRECTIONS[p.dir],
        type: p.struct || `${p.field.type} ${p.field.len}${p.field.dec ? '.' + p.field.dec : ''}`,
        optional: p.optional, default: p.default, text: p.text || '',
        fields: p.fields ? p.fields.map(f => ({ name: f.name, type: f.type, length: f.len, decimals: f.dec, text: f.text })) : undefined
      })),
      exceptions: def.exceptions || []
    };
  }
}
