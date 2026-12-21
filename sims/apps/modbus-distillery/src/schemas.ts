/*
 * schemas.ts — Effect Schemas for everything that comes in from outside the process:
 *
 *   env              PROTOCOL_PORT, ADVERTISE_HOST, ADVERTISE_PORT (read once at start)
 *   settings         validateSettings (the SDK calls it on every settings change, import and preset load)
 *   tag addresses    the address block's own fields: table, address, wordOrder, scale (map.ts validateAddress adds the
 *                    checks that need the tag's data type and the other tags)
 *   FC 05 value      the coil value of a Write Single Coil request (FF00 / 0000)
 *
 * Each rule carries the message the simulator reports for it, word for word as before (the UI and tests show them).
 * Per-register reads and the PDU framing stay plain TypeScript (hot path). Only this file imports effect: callers get
 * string lists, plain values or a Decoded result.
 */
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as SchemaIssue from 'effect/SchemaIssue';

/* what the decode functions below return */
export type Decoded<A> = { ok: true; value: A } | { ok: false; error: string };
const formatter = SchemaIssue.makeFormatterStandardSchemaV1();

/* the messages of a failed decode, in schema order; [] when it decoded */
function messages<A>(r: Result.Result<A, Schema.SchemaError>): string[] {
  if (Result.isSuccess(r)) { return []; }
  return [...new Set(formatter(r.failure.issue).issues.map(i => i.message))];
}

const msg = (message: string) => ({ message });
/* any value, checked as the old code did (+x and includes): pred sees the raw value */
const rule = (pred: (x: unknown) => boolean, message: string) => Schema.Unknown.check(Schema.makeFilter(pred, msg(message)));
const oneOf = (values: readonly string[], message: string) => rule(x => values.includes(x as string), message);
const int = (x: unknown) => Number.isInteger(Number(x));

/* ── env ── */

const isPort = (s: string) => s === '' || (/^\d+$/.test(s) && +s <= 65535);
const Env = Schema.Struct({
  PROTOCOL_PORT: Schema.optionalKey(Schema.String.check(Schema.makeFilter(isPort, msg('PROTOCOL_PORT must be a TCP port 0-65535')))),
  ADVERTISE_HOST: Schema.optionalKey(Schema.String.check(Schema.makeFilter(s => !/[\s/]/.test(s), msg('ADVERTISE_HOST must be a host name or address')))),
  ADVERTISE_PORT: Schema.optionalKey(Schema.String.check(Schema.makeFilter(isPort, msg('ADVERTISE_PORT must be a TCP port 0-65535'))))
});
const decodeEnvResult = Schema.decodeUnknownResult(Env, { errors: 'all', onExcessProperty: 'ignore' });
const ENV_KEYS = ['PROTOCOL_PORT', 'ADVERTISE_HOST', 'ADVERTISE_PORT'] as const;

export interface DistilleryEnv {
  protocolPort: number;
  advertiseHost: string;
  /* what the Device page shows (default: the protocol port) */
  advertisePort: string | number;
}

/* the protocol's environment (defaults: port 502, host localhost); throws on a bad value */
export function decodeEnv(env: Record<string, string | undefined>): DistilleryEnv {
  const given: Record<string, string> = {};
  for (const k of ENV_KEYS) { const v = env[k]; if (v !== undefined) { given[k] = v; } }
  const r = decodeEnvResult(given);
  if (Result.isFailure(r)) { throw new Error(messages(r).join('; ')); }
  const e = r.success;
  const protocolPort = +(e.PROTOCOL_PORT || 502);
  return { protocolPort, advertiseHost: e.ADVERTISE_HOST || 'localhost', advertisePort: e.ADVERTISE_PORT || protocolPort };
}

/* ── settings ── */

export const SETTINGS_DEFAULTS = {
  /* protocol */
  wordOrder: 'lowFirst', unitIdPolicy: 'any', unitId: 1, maxConnections: 8, idleTimeoutS: 0, unmapped: 'range', partialWrite: 'merge',
  /* process */
  fermenterCapacityL: 60000, beerWellCapacityL: 80000, doublerChargeL: 4000, doublerWaterL: 1500,
  barrelGal: 53, angelsSharePctYr: 4, initialBarrels: 38000, dumpBarrelsPerDay: 60, bottlingMtbfMin: 45, autoFaults: true, utcOffsetH: -5
};

export type WordOrder = 'lowFirst' | 'highFirst';
export interface Settings {
  wordOrder: WordOrder;
  unitIdPolicy: 'any' | 'strict';
  unitId: number;
  maxConnections: number;
  idleTimeoutS: number;
  unmapped: 'range' | 'zero' | 'exception';
  partialWrite: 'merge' | 'exception';
  fermenterCapacityL: number;
  beerWellCapacityL: number;
  doublerChargeL: number;
  doublerWaterL: number;
  barrelGal: number;
  angelsSharePctYr: number;
  initialBarrels: number;
  dumpBarrelsPerDay: number;
  bottlingMtbfMin: number;
  autoFaults: boolean;
  utcOffsetH: number;
}

