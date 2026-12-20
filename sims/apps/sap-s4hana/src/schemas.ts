/*
 * schemas.ts: Effect Schemas for what comes in from outside the process:
 *
 *   env              PORT / PROTOCOL_PORT, HOST, SAP_CLIENT, SAP_SID, S4_USERS, S4_PASSWORD, S4_APIKEY, S4_APIKEY_ROLE,
 *                    LOG_REQUESTS, ADVERTISE_HOST, ADVERTISE_PORT (read once at start)
 *   S4_USERS         "USER:password:full|read,…" -> the logon users
 *   settings         validateSettings (the SDK calls it on every settings change, import and preset load)
 *   tag addresses    validateAddress (the KPI path is informational)
 *   files            data/ecc-plant-1000.json (the seed) and service/schema.json (the services), read at start
 *   OData requests   the JSON body envelope of a create / update, $format, $skip / $top / $inlinecount
 *   config UI        the body of POST /api/s4/call
 *
 * The properties inside an OData body are checked against the service's $metadata types by the engine (edm.ts
 * fromJson), with SAP Gateway's error codes. Only this file imports effect: callers get string lists, a plain
 * Decoded result, or a throw with the messages at start.
 */
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as SchemaIssue from 'effect/SchemaIssue';
import { SEED_TABLES } from './world.ts';
import type { Seed } from './world.ts';
import type { ODataSchema, User } from './odata.ts';

/* what the decode functions below return */
export type Decoded<A> = { ok: true; value: A } | { ok: false; error: string };
const ok = <A>(value: A): Decoded<A> => ({ ok: true, value });
const no = <A>(error: string): Decoded<A> => ({ ok: false, error });
const formatter = SchemaIssue.makeFormatterStandardSchemaV1();

/* the messages of a failed decode, in schema order; [] when it decoded */
function messages<A>(r: Result.Result<A, Schema.SchemaError>): string[] {
  if (Result.isSuccess(r)) { return []; }
  return [...new Set(formatter(r.failure.issue).issues.map(i => i.message))];
}
const firstMessage = <A>(r: Result.Result<A, Schema.SchemaError>, fallback: string) => messages(r)[0] ?? fallback;

const msg = (message: string) => ({ message });
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
/* an optional env value: a string matching re; '' means the default */
const envValue = (re: RegExp, message: string) =>
  Schema.optionalKey(Schema.String.annotate(msg(message)).check(Schema.makeFilter(s => s === '' || re.test(s), msg(message))));
const PORT_RE = /^\d+$/;
const envPort = (name: string) => {
  const m = `${name} must be a TCP port 0-65535`;
  return Schema.optionalKey(Schema.String.annotate(msg(m)).check(Schema.makeFilter(s => s === '' || (PORT_RE.test(s) && +s <= 65535), msg(m))));
};

/* ── S4_USERS ── */

const USERS = 'S4_USERS entries must be USER:password or USER:password:full|read';
/* an entry needs a user and, unless S4_PASSWORD gives every user one, a password; the role is full (default) or read */
const userEntry = (passwordOverride: string | undefined) => Schema.String.check(Schema.makeFilter(s => {
  const [user = '', password, role = 'full'] = s.split(':');
  return user !== '' && (password !== undefined || !!passwordOverride) && (role === 'full' || role === 'read');
}, msg(USERS)));

/* the entries of a S4_USERS value that are not USER:password[:full|read] ([] when all are fine) */
export function badUsers(spec: string | undefined, passwordOverride?: string): string[] {
  const decode = Schema.decodeUnknownResult(userEntry(passwordOverride));
  return String(spec || '').split(',').map(s => s.trim()).filter(Boolean).filter(e => Result.isFailure(decode(e)));
}

/* "USER:password:full|read,…" -> user (upper case) -> { user, password, role }; passwordOverride replaces every
   password. Lenient, as the simulator always read it: start() and main() check the env value once (badUsers) */
export function parseUsers(spec: string | undefined, passwordOverride?: string): Map<string, User> {
  return new Map(String(spec || '').split(',').map(s => s.trim()).filter(Boolean).map((s): [string, User] => {
    const [user = '', password, role = 'full'] = s.split(':');
    return [user.toUpperCase(), { user: user.toUpperCase(), password: passwordOverride || password, role }];
  }));
}

