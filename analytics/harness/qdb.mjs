/*
 * qdb.mjs — the three QuestDB operations the edge flow has, with the questdb driver's shapes:
 *   query({ query, parameters: [{ value }] })  → rows          (PG wire, $1..$n)
 *   writeRaw({ data })                          → ILP text      (HTTP /write?precision=ms)
 *   status()                                    → { up, lastError }
 * plus applyDdl() (contracts/questdb.sql, idempotent), which the gateway setup does once.
 *
 * Node-postgres returns TIMESTAMP as a JS Date in the process time zone: run with TZ=UTC
 * (contracts/questdb-notes.md). Dates are normalised to ISO strings here so the JSONata sees exactly
 * what a JSON-speaking driver would hand it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DDL_CANDIDATES = [path.join(HERE, '..', '..', 'contracts', 'questdb.sql'), path.join(HERE, '..', 'contracts', 'questdb.sql')];

/* split a SQL file into statements (no semicolons inside strings in the contract DDL) */
export function splitStatements(text) {
  return text.split('\n').filter(l => !/^\s*--/.test(l)).join('\n').split(';').map(s => s.trim()).filter(Boolean);
}

const normRow = r => {
  const o = {};
  for (const [k, v] of Object.entries(r)) { o[k] = v instanceof Date ? v.toISOString() : v; }
  return o;
};

export class Qdb {
  constructor({ http = process.env.QDB_HTTP || 'http://localhost:9600', pgUrl = process.env.QDB_PG || 'postgres://admin:quest@localhost:9601/qdb' } = {}) {
    this.http = http.replace(/\/$/, '');
    this.pool = new pg.Pool({ connectionString: pgUrl, max: 4, idleTimeoutMillis: 30000 });
    this.pool.on('error', e => { this.lastError = e.message; });
    this.lastError = null;
    this.up = false;
  }

  async query({ query, parameters = [] }) {
    try {
      const r = await this.pool.query({ text: query, values: parameters.map(p => p.value) });
      this.up = true;
      return r.rows.map(normRow);
    } catch (e) {
      this.lastError = e.message;
      if (/ECONNREFUSED|ENOTFOUND|timeout|terminat/i.test(e.message)) { this.up = false; }
      throw e;
    }
  }

  async writeRaw({ data }) {
    if (!data) { return { lines: 0 }; }
    const r = await fetch(this.http + '/write?precision=ms', { method: 'POST', body: data, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    if (r.status !== 204) {
      const t = await r.text();
      this.lastError = 'ILP ' + r.status + ': ' + t.slice(0, 300);
      throw new Error(this.lastError);
    }
    return { lines: data.split('\n').filter(Boolean).length };
  }

  async exec(sql) {
    const r = await fetch(this.http + '/exec?query=' + encodeURIComponent(sql));
    const j = await r.json();
    if (j.error) { throw new Error(j.error + ' in: ' + sql.slice(0, 120)); }
    return j;
  }

  async status() {
    try { await this.pool.query('SELECT 1'); this.up = true; } catch (e) { this.up = false; this.lastError = e.message; }
    return { up: this.up, lastError: this.lastError };
  }

  async applyDdl() {
    const file = DDL_CANDIDATES.find(f => fs.existsSync(f));
    if (!file) { throw new Error('contracts/questdb.sql not found'); }
    const stmts = splitStatements(fs.readFileSync(file, 'utf8'));
    for (const s of stmts) { await this.exec(s); }
    return stmts.length;
  }

  /* WAL tables apply asynchronously: wait until a table has no pending WAL transactions */
  async waitApplied(table, timeoutMs = 20000) {
    const t0 = Date.now();
    for (;;) {
      const rows = await this.query({ query: 'SELECT writerTxn, sequencerTxn FROM wal_tables() WHERE name = $1', parameters: [{ value: table }] });
      if (!rows.length || Number(rows[0].writerTxn) >= Number(rows[0].sequencerTxn)) { return true; }
      if (Date.now() - t0 > timeoutMs) { return false; }
      await new Promise(r => setTimeout(r, 50));
    }
  }

  async close() { await this.pool.end().catch(() => {}); }
}