const CAPACITY = 'fermenterCapacityL must be > 0 and beerWellCapacityL >= 20000';
/* checked on the settings merged over the defaults (as before: an absent key is its default) */
const SettingsChecks = Schema.Struct({
  wordOrder: oneOf(['lowFirst', 'highFirst'], 'wordOrder must be lowFirst or highFirst'),
  unitIdPolicy: oneOf(['any', 'strict'], 'unitIdPolicy must be any or strict'),
  unitId: rule(x => int(x) && Number(x) >= 0 && Number(x) <= 255, 'unitId must be 0..255'),
  unmapped: oneOf(['range', 'zero', 'exception'], 'unmapped must be range, zero or exception'),
  partialWrite: oneOf(['merge', 'exception'], 'partialWrite must be merge or exception'),
  maxConnections: rule(x => int(x) && Number(x) >= 1 && Number(x) <= 64, 'maxConnections must be 1..64'),
  idleTimeoutS: rule(x => Number(x) >= 0, 'idleTimeoutS must be >= 0'),
  angelsSharePctYr: rule(x => Number(x) >= 0 && Number(x) <= 15, 'angelsSharePctYr must be 0..15'),
  dumpBarrelsPerDay: rule(x => x === undefined || (int(x) && Number(x) >= 0 && Number(x) <= 2000), 'dumpBarrelsPerDay must be an integer 0..2000'),
  bottlingMtbfMin: rule(x => Number(x) > 0, 'bottlingMtbfMin must be > 0'),
  doublerChargeL: rule(x => Number(x) >= 500 && Number(x) <= 20000, 'doublerChargeL must be 500..20000'),
  doublerWaterL: rule(x => Number(x) >= 0, 'doublerWaterL must be >= 0'),
  fermenterCapacityL: rule(x => Number(x) > 0, CAPACITY),
  beerWellCapacityL: rule(x => Number(x) >= 20000, CAPACITY),
  barrelGal: rule(x => Number(x) >= 5 && Number(x) <= 65, 'barrelGal must be 5..65'),
  initialBarrels: rule(x => int(x) && Number(x) >= 0, 'initialBarrels must be an integer >= 0'),
  utcOffsetH: rule(x => Number(x) >= -12 && Number(x) <= 14, 'utcOffsetH must be -12..14')
});
const decodeSettingsResult = Schema.decodeUnknownResult(SettingsChecks, { errors: 'all', onExcessProperty: 'ignore' });

const merged = (raw: unknown): Record<string, unknown> =>
  ({ ...SETTINGS_DEFAULTS, ...(raw !== null && typeof raw === 'object' ? raw as Record<string, unknown> : {}) });

/* the settings errors, [] when valid */
export function settingsErrors(raw: unknown): string[] { return messages(decodeSettingsResult(merged(raw))); }

/* the live settings: the defaults with the saved ones over them, numbers as numbers */
export function settingsOf(raw: unknown): Settings {
  const v = merged(raw);
  const n = (k: keyof typeof SETTINGS_DEFAULTS & keyof Settings): number => Number(v[k]);
  const s = <T extends string>(k: keyof Settings, d: T): T => (typeof v[k] === 'string' ? v[k] as T : d);
  return {
    wordOrder: s('wordOrder', 'lowFirst' as WordOrder), unitIdPolicy: s('unitIdPolicy', 'any' as Settings['unitIdPolicy']),
    unitId: n('unitId'), maxConnections: n('maxConnections'), idleTimeoutS: n('idleTimeoutS'),
    unmapped: s('unmapped', 'range' as Settings['unmapped']), partialWrite: s('partialWrite', 'merge' as Settings['partialWrite']),
    fermenterCapacityL: n('fermenterCapacityL'), beerWellCapacityL: n('beerWellCapacityL'), doublerChargeL: n('doublerChargeL'),
    doublerWaterL: n('doublerWaterL'), barrelGal: n('barrelGal'), angelsSharePctYr: n('angelsSharePctYr'), initialBarrels: n('initialBarrels'),
    dumpBarrelsPerDay: v['dumpBarrelsPerDay'] === undefined || v['dumpBarrelsPerDay'] === null ? 60 : Number(v['dumpBarrelsPerDay']),
    bottlingMtbfMin: n('bottlingMtbfMin'), autoFaults: !!v['autoFaults'], utcOffsetH: n('utcOffsetH')
  };
}

/* ── tag addresses ── */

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
const decodeScaleResult = Schema.decodeUnknownResult(Scale, { errors: 'all', onExcessProperty: 'ignore' });
/* register tables: scale, when given, is > 0 */
export function scaleErrors(a: unknown): string[] { return messages(decodeScaleResult(a ?? {})); }

const WordOrderField = Schema.Struct({
  wordOrder: Schema.optionalKey(rule(x => x === undefined || ['', 'lowFirst', 'highFirst'].includes(x as string), 'wordOrder must be empty (use the setting), lowFirst or highFirst'))
});
const decodeWordOrderResult = Schema.decodeUnknownResult(WordOrderField, { errors: 'all', onExcessProperty: 'ignore' });
export function wordOrderErrors(a: unknown): string[] { return messages(decodeWordOrderResult(a ?? {})); }

/* ── FC 05 Write Single Coil: the value field ── */

const CoilValue = Schema.Union([Schema.Literal(0xFF00), Schema.Literal(0)]).annotate(msg('coil value must be FF00 or 0000'));
const decodeCoilValueResult = Schema.decodeUnknownResult(CoilValue);
/* FF00 → ON, 0000 → OFF, anything else an error (exception 03) */
export function decodeCoilValue(v: number): Decoded<boolean> {
  const r = decodeCoilValueResult(v);
  return Result.isSuccess(r) ? { ok: true, value: r.success === 0xFF00 } : { ok: false, error: messages(r)[0] ?? 'coil value must be FF00 or 0000' };
}