/* ── env ── */

/* HTTP token characters: the client and system id go into the realm and the SAP_SESSIONID_<sid>_<client> cookie name */
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]*$/;
const Env = Schema.Struct({
  PORT: envPort('PORT'),
  PROTOCOL_PORT: envPort('PROTOCOL_PORT'),
  HOST: envValue(/^\S*$/, 'HOST must be an address to listen on, e.g. 0.0.0.0'),
  SAP_CLIENT: envValue(TOKEN, 'SAP_CLIENT must be a client number, e.g. 100 (no spaces or punctuation)'),
  SAP_SID: envValue(TOKEN, 'SAP_SID must be a system id, e.g. S4H (no spaces or punctuation)'),
  S4_USERS: Schema.optionalKey(Schema.String),
  S4_PASSWORD: Schema.optionalKey(Schema.String),
  S4_APIKEY: Schema.optionalKey(Schema.String),
  S4_APIKEY_ROLE: envValue(/^(full|read)$/, 'S4_APIKEY_ROLE must be full or read'),
  LOG_REQUESTS: envValue(/^[01]$/, 'LOG_REQUESTS must be 0 or 1'),
  ADVERTISE_HOST: envValue(/^[^\s/]+$/, 'ADVERTISE_HOST must be a host name or address'),
  ADVERTISE_PORT: envPort('ADVERTISE_PORT')
});
const decodeEnvResult = Schema.decodeUnknownResult(Env, { errors: 'all', onExcessProperty: 'ignore' });
const ENV_KEYS = ['PORT', 'PROTOCOL_PORT', 'HOST', 'SAP_CLIENT', 'SAP_SID', 'S4_USERS', 'S4_PASSWORD', 'S4_APIKEY', 'S4_APIKEY_ROLE', 'LOG_REQUESTS', 'ADVERTISE_HOST', 'ADVERTISE_PORT'] as const;
export type S4Env = Partial<Record<typeof ENV_KEYS[number], string>>;

/* the simulator's variables of an environment, checked; the values stay strings (''/absent = the caller's default,
   as before). Throws with every bad value named */
export function decodeEnv(env: Record<string, string | undefined>): S4Env {
  const given: Record<string, string> = {};
  for (const k of ENV_KEYS) { const v = env[k]; if (v !== undefined) { given[k] = v; } }
  const r = decodeEnvResult(given);
  const errs = messages(r);
  const bad = badUsers(given['S4_USERS'], given['S4_PASSWORD']);
  if (bad.length) { errs.push(`${USERS} (bad: ${bad.map(e => e.split(':')[0] || '(no user)').join(', ')})`); }
  if (errs.length) { throw new Error(errs.join('; ')); }
  return given;
}

/* ── settings ──
 * Checked as the simulator always checked them, message for message: a key that is absent is the default. */

const optional = (pred: (v: unknown) => boolean, message: string) =>
  Schema.optionalKey(Schema.Unknown.check(Schema.makeFilter(v => v === undefined || pred(v), msg(message))));
const wholeAtLeast = (min: number) => (v: unknown) => Number.isInteger(Number(v)) && Number(v) >= min;
const SettingsChecks = Schema.Struct({
  client: optional(v => /^\d{3}$/.test(String(v)), 'client must be 3 digits'),
  sid: optional(v => /^[A-Z][A-Z0-9]{2}$/.test(String(v)), 'sid must be 3 characters, letter first'),
  activityIntervalS: optional(v => Number(v) >= 1, 'activityIntervalS must be at least 1'),
  activityMaxOpenOrders: optional(wholeAtLeast(0), 'activityMaxOpenOrders must be a whole number >= 0'),
  activityMaxOpenDeliveries: optional(wholeAtLeast(0), 'activityMaxOpenDeliveries must be a whole number >= 0'),
  activityKeepDone: optional(wholeAtLeast(10), 'activityKeepDone must be a whole number >= 10'),
  users: optional(v => Array.isArray(v), 'users must be a list')
});
const decodeSettingsResult = Schema.decodeUnknownResult(SettingsChecks, { errors: 'all', onExcessProperty: 'ignore' });
/* entry i of settings.users: a user of 1-12 characters, the role full or read (or none: full) */
const prop = (u: unknown, k: string): unknown => (u && typeof u === 'object' ? (u as Record<string, unknown>)[k] : undefined);
const settingsUser = (i: number) => Schema.Unknown.check(
  Schema.makeFilter(u => !!u && /^[A-Za-z0-9_.-]{1,12}$/.test(String(prop(u, 'user') || '')), msg(`users[${i}].user must be 1-12 characters`)),
  Schema.makeFilter(u => !u || !prop(u, 'role') || ['full', 'read'].includes(prop(u, 'role') as string), msg(`users[${i}].role must be full or read`))
);

