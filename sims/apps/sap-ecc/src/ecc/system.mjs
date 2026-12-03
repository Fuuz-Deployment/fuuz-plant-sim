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
import { STRUCTS } from './ddic.mjs';
import { Luw } from './store.mjs';
import { RfcError, RFC_RC, RFC_GROUP, toRfc, fromRfc, initial, invalidParameter, logonFailure, abapRuntime, abapException, abapMessage, msg, ret1, ret2, retOld } from './abap.mjs';
import { FUNCTIONS } from './fm/index.mjs';

const LANGS = { EN: 'E', E: 'E', DE: 'D', D: 'D' };

/* scalar type spec 'C 18', 'P 13.3', 'N 10' */
const scalar = spec => { const m = /^([CNDTPIX])\s+(\d+)(?:\.(\d+))?$/.exec(spec); return { type: m[1], len: +m[2], dec: m[3] ? +m[3] : 0 }; };

/* a function's parameter list normalised: { name, dir: I|E|C|T, struct?, field?, optional, default, text } */
function prepare(def) {
  def.params = def.params.map(p => {
    const out = { optional: false, ...p };
    if (p.struct) {
      if (!STRUCTS[p.struct]) { throw new Error(`${def.name}.${p.name}: unknown structure ${p.struct}`); }
      out.fields = STRUCTS[p.struct];
    } else {
      out.field = { name: p.name, ...scalar(p.type), text: p.text || p.name };
    }
    if (p.dir === 'T' || p.dir === 'E' || p.dir === 'C') { out.optional = true; }
    return out;
  });
  def.byName = Object.fromEntries(def.params.map(p => [p.name, p]));
  return def;
}
const REGISTRY = Object.fromEntries(FUNCTIONS.map(d => [d.name, prepare(d)]));

let connSeq = 0;

