/*
 * schemas.ts — Effect Schemas for everything that comes in from outside the process:
 *
 *   env              PROTOCOL_PORT, ADVERTISE_HOST, ADVERTISE_PORT (read once per device at start)
 *   settings         validateSettings (the SDK calls it on every settings change, import and preset load)
 *   tag addresses    validateAddress  (the SDK calls it for every tag): unit, table, address, format
 *   write values     the FC5 coil value, and the value a register write decodes to
 *
 * Each rule carries the message the simulator reports for it (word for word as before: the UI and tests show
 * them). Only this file imports effect: callers get string lists, plain values or Decoded results.
 * Per-register reads and the MBAP / PDU framing stay plain TypeScript (src/server/index.ts).
 */
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as SchemaIssue from 'effect/SchemaIssue';
import { NA, TABLES } from './codec.ts';
import type { Table } from './codec.ts';

/* what the decode functions below return */
export type Decoded<A> = { ok: true; value: A } | { ok: false; error: string };
const formatter = SchemaIssue.makeFormatterStandardSchemaV1();

/* the messages of a failed decode, in schema order; [] when it decoded */
function messages<A>(r: Result.Result<A, Schema.SchemaError>): string[] {
  if (Result.isSuccess(r)) { return []; }
  return [...new Set(formatter(r.failure.issue).issues.map(i => i.message))];
}

const msg = (message: string) => ({ message });
const ALL = { errors: 'all', onExcessProperty: 'ignore' } as const;
/* a value the old checks coerced with +x: pred sees Number(x) (Number and unary + agree on everything JSON holds) */
const coerced = (pred: (n: number) => boolean, message: string) => Schema.Unknown.check(Schema.makeFilter(x => pred(Number(x)), msg(message)));
/* an optional key whose value, when present and not undefined, must pass s */
const optional = <S extends Schema.Top>(s: S, message: string) => Schema.optionalKey(Schema.Union([Schema.Undefined, s]).annotate(msg(message)));


/* ── env ── */

const isPort = (s: string) => s === '' || (/^\d+$/.test(s) && +s <= 65535);
const Env = Schema.Struct({
  PROTOCOL_PORT: Schema.optionalKey(Schema.String.check(Schema.makeFilter(isPort, msg('PROTOCOL_PORT must be a TCP port 0-65535')))),
  ADVERTISE_PORT: Schema.optionalKey(Schema.String.check(Schema.makeFilter(isPort, msg('ADVERTISE_PORT must be a TCP port 0-65535')))),
  ADVERTISE_HOST: Schema.optionalKey(Schema.String.check(Schema.makeFilter(s => !/[\s/]/.test(s), msg('ADVERTISE_HOST must be a host name or address'))))
});
const decodeEnvResult = Schema.decodeUnknownResult(Env, ALL);
const ENV_KEYS = ['PROTOCOL_PORT', 'ADVERTISE_PORT', 'ADVERTISE_HOST'] as const;

export interface EnergyEnv {
  /* the Modbus TCP port to listen on (default 502) */
  protocolPort: number;
  /* the Device page endpoint: tcp://<advertiseHost>:<endpointPort> */
  advertiseHost: string;
  /* ADVERTISE_PORT, else PROTOCOL_PORT as given, else 502 */
  endpointPort: string;
}

/* one device's environment → port and endpoint (defaults 502, localhost); throws on a bad value */
export function decodeEnv(env: Readonly<Record<string, string | undefined>>): EnergyEnv {
  const given: Record<string, string> = {};
  for (const k of ENV_KEYS) { const v = env[k]; if (v !== undefined) { given[k] = v; } }
  const r = decodeEnvResult(given);
  if (Result.isFailure(r)) { throw new Error(messages(r).join('; ')); }
  const e = r.success;
  return { protocolPort: +(e.PROTOCOL_PORT || 502), advertiseHost: e.ADVERTISE_HOST || 'localhost', endpointPort: e.ADVERTISE_PORT || e.PROTOCOL_PORT || '502' };
}

/* ── settings ── */

const isUnitId = (n: number) => Number.isInteger(n) && n >= 1 && n <= 247;
const UnitId = coerced(isUnitId, 'unit must be 1..247');
const decodeUnitIdResult = Schema.decodeUnknownResult(UnitId);

/* one entry of settings.units (its unit id checked first, on its own) */
const literals = <const L extends readonly [string, ...string[]]>(list: L, message: string) => optional(Schema.Literals(list).annotate(msg(message)), message);
const UnitOptions = Schema.Struct({
  wordOrder: literals(['highFirst', 'lowFirst'], 'wordOrder must be highFirst or lowFirst'),
  unmapped: literals(['zero', 'ffff', 'exception'], 'unmapped must be zero, ffff or exception'),
  partialWrite: literals(['merge', 'exception'], 'partialWrite must be merge or exception')
});
const decodeUnitOptionsResult = Schema.decodeUnknownResult(UnitOptions, ALL);
const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null;

