/*
 * schemas.ts — Effect Schemas for everything that comes in from outside the process:
 *
 *   env              PROTOCOL_PORT, OPCUA_PATH, OPCUA_ALT_HOSTS, OPCUA_ADVERTISED_ENDPOINTS, ADVERTISE_HOST,
 *                    ADVERTISE_PORT, PKI_DIR (decoded when main() starts; a bad value throws)
 *   settings         validateSettings (the SDK calls it on every settings change, import and preset load)
 *   tag addresses    validateAddress  (the SDK calls it for every tag)
 *
 * Not decoded here: values written by OPC UA clients (the stack already refuses a variant of the wrong built-in
 * type and the core coerces and range-checks every write per tag; SimSpeed is clamped by the runtime), and the
 * app's two routes (/api/ecoat/spec, /api/ecoat/line) are GETs without parameters. The server has no methods.
 *
 * Each rule carries the message the simulator reports for it (word for word as before the rewrite). Only this
 * file imports effect: callers get string lists, a decoded value, or a throw at start.
 */
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as SchemaIssue from 'effect/SchemaIssue';

const formatter = SchemaIssue.makeFormatterStandardSchemaV1();
const opts = { errors: 'all', onExcessProperty: 'ignore' } as const;

/* the messages of a failed decode, in schema order; [] when it decoded */
function messages<A>(r: Result.Result<A, Schema.SchemaError>): string[] {
  if (Result.isSuccess(r)) { return []; }
  return [...new Set(formatter(r.failure.issue).issues.map(i => i.message))];
}

const msg = (message: string) => ({ message });
/* an optional key that may also be present as undefined; any other value must pass s */
const optional = <S extends Schema.Top>(s: S, message: string) => Schema.optionalKey(Schema.Union([Schema.Undefined, s]).annotate(msg(message)));
/* "unset" in the env: absent or '' */
const unset = (s: string | undefined): s is undefined | '' => s === undefined || s === '';

/* ── env ── */

export const DEFAULT_PORT = 4870;
export const DEFAULT_PATH = '/UA/PlantSim';

