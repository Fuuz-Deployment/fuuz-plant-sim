/*
 * The database: every TABLES entry as a real SQLite table (so `sqlite3 /data/ecc.sqlite` shows ECC
 * tables), mirrored in memory for fast reads. Changes never go straight to the database: a BAPI
 * writes into its connection's LUW (an overlay), and only BAPI_TRANSACTION_COMMIT moves the overlay
 * into SQLite, in one transaction. Rollback, a closed connection or an update failure drops it.
 *
 * Number ranges are the exception, as in ECC: a number drawn is gone even when the LUW is rolled
 * back, so order and document numbers can have gaps.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { TABLES, keyFields } from './ddic.mjs';
import { initial } from './abap.mjs';

/* node:sqlite is still flagged experimental in Node 22; keep its one-line warning out of the logs */
const require = createRequire(import.meta.url);
const quiet = () => {
  const orig = process.emitWarning;
  process.emitWarning = (w, ...a) => { if (String(w?.message ?? w).includes('SQLite')) { return; } orig.call(process, w, ...a); };
  try { return require('node:sqlite'); } finally { process.emitWarning = orig; }
};
const { DatabaseSync } = quiet();

const KEYS = Object.fromEntries(Object.keys(TABLES).map(t => [t, keyFields(t)]));
export const keyOf = (tab, row) => KEYS[tab].map(k => row[k] ?? '').join('|');
const colType = f => (f.type === 'P' ? 'REAL' : f.type === 'I' ? 'INTEGER' : 'TEXT');

/* fill a row with every field (initial values) and drop unknown fields */
export function normalize(tab, row) {
  const out = {};
  for (const f of TABLES[tab].fields) {
    const v = row[f.name];
    if (v === undefined || v === null) { out[f.name] = initial(f); continue; }
    if (f.type === 'N') { out[f.name] = String(v).padStart(f.len, '0'); continue; }
    if (f.type === 'P' || f.type === 'I') { out[f.name] = +v || 0; continue; }
    out[f.name] = String(v);
  }
  return out;
}

export class Store {
  constructor(file) {
    this.file = file;
    if (file !== ':memory:') { fs.mkdirSync(path.dirname(file), { recursive: true }); }
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    this.db.exec('CREATE TABLE IF NOT EXISTS SIM_META (K TEXT PRIMARY KEY, V TEXT)');
    for (const [tab, def] of Object.entries(TABLES)) {
      const cols = def.fields.map(f => `"${f.name}" ${colType(f)}`).join(', ');
      this.db.exec(`CREATE TABLE IF NOT EXISTS "${tab}" (${cols}, PRIMARY KEY (${KEYS[tab].map(k => `"${k}"`).join(', ')}))`);
    }
    this.stmts = {};
    this.load();
  }

  load() {
    this.base = new Map();
    for (const tab of Object.keys(TABLES)) {
      const m = new Map();
      for (const r of this.db.prepare(`SELECT * FROM "${tab}"`).all()) { const row = normalize(tab, r); m.set(keyOf(tab, row), row); }
      this.base.set(tab, m);
    }
  }

  meta(k, v) {
    if (v === undefined) { return this.db.prepare('SELECT V FROM SIM_META WHERE K = ?').get(k)?.V ?? null; }
    this.db.prepare('INSERT OR REPLACE INTO SIM_META (K, V) VALUES (?, ?)').run(k, String(v));
    return v;
  }
  isEmpty() { return !this.base.get('T001W').size; }
  count(tab) { return this.base.get(tab).size; }

  _put(tab, row) {
    const st = this.stmts['put' + tab] ||= this.db.prepare(`INSERT OR REPLACE INTO "${tab}" (${TABLES[tab].fields.map(f => `"${f.name}"`).join(', ')}) VALUES (${TABLES[tab].fields.map(() => '?').join(', ')})`);
    st.run(...TABLES[tab].fields.map(f => row[f.name]));
  }
  _del(tab, row) {
    const st = this.stmts['del' + tab] ||= this.db.prepare(`DELETE FROM "${tab}" WHERE ${KEYS[tab].map(k => `"${k}" = ?`).join(' AND ')}`);
    st.run(...KEYS[tab].map(k => row[k]));
  }

