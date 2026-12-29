/*
 * historian-tools.mjs: the MCP tools that read the plant historian (sims/apps/historian, a real InfluxDB 3 Core).
 * They find it through the running Fuuz Kōjō (its hub API on localhost: is it installed, is it running, on which
 * port), ask the historian's own page where its InfluxDB is, and query that.
 *
 * Read-only: the only InfluxDB route used is POST /api/v3/query_sql, which plans one statement and refuses
 * INSERT, DELETE, COPY, SET and every CREATE / DROP; historian_query sends one statement that reads, or nothing.
 *
 * Two kinds of data (sims/apps/historian/src/schema.ts):
 *   history   database historian, table tag_history: 1-minute samples, a day by default (and events)
 *   raw       database historian_raw, table tag_raw: 10 Hz edge data (vibration, bearing temperature, ...), 4 hours
 */
import { READ, obj, str, int, fail, isUp, short, matcher, callJson, hubCall } from './hub-call.mjs';

const TABLES = { history: { db: 'historian', table: 'tag_history' }, raw: { db: 'historian_raw', table: 'tag_raw' } };
const DATABASES = ['historian', 'historian_catalog', 'historian_raw'];
const DATA = str('history (1-minute samples) or raw (10 Hz edge data)', { enum: ['history', 'raw'] });
const TIME = 'ISO 8601 (UTC unless it names a zone), now, or relative to now like -30m, -8h, -2d';
const SITE = str('Site, e.g. DETROIT'), ASSET = str('Asset, e.g. HTST01 or BIW-CV03');
const MAX_POINTS = 2000, MAX_ROWS = 1000, POINTS = 150, TIMEOUT_MS = 30000, RAW_FRESH_MS = 120000;
const UNIT = { s: 1000, m: 60000, h: 3600000, d: 86400000 };
const STEPS = ['1s', '5s', '10s', '30s', '1m', '2m', '5m', '10m', '15m', '30m', '1h', '2h', '4h', '6h', '12h', '1d', '7d'];

export const HISTORIAN_INSTRUCTIONS = 'Plant historian: the historian_* tools read the Plant historian simulator while it runs, and never write to it. It holds history (1-minute samples of the plants, about a day) and raw (10 Hz vibration, current and bearing data of drives and pumps, about 4 hours). Times are UTC. When a user asks for more time than it holds, say which part the answer covers (held in the answer).';

const lit = s => "'" + String(s).replaceAll("'", "''") + "'";
const listed = v => v.split(',').map(s => s.trim()).filter(Boolean);
const spanMs = s => Number(s.slice(0, -1)) * UNIT[s.at(-1)];
const round = v => (typeof v === 'number' && !Number.isInteger(v) ? Number(v.toPrecision(12)) : v);
/* InfluxDB answers its times (UTC) without a zone */
const utc = v => (typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?$/.test(v) ? v + 'Z' : v);
const clean = row => Object.fromEntries(Object.entries(row).filter(([, v]) => v !== null && v !== '').map(([k, v]) => [k, round(utc(v))]));

/* a time argument → epoch ms */
export function timeOf(v, name, now = Date.now()) {
  const s = v.trim();
  if (s === 'now') { return now; }
  const rel = /^-(\d+)([smhd])$/.exec(s);
  const iso = s.replace(/^(\d{4}-\d\d-\d\d) (?=\d)/, '$1T');
  const zoned = !iso.includes('T') || /(Z|[+-]\d\d:?\d\d)$/i.test(iso) ? iso : iso + 'Z';
  const t = rel ? now - Number(rel[1]) * UNIT[rel[2]] : /^\d{4}-\d\d-\d\d/.test(iso) ? Date.parse(zoned) : NaN;
  if (!Number.isFinite(t) || Math.abs(t) > 8.64e15) { throw fail('USAGE', name + ' must be ' + TIME + ': ' + v); }
  return t;
}

/* the shortest step that covers a range in at most POINTS intervals */
export const autoInterval = rangeMs => STEPS.find(s => rangeMs / spanMs(s) <= POINTS) || STEPS.at(-1);