/* the settings errors, [] when valid */
export function validateSettings(s: Record<string, unknown>): string[] {
  const errs = messages(decodeSettingsResult(s));
  const users = s['users'];
  if (Array.isArray(users)) {
    users.forEach((u: unknown, i) => { errs.push(...messages(Schema.decodeUnknownResult(settingsUser(i), { errors: 'all' })(u))); });
  }
  return errs;
}

/* ── tag addresses ── */

/* the KPI path is informational (KPI tags are computed from the S/4HANA data): any text, or none */
const Address = Schema.Struct({
  path: Schema.optionalKey(Schema.Union([Schema.Undefined, Schema.Null, Schema.String, Schema.Number]).annotate(msg('path must be text, e.g. Ewm/OpenTasks')))
});
const decodeAddressResult = Schema.decodeUnknownResult(Address, { errors: 'all', onExcessProperty: 'ignore' });
export function addressErrors(a: unknown): string[] { return messages(decodeAddressResult(isObject(a) ? a : {})); }

/* ── files ── */

const SeedRow = Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number]));
const SeedFile = Schema.Struct({
  seededAt: Schema.String,
  tables: Schema.Struct(Object.fromEntries(SEED_TABLES.map(t => {
    const m = `table ${t} is missing or not a list of rows`;
    return [t, Schema.Array(SeedRow).annotate(msg(m)).annotateKey({ messageMissingKey: m })];
  })))
});
const decodeSeedResult = Schema.decodeUnknownResult(SeedFile, { errors: 'all', onExcessProperty: 'ignore' });
/* the parsed seed file, checked: seededAt and every table the world is built from (rows of texts and quantities) */
export function decodeSeed(json: unknown, file: string): Seed {
  const errs = messages(decodeSeedResult(json));
  if (errs.length) { throw new Error(`${file} is not a sap-ecc seed (${errs.slice(0, 5).join('; ')}): run node tools/make-seed.mjs`); }
  return json as Seed;
}

const PropDefS = Schema.Struct({ name: Schema.String, type: Schema.String, maxLength: Schema.optionalKey(Schema.Number), nullable: Schema.optionalKey(Schema.Boolean) });
const ServiceSchema = Schema.Struct({
  services: Schema.Record(Schema.String, Schema.Struct({
    sets: Schema.Record(Schema.String, Schema.Struct({
      type: Schema.String, keys: Schema.Array(Schema.String), props: Schema.Array(PropDefS),
      navs: Schema.Array(Schema.Struct({ name: Schema.String, target: Schema.String, many: Schema.Boolean, on: Schema.Record(Schema.String, Schema.String) }))
    })),
    functionImports: Schema.Array(Schema.Struct({ name: Schema.String, method: Schema.String, returns: Schema.String, params: Schema.Array(PropDefS) }))
  }))
});
const decodeServiceSchemaResult = Schema.decodeUnknownResult(ServiceSchema, { errors: 'all', onExcessProperty: 'ignore' });
/* the parsed service/schema.json, checked (the object itself is kept, with its notes such as handDeclared) */
export function decodeServiceSchema(json: unknown, file: string): ODataSchema {
  const errs = messages(decodeServiceSchemaResult(json));
  if (errs.length) { throw new Error(`${file} is not a service schema (${errs.slice(0, 5).join('; ')}): run node tools/make-metadata.mjs`); }
  return json as ODataSchema;
}

