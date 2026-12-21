/* Copied unchanged from Fuuz-Deployment/factory-sim-historian test/stub.mjs at v1.0.1 (the QuestDB historian): the
   edge package still reads QuestDB's /exec API, and the historian simulator (now InfluxDB 3, apps/historian) no longer
   ships this stub. */
/*
 * A stand-in for QuestDB's REST API, for tests on machines without Docker: GET /exec and POST /write with HTTP Basic
 * auth, answering in QuestDB's JSON shapes ({ query, columns, timestamp, dataset, count } / { query, error, position },
 * ILP 204 / 400 { code, message, line, errorId }). It understands the SQL this app's flows and tests send, not SQL in
 * general:
 *
 *   SELECT <*, columns, avg|min|max|first|last|stddev_samp(col) AS a, count() AS a,
 *           sum(CASE WHEN col = 'x' THEN 1 ELSE 0 END) AS a> FROM <table>
 *     [WHERE <col = 'x' | col IN ('x', …) | col ILIKE '%x%' | ts >= '…' | ts < '…' | 1 = 1> AND …]
 *     [LATEST ON ts PARTITION BY a, b] [SAMPLE BY <n><s|m|h|d> [FILL(NULL|PREV|NONE)] ALIGN TO CALENDAR]
 *     [ORDER BY col [DESC], …] [LIMIT n]
 *
 * Plain columns next to aggregates in a SAMPLE BY are its keys (one row per bucket and key), as in QuestDB.
 * Anything else answers 400 like a syntax error, so a flow that drifts from these shapes fails its test here and in
 * the real-QuestDB run (test/questdb.e2e.test.mjs) alike.
 */
import http from 'node:http';

const SCHEMA = {
  tag_history: { ts: 'TIMESTAMP', site: 'SYMBOL', asset: 'SYMBOL', tag: 'SYMBOL', value: 'DOUBLE', unit: 'SYMBOL', quality: 'SYMBOL', source: 'SYMBOL' },
  events: { ts: 'TIMESTAMP', site: 'SYMBOL', asset: 'SYMBOL', tag: 'SYMBOL', kind: 'SYMBOL', state: 'SYMBOL', code: 'SYMBOL', severity: 'INT', message: 'VARCHAR', value: 'DOUBLE', source: 'SYMBOL' },
  tags: { site: 'SYMBOL', asset: 'SYMBOL', tag: 'SYMBOL', unit: 'SYMBOL', description: 'VARCHAR', data_type: 'SYMBOL', decimals: 'INT', range_lo: 'DOUBLE', range_hi: 'DOUBLE',
    alarm_lo: 'DOUBLE', alarm_hi: 'DOUBLE', source_app: 'SYMBOL', source_protocol: 'SYMBOL', source_endpoint: 'VARCHAR', source_address: 'VARCHAR' },
  tag_raw: { ts: 'TIMESTAMP', site: 'SYMBOL', asset: 'SYMBOL', tag: 'SYMBOL', value: 'DOUBLE', unit: 'SYMBOL', quality: 'SYMBOL' }
};
const DEDUP = { tag_history: ['ts', 'site', 'tag'], events: ['ts', 'site', 'asset', 'tag', 'kind', 'state'], tag_raw: ['ts', 'tag'] };
const STEP = { s: 1000, m: 60000, h: 3600000, d: 86400000 };
const iso = ms => new Date(ms).toISOString().replace('Z', '000Z');

class SqlError extends Error { constructor(msg, pos = 0) { super(msg); this.position = pos; } }

