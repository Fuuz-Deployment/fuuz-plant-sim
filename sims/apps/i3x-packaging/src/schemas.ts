/*
 * schemas.ts — Effect Schemas for everything that comes in from outside the process:
 *
 *   env              PROTOCOL_PORT, ADVERTISE_HOST, ADVERTISE_PORT, I3X_AUTH_TOKEN (read once at start)
 *   settings         the scalar keys of validateSettings (the i3X model's cross-references stay in i3x/space.ts)
 *   tag addresses    the field types of validateAddress (its graph rules stay in i3x/space.ts)
 *   i3X requests     the query parameters and the request-body fields every route reads (element / subscription id
 *                    lists, maxDepth, startTime / endTime, clientId, subscriptionId, relationshipType, updates[]
 *                    of PUT /objects/value and PUT /objects/history)
 *
 * Each rule carries the message the server answered with before (tests and clients read them). Only this file
 * imports effect: callers get string lists, a Decoded result, or a throw at start.
 */
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as SchemaIssue from 'effect/SchemaIssue';

/* what the decode functions below return */
export type Decoded<A> = { ok: true; value: A } | { ok: false; error: string };
const ok = <A>(value: A): Decoded<A> => ({ ok: true, value });
const no = <A>(error: string): Decoded<A> => ({ ok: false, error });
const formatter = SchemaIssue.makeFormatterStandardSchemaV1();
const OPTS = { errors: 'all', onExcessProperty: 'ignore' } as const;

/* the messages of a failed decode, in schema order; [] when it decoded */
function messages<A>(r: Result.Result<A, Schema.SchemaError>): string[] {
  if (Result.isSuccess(r)) { return []; }
  return [...new Set(formatter(r.failure.issue).issues.map(i => i.message))];
}
/* a decode result → Decoded, with the first message (or the fallback) on failure */
function decoded<A>(r: Result.Result<A, Schema.SchemaError>, fallback: string): Decoded<A> {
  return Result.isSuccess(r) ? ok(r.success) : no(messages(r)[0] ?? fallback);
}

const msg = (message: string) => ({ message });
/* absent or undefined, else the schema; every failure reports `message` */
const optional = <S extends Schema.Top>(s: S, message: string) =>
  Schema.optionalKey(Schema.Union([Schema.Undefined, s]).annotate(msg(message)));
/* a number, or a string holding one (settings come from forms and hand-edited JSON); pred sees Number(x) */
const numeric = (pred: (n: number) => boolean, message: string) =>
  Schema.Union([Schema.Number, Schema.String]).annotate(msg(message)).check(Schema.makeFilter(x => pred(Number(x)), msg(message)));
const literals = <const L extends readonly string[]>(l: L, message: string) => Schema.Literals(l).annotate(msg(message));

/* ── env ── */

const isPort = (s: string) => s === '' || (/^\d+$/.test(s) && +s <= 65535);
const envPort = (name: string) => Schema.optionalKey(Schema.String.check(Schema.makeFilter(isPort, msg(`${name} must be a TCP port 0-65535`))));
const Env = Schema.Struct({
  PROTOCOL_PORT: envPort('PROTOCOL_PORT'),
  ADVERTISE_PORT: envPort('ADVERTISE_PORT'),
  ADVERTISE_HOST: Schema.optionalKey(Schema.String.check(Schema.makeFilter(s => !/[\s/]/.test(s), msg('ADVERTISE_HOST must be a host name or address')))),
  I3X_AUTH_TOKEN: Schema.optionalKey(Schema.String)
});
const decodeEnvResult = Schema.decodeUnknownResult(Env, OPTS);
const ENV_KEYS = ['PROTOCOL_PORT', 'ADVERTISE_PORT', 'ADVERTISE_HOST', 'I3X_AUTH_TOKEN'] as const;

export interface I3xEnv {
  /* the i3X port; undefined = settings.port (8000) */
  protocolPort: number | undefined;
  advertiseHost: string;
  /* what the Device page shows: ADVERTISE_PORT, else PROTOCOL_PORT, else '' (= settings.port) */
  advertisePort: string;
  /* '' = none (settings.authToken applies) */
  authToken: string;
}

/* the protocol's environment; an empty value means the default, as before. Throws with every bad value named */
export function decodeEnv(env: Readonly<Record<string, string | undefined>>): I3xEnv {
  const given: Record<string, string> = {};
  for (const k of ENV_KEYS) { const v = env[k]; if (v !== undefined) { given[k] = v; } }
  const r = decodeEnvResult(given);
  if (Result.isFailure(r)) { throw new Error(messages(r).join('; ')); }
  const e = r.success;
  return {
    protocolPort: e.PROTOCOL_PORT ? +e.PROTOCOL_PORT : undefined,
    advertiseHost: e.ADVERTISE_HOST || 'localhost',
    advertisePort: e.ADVERTISE_PORT || e.PROTOCOL_PORT || '',
    authToken: e.I3X_AUTH_TOKEN || ''
  };
}

