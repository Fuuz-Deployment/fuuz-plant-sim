/*
 * schemas.ts — Effect Schemas for everything that comes in from outside the process (not to be confused with
 * schema.ts, the historian's tables in InfluxDB):
 *
 *   env              main.ts (UI_PORT, HISTORIAN_DB_PORT, HISTORIAN_BIND, HF_STATUS_PORT, STATE_FILE, HISTORIAN_URL,
 *                    HISTORIAN_TOKEN), feeder.ts (HISTORY_*, LIVE, SEED, RESET, STATUS_PORT, BATCH_LINES), hf-feeder.ts
 *                    (HF_*, STATUS_PORT) and influxdb-server.ts (HISTORIAN_INFLUXDB, HISTORIAN_QUERY_FILE_LIMIT,
 *                    HISTORIAN_INFLUXDB_LOG), each decoded once when it starts
 *   files            catalog/tags.json (the tag catalog) and src/influxdb-release.json (the pinned InfluxDB build)
 *   InfluxDB answers the rows of POST /api/v3/query_sql, GET /ping, GET /api/v3/configure/database and the
 *                    { error, data } body of a refused request
 *
 * The historian's own HTTP routes (the page, /api/health, /api/status, /api/catalog and the feeders' status ports)
 * are GET only, with no body and no query parameters, so there is nothing of theirs to decode. The model and the
 * line protocol (the hot path) stay plain TS.
 *
 * Env values keep their old meaning (an empty value is the default where it was before; numbers go through Number()
 * as before). Only values that could not work are refused, with a message that names the variable. Only this file
 * imports effect: callers get plain configs, plain values, or a throw.
 */
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as SchemaIssue from 'effect/SchemaIssue';

export type Env = Readonly<Record<string, string | undefined>>;
const formatter = SchemaIssue.makeFormatterStandardSchemaV1();
const OPTS = { errors: 'all', onExcessProperty: 'ignore' } as const;

/* the messages of a failed decode, in schema order; [] when it decoded. withPath: "tags.3.unit: message" */
function messages<A>(r: Result.Result<A, Schema.SchemaError>, withPath = false): string[] {
  if (Result.isSuccess(r)) { return []; }
  return [...new Set(formatter(r.failure.issue).issues.map(i =>
    withPath && i.path?.length ? `${i.path.map(p => String(p)).join('.')}: ${i.message}` : i.message))];
}

const msg = (message: string) => ({ message });
/* an optional env string that must pass pred (an empty value is up to pred) */
const envString = (pred: (s: string) => boolean, message: string) =>
  Schema.optionalKey(Schema.String.annotate(msg(message)).check(Schema.makeFilter(pred, msg(message))));
const anyString = Schema.optionalKey(Schema.String);
const isPort = (s: string) => { const n = Number(s); return Number.isInteger(n) && n >= 0 && n <= 65535; };
/* a TCP port as Number() reads it; '' = the default */
const envPort = (name: string) => envString(s => s === '' || isPort(s), `${name} must be a TCP port 0-65535`);
/* a number as Number() reads it (NaN could not work); '' passes (each caller says what '' means) */
const envNumber = (name: string, what: string) => envString(s => !Number.isNaN(Number(s)), `${name} must be ${what}`);
const envTime = (name: string) => envString(s => s === '' || !Number.isNaN(Date.parse(s)), `${name} must be an ISO time, e.g. 2026-12-01T06:00:00Z`);
const isHttpUrl = (s: string) => { try { const u = new URL(s); return u.protocol === 'http:' || u.protocol === 'https:'; } catch { return false; } };
const envUrl = (name: string) => envString(s => s === '' || isHttpUrl(s), `${name} must be an http:// or https:// URL`);

/* only the keys a schema names, without undefined values (exactOptionalPropertyTypes: absent, not undefined) */
function pick(env: Env, keys: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of keys) { const v = env[k]; if (v !== undefined) { out[k] = v; } }
  return out;
}
/* the decoded value, or a throw naming every bad value */
function orThrow<A>(r: Result.Result<A, Schema.SchemaError>): A {
  if (Result.isFailure(r)) { throw new Error(messages(r).join('; ')); }
  return r.success;
}