/* the one statement historian_query may send, answering at most n rows; a query with a LIMIT of its own keeps it, inside */
export function readOnlySql(sql, n) {
  /* without its comments, but with -- and /* inside quotes left alone */
  const bare = sql.replace(/'[^']*'|"[^"]*"|--.*|\/\*[\s\S]*?\*\//g, m => (/^['"]/.test(m) ? m : ' '));
  const q = bare.trim().replace(/[;\s]+$/, '');
  const words = q.replace(/'[^']*'|"[^"]*"/g, '');
  if (!/^(explain\s+((analyze|verbose)\s+)*)?(select|with|show|describe)\b/i.test(q) || /;|\b(insert\s+into|delete\s+from|update\s+\S+\s+set)\b/i.test(words)) { throw fail('USAGE', 'only one read-only statement: SELECT, WITH, SHOW, EXPLAIN or DESCRIBE'); }
  if (!/^(select|with)\b/i.test(q)) { return q; }
  return /\blimit\b[^)']*$/i.test(q) ? 'SELECT * FROM (' + q + '\n) AS q LIMIT ' + n : q + '\nLIMIT ' + n;
}

export function historianTools({ hub = 'http://localhost:4880', fetch = globalThis.fetch } = {}) {
  const call = hubCall(hub, fetch), get = (url, gone) => callJson(fetch, url, gone);

  /* the running historian: its status page, and the address of its InfluxDB */
  const locate = async () => {
    const { sims } = await call('sims');
    const sim = sims.find(s => s.id === 'historian');
    if (!sim) { throw fail('NOT_INSTALLED', 'the Plant historian (InfluxDB) simulator is not installed: ask whether to install it (install_simulator)'); }
    if (!isUp(sim)) { throw fail('NOT_RUNNING', 'the Plant historian simulator is ' + sim.state + (sim.state === 'starting' || sim.state === 'preparing' ? ': try again in a minute' : ': start it with start_simulator')); }
    const status = await get('http://127.0.0.1:' + sim.ui + '/api/status', 'the historian\'s page does not answer on port ' + sim.ui);
    const u = new URL(status.influxdb.url);
    if (u.hostname === 'localhost') { u.hostname = '127.0.0.1'; } /* it listens on IPv4 */
    return { status, influx: u.origin };
  };

  const query = async (h, db, q) => {
    let r, text;
    try {
      r = await fetch(h.influx + '/api/v3/query_sql', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ db, q, format: 'json' }), signal: AbortSignal.timeout(TIMEOUT_MS) });
      text = await r.text();
    } catch (e) {
      if (e.name === 'TimeoutError') { throw fail('TIMEOUT', 'the historian did not answer in ' + TIMEOUT_MS / 1000 + ' s: ask for a shorter time range'); }
      throw fail('NOT_RUNNING', 'the historian\'s InfluxDB does not answer' + (h.status.ok ? '' : ' (it is ' + h.status.state + ': try again in a minute)'));
    }
    let body = null;
    try { body = JSON.parse(text || '[]'); } catch { /* an error in plain text */ }
    if (!r.ok || !Array.isArray(body)) { throw fail('QUERY_FAILED', String(body?.error || text).slice(0, 500)); }
    return body;
  };

  /* every tag the historian holds: the catalog, tags written by Fuuz or others, and the 10 Hz tags */
  const allTags = async h => {
    const [catalog, seen, raw] = await Promise.all([
      query(h, 'historian_catalog', 'SELECT site, asset, tag, unit, description, range_lo, range_hi, alarm_lo, alarm_hi, source_app FROM tags ORDER BY site, tag'),
      query(h, 'historian', 'SELECT site, asset, tag, max(unit) AS unit FROM tag_history GROUP BY site, asset, tag ORDER BY site, tag'),
      /* the 10 Hz feeder lists its own tags with their descriptions; finding them in the table would read millions of rows */
      h.status.hfPort ? get('http://127.0.0.1:' + h.status.hfPort + '/tags', '').catch(() => []) : []
    ]);
    const key = t => [t.site, t.asset, t.tag].join('\n'), known = new Set(catalog.map(key));
    return [
      ...[...catalog, ...seen.filter(t => !known.has(key(t)))].map(t => ({ data: 'history', ...t })),
      ...raw.map(({ site, asset, tag, unit, description }) => ({ data: 'raw', site, asset, tag, unit, description }))
    ];
  };

  /* the tables to look in; without its 10 Hz feeder (HF_STATUS_PORT empty) the historian has no raw table */
  const kindsOf = (h, a) => (a.data ? [a.data] : h.status.hfPort ? ['history', 'raw'] : ['history']);

  const where = a => [
    a.site && 'site = ' + lit(a.site), a.asset && 'asset = ' + lit(a.asset), a.tag && 'tag = ' + lit(a.tag),
    a.tags && 'tag IN (' + listed(a.tags).map(lit).join(', ') + ')', a.kind && 'kind = ' + lit(a.kind), a.state && 'state = ' + lit(a.state),
    a.from !== undefined && 'time >= ' + lit(new Date(a.from).toISOString()), a.to !== undefined && 'time < ' + lit(new Date(a.to).toISOString())
  ].filter(Boolean).join(' AND ') || '1 = 1';

  const range = (a, ago) => {
    const now = Date.now(), to = a.to ? timeOf(a.to, 'to', now) : now, from = a.from ? timeOf(a.from, 'from', now) : to - ago;
    if (from >= to) { throw fail('USAGE', 'from must be before to'); }
    return { from, to, asked: { from: new Date(from).toISOString(), to: new Date(to).toISOString() } };
  };

  /* what a table holds, of everything or of some rows */
  async function coverage(h, db, table, cond = '1 = 1') {
    const [r] = await query(h, db, 'SELECT count(*) AS n, min(time) AS a, max(time) AS b FROM ' + table + ' WHERE ' + cond);
    return { rows: r.n, from: utc(r.a) || null, to: utc(r.b) || null };
  }

  /* why a tag has no samples in a range: they are from another time, or there is no such tag */
  async function noSamples(h, { tag, site, data }, kinds, asked) {
    for (const k of kinds) {
      const c = await coverage(h, TABLES[k].db, TABLES[k].table, where({ tag, site }));
      if (c.rows) { throw fail('NO_DATA', 'no samples of ' + tag + ' from ' + asked.from + ' to ' + asked.to + ': the historian holds ' + c.from + ' to ' + c.to); }
    }
    const parts = tag.toLowerCase().split(/[^a-z0-9]+/).filter(p => p.length > 1);
    const near = (await allTags(h)).filter(t => parts.some(p => t.tag.toLowerCase().includes(p))).slice(0, 12).map(t => t.tag);
    throw fail('NOT_FOUND', 'the historian has no tag ' + tag + (site ? ' at ' + site : '') + (data ? ' in its ' + data + ' data' : '') + (near.length ? '. Similar: ' + near.join(', ') : ' (historian_tags lists them)'));
  }

  return {
    historian_status: {
      description: 'The plant historian (InfluxDB 3): whether it is running and healthy, and for each kind of data (history, raw, events) the rows it holds, the time they cover and how long it keeps them.',
      inputSchema: obj({}), annotations: READ,
      run: async () => {
        const h = await locate(), s = h.status;
        const cover = (db, table) => coverage(h, db, table).catch(e => ({ error: e.message })); /* no table yet */
        const [history, events, raw] = await Promise.all([cover('historian', 'tag_history'), cover('historian', 'events'), cover('historian_raw', 'tag_raw')]);
        const keeps = n => (n === 0 ? 'everything' : n ? n + ' hours' : null);
        return {
          state: s.state, healthy: s.ok && !s.feeder?.error && !s.hf?.error, error: s.error || s.feeder?.error || s.hf?.error || null,
          influxdb: { url: s.influxdb.url, version: s.influxdb.version || null, fromFuuzGateway: 'http://host.docker.internal:' + s.influxdb.port }, sites: s.feeder?.sites || [],
          history: { database: 'historian', table: 'tag_history', ...history, keeps: keeps(s.feeder?.ttlHours), samples: '1 per minute' },
          events: { database: 'historian', table: 'events', ...events, keeps: keeps(s.feeder?.ttlHours) },
          raw: { database: 'historian_raw', table: 'tag_raw', ...raw, keeps: keeps(s.hf?.ttlHours), samples: s.hf ? s.hf.rateHz + ' per second' : null }
        };
      }
    },
    historian_tags: {
      description: 'Find tags in the plant historian. Without arguments: every asset with its tag names. With a site, asset, data or search: the matching tags with unit, description, range, alarm limits and the simulator they come from.',
      inputSchema: obj({ site: SITE, asset: ASSET, data: DATA, search: str('Words that must all be in the tag, asset, site or description, e.g. "press vibration"') }), annotations: READ,
      run: async a => {
        const all = await allTags(await locate());
        const has = matcher(a.search);
        const same = (x, y) => !y || x.toLowerCase() === y.toLowerCase();
        const hits = all.filter(t => same(t.site, a.site) && same(t.asset, a.asset) && same(t.data, a.data) && has(t.tag, t.asset, t.site, t.description));
        if (a.site || a.asset || a.data || a.search) { return { count: hits.length, tags: hits.map(clean) }; }
        const assets = new Map();
        for (const t of hits) {
          const k = [t.data, t.site, t.asset].join('\n');
          if (!assets.has(k)) { assets.set(k, { site: t.site, asset: t.asset, data: t.data, tags: [] }); }
          assets.get(k).tags.push(t.tag);
        }
        return { count: hits.length, assets: [...assets.values()].map(x => ({ ...x, tags: x.tags.join(', ') })) };
      }
    },
    historian_history: {
      description: 'One tag over a time range: statistics (average, minimum, maximum, standard deviation, samples, samples with bad quality) and its points. Points are averages with minimum and maximum per interval, about 150 unless you give one; interval "none" gives the samples as stored. held is the part of the range the historian really has.',
      inputSchema: obj({
        tag: str('Tag name exactly as historian_tags gives it, e.g. FV2.Temperature or BIW-CV03/VibX'), site: str('Only needed when several sites have the tag'), data: DATA,
        from: str('Start: ' + TIME + '. Default: 24 hours before to'), to: str('End, not included: ' + TIME + '. Default: now'),
        interval: str('Length of one point, e.g. 10s, 5m, 1h; or none for the stored samples'), limit: int('At most this many points (default 500)', 1, MAX_POINTS)
      }, ['tag']), annotations: READ,
      run: async a => {
        const { from, to, asked } = range(a, UNIT.d);
        const iv = a.interval?.trim();
        if (iv && iv !== 'none' && !/^[1-9]\d{0,5}[smhd]$/.test(iv)) { throw fail('USAGE', 'interval must look like 10s, 5m, 1h or 1d, or be none: ' + a.interval); }
        const h = await locate();
        const stats = "SELECT site, asset, count(value) AS samples, avg(value) AS avg, min(value) AS min, max(value) AS max, stddev(value) AS stddev, sum(CASE WHEN quality <> 'GOOD' THEN 1 ELSE 0 END) AS not_good, max(unit) AS unit, min(time) AS first, max(time) AS last FROM ";
        const kinds = kindsOf(h, a);
        let data, found = [];
        for (data of kinds) {
          found = await query(h, TABLES[data].db, stats + TABLES[data].table + ' WHERE ' + where({ tag: a.tag, site: a.site, from, to }) + ' GROUP BY site, asset ORDER BY site, asset');
          if (found.length) { break; }
        }
        if (!found.length) { await noSamples(h, a, kinds, asked); }
        if (found.length > 1) { throw fail('AMBIGUOUS', 'several have a tag ' + a.tag + ', give the site' + (a.site ? ' (or use historian_query with the asset)' : '') + ': ' + found.map(f => f.site + ' ' + f.asset).join(', ')); }

        const [s] = found, first = Date.parse(utc(s.first)), last = Date.parse(utc(s.last));
        const interval = iv === 'none' ? null : iv || (s.samples > POINTS ? autoInterval(last - first) : null);
        const limit = a.limit || 500, { db, table } = TABLES[data];
        const cond = where({ tag: a.tag, site: s.site, from, to });
        const names = { s: 'seconds', m: 'minutes', h: 'hours', d: 'days' };
        const points = await query(h, db, interval
          ? "SELECT date_bin(INTERVAL '" + interval.slice(0, -1) + ' ' + names[interval.at(-1)] + "', time) AS time, avg(value) AS avg, min(value) AS min, max(value) AS max, count(value) AS samples FROM " + table + ' WHERE ' + cond + ' GROUP BY 1 ORDER BY 1 LIMIT ' + (limit + 1)
          : 'SELECT time, value, quality' + (data === 'history' ? ', source' : '') + ' FROM ' + table + ' WHERE ' + cond + ' ORDER BY time LIMIT ' + (limit + 1));
        const more = points.length > limit;
        return {
          tag: a.tag, site: s.site, asset: s.asset, data, unit: s.unit || null, asked, held: { from: utc(s.first), to: utc(s.last) },
          statistics: { samples: s.samples, avg: round(s.avg), min: round(s.min), max: round(s.max), stddev: round(s.stddev ?? null), notGood: s.not_good },
          interval: interval || 'none', points: points.slice(0, limit).map(clean),
          ...(more ? { note: 'only the first ' + limit + ' points: use a longer interval, a shorter range or a higher limit' } : {})
        };
      }
    },
    historian_latest: {
      description: 'The newest value of tags in the plant historian, with its time, unit and quality. Without data: the 1-minute tags, and the 10 Hz ones too when a site, asset or tags is given.',
      inputSchema: obj({ site: SITE, asset: ASSET, tags: str('Tag names, separated by commas'), data: DATA }), annotations: READ,
      run: async a => {
        const h = await locate();
        const kinds = a.site || a.asset || a.tags || a.data ? kindsOf(h, a) : ['history'];
        const rows = await Promise.all(kinds.map(async k => {
          /* reading all 4 hours of 10 Hz data for its newest values would be slow */
          const cond = where({ site: a.site, asset: a.asset, tags: a.tags, ...(k === 'raw' ? { from: Date.now() - RAW_FRESH_MS } : {}) });
          return (await query(h, TABLES[k].db, 'SELECT DISTINCT ON (site, asset, tag) time, site, asset, tag, value, unit, quality FROM ' + TABLES[k].table + ' WHERE ' + cond + ' ORDER BY site, asset, tag, time DESC')).map(r => ({ data: k, ...clean(r) }));
        }));
        const values = rows.flat(), missing = a.tags ? listed(a.tags).filter(t => !values.some(v => v.tag === t)) : [];
        return { count: values.length, values, ...(missing.length ? { noValue: missing, ...(kinds.includes('raw') ? { note: 'a raw tag needs a value in the last ' + RAW_FRESH_MS / 60000 + ' minutes; historian_history shows older ones' } : {}) } : {}) };
      }
    },
    historian_events: {
      description: 'Events in the plant historian, newest first: alarms (ACTIVE, CLEARED), downtime (START, END, with the reason) and communication losses (LOST, RESTORED). Default: the last 24 hours.',
      inputSchema: obj({
        site: SITE, asset: ASSET, tag: str('Only this tag'), kind: str('Kind of event', { enum: ['alarm', 'downtime', 'comm', 'system'] }),
        state: str('Only this state', { enum: ['ACTIVE', 'CLEARED', 'START', 'END', 'LOST', 'RESTORED'] }),
        from: str('Start: ' + TIME), to: str('End, not included: ' + TIME), limit: int('At most this many (default 100)', 1, MAX_ROWS)
      }), annotations: READ,
      run: async a => {
        const { from, to, asked } = range(a, UNIT.d), h = await locate(), limit = a.limit || 100;
        const rows = await query(h, 'historian', 'SELECT time, site, asset, tag, kind, state, code, severity, message, value FROM events WHERE ' + where({ ...a, from, to }) + ' ORDER BY time DESC LIMIT ' + (limit + 1));
        return { asked, count: Math.min(rows.length, limit), events: rows.slice(0, limit).map(clean), ...(rows.length > limit ? { note: 'only the newest ' + limit + ': there are more' } : {}) };
      }
    },
    historian_query: {
      description: 'Run one read-only SQL statement on the plant historian (InfluxDB 3 SQL, the Apache DataFusion dialect: date_bin, DISTINCT ON, window functions). Databases and tables: historian has tag_history (time, site, asset, tag, value, unit, quality, source) and events (time, site, asset, tag, kind, state, code, severity, message, value, source); historian_catalog has tags; historian_raw has tag_raw (time, site, asset, tag, value, unit, quality; about 960 rows a second, so always filter on time). A query reads one database. Use it only when the other historian tools do not answer the question.',
      inputSchema: obj({ sql: str('SELECT, WITH, SHOW, EXPLAIN or DESCRIBE'), database: str('Default: historian', { enum: DATABASES }), limit: int('At most this many rows (default 200)', 1, MAX_ROWS) }, ['sql']), annotations: READ,
      run: async a => {
        const limit = a.limit || 200, q = readOnlySql(a.sql, limit + 1);
        const rows = await query(await locate(), a.database || 'historian', q);
        return { database: a.database || 'historian', count: Math.min(rows.length, limit), rows: rows.slice(0, limit).map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, short(utc(v))]))), ...(rows.length > limit ? { note: 'only the first ' + limit + ' rows: there are more' } : {}) };
      }
    }
  };
}
