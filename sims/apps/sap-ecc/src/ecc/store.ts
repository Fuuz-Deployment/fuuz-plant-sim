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
import type { DatabaseSync as Database, StatementSync } from 'node:sqlite';
import { TABLES, keyFields } from './ddic.ts';
import type { Row, RowInput, TableName, TableRow, Value } from './ddic.ts';
import { initial } from './abap.ts';

/* node:sqlite is still flagged experimental in Node 22; keep its one-line warning out of the logs */
const require = createRequire(import.meta.url);
const quiet = (): typeof import('node:sqlite') => {
  const orig = process.emitWarning;
  process.emitWarning = ((w: string | Error, ...a: unknown[]): void => {
    if (String((w as { message?: unknown } | null)?.message ?? w).includes('SQLite')) { return; }
    (orig as (w: string | Error, ...a: unknown[]) => void).call(process, w, ...a);
  }) as typeof process.emitWarning;
  try { return require('node:sqlite') as typeof import('node:sqlite'); } finally { process.emitWarning = orig; }
};
const { DatabaseSync } = quiet();

const TABLE_NAMES = Object.keys(TABLES) as TableName[];
const KEYS = Object.fromEntries(TABLE_NAMES.map(t => [t, keyFields(t)])) as Record<TableName, string[]>;
/* a row's key: its key fields joined with '|' (any object with those fields will do) */
export type KeyLike = Readonly<Record<string, unknown>>;
export const keyOf = (tab: TableName, row: KeyLike): string => KEYS[tab].map(k => row[k] ?? '').join('|');
const colType = (f: { type: string }): string => (f.type === 'P' ? 'REAL' : f.type === 'I' ? 'INTEGER' : 'TEXT');

/* fill a row with every field (initial values) and drop unknown fields */
export function normalize<T extends TableName>(tab: T, row: RowInput<TableRow<T>> | KeyLike): TableRow<T> {
  const src = row as KeyLike;
  const out: Record<string, Value> = {};
  for (const f of TABLES[tab].fields) {
    const v = src[f.name];
    if (v === undefined || v === null) { out[f.name] = initial(f); continue; }
    if (f.type === 'N') { out[f.name] = String(v).padStart(f.len, '0'); continue; }
    if (f.type === 'P' || f.type === 'I') { out[f.name] = +(v as number) || 0; continue; }
    out[f.name] = String(v);
  }
  return out as TableRow<T>;
}

/* the overlay of a LUW: table -> key -> row (null = deleted) */
export type Overlay = Map<TableName, Map<string, Row | null>>;

export class Store {
  file: string;
  db: Database;
  stmts: Record<string, StatementSync>;
  base!: Map<TableName, Map<string, Row>>;

  constructor(file: string) {
    this.file = file;
    if (file !== ':memory:') { fs.mkdirSync(path.dirname(file), { recursive: true }); }
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    this.db.exec('CREATE TABLE IF NOT EXISTS SIM_META (K TEXT PRIMARY KEY, V TEXT)');
    for (const tab of TABLE_NAMES) {
      const def = TABLES[tab];
      const cols = def.fields.map(f => `"${f.name}" ${colType(f)}`).join(', ');
      this.db.exec(`CREATE TABLE IF NOT EXISTS "${tab}" (${cols}, PRIMARY KEY (${KEYS[tab].map(k => `"${k}"`).join(', ')}))`);
    }
    this.stmts = {};
    this.load();
  }

  load(): void {
    this.base = new Map();
    for (const tab of TABLE_NAMES) {
      const m = new Map<string, Row>();
      for (const r of this.db.prepare(`SELECT * FROM "${tab}"`).all()) { const row = normalize(tab, r as KeyLike); m.set(keyOf(tab, row), row); }
      this.base.set(tab, m);
    }
  }

  /* the rows of one table (every table has its map once load() ran) */
  rows(tab: TableName): Map<string, Row> { return this.base.get(tab)!; }

