/*
 * schemas.ts — Effect Schemas for everything that comes in from outside the process:
 *
 *   env              OPCUA_PORT, ADVERTISE_HOST, ADVERTISE_PORT, PLANT_FLOOR_HOST, OPCUA_ALT_HOSTS,
 *                    OPCUA_ADVERTISED_URLS, OPCUA_APPLICATION_URI, STATE_FILE (read at start)
 *   settings         validateSettings (the SDK calls it on every settings change, import and preset load)
 *   tag addresses    validateAddress  (the SDK calls it for every tag)
 *   dispatch         the JSON a client writes to MES/Dispatch/Request
 *   saved jobs       opcua-mes-jobs.json, read back at start
 *
 * Each rule carries the message the simulator reports for it (word for word as before, the UI and tests
 * show them). Only this file imports effect: callers get string lists, plain values or null.
 */
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as SchemaIssue from 'effect/SchemaIssue';
import type { Job } from './mes.ts';

/* what the decode functions below return */
export type Decoded<A> = { ok: true; value: A } | { ok: false; error: string };
const formatter = SchemaIssue.makeFormatterStandardSchemaV1();

/*
 * the messages of a failed decode, in schema order; [] when it decoded. A message may hold "[#]": it is replaced
 * by the index the issue's path names (workCenters[2].id …).
 */
function messages<A>(r: Result.Result<A, Schema.SchemaError>): string[] {
  if (Result.isSuccess(r)) { return []; }
  return [...new Set(formatter(r.failure.issue).issues.map(i => {
    const seg = i.path?.[1];
    const index = typeof seg === 'object' && seg !== null ? seg.key : seg;
    return i.message.replace('[#]', `[${String(index)}]`);
  }))];
}

const msg = (message: string) => ({ message });
/* a value the old checks coerced with +x: pred sees Number(x); undefined (absent) passes */
const coerced = (pred: (n: number) => boolean, message: string) =>
  Schema.optionalKey(Schema.Unknown.check(Schema.makeFilter(x => x === undefined || pred(Number(x)), msg(message))));

/* ── env ── */

const isPort = (s: string) => s === '' || (/^\d+$/.test(s) && +s <= 65535);
const isHost = (s: string) => !/[\s/]/.test(s);
const Env = Schema.Struct({
  OPCUA_PORT: Schema.optionalKey(Schema.String.check(Schema.makeFilter(isPort, msg('OPCUA_PORT must be a TCP port 0-65535')))),
  ADVERTISE_PORT: Schema.optionalKey(Schema.String.check(Schema.makeFilter(isPort, msg('ADVERTISE_PORT must be a TCP port 0-65535')))),
  ADVERTISE_HOST: Schema.optionalKey(Schema.String.check(Schema.makeFilter(isHost, msg('ADVERTISE_HOST must be a host name or address')))),
  PLANT_FLOOR_HOST: Schema.optionalKey(Schema.String.check(Schema.makeFilter(isHost, msg('PLANT_FLOOR_HOST must be a host name or address')))),
  OPCUA_ALT_HOSTS: Schema.optionalKey(Schema.String),
  OPCUA_ADVERTISED_URLS: Schema.optionalKey(Schema.String.check(Schema.makeFilter(
    s => s.split(',').map(x => x.trim()).filter(Boolean).every(u => /^opc\.tcp:\/\/[^\s/]+/.test(u)),
    msg('OPCUA_ADVERTISED_URLS must be a comma list of opc.tcp://host:port URLs')))),
  OPCUA_APPLICATION_URI: Schema.optionalKey(Schema.String),
  STATE_FILE: Schema.optionalKey(Schema.String)
});
const decodeEnvResult = Schema.decodeUnknownResult(Env, { errors: 'all', onExcessProperty: 'ignore' });
const ENV_KEYS = ['OPCUA_PORT', 'ADVERTISE_PORT', 'ADVERTISE_HOST', 'PLANT_FLOOR_HOST', 'OPCUA_ALT_HOSTS', 'OPCUA_ADVERTISED_URLS', 'OPCUA_APPLICATION_URI', 'STATE_FILE'] as const;

export interface MesEnv {
  opcuaPort: number;
  advertiseHost: string;
  /* as given ('' = not set), shown in the UI endpoint */
  advertisePort: string;
  plantFloorHost: string;
  altHosts: string;
  advertisedUrls: string;
  applicationUri: string;
  stateFile: string;
}

/* the simulator's environment (defaults: port 4840, host localhost, urn:plant-sims:opcua-mes); throws on a bad value */
export function decodeEnv(env: Record<string, string | undefined>): MesEnv {
  const given: Record<string, string> = {};
  for (const k of ENV_KEYS) { const v = env[k]; if (v !== undefined) { given[k] = v; } }
  const r = decodeEnvResult(given);
  if (Result.isFailure(r)) { throw new Error(messages(r).join('; ')); }
  const e = r.success;
  return {
    opcuaPort: +(e.OPCUA_PORT || 4840),
    advertiseHost: e.ADVERTISE_HOST || 'localhost',
    advertisePort: e.ADVERTISE_PORT || '',
    plantFloorHost: e.PLANT_FLOOR_HOST || '',
    altHosts: e.OPCUA_ALT_HOSTS || '',
    advertisedUrls: e.OPCUA_ADVERTISED_URLS || '',
    applicationUri: e.OPCUA_APPLICATION_URI || 'urn:plant-sims:opcua-mes',
    stateFile: e.STATE_FILE || ''
  };
}

/* ── settings ── */

