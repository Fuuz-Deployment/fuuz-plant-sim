/*
 * schemas.ts — Effect Schemas for everything that comes in from outside the process:
 *
 *   env              PROTOCOL_PORT, AGENT_BACKEND, MTCAGENT_BIN, AGENT_DIR, SHDR_PORT, CPPAGENT_PORT,
 *                    ADVERTISE_HOST, ADVERTISE_PORT (read once per machine at start)
 *   settings         validateSettings (agentBackend, streaming, nativeCodeFormat, schemaVersion, port, bufferSize)
 *                    and the shape of settings.components; the cross-checks against the tags stay in mtc/devices.ts
 *   tag addresses    validateAddress: dataItemId, category, type, role
 *   agent requests   the query parameters the Node agent reads (path, at, from, count, to, interval, heartbeat);
 *                    the integer ones answer INVALID_REQUEST "'<name>' must be an integer" as before
 *
 * Each rule carries the message the simulator reported before, word for word (the UI and the tests show them).
 * Only this file imports effect: callers get string lists, Decoded results or a throw at start.
 * The XPath subset, the ring buffer and the XML documents stay plain TypeScript (mtc/node-agent.ts, mtc/xml.ts).
 */
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as SchemaIssue from 'effect/SchemaIssue';

/* what the decode functions below return */
export type Decoded<A> = { ok: true; value: A } | { ok: false; error: string };
const formatter = SchemaIssue.makeFormatterStandardSchemaV1();
const ALL = { errors: 'all', onExcessProperty: 'ignore' } as const;

/* the messages of a failed decode, in schema order; [] when it decoded */
function messages<A>(r: Result.Result<A, Schema.SchemaError>): string[] {
  if (Result.isSuccess(r)) { return []; }
  return [...new Set(formatter(r.failure.issue).issues.map(i => i.message))];
}

const msg = (message: string) => ({ message });
/* a value the old checks coerced with +x: pred sees Number(x) (Number and unary + agree on everything JSON holds) */
const coerced = (pred: (n: number) => boolean, message: string) => Schema.Unknown.check(Schema.makeFilter(x => pred(Number(x)), msg(message)));
/* an optional key whose value, when present and not undefined, must pass s */
const optional = <S extends Schema.Top>(s: S, message: string) => Schema.optionalKey(Schema.Union([Schema.Undefined, s]).annotate(msg(message)));
/* a string matching rx (anything else, a non-string included, reports message) */
const matching = (rx: RegExp, message: string) => Schema.String.annotate(msg(message)).check(Schema.makeFilter(s => rx.test(s), msg(message)));

/* ── env ── */

const isPort = (s: string) => s === '' || (/^\d+$/.test(s) && +s <= 65535);
const envPort = (name: string) => Schema.optionalKey(Schema.String.check(Schema.makeFilter(isPort, msg(`${name} must be a TCP port 0-65535`))));
export const AGENT_BACKENDS = ['auto', 'node', 'cppagent'] as const;
export type AgentBackend = typeof AGENT_BACKENDS[number];
const Env = Schema.Struct({
  PROTOCOL_PORT: envPort('PROTOCOL_PORT'),
  SHDR_PORT: envPort('SHDR_PORT'),
  CPPAGENT_PORT: envPort('CPPAGENT_PORT'),
  ADVERTISE_PORT: envPort('ADVERTISE_PORT'),
  ADVERTISE_HOST: Schema.optionalKey(Schema.String.check(Schema.makeFilter(s => !/[\s/]/.test(s), msg('ADVERTISE_HOST must be a host name or address')))),
  AGENT_BACKEND: Schema.optionalKey(Schema.Literals(['', ...AGENT_BACKENDS]).annotate(msg('AGENT_BACKEND must be auto, node or cppagent'))),
  MTCAGENT_BIN: Schema.optionalKey(Schema.String),
  AGENT_DIR: Schema.optionalKey(Schema.String)
});
const decodeEnvResult = Schema.decodeUnknownResult(Env, ALL);
const ENV_KEYS = ['PROTOCOL_PORT', 'SHDR_PORT', 'CPPAGENT_PORT', 'ADVERTISE_PORT', 'ADVERTISE_HOST', 'AGENT_BACKEND', 'MTCAGENT_BIN', 'AGENT_DIR'] as const;