/* ── settings (the scalar keys; key order = the order the errors are reported in) ── */

const positive = (k: string) => optional(numeric(n => n > 0, `${k} must be > 0`), `${k} must be > 0`);
const SettingsChecks = Schema.Struct({
  port: optional(numeric(n => Number.isInteger(n) && n > 0 && n < 65536, 'port must be 1..65535'), 'port must be 1..65535'),
  stream: optional(literals(['allow', 'refuse'], 'stream must be allow or refuse'), 'stream must be allow or refuse'),
  historyWrites: optional(literals(['on', 'off'], 'historyWrites must be on or off'), 'historyWrites must be on or off'),
  writeMode: optional(literals(['override', 'writable'], 'writeMode must be override or writable'), 'writeMode must be override or writable'),
  basePath: optional(Schema.String.annotate(msg('basePath must start with /')).check(Schema.makeFilter(s => /^\/[A-Za-z0-9/_-]*$/.test(s), msg('basePath must start with /'))), 'basePath must start with /'),
  historyMinutes: positive('historyMinutes'),
  historyMaxPoints: positive('historyMaxPoints'),
  queueLimit: positive('queueLimit'),
  subscriptionTtlS: positive('subscriptionTtlS'),
  authToken: optional(Schema.String.annotate(msg('authToken must be a string')), 'authToken must be a string')
});
const decodeSettingsResult = Schema.decodeUnknownResult(SettingsChecks, OPTS);

/* the errors of the scalar settings, [] when valid */
export function settingsErrors(s: unknown): string[] { return messages(decodeSettingsResult(s)); }

/* ── tag addresses (field types; '' and absent = the default) ── */

const addrField = (k: string) => optional(Schema.String.annotate(msg(`${k} must be a string`)), `${k} must be a string`);
const Address = Schema.Struct({
  elementId: addrField('elementId'),
  parentId: addrField('parentId'),
  attribute: addrField('attribute'),
  typeElementId: addrField('typeElementId')
});
const decodeAddressResult = Schema.decodeUnknownResult(Address, OPTS);

export function addressErrors(a: unknown): string[] {
  return messages(decodeAddressResult(a !== null && typeof a === 'object' && !Array.isArray(a) ? a : {}));
}

/* ── i3X query parameters ── */

const Query = Schema.Struct({
  namespaceUri: Schema.optionalKey(Schema.String),
  typeElementId: Schema.optionalKey(Schema.String),
  includeMetadata: Schema.optionalKey(Schema.String),
  root: Schema.optionalKey(Schema.String)
});
const decodeQueryResult = Schema.decodeUnknownResult(Query, OPTS);
export interface I3xQuery { namespaceUri: string | null; typeElementId: string | null; includeMetadata: boolean; root: boolean }

/* the query parameters the GET routes read (the first of a repeated one); a flag is on only as "true" */
export function decodeQuery(q: URLSearchParams): I3xQuery {
  const given: Record<string, string> = {};
  for (const k of ['namespaceUri', 'typeElementId', 'includeMetadata', 'root']) { const v = q.get(k); if (v !== null) { given[k] = v; } }
  const r = decodeQueryResult(given);
  const v: Partial<Record<'namespaceUri' | 'typeElementId' | 'includeMetadata' | 'root', string>> = Result.isSuccess(r) ? r.success : {};
  return { namespaceUri: v.namespaceUri || null, typeElementId: v.typeElementId || null, includeMetadata: v.includeMetadata === 'true', root: v.root === 'true' };
}

/* ── i3X request-body fields ── */

export type Body = Record<string, unknown>;

const idList = (key: string) => {
  const message = `${key}: array of strings required`;
  return Schema.decodeUnknownResult(Schema.Array(Schema.String.annotate(msg(message))).annotate(msg(message)));
};
const ID_LISTS = { elementIds: idList('elementIds'), subscriptionIds: idList('subscriptionIds') };
/* body.elementIds / body.subscriptionIds: an array of strings */
export function idsOf(body: Body, key: keyof typeof ID_LISTS = 'elementIds'): Decoded<readonly string[]> {
  return decoded(ID_LISTS[key](body[key]), `${key}: array of strings required`);
}

const DEPTH = 'maxDepth must be an integer >= 0 (0 = infinite)';
const MaxDepth = Schema.Union([Schema.Undefined, Schema.Null, Schema.Number.check(Schema.makeFilter(n => Number.isInteger(n) && n >= 0, msg(DEPTH)))]).annotate(msg(DEPTH));
const decodeMaxDepthResult = Schema.decodeUnknownResult(MaxDepth);
/* body.maxDepth: absent / null = 1, else an integer >= 0 (0 = infinite) */
export function maxDepthOf(body: Body): Decoded<number> {
  const r = decoded(decodeMaxDepthResult(body['maxDepth']), DEPTH);
  return r.ok ? ok(r.value ?? 1) : r;
}

