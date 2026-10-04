/*
 * QuestDB reads for the console, through GET /api/qdb/exec (nginx lets only read-only queries
 * through; see docker/nginx.conf). Every query the console sends is built here, so the mock
 * (mock/services.mjs execQuery) and the nginx rule only ever have to understand these shapes.
 *
 * Times are SIM time (source timestamps), so ranges end at the sim clock, not the wall clock.
 * Quality is the OPC UA StatusCode as a signed INT (contracts/questdb.sql):
 *   bad q < 0 · uncertain q >= 0x40000000 · good otherwise. Bad samples are kept, never dropped.
 */
export const UNCERTAIN = 1073741824;
export const quality = q => (q === null || q === undefined ? 'Good' : q < 0 ? 'Bad' : q >= UNCERTAIN ? 'Uncertain' : 'Good');

const lit = s => "'" + String(s).replace(/'/g, "''") + "'";
const isoLit = ms => lit(new Date(ms).toISOString());

export async function exec(sql) {
  const res = await fetch('/api/qdb/exec?query=' + encodeURIComponent(sql));
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* QuestDB answers JSON; anything else is a proxy page */ }
  if (!res.ok || !body || body.error) {
    const e = new Error(res.status === 403 ? 'QuestDB refused the query (read-only proxy)' : res.status >= 502 ? 'QuestDB is not reachable' : 'QuestDB: ' + ((body && body.error) || text.slice(0, 160)));
    e.status = res.status;
    throw e;
  }
  const names = (body.columns || []).map(c => c.name);
  return { columns: body.columns || [], rows: (body.dataset || []).map(r => Object.fromEntries(names.map((n, i) => [n, r[i]]))), count: body.count };
}

/* QuestDB prints µs ('…00.123456Z'); Date.parse keeps ms precision of that fine */
export const tsMs = s => (typeof s === 'number' ? s : Date.parse(s));

/* Resolution for a sim-time range. raw ≤ 3 h, 1 m ≤ 36 h, 5 m ≤ 10 d, else 1 h. */
export const RESOLUTIONS = [
  { id: 'raw', table: 'signal_raw', label: 'Raw', bucketMs: 0 },
  { id: '1m', table: 'signal_1m', label: '1 min', bucketMs: 60_000 },
  { id: '5m', table: 'signal_5m', label: '5 min', bucketMs: 300_000 },
  { id: '1h', table: 'signal_1h', label: '1 hour', bucketMs: 3_600_000 }
];
export function autoResolution(rangeMs) {
  const h = rangeMs / 3_600_000;
  return h <= 3 ? 'raw' : h <= 36 ? '1m' : h <= 240 ? '5m' : '1h';
}
export const RAW_LIMIT = 20000;

export const sql = {
  raw: (path, from, to, limit = RAW_LIMIT) =>
    'SELECT ts, v, q FROM signal_raw WHERE path = ' + lit(path) + ' AND ts >= ' + isoLit(from) + ' AND ts < ' + isoLit(to) + ' ORDER BY ts LIMIT ' + limit,
  rollup: (res, path, from, to) => {
    const r = RESOLUTIONS.find(x => x.id === res);
    return 'SELECT ts, avg_v, min_v, max_v, n, n_bad, n_uncertain FROM ' + r.table + ' WHERE path = ' + lit(path) + ' AND ts >= ' + isoLit(from) + ' AND ts < ' + isoLit(to) + ' ORDER BY ts';
  },
  states: (wu, from, to) =>
    'SELECT ts, state, prev_state, reason FROM machine_state WHERE workunit = ' + lit(wu) + ' AND ts >= ' + isoLit(from) + ' AND ts < ' + isoLit(to) + ' ORDER BY ts',
  stateBefore: (wu, before) =>
    'SELECT ts, state, prev_state, reason FROM machine_state WHERE workunit = ' + lit(wu) + ' AND ts < ' + isoLit(before) + ' LATEST ON ts PARTITION BY workunit'
};

/* One series for a path over [from, to) at a resolution. Raw rows: {t, v, q, quality}.
   Rollup rows: {t, avg, min, max, n, nBad, nUnc}. */
export async function loadSeries(path, from, to, res) {
  if (res === 'raw') {
    const { rows } = await exec(sql.raw(path, from, to));
    return { res, truncated: rows.length >= RAW_LIMIT, rows: rows.map(r => ({ t: tsMs(r.ts), v: r.v, q: r.q, quality: quality(r.q) })) };
  }
  const { rows } = await exec(sql.rollup(res, path, from, to));
  return { res, truncated: false, rows: rows.map(r => ({ t: tsMs(r.ts), avg: r.avg_v, min: r.min_v, max: r.max_v, n: Number(r.n), nBad: Number(r.n_bad), nUnc: Number(r.n_uncertain) })) };
}

/* State spans over [from, to): the state in force at `from`, then every transition. */
export async function loadStates(wu, from, to) {
  const [before, during] = await Promise.all([exec(sql.stateBefore(wu, from)), exec(sql.states(wu, from, to))]);
  const pts = [...before.rows.map(r => ({ t: from, state: r.state, reason: r.reason })), ...during.rows.map(r => ({ t: tsMs(r.ts), state: r.state, reason: r.reason }))];
  const spans = [];
  pts.forEach((p, i) => {
    const end = i + 1 < pts.length ? pts[i + 1].t : to;
    if (end > p.t) { spans.push({ from: p.t, to: end, state: p.state, reason: p.reason }); }
  });
  return spans;
}