/* ── OData requests ── */

const NOT_OBJECT = 'Malformed request body: expected a JSON object';
const EntityBody = Schema.Unknown.check(Schema.makeFilter(isObject, msg(NOT_OBJECT)));
const Wrapped = Schema.Struct({ d: EntityBody });
const decodeWrapped = Schema.decodeUnknownResult(Wrapped, { onExcessProperty: 'ignore' });
const decodeEntity = Schema.decodeUnknownResult(EntityBody);

/* a create / update body: '' is {}; { d: {…} } (the V2 verbose envelope) or {…} -> the entity's properties */
export function decodeBodyEnvelope(text: string): Decoded<Record<string, unknown>> {
  let raw: unknown;
  try { raw = text ? JSON.parse(text) : {}; } catch { return no('Malformed request body: not valid JSON'); }
  const w = decodeWrapped(raw);
  if (Result.isSuccess(w)) { return ok(w.success.d as Record<string, unknown>); }
  const e = decodeEntity(raw);
  return Result.isSuccess(e) ? ok(e.success as Record<string, unknown>) : no(firstMessage(e, NOT_OBJECT));
}

/* $format: json (any case) or none */
const Format = Schema.String.check(Schema.makeFilter(f => !f || /^json$/i.test(f) || `Format '${f}' is not supported; use $format=json`));
const decodeFormatResult = Schema.decodeUnknownResult(Format);
export function decodeFormat(fmt: string | null): Decoded<string | null> {
  if (fmt === null) { return ok(null); }
  const r = decodeFormatResult(fmt);
  return Result.isSuccess(r) ? ok(fmt) : no(firstMessage(r, 'unsupported $format'));
}

/* $skip, $top (digits), $inlinecount (allpages | none), checked in that order */
const digits = (name: string) => Schema.optionalKey(Schema.String.check(Schema.makeFilter(v => /^\d+$/.test(v) || `Invalid value '${v}' for ${name}`)));
const Paging = Schema.Struct({
  $skip: digits('$skip'),
  $top: digits('$top'),
  $inlinecount: Schema.optionalKey(Schema.String.check(Schema.makeFilter(v => !v || v === 'allpages' || v === 'none' || `Invalid value '${v}' for $inlinecount`)))
});
const decodePagingResult = Schema.decodeUnknownResult(Paging);
export function decodePaging(q: URLSearchParams): Decoded<{ skip: number; top: number; count: boolean }> {
  const given: Record<string, string> = {};
  for (const k of ['$skip', '$top', '$inlinecount']) { const v = q.get(k); if (v !== null) { given[k] = v; } }
  const r = decodePagingResult(given);
  if (Result.isFailure(r)) { return no(firstMessage(r, 'invalid paging')); }
  const p = r.success;
  return ok({ skip: p.$skip === undefined ? 0 : +p.$skip, top: p.$top === undefined ? Infinity : +p.$top, count: p.$inlinecount === 'allpages' });
}

/* ── config UI: POST /api/s4/call ── */

const text = (name: string) => Schema.optionalKey(Schema.Union([Schema.Undefined, Schema.Null, Schema.String]).annotate(msg(`${name} must be text`)));
const CallBody = Schema.Struct({ method: text('method'), path: text('path'), body: Schema.optionalKey(Schema.Unknown), ifMatch: text('ifMatch') });
const decodeCallResult = Schema.decodeUnknownResult(CallBody, { errors: 'all', onExcessProperty: 'ignore' });
export interface CallRequest { method: string; path: string; body: unknown; ifMatch: string }
/* { method (GET), path, body?, ifMatch? (*) } */
export function decodeCall(b: unknown): Decoded<CallRequest> {
  const r = decodeCallResult(isObject(b) ? b : {});
  if (Result.isFailure(r)) { return no(messages(r).join('; ')); }
  const c = r.success;
  return ok({ method: String(c.method || 'GET').toUpperCase(), path: String(c.path || ''), body: c.body, ifMatch: c.ifMatch || '*' });
}
