/*
 * schemas.ts — Effect Schemas for everything that comes in from outside the process:
 *
 *   env              MODBUS_PORT, OPCUA_PORT, ADVERTISE_HOST, ADVERTISE_MODBUS_PORT, OPCUA_ADVERTISE_PORT,
 *                    OPCUA_ALT_HOSTS, OPCUA_ADVERTISED_ENDPOINTS, PKI_DIR, OPCUA_ANONYMOUS, OPCUA_ANONYMOUS_ROLE
 *                    (one controller's environment, decoded when main() starts; a bad value throws)
 *   settings         validateSettings (the SDK calls it on every settings change, import and preset load)
 *   tag addresses    the address block's own fields: type, var, at, publish, constant (main.ts validateAddress adds
 *                    the checks that need the data type, the area sizes and the other tags)
 *   Modbus writes    the FC 05 coil value and the FC 15 / 16 quantity and byte count a client sends
 *
 * Values written by OPC UA clients are not decoded here: the stack already refuses a variant of the wrong built-in
 * type (BadTypeMismatch) and the core coerces and range-checks every write per tag. Per-register reads, the MBAP
 * framing and the program scan stay plain TypeScript (hot path).
 *
 * Each rule carries the message the simulator reported before, word for word and in the same order (the UI and the
 * tests show them; duplicates are kept, as the old checks reported them). Only this file imports effect: callers get
 * string lists, plain values, a Decoded result or a throw at start.
 */
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as SchemaIssue from 'effect/SchemaIssue';
import { OMRON_TYPES, parseAt } from './omron/types.ts';
import type { AtAddress } from './omron/types.ts';
import { AREA_DEFAULTS } from './omron/memory.ts';

/* what the decode functions below return */
export type Decoded<A> = { ok: true; value: A } | { ok: false; error: string };
const formatter = SchemaIssue.makeFormatterStandardSchemaV1();
const all = { errors: 'all', onExcessProperty: 'ignore' } as const;

/* the messages of a failed decode, in schema order (duplicates kept); [] when it decoded */
function messages<A>(r: Result.Result<A, Schema.SchemaError>): string[] {
  if (Result.isSuccess(r)) { return []; }
  return formatter(r.failure.issue).issues.map(i => i.message);
}

const msg = (message: string) => ({ message });
/* any value, checked as the old code did (+x, typeof and includes): pred sees the raw value */
const rule = (pred: (x: unknown) => boolean, message: string) => Schema.Unknown.check(Schema.makeFilter(pred, msg(message)));
const oneOf = (values: readonly unknown[], message: string) => rule(x => values.includes(x), message);
const field = (o: unknown, k: string): unknown => (o !== null && o !== undefined ? (o as Record<string, unknown>)[k] : undefined);
/* a lookup the way obj[key] found it (key coerced to a property key), own keys only */
const ownKey = (keys: readonly string[]) => { const set = new Set(keys); return (k: unknown): boolean => set.has(String(k)); };

/* ── env ── */