/* WHERE: conditions joined by AND */
function parseWhere(text) {
  const conds = [];
  let s = text.trim();
  const lit = () => {
    const m = s.match(/^'((?:[^']|'')*)'/);
    if (!m) { throw new SqlError(`literal expected near "${s.slice(0, 20)}"`); }
    s = s.slice(m[0].length).trim();
    return m[1].replace(/''/g, "'");
  };
  while (s.length) {
    let m;
    if ((m = s.match(/^1\s*=\s*1/))) { s = s.slice(m[0].length).trim(); } else {
      m = s.match(/^(\w+)\s*(>=|<=|=|<|>|IN|ILIKE)\s*/i);
      if (!m) { throw new SqlError(`unexpected token near "${s.slice(0, 20)}"`); }
      s = s.slice(m[0].length);
      const col = m[1], op = m[2].toUpperCase();
      if (op === 'IN') {
        if (s[0] !== '(') { throw new SqlError('( expected'); }
        s = s.slice(1).trim();
        const list = [];
        for (;;) { list.push(lit()); if (s[0] === ',') { s = s.slice(1).trim(); continue; } if (s[0] === ')') { s = s.slice(1).trim(); break; } throw new SqlError(') expected'); }
        conds.push({ col, op, list });
      } else { conds.push({ col, op, v: lit() }); }
    }
    if (!s.length) { break; }
    const a = s.match(/^AND\s+/i);
    if (!a) { throw new SqlError(`unexpected token near "${s.slice(0, 20)}"`); }
    s = s.slice(a[0].length);
  }
  return conds;
}