export interface CncEnv {
  /* the agent HTTP port; undefined = settings.port (5000 FANUC / Mori, 8082 Haas) */
  protocolPort: number | undefined;
  /* what the Device page shows: ADVERTISE_PORT, else PROTOCOL_PORT as given ('' = settings.port) */
  advertisePort: string;
  /* undefined = the process-wide ADVERTISE_HOST, else localhost */
  advertiseHost: string | undefined;
  /* auto = the preset's settings.agentBackend decides */
  backend: AgentBackend;
  /* the cppagent binary, as given (undefined = MTCAGENT_BIN of the process, else /usr/bin/mtcagent) */
  bin: string | undefined;
  /* where agent.cfg / Devices.xml go ('' and undefined = the default) */
  agentDir: string | undefined;
  shdrPort: number | undefined;
  cppagentPort: number | undefined;
}

const portOf = (s: string | undefined) => (s ? +s : undefined);

/* one machine's environment; an empty value means the default, as before. Throws with every bad value named */
export function decodeEnv(env: Readonly<Record<string, string | undefined>>): CncEnv {
  const given: Record<string, string> = {};
  for (const k of ENV_KEYS) { const v = env[k]; if (v !== undefined) { given[k] = v; } }
  const r = decodeEnvResult(given);
  if (Result.isFailure(r)) { throw new Error(messages(r).join('; ')); }
  const e = r.success;
  return {
    protocolPort: portOf(e.PROTOCOL_PORT),
    advertisePort: e.ADVERTISE_PORT || e.PROTOCOL_PORT || '',
    advertiseHost: e.ADVERTISE_HOST || undefined,
    backend: e.AGENT_BACKEND || 'auto',
    bin: e.MTCAGENT_BIN,
    agentDir: e.AGENT_DIR || undefined,
    shdrPort: portOf(e.SHDR_PORT),
    cppagentPort: portOf(e.CPPAGENT_PORT)
  };
}

/* ── settings ── */

export const SCHEMAS = ['1.1', '1.2', '1.3', '1.4', '1.5', '1.6', '1.7', '1.8', '2.0', '2.1', '2.2', '2.3', '2.4', '2.5'] as const;
const SCHEMA_LIST: readonly string[] = SCHEMAS;

/* absent, '' or one of list */
const oneOf = <const L extends readonly [string, ...string[]]>(key: string, list: L) => {
  const message = `${key} must be one of ${list.join(', ')}`;
  return optional(Schema.Literals(['', ...list]).annotate(msg(message)), message);
};
const SettingsChecks = Schema.Struct({
  agentBackend: oneOf('agentBackend', ['cppagent', 'node']),
  streaming: oneOf('streaming', ['allow', 'refuse']),
  nativeCodeFormat: oneOf('nativeCodeFormat', ['asIs', 'bareNumber']),
  /* a number such as 1.2 counts as its text */
  schemaVersion: optional(Schema.Unknown.check(Schema.makeFilter(v => SCHEMA_LIST.includes(String(v)), msg('schemaVersion must be one of ' + SCHEMAS.join(', ')))), 'schemaVersion must be one of ' + SCHEMAS.join(', ')),
  port: optional(coerced(n => Number.isInteger(n) && n > 0 && n < 65536, 'port must be 1..65535'), 'port must be 1..65535'),
  bufferSize: optional(coerced(n => n >= 8 && n <= 1 << 20, 'bufferSize must be 8..1048576'), 'bufferSize must be 8..1048576')
});
const decodeSettingsResult = Schema.decodeUnknownResult(SettingsChecks, ALL);

/* the scalar settings errors, [] when valid (settings.components: componentErrors) */
export function settingsErrors(s: unknown): string[] { return messages(decodeSettingsResult(s)); }

/* ── settings.components ── */

export const ID_RX = /^[A-Za-z_][A-Za-z0-9_.\-]*$/;
const decodeComponentIdResult = Schema.decodeUnknownResult(Schema.String.check(Schema.makeFilter(s => ID_RX.test(s))));
const decodeComponentTypeResult = Schema.decodeUnknownResult(Schema.String.check(Schema.makeFilter(s => /^([a-z]+:)?[A-Za-z][A-Za-z0-9]*$/.test(s))));
const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null;

/*
 * The components list (settings.components; anything but an array counts as none), in the old order: per entry its id
 * (an XML id, else nothing more about it), duplicates, its type (an element name); then every parent must be a known id,
 * and no component may be its own ancestor (nothing would hold it in the device).
 * Returns the messages and the valid ids (the tags' component references are checked against them).
 */
