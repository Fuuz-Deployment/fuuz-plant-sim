/*
 * schemas.ts: Effect Schemas for what comes in from outside the process:
 *
 *   env              PORT, HOST, SAP_CLIENT, SAP_SID, ODATA_USERS, ODATA_PASSWORD, LOG_REQUESTS (read once at start)
 *   ODATA_USERS      "USER:password:full|read,…" → the logon users
 *   Authorization    the Basic credentials of a request to the service
 *
 * The OData requests themselves (bodies, $filter, $batch) are the mock server's to parse: they pass through untouched.
 * Only this file imports effect: callers get plain values, or a throw with the messages at start.
 */
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as SchemaIssue from 'effect/SchemaIssue';

const formatter = SchemaIssue.makeFormatterStandardSchemaV1();

/* the messages of a failed decode, in schema order; [] when it decoded */
function messages<A>(r: Result.Result<A, Schema.SchemaError>): string[] {
  if (Result.isSuccess(r)) { return []; }
  return [...new Set(formatter(r.failure.issue).issues.map(i => i.message))];
}

const msg = (message: string) => ({ message });
const matching = (re: RegExp, message: string) =>
  Schema.optionalKey(Schema.String.annotate(msg(message)).check(Schema.makeFilter(s => re.test(s), msg(message))));

/* ── ODATA_USERS ── */

export type Role = 'full' | 'read';
export interface User { user: string; password: string; role: Role }

const USER = 'ODATA_USERS entries must be USER:password or USER:password:full|read';
/* an entry needs a user and, unless ODATA_PASSWORD gives every user one, a password; the role is full (default) or read */
const entry = (passwordOverride: string | undefined) => Schema.String.check(Schema.makeFilter(s => {
  const [user = '', password, role = 'full'] = s.split(':');
  return user !== '' && (password !== undefined || !!passwordOverride) && (role === 'full' || role === 'read');
}, msg(USER)));

/* "USER:password:full|read,…" → user (upper case) → { user, password, role }; passwordOverride replaces every password.
   Throws on an entry with no user, no password (and no override) or a role other than full / read */
export function parseUsers(spec: string | undefined, passwordOverride?: string): Map<string, User> {
  const entries = String(spec || '').split(',').map(s => s.trim()).filter(Boolean);
  const decode = Schema.decodeUnknownResult(entry(passwordOverride));
  const bad = entries.filter(e => Result.isFailure(decode(e)));
  if (bad.length) { throw new Error(`${USER} (bad: ${bad.map(e => e.split(':')[0] || '(no user)').join(', ')})`); }
  return new Map(entries.map(s => {
    const [user = '', password = '', role = 'full'] = s.split(':');
    const u = user.toUpperCase();
    return [u, { user: u, password: passwordOverride || password, role: role as Role }];
  }));
}

/* ── env ── */

const PORT = 'PORT must be a TCP port 0-65535';
/* HTTP token characters: the client and system id go into the realm and the SAP_SESSIONID_<sid>_<client> cookie name */
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]*$/;
const Env = Schema.Struct({
  PORT: Schema.optionalKey(Schema.String.annotate(msg(PORT)).check(Schema.makeFilter(s => s === '' || (/^\d+$/.test(s) && +s <= 65535), msg(PORT)))),
  HOST: matching(/^\S*$/, 'HOST must be an address to listen on, e.g. 0.0.0.0'),
  SAP_CLIENT: matching(TOKEN, 'SAP_CLIENT must be a client number, e.g. 100 (no spaces or punctuation)'),
  SAP_SID: matching(TOKEN, 'SAP_SID must be a system id, e.g. EC1 (no spaces or punctuation)'),
  ODATA_USERS: Schema.optionalKey(Schema.String),
  ODATA_PASSWORD: Schema.optionalKey(Schema.String),
  LOG_REQUESTS: matching(/^[01]?$/, 'LOG_REQUESTS must be 0 or 1')
});
const decodeEnvResult = Schema.decodeUnknownResult(Env, { errors: 'all', onExcessProperty: 'ignore' });

export interface ODataEnv { port: number; host: string; client: string; sid: string; users: Map<string, User>; logRequests: boolean }
const KEYS = ['PORT', 'HOST', 'SAP_CLIENT', 'SAP_SID', 'ODATA_USERS', 'ODATA_PASSWORD', 'LOG_REQUESTS'] as const;

/* the environment → the server's defaults (8000, 0.0.0.0, client 100, EC1, the two RFC users, no request log);
   an empty value means the default, as before. Throws with every bad value named */
export function decodeEnv(env: Record<string, string | undefined>): ODataEnv {
  const given: Record<string, string> = {};
  for (const k of KEYS) { const v = env[k]; if (v !== undefined) { given[k] = v; } }
  const r = decodeEnvResult(given);
  if (Result.isFailure(r)) { throw new Error(messages(r).join('; ')); }
  const e = r.success;
  return {
    port: +(e.PORT || 8000),
    host: e.HOST || '0.0.0.0',
    client: e.SAP_CLIENT || '100',
    sid: e.SAP_SID || 'EC1',
    users: parseUsers(e.ODATA_USERS || 'RFC_FUUZ:Fuuz-Sim-1:full,RFC_READ:Fuuz-Sim-1:read', e.ODATA_PASSWORD),
    logRequests: e.LOG_REQUESTS === '1'
  };
}

/* ── Authorization: Basic ── */

const Basic = Schema.String.check(Schema.makeFilter(s => /^Basic .+$/i.test(s), msg('not Basic credentials')));
const decodeBasicResult = Schema.decodeUnknownResult(Basic);

/* "Basic base64(name:password)" → { name, password } (the password may hold ':'); null when it is not Basic */
export function decodeBasicAuth(header: unknown): { name: string; password: string } | null {
  const r = decodeBasicResult(header);
  if (Result.isFailure(r)) { return null; }
  const [name = '', ...pw] = Buffer.from(r.success.slice(6), 'base64').toString('utf8').split(':');
  return { name, password: pw.join(':') };
}
