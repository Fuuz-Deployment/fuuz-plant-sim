/*
 * schemas.ts: Effect Schemas for what comes in from outside the process:
 *
 *   env              PROTOCOL_PORT, RFC_PORT, ECC_DB, ECC_RESEED, ECC_AGE, ECC_RFC_PASSWORD, STATE_FILE,
 *                    ADVERTISE_HOST, ADVERTISE_PORT, ADVERTISE_GATEWAY_PORT (read once at start)
 *   settings         validateSettings: client, sysnr, sid, ports, failure rates, session timeout, users
 *   tag addresses    the informational KPI path
 *   JSON RFC calls   the bodies of POST /rfc/v1/call · /status · /batch · /sessions (connection, functionName,
 *                    parameters, options, sessionId, calls, stopOnError) and the HTTP Basic credentials
 *   SOAP requests    the envelope after the XML parse (Envelope → Body → the function module element)
 *   config UI API    POST /api/ecc/call and POST /api/ecc/locks
 *
 * The RFC parameters themselves (scalars, structures, tables) are converted by the engine against the DDIC
 * (ecc/abap.ts fromRfc, ecc/system.ts): those are node-rfc's conversion errors, field by field.
 * Each rule carries the message the simulator answered with before. Only this file imports effect: callers
 * get string lists, a Decoded result, or a throw at start.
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
const isObject = (u: unknown): u is Readonly<Record<string, unknown>> => u !== null && typeof u === 'object' && !Array.isArray(u);
/* an optional key: absent, or the schema; every failure reports `message` */
const optional = <S extends Schema.Top>(s: S, message: string) => Schema.optionalKey(Schema.Union([Schema.Undefined, s]).annotate(msg(message)));
/* a value the old checks read with +x: a number, a numeric string, a boolean or null (pred sees Number(x)) */
const numeric = (pred: (n: number) => boolean, message: string) =>
  Schema.Union([Schema.Number, Schema.String, Schema.Boolean, Schema.Null]).annotate(msg(message)).check(Schema.makeFilter(x => pred(Number(x)), msg(message)));
/* a value the old checks read with String(x): a string or a number whose text matches */
const textual = (re: RegExp, message: string) =>
  Schema.Union([Schema.String, Schema.Number]).annotate(msg(message)).check(Schema.makeFilter(x => re.test(String(x)), msg(message)));

/* ── env ── */

const isPort = (s: string) => s === '' || (/^\d+$/.test(s) && +s <= 65535);
const envPort = (name: string) => Schema.optionalKey(Schema.String.check(Schema.makeFilter(isPort, msg(`${name} must be a TCP port 0-65535`))));
const Env = Schema.Struct({
  PROTOCOL_PORT: envPort('PROTOCOL_PORT'),
  RFC_PORT: envPort('RFC_PORT'),
  ADVERTISE_PORT: envPort('ADVERTISE_PORT'),
  ADVERTISE_GATEWAY_PORT: envPort('ADVERTISE_GATEWAY_PORT'),
  ADVERTISE_HOST: Schema.optionalKey(Schema.String.check(Schema.makeFilter(s => !/[\s/]/.test(s), msg('ADVERTISE_HOST must be a host name or address')))),
  ECC_RESEED: Schema.optionalKey(Schema.String.check(Schema.makeFilter(s => /^[01]?$/.test(s), msg('ECC_RESEED must be 0 or 1')))),
  ECC_AGE: Schema.optionalKey(Schema.String.check(Schema.makeFilter(s => /^[01]?$/.test(s), msg('ECC_AGE must be 0 or 1')))),
  ECC_DB: Schema.optionalKey(Schema.String),
  ECC_RFC_PASSWORD: Schema.optionalKey(Schema.String),
  STATE_FILE: Schema.optionalKey(Schema.String)
});
const decodeEnvResult = Schema.decodeUnknownResult(Env, OPTS);
const ENV_KEYS = ['PROTOCOL_PORT', 'RFC_PORT', 'ADVERTISE_PORT', 'ADVERTISE_GATEWAY_PORT', 'ADVERTISE_HOST', 'ECC_RESEED', 'ECC_AGE', 'ECC_DB', 'ECC_RFC_PASSWORD', 'STATE_FILE'] as const;

export interface EccEnv {
  /* the HTTP endpoint port; undefined = settings.httpPort (8000) */
  protocolPort: number | undefined;
  /* the classic RFC gateway port; undefined = settings.rfcPort, else 33<sysnr> */
  rfcPort: number | undefined;
  /* what the Device page shows: ADVERTISE_PORT / ADVERTISE_GATEWAY_PORT, else PROTOCOL_PORT / RFC_PORT, else '' (= settings) */
  advertiseHost: string;
  advertisePort: string;
  advertiseGatewayPort: string;
  /* the SQLite file; '' = next to STATE_FILE, else /data/ecc.sqlite, else <app>/.data/ecc.sqlite */
  db: string;
  reseed: boolean;
  /* age the store's dates to today on start (src/ecc/aging.ts); ECC_AGE=0 turns it off */
  age: boolean;
  /* '' = the passwords in settings.users */
  rfcPassword: string;
  stateFile: string;
}