/* ── main.ts ── */

const MainEnv = {
  UI_PORT: envPort('UI_PORT'),
  HISTORIAN_DB_PORT: envPort('HISTORIAN_DB_PORT'),
  HF_STATUS_PORT: envPort('HF_STATUS_PORT'),
  HISTORIAN_BIND: anyString,
  UI_HOST: anyString,
  STATE_FILE: anyString,
  HISTORIAN_URL: envUrl('HISTORIAN_URL'),
  HISTORIAN_TOKEN: anyString
};
const decodeMain = Schema.decodeUnknownResult(Schema.Struct(MainEnv), OPTS);
export interface MainConfig {
  uiPort: number;
  dbPort: number;
  bind: string;
  /* the page and the 10 Hz status; the Fuuz gateway needs only InfluxDB's port */
  uiHost: string;
  /* null: no 10 Hz status port (HF_STATUS_PORT='') */
  hfPort: number | null;
  stateFile: string;
  /* '' = start the historian's own InfluxDB */
  url: string;
  token: string;
}
export function decodeMainEnv(env: Env): MainConfig {
  const e = orThrow(decodeMain(pick(env, Object.keys(MainEnv))));
  return {
    uiPort: Number(e.UI_PORT || 7124),
    dbPort: Number(e.HISTORIAN_DB_PORT || 9124),
    bind: e.HISTORIAN_BIND || '0.0.0.0',
    uiHost: e.UI_HOST || e.HISTORIAN_BIND || '0.0.0.0',
    hfPort: e.HF_STATUS_PORT === '' ? null : Number(e.HF_STATUS_PORT || 7127),
    stateFile: e.STATE_FILE || '',
    url: e.HISTORIAN_URL || '',
    token: e.HISTORIAN_TOKEN || ''
  };
}

/* ── feeder.ts (1-minute history) ── */

const FeederEnv = {
  HISTORIAN_URL: envUrl('HISTORIAN_URL'),
  HISTORIAN_TOKEN: anyString,
  HISTORY_DAYS: envNumber('HISTORY_DAYS', 'a number of days'),
  HISTORY_END: envTime('HISTORY_END'),
  /* Number() of anything else keeps everything, as before (NaN > 0 is false) */
  HISTORY_TTL_HOURS: anyString,
  LIVE: anyString,
  SEED: anyString,
  RESET: anyString,
  STATUS_PORT: envPort('STATUS_PORT'),
  /* anything that is not a number sends each day in one POST, as before */
  BATCH_LINES: anyString
};
const decodeFeeder = Schema.decodeUnknownResult(Schema.Struct(FeederEnv), OPTS);
export interface FeederConfig {
  url: string;
  token: string;
  days: number;
  /* '' = now */
  end: string;
  seed: string;
  ttlHours: number;
  reset: boolean;
  port: number | null;
  batch: number;
  live: boolean;
}
export function decodeFeederEnv(env: Env): FeederConfig {
  const e = orThrow(decodeFeeder(pick(env, Object.keys(FeederEnv))));
  const end = e.HISTORY_END || '';
  return {
    url: e.HISTORIAN_URL || 'http://127.0.0.1:9124', token: e.HISTORIAN_TOKEN || '',
    days: Number(e.HISTORY_DAYS || 28), end, seed: e.SEED || '20261203',
    ttlHours: Math.max(0, Math.floor(Number(e.HISTORY_TTL_HOURS ?? 24))),
    reset: e.RESET === '1', port: e.STATUS_PORT ? Number(e.STATUS_PORT) : null, batch: Number(e.BATCH_LINES || 25000),
    live: e.LIVE ? e.LIVE === '1' : !end
  };
}

/* ── hf-feeder.ts (10 Hz edge data) ── */