export class EccSystem extends EventEmitter {
  constructor({ store, settings = () => ({}), clock = () => new Date() }) {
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

  get functions() { return REGISTRY; }
  cfg() { return { sid: 'EC1', client: '100', sysnr: '00', users: [], ...this.settings() }; }

  /* ── logon ──────────────────────────────────────────────────────────────────────────────── */
  open({ user = '', passwd = '', client = '', lang = 'EN', remote = '' } = {}) {
    const c = this.cfg();
    const fail = m => { this.stats.logonFailures++; this.emit('logon', { ok: false, user, remote, message: m }); throw logonFailure(m); };
    const cl = String(client ?? '').trim();
    if (!cl) { fail('Client is missing'); }
    if (cl !== String(c.client)) { fail(`Client ${cl} is not available in this system`); }
    const u = String(user || '').toUpperCase();
    const def = (c.users || []).find(x => String(x.user).toUpperCase() === u);
    if (!u || !def) { fail('Name or password is incorrect (repeat logon)'); }
    if (def.locked || this.lockedUsers.has(u)) { fail('User is locked. Please notify the person responsible'); }
    if (String(def.password ?? '') !== String(passwd ?? '')) {
      const n = (this.failedLogons.get(u) || 0) + 1;
      this.failedLogons.set(u, n);
      if (n >= (+c.failedLogonLimit || 5)) { this.lockedUsers.add(u); }
      fail('Name or password is incorrect (repeat logon)');
    }
    const L = LANGS[String(lang || 'EN').toUpperCase()];
    if (!L) { fail(`Language ${lang} is not installed`); }
    this.failedLogons.delete(u);
    const conn = { id: ++connSeq, user: u, client: cl, lang: L, role: def.role || 'full', remote, luw: new Luw(this.store), locks: new Set(), calls: 0, openedAt: this.clock(), lastAt: this.clock(), last: null };
    this.connections.set(conn.id, conn);
    this.stats.logons++;
    this.emit('open', conn);
    return conn;
  }

  unlockUser(user) { const u = String(user).toUpperCase(); this.lockedUsers.delete(u); this.failedLogons.delete(u); }

  close(conn) {
    if (!this.connections.has(conn.id)) { return; }
    const lost = conn.luw.rollback();
    this.releaseLocks(conn);
    this.connections.delete(conn.id);
    this.emit('close', { conn, lost });
  }

  /* ── enqueue ────────────────────────────────────────────────────────────────────────────── */
  /* take an exclusive lock; returns null or the owner's user when someone else holds it */
  lock(conn, object, arg) {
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
  releaseLocks(conn) {
    if (!conn.locks.size) { return; }
    for (const k of conn.locks) { const l = this.locks.get(k); if (l && l.conn === conn.id) { this.locks.delete(k); } }
    conn.locks.clear();
    this.emit('locks');
  }
  /* a lock held by a simulated SAP GUI user (Live View / tests: "someone has the order open in CO02") */
  foreignLock(object, arg, user = 'PLANNER01') {
    const key = `${object}|${arg}`;
    this.locks.set(key, { conn: 0, user, object, arg, at: this.clock() });
    this.emit('locks');
  }
  dropLock(object, arg) { this.locks.delete(`${object}|${arg}`); this.emit('locks'); }

  /* ── LUW end ────────────────────────────────────────────────────────────────────────────── */
  commit(conn, wait = false) {
    const c = this.cfg();
    const n = conn.luw.dirty;
    if (n && +c.updateFailureRate > 0 && Math.random() < +c.updateFailureRate) {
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
  rollback(conn) {
    const n = conn.luw.rollback();
    this.releaseLocks(conn);
    this.stats.rollbacks++;
    this.emit('rollback', { conn, rows: n });
  }

  /* ── calling ────────────────────────────────────────────────────────────────────────────── */
  call(conn, name, parameters = {}, options = {}) {
    const fname = String(name || '').toUpperCase();
    conn.calls++; conn.lastAt = this.clock(); conn.last = fname;
    this.stats.calls++;
    try {
      const def = REGISTRY[fname];
      if (!def) {
        throw new RfcError({ name: 'ABAPError', group: RFC_GROUP.ABAP_RUNTIME_FAILURE, code: RFC_RC.RFC_ABAP_RUNTIME_FAILURE, key: 'FU_NOT_FOUND', message: `ID:FL Type:E Number:046 ${fname}`, abapMsgClass: 'FL', abapMsgType: 'E', abapMsgNumber: '046', abapMsgV1: fname });
      }
      if (parameters === null || typeof parameters !== 'object' || Array.isArray(parameters)) { throw invalidParameter('parameters must be an object'); }
      const p = this._imports(def, parameters);
      const ctx = { p, conn, sys: this, luw: conn.luw, store: this.store, now: this.clock(), settings: this.cfg() };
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
      const am = +ctx.settings.abapMessageRate;
      if (def.write && am > 0 && Math.random() < am) {
        const type = ['E', 'A', 'X'].includes(String(ctx.settings.abapMessageType || '').toUpperCase()) ? String(ctx.settings.abapMessageType).toUpperCase() : 'A';
        throw abapMessage(msg(type, 'ZSIM', '001', 'Simulated MESSAGE type &1 in &2: the session was ended', type, fname));
      }
      const out = def.fn(ctx) || {};
      /* BAPIs that end with their own COMMIT WORK (the production order BAPIs): everything in the LUW is posted */
      if (def.commits && conn.luw.dirty) { this.commit(conn, false); }
      const res = this._exports(def, out, options);
      this.emit('call', { conn, name: fname, ok: true, result: res });
      return res;
    } catch (e) {
      this.stats.errors++;
      const err = e instanceof RfcError ? e : abapRuntime('RFC_ERROR_SYSTEM_FAILURE', `${e.message}`);
      if (!(e instanceof RfcError)) { console.error(`[sap-ecc] ${fname}: ${e.stack}`); }
      /* an ABAP message ends the session: the open LUW is rolled back and the locks go with it */
      if (err.rfc.code === RFC_RC.RFC_ABAP_MESSAGE) { this.stats.abapMessages++; conn.ended = true; this.rollback(conn); }
      this.emit('call', { conn, name: fname, ok: false, error: err.rfc });
      throw err;
    }
  }

  _imports(def, given) {
    const p = {};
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
  _struct(fields, obj, where) {
    if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) { throw invalidParameter(`${where}: structure expected`); }
    const out = {};
    const known = new Set(fields.map(f => f.name));
    for (const k of Object.keys(obj)) { if (!known.has(k.toUpperCase())) { throw invalidParameter(`${where}: field '${k}' not found`); } }
    const up = Object.fromEntries(Object.entries(obj).map(([k, v]) => [k.toUpperCase(), v]));
    for (const f of fields) { out[f.name] = fromRfc(f, up[f.name], `${where}-${f.name}`); }
    return out;
  }
  _in(par, v, where) {
    if (par.dir === 'T') {
      if (!Array.isArray(v)) { throw invalidParameter(`${where}: table (array) expected`); }
      return v.map((row, i) => this._struct(par.fields, row, `${where}[${i + 1}]`));
    }
    if (par.fields) { return this._struct(par.fields, v, where); }
    return fromRfc(par.field, v, where);
  }

  _exports(def, out, options = {}) {
    const res = {};
    const skip = new Set((options.notRequested || []).map(s => String(s).toUpperCase()));
    for (const par of def.params) {
      if (par.dir === 'I' || skip.has(par.name)) { continue; }
      const v = out[par.name];
      if (par.dir === 'T') {
        res[par.name] = (v || []).map(r => Object.fromEntries(par.fields.map(f => [f.name, toRfc(f, r[f.name])])));
      } else if (par.fields) {
        res[par.name] = Object.fromEntries(par.fields.map(f => [f.name, toRfc(f, v?.[f.name])]));
      } else {
        res[par.name] = toRfc(par.field, v);
      }
    }
    return res;
  }

  /* metadata in the shape of RFC_GET_FUNCTION_INTERFACE / node-rfc's function description */
  describe(name) {
    const def = REGISTRY[String(name).toUpperCase()];
    if (!def) { return null; }
    return {
      name: def.name, text: def.text, write: !!def.write,
      parameters: def.params.map(p => ({
        name: p.name, direction: { I: 'RFC_IMPORT', E: 'RFC_EXPORT', C: 'RFC_CHANGING', T: 'RFC_TABLES' }[p.dir],
        type: p.struct || `${p.field.type} ${p.field.len}${p.field.dec ? '.' + p.field.dec : ''}`,
        optional: p.optional, default: p.default, text: p.text || '',
        fields: p.fields ? p.fields.map(f => ({ name: f.name, type: f.type, length: f.len, decimals: f.dec, text: f.text })) : undefined
      })),
      exceptions: def.exceptions || []
    };
  }
}
