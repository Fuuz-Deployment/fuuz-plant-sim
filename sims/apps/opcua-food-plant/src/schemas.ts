/*
 * schemas.ts — Effect Schemas for everything that comes in from outside the process:
 *
 *   env              PROTOCOL_PORT, OPCUA_PATH, OPCUA_ALT_HOSTS, OPCUA_ADVERTISED_ENDPOINTS, ADVERTISE_HOST,
 *                    ADVERTISE_PORT, PKI_DIR (decoded when main() starts; a bad value throws)
 *   settings         validateSettings (the SDK calls it on every settings change, import and preset load),
 *                    including settings.packml (the packaging machines)
 *   tag addresses    validateAddress  (the SDK calls it for every tag)
 *   method arguments SetMachSpeed's speed (the PackML methods; the others take no value we read, and SetUnitMode's
 *                    mode is checked by the runtime, which owns that message)
 *
 * Values written by OPC UA clients are not decoded here: the stack already refuses a variant of the wrong
 * built-in type (BadTypeMismatch) and the core coerces and range-checks every write per tag.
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
  OPCUA_PATH: envString(s => /^[/\\]/.test(s) && !/\s/.test(s), 'OPCUA_PATH must be a resource path starting with /, e.g. /UA/FoodPlant'),
  OPCUA_ALT_HOSTS: envString(s => list(s).every(isHost), 'OPCUA_ALT_HOSTS must be a comma list of host names or addresses'),
  OPCUA_ADVERTISED_ENDPOINTS: envString(s => list(s).every(isEndpointUrl), 'OPCUA_ADVERTISED_ENDPOINTS must be a comma list of opc.tcp://host:port/path URLs'),
  PKI_DIR: Schema.optionalKey(Schema.String)
});
const decodeEnvResult = Schema.decodeUnknownResult(Env, opts);
const ENV_KEYS = ['PROTOCOL_PORT', 'ADVERTISE_PORT', 'ADVERTISE_HOST', 'OPCUA_PATH', 'OPCUA_ALT_HOSTS', 'OPCUA_ADVERTISED_ENDPOINTS', 'PKI_DIR'] as const;

export interface OpcuaEnv {
  /* OPC UA port (default 4840) */
  port: number;
  /* endpoint resource path (default /UA/FoodPlant) */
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
export function decodeEnv(env: Record<string, string | undefined>): OpcuaEnv {
  const picked: Record<string, string> = {};
  for (const k of ENV_KEYS) { const v = env[k]; if (v !== undefined) { picked[k] = v; } }
  const r = decodeEnvResult(picked);
  if (Result.isFailure(r)) { throw new Error(messages(r).join('; ')); }
  const e = r.success;
  const port = unset(e.PROTOCOL_PORT) ? 4840 : +e.PROTOCOL_PORT;
  return {
    port,
    resourcePath: e.OPCUA_PATH || '/UA/FoodPlant',
    altHosts: list(e.OPCUA_ALT_HOSTS ?? ''),
    advertised: [...new Set(list(e.OPCUA_ADVERTISED_ENDPOINTS ?? ''))],
    advertiseHost: e.ADVERTISE_HOST || 'localhost',
    advertisePort: unset(e.ADVERTISE_PORT) ? port : +e.ADVERTISE_PORT,
    pkiDir: e.PKI_DIR || null
  };
}

/* ── settings ── */

/* settings.packml: the packaging machines (src/packml.ts). Only machines[] is checked, as before; autoRun and
   actingS are read leniently by the runtime (autoRun !== false, actingS > 0 or 3). */
export interface PackMLMachineDef {
  /* the mirror tag prefix (<key>_StateCurrent …) */
  key: string;
  /* browse name and node id (ns=1;s=PackML/<name>) */
  name: string;
  path?: string;
  /* MachDesignSpeed and the speed when there is no <key>_MachSpeed tag (validated > 0; a numeric string passes, as before) */
  designSpeed: number;
  unit?: string;
  defectRate?: number;
  holdAlarms?: string[];
  abortAlarms?: string[];
}
export interface PackMLSettings { autoRun?: boolean; actingS?: number; machines?: PackMLMachineDef[] }