const HfEnv = {
  HISTORIAN_URL: envUrl('HISTORIAN_URL'),
  HISTORIAN_TOKEN: anyString,
  /* the model clamps these and reads anything else as the default, as before */
  HF_ASSETS: anyString,
  HF_RATE_HZ: anyString,
  HF_TTL_HOURS: envNumber('HF_TTL_HOURS', 'a number of hours'),
  HF_BACKFILL_MINUTES: envNumber('HF_BACKFILL_MINUTES', 'a number of minutes'),
  HF_SEED: anyString,
  HF_END: envTime('HF_END'),
  HF_RESET: anyString,
  STATUS_PORT: envPort('STATUS_PORT'),
  STATUS_HOST: anyString
};
const decodeHf = Schema.decodeUnknownResult(Schema.Struct(HfEnv), OPTS);
export interface HfConfig {
  url: string;
  token: string;
  assets: number;
  rateHz: number;
  ttlHours: number;
  backfillMinutes: number;
  seed: string;
  /* '' = live */
  end: string;
  reset: boolean;
  port: number | null;
  host: string;
}
export function decodeHfEnv(env: Env): HfConfig {
  const e = orThrow(decodeHf(pick(env, Object.keys(HfEnv))));
  return {
    url: e.HISTORIAN_URL || 'http://127.0.0.1:9124', token: e.HISTORIAN_TOKEN || '',
    assets: Number(e.HF_ASSETS || 8), rateHz: Number(e.HF_RATE_HZ || 10), ttlHours: Math.max(1, Math.floor(Number(e.HF_TTL_HOURS || 4))),
    backfillMinutes: Number(e.HF_BACKFILL_MINUTES ?? 15), seed: e.HF_SEED || '20261203', end: e.HF_END || '',
    reset: e.HF_RESET === '1', port: e.STATUS_PORT ? Number(e.STATUS_PORT) : null, host: e.STATUS_HOST || '0.0.0.0'
  };
}

/* ── influxdb-server.ts ── */

const ServerEnv = {
  HISTORIAN_INFLUXDB: anyString,
  /* anything that is not a positive number means the default, as before */
  HISTORIAN_QUERY_FILE_LIMIT: anyString,
  HISTORIAN_INFLUXDB_LOG: anyString,
  /* 'default' leaves InfluxDB's own memory settings (caches sized from the computer's RAM); anything else caps them */
  HISTORIAN_INFLUXDB_MEMORY: anyString
};
const decodeServer = Schema.decodeUnknownResult(Schema.Struct(ServerEnv), OPTS);
export interface ServerConfig {
  /* '' = the pinned release */
  exe: string;
  queryFileLimit: number;
  logFilter: string;
  /* false: InfluxDB's own defaults; true: the small caps in influxdb-server.ts MEMORY_ARGS */
  memoryCaps: boolean;
}
export function decodeServerEnv(env: Env): ServerConfig {
  const e = orThrow(decodeServer(pick(env, Object.keys(ServerEnv))));
  return { exe: e.HISTORIAN_INFLUXDB || '', queryFileLimit: Number(e.HISTORIAN_QUERY_FILE_LIMIT) || 20000, logFilter: e.HISTORIAN_INFLUXDB_LOG || 'warn',
    memoryCaps: (e.HISTORIAN_INFLUXDB_MEMORY || '').trim().toLowerCase() !== 'default' };
}

/* ── files ── */

const CatalogAlarm = Schema.Struct({
  type: Schema.String, limit: Schema.Number, deadband: Schema.Number, delayS: Schema.Number, severity: Schema.Number,
  code: Schema.String, text: Schema.optionalKey(Schema.String)
});
const CatalogTag = Schema.Struct({
  site: Schema.String, asset: Schema.String, tag: Schema.String, id: Schema.String, unit: Schema.String,
  decimals: Schema.Number, dataType: Schema.String, description: Schema.String,
  range: Schema.optionalKey(Schema.NullOr(Schema.Struct({ min: Schema.Number, max: Schema.Number }))),
  alarms: Schema.Array(CatalogAlarm),
  source: Schema.Struct({ app: Schema.String, preset: Schema.optionalKey(Schema.String), protocol: Schema.String, endpoint: Schema.String, address: Schema.String })
});
const CatalogSite = Schema.Struct({
  site: Schema.String, app: Schema.String, preset: Schema.String, protocol: Schema.String, endpoint: Schema.String, title: Schema.String
});
const CatalogSchema = Schema.Struct({ sites: Schema.Array(CatalogSite), tags: Schema.Array(CatalogTag) });
export type Catalog = typeof CatalogSchema.Type;
export type CatalogTag = typeof CatalogTag.Type;
export type CatalogAlarm = typeof CatalogAlarm.Type;
const decodeCatalogResult = Schema.decodeUnknownResult(CatalogSchema, OPTS);