function test(c, row, types) {
  if (!(c.col in types)) { throw new SqlError(`Invalid column: ${c.col}`); }
  const x = row[c.col];
  if (types[c.col] === 'TIMESTAMP') {
    const t = Date.parse(c.v);
    if (Number.isNaN(t)) { throw new SqlError(`Invalid date [str=${c.v}]`); }
    return c.op === '>=' ? x >= t : c.op === '<' ? x < t : c.op === '>' ? x > t : c.op === '<=' ? x <= t : x === t;
  }
  if (c.op === '=') { return x === c.v; }
  if (c.op === 'IN') { return c.list.includes(x); }
  if (c.op === 'ILIKE') {
    const re = new RegExp('^' + c.v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.') + '$', 'i');
    return x !== null && re.test(String(x));
  }
  throw new SqlError(`operator ${c.op} not supported here`);
}

function parseSelect(list) {
  return list.split(/,(?![^(]*\))/).map(x => x.trim()).map(x => {
    let m;
    if (x === '*') { return { star: true }; }
    if ((m = x.match(/^(avg|min|max|first|last|count|stddev_samp)\((\w*)\)(?:\s+AS\s+(\w+))?$/i))) { return { fn: m[1].toLowerCase(), arg: m[2], name: m[3] || `${m[1]}(${m[2]})` }; }
    if ((m = x.match(/^sum\(CASE WHEN (\w+) = '((?:[^']|'')*)' THEN 1 ELSE 0 END\)(?:\s+AS\s+(\w+))?$/i))) { return { fn: 'countif', arg: m[1], eq: m[2].replace(/''/g, "'"), name: m[3] || 'sum' }; }
    if ((m = x.match(/^(\w+)(?:\s+AS\s+(\w+))?$/i))) { return { col: m[1], name: m[2] || m[1] }; }
    throw new SqlError(`unexpected token [${x}]`);
  });
}

function aggregate(fn, arg, rows, eq) {
  if (fn === 'count') { return rows.length; }
  if (fn === 'countif') { return rows.filter(r => r[arg] === eq).length; }
  const v = rows.map(r => r[arg]).filter(x => x !== null && x !== undefined);
  if (!v.length) { return null; }
  if (fn === 'avg') { return v.reduce((a, b) => a + b, 0) / v.length; }
  if (fn === 'min') { return v.reduce((a, b) => (b < a ? b : a)); }
  if (fn === 'max') { return v.reduce((a, b) => (b > a ? b : a)); }
  if (fn === 'first') { return v[0]; }
  if (fn === 'stddev_samp') {
    if (v.length < 2) { return null; }
    const mean = v.reduce((a, b) => a + b, 0) / v.length;
    return Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / (v.length - 1));
  }
  return v[v.length - 1];
}

export function runSql(db, sql) {
  const m = sql.trim().match(/^SELECT\s+(.+?)\s+FROM\s+(\w+)(?:\s+WHERE\s+(.+?))?(?:\s+LATEST ON ts PARTITION BY\s+([\w ,]+?))?(?:\s+SAMPLE BY\s+(\d+)([smhd])(?:\s+FILL\((\w+)\))?\s+ALIGN TO CALENDAR)?(?:\s+ORDER BY\s+([\w ,]+?))?(?:\s+LIMIT\s+(\d+))?\s*$/is);
  if (!m) { throw new SqlError('unexpected token'); }
  const [, selText, table, whereText, latest, sampleN, sampleU, fill, orderText, limitText] = m;
  const types = SCHEMA[table];
  if (!types) { throw new SqlError(`table does not exist [table=${table}]`, sql.indexOf(table)); }
  const conds = whereText ? parseWhere(whereText) : [];
  let rows = db[table].filter(r => conds.every(c => test(c, r, types)));
  if ('ts' in types) { rows = rows.slice().sort((a, b) => a.ts - b.ts); }
  const sel = parseSelect(selText);
  for (const s of sel) { if (s.col && !(s.col in types)) { throw new SqlError(`Invalid column: ${s.col}`); } }
  if (latest) {
    const keys = latest.split(',').map(x => x.trim());
    const by = new Map();
    for (const r of rows) { by.set(keys.map(k => r[k]).join('\u0001'), r); }
    rows = [...by.values()].sort((a, b) => a.ts - b.ts);
  }
  let columns, data;
  for (const s of sel) { if (s.fn && s.arg && !(s.arg in types)) { throw new SqlError(`Invalid column: ${s.arg}`); } }
  const typeOf = s => s.fn ? (s.fn === 'count' || s.fn === 'countif' ? 'LONG' : ['first', 'last', 'min', 'max'].includes(s.fn) && types[s.arg] !== 'DOUBLE' ? types[s.arg] : 'DOUBLE') : types[s.col];
  if (sampleN) {
    const step = Number(sampleN) * STEP[sampleU];
    const keyCols = sel.some(s => s.fn) ? sel.filter(s => s.col && s.col !== 'ts').map(s => s.col) : [];
    if (keyCols.length) {
      if (fill && fill.toUpperCase() !== 'NONE') { throw new SqlError('FILL with SAMPLE BY keys is not supported by the test stub'); }
      columns = sel.map(s => ({ name: s.name, type: s.col === 'ts' ? 'TIMESTAMP' : typeOf(s) }));
      const groups = new Map();
      for (const r of rows) {
        const b = Math.floor(r.ts / step) * step, k = b + '' + keyCols.map(c => r[c]).join('');
        if (!groups.has(k)) { groups.set(k, { b, rows: [] }); }
        groups.get(k).rows.push(r);
      }
      data = [...groups.values()].sort((x, y) => x.b - y.b).map(g => sel.map(s => s.col === 'ts' ? g.b : s.fn ? aggregate(s.fn, s.arg, g.rows, s.eq) : g.rows[0][s.col]));
      const tsCol = columns.findIndex(c => c.type === 'TIMESTAMP');
      data = data.map(r => r.map((v, i) => (columns[i].type === 'TIMESTAMP' && v !== null ? iso(v) : v)));
      return { columns, timestamp: tsCol, dataset: data, count: data.length };
    }
    const buckets = new Map();
    for (const r of rows) { const b = Math.floor(r.ts / step) * step; if (!buckets.has(b)) { buckets.set(b, []); } buckets.get(b).push(r); }
    const keys = [...buckets.keys()].sort((a, b) => a - b);
    const all = [];
    if (keys.length && fill && fill.toUpperCase() !== 'NONE') { for (let b = keys[0]; b <= keys[keys.length - 1]; b += step) { all.push(b); } } else { all.push(...keys); }
    if (fill && !['NULL', 'PREV', 'NONE'].includes(fill.toUpperCase())) { throw new SqlError(`FILL(${fill}) is not supported by the test stub`); }
    columns = sel.map(s => ({ name: s.name, type: s.col === 'ts' ? 'TIMESTAMP' : typeOf(s) }));
    let prev = null;
    data = all.map(b => {
      const g = buckets.get(b);
      if (!g) { return sel.map(s => s.col === 'ts' ? b : fill.toUpperCase() === 'PREV' && prev ? prev[sel.indexOf(s)] : null); }
      const out = sel.map(s => s.col === 'ts' ? b : s.fn ? aggregate(s.fn, s.arg, g, s.eq) : g[g.length - 1][s.col]);
      prev = out;
      return out;
    });
  } else {
    if (sel.some(s => s.fn)) {
      if (sel.some(s => s.col || s.star)) { throw new SqlError('aggregates and columns without GROUP BY / SAMPLE BY are not supported by the test stub'); }
      columns = sel.map(s => ({ name: s.name, type: typeOf(s) }));
      data = [sel.map(s => aggregate(s.fn, s.arg, rows, s.eq))];
    } else {
      const cols = sel.flatMap(s => s.star ? Object.keys(types).map(c => ({ col: c, name: c })) : [s]);
      columns = cols.map(s => ({ name: s.name, type: types[s.col] }));
      data = rows.map(r => cols.map(s => r[s.col] ?? null));
    }
    if (orderText) {
      const ord = orderText.split(',').map(x => x.trim().split(/\s+/)).map(([c, d]) => ({ i: columns.findIndex(k => k.name === c), desc: /desc/i.test(d || '') }));
      if (ord.some(o => o.i < 0)) { throw new SqlError('Invalid column in ORDER BY'); }
      data.sort((a, b) => { for (const o of ord) { const x = a[o.i], y = b[o.i]; if (x !== y) { return (x < y ? -1 : 1) * (o.desc ? -1 : 1); } } return 0; });
    }
    if (limitText) { data = data.slice(0, Number(limitText)); }
  }
  const tsCol = columns.findIndex(c => c.type === 'TIMESTAMP');
  data = data.map(r => r.map((v, i) => (columns[i].type === 'TIMESTAMP' && v !== null ? iso(v) : v)));
  return { columns, timestamp: sampleN || (tsCol === 0 && !orderText) ? tsCol : -1, dataset: data, count: data.length };
}

/* ILP: table,sym=v,… field=v,… [ns] */
function splitUnescaped(s, ch) {
  const out = []; let cur = '', q = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && i + 1 < s.length) { cur += c + s[++i]; continue; }
    if (c === '"') { q = !q; }
    if (c === ch && !q) { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  out.push(cur);
  return out;
}
const unesc = s => s.replace(/\\(.)/g, '$1');

export function parseIlp(text) {
  return text.split('\n').map(l => l.replace(/\r$/, '')).filter(l => l.trim()).map((l, n) => {
    const parts = splitUnescaped(l, ' ');
    if (parts.length < 2) { throw Object.assign(new Error(`error in line ${n + 1}: no fields`), { line: n + 1 }); }
    const [head, ...sym] = splitUnescaped(parts[0], ',');
    const symbols = Object.fromEntries(sym.map(x => { const [k, ...v] = splitUnescaped(x, '='); return [unesc(k), unesc(v.join('='))]; }));
    const fields = Object.fromEntries(splitUnescaped(parts[1], ',').map(x => {
      const i = x.indexOf('=');
      const k = x.slice(0, i), v = x.slice(i + 1);
      if (v.startsWith('"')) { return [k, { type: 'STRING', v: v.slice(1, -1).replace(/\\(.)/g, '$1') }]; }
      if (/^-?\d+i$/.test(v)) { return [k, { type: 'LONG', v: Number(v.slice(0, -1)) }]; }
      if (v === 't' || v === 'f' || v === 'true' || v === 'false') { return [k, { type: 'BOOLEAN', v: v[0] === 't' }]; }
      const f = Number(v);
      if (Number.isNaN(f) && v !== 'NaN') { throw Object.assign(new Error(`error in line ${n + 1}: invalid field value ${v}`), { line: n + 1 }); }
      return [k, { type: 'DOUBLE', v: f }];
    }));
    const ts = parts[2] ? Number(BigInt(parts[2]) / 1000000n) : Date.now();
    return { table: unesc(head), symbols, fields, ts, n: n + 1 };
  });
}

export function writeIlp(db, text) {
  const lines = parseIlp(text);
  const rows = lines.map(l => {
    const types = SCHEMA[l.table];
    if (!types || !DEDUP[l.table]) { throw Object.assign(new Error(`error in line ${l.n}: table ${l.table} not accepted by the test stub`), { line: l.n }); }
    const r = { ts: l.ts };
    for (const k of Object.keys(types)) { if (k !== 'ts') { r[k] = null; } }
    Object.assign(r, l.symbols);
    for (const [k, f] of Object.entries(l.fields)) {
      const want = types[k];
      if (want === 'DOUBLE' && f.type !== 'DOUBLE' && f.type !== 'LONG') { throw Object.assign(new Error(`error in line ${l.n}: table: ${l.table}, column: ${k}; cast error from protocol type: ${f.type} to column type: DOUBLE`), { line: l.n }); }
      if (want === 'INT' && f.type !== 'LONG') { throw Object.assign(new Error(`error in line ${l.n}: table: ${l.table}, column: ${k}; cast error from protocol type: ${f.type} to column type: INT`), { line: l.n }); }
      r[k] = f.v;
    }
    return [l.table, r];
  });
  for (const [table, r] of rows) {
    const key = DEDUP[table].map(k => r[k]).join('\u0001');
    const map = db._keys[table] ??= new Map(db[table].map((x, i) => [DEDUP[table].map(k => x[k]).join('\u0001'), i]));
    if (map.has(key)) { db[table][map.get(key)] = r; } else { map.set(key, db[table].length); db[table].push(r); }
  }
  return rows.length;
}

export function startStub({ user = 'admin', password = 'quest', port = 0 } = {}) {
  const db = { tag_history: [], events: [], tags: [], tag_raw: [], _keys: {} };
  const want = 'Basic ' + Buffer.from(`${user}:${password}`).toString('base64');
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body)); };
    if (u.pathname === '/' || u.pathname === '/index.html') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<html>QuestDB test stub</html>'); }
    if (user && req.headers.authorization !== want) { res.writeHead(401, { 'www-authenticate': 'Basic realm="questdb"' }); return res.end(); }
    if (u.pathname === '/exec') {
      const q = u.searchParams.get('query') || '';
      try {
        const r = runSql(db, q);
        const lim = u.searchParams.get('limit');
        if (lim) { const [a, b] = lim.includes(',') ? lim.split(',').map(Number) : [0, Number(lim)]; r.dataset = r.dataset.slice(a, b); r.count = r.dataset.length; }
        return json(200, { query: q, ...r });
      } catch (e) { return json(400, { query: q, error: e.message, position: e.position ?? 0 }); }
    }
    if (u.pathname === '/write' && req.method === 'POST') {
      let body = '';
      for await (const c of req) { body += c; }
      try { writeIlp(db, body); res.writeHead(204); return res.end(); } catch (e) {
        return json(400, { code: 'invalid', message: `failed to parse line protocol:errors encountered on line(s):\n${e.message}`, line: e.line ?? 1, errorId: 'stub-1' });
      }
    }
    json(404, { error: 'not found' });
  });
  return new Promise(resolve => server.listen(port, '127.0.0.1', () => resolve({ db, server, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => server.close(r)) })));
}