/* the simulator's environment; an empty value means the default, as before. Throws with every bad value named */
export function decodeEnv(env: Readonly<Record<string, string | undefined>>): EccEnv {
  const given: Record<string, string> = {};
  for (const k of ENV_KEYS) { const v = env[k]; if (v !== undefined) { given[k] = v; } }
  const r = decodeEnvResult(given);
  if (Result.isFailure(r)) { throw new Error(messages(r).join('; ')); }
  const e = r.success;
  return {
    protocolPort: e.PROTOCOL_PORT ? +e.PROTOCOL_PORT : undefined,
    rfcPort: e.RFC_PORT ? +e.RFC_PORT : undefined,
    advertiseHost: e.ADVERTISE_HOST || 'localhost',
    advertisePort: e.ADVERTISE_PORT || e.PROTOCOL_PORT || '',
    advertiseGatewayPort: e.ADVERTISE_GATEWAY_PORT || e.RFC_PORT || '',
    db: e.ECC_DB || '',
    reseed: e.ECC_RESEED === '1',
    age: e.ECC_AGE !== '0',
    rfcPassword: e.ECC_RFC_PASSWORD || '',
    stateFile: e.STATE_FILE || ''
  };
}

/* ── settings (key order = the order the errors are reported in) ── */

const PORT = (k: string) => `${k} must be 1..65535`;
const RATE = (k: string) => `${k} must be 0..1`;
const port = (k: string) => optional(numeric(n => Number.isInteger(n) && n > 0 && n < 65536, PORT(k)), PORT(k));
const rate = (k: string) => optional(numeric(n => n >= 0 && n <= 1, RATE(k)), RATE(k));
const MSG_TYPE = 'abapMessageType must be E, A or X';
const SettingsChecks = Schema.Struct({
  client: optional(textual(/^\d{3}$/, 'client must be 3 digits'), 'client must be 3 digits'),
  sysnr: optional(textual(/^\d{2}$/, 'sysnr must be 2 digits'), 'sysnr must be 2 digits'),
  sid: optional(textual(/^[A-Z][A-Z0-9]{2}$/, 'sid must be 3 characters, letter first'), 'sid must be 3 characters, letter first'),
  httpPort: port('httpPort'),
  rfcPort: port('rfcPort'),
  updateFailureRate: rate('updateFailureRate'),
  abapMessageRate: rate('abapMessageRate'),
  abapMessageType: optional(Schema.String.annotate(msg(MSG_TYPE)).check(Schema.makeFilter(s => s === '' || ['E', 'A', 'X'].includes(s.toUpperCase()), msg(MSG_TYPE))), MSG_TYPE),
  sessionIdleS: optional(numeric(n => n > 0, 'sessionIdleS must be > 0'), 'sessionIdleS must be > 0'),
  users: optional(Schema.Array(Schema.Unknown).annotate(msg('users must be a list')), 'users must be a list')
});
const decodeSettingsResult = Schema.decodeUnknownResult(SettingsChecks, OPTS);

/* one entry of settings.users: user 1-12 characters (letters, digits, _ . -), role full or display when given */
const USER = 'user must be 1-12 characters';
const ROLE = 'role must be full or display';
const UserEntry = Schema.Struct({
  user: Schema.Unknown.check(Schema.makeFilter(u => /^[A-Za-z0-9_.-]{1,12}$/.test(String(u || '')), msg(USER))).pipe(Schema.annotateKey({ messageMissingKey: USER })),
  role: Schema.optionalKey(Schema.Unknown.check(Schema.makeFilter(r => !r || r === 'full' || r === 'display', msg(ROLE))))
});
const decodeUserResult = Schema.decodeUnknownResult(UserEntry, OPTS);

/* the errors of the settings, [] when valid */
export function settingsErrors(s: unknown): string[] {
  const errs = messages(decodeSettingsResult(isObject(s) ? s : {}));
  const users = isObject(s) ? s['users'] : undefined;
  if (Array.isArray(users)) {
    users.forEach((u: unknown, i) => { for (const m of messages(decodeUserResult(isObject(u) ? u : {}))) { errs.push(`users[${i}].${m}`); } });
  }
  return errs;
}

/* ── tag addresses (the KPI path is informational: KPI tags are computed from the database) ── */

