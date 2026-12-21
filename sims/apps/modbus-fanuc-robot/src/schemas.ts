/*
 * schemas.ts — Effect Schemas for everything that comes in from outside the process:
 *
 *   env              PROTOCOL_PORT, ADVERTISE_HOST, ADVERTISE_PORT (read once at start)
 *   settings         validateSettings (the SDK calls it on every settings change, import and preset load),
 *                    including the $SNPX_ASG table and doutMap
 *   tag addresses    validateAddress  (the SDK calls it for every tag)
 *   write requests   the FC 05 coil value and the FC 15 / 16 quantity and byte count a client sends
 *
 * Each rule carries the message the simulator reported before (word for word: the UI and the tests show them).
 * Per-register reads and the word encodings stay plain TypeScript (map.ts, fanuc.ts). Only this file imports
 * effect: callers get string lists or a plain Decoded result.
 */
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as SchemaIssue from 'effect/SchemaIssue';
import { FORMATS, LIMITS } from './fanuc.ts';

/* what the decode functions below return */
export type Decoded<A> = { ok: true; value: A } | { ok: false; error: string };
const ok = <A>(value: A): Decoded<A> => ({ ok: true, value });
const no = <A>(error: string): Decoded<A> => ({ ok: false, error });
const formatter = SchemaIssue.makeFormatterStandardSchemaV1();

/* the messages of a failed decode, in schema order (duplicates kept, as the old checks reported them); [] when it decoded */
function messages<A>(r: Result.Result<A, Schema.SchemaError>): string[] {
  if (Result.isSuccess(r)) { return []; }
  return formatter(r.failure.issue).issues.map(i => i.message);
}

const msg = (message: string) => ({ message });
const field = (o: unknown, k: string): unknown => (o !== null && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined);
/* a value the old checks coerced with +x: pred sees Number(x); absent passes (the default applies) */
const coerced = (pred: (n: number) => boolean, message: string) =>
  Schema.optionalKey(Schema.Unknown.check(Schema.makeFilter(x => x === undefined || pred(Number(x)), msg(message))));
/* one of a fixed list of strings; absent passes */
const oneOf = (values: readonly string[], message: string) =>
  Schema.optionalKey(Schema.Unknown.check(Schema.makeFilter(x => x === undefined || (typeof x === 'string' && values.includes(x)), msg(message))));

/* ── env ── */

const isPort = (s: string) => s === '' || (/^\d+$/.test(s) && +s <= 65535);
const Env = Schema.Struct({
  PROTOCOL_PORT: Schema.optionalKey(Schema.String.check(Schema.makeFilter(isPort, msg('PROTOCOL_PORT must be a TCP port 0-65535')))),
  ADVERTISE_PORT: Schema.optionalKey(Schema.String.check(Schema.makeFilter(isPort, msg('ADVERTISE_PORT must be a TCP port 0-65535')))),
  ADVERTISE_HOST: Schema.optionalKey(Schema.String.check(Schema.makeFilter(s => !/[\s/]/.test(s), msg('ADVERTISE_HOST must be a host name or address'))))
});
const decodeEnvResult = Schema.decodeUnknownResult(Env, { errors: 'all', onExcessProperty: 'ignore' });
const ENV_KEYS = ['PROTOCOL_PORT', 'ADVERTISE_PORT', 'ADVERTISE_HOST'] as const;

export interface RobotEnv {
  protocolPort: number;
  advertiseHost: string;
  /* the port shown in the UI endpoint (default: the protocol port) */
  advertisePort: string;
}

/* the protocol's environment (defaults: port 502, host localhost); throws on a bad value */
export function decodeEnv(env: Record<string, string | undefined>): RobotEnv {
  const given: Record<string, string> = {};
  for (const k of ENV_KEYS) { const v = env[k]; if (v !== undefined) { given[k] = v; } }
  const r = decodeEnvResult(given);
  if (Result.isFailure(r)) { throw new Error(messages(r).join('; ')); }
  const e = r.success;
  const protocolPort = +(e.PROTOCOL_PORT || 502);
  return { protocolPort, advertiseHost: e.ADVERTISE_HOST || 'localhost', advertisePort: e.ADVERTISE_PORT || String(protocolPort) };
}

/* ── settings ── */

/* one $SNPX_ASG entry: a document (1-based) holding-register address, its size in words, the variable, $MULTIPLY */
export interface SnpxAsgEntry { address: number | string; size: number | string; varName: string; multiply?: number | string }

/* the live settings (the defaults with the saved ones over them, as validateSettings let them through) */
export interface RobotSettings {
  wordOrder: string;
  unitIdPolicy: string;
  unitId: number | string;
  numModbus: number | string;
  idleTimeoutS: number | string;
  unmapped: string;
  partialWrite: string;
  uopSource: string;
  doutMap: Record<string, number | string> | null;
  minPulseMs: number | string;
  snackPulseMs: number | string;
  remote: boolean;
  mode: string;
  tpEnabled: boolean;
  startForContinueOnly: boolean;
  pnsBase: number | string;
  autoRun: boolean;
  cycleTimeS: number | string;
  rejectRate: number | string;
  snpxAsg: SnpxAsgEntry[];
  [k: string]: unknown;
}