const isPort = (s: string) => /^\d+$/.test(s) && +s <= 65535;
const isHost = (s: string) => s !== '' && !/[\s/]/.test(s);
/* parsed the way node-opcua parses an advertised endpoint (it throws on the server start otherwise) */
const isEndpointUrl = (u: string) => { try { new URL(u.replace(/^opc\.tcp:\/\//i, 'http://')); return true; } catch { return false; } };
const list = (s: string) => s.split(',').map(x => x.trim()).filter(Boolean);
const envString = (pred: (s: string) => boolean, message: string) => Schema.optionalKey(Schema.String.check(Schema.makeFilter(s => s === '' || pred(s), msg(message))));

const Env = Schema.Struct({
  PROTOCOL_PORT: envString(isPort, 'PROTOCOL_PORT must be a TCP port 0-65535'),
  ADVERTISE_PORT: envString(isPort, 'ADVERTISE_PORT must be a TCP port 0-65535'),
  ADVERTISE_HOST: envString(isHost, 'ADVERTISE_HOST must be a host name or address'),
  /* node-opcua asserts the path starts with / (after turning \ into /) */
  OPCUA_PATH: envString(s => /^[/\\]/.test(s) && !/\s/.test(s), 'OPCUA_PATH must be a resource path starting with /, e.g. /UA/PlantSim'),
  OPCUA_ALT_HOSTS: envString(s => list(s).every(isHost), 'OPCUA_ALT_HOSTS must be a comma list of host names or addresses'),
  OPCUA_ADVERTISED_ENDPOINTS: envString(s => list(s).every(isEndpointUrl), 'OPCUA_ADVERTISED_ENDPOINTS must be a comma list of opc.tcp://host:port/path URLs'),
  PKI_DIR: Schema.optionalKey(Schema.String)
});
const decodeEnvResult = Schema.decodeUnknownResult(Env, opts);
const ENV_KEYS = ['PROTOCOL_PORT', 'ADVERTISE_PORT', 'ADVERTISE_HOST', 'OPCUA_PATH', 'OPCUA_ALT_HOSTS', 'OPCUA_ADVERTISED_ENDPOINTS', 'PKI_DIR'] as const;

export interface OpcuaEnv {
  /* OPC UA port (default 4870, what the MES device ecoatSimOpcua uses) */
  port: number;
  /* endpoint resource path (default /UA/PlantSim) */
  resourcePath: string;
  /* OPCUA_ALT_HOSTS, trimmed, empty items dropped */
  altHosts: string[];
  /* OPCUA_ADVERTISED_ENDPOINTS, trimmed, empty items and duplicates dropped */
  advertised: string[];
  /* the Device page endpoint: ADVERTISE_HOST (default localhost), ADVERTISE_PORT (default the OPC UA port) */
  advertiseHost: string;
  advertisePort: number;
  /* PKI_DIR, or null for <dir of STATE_FILE>/pki */
  pkiDir: string | null;
}

/* the OPC UA environment with its defaults; throws on a bad value */
export function decodeEnv(env: Readonly<Record<string, string | undefined>>): OpcuaEnv {
  const picked: Record<string, string> = {};
  for (const k of ENV_KEYS) { const v = env[k]; if (v !== undefined) { picked[k] = v; } }
  const r = decodeEnvResult(picked);
  if (Result.isFailure(r)) { throw new Error(messages(r).join('; ')); }
  const e = r.success;
  const port = unset(e.PROTOCOL_PORT) ? DEFAULT_PORT : +e.PROTOCOL_PORT;
  return {
    port,
    resourcePath: e.OPCUA_PATH || DEFAULT_PATH,
    altHosts: list(e.OPCUA_ALT_HOSTS ?? ''),
    advertised: [...new Set(list(e.OPCUA_ADVERTISED_ENDPOINTS ?? ''))],
    advertiseHost: e.ADVERTISE_HOST || 'localhost',
    advertisePort: unset(e.ADVERTISE_PORT) ? port : +e.ADVERTISE_PORT,
    pkiDir: e.PKI_DIR || null
  };
}

/* ── settings ── */

const SECURITY = 'security must be "none" or "all"';
const Server = Schema.Struct({
  security: optional(Schema.Literals(['none', 'all']).annotate(msg(SECURITY)), SECURITY)
});
/* anonymous access off needs a user to log in with */
const Auth = Schema.Struct({ allowAnonymous: Schema.optionalKey(Schema.Unknown), username: Schema.optionalKey(Schema.Unknown) })
  .check(Schema.makeFilter(s => !(s.allowAnonymous === false && !s.username), msg('set a username when anonymous access is off')));

const decodeServer = Schema.decodeUnknownResult(Server, opts);
const decodeAuth = Schema.decodeUnknownResult(Auth, opts);

/* the settings errors, [] when valid */
export function settingsErrors(s: unknown): string[] {
  return [...messages(decodeServer(s)), ...messages(decodeAuth(s))];
}

/* ── tag addresses ── */

/* the platform signal types a tag can publish in the tag spec */
export const SIGNAL_TYPES = ['Measurement', 'State', 'Text', 'Alarm', 'Speed', 'CountTotal', 'CountGood'] as const;
const PATH = 'path must be segments separated by / (no empty segments)';
const SIGNAL_TYPE = 'signalType must be one of ' + SIGNAL_TYPES.join(', ');
const PATH_RE = /^[^/\s][^/]*(\/[^/]+)*$/;
const Address = Schema.Struct({
  path: optional(Schema.Union([Schema.Literal(''), Schema.String.check(Schema.makeFilter(s => PATH_RE.test(s), msg(PATH)))]).annotate(msg(PATH)), PATH),
  signalType: optional(Schema.Literals(['', ...SIGNAL_TYPES]).annotate(msg(SIGNAL_TYPE)), SIGNAL_TYPE)
});
const decodeAddressResult = Schema.decodeUnknownResult(Address, opts);

/* a tag address's errors (null / absent = no address), [] when valid */
export function addressErrors(a: unknown): string[] { return messages(decodeAddressResult(a || {})); }