  meta(k: string): string | null;
  meta(k: string, v: unknown): unknown;
  meta(k: string, v?: unknown): unknown {
    if (v === undefined) { return (this.db.prepare('SELECT V FROM SIM_META WHERE K = ?').get(k) as { V?: string } | undefined)?.V ?? null; }
    this.db.prepare('INSERT OR REPLACE INTO SIM_META (K, V) VALUES (?, ?)').run(k, String(v));
    return v;
  }
  isEmpty(): boolean { return !this.rows('T001W').size; }
  count(tab: TableName): number { return this.rows(tab).size; }

  _put(tab: TableName, row: Row): void {
    const st = this.stmts['put' + tab] ||= this.db.prepare(`INSERT OR REPLACE INTO "${tab}" (${TABLES[tab].fields.map(f => `"${f.name}"`).join(', ')}) VALUES (${TABLES[tab].fields.map(() => '?').join(', ')})`);
    st.run(...TABLES[tab].fields.map(f => row[f.name] as Value));
  }
  _del(tab: TableName, row: Row): void {
    const st = this.stmts['del' + tab] ||= this.db.prepare(`DELETE FROM "${tab}" WHERE ${KEYS[tab].map(k => `"${k}" = ?`).join(' AND ')}`);
    st.run(...KEYS[tab].map(k => row[k] as Value));
  }

  /* apply a LUW's overlay atomically, with SIM_META entries in the same transaction; returns the number of rows written */
  apply(overlay: Overlay, meta: Readonly<Record<string, string>> = {}): number {
    let n = 0;
    this.db.exec('BEGIN');
    try {
      for (const [k, v] of Object.entries(meta)) { this.db.prepare('INSERT OR REPLACE INTO SIM_META (K, V) VALUES (?, ?)').run(k, v); }
      for (const [tab, rows] of overlay) {
        for (const [k, row] of rows) {
          if (row === null) { const old = this.rows(tab).get(k); if (old) { this._del(tab, old); } } else { this._put(tab, row); }
          n++;
        }
      }
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    for (const [tab, rows] of overlay) {
      const m = this.rows(tab);
      for (const [k, row] of rows) { if (row === null) { m.delete(k); } else { m.set(k, row); } }
    }
    return n;
  }

  /* write rows straight in (seeding) */
  bulk(rowsByTable: Partial<Record<TableName, readonly KeyLike[]>>): number {
    const ov: Overlay = new Map();
    for (const [tab, rows] of Object.entries(rowsByTable) as [TableName, readonly KeyLike[]][]) {
      const m = new Map<string, Row | null>();
      for (const r of rows) { const row = normalize(tab, r); m.set(keyOf(tab, row), row); }
      ov.set(tab, m);
    }
    return this.apply(ov);
  }

  wipe(): void {
    this.db.exec('BEGIN');
    for (const tab of TABLE_NAMES) { this.db.exec(`DELETE FROM "${tab}"`); }
    this.db.exec('DELETE FROM SIM_META');
    this.db.exec('COMMIT');
    this.load();
  }

  /*
   * Draw the next number from an interval (NRIV), committed at once. Returns the number padded to
   * the interval's width, or null when the interval is exhausted. A year without an interval of its own gets
   * one like the latest earlier year's, as the copy at the end of a fiscal year makes it.
   */
  nextNumber(object: string, nrrangenr = '01', subobject = '', year = '0000'): string | null {
    const k = [object, subobject, nrrangenr, year].join('|');
    const m = this.rows('NRIV');
    let iv = m.get(k) as TableRow<'NRIV'> | undefined;
    if (!iv) {
      const last = ([...m.values()] as TableRow<'NRIV'>[]).filter(r => r.OBJECT === object && r.SUBOBJECT === subobject && r.NRRANGENR === nrrangenr && r.TOYEAR !== '0000' && r.TOYEAR < year)
        .reduce<TableRow<'NRIV'> | null>((a, r) => (a && a.TOYEAR > r.TOYEAR ? a : r), null);
      if (!last) { return null; }
      iv = { ...last, TOYEAR: year, NRLEVEL: '' };
    }
    const width = iv.FROMNUMBER.length;
    const cur = BigInt(iv.NRLEVEL === '' || /^0+$/.test(iv.NRLEVEL) ? BigInt(iv.FROMNUMBER) - 1n : BigInt(iv.NRLEVEL));
    const next = cur + 1n;
    if (next > BigInt(iv.TONUMBER)) { return null; }
    const row = { ...iv, NRLEVEL: next.toString().padStart(width, '0') };
    this._put('NRIV', row);
    m.set(k, row);
    return row.NRLEVEL;
  }

  close(): void { try { this.db.close(); } catch { /* already closed */ } }
}

/*
 * One logical unit of work: reads see the database plus this LUW's own changes; writes stay here
 * until commit.
 */
export class Luw {
  store: Store;
  overlay: Overlay;
  constructor(store: Store) { this.store = store; this.overlay = new Map(); }
  get dirty(): number { let n = 0; for (const m of this.overlay.values()) { n += m.size; } return n; }
  _ov(tab: TableName): Map<string, Row | null> { let m = this.overlay.get(tab); if (!m) { m = new Map(); this.overlay.set(tab, m); } return m; }