  /* apply a LUW's overlay atomically; returns the number of rows written */
  apply(overlay) {
    let n = 0;
    this.db.exec('BEGIN');
    try {
      for (const [tab, rows] of overlay) {
        for (const [k, row] of rows) {
          if (row === null) { const old = this.base.get(tab).get(k); if (old) { this._del(tab, old); } } else { this._put(tab, row); }
          n++;
        }
      }
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    for (const [tab, rows] of overlay) {
      const m = this.base.get(tab);
      for (const [k, row] of rows) { if (row === null) { m.delete(k); } else { m.set(k, row); } }
    }
    return n;
  }

  /* write rows straight in (seeding) */
  bulk(rowsByTable) {
    const ov = new Map();
    for (const [tab, rows] of Object.entries(rowsByTable)) {
      const m = new Map();
      for (const r of rows) { const row = normalize(tab, r); m.set(keyOf(tab, row), row); }
      ov.set(tab, m);
    }
    return this.apply(ov);
  }

  wipe() {
    this.db.exec('BEGIN');
    for (const tab of Object.keys(TABLES)) { this.db.exec(`DELETE FROM "${tab}"`); }
    this.db.exec('DELETE FROM SIM_META');
    this.db.exec('COMMIT');
    this.load();
  }

  /*
   * Draw the next number from an interval (NRIV), committed at once. Returns the number padded to
   * the interval's width, or null when the interval is exhausted.
   */
  nextNumber(object, nrrangenr = '01', subobject = '', year = '0000') {
    const k = [object, subobject, nrrangenr, year].join('|');
    const m = this.base.get('NRIV');
    const iv = m.get(k);
    if (!iv) { return null; }
    const width = iv.FROMNUMBER.length;
    const cur = BigInt(iv.NRLEVEL === '' || /^0+$/.test(iv.NRLEVEL) ? BigInt(iv.FROMNUMBER) - 1n : BigInt(iv.NRLEVEL));
    const next = cur + 1n;
    if (next > BigInt(iv.TONUMBER)) { return null; }
    const row = { ...iv, NRLEVEL: next.toString().padStart(width, '0') };
    this._put('NRIV', row);
    m.set(k, row);
    return row.NRLEVEL;
  }

  close() { try { this.db.close(); } catch { /* already closed */ } }
}

/*
 * One logical unit of work: reads see the database plus this LUW's own changes; writes stay here
 * until commit.
 */
export class Luw {
  constructor(store) { this.store = store; this.overlay = new Map(); }
  get dirty() { let n = 0; for (const m of this.overlay.values()) { n += m.size; } return n; }
  _ov(tab) { let m = this.overlay.get(tab); if (!m) { m = new Map(); this.overlay.set(tab, m); } return m; }

  get(tab, key) {
    const k = typeof key === 'string' ? key : keyOf(tab, key);
    const ov = this.overlay.get(tab);
    if (ov && ov.has(k)) { return ov.get(k); }
    return this.store.base.get(tab).get(k) || null;
  }
  /* every row (merged), in key order, optionally filtered */
  select(tab, pred = null) {
    const ov = this.overlay.get(tab);
    const base = this.store.base.get(tab);
    const out = [];
    const keys = ov ? new Set([...base.keys(), ...ov.keys()]) : base.keys();
    for (const k of keys) {
      const r = ov && ov.has(k) ? ov.get(k) : base.get(k);
      if (r && (!pred || pred(r))) { out.push(r); }
    }
    return ov ? out.sort((a, b) => (keyOf(tab, a) < keyOf(tab, b) ? -1 : 1)) : out;
  }
  insert(tab, row) {
    const r = normalize(tab, row);
    const k = keyOf(tab, r);
    if (this.get(tab, k)) { throw new Error(`duplicate key ${tab} ${k}`); }
    this._ov(tab).set(k, r);
    return r;
  }
  update(tab, row, patch = {}) {
    const k = keyOf(tab, row);
    const cur = this.get(tab, k);
    if (!cur) { throw new Error(`no row ${tab} ${k}`); }
    const r = normalize(tab, { ...cur, ...patch });
    this._ov(tab).set(k, r);
    return r;
  }
  upsert(tab, row) { const r = normalize(tab, row); this._ov(tab).set(keyOf(tab, r), r); return r; }
  delete(tab, row) { this._ov(tab).set(keyOf(tab, row), null); }

  /* a savepoint inside the LUW (testruns, one failed time ticket among several) */
  savepoint() { return new Map([...this.overlay].map(([t, m]) => [t, new Map(m)])); }
  restore(sp) { this.overlay = sp; }

  commit() { const n = this.store.apply(this.overlay); this.overlay = new Map(); return n; }
  rollback() { const n = this.dirty; this.overlay = new Map(); return n; }
}
