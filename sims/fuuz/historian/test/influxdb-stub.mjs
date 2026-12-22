/*
 * A stand-in for the historian's InfluxDB 3 HTTP API, for the edge package's tests on machines without InfluxDB:
 * GET /api/v3/query_sql?db=&format=json&q= on the 10 Hz table tag_raw, answering as InfluxDB 3 does (a JSON array of
 * rows, a null column left out of its row, times without a zone; 404 for an unknown database, 400 for SQL errors).
 *
 * It checks every query against the simulator's own schema (sims/apps/historian/src/schema.ts LAYOUT): the database
 * must be the one that holds the table, and every identifier must be a column of the table, an alias the query
 * defines, or SQL. It understands only the two queries the edge package sends (the window's aggregates, the
 * on-prem count) and answers anything else with 400, so a flow that drifts fails here and against a real
 * InfluxDB 3 Core (test/influxdb.e2e.test.mjs) alike.
 */
import http from 'node:http';
import { LAYOUT } from '../../../apps/historian/src/schema.ts';

const SQL_WORDS = new Set(['select', 'from', 'where', 'and', 'or', 'as', 'left', 'join', 'on', 'true', 'group', 'by', 'order', 'interval', 'seconds',
  'case', 'when', 'then', 'else', 'end', 'count', 'avg', 'min', 'max', 'sum', 'first_value', 'last_value', 'stddev_samp', 'date_bin', 'desc', 'asc']);
/* InfluxDB's time format: UTC without a zone, milliseconds only when there are some */
const influxTime = ms => new Date(ms).toISOString().replace(/\.000Z$|Z$/, '');

class SqlError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

function checkSchema(db, sql) {
  const table = (sql.match(/\bFROM\s+(\w+)\s+WHERE|\bFROM\s+(\w+)\s*$/i) || []).slice(1).find(Boolean);
  const layout = LAYOUT[table];
  if (!layout) { throw new SqlError(400, `Error during planning: table 'public.iox.${table}' not found`); }
  if (layout.db !== db) { throw new SqlError(400, `Error during planning: table 'public.iox.${table}' not found (database ${db})`); }
  const text = sql.replace(/'(?:[^']|'')*'/g, "''");
  const aliases = new Set([...text.matchAll(/\bAS\s+(\w+)/gi)].map(m => m[1].toLowerCase()));
  for (const m of text.matchAll(/\)\s*(\w+)\s+(?:LEFT|ON|ORDER|$)/gi)) { aliases.add(m[1].toLowerCase()); }
  const cols = new Set(['time', ...layout.tags, ...layout.fields]);
  for (const [, id] of text.matchAll(/(?<![\w.'])([A-Za-z_]\w*)/g)) {
    const k = id.toLowerCase();
    if (SQL_WORDS.has(k) || aliases.has(k) || cols.has(id) || k === table) { continue; }
    throw new SqlError(400, `Schema error: No field named ${id}. Valid fields are ${[...cols].join(', ')}.`);
  }
}

const AGG = /^SELECT w\.wfrom, w\.wto, a\.ts, a\.site, a\.asset, a\.tag, a\.unit, a\.samples, a\.mean, a\.vmin, a\.vmax, a\.opening, a\.closing, a\.sd, a\.good FROM \(SELECT '([^']+)' AS wfrom, '([^']+)' AS wto\) w LEFT JOIN \(SELECT date_bin\(INTERVAL '(\d+) seconds', time\) AS ts, site, asset, tag, last_value\(unit ORDER BY time\) AS unit, count\(\*\) AS samples, avg\(value\) AS mean, min\(value\) AS vmin, max\(value\) AS vmax, first_value\(value ORDER BY time\) AS opening, last_value\(value ORDER BY time\) AS closing, stddev_samp\(value\) AS sd, sum\(CASE WHEN quality = 'GOOD' THEN 1 ELSE 0 END\) AS good FROM tag_raw WHERE time >= '([^']+)' AND time < '([^']+)' GROUP BY 1, site, asset, tag\) a ON true ORDER BY a\.tag, a\.ts$/;
const COUNT = /^SELECT count\(\*\) AS n, min\(time\) AS oldest, max\(time\) AS newest FROM tag_raw$/;

/* rows: { ts (ms), site, asset, tag, value, unit, quality }, as the high-rate model generates them */
function answer(rows, sql) {
  let m;
  if ((m = sql.match(AGG))) {
    const [, wfrom, wto, bucket, from, to] = m;
    const a = Date.parse(from), b = Date.parse(to), step = Number(bucket) * 1000;
    if (Number.isNaN(a) || Number.isNaN(b)) { throw new SqlError(400, 'Arrow error: Parser error: invalid timestamp'); }
    const groups = new Map();
    for (const r of rows) {
      if (r.ts < a || r.ts >= b) { continue; }
      const ts = Math.floor(r.ts / step) * step;
      const k = `${r.tag}\u0000${ts}\u0000${r.site}\u0000${r.asset}`;
      if (!groups.has(k)) { groups.set(k, { ts, site: r.site, asset: r.asset, tag: r.tag, rows: [] }); }
      groups.get(k).rows.push(r);
    }
    const out = [...groups.values()].sort((x, y) => (x.tag < y.tag ? -1 : x.tag > y.tag ? 1 : x.ts - y.ts)).map(g => {
      const s = g.rows.sort((x, y) => x.ts - y.ts), v = s.map(r => r.value), n = v.length;
      const mean = v.reduce((x, y) => x + y, 0) / n;
      const row = { wfrom, wto, ts: influxTime(g.ts), site: g.site, asset: g.asset, tag: g.tag, unit: s[n - 1].unit, samples: n, mean,
        vmin: Math.min(...v), vmax: Math.max(...v), opening: v[0], closing: v[n - 1], good: s.filter(r => r.quality === 'GOOD').length };
      if (n > 1) { row.sd = Math.sqrt(v.reduce((x, y) => x + (y - mean) ** 2, 0) / (n - 1)); }
      return row;
    });
    return out.length ? out : [{ wfrom, wto }];
  }
  if (COUNT.test(sql)) {
    if (!rows.length) { return [{ n: 0 }]; }
    let lo = Infinity, hi = -Infinity;
    for (const r of rows) { if (r.ts < lo) { lo = r.ts; } if (r.ts > hi) { hi = r.ts; } }
    return [{ n: rows.length, oldest: influxTime(lo), newest: influxTime(hi) }];
  }
  throw new SqlError(400, `the stand-in does not understand this query: ${sql.slice(0, 200)}`);
}

export async function startInfluxStub({ rows = [] } = {}) {
  const dbs = new Set(Object.values(LAYOUT).map(l => l.db));
  const queries = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method !== 'GET' || u.pathname !== '/api/v3/query_sql') { send(404, { error: `not found: ${req.method} ${u.pathname}` }); return; }
    const db = u.searchParams.get('db') || '', q = u.searchParams.get('q') || '';
    queries.push({ db, q });
    if (u.searchParams.get('format') !== 'json') { send(400, { error: 'format must be json here' }); return; }
    if (!dbs.has(db)) { send(404, { error: `database not found: ${db}` }); return; }
    try { checkSchema(db, q); send(200, answer(rows, q)); } catch (e) { send(e.status || 500, { error: e.message }); }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, queries, close: () => new Promise(r => server.close(r)) };
}