export const SETTINGS_DEFAULTS: RobotSettings = {
  wordOrder: 'lowFirst', unitIdPolicy: 'any', unitId: 1, numModbus: 2, idleTimeoutS: 0, unmapped: 'zero', partialWrite: 'merge',
  uopSource: 'flags', doutMap: { 2: 4, 4: 6, 5: 5, 6: 3 }, minPulseMs: 0, snackPulseMs: 300,
  remote: true, mode: 'AUTO', tpEnabled: false, startForContinueOnly: false, pnsBase: 0,
  autoRun: true, cycleTimeS: 8, rejectRate: 0.03, snpxAsg: []
};

/* the saved settings over the defaults (validateSettings has checked them) */
export function settingsOf(s: Record<string, unknown> | null | undefined): RobotSettings {
  return { ...SETTINGS_DEFAULTS, ...(s || {}) } as RobotSettings;
}

const isInt = (n: number) => Number.isInteger(n);

/* doutMap: { UI number 1..18: DO number 1..10000 } (falsy = none) */
const DOUT_MSG = 'doutMap must map UI numbers 1..18 to DO numbers';
const doutMapOk = (x: unknown) => !x || (typeof x === 'object' && !Object.entries(x).some(([k, v]) => !(+k >= 1 && +k <= 18 && Number(v) >= 1 && Number(v) <= 10000)));

/* $SNPX_ASG: every entry inside document addresses 1..16384, with a variable, and no two entries overlapping */
function snpxAsgIssues(list: readonly unknown[]): string[] {
  const e: string[] = [];
  list.forEach((a, i) => {
    const address = Number(field(a, 'address')), size = Number(field(a, 'size'));
    if (!(isInt(address) && address >= 1 && address <= 16384)) { e.push(`snpxAsg[${i}].address must be 1..16384 (document address)`); }
    if (!(isInt(size) && size >= 1 && address + size - 1 <= 16384)) { e.push(`snpxAsg[${i}].size must keep the entry inside 1..16384`); }
    if (!field(a, 'varName')) { e.push(`snpxAsg[${i}].varName is required`); }
  });
  const sorted = [...list].sort((x, y) => Number(field(x, 'address')) - Number(field(y, 'address')));
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1], cur = sorted[i];
    if (Number(field(cur, 'address')) < Number(field(prev, 'address')) + Number(field(prev, 'size'))) {
      e.push(`snpxAsg entries at ${String(field(prev, 'address'))} and ${String(field(cur, 'address'))} overlap`);
    }
  }
  return e;
}
const SNPX_MSG = 'snpxAsg must be an array';
const SnpxAsg = Schema.optionalKey(Schema.Unknown.check(
  Schema.makeFilter(x => x === undefined || Array.isArray(x), msg(SNPX_MSG), true),
  Schema.makeFilter(x => { const e = Array.isArray(x) ? snpxAsgIssues(x) : []; return e.length ? e : true; })
));

const SettingsChecks = Schema.Struct({
  wordOrder: oneOf(['lowFirst', 'highFirst'], 'wordOrder must be lowFirst or highFirst'),
  unitIdPolicy: oneOf(['any', 'strict'], 'unitIdPolicy must be any or strict'),
  unitId: coerced(n => isInt(n) && n >= 0 && n <= 255, 'unitId must be 0..255'),
  numModbus: coerced(n => isInt(n) && n >= 1 && n <= 8, 'numModbus must be 1..8'),
  idleTimeoutS: coerced(n => n >= 0, 'idleTimeoutS must be >= 0'),
  unmapped: oneOf(['zero', 'exception'], 'unmapped must be zero or exception'),
  partialWrite: oneOf(['merge', 'exception'], 'partialWrite must be merge or exception'),
  uopSource: oneOf(['flags', 'dout', 'none'], 'uopSource must be flags, dout or none'),
  doutMap: Schema.optionalKey(Schema.Unknown.check(Schema.makeFilter(doutMapOk, msg(DOUT_MSG)))),
  minPulseMs: coerced(n => n >= 0, 'minPulseMs must be >= 0'),
  mode: oneOf(['AUTO', 'T1', 'T2'], 'mode must be AUTO, T1 or T2'),
  cycleTimeS: coerced(n => n > 0, 'cycleTimeS must be > 0'),
  rejectRate: coerced(n => n >= 0 && n <= 1, 'rejectRate must be 0..1'),
  snpxAsg: SnpxAsg
});
const decodeSettingsResult = Schema.decodeUnknownResult(SettingsChecks, { errors: 'all', onExcessProperty: 'ignore' });

/* the settings errors, [] when valid */
export function settingsErrors(s: unknown): string[] { return messages(decodeSettingsResult(s ?? {})); }

/* ── tag addresses ── */