const isPort = (s: string) => /^\d+$/.test(s) && +s <= 65535;
const isHost = (s: string) => s !== '' && !/[\s/]/.test(s);
/* parsed the way node-opcua parses an advertised endpoint (it throws on the server start otherwise) */
const isEndpointUrl = (u: string) => { try { new URL(u.replace(/^opc\.tcp:\/\//i, 'http://')); return true; } catch { return false; } };
export const list = (v: unknown): string[] => String(v || '').split(',').map(x => x.trim()).filter(Boolean);
/* unset ('' or absent) or a value pred accepts */
const envString = (pred: (s: string) => boolean, message: string) => Schema.optionalKey(Schema.String.check(Schema.makeFilter(s => s === '' || pred(s), msg(message))));

const Env = Schema.Struct({
  MODBUS_PORT: envString(isPort, 'MODBUS_PORT must be a TCP port 0-65535'),
  OPCUA_PORT: envString(isPort, 'OPCUA_PORT must be a TCP port 0-65535'),
  ADVERTISE_HOST: envString(isHost, 'ADVERTISE_HOST must be a host name or address'),
  ADVERTISE_MODBUS_PORT: envString(isPort, 'ADVERTISE_MODBUS_PORT must be a TCP port 0-65535'),
  OPCUA_ADVERTISE_PORT: envString(isPort, 'OPCUA_ADVERTISE_PORT must be a TCP port 0-65535'),
  OPCUA_ALT_HOSTS: envString(s => list(s).every(isHost), 'OPCUA_ALT_HOSTS must be a comma list of host names or addresses'),
  OPCUA_ADVERTISED_ENDPOINTS: envString(s => list(s).every(isEndpointUrl), 'OPCUA_ADVERTISED_ENDPOINTS must be a comma list of opc.tcp://host:port/path URLs'),
  PKI_DIR: Schema.optionalKey(Schema.String),
  /* only 'true' / 'false' set the anonymous login; anything else is ignored, as before */
  OPCUA_ANONYMOUS: Schema.optionalKey(Schema.String),
  /* checked as settings.anonymousRole when it is applied */
  OPCUA_ANONYMOUS_ROLE: Schema.optionalKey(Schema.String)
});
const decodeEnvResult = Schema.decodeUnknownResult(Env, all);
const ENV_KEYS = ['MODBUS_PORT', 'OPCUA_PORT', 'ADVERTISE_HOST', 'ADVERTISE_MODBUS_PORT', 'OPCUA_ADVERTISE_PORT', 'OPCUA_ALT_HOSTS', 'OPCUA_ADVERTISED_ENDPOINTS', 'PKI_DIR', 'OPCUA_ANONYMOUS', 'OPCUA_ANONYMOUS_ROLE'] as const;

export interface OmronEnv {
  /* Modbus TCP port (default 502) */
  modbusPort: number;
  /* OPC UA port (default 4840) */
  opcuaPort: number;
  /* what the Device page shows: ADVERTISE_HOST (default localhost), ADVERTISE_MODBUS_PORT (default MODBUS_PORT),
     OPCUA_ADVERTISE_PORT (default OPCUA_PORT), the ports as given */
  advertiseHost: string;
  advertiseModbusPort: string | number;
  advertiseOpcuaPort: string | number;
  /* OPCUA_ALT_HOSTS, trimmed, empty items dropped */
  altHosts: string[];
  /* OPCUA_ADVERTISED_ENDPOINTS, trimmed, empty items and duplicates dropped */
  advertised: string[];
  /* PKI_DIR, or null for <dir of STATE_FILE>/pki */
  pkiDir: string | null;
  /* OPCUA_ANONYMOUS: true / false, or null when unset or any other value (no change) */
  anonymous: boolean | null;
  /* OPCUA_ANONYMOUS_ROLE, or null when unset or empty */
  anonymousRole: string | null;
}

/* one controller's environment with its defaults; throws on a bad value */
export function decodeEnv(env: Readonly<Record<string, string | undefined>>): OmronEnv {
  const picked: Record<string, string> = {};
  for (const k of ENV_KEYS) { const v = env[k]; if (v !== undefined) { picked[k] = v; } }
  const r = decodeEnvResult(picked);
  if (Result.isFailure(r)) { throw new Error(messages(r).join('; ')); }
  const e = r.success;
  const modbusPort = +(e.MODBUS_PORT || 502), opcuaPort = +(e.OPCUA_PORT || 4840);
  const anon = e.OPCUA_ANONYMOUS ?? '';
  return {
    modbusPort, opcuaPort,
    advertiseHost: e.ADVERTISE_HOST || 'localhost',
    advertiseModbusPort: e.ADVERTISE_MODBUS_PORT || modbusPort,
    advertiseOpcuaPort: e.OPCUA_ADVERTISE_PORT || opcuaPort,
    altHosts: list(e.OPCUA_ALT_HOSTS),
    advertised: [...new Set(list(e.OPCUA_ADVERTISED_ENDPOINTS))],
    pkiDir: e.PKI_DIR || null,
    anonymous: /^(true|false)$/.test(anon) ? anon === 'true' : null,
    anonymousRole: e.OPCUA_ANONYMOUS_ROLE || null
  };
}

/* ── settings ── */

export const FAMILIES = ['NX102', 'NJ501', 'NX1P2', 'CP2E'];
/* the security policy and user role names of the settings (opcua/index.ts maps them to node-opcua's) */
export const POLICY_NAMES = ['None', 'Basic128Rsa15', 'Basic256', 'Basic256Sha256', 'Aes128Sha256RsaOaep', 'Aes256Sha256RsaPss'] as const;
export type PolicyName = typeof POLICY_NAMES[number];
export const ROLE_NAMES = ['Observer', 'Operator', 'Maintainer', 'Designer', 'Administrator'] as const;
export type RoleName = typeof ROLE_NAMES[number];
const RESERVED_USERS = ['Administrator', 'Designer', 'Maintainer', 'Operator', 'Observer', 'Anonymous'];

export const SETTINGS_DEFAULTS = {
  family: 'NX102',
  opcua: true, modbus: true,
  /* OPC UA */
  securityPolicies: ['Basic256Sha256', 'Aes128Sha256RsaOaep', 'Aes256Sha256RsaPss'],
  securityModes: ['Sign', 'SignAndEncrypt'],
  anonymous: false, anonymousRole: 'Observer', users: [], clientCertificates: 'auto', expandArrays: true,
  maxSessions: 5, maxSubscriptions: 100, maxMonitoredItems: 2000,
  /* Modbus TCP server program */
  dmWords: AREA_DEFAULTS.dmWords, wrWords: AREA_DEFAULTS.wrWords,
  maxConnections: 4, unitIdPolicy: 'any', unitId: 1, inputTables: 'none', whenStopped: 'silent'
};

/* the live settings: the saved ones over the defaults, as saved (validateSettings let them through; a number may be
   a numeric string: read numbers with Number() as the old code did with +) */
export type OmronSettings = { readonly [K in keyof typeof SETTINGS_DEFAULTS]: unknown } & { readonly serverFb?: unknown; readonly [k: string]: unknown };

/* the saved settings over the defaults (an absent key is its default, as before) */
export function settingsOf(raw: unknown): OmronSettings {
  return { ...SETTINGS_DEFAULTS, ...(raw !== null && typeof raw === 'object' ? raw as Record<string, unknown> : {}) };
}

/* the OPC UA server is on (settings.opcua true or 'true') */
export const opcuaEnabled = (s: { opcua?: unknown } | null | undefined): boolean => s?.opcua === true || s?.opcua === 'true';

const isPolicy = ownKey(POLICY_NAMES);
const isRole = ownKey(ROLE_NAMES);
/* (x || []).includes(v) and (x || []).length as the old checks read a list setting (a string reads as text) */
const includesOf = (x: unknown, v: string): boolean => { const l = x || []; return Array.isArray(l) ? l.includes(v) : typeof l === 'string' ? l.includes(v) : false; };
const lengthOf = (x: unknown): unknown => field(x || [], 'length');
const bool = (k: string) => rule(x => typeof x === 'boolean', k + ' must be true or false');
const intIn = (k: string, lo: number, hi: number) => rule(x => Number.isInteger(Number(x)) && Number(x) >= lo && Number(x) <= hi, `${k} must be ${lo}..${hi}`);

/* each user's messages, user by user as before */
function userIssues(users: readonly unknown[]): string[] {
  const e: string[] = [];
  for (const u of users) {
    const name = field(u, 'name');
    if (!/^[0-9A-Za-z]{4,32}$/.test(String(name || ''))) { e.push(`user "${name}": 4-32 characters 0-9 a-z A-Z`); }
    if (RESERVED_USERS.includes(name as string)) { e.push(`user name ${name} is reserved`); }
    if (!/^[\x21-\x7E]{8,32}$/.test(String(field(u, 'password') || ''))) { e.push(`user "${name}": password 8-32 characters`); }
    if (!isRole(field(u, 'role'))) { e.push(`user "${name}": role must be one of ${ROLE_NAMES.join(', ')}`); }
  }
  return e;
}
const USERS_MSG = 'users: a list of up to 20';
const Users = Schema.Unknown.check(
  Schema.makeFilter(x => Array.isArray(x) && x.length <= 20, msg(USERS_MSG), true),
  Schema.makeFilter(x => { const e = Array.isArray(x) ? userIssues(x) : []; return e.length ? e : true; })
);

/* checked on the settings merged over the defaults, in parts so the messages keep their old order */
const FamilyCheck = Schema.Struct({ family: oneOf(FAMILIES, 'family must be one of ' + FAMILIES.join(', ')) });
/* NX1P2 and CP2E have no OPC UA server */
const FamilyOpcuaCheck = Schema.Struct({ opcua: Schema.Unknown, family: Schema.Unknown })
  .check(Schema.makeFilter(s => (opcuaEnabled(s) && ['NX1P2', 'CP2E'].includes(s.family as string) ? `an ${s.family} has no OPC UA server` : true)));
const SecurityChecks = Schema.Struct({
  opcua: bool('opcua'), modbus: bool('modbus'), anonymous: bool('anonymous'), expandArrays: bool('expandArrays'),
  securityPolicies: rule(x => Array.isArray(x) && x.every(isPolicy), 'securityPolicies: any of ' + POLICY_NAMES.join(', ')),
  securityModes: rule(x => Array.isArray(x) && x.every(m => ['Sign', 'SignAndEncrypt'].includes(m)), 'securityModes: Sign and / or SignAndEncrypt')
});
/* with the OPC UA server on, at least one way in */
const EndpointCheck = Schema.Struct({ opcua: Schema.Unknown, securityPolicies: Schema.Unknown, securityModes: Schema.Unknown })
  .check(Schema.makeFilter(s => !(opcuaEnabled(s) && !includesOf(s.securityPolicies, 'None') && !lengthOf(s.securityModes)), msg('enable None or at least one of Sign / SignAndEncrypt')));
const ServerChecks = Schema.Struct({
  anonymousRole: oneOf(['Observer', 'Administrator'], 'anonymousRole must be Observer or Administrator'),
  clientCertificates: oneOf(['auto', 'trusted'], 'clientCertificates must be auto or trusted'),
  users: Users,
  maxSessions: intIn('maxSessions', 1, 50),
  maxSubscriptions: intIn('maxSubscriptions', 1, 1000),
  maxMonitoredItems: intIn('maxMonitoredItems', 1, 100000),
  maxConnections: intIn('maxConnections', 1, 16),
  dmWords: intIn('dmWords', 1, 32768),
  wrWords: intIn('wrWords', 1, 512),
  unitId: intIn('unitId', 0, 255),
  unitIdPolicy: oneOf(['any', 'strict'], 'unitIdPolicy must be any or strict'),
  serverFb: Schema.optionalKey(rule(x => x === undefined || x === null || ['CP2E003', 'program'].includes(x as string), 'serverFb must be CP2E003 or program')),
  inputTables: oneOf(['none', 'mirror'], 'inputTables must be none or mirror'),
  whenStopped: oneOf(['silent', 'serve'], 'whenStopped must be silent or serve')
});
const decodeFamily = Schema.decodeUnknownResult(FamilyCheck, all);
const decodeFamilyOpcua = Schema.decodeUnknownResult(FamilyOpcuaCheck, all);
const decodeSecurity = Schema.decodeUnknownResult(SecurityChecks, all);
const decodeEndpoint = Schema.decodeUnknownResult(EndpointCheck, all);
const decodeServer = Schema.decodeUnknownResult(ServerChecks, all);

/* the settings errors, [] when valid */
export function settingsErrors(raw: unknown): string[] {
  const s = settingsOf(raw);
  return [...messages(decodeFamily(s)), ...messages(decodeFamilyOpcua(s)), ...messages(decodeSecurity(s)), ...messages(decodeEndpoint(s)), ...messages(decodeServer(s))];
}

/* ── tag addresses ── */

export const TYPE_MSG = 'type must be one of ' + Object.keys(OMRON_TYPES).join(', ');
const VAR_MSG = 'var must be a variable name: letters, digits, _ (not starting with a digit)';
const AT_MSG = 'at must be D<word>, D<word>.<bit> or W<word>.<bit> (e.g. D100, W0.03)';
const isTypeKey = ownKey(Object.keys(OMRON_TYPES));
const unset = (x: unknown) => x === undefined || x === '';

const TypeField = rule(isTypeKey, TYPE_MSG);
const decodeTypeResult = Schema.decodeUnknownResult(TypeField);
/* the Omron type (address.type or the data type's default) is one of the table: null, or the message that ends the check */
export function typeError(type: unknown): string | null {
  const r = decodeTypeResult(type);
  return Result.isSuccess(r) ? null : (messages(r)[0] ?? TYPE_MSG);
}

const VarField = Schema.Struct({ var: Schema.optionalKey(rule(x => unset(x) || /^[A-Za-z_][A-Za-z0-9_]{0,126}$/.test(String(x)), VAR_MSG)) });
const decodeVarResult = Schema.decodeUnknownResult(VarField, all);
/* address.var, when given, is a variable name */
export function varErrors(a: unknown): string[] { return messages(decodeVarResult(a ?? {})); }

const AtField = Schema.Struct({ at: Schema.optionalKey(rule(x => unset(x) || parseAt(x) !== null, AT_MSG)) });
const decodeAtResult = Schema.decodeUnknownResult(AtField, all);
/* address.at: null when not given (not on Modbus), the parsed AT address, or the message that ends the check */
export function decodeAt(a: unknown): Decoded<AtAddress | null> {
  const r = decodeAtResult(a ?? {});
  if (Result.isFailure(r)) { return { ok: false, error: messages(r)[0] ?? AT_MSG }; }
  const at = r.success.at;
  return { ok: true, value: unset(at) ? null : parseAt(at) };
}

const FLAG: readonly unknown[] = ['', true, false, 'true', 'false'];
const Flags = Schema.Struct({
  publish: Schema.optionalKey(rule(x => x === undefined || FLAG.includes(x), 'publish must be true or false')),
  constant: Schema.optionalKey(rule(x => x === undefined || FLAG.includes(x), 'constant must be true or false'))
});
const decodeFlagsResult = Schema.decodeUnknownResult(Flags, all);
/* address.publish and address.constant, when given: true / false ('' = the default) */
export function flagErrors(a: unknown): string[] { return messages(decodeFlagsResult(a ?? {})); }

/* ── Modbus write requests ── */

const COIL_MSG = 'coil value must be FF00 or 0000';
const CoilValue = Schema.Union([Schema.Literal(0xFF00), Schema.Literal(0)]).annotate(msg(COIL_MSG));
const decodeCoilValueResult = Schema.decodeUnknownResult(CoilValue);
/* FC 05: FF00 → ON, 0000 → OFF, anything else an error (exception 03) */
export function decodeCoilValue(v: number): Decoded<boolean> {
  const r = decodeCoilValueResult(v);
  return Result.isSuccess(r) ? { ok: true, value: r.success === 0xFF00 } : { ok: false, error: messages(r)[0] ?? COIL_MSG };
}

/* FC 15 / 16: quantity 1..limit, byte count = the bytes the quantity needs, and exactly that many data bytes */
export interface WriteMultiple { qty: number; byteCount: number; pduLength: number; limit: number; bits: boolean }
const WriteMultipleRequest = Schema.Struct({ qty: Schema.Number, byteCount: Schema.Number, pduLength: Schema.Number, limit: Schema.Number, bits: Schema.Boolean })
  .check(Schema.makeFilter(r => r.qty >= 1 && r.qty <= r.limit && r.byteCount === (r.bits ? Math.ceil(r.qty / 8) : r.qty * 2) && r.pduLength === 6 + r.byteCount, msg('bad quantity / byte count')));
const decodeWriteMultipleResult = Schema.decodeUnknownResult(WriteMultipleRequest);
export function writeMultipleOk(w: WriteMultiple): boolean { return Result.isSuccess(decodeWriteMultipleResult(w)); }