const workCenter = Schema.Unknown.check(
  Schema.makeFilter((w: unknown) => { const id = field(w, 'id'); return !!id && /^WC-/.test(String(id)); }, msg('workCenters[#].id must start with WC-')),
  Schema.makeFilter((w: unknown) => Number(field(w, 'idealRatePerMin')) > 0, msg('workCenters[#].idealRatePerMin must be > 0'))
);
function field(o: unknown, k: string): unknown { return o !== null && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined; }

const WC_MSG = 'workCenters must be a non-empty array';
const SettingsChecks = Schema.Struct({
  resourcePath: Schema.optionalKey(Schema.Unknown.check(Schema.makeFilter(x => x === undefined || /^\/[\w\-/.]*$/.test(String(x)), msg('resourcePath must start with / (e.g. /UA/MES)')))),
  security: Schema.optionalKey(Schema.Union([Schema.Undefined, Schema.Literal('none'), Schema.Literal('all')]).annotate(msg('security must be "none" or "all"'))),
  maxJobOrders: coerced(n => Number.isInteger(n) && n >= 1 && n <= 1000, 'maxJobOrders must be 1..1000'),
  methodDelayMs: coerced(n => n >= 0 && n <= 120000, 'methodDelayMs must be 0..120000'),
  workCenters: Schema.optionalKey(Schema.Union([Schema.Undefined, Schema.Array(workCenter).check(Schema.makeFilter(a => a.length > 0, msg(WC_MSG)))]).annotate(msg(WC_MSG))),
  items: Schema.optionalKey(Schema.Unknown.check(Schema.makeFilter(
    x => x === undefined || (Array.isArray(x) && x.length > 0 && !x.some(i => !field(i, 'id'))),
    msg('items must be a non-empty array of { id, description, uom, workMaster }'))))
});
const decodeSettingsResult = Schema.decodeUnknownResult(SettingsChecks, { errors: 'all', onExcessProperty: 'ignore' });

/* the settings errors, [] when valid */
export function settingsErrors(s: unknown): string[] { return messages(decodeSettingsResult(s ?? {})); }

/* ── tag addresses ── */

const PATH_REQUIRED = 'path is required (e.g. MES/WorkCenters/WC-FILL01/QtyGood); the node id is ns=1;s=<path>';
const Address = Schema.Struct({
  path: Schema.String.annotate(msg(PATH_REQUIRED)).annotateKey({ messageMissingKey: PATH_REQUIRED }).check(
    Schema.makeFilter(p => p !== '', msg(PATH_REQUIRED)),
    Schema.makeFilter(p => !p.split('/').some(s => !s.trim()), msg('path segments must not be empty')),
    Schema.makeFilter(p => !/^JobManagement(\/|$)/.test(p), msg('JobManagement/… is reserved for the ISA-95 Job Control objects'))
  ),
  dbBacked: Schema.optionalKey(Schema.Union([Schema.Undefined, Schema.Boolean]).annotate(msg('dbBacked must be true or false')))
}).annotate(msg(PATH_REQUIRED));
const decodeAddressResult = Schema.decodeUnknownResult(Address, { errors: 'first', onExcessProperty: 'ignore' });

/* the first address error ([] when valid), as the simulator always reported one at a time */
export function addressErrors(a: unknown): string[] { return messages(decodeAddressResult(a || {})).slice(0, 1); }

/* ── MES/Dispatch/Request ── */

const Request = Schema.Record(Schema.String, Schema.Unknown);
const decodeRequestResult = Schema.decodeUnknownResult(Request);

/*
 * a Dispatch/Request write: JSON text (or an object, from a scenario) → the request object.
 * error 'json' = not JSON, 'object' = JSON that is not an object (both answer ReturnStatus "Invalid request").
 */
export function decodeDispatchRequest(v: unknown): { ok: true; value: Record<string, unknown> } | { ok: false; error: 'json' | 'object' } {
  let o: unknown;
  try { o = typeof v === 'string' ? JSON.parse(v) : v; } catch { return { ok: false, error: 'json' }; }
  const r = decodeRequestResult(o);
  return Result.isSuccess(r) ? { ok: true, value: r.success } : { ok: false, error: 'object' };
}

/* ── saved jobs (opcua-mes-jobs.json) ── */

const SavedJob = Schema.Struct({ id: Schema.String, state: Schema.String });
const SavedJobsSchema = Schema.Struct({
  jobs: Schema.Array(SavedJob),
  wc: Schema.optionalKey(Schema.Union([Schema.Null, Schema.Array(Schema.Struct({ id: Schema.String, jobId: Schema.optionalKey(Schema.Union([Schema.Null, Schema.String])) }))]))
});
const decodeSavedJobsResult = Schema.decodeUnknownResult(SavedJobsSchema, { onExcessProperty: 'ignore' });

/* the jobs as saved by Mes.toJSON (dates are ISO strings until Mes.restore revives them) */
export interface SavedJobs { seq?: unknown; lotSeq?: unknown; jobs: Array<Omit<Job, 'scheduledStart' | 'scheduledEnd' | 'actualStart' | 'actualEnd' | 'storedAt'> & Record<string, unknown>>; wc?: Array<{ id: string; jobId?: string | null }> | null }

/* the saved jobs file's content → the jobs to restore, or null when it is not a jobs file */
export function decodeSavedJobs(data: unknown): SavedJobs | null {
  /* the decoded value drops the fields the schema does not list: hand back the checked original */
  return Result.isSuccess(decodeSavedJobsResult(data)) ? data as SavedJobs : null;
}
