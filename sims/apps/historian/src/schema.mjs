/*
 * The historian's tables (QuestDB SQL). Three, kept easy to teach:
 *
 *   tag_history  one row per tag per sample: the long ("narrow") layout most historians export
 *   events       alarms, unplanned stops and communication losses, each as a transition row
 *   tags         the tag catalog: what each tag is, its unit, range, alarm limits and where it comes from
 *
 * tag_history and events are WAL tables partitioned by day / month with deduplication, so writing the same
 * (ts, site, tag) twice replaces the value instead of duplicating it: the backfill can be re-run safely, and a client
 * that re-sends a value after a timeout does no harm.
 */
import { lit } from './questdb.mjs';

/*
 * Retention: tag_history and events are partitioned by day and carry a QuestDB TTL (HISTORY_TTL_HOURS, default 24), so
 * the database stays small however long the simulator runs: QuestDB drops a day's partition once all of it is older
 * than the TTL (so between TTL and TTL + 1 day is kept). 0 keeps everything.
 */
export const TTL_TABLES = ['tag_history', 'events'];
/* a TTL must be a whole number of partitions (days here): 36 hours becomes 48 */
export const ttlDays = hours => (hours > 0 ? Math.ceil(hours / 24) : 0);
const ttl = hours => (hours > 0 ? ` TTL ${ttlDays(hours)} DAYS` : '');

export const ddl = (ttlHours = 0) => [
  `CREATE TABLE IF NOT EXISTS tag_history (
    ts TIMESTAMP, site SYMBOL, asset SYMBOL, tag SYMBOL CAPACITY 1024, value DOUBLE, unit SYMBOL, quality SYMBOL, source SYMBOL
  ) TIMESTAMP(ts) PARTITION BY DAY${ttl(ttlHours)} WAL DEDUP UPSERT KEYS(ts, site, tag)`,
  `CREATE TABLE IF NOT EXISTS events (
    ts TIMESTAMP, site SYMBOL, asset SYMBOL, tag SYMBOL CAPACITY 1024, kind SYMBOL, state SYMBOL, code SYMBOL, severity INT, message VARCHAR, value DOUBLE, source SYMBOL
  ) TIMESTAMP(ts) PARTITION BY DAY${ttl(ttlHours)} WAL DEDUP UPSERT KEYS(ts, site, asset, tag, kind, state)`,
  `CREATE TABLE IF NOT EXISTS tags (
    site SYMBOL, asset SYMBOL, tag SYMBOL, unit SYMBOL, description VARCHAR, data_type SYMBOL, decimals INT, range_lo DOUBLE, range_hi DOUBLE,
    alarm_lo DOUBLE, alarm_hi DOUBLE, source_app SYMBOL, source_protocol SYMBOL, source_endpoint VARCHAR, source_address VARCHAR
  )`
];
export const DDL = ddl(0);

export const TABLES = ['tag_history', 'events', 'tags'];

const n = v => (v === null || v === undefined || Number.isNaN(v) ? 'NULL' : String(v));

/* the tags table's rows, from catalog/tags.json */
export function tagRows(catalog) {
  return catalog.tags.map(t => {
    const lo = t.alarms.filter(a => a.type.startsWith('lo')).map(a => a.limit);
    const hi = t.alarms.filter(a => a.type.startsWith('hi')).map(a => a.limit);
    return {
      site: t.site, asset: t.asset, tag: t.tag, unit: t.unit, description: t.description, data_type: t.dataType,
      decimals: t.dataType.startsWith('int') || t.dataType.startsWith('uint') ? 0 : t.decimals,
      range_lo: t.range?.min ?? null, range_hi: t.range?.max ?? null, alarm_lo: lo.length ? Math.max(...lo) : null, alarm_hi: hi.length ? Math.min(...hi) : null,
      source_app: t.source.app, source_protocol: t.source.protocol, source_endpoint: t.source.endpoint, source_address: t.source.address
    };
  });
}

/* ... as INSERT statements of ten rows each */
export function tagInserts(catalog) {
  const values = tagRows(catalog).map(r => `(${Object.values(r).map(v => typeof v === 'string' ? lit(v) : n(v)).join(', ')})`);
  const out = [];
  for (let i = 0; i < values.length; i += 10) { out.push(`INSERT INTO tags VALUES ${values.slice(i, i + 10).join(', ')}`); }
  return out;
}

export async function ensureSchema(qdb, catalog, { reset = false, ttlHours = 0 } = {}) {
  if (reset) { for (const t of TABLES) { await qdb.exec(`DROP TABLE IF EXISTS ${t}`); } }
  /* before it had a TTL, events was partitioned by month (a TTL must fit whole partitions): a historian from then is
     rebuilt once, both tables, so the backfill (which resumes after tag_history's last row) fills its events again */
  const old = await qdb.rows("SELECT table_name, partitionBy FROM tables() WHERE table_name = 'events'");
  if (old[0] && old[0].partitionBy !== 'DAY') { for (const t of TTL_TABLES) { await qdb.exec(`DROP TABLE IF EXISTS ${t}`); } }
  for (const sql of ddl(ttlHours)) { await qdb.exec(sql.replace(/\s+/g, ' ')); }
  /* an existing table keeps its own TTL: set it to this run's (0 = keep everything) */
  for (const t of TTL_TABLES) { await qdb.exec(`ALTER TABLE ${t} SET TTL ${ttlDays(ttlHours)} DAYS`); }
  await qdb.exec('TRUNCATE TABLE tags');
  for (const sql of tagInserts(catalog)) { await qdb.exec(sql); }
}

/* wait until every WAL table has applied what was written (QuestDB applies WAL asynchronously) */
export async function walApplied(qdb, { timeoutMs = 120000 } = {}) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const rows = await qdb.rows("SELECT name, suspended, writerTxn, sequencerTxn FROM wal_tables() WHERE name IN ('tag_history', 'events')");
    const susp = rows.find(r => r.suspended);
    if (susp) { throw new Error(`WAL table ${susp.name} is suspended`); }
    if (rows.every(r => Number(r.writerTxn) >= Number(r.sequencerTxn))) { return; }
    if (Date.now() > until) { throw new Error('timed out waiting for the WAL to apply'); }
    await new Promise(r => setTimeout(r, 200));
  }
}