/* the first segments of every browse path: a name, no / */
const Name = (k: string) => optional(Schema.String.check(Schema.makeFilter(s => !s.includes('/'), msg(k + ' must be a name without /'))).annotate(msg(k + ' must be a name without /')), k + ' must be a name without /');
const SECURITY = 'security must be "none" or "all"';
const Server = Schema.Struct({
  enterprise: Name('enterprise'),
  site: Name('site'),
  security: optional(Schema.Literals(['none', 'all']).annotate(msg(SECURITY)), SECURITY)
});
/* anonymous access off needs a user to log in with */
const Auth = Schema.Struct({ allowAnonymous: Schema.optionalKey(Schema.Unknown), username: Schema.optionalKey(Schema.Unknown) })
  .check(Schema.makeFilter(s => !(s.allowAnonymous === false && !s.username), msg('set a username when anonymous access is off')));

/* settings.packml.machines, machine by machine in the order the messages have always come in */
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
function machineErrors(machines: unknown[]): string[] {
  const errs: string[] = [];
  const keys = new Set<unknown>();
  machines.forEach((m, i) => {
    const x: Record<string, unknown> = m !== null && typeof m === 'object' ? (m as Record<string, unknown>) : {};
    if (!IDENT.test(String(x['key'] || ''))) { errs.push(`packml.machines[${i}].key must be an identifier (the mirror tag prefix)`); }
    if (keys.has(x['key'])) { errs.push(`packml.machines[${i}]: duplicate key ${String(x['key'])}`); }
    keys.add(x['key']);
    if (!x['name']) { errs.push(`packml.machines[${i}].name is required`); }
    if (!(Number(x['designSpeed']) > 0)) { errs.push(`packml.machines[${i}].designSpeed must be > 0`); }
  });
  return errs;
}
const MACHINES = 'packml.machines must be an array';
const Machines = Schema.Array(Schema.Unknown).annotate(msg(MACHINES)).check(Schema.makeFilter<ReadonlyArray<unknown>>(m => machineErrors([...m])));
/* machines is required once packml is set (an absent list was always refused) */
const PackML = Schema.Struct({ machines: Machines.annotateKey({ messageMissingKey: MACHINES }) }).annotate(msg(MACHINES));
const PackMLKey = Schema.Struct({ packml: optional(PackML, MACHINES) });

const decodeServer = Schema.decodeUnknownResult(Server, opts);
const decodeAuth = Schema.decodeUnknownResult(Auth, opts);
const decodePackML = Schema.decodeUnknownResult(PackMLKey, opts);

/* the settings errors, [] when valid */
export function settingsErrors(s: unknown): string[] {
  return [...messages(decodeServer(s)), ...messages(decodeAuth(s)), ...messages(decodePackML(s))];
}

/* ── OPC UA method arguments ── */

/* SetMachSpeed's speed: a number (or numeric text) >= 0, as a number; null = BadOutOfRange */
const MachSpeed = Schema.Union([Schema.Number, Schema.String]).check(Schema.makeFilter(x => Number(x) >= 0));
const decodeMachSpeed = Schema.decodeUnknownResult(MachSpeed);
export function machSpeedArg(v: unknown): number | null {
  const r = decodeMachSpeed(v);
  return Result.isSuccess(r) ? Number(r.success) : null;
}

/* ── tag addresses ── */

const PATH = 'path must be segments separated by / (no empty segments)';
const NODE_ID = 'nodeId must look like s=…, i=…, g=… or b=…';
const PATH_RE = /^[^/\s][^/]*(\/[^/]+)*$/;
const NODE_ID_RE = /^(s=.+|i=\d+|g=[0-9a-fA-F-]{36}|b=.+)$/;
const Address = Schema.Struct({
  path: optional(Schema.Union([Schema.Literal(''), Schema.String.check(Schema.makeFilter(s => PATH_RE.test(s), msg(PATH)))]).annotate(msg(PATH)), PATH),
  /* any value whose text looks like a node id (a number is not one: i=… is) */
  nodeId: Schema.optionalKey(Schema.Unknown.check(Schema.makeFilter(x => x === undefined || x === '' || NODE_ID_RE.test(String(x)), msg(NODE_ID))))
});
const decodeAddressResult = Schema.decodeUnknownResult(Address, opts);

/* a tag address's errors (null / absent = no address), [] when valid */
export function addressErrors(a: unknown): string[] { return messages(decodeAddressResult(a || {})); }