const timeField = (key: string) => {
  const message = `${key}: RFC 3339 timestamp required`;
  return Schema.decodeUnknownResult(Schema.String.annotate(msg(message)).check(Schema.makeFilter(s => !Number.isNaN(Date.parse(s)), msg(message))));
};
const TIMES = { startTime: timeField('startTime'), endTime: timeField('endTime') };
/* body.startTime / body.endTime: a timestamp Date.parse reads → epoch ms */
export function timeOf(body: Body, key: keyof typeof TIMES): Decoded<number> {
  const r = decoded(TIMES[key](body[key]), `${key}: RFC 3339 timestamp required`);
  return r.ok ? ok(Date.parse(r.value)) : r;
}

const required = (key: string) => {
  const message = `${key}: Field required`;
  return Schema.decodeUnknownResult(Schema.String.annotate(msg(message)).check(Schema.makeFilter(s => s.length > 0, msg(message))));
};
const REQUIRED = { clientId: required('clientId'), subscriptionId: required('subscriptionId') };
/* body.clientId / body.subscriptionId: a non-empty string */
export function requiredOf(body: Body, key: keyof typeof REQUIRED): Decoded<string> {
  return decoded(REQUIRED[key](body[key]), `${key}: Field required`);
}

const REL = 'relationshipType must be a string or null';
const decodeRelResult = Schema.decodeUnknownResult(Schema.Union([Schema.Undefined, Schema.Null, Schema.String]).annotate(msg(REL)));
/* body.relationshipType: absent / null = every relationship */
export function relationshipTypeOf(body: Body): Decoded<string | null> {
  const r = decoded(decodeRelResult(body['relationshipType']), REL);
  return r.ok ? ok(r.value ?? null) : r;
}

const UPDATES = 'updates: array required';
const decodeUpdatesResult = Schema.decodeUnknownResult(Schema.Array(Schema.Unknown).annotate(msg(UPDATES)));
/* body.updates of PUT /objects/value and PUT /objects/history: an array (each item is checked on its own) */
export function updatesOf(body: Body): Decoded<readonly unknown[]> { return decoded(decodeUpdatesResult(body['updates']), UPDATES); }

/* PUT /objects/value item: { elementId, value: { value } } (elementId is checked against the address space first) */
const VALUE_WRITE = 'updates[].value.value is required';
const ValueWrite = Schema.Struct({
  value: Schema.Struct({ value: Schema.Unknown.pipe(Schema.annotateKey({ messageMissingKey: VALUE_WRITE })) }).annotate(msg(VALUE_WRITE)).pipe(Schema.annotateKey({ messageMissingKey: VALUE_WRITE }))
}).annotate(msg(VALUE_WRITE));
const decodeValueWriteResult = Schema.decodeUnknownResult(ValueWrite, { onExcessProperty: 'ignore' });
/* → the value to write */
export function valueWriteOf(u: unknown): Decoded<unknown> {
  const r = decoded(decodeValueWriteResult(u), VALUE_WRITE);
  return r.ok ? ok(r.value.value.value) : r;
}

/* PUT /objects/history item value: { value, quality, timestamp }; the first failing rule is the answer */
export type Quality = 'Good' | 'GoodNoData' | 'Bad' | 'Uncertain';
export interface Vqt { value: unknown; quality: Quality; timestamp: string }
const SHAPE = 'updates[].value needs value, quality and timestamp';
const QUALITIES: readonly string[] = ['Good', 'GoodNoData', 'Bad', 'Uncertain'];
const NO_VALUE: readonly string[] = ['Bad', 'GoodNoData'];
const HistoryWrite = Schema.Struct({
  value: Schema.Unknown.pipe(Schema.annotateKey({ messageMissingKey: SHAPE })),
  quality: Schema.String.annotate(msg(SHAPE)).pipe(Schema.annotateKey({ messageMissingKey: SHAPE })),
  timestamp: Schema.String.annotate(msg(SHAPE)).pipe(Schema.annotateKey({ messageMissingKey: SHAPE }))
}).annotate(msg(SHAPE)).check(
  Schema.makeFilter(v => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(v.timestamp) && !Number.isNaN(Date.parse(v.timestamp)), msg('timestamp must be RFC 3339 UTC (…Z)')),
  Schema.makeFilter(v => QUALITIES.includes(v.quality), msg('quality must be Good, GoodNoData, Bad or Uncertain')),
  Schema.makeFilter(v => (v.value === null) === NO_VALUE.includes(v.quality), msg('null values go with Bad / GoodNoData, and only those'))
);
const decodeHistoryWriteResult = Schema.decodeUnknownResult(HistoryWrite, OPTS);
/* → the record to store */
export function historyWriteOf(v: unknown): Decoded<Vqt> {
  const r = decoded(decodeHistoryWriteResult(v), SHAPE);
  return r.ok ? ok({ value: r.value.value, quality: r.value.quality as Quality, timestamp: r.value.timestamp }) : r;
}
