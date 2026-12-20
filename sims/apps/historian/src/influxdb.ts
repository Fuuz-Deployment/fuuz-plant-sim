/*
 * A minimal InfluxDB 3 HTTP API client:
 *   query    POST /api/v3/query_sql { db, q, format: json }  -> an array of row objects
 *   write    POST /api/v3/write_lp?db=…&precision=nanosecond (line protocol; 204 on success)
 *   databases: GET / POST / PUT / DELETE /api/v3/configure/database, DELETE …/database/retention_period
 * With a token, every request carries "Authorization: Bearer <token>"; the historian's own InfluxDB runs without
 * authentication (sim only), so the token is empty by default.
 *
 * InfluxDB answers timestamps without a zone ("2026-11-24T00:00:00" or "…T00:00:00.874"); they are UTC. iso()
 * turns one into a full ISO string, ms() into epoch milliseconds.
 */

import { decodeDatabases, decodeErrorBody, decodePing, decodeRows, type Row } from './schemas.ts';

export type { Row } from './schemas.ts';

export function iso(t: string): string;
export function iso(t: null | undefined): null | undefined;
export function iso(t: string | null | undefined): string | null | undefined;
export function iso(t: string | null | undefined): string | null | undefined {
  return t === null || t === undefined ? t : /(Z|[+-]\d\d:\d\d)$/.test(t) ? t : `${t}Z`;
}
export function ms(t: string): number;
export function ms(t: null | undefined): null;
export function ms(t: string | null | undefined): number | null;
export function ms(t: string | null | undefined): number | null {
  return t === null || t === undefined ? null : Date.parse(iso(t));
}

/* a refused request: the HTTP status and the body as InfluxDB sent it */
export type InfluxError = Error & { status: number; body: string };
interface Answer { status: number; text: string }
interface CallOptions { body?: string; json?: unknown; timeoutMs?: number | undefined }

export function influxdb({ url = 'http://127.0.0.1:9124', token = '' }: { url?: string; token?: string } = {}) {
  const base = url.replace(/\/+$/, '');
  const auth: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};

  async function call(method: string, path: string, { body, json, timeoutMs = 120000 }: CallOptions = {}): Promise<Answer> {
    const headers: Record<string, string> = { ...auth };
    if (json !== undefined) { headers['content-type'] = 'application/json'; }
    if (body !== undefined) { headers['content-type'] = 'text/plain; charset=utf-8'; }
    const r = await fetch(base + path, { method, headers, body: json !== undefined ? JSON.stringify(json) : body ?? null, signal: AbortSignal.timeout(timeoutMs) });
    return { status: r.status, text: await r.text() };
  }
  const fail = (what: string, r: Answer): InfluxError => {
    let msg: unknown = r.text;
    try {
      const b = decodeErrorBody(JSON.parse(r.text));
      msg = b?.error ? String(b.error) + (b.data ? ' ' + JSON.stringify(b.data).slice(0, 300) : '') : r.text;
    } catch { /* plain text */ }
    return Object.assign(new Error(`InfluxDB ${r.status}: ${String(msg).slice(0, 500)}${what ? ` [${what.slice(0, 200)}]` : ''}`), { status: r.status, body: r.text });
  };

  /* rows as objects; a column that is null in a row is missing from it (InfluxDB leaves nulls out) */
  async function query(db: string, sql: string, { timeoutMs }: { timeoutMs?: number } = {}): Promise<readonly Row[]> {
    const r = await call('POST', '/api/v3/query_sql', { json: { db, q: sql, format: 'json' }, timeoutMs });
    if (r.status !== 200) { throw fail(sql, r); }
    return decodeRows(JSON.parse(r.text || '[]'));
  }

  async function write(db: string, lines: readonly string[]): Promise<void> {
    if (!lines.length) { return; }
    const r = await call('POST', `/api/v3/write_lp?db=${encodeURIComponent(db)}&precision=nanosecond`, { body: lines.join('\n') + '\n' });
    if (r.status !== 204 && r.status !== 200) { throw fail('', r); }
  }

  async function ping(): Promise<boolean> {
    /* short timeout: a port may accept the connection before InfluxDB answers */
    try { const r = await call('GET', '/health', { timeoutMs: 2000 }); return r.status === 200; } catch { return false; }
  }

  async function version(): Promise<Record<string, unknown> | null> {
    try { const r = await call('GET', '/ping', { timeoutMs: 2000 }); return r.status === 200 ? decodePing(JSON.parse(r.text)) : null; } catch { return null; }
  }

  async function databases(): Promise<string[]> {
    const r = await call('GET', '/api/v3/configure/database?format=json');
    if (r.status !== 200) { throw fail('list databases', r); }
    return decodeDatabases(JSON.parse(r.text));
  }

  /* create the database, or set its retention: hours > 0 keeps that many hours, 0 keeps everything */
  async function ensureDatabase(db: string, retentionHours = 0): Promise<void> {
    const period = retentionHours > 0 ? `${Math.ceil(retentionHours)}h` : null;
    if (!(await databases()).includes(db)) {
      const r = await call('POST', '/api/v3/configure/database', { json: period ? { db, retention_period: period } : { db } });
      if (r.status === 200 || r.status === 201 || r.status === 409) { return; }
      throw fail(`create database ${db}`, r);
    }
    const r = period
      ? await call('PUT', '/api/v3/configure/database', { json: { db, retention_period: period } })
      : await call('DELETE', `/api/v3/configure/database/retention_period?db=${encodeURIComponent(db)}`);
    if (r.status >= 300) { throw fail(`retention of ${db}`, r); }
  }

  async function dropDatabase(db: string): Promise<void> {
    const r = await call('DELETE', `/api/v3/configure/database?db=${encodeURIComponent(db)}`);
    if (r.status >= 300 && r.status !== 404) { throw fail(`delete database ${db}`, r); }
  }

  return { url: base, query, write, ping, version, databases, ensureDatabase, dropDatabase };
}

export type Influx = ReturnType<typeof influxdb>;

/* SQL string literal */
export const lit = (s: unknown): string => `'${String(s).replace(/'/g, "''")}'`;
