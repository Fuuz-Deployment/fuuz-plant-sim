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

export const iso = t => (t === null || t === undefined ? t : /(Z|[+-]\d\d:\d\d)$/.test(t) ? t : `${t}Z`);
export const ms = t => (t === null || t === undefined ? null : Date.parse(iso(t)));

export function influxdb({ url = 'http://127.0.0.1:9124', token = '' } = {}) {
  const base = url.replace(/\/+$/, '');
  const auth = token ? { authorization: `Bearer ${token}` } : {};

  async function call(method, path, { body, json, timeoutMs = 120000 } = {}) {
    const headers = { ...auth };
    if (json !== undefined) { headers['content-type'] = 'application/json'; }
    if (body !== undefined) { headers['content-type'] = 'text/plain; charset=utf-8'; }
    const r = await fetch(base + path, { method, headers, body: json !== undefined ? JSON.stringify(json) : body, signal: AbortSignal.timeout(timeoutMs) });
    return { status: r.status, text: await r.text() };
  }
  const fail = (what, r) => {
    let msg = r.text;
    try { const b = JSON.parse(r.text); msg = b.error ? b.error + (b.data ? ' ' + JSON.stringify(b.data).slice(0, 300) : '') : r.text; } catch { /* plain text */ }
    return Object.assign(new Error(`InfluxDB ${r.status}: ${String(msg).slice(0, 500)}${what ? ` [${what.slice(0, 200)}]` : ''}`), { status: r.status, body: r.text });
  };

  /* rows as objects; a column that is null in a row is missing from it (InfluxDB leaves nulls out) */
  async function query(db, sql, { timeoutMs } = {}) {
    const r = await call('POST', '/api/v3/query_sql', { json: { db, q: sql, format: 'json' }, timeoutMs });
    if (r.status !== 200) { throw fail(sql, r); }
    return JSON.parse(r.text || '[]');
  }

  async function write(db, lines) {
    if (!lines.length) { return; }
    const r = await call('POST', `/api/v3/write_lp?db=${encodeURIComponent(db)}&precision=nanosecond`, { body: lines.join('\n') + '\n' });
    if (r.status !== 204 && r.status !== 200) { throw fail('', r); }
  }

  async function ping() {
    /* short timeout: a port may accept the connection before InfluxDB answers */
    try { const r = await call('GET', '/health', { timeoutMs: 2000 }); return r.status === 200; } catch { return false; }
  }

  async function version() {
    try { const r = await call('GET', '/ping', { timeoutMs: 2000 }); return r.status === 200 ? JSON.parse(r.text) : null; } catch { return null; }
  }

  async function databases() {
    const r = await call('GET', '/api/v3/configure/database?format=json');
    if (r.status !== 200) { throw fail('list databases', r); }
    return JSON.parse(r.text).map(d => d['iox::database']).filter(d => d && !d.startsWith('_'));
  }

  /* create the database, or set its retention: hours > 0 keeps that many hours, 0 keeps everything */
  async function ensureDatabase(db, retentionHours = 0) {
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

  async function dropDatabase(db) {
    const r = await call('DELETE', `/api/v3/configure/database?db=${encodeURIComponent(db)}`);
    if (r.status >= 300 && r.status !== 404) { throw fail(`delete database ${db}`, r); }
  }

  return { url: base, query, write, ping, version, databases, ensureDatabase, dropDatabase };
}

/* SQL string literal */
export const lit = s => `'${String(s).replace(/'/g, "''")}'`;