/* catalog/tags.json, parsed: the same object when it has the shape the model reads (so /api/catalog serves it as it is) */
export function decodeCatalog(json: unknown, file = 'catalog/tags.json'): Catalog {
  const r = decodeCatalogResult(json);
  if (Result.isFailure(r)) { throw new Error(`${file}: ${messages(r, true).slice(0, 5).join('; ')}`); }
  return json as Catalog;
}

const ReleaseSchema = Schema.Struct({
  product: Schema.String, version: Schema.String, license: Schema.optionalKey(Schema.String),
  builds: Schema.Record(Schema.String, Schema.Struct({ url: Schema.String, sha256: Schema.String.check(Schema.makeFilter(s => /^[0-9a-f]{64}$/.test(s), msg('sha256 must be 64 hex digits'))) }))
});
export type Release = typeof ReleaseSchema.Type;
const decodeReleaseResult = Schema.decodeUnknownResult(ReleaseSchema, OPTS);

/* src/influxdb-release.json, parsed: the same object when it has the shape influxdb-server.ts reads */
export function decodeRelease(json: unknown, file = 'influxdb-release.json'): Release {
  const r = decodeReleaseResult(json);
  if (Result.isFailure(r)) { throw new Error(`${file}: ${messages(r, true).join('; ')}`); }
  return json as Release;
}

/* ── InfluxDB answers ── */

export type Row = Readonly<Record<string, unknown>>;
const Rows = Schema.Array(Schema.Record(Schema.String, Schema.Unknown));
const decodeRowsResult = Schema.decodeUnknownResult(Rows);

/* the rows of POST /api/v3/query_sql (format json): a list of objects, as parsed; throws when the answer is something else */
export function decodeRows(json: unknown): readonly Row[] {
  const r = decodeRowsResult(json);
  if (Result.isFailure(r)) { throw new Error('InfluxDB: the query answer is not a list of rows'); }
  return json as readonly Row[];
}

const ObjectSchema = Schema.Record(Schema.String, Schema.Unknown);
const decodeObjectResult = Schema.decodeUnknownResult(ObjectSchema);

/* GET /ping: { version, revision, product_name, … } as InfluxDB sends it (status shows every key); null when not an object */
export function decodePing(json: unknown): Record<string, unknown> | null {
  const r = decodeObjectResult(json);
  return Result.isSuccess(r) ? json as Record<string, unknown> : null;
}

const DatabaseList = Schema.Array(Schema.Record(Schema.String, Schema.Unknown));
const decodeDatabasesResult = Schema.decodeUnknownResult(DatabaseList);

/* GET /api/v3/configure/database?format=json: [{ "iox::database": name }, …] → the names, without InfluxDB's own (_…) */
export function decodeDatabases(json: unknown): string[] {
  const r = decodeDatabasesResult(json);
  if (Result.isFailure(r)) { throw new Error('InfluxDB: the database list is not a list of objects'); }
  return r.success.map(d => d['iox::database']).filter((d): d is string => typeof d === 'string' && d !== '' && !d.startsWith('_'));
}

const ErrorBody = Schema.Struct({ error: Schema.optionalKey(Schema.Unknown), data: Schema.optionalKey(Schema.Unknown) });
const decodeErrorBodyResult = Schema.decodeUnknownResult(ErrorBody, { onExcessProperty: 'ignore' });

/* the JSON body of a refused request ({ error, data }); null when it is not an object */
export function decodeErrorBody(json: unknown): { error?: unknown; data?: unknown } | null {
  const r = decodeErrorBodyResult(json);
  return Result.isSuccess(r) ? r.success : null;
}
