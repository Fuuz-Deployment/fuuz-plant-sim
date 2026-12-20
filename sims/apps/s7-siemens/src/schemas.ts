/*
 * schemas.ts — Effect Schemas for what comes into an S7 PLC from outside the process:
 *
 *   env              PROTOCOL_PORT, ADVERTISE_HOST, ADVERTISE_PORT, OPCUA_PORT, OPCUA_ADVERTISE_PORT, OPCUA_ALT_HOSTS,
 *                    OPCUA_ADVERTISED_ENDPOINTS, PKI_DIR (decoded once per PLC at start: src/launch.ts runs several
 *                    in one process)
 *   settings         the protocol settings (validateSettings in main.ts): family, opcua, writeRangeCheck, PUT/GET,
 *                    wrong-slot mode, allowed slots, PDU, AmQ, connection limit, optimized-DB code, the DB list
 *   tag addresses    the S7 address syntax (validateAddress in main.ts): area, S7 type, core dataType, DB number,
 *                    offset, bit, string length, T / C areas
 *
 * Each rule carries the message the simulator has always reported for it, word for word and in the same order
 * (the UI and tests show them). Only this file imports effect: callers get string lists or plain values. What
 * needs the running PLC (the CPU family a type needs, overlaps with other tags) stays plain TypeScript in main.ts,
 * and so does the S7comm framing (server/index.ts) and the write data (bytes of the tag's S7 type, s7/types.ts).
 * OPC UA write values are not decoded here: node-opcua has checked them against each node's DataType already.
 */
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as SchemaIssue from 'effect/SchemaIssue';
import type { EnvInput } from '@fuuz-sims/sdk';
import { S7_TYPES, s7Type } from './s7/types.ts';
import type { DbDef } from './s7/memory.ts';

const formatter = SchemaIssue.makeFormatterStandardSchemaV1();

/* the messages of a failed decode, in schema order; [] when it decoded */
function messages<A>(r: Result.Result<A, Schema.SchemaError>): string[] {
  if (Result.isSuccess(r)) { return []; }
  return [...new Set(formatter(r.failure.issue).issues.map(i => i.message))];
}

const msg = (message: string) => ({ message });
const ALL = { errors: 'all', onExcessProperty: 'ignore' } as const;
/* any value, passing pred (the old checks' own coercions live in pred) */
const check = (pred: (x: unknown) => boolean, message: string) => Schema.Unknown.check(Schema.makeFilter(pred, msg(message)));
const oneOf = (list: readonly unknown[]) => (x: unknown): boolean => list.includes(x);
const int = (x: unknown, lo: number, hi: number): boolean => { const n = Number(x); return Number.isInteger(n) && n >= lo && n <= hi; };

export const SETTINGS_DEFAULTS = {
  family: '1500', putGet: true, putGetWriteError: '8104', allowedSlots: [0, 1], wrongSlot: 'dr',
  maxPdu: 960, amq: 8, maxConnections: 32, optimizedDbError: 5, szlRefuse: [], areas: { M: 1024, I: 1024, Q: 1024, T: 256, C: 256 }, dbs: []
};

/* the address areas a tag may name (SIM: simulator only, not on the wire) */
export const AREAS = ['DB', 'M', 'I', 'Q', 'PE', 'PA', 'T', 'C', 'SIM'] as const;

/* ── env ── */

