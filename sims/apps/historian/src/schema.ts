/*
 * The historian's data in InfluxDB 3 (schema on write: a table appears with its first line of line protocol). Kept
 * easy to teach, the same tables and columns the Fuuz package reads:
 *
 *   database historian          tag_history  one row per tag per sample: the long ("narrow") layout most historians export
 *                               events       alarms, unplanned stops and communication losses, each as a transition row
 *   database historian_catalog  tags         the tag catalog: what each tag is, its unit, range, alarm limits and where it comes from
 *   database historian_raw      tag_raw      the 10 Hz edge data (src/hf-feeder.ts)
 *
 * The time column is InfluxDB's `time`. InfluxDB keeps one row per table, tag set and time: writing the same
 * (time, site, asset, tag) of tag_history again replaces the value instead of duplicating it, so the backfill can be
 * re-run safely and a client that re-sends a value after a timeout does no harm. That is why only the identity columns
 * are InfluxDB tags and unit, quality and source are fields.
 *
 * Retention is per database in InfluxDB 3 Core: historian keeps HISTORY_TTL_HOURS (default 24; 0 keeps everything),
 * historian_raw keeps HF_TTL_HOURS (default 4), historian_catalog keeps everything (the catalog is written at one
 * fixed time, so re-writing it replaces it).
 */
import { line, type FieldValue, type TagValue } from './ilp.ts';
import type { Influx } from './influxdb.ts';
import type { Catalog } from './schemas.ts';

export const DB = 'historian';
export const CATALOG_DB = 'historian_catalog';
export const RAW_DB = 'historian_raw';

/* tag (identity) and field columns of each table, in the order the docs show them */
export interface TableLayout { db: string; tags: readonly string[]; fields: readonly string[] }
export const LAYOUT: Readonly<Record<'tag_history' | 'events' | 'tags' | 'tag_raw', TableLayout>> = {
  tag_history: { db: DB, tags: ['site', 'asset', 'tag'], fields: ['value', 'unit', 'quality', 'source'] },
  events: { db: DB, tags: ['site', 'asset', 'tag', 'kind', 'state'], fields: ['code', 'severity', 'message', 'value', 'source'] },
  tags: { db: CATALOG_DB, tags: ['site', 'asset', 'tag'], fields: ['unit', 'description', 'data_type', 'decimals', 'range_lo', 'range_hi', 'alarm_lo', 'alarm_hi', 'source_app', 'source_protocol', 'source_endpoint', 'source_address'] },
  tag_raw: { db: RAW_DB, tags: ['site', 'asset', 'tag'], fields: ['value', 'unit', 'quality'] }
};
export const TTL_TABLES: readonly string[] = ['tag_history', 'events'];
/* the catalog's one timestamp */
export const CATALOG_TS = Date.parse('2026-01-01T00:00:00Z');

/* a row of the tags table */
export type TagRow = {
  site: string; asset: string; tag: string; unit: string; description: string; data_type: string; decimals: number;
  range_lo: number | null; range_hi: number | null; alarm_lo: number | null; alarm_hi: number | null;
  source_app: string; source_protocol: string; source_endpoint: string; source_address: string;
};

/* the tags table's rows, from catalog/tags.json */
export function tagRows(catalog: Pick<Catalog, 'tags'>): TagRow[] {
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

/* ... as line protocol: decimals an integer, ranges and limits floats (a number without "i" is a float, 110 too) */
export function tagLines(catalog: Pick<Catalog, 'tags'>): string[] {
  const L = LAYOUT.tags;
  return tagRows(catalog).map((row: Readonly<Record<string, string | number | null>>) => line('tags', Object.fromEntries(L.tags.map((k): [string, TagValue] => [k, row[k]])),
    Object.fromEntries(L.fields.map((k): [string, FieldValue] => [k, k === 'decimals' ? { int: Number(row[k]) } : row[k]])), CATALOG_TS));
}

/* the databases with their retention, and the tag catalog; reset deletes the history first */
export async function ensureSchema(idb: Pick<Influx, 'dropDatabase' | 'ensureDatabase' | 'write'>, catalog: Pick<Catalog, 'tags'>,
  { reset = false, ttlHours = 24 }: { reset?: boolean; ttlHours?: number } = {}): Promise<void> {
  if (reset) { await idb.dropDatabase(DB); }
  await idb.ensureDatabase(DB, ttlHours);
  await idb.ensureDatabase(CATALOG_DB, 0);
  await idb.write(CATALOG_DB, tagLines(catalog));
}