  get<T extends TableName>(tab: T, key: string | KeyLike): TableRow<T> | null {
    const k = typeof key === 'string' ? key : keyOf(tab, key);
    const ov = this.overlay.get(tab);
    if (ov && ov.has(k)) { return ov.get(k) as TableRow<T> | null; }
    return (this.store.rows(tab).get(k) || null) as TableRow<T> | null;
  }
  /* every row (merged), in key order, optionally filtered */
  select<T extends TableName>(tab: T, pred: ((r: TableRow<T>) => boolean) | null = null): TableRow<T>[] {
    const ov = this.overlay.get(tab);
    const base = this.store.rows(tab);
    const out: TableRow<T>[] = [];
    const keys = ov ? new Set([...base.keys(), ...ov.keys()]) : base.keys();
    for (const k of keys) {
      const r = (ov && ov.has(k) ? ov.get(k) : base.get(k)) as TableRow<T> | null | undefined;
      if (r && (!pred || pred(r))) { out.push(r); }
    }
    return ov ? out.sort((a, b) => (keyOf(tab, a) < keyOf(tab, b) ? -1 : 1)) : out;
  }
  insert<T extends TableName>(tab: T, row: RowInput<TableRow<T>>): TableRow<T> {
    const r = normalize(tab, row);
    const k = keyOf(tab, r);
    if (this.get(tab, k)) { throw new Error(`duplicate key ${tab} ${k}`); }
    this._ov(tab).set(k, r);
    return r;
  }
  update<T extends TableName>(tab: T, row: KeyLike, patch: RowInput<TableRow<T>> = {}): TableRow<T> {
    const k = keyOf(tab, row);
    const cur = this.get(tab, k);
    if (!cur) { throw new Error(`no row ${tab} ${k}`); }
    const r = normalize(tab, { ...cur, ...patch });
    this._ov(tab).set(k, r);
    return r;
  }
  upsert<T extends TableName>(tab: T, row: RowInput<TableRow<T>>): TableRow<T> { const r = normalize(tab, row); this._ov(tab).set(keyOf(tab, r), r); return r; }
  delete(tab: TableName, row: KeyLike): void { this._ov(tab).set(keyOf(tab, row), null); }

  /* a savepoint inside the LUW (testruns, one failed time ticket among several) */
  savepoint(): Overlay { return new Map([...this.overlay].map(([t, m]) => [t, new Map(m)])); }
  restore(sp: Overlay): void { this.overlay = sp; }

  commit(): number { const n = this.store.apply(this.overlay); this.overlay = new Map(); return n; }
  rollback(): number { const n = this.dirty; this.overlay = new Map(); return n; }
}