/* settings.units: a non-empty array; then per entry, in order: its unit id (1..247, else nothing more about it), duplicates, options */
const Units = Schema.Unknown
  .check(Schema.makeFilter(u => Array.isArray(u) && u.length > 0, msg('units must be a non-empty array'), true))
  .check(Schema.makeFilter((units: unknown) => {
    const errs: string[] = [];
    const seen = new Set<number>();
    for (const [i, u] of (units as unknown[]).entries()) {
      const unit = isRecord(u) ? u['unit'] : undefined;
      if (Result.isFailure(decodeUnitIdResult(unit))) { errs.push(`units[${i}].unit must be 1..247`); continue; }
      if (seen.has(Number(unit))) { errs.push(`units: duplicate unit ${String(unit)}`); }
      seen.add(Number(unit));
      for (const m of messages(decodeUnitOptionsResult(u))) { errs.push(`units[${i}].${m}`); }
    }
    return errs;
  }));

const oneOf = <const L extends readonly [string, ...string[]]>(key: string, list: L) => literals(list, `${key} must be one of ${list.join(', ')}`);
const positive = (k: string) => optional(coerced(n => n > 0, `${k} must be > 0`), `${k} must be > 0`);
const SettingsChecks = Schema.Struct({
  mode: oneOf('mode', ['gateway', 'device']),
  missingUnit: oneOf('missingUnit', ['exception0B', 'exception0A', 'silent']),
  unitIdPolicy: oneOf('unitIdPolicy', ['any', 'strict']),
  connectionLimit: oneOf('connectionLimit', ['refuse', 'closeOldest']),
  serialBaud: positive('serialBaud'),
  serialTimeoutMs: positive('serialTimeoutMs'),
  maxConnections: positive('maxConnections'),
  units: Schema.optionalKey(Schema.Union([Schema.Undefined, Units]))
});
const decodeSettingsResult = Schema.decodeUnknownResult(SettingsChecks, ALL);

/* the settings errors, [] when valid */
export function settingsErrors(s: unknown): string[] { return messages(decodeSettingsResult(s)); }

/* ── tag addresses ── */

const TABLE_MSG = 'table must be one of ' + TABLES.join(', ') + ', internal';
const FORMAT_LIST = [...(Object.keys(NA) as Array<keyof typeof NA>), 'string'] as const;
const decodeTableResult = Schema.decodeUnknownResult(Schema.Literals([...TABLES, 'internal']).annotate(msg(TABLE_MSG)));
const decodeWireAddressResult = Schema.decodeUnknownResult(coerced(n => Number.isInteger(n) && n >= 0 && n <= 65535, 'address must be 0..65535 (0-based wire address)'));
const decodeFormatResult = Schema.decodeUnknownResult(Schema.Literals(FORMAT_LIST).annotate(msg('format must be one of ' + FORMAT_LIST.join(', '))));

export interface AddressCheck {
  errors: string[];
  /* where a register / bit tag sits, when its shape is valid; null for internal tags and when a check above failed */
  wire: { unit: number; table: Table; address: number; bit: boolean } | null;
}

/*
 * The shape of a tag address, in the old order: unit (reported, then carries on), table (internal: done),
 * address, then the format (registers only; fmt is the tag's effective format). Each failure after unit ends the check.
 */
export function checkAddress(a: Record<string, unknown>, fmt: () => string): AddressCheck {
  const errors = messages(decodeUnitIdResult(a['unit']));
  const unit = Number(a['unit']);
  const table = decodeTableResult(a['table']);
  if (Result.isFailure(table)) { return { errors: [...errors, ...messages(table)], wire: null }; }
  if (table.success === 'internal') { return { errors, wire: null }; }
  const address = decodeWireAddressResult(a['address']);
  if (Result.isFailure(address)) { return { errors: [...errors, ...messages(address)], wire: null }; }
  const bit = table.success === 'coil' || table.success === 'discreteInput';
  if (!bit) {
    const f = decodeFormatResult(fmt());
    if (Result.isFailure(f)) { return { errors: [...errors, ...messages(f)], wire: null }; }
  }
  return { errors, wire: { unit, table: table.success, address: Number(a['address']), bit } };
}

/* ── write values ── */

/* FC5 Write Single Coil: FF00 = on, 0000 = off */
const decodeCoilResult = Schema.decodeUnknownResult(Schema.Literals([0xFF00, 0]).annotate(msg('coil value must be FF00 or 0000')));
export function decodeCoil(v: number): Decoded<boolean> {
  const r = decodeCoilResult(v);
  return Result.isSuccess(r) ? { ok: true, value: r.success === 0xFF00 } : { ok: false, error: messages(r)[0] ?? 'invalid' };
}

/* what a register write decodes to must be a finite number (or a string tag's text); NaN / ±Inf are refused with 03 */
const decodeWrittenResult = Schema.decodeUnknownResult(Schema.Union([Schema.String, Schema.Finite]));
export function isWritableValue(v: number | string): boolean { return Result.isSuccess(decodeWrittenResult(v)); }