export function componentErrors(components: unknown): { errors: string[]; ids: Set<string> } {
  const comps: unknown[] = Array.isArray(components) ? components : [];
  const errors: string[] = [];
  const ids = new Set<string>();
  for (const c of comps) {
    const id = isRecord(c) ? c['id'] : undefined;
    const idr = decodeComponentIdResult(id);
    if (Result.isFailure(idr)) { errors.push(`component id ${JSON.stringify(id)} is not a valid XML id`); continue; }
    if (ids.has(idr.success)) { errors.push('duplicate component id ' + idr.success); }
    ids.add(idr.success);
    if (Result.isFailure(decodeComponentTypeResult(isRecord(c) ? c['type'] : undefined))) { errors.push(`component ${idr.success}: type must be an element name such as Linear or Controller`); }
  }
  const parentOf = new Map<unknown, unknown>();
  for (const c of comps) {
    if (!isRecord(c)) { continue; }
    const parent = c['parent'];
    if (parent && !(typeof parent === 'string' && ids.has(parent))) { errors.push(`component ${String(c['id'])}: unknown parent ${String(parent)}`); }
    parentOf.set(c['id'], parent);
  }
  for (const id of ids) {
    let up = parentOf.get(id);
    for (let n = 0; up && up !== id && n < ids.size; n++) { up = parentOf.get(up); }
    if (up === id) { errors.push(`component ${id}: its parents form a loop`); }
  }
  return { errors, ids };
}

/* ── tag addresses ── */

export const CATEGORIES = ['SAMPLE', 'EVENT', 'CONDITION'] as const;
export type Category = typeof CATEGORIES[number];
export const ROLES = ['', 'availability', 'estop', 'execution', 'alarmText'] as const;
const ROLE_LIST: readonly unknown[] = ROLES;

const decodeRequiredIdResult = Schema.decodeUnknownResult(Schema.Unknown.check(Schema.makeFilter(v => !!v, msg('dataItemId is required (the MTConnect DataItem id)'))));
const AddressChecks = Schema.Struct({
  dataItemId: matching(ID_RX, 'dataItemId must be an XML id (letters, digits, _ . -)'),
  category: Schema.Literals(CATEGORIES).annotate(msg('category must be SAMPLE, EVENT or CONDITION')),
  type: matching(/^([a-z]+:)?[A-Z][A-Z0-9_]*$/, 'type must be an MTConnect type such as EXECUTION or x:COOLANT'),
  /* empty (any falsy value) = the generator drives the tag */
  role: Schema.Unknown.check(Schema.makeFilter(r => !r || ROLE_LIST.includes(r), msg('role must be one of ' + ROLES.filter(Boolean).join(', '))))
});
const decodeAddressResult = Schema.decodeUnknownResult(AddressChecks, ALL);

/* the address rules, in the old order and words: a missing dataItemId alone, else id, category, type, role, CONDITION type */
export function addressErrors(a: Record<string, unknown>, dataType: unknown): string[] {
  const required = decodeRequiredIdResult(a['dataItemId']);
  if (Result.isFailure(required)) { return messages(required); }
  const errs = messages(decodeAddressResult({ dataItemId: a['dataItemId'], category: a['category'], type: a['type'], role: a['role'] }));
  if (a['category'] === 'CONDITION' && dataType !== 'string') { errs.push('CONDITION items must be string tags (their value is the summary level)'); }
  return errs;
}

/* ── agent requests (Node agent) ── */

export const QUERY_KEYS = ['path', 'at', 'from', 'count', 'to', 'interval', 'heartbeat'] as const;
export type MtcQuery = Partial<Record<typeof QUERY_KEYS[number], string>>;
const param = Schema.optionalKey(Schema.String);
const Query = Schema.Struct({ path: param, at: param, from: param, count: param, to: param, interval: param, heartbeat: param });
const decodeQueryResult = Schema.decodeUnknownResult(Query, ALL);

/* the query parameters the agent reads; a repeated one counts as its last value (as Object.fromEntries read them) */
export function decodeQuery(q: URLSearchParams): MtcQuery {
  const given: Record<string, string> = {};
  for (const k of QUERY_KEYS) { const v = q.getAll(k).at(-1); if (v !== undefined) { given[k] = v; } }
  const r = decodeQueryResult(given);
  return Result.isSuccess(r) ? r.success : {};
}

/* an integer parameter as Number() reads it ('' is 0, ' 5 ' is 5, as before) */
const intSchemas = new Map<string, (v: unknown) => Result.Result<string, Schema.SchemaError>>();
const intSchema = (name: string) => {
  let d = intSchemas.get(name);
  if (!d) {
    const message = `'${name}' must be an integer`;
    d = Schema.decodeUnknownResult(Schema.String.annotate(msg(message)).check(Schema.makeFilter(s => Number.isInteger(Number(s)), msg(message))));
    intSchemas.set(name, d);
  }
  return d;
};
export function intParam(v: string, name: string): Decoded<number> {
  const r = intSchema(name)(v);
  return Result.isSuccess(r) ? { ok: true, value: Number(r.success) } : { ok: false, error: messages(r)[0] ?? `'${name}' must be an integer` };
}