export const TABLES = ['coil', 'discreteInput', 'inputRegister', 'holdingRegister', 'variable', 'internal'] as const;
export type Table = typeof TABLES[number];
const Tables = Schema.Literals(TABLES).annotate(msg('table must be one of ' + TABLES.join(', ')));
const decodeTable = Schema.decodeUnknownResult(Tables);
const VarName = Schema.Unknown.check(Schema.makeFilter(x => !!x, msg('varName is required for table "variable"')));
const decodeVarName = Schema.decodeUnknownResult(VarName);
const WireAddress = Schema.Unknown.check(Schema.makeFilter(x => isInt(Number(x)) && Number(x) >= 0, msg('address must be an integer >= 0')));
const decodeWireAddress = Schema.decodeUnknownResult(WireAddress);
const Format = Schema.Unknown.check(Schema.makeFilter(x => !x || x === 'string' || (typeof x === 'string' && Object.hasOwn(FORMATS, x)), msg('format must be int16, uint16, int32, uint32, float32 or string')));
const decodeFormat = Schema.decodeUnknownResult(Format);
const StringWords = Schema.Unknown.check(Schema.makeFilter(x => Number(x) > 0, msg('string format needs words > 0')));
const decodeStringWords = Schema.decodeUnknownResult(StringWords);
const Scale = Schema.Unknown.check(Schema.makeFilter(x => x === undefined || Number(x) > 0, msg('scale must be > 0')));
const decodeScale = Schema.decodeUnknownResult(Scale);

/* the parts of a tag validateAddress reads */
export interface AddressedTag { address?: Record<string, unknown> | null | undefined; arrayLength?: number | undefined; dataType: string }

/* the address errors of a tag, [] when valid (the old checks' order, and their early stops) */
export function addressErrors(tag: AddressedTag): string[] {
  const a = tag.address || {};
  const table = decodeTable(a['table']);
  if (Result.isFailure(table)) { return messages(table).slice(0, 1); }
  if (table.success === 'internal') { return []; }
  if (table.success === 'variable') { return messages(decodeVarName(a['varName'])); }
  const n = tag.arrayLength || 1;
  const address = decodeWireAddress(a['address']);
  if (Result.isFailure(address)) { return messages(address); }
  const base = Number(address.success);
  const e: string[] = [];
  if (table.success === 'coil' || table.success === 'discreteInput') {
    if (tag.dataType !== 'bool') { e.push(table.success + ' tags must be bool'); }
    if (base + n - 1 > 65535) { e.push('address range ends beyond 65535'); }
    return e;
  }
  e.push(...messages(decodeFormat(a['format'])));
  const fmt = String(a['format'] || (tag.dataType === 'string' ? 'string' : 'int16'));
  if (fmt === 'string') { e.push(...messages(decodeStringWords(a['words']))); }
  const w = fmt === 'string' ? Number(a['words']) || 1 : FORMATS[fmt] || 1;
  if (base + n * w - 1 > 65535) { e.push('address range ends beyond 65535'); }
  e.push(...messages(decodeScale(a['scale'])));
  return e;
}

/* ── write requests ── */

/* FC 05: the coil value must be FF00 (ON) or 0000 (OFF) */
const CoilValue = Schema.Literals([0xFF00, 0]).annotate(msg('coil value must be FF00 or 0000'));
const decodeCoilValueResult = Schema.decodeUnknownResult(CoilValue);
export function decodeCoilValue(v: number): Decoded<boolean> {
  const r = decodeCoilValueResult(v);
  return Result.isSuccess(r) ? ok(r.success === 0xFF00) : no(messages(r)[0] ?? 'invalid');
}

/* FC 15 / 16: quantity within the spec's limit, byte count matching it, and the PDU holding exactly those bytes */
interface WriteMultiple { qty: number; byteCount: number; pduLength: number }
const BAD_QTY = 'bad quantity / byte count';
const writeMultiple = (maxQty: number, bytesFor: (qty: number) => number) => Schema.Struct({ qty: Schema.Number, byteCount: Schema.Number, pduLength: Schema.Number })
  .check(Schema.makeFilter((w: WriteMultiple) => w.qty >= 1 && w.qty <= maxQty && w.byteCount === bytesFor(w.qty) && w.pduLength === 6 + w.byteCount, msg(BAD_QTY)));
const decodeWriteCoils = Schema.decodeUnknownResult(writeMultiple(LIMITS.writeBits, q => Math.ceil(q / 8)));
const decodeWriteRegisters = Schema.decodeUnknownResult(writeMultiple(LIMITS.writeWords, q => q * 2));
/* the request's quantity, or the exception-03 reason */
export function decodeWriteMultiple(fc: 15 | 16, w: WriteMultiple): Decoded<number> {
  const r = fc === 15 ? decodeWriteCoils(w) : decodeWriteRegisters(w);
  return Result.isSuccess(r) ? ok(r.success.qty) : no(messages(r)[0] ?? BAD_QTY);
}
