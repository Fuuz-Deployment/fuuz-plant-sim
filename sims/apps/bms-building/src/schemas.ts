/*
 * schemas.ts — Effect Schemas for everything that comes in from outside the process:
 *
 *   env              PROTOCOL_PORT, OPCUA_PORT, OPCUA_PATH, OPCUA_ALT_HOSTS, OPCUA_ADVERTISED_ENDPOINTS, ADVERTISE_HOST,
 *                    ADVERTISE_PORT, ADVERTISE_OPCUA_PORT, PKI_DIR (decoded when main() starts; a bad value throws)
 *   settings         validateSettings (the SDK calls it on every settings change, import and preset load)
 *   tag addresses    the address block's own fields: the OPC UA path, and the Modbus table, address, scale and
 *                    word order (map.ts validateAddress adds the checks that need the data type and the other tags)
 *   FC 05 value      the coil value of a Write Single Coil request (FF00 / 0000)
 *
 * Values written by OPC UA clients are not decoded here: the stack already refuses a variant of the wrong built-in
 * type (BadTypeMismatch) and the core coerces and range-checks every write per tag. Per-register reads, the PDU framing
 * and the building model's tick stay plain TypeScript (hot path).
 *
 * Each rule carries the message the simulator reports for it, word for word as before (the UI and tests show them).
 * Only this file imports effect: callers get string lists, plain values, a Decoded result or a throw at start.
 */
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as SchemaIssue from 'effect/SchemaIssue';

/* what the decode functions below return */
export type Decoded<A> = { ok: true; value: A } | { ok: false; error: string };
const formatter = SchemaIssue.makeFormatterStandardSchemaV1();
const all = { errors: 'all', onExcessProperty: 'ignore' } as const;

/* the messages of a failed decode, in schema order; [] when it decoded */
function messages<A>(r: Result.Result<A, Schema.SchemaError>): string[] {
  if (Result.isSuccess(r)) { return []; }
  return [...new Set(formatter(r.failure.issue).issues.map(i => i.message))];
}

const msg = (message: string) => ({ message });
/* any value, checked as the old code did (+x, typeof and includes): pred sees the raw value */
const rule = (pred: (x: unknown) => boolean, message: string) => Schema.Unknown.check(Schema.makeFilter(pred, msg(message)));
const oneOf = (values: readonly string[], message: string) => rule(x => values.includes(x as string), message);
const int = (x: unknown) => Number.isInteger(Number(x));

/* ── env ── */

