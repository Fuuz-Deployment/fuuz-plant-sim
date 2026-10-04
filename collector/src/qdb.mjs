/*
 * qdb.mjs — the collector's few non-ILP calls to QuestDB, all over the HTTP /exec endpoint.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { splitSql } from '../../contracts/lib/sql.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/* contracts/ sits beside collector/ in the repo and in the image (Dockerfile.collector copies it). */
export const DDL_FILE = process.env.QDB_DDL_FILE || path.join(HERE, '..', '..', 'contracts', 'questdb.sql');

export async function exec(qdbHttp, query, { timeoutMs = 15000 } = {}) {
  const ac = new AbortController();
  const to = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetch(qdbHttp.replace(/\/$/, '') + '/exec?query=' + encodeURIComponent(query), { signal: ac.signal });
    const j = await r.json();
    if (j.error) { throw new Error(j.error); }
    return j;
  } finally { clearTimeout(to); }
}

export async function rows(qdbHttp, query) {
  const j = await exec(qdbHttp, query);
  return (j.dataset || []).map(r => Object.fromEntries(j.columns.map((c, i) => [c.name, r[i]])));
}

/* Apply contracts/questdb.sql (every statement is IF NOT EXISTS, so this runs on every start). */
export async function applyDdl(qdbHttp, file = DDL_FILE) {
  const stmts = splitSql(fs.readFileSync(file, 'utf8'));
  for (const s of stmts) { await exec(qdbHttp, s); }
  return stmts.length;
}

/* Last stored fact seq per WorkUnit since a sim-time instant (the active plant's start), so a gap
   that opened while the collector was down is still detected after a restart. */
export async function lastFactSeqs(qdbHttp, sinceIso) {
  const where = sinceIso ? ` where ts >= '${new Date(sinceIso).toISOString()}'` : '';
  const r = await rows(qdbHttp, 'select workunit, max(seq) seq from plc_fact' + where + ' group by workunit');
  return Object.fromEntries(r.filter(x => x.workunit && x.seq !== null).map(x => [x.workunit, Number(x.seq)]));
}

/* A materialized view goes INVALID when its base table is truncated (verified on 10.0.1: reason
   "truncate operation"; per the QuestDB docs also on manual partition drops and schema changes)
   and then stops refreshing without any error on the write path. TTL partition drops do NOT
   invalidate (verified). Check on start and FULL-refresh any invalid view, base view first. */
export async function healMaterializedViews(qdbHttp, { waitMs = 60000 } = {}) {
  /* Strictly one view at a time, base first: a FULL refresh rewrites the view, which invalidates
     every view built on it (verified: firing all three REFRESH FULL back to back leaves 5m and 1h
     invalid with reason "truncate operation"). */
  const list = () => rows(qdbHttp, 'select view_name, base_table_name, view_status from materialized_views()');
  const healed = [];
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    const views = await list();
    const invalid = new Set(views.filter(v => v.view_status === 'invalid').map(v => v.view_name));
    if (!invalid.size) { return healed; }
    const next = views.find(v => invalid.has(v.view_name) && !invalid.has(v.base_table_name));
    if (!next) { throw new Error('materialized views invalid in a cycle: ' + [...invalid].join(', ')); }
    await exec(qdbHttp, 'REFRESH MATERIALIZED VIEW ' + next.view_name + ' FULL');
    if (!healed.includes(next.view_name)) { healed.push(next.view_name); }
    while (Date.now() < until) {
      await new Promise(r => setTimeout(r, 200));
      const v = (await list()).find(x => x.view_name === next.view_name);
      if (v && v.view_status === 'valid') { break; }
    }
  }
  throw new Error('materialized views still invalid after ' + waitMs + ' ms');
}