const PATH = 'path must be a string';
const Address = Schema.Struct({ path: optional(Schema.String.annotate(msg(PATH)), PATH) });
const decodeAddressResult = Schema.decodeUnknownResult(Address, OPTS);
export function addressErrors(a: unknown): string[] { return messages(decodeAddressResult(isObject(a) ? a : {})); }

/* ── HTTP Basic credentials ── */

const Basic = Schema.String.check(Schema.makeFilter(s => s.startsWith('Basic '), msg('not Basic credentials')));
const decodeBasicResult = Schema.decodeUnknownResult(Basic);
/* "Basic base64(user:password)" → { user, password } (the password may hold ':'); null when it is not Basic */
export function decodeBasicAuth(header: unknown): { user: string; password: string } | null {
  const r = decodeBasicResult(header);
  if (Result.isFailure(r)) { return null; }
  const [user = '', ...pw] = Buffer.from(r.success.slice(6), 'base64').toString('utf8').split(':');
  return { user, password: pw.join(':') };
}

/* ── the JSON RFC endpoint (the gateway's sapRfc driver) ── */

/* a logon field: a string or a number (a client 100 works as '100'); null or absent = take it from the headers */
const logonField = (k: string) => optional(Schema.Union([Schema.String, Schema.Number, Schema.Null]).annotate(msg(`connection.${k} must be a string`)), `connection.${k} must be a string`);
const CONNECTION = 'connection must be an object';
const ConnectionSchema = Schema.Struct({ user: logonField('user'), passwd: logonField('passwd'), client: logonField('client'), lang: logonField('lang') }).annotate(msg(CONNECTION));
const NOT_REQUESTED = 'options.notRequested must be a list of parameter names';
const OPTIONS = 'options must be an object';
const OptionsSchema = Schema.Struct({ notRequested: optional(Schema.Union([Schema.Null, Schema.Array(Schema.Union([Schema.String, Schema.Number]).annotate(msg(NOT_REQUESTED)))]).annotate(msg(NOT_REQUESTED)), NOT_REQUESTED) }).annotate(msg(OPTIONS));
const FNAME = 'functionName must be a string';
const CallFields = {
  functionName: optional(Schema.Union([Schema.String, Schema.Null]).annotate(msg(FNAME)), FNAME),
  /* passed on as sent: the engine answers 'parameters must be an object' and converts every field */
  parameters: Schema.optionalKey(Schema.Unknown),
  options: optional(Schema.Union([Schema.Null, OptionsSchema]).annotate(msg(OPTIONS)), OPTIONS)
};
const SESSION_ID = 'sessionId must be a string';
const BodySchema = Schema.Struct({
  connection: optional(Schema.Union([Schema.Null, ConnectionSchema]).annotate(msg(CONNECTION)), CONNECTION),
  sessionId: optional(Schema.Union([Schema.String, Schema.Number, Schema.Null]).annotate(msg(SESSION_ID)), SESSION_ID),
  ...CallFields
});
const CallItem = Schema.Struct(CallFields);
const BODY = 'body must be a JSON object';
const CALLS = 'calls must be an array';
const STOP = 'stopOnError must be true or false';
const BatchFields = Schema.Struct({
  calls: Schema.Array(Schema.Unknown).annotate(msg(CALLS)).pipe(Schema.annotateKey({ messageMissingKey: CALLS })),
  stopOnError: optional(Schema.Union([Schema.Boolean, Schema.Null]).annotate(msg(STOP)), STOP)
});
const decodeBodyResult = Schema.decodeUnknownResult(BodySchema, OPTS);
const decodeCallItemResult = Schema.decodeUnknownResult(CallItem, OPTS);
const decodeBatchResult = Schema.decodeUnknownResult(BatchFields, OPTS);

type Scalar = string | number | null | undefined;
/* the driver's configuration { user, passwd, client, lang } (ashost / sysnr are the address) */
export interface Connection { user?: Scalar; passwd?: Scalar; client?: Scalar; lang?: Scalar }
/* one function call: its name (upper case), its parameters (unchecked here), the export parameters not wanted */
export interface RfcCall { functionName: string; parameters: unknown; options: { notRequested?: readonly (string | number)[] } }
export interface RfcBody extends RfcCall { connection: Connection; sessionId: string | number | null | undefined }

interface CallLike { functionName?: string | null | undefined; parameters?: unknown; options?: { notRequested?: readonly (string | number)[] | null | undefined } | null | undefined }
const callOf = (c: CallLike): RfcCall => {
  const notRequested = c.options?.notRequested;
  return { functionName: String(c.functionName || '').toUpperCase(), parameters: c.parameters || {}, options: notRequested ? { notRequested } : {} };
};

/* the body of POST /rfc/v1/call · /status · /sessions · /batch (the logon part); a body that is not an
   object, or a field of the wrong type, is refused with the first message */