const isPort = (s: string) => /^\d+$/.test(s) && +s <= 65535;
const isHost = (s: string) => s !== '' && !/[\s/]/.test(s);
/* parsed the way node-opcua parses an advertised endpoint (it throws on the server start otherwise) */
const isEndpointUrl = (u: string) => { try { new URL(u.replace(/^opc\.tcp:\/\//i, 'http://')); return true; } catch { return false; } };
const list = (s: string) => s.split(',').map(x => x.trim()).filter(Boolean);
/* unset ('' or absent) or a value pred accepts */
const envString = (pred: (s: string) => boolean, message: string) => Schema.optionalKey(Schema.String.check(Schema.makeFilter(s => s === '' || pred(s), msg(message))));

const Env = Schema.Struct({
  PROTOCOL_PORT: envString(isPort, 'PROTOCOL_PORT must be a TCP port 0-65535'),
  OPCUA_PORT: envString(isPort, 'OPCUA_PORT must be a TCP port 0-65535'),
  /* node-opcua asserts the path starts with / (after turning \ into /) */
  OPCUA_PATH: envString(s => /^[/\\]/.test(s) && !/\s/.test(s), 'OPCUA_PATH must be a resource path starting with /, e.g. /UA/BMS'),
  OPCUA_ALT_HOSTS: envString(s => list(s).every(isHost), 'OPCUA_ALT_HOSTS must be a comma list of host names or addresses'),
  OPCUA_ADVERTISED_ENDPOINTS: envString(s => list(s).every(isEndpointUrl), 'OPCUA_ADVERTISED_ENDPOINTS must be a comma list of opc.tcp://host:port/path URLs'),
  ADVERTISE_HOST: envString(isHost, 'ADVERTISE_HOST must be a host name or address'),
  ADVERTISE_PORT: envString(isPort, 'ADVERTISE_PORT must be a TCP port 0-65535'),
  ADVERTISE_OPCUA_PORT: envString(isPort, 'ADVERTISE_OPCUA_PORT must be a TCP port 0-65535'),
  PKI_DIR: Schema.optionalKey(Schema.String)
});
const decodeEnvResult = Schema.decodeUnknownResult(Env, all);
const ENV_KEYS = ['PROTOCOL_PORT', 'OPCUA_PORT', 'OPCUA_PATH', 'OPCUA_ALT_HOSTS', 'OPCUA_ADVERTISED_ENDPOINTS', 'ADVERTISE_HOST', 'ADVERTISE_PORT', 'ADVERTISE_OPCUA_PORT', 'PKI_DIR'] as const;

export interface BmsEnv {
  /* Modbus TCP port (default 502) */
  protocolPort: number;
  /* OPC UA port (default 4840) */
  opcuaPort: number;
  /* OPC UA endpoint resource path (default /UA/BMS) */
  resourcePath: string;
  /* OPCUA_ALT_HOSTS, trimmed, empty items dropped */
  altHosts: string[];
  /* OPCUA_ADVERTISED_ENDPOINTS, trimmed, empty items and duplicates dropped */
  advertised: string[];
  /* what the Device page shows: ADVERTISE_HOST (default localhost), ADVERTISE_PORT (default PROTOCOL_PORT, 502),
     ADVERTISE_OPCUA_PORT (default OPCUA_PORT, 4840), as given */
  advertiseHost: string;
  advertisePort: string | number;
  advertiseOpcuaPort: string | number;
  /* PKI_DIR, or null for <dir of STATE_FILE>/pki */
  pkiDir: string | null;
}

/* the simulator's environment with its defaults; throws on a bad value */
export function decodeEnv(env: Readonly<Record<string, string | undefined>>): BmsEnv {
  const picked: Record<string, string> = {};
  for (const k of ENV_KEYS) { const v = env[k]; if (v !== undefined) { picked[k] = v; } }
  const r = decodeEnvResult(picked);
  if (Result.isFailure(r)) { throw new Error(messages(r).join('; ')); }
  const e = r.success;
  return {
    protocolPort: +(e.PROTOCOL_PORT || 502),
    opcuaPort: +(e.OPCUA_PORT || 4840),
    resourcePath: e.OPCUA_PATH || '/UA/BMS',
    altHosts: list(e.OPCUA_ALT_HOSTS ?? ''),
    advertised: [...new Set(list(e.OPCUA_ADVERTISED_ENDPOINTS ?? ''))],
    advertiseHost: e.ADVERTISE_HOST || 'localhost',
    advertisePort: e.ADVERTISE_PORT || e.PROTOCOL_PORT || 502,
    advertiseOpcuaPort: e.ADVERTISE_OPCUA_PORT || e.OPCUA_PORT || 4840,
    pkiDir: e.PKI_DIR || null
  };
}

/* ── settings ── */

export const SETTINGS_DEFAULTS = {
  /* Modbus */
  wordOrder: 'highFirst', unitIdPolicy: 'any', unitId: 1, maxConnections: 16, idleTimeoutS: 0, unmapped: 'range',
  /* OPC UA */
  enterprise: 'ACME', site: 'COLUMBUS-B1', security: 'none', allowAnonymous: true, username: '', password: '', alternateHostnames: '',
  /* building */
  utcOffsetH: -5, clockStart: '', weatherOffsetF: 0, weatherVariability: 1, optimalStart: true, overrideMin: 120,
  chillerLockoutF: 50, boilerLockoutF: 65, econHighLimitF: 65, filterLoadingPerDay: 0.02, filterAlarmInWC: 1.0,
  zoneAlarmDevF: 4, zoneAlarmDelayMin: 10, autoFaults: true, equipmentMtbfDays: 20
};

/* the live settings: the saved ones over the defaults, as saved (a value may be a numeric string: read numbers with
   Number() or num(), as the old code did with + and num()) */
export type Settings = { readonly [K in keyof typeof SETTINGS_DEFAULTS]: unknown } & { readonly [k: string]: unknown };

/* the saved settings over the defaults (an absent key is its default, as before) */
export function settingsOf(raw: unknown): Settings {
  return { ...SETTINGS_DEFAULTS, ...(raw !== null && typeof raw === 'object' ? raw as Record<string, unknown> : {}) };
}

/* the building's numeric settings and their ranges, in the order their messages have always come */
const NUMS: ReadonlyArray<readonly [keyof typeof SETTINGS_DEFAULTS, number, number]> = [
  ['utcOffsetH', -12, 14], ['weatherOffsetF', -40, 40], ['weatherVariability', 0, 3], ['overrideMin', 1, 1440], ['chillerLockoutF', -20, 90], ['boilerLockoutF', 20, 100],
  ['econHighLimitF', 30, 90], ['filterLoadingPerDay', 0, 10], ['filterAlarmInWC', 0.1, 3], ['zoneAlarmDevF', 0.5, 20], ['zoneAlarmDelayMin', 0, 240], ['equipmentMtbfDays', 0.01, 3650]
];
const name = (k: string) => rule(x => typeof x === 'string' && !x.includes('/'), k + ' must be a name without /');

/* checked on the settings merged over the defaults, in three parts so the messages keep their old order */
const ProtocolChecks = Schema.Struct({
  wordOrder: oneOf(['lowFirst', 'highFirst'], 'wordOrder must be lowFirst or highFirst'),
  unitIdPolicy: oneOf(['any', 'strict'], 'unitIdPolicy must be any or strict'),
  unitId: rule(x => int(x) && Number(x) >= 0 && Number(x) <= 255, 'unitId must be 0..255'),
  unmapped: oneOf(['range', 'zero', 'exception'], 'unmapped must be range, zero or exception'),
  maxConnections: rule(x => int(x) && Number(x) >= 1 && Number(x) <= 64, 'maxConnections must be 1..64'),
  idleTimeoutS: rule(x => Number(x) >= 0, 'idleTimeoutS must be >= 0'),
  enterprise: name('enterprise'),
  site: name('site'),
  security: oneOf(['none', 'all'], 'security must be "none" or "all"')
});
/* anonymous access off needs a user to log in with */
const AuthCheck = Schema.Struct({ allowAnonymous: Schema.Unknown, username: Schema.Unknown })
  .check(Schema.makeFilter(s => !(s.allowAnonymous === false && !s.username), msg('set a username when anonymous access is off')));
const BuildingChecks = Schema.Struct({
  clockStart: rule(x => !x || Number.isFinite(Date.parse(String(x).replace(/Z$/, '') + 'Z')), 'clockStart must be a local date-time like 2026-07-13T05:00, or empty'),
  ...Object.fromEntries(NUMS.map(([k, lo, hi]) => [k, rule(x => Number.isFinite(Number(x)) && Number(x) >= lo && Number(x) <= hi, `${k} must be ${lo}..${hi}`)]))
});
const decodeProtocol = Schema.decodeUnknownResult(ProtocolChecks, all);
const decodeAuth = Schema.decodeUnknownResult(AuthCheck, all);
const decodeBuilding = Schema.decodeUnknownResult(BuildingChecks, all);

/* the settings errors, [] when valid */
export function settingsErrors(raw: unknown): string[] {
  const s = settingsOf(raw);
  return [...messages(decodeProtocol(s)), ...messages(decodeAuth(s)), ...messages(decodeBuilding(s))];
}

/* ── tag addresses ── */

const PATH = 'path must be segments separated by / (no empty segments)';
const PATH_RE = /^[^/\s][^/]*(\/[^/]+)*$/;
const PathField = Schema.Struct({
  path: Schema.optionalKey(rule(x => x === undefined || x === '' || (typeof x === 'string' && PATH_RE.test(x)), PATH))
});
const decodePathResult = Schema.decodeUnknownResult(PathField, all);
/* the OPC UA browse path, when given: segments separated by / */
export function pathErrors(a: unknown): string[] { return messages(decodePathResult(a ?? {})); }

export const TABLES = ['coil', 'discrete', 'input', 'holding'] as const;
export type Table = typeof TABLES[number];
export const isTable = (t: unknown): t is Table => (TABLES as readonly unknown[]).includes(t);

const TABLE_MSG = 'table must be one of ' + TABLES.join(', ');
const ADDRESS_MSG = 'address must be an integer 0..65535 (0-based wire address)';
/* the two checks that end validation at once: table, then the wire address */
const AddressHead = Schema.Struct({
  table: oneOf(TABLES, TABLE_MSG).annotateKey({ messageMissingKey: TABLE_MSG }),
  address: rule(x => x !== '' && x !== null && int(x) && Number(x) >= 0 && Number(x) <= 65535, ADDRESS_MSG).annotateKey({ messageMissingKey: ADDRESS_MSG })
});
const decodeAddressHeadResult = Schema.decodeUnknownResult(AddressHead, { errors: 'first', onExcessProperty: 'ignore' });

/* an address block's table and wire address, or the first error */
export function decodeAddressHead(a: unknown): Decoded<{ table: Table; address: number }> {
  const r = decodeAddressHeadResult(a ?? {});
  if (Result.isFailure(r)) { return { ok: false, error: messages(r)[0] ?? TABLE_MSG }; }
  return { ok: true, value: { table: r.success.table as Table, address: Number(r.success.address) } };
}

const hasValue = (x: unknown) => x !== undefined && x !== '' && x !== null;
const Scale = Schema.Struct({ scale: Schema.optionalKey(rule(x => !hasValue(x) || Number(x) > 0, 'scale must be > 0')) });
const decodeScaleResult = Schema.decodeUnknownResult(Scale, all);
/* register tables: scale, when given, is > 0 */
export function scaleErrors(a: unknown): string[] { return messages(decodeScaleResult(a ?? {})); }

const WordOrderField = Schema.Struct({
  wordOrder: Schema.optionalKey(rule(x => x === undefined || ['', 'lowFirst', 'highFirst'].includes(x as string), 'wordOrder must be empty (use the setting), lowFirst or highFirst'))
});
const decodeWordOrderResult = Schema.decodeUnknownResult(WordOrderField, all);
export function wordOrderErrors(a: unknown): string[] { return messages(decodeWordOrderResult(a ?? {})); }

/* ── FC 05 Write Single Coil: the value field ── */

const CoilValue = Schema.Union([Schema.Literal(0xFF00), Schema.Literal(0)]).annotate(msg('coil value must be FF00 or 0000'));
const decodeCoilValueResult = Schema.decodeUnknownResult(CoilValue);
/* FF00 → ON, 0000 → OFF, anything else an error (exception 03) */
export function decodeCoilValue(v: number): Decoded<boolean> {
  const r = decodeCoilValueResult(v);
  return Result.isSuccess(r) ? { ok: true, value: r.success === 0xFF00 } : { ok: false, error: messages(r)[0] ?? 'coil value must be FF00 or 0000' };
}
