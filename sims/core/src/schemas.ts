/*
 * schemas.ts — Effect Schemas for what comes into the SDK from outside the process:
 *
 *   the environment   what startSim, apiSecurity and fuuzSetup read (PRESET, STATE_FILE, UI_PORT, UI_HOST,
 *                     DEVICE_NAME, SEED, TIME_FACTOR, SIM_ALLOWED_ORIGINS, SIM_API_TOKEN, FUUZ_*): each one
 *                     unset or a string
 *   request bodies    the top-level shape of the JSON a route reads fields or a list from (api.ts)
 *
 * The bodies keep the answers the API has always given: a route that reads fields reads them from an object;
 * an array, string, number or boolean has none of them (as before, when reading them found nothing), and null
 * throws the TypeError reading a field from null threw before (500). The config, tag, fault, alarm,
 * scenario and posting rules stay plain TypeScript (config.ts and the rest): their messages are part of the API.
 * Nothing on the hot path (tick, values) is decoded.
 *
 * Only this file imports effect: callers get plain values, or an Error.
 */
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as SchemaIssue from 'effect/SchemaIssue';

const formatter = SchemaIssue.makeFormatterStandardSchemaV1();
/* the first message of a failed decode, with its path */
function firstIssue(e: Schema.SchemaError): string {
  const i = formatter(e.issue).issues[0];
  if (!i) { return 'invalid'; }
  const path = (i.path ?? []).map(p => String(typeof p === 'object' ? p.key : p)).join('.');
  return path ? `${path} ${i.message}` : i.message;
}

/* ── the environment ── */

const msg = (message: string) => ({ message });
/* unset, or a string (an empty string counts as unset where it is read) */
const envVar = Schema.optionalKey(Schema.UndefinedOr(Schema.String).annotate(msg('must be a string')));

const SimEnv = Schema.Struct({
  PRESET: envVar,
  STATE_FILE: envVar,
  UI_PORT: envVar,
  UI_HOST: envVar,
  DEVICE_NAME: envVar,
  SEED: envVar,
  TIME_FACTOR: envVar,
  SIM_ALLOWED_ORIGINS: envVar,
  SIM_API_TOKEN: envVar,
  FUUZ_GATEWAY_NAME: envVar,
  FUUZ_GATEWAY_URL: envVar,
  FUUZ_GATEWAY_PROBE: envVar,
  FUUZ_PACKAGE_NAME: envVar,
  FUUZ_PACKAGE_VERSION: envVar,
  FUUZ_PACKAGE_URL: envVar,
  FUUZ_DASHBOARD_ROUTE: envVar,
  FUUZ_ROLE: envVar,
  FUUZ_DEVICES: envVar
}).annotate(msg('the environment must be an object of strings'));
/* the variables the SDK reads, each unset or a string */
export type SimEnv = typeof SimEnv.Type;
/* what a caller passes as env: process.env, or an object of the same shape */
export type EnvInput = Readonly<Record<string, string | undefined>>;
const decodeEnvResult = Schema.decodeUnknownResult(SimEnv, { onExcessProperty: 'ignore' });

/* env → the variables the SDK reads; throws "invalid environment: <NAME> must be a string" for any other value */
export function decodeEnv(env: unknown): SimEnv {
  const r = decodeEnvResult(env);
  if (Result.isSuccess(r)) { return r.success; }
  throw new Error('invalid environment: ' + firstIssue(r.failure));
}

/* ── request bodies ── */

/* the fields a route reads from its JSON body */
export type BodyFields = Readonly<Record<string, unknown>>;
const isBodyObject = Schema.is(Schema.Record(Schema.String, Schema.Unknown));
const isBodyList = Schema.is(Schema.Array(Schema.Unknown));

/*
 * A route that reads fields from its body (PUT /api/device, POST /api/device/state, POST /api/faults,
 * POST /api/tags/import, POST /api/tags/:id/write, PUT /api/log, POST /api/config/reset):
 * an object as it is; an array, string, number or boolean reads as {}; null throws the TypeError reading
 * `first` (the field the route reads first) from it threw before.
 */
export function bodyFields(body: unknown, first: string): BodyFields {
  if (isBodyObject(body) && !isBodyList(body)) { return body; }
  if (body === null) { throw new TypeError(`Cannot read properties of null (reading '${first}')`); }
  return {};
}

/* A route whose fields are all optional and that read null as {} too (POST /api/tags, PUT /api/alarms/ack-tags). */
export function bodyObject(body: unknown): BodyFields {
  return isBodyObject(body) && !isBodyList(body) ? body : {};
}

/*
 * A route that takes a list (PUT /api/groups, /api/faults/random, /api/alarms/catalog, /api/postings,
 * /api/scenarios): the body when it is an array, else body[key] (null as in bodyFields). The entries, and a
 * body[key] that is not a list, are the Simulator's to refuse, as before.
 */
export function bodyList(body: unknown, key: string): unknown {
  return isBodyList(body) ? body : bodyFields(body, key)[key];
}