export function decodeRfcBody(u: unknown): Decoded<RfcBody> {
  if (!isObject(u)) { return no(BODY); }
  const r = decoded(decodeBodyResult(u), BODY);
  if (!r.ok) { return r; }
  const c = r.value.connection;
  const connection: Connection = {};
  if (c) { for (const k of ['user', 'passwd', 'client', 'lang'] as const) { const v = c[k]; if (v !== undefined) { connection[k] = v; } } }
  return ok({ ...callOf(r.value), connection, sessionId: r.value.sessionId });
}

/* POST /rfc/v1/batch: calls (each one an object as for /call) and stopOnError (default true) */
export function decodeBatch(u: unknown): Decoded<{ calls: RfcCall[]; stopOnError: boolean }> {
  const r = decoded(decodeBatchResult(isObject(u) ? u : {}), CALLS);
  if (!r.ok) { return r; }
  const calls: RfcCall[] = [];
  for (const [i, c] of r.value.calls.entries()) {
    if (!isObject(c)) { return no(`calls[${i}] must be an object`); }
    const d = decoded(decodeCallItemResult(c), FNAME);
    if (!d.ok) { return no(`calls[${i}].${d.error}`); }
    calls.push(callOf(d.value));
  }
  return ok({ calls, stopOnError: r.value.stopOnError !== false });
}

/* ── RFC over SOAP: the envelope after the XML parse ── */

const ENVELOPE = 'SOAP envelope with a Body expected';
const Envelope = Schema.Struct({
  Envelope: Schema.Struct({
    Body: Schema.Record(Schema.String, Schema.Unknown).annotate(msg(ENVELOPE)).pipe(Schema.annotateKey({ messageMissingKey: ENVELOPE }))
  }).annotate(msg(ENVELOPE)).pipe(Schema.annotateKey({ messageMissingKey: ENVELOPE }))
}).annotate(msg(ENVELOPE));
const decodeEnvelopeResult = Schema.decodeUnknownResult(Envelope, { onExcessProperty: 'ignore' });

/* the parsed document → the function module (upper case) and its parameter elements */
export function decodeSoapCall(doc: unknown): Decoded<{ fname: string; args: Readonly<Record<string, unknown>> }> {
  const env = isObject(doc) ? doc['Envelope'] : undefined;
  const body = isObject(env) ? env['Body'] : undefined;
  if (!isObject(body)) { return no(ENVELOPE); }
  const r = decoded(decodeEnvelopeResult(doc), ENVELOPE);
  if (!r.ok) { return r; }
  const [fname] = Object.keys(body);
  if (!fname) { return no('the SOAP Body names no function module'); }
  const args = body[fname] === '' ? {} : body[fname];
  return ok({ fname: fname.toUpperCase(), args: args !== null && typeof args === 'object' ? args as Readonly<Record<string, unknown>> : {} });
}

/* ── the config UI's API ── */

const UiCall = Schema.Struct({
  functionName: optional(Schema.Union([Schema.String, Schema.Null]).annotate(msg(FNAME)), FNAME),
  parameters: Schema.optionalKey(Schema.Unknown),
  commit: Schema.optionalKey(Schema.Unknown)
});
const decodeUiCallResult = Schema.decodeUnknownResult(UiCall, OPTS);
/* POST /api/ecc/call { functionName, parameters, commit? } */
export function decodeUiCall(u: unknown): Decoded<{ functionName: string | null | undefined; parameters: unknown; commit: boolean }> {
  if (!isObject(u)) { return no(BODY); }
  const r = decoded(decodeUiCallResult(u), FNAME);
  return r.ok ? ok({ functionName: r.value.functionName, parameters: r.value.parameters || {}, commit: !!r.value.commit }) : r;
}

const LOCK = 'object and arg are required (e.g. ESORDER, 000001000003)';
const lockField = Schema.Union([Schema.String, Schema.Number]).annotate(msg(LOCK)).check(Schema.makeFilter(v => !!v, msg(LOCK)));
const UiLock = Schema.Struct({
  object: lockField.pipe(Schema.annotateKey({ messageMissingKey: LOCK })),
  arg: lockField.pipe(Schema.annotateKey({ messageMissingKey: LOCK })),
  user: Schema.optionalKey(Schema.Unknown)
});
const decodeUiLockResult = Schema.decodeUnknownResult(UiLock, OPTS);
/* POST /api/ecc/locks { object, arg, user? } → the lock a SAP GUI user holds (user upper case, default PLANNER01) */
export function decodeUiLock(u: unknown): Decoded<{ object: string; arg: string; user: string }> {
  const r = decoded(decodeUiLockResult(isObject(u) ? u : {}), LOCK);
  return r.ok ? ok({ object: String(r.value.object), arg: String(r.value.arg), user: String(r.value.user || 'PLANNER01').toUpperCase() }) : r;
}