const isPort = (s: string): boolean => s === '' || (/^\d+$/.test(s.trim()) && Number(s) <= 65535);
const isHost = (s: string): boolean => !/[\s/]/.test(s);
const items = (v: unknown): string[] => String(v || '').split(',').map(x => x.trim()).filter(Boolean);
const isOpcTcpUrl = (s: string): boolean => {
  if (!/^opc\.tcp:\/\/[^\s/]/i.test(s)) { return false; }
  try { new URL(s.replace(/^opc\.tcp:\/\//i, 'http://')); return true; } catch { return false; }
};
const port = (k: string) => Schema.optionalKey(Schema.String.check(Schema.makeFilter(isPort, msg(`${k} must be a TCP port 0-65535`))));
const host = (k: string) => Schema.optionalKey(Schema.String.check(Schema.makeFilter(isHost, msg(`${k} must be a host name or address`))));
const Env = Schema.Struct({
  PROTOCOL_PORT: port('PROTOCOL_PORT'),
  ADVERTISE_HOST: host('ADVERTISE_HOST'),
  ADVERTISE_PORT: port('ADVERTISE_PORT'),
  OPCUA_PORT: port('OPCUA_PORT'),
  OPCUA_ADVERTISE_PORT: port('OPCUA_ADVERTISE_PORT'),
  OPCUA_ALT_HOSTS: Schema.optionalKey(Schema.String.check(Schema.makeFilter((s: string) => items(s).every(isHost), msg('OPCUA_ALT_HOSTS must be a comma list of host names or addresses')))),
  OPCUA_ADVERTISED_ENDPOINTS: Schema.optionalKey(Schema.String.check(Schema.makeFilter((s: string) => items(s).every(isOpcTcpUrl), msg('OPCUA_ADVERTISED_ENDPOINTS must be a comma list of opc.tcp:// URLs')))),
  PKI_DIR: Schema.optionalKey(Schema.String)
});
type EnvValues = typeof Env.Type;
const decodeEnvResult = Schema.decodeUnknownResult(Env, ALL);
const ENV_KEYS = ['PROTOCOL_PORT', 'ADVERTISE_HOST', 'ADVERTISE_PORT', 'OPCUA_PORT', 'OPCUA_ADVERTISE_PORT', 'OPCUA_ALT_HOSTS', 'OPCUA_ADVERTISED_ENDPOINTS', 'PKI_DIR'] as const;

function decodeOne(env: EnvInput): EnvValues {
  const given: Record<string, string> = {};
  for (const k of ENV_KEYS) { const v = env[k]; if (v !== undefined) { given[k] = v; } }
  const r = decodeEnvResult(given);
  if (Result.isFailure(r)) { throw new Error(messages(r).join('; ')); }
  return r.success;
}

export interface S7Env {
  /* the S7comm port to listen on (default 102) */
  protocolPort: number;
  /* the Device page endpoints: <advertiseHost>:<advertisePort> and opc.tcp://<advertiseHost>:<opcuaAdvertisePort> */
  advertiseHost: string;
  /* as given (a string from the env, else the protocol port): the Device page shows it as it is */
  advertisePort: string | number;
  /* the OPC UA port to listen on (default 4840) */
  opcuaPort: number;
  opcuaAdvertisePort: string | number;
  /* OPCUA_ALT_HOSTS / OPCUA_ADVERTISED_ENDPOINTS as lists */
  altHosts: string[];
  advertised: string[];
  /* PKI_DIR; undefined = <folder of the state file>/pki */
  pkiDir: string | undefined;
}

/*
 * One PLC's environment → its ports and addresses; throws on a bad value. env is that PLC's environment
 * (src/launch.ts: process.env with its <ID>_ overrides); a key env leaves unset falls back to base
 * (process.env), as before.
 */
export function decodeEnv(env: EnvInput, base: EnvInput = process.env): S7Env {
  const e = decodeOne(env);
  const b = env === base ? e : decodeOne(base);
  const protocolPort0 = Number(b.PROTOCOL_PORT || 102);
  const opcuaPort0 = Number(b.OPCUA_PORT || 4840);
  return {
    protocolPort: Number(e.PROTOCOL_PORT || protocolPort0),
    advertiseHost: e.ADVERTISE_HOST || b.ADVERTISE_HOST || 'localhost',
    advertisePort: e.ADVERTISE_PORT || e.PROTOCOL_PORT || b.ADVERTISE_PORT || protocolPort0,
    opcuaPort: Number(e.OPCUA_PORT || opcuaPort0),
    opcuaAdvertisePort: e.OPCUA_ADVERTISE_PORT || e.OPCUA_PORT || b.OPCUA_ADVERTISE_PORT || opcuaPort0,
    altHosts: items(e.OPCUA_ALT_HOSTS),
    advertised: [...new Set(items(e.OPCUA_ADVERTISED_ENDPOINTS))],
    pkiDir: e.PKI_DIR || undefined
  };
}

/* ── settings ── */

const isFlag = (x: unknown): boolean => x === undefined || x === null || typeof x === 'boolean';
/* judged on the defaults with the given settings over them, as before */
const SettingsChecks = Schema.Struct({
  family: check(x => ['1500', '1200', '300'].includes(String(x)), 'family must be 1500, 1200 or 300'),
  opcua: Schema.optionalKey(check(isFlag, 'opcua must be true or false')),
  writeRangeCheck: Schema.optionalKey(check(isFlag, 'writeRangeCheck must be true or false')),
  putGetWriteError: check(x => ['8104', '8304'].includes(String(x)), 'putGetWriteError must be 8104 or 8304'),
  wrongSlot: check(oneOf(['dr', 'close', 'accept']), 'wrongSlot must be dr, close or accept'),
  allowedSlots: check(x => Array.isArray(x) && x.every(s => int(s, 0, 31)), 'allowedSlots must be a list of slot numbers 0..31'),
  maxPdu: check(x => Number(x) >= 240 && Number(x) <= 960, 'maxPdu must be 240..960'),
  amq: check(x => int(x, 1, 16), 'amq must be 1..16'),
  maxConnections: check(x => int(x, 1, 256), 'maxConnections must be 1..256'),
  optimizedDbError: check(x => [5, 10].includes(Number(x)), 'optimizedDbError must be 5 or 10'),
  dbs: check(Array.isArray, 'dbs must be a list')
});
const decodeSettingsResult = Schema.decodeUnknownResult(SettingsChecks, ALL);

/* the defaults with the given settings over them (what validateSettings judges) */
export const mergedSettings = (raw: unknown): Record<string, unknown> => ({ ...SETTINGS_DEFAULTS, ...(raw as Record<string, unknown> | null | undefined) });

/* the DB list's entries: numbers, duplicates, sizes (needs the whole list, so plain TypeScript) */
function dbErrors(dbs: readonly unknown[]): string[] {
  const e: string[] = [];
  const seen = new Set<number>();
  for (const entry of dbs) {
    const d = (entry ?? {}) as Partial<DbDef>;
    if (!(Number.isInteger(Number(d.number)) && Number(d.number) >= 1)) { e.push('dbs: number must be >= 1'); }
    if (seen.has(Number(d.number))) { e.push('dbs: DB' + String(d.number) + ' listed twice'); }
    seen.add(Number(d.number));
    if (d.size !== undefined && !(Number(d.size) >= 2 && Number(d.size) <= 65536)) { e.push(`dbs: DB${String(d.number)} size must be 2..65536`); }
  }
  return e;
}

/* the settings' errors in the old order and words, [] when valid (the tag overlaps are checked against cfg.tags after) */
export function settingsErrors(raw: unknown): string[] {
  const s = mergedSettings(raw);
  const e = messages(decodeSettingsResult(s));
  if (Array.isArray(s['dbs'])) { e.push(...dbErrors(s['dbs'])); }
  return e;
}

/* ── tag addresses ── */

/* what the address checks see: the tag's address and its core dataType */
interface AddressInput { area?: unknown; db?: unknown; offset?: unknown; bit?: unknown; type?: unknown; length?: unknown; dataType?: unknown }
const rule = (pred: (a: AddressInput) => boolean | string) => Schema.makeFilter((x: unknown) => pred(x as AddressInput));

const decodeAreaResult = Schema.decodeUnknownResult(check(oneOf(AREAS), 'area must be one of ' + AREAS.join(', ')));
const decodeTypeResult = Schema.decodeUnknownResult(check(x => s7Type(x) !== undefined, 'type must be one of ' + Object.keys(S7_TYPES).join(', ')));
const isString = (a: AddressInput): boolean => a.type === 'STRING' || a.type === 'WSTRING';
/* every rule is reported, in this order (the type is known to be an S7 type here) */
const decodeFieldsResult = Schema.decodeUnknownResult(Schema.Unknown.check(
  rule(a => { const t = s7Type(a.type)!; return t.core.includes(a.dataType as string) || `S7 type ${String(a.type)} needs core dataType ${t.core.slice(0, 4).join(' / ')}…, not ${String(a.dataType)}`; }),
  rule(a => a.area !== 'DB' || int(a.db, 1, 65535) || 'db must be 1..65535'),
  rule(a => (Number.isInteger(Number(a.offset)) && Number(a.offset) >= 0) || 'offset must be an integer >= 0'),
  rule(a => a.type !== 'BOOL' || int(a.bit ?? 0, 0, 7) || 'bit must be 0..7'),
  rule(a => a.type === 'BOOL' || a.bit === undefined || a.bit === null || a.bit === '' || 'bit is only for BOOL'),
  rule(a => !isString(a) || (Number(a.length) >= 1 && Number(a.length) <= 254) || 'length must be 1..254'),
  rule(a => (a.area === 'T') === (a.type === 'TIMER') || 'area T needs type TIMER (and TIMER needs area T)'),
  rule(a => (a.area === 'C') === (a.type === 'COUNTER') || 'area C needs type COUNTER (and COUNTER needs area C)')
), { errors: 'all' });

/*
 * The syntax errors of a tag's address, in the old order and words; [] when valid. A SIM-area address is valid
 * as it is. What needs the running PLC (family, overlaps) is checked after, in main.ts.
 */
export function addressErrors(tag: { address?: unknown; dataType?: unknown }): string[] {
  const a = (tag.address || {}) as AddressInput;
  const area = messages(decodeAreaResult(a.area));
  if (area.length) { return area; }
  if (a.area === 'SIM') { return []; }
  const type = messages(decodeTypeResult(a.type));
  if (type.length) { return type; }
  return messages(decodeFieldsResult({ ...a, dataType: tag.dataType }));
}
