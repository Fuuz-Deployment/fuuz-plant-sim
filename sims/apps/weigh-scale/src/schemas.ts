/*
 * schemas.ts: Effect Schemas for everything that comes in from outside the process:
 *
 *   env        SICS_PORT, CONTINUOUS_PORT, SHARED_DATA_PORT, ADVERTISE_HOST (read once at start)
 *   settings   validateSettings (the SDK calls it on every settings change, import and preset load, and the protocol
 *              writes go through it too: a bad value is refused, not stored)
 *   REST       POST /api/scale/load { add | remove | set, unit }, POST /api/scale/tare/preset { value, unit },
 *              PUT /api/scale/settings { target, spill, fineFeed, tolPlus, tolMinus, tolMode, unit, ... },
 *              POST /api/scale/fill { target, container, autoTare, cycles, holdS, fastRate, fineRate }
 *
 * The wire protocols (MT-SICS, shared data, continuous output) are parsed in plain TS: they are the hot path.
 * Each rule carries the message the simulator reports. Only this file imports effect.
 */
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as SchemaIssue from 'effect/SchemaIssue';
import { UNITS } from './units.ts';
import type { Unit } from './units.ts';
import type { FillOptions, ScaleSettings } from './scale.ts';

export type Decoded<A> = { ok: true; value: A } | { ok: false; error: string };
const ok = <A>(value: A): Decoded<A> => ({ ok: true, value });
const no = <A>(error: string): Decoded<A> => ({ ok: false, error });
const formatter = SchemaIssue.makeFormatterStandardSchemaV1();
function messages<A>(r: Result.Result<A, Schema.SchemaError>): string[] {
  if (Result.isSuccess(r)) { return []; }
  return [...new Set(formatter(r.failure.issue).issues.map(i => i.message))];
}
const msg = (message: string) => ({ message });
const numeric = (pred: (n: number) => boolean, message: string) =>
  Schema.Union([Schema.Number, Schema.String]).annotate(msg(message)).check(Schema.makeFilter(x => x !== '' && pred(Number(x)), msg(message)));
const optionalNumeric = (pred: (n: number) => boolean, message: string) =>
  Schema.optionalKey(Schema.Union([Schema.Undefined, Schema.Null, numeric(pred, message)]).annotate(msg(message)));
const optionalBool = (message: string) => Schema.optionalKey(Schema.Union([Schema.Undefined, Schema.Null, Schema.Boolean]).annotate(msg(message)));
const optionalOneOf = (values: readonly string[], message: string) =>
  Schema.optionalKey(Schema.Union([Schema.Undefined, Schema.Null, Schema.String.check(Schema.makeFilter(s => values.includes(s), msg(message)))]).annotate(msg(message)));
const fin = (n: number) => Number.isFinite(n);
const UNIT_MSG = `must be one of ${UNITS.join(', ')}`;

/* ── env ── */
const portRule = (name: string) => Schema.optionalKey(Schema.String.check(Schema.makeFilter(s => s === '' || (/^\d+$/.test(s) && +s <= 65535), msg(`${name} must be a TCP port 0-65535`))));
const Env = Schema.Struct({
  SICS_PORT: portRule('SICS_PORT'),
  CONTINUOUS_PORT: portRule('CONTINUOUS_PORT'),
  SHARED_DATA_PORT: portRule('SHARED_DATA_PORT'),
  ADVERTISE_HOST: Schema.optionalKey(Schema.String.check(Schema.makeFilter(s => !/[\s/]/.test(s), msg('ADVERTISE_HOST must be a host name or address'))))
});
const decodeEnvResult = Schema.decodeUnknownResult(Env, { errors: 'all', onExcessProperty: 'ignore' });
export interface ScaleEnv { sicsPort: number; continuousPort: number; sharedDataPort: number; advertiseHost: string }
export const PORT_DEFAULTS = { sicsPort: 4001, continuousPort: 4002, sharedDataPort: 1701 };

export function decodeEnv(env: Record<string, string | undefined>): ScaleEnv {
  const raw: Record<string, string> = {};
  for (const k of ['SICS_PORT', 'CONTINUOUS_PORT', 'SHARED_DATA_PORT', 'ADVERTISE_HOST']) { const v = env[k]; if (v !== undefined) { raw[k] = v; } }
  const r = decodeEnvResult(raw);
  if (Result.isFailure(r)) { throw new Error(messages(r).join('; ')); }
  const s = r.success;
  const port = (v: string | undefined, d: number) => (v === undefined || v === '' ? d : +v);
  return {
    sicsPort: port(s.SICS_PORT, PORT_DEFAULTS.sicsPort), continuousPort: port(s.CONTINUOUS_PORT, PORT_DEFAULTS.continuousPort),
    sharedDataPort: port(s.SHARED_DATA_PORT, PORT_DEFAULTS.sharedDataPort), advertiseHost: s.ADVERTISE_HOST || 'localhost'
  };
}

/* ── settings ── */
const pos = (n: number) => fin(n) && n > 0;
const nonNeg = (n: number) => fin(n) && n >= 0;
const SettingsChecks = Schema.Struct({
  capacityKg: optionalNumeric(n => pos(n) && n <= 100000, 'capacityKg must be a weight in kg > 0 (at most 100000)'),
  incrementKg: optionalNumeric(n => pos(n) && n <= 100, 'incrementKg must be a weight in kg > 0 (the display increment d)'),
  unit: optionalOneOf(UNITS, `unit ${UNIT_MSG}`),
  hostUnit: optionalOneOf(UNITS, `hostUnit ${UNIT_MSG}`),
  customName: Schema.optionalKey(Schema.Union([Schema.Undefined, Schema.Null, Schema.String.check(Schema.makeFilter(s => /^[A-Za-z][A-Za-z0-9]{0,5}$/.test(s) && !(UNITS as readonly string[]).includes(s), msg('customName must be 1-6 letters and digits, starting with a letter, and not a built-in unit')))]).annotate(msg('customName must be 1-6 letters and digits, starting with a letter, and not a built-in unit'))),
  customMode: optionalOneOf(['pieces', 'factor'], 'customMode must be pieces or factor'),
  customPieceWeightKg: optionalNumeric(pos, 'customPieceWeightKg must be a weight in kg > 0'),
  customFactor: optionalNumeric(pos, 'customFactor must be a number > 0 (custom units per kg)'),
  targetKg: optionalNumeric(nonNeg, 'targetKg must be a weight in kg >= 0 (0 = no target)'),
  spillKg: optionalNumeric(nonNeg, 'spillKg must be a weight in kg >= 0'),
  fineFeedKg: optionalNumeric(nonNeg, 'fineFeedKg must be a weight in kg >= 0'),
  tolPlus: optionalNumeric(nonNeg, 'tolPlus must be a number >= 0 (kg, or % of the target)'),
  tolMinus: optionalNumeric(nonNeg, 'tolMinus must be a number >= 0 (kg, or % of the target)'),
  tolMode: optionalOneOf(['weight', 'percent'], 'tolMode must be weight or percent'),
  latchMode: optionalBool('latchMode must be true or false'),
  motionBandD: optionalNumeric(n => fin(n) && n >= 0.1 && n <= 99, 'motionBandD must be 0.1 to 99 increments'),
  motionPeriodS: optionalNumeric(n => fin(n) && n >= 0.1 && n <= 10, 'motionPeriodS must be 0.1 to 10 s'),
  settleTimeS: optionalNumeric(n => fin(n) && n >= 0.05 && n <= 30, 'settleTimeS must be 0.05 to 30 s'),
  zeroRangePct: optionalNumeric(n => fin(n) && n >= 0 && n <= 100, 'zeroRangePct must be 0 to 100 (% of capacity)'),
  powerUpZero: optionalBool('powerUpZero must be true or false'),
  overloadD: optionalNumeric(nonNeg, 'overloadD must be a number of increments >= 0'),
  underloadD: optionalNumeric(nonNeg, 'underloadD must be a number of increments >= 0'),
  noiseD: optionalNumeric(n => fin(n) && n >= 0 && n <= 10, 'noiseD must be 0 to 10 increments'),
  fastRateKgS: optionalNumeric(pos, 'fastRateKgS must be kg/s > 0'),
  fineRateKgS: optionalNumeric(pos, 'fineRateKgS must be kg/s > 0'),
  containerKg: optionalNumeric(nonNeg, 'containerKg must be a weight in kg >= 0'),
  holdS: optionalNumeric(n => fin(n) && n >= 0 && n <= 3600, 'holdS must be 0 to 3600 s'),
  spillVariation: optionalNumeric(n => fin(n) && n >= 0 && n <= 1, 'spillVariation must be 0 to 1 (a fraction of the spill)'),
  continuousHz: optionalNumeric(n => fin(n) && n >= 0.2 && n <= 50, 'continuousHz must be 0.2 to 50 frames a second'),
  continuousChecksum: optionalBool('continuousChecksum must be true or false'),
  expandX10: optionalBool('expandX10 must be true or false'),
  sirHz: optionalNumeric(n => fin(n) && n >= 0.2 && n <= 50, 'sirHz must be 0.2 to 50 answers a second'),
  sharedUser: Schema.optionalKey(Schema.Union([Schema.Undefined, Schema.Null, Schema.String.check(Schema.makeFilter(s => !/\s|~/.test(s), msg('sharedUser has no spaces or ~')))]).annotate(msg('sharedUser has no spaces or ~'))),
  sharedPass: Schema.optionalKey(Schema.Union([Schema.Undefined, Schema.Null, Schema.String.check(Schema.makeFilter(s => !/\s|~/.test(s), msg('sharedPass has no spaces or ~')))]).annotate(msg('sharedPass has no spaces or ~')))
});
const decodeSettingsResult = Schema.decodeUnknownResult(SettingsChecks, { errors: 'all', onExcessProperty: 'ignore' });

/* the settings errors, [] when valid; also the cross-field rules a single key can't see */
export function settingsErrors(s: unknown): string[] {
  const errs = messages(decodeSettingsResult(s ?? {}));
  if (errs.length) { return errs; }
  const v = (s ?? {}) as Partial<Record<keyof ScaleSettings, unknown>>;
  const n = (k: keyof ScaleSettings) => (v[k] === undefined || v[k] === null ? undefined : Number(v[k]));
  const cap = n('capacityKg'), inc = n('incrementKg'), target = n('targetKg');
  if (cap !== undefined && inc !== undefined && cap / inc > 1000000) { errs.push('capacityKg / incrementKg must be at most 1000000 divisions'); }
  if (cap !== undefined && target !== undefined && target > cap) { errs.push('targetKg must be within the capacity'); }
  return errs;
}

/* the settings as numbers and flags (a form may send numbers as strings) */
export function normalizeSettings(raw: Record<string, unknown>, defaults: ScaleSettings): ScaleSettings {
  const out = { ...defaults } as Record<string, unknown>;
  for (const [k, d] of Object.entries(defaults)) {
    const x = raw[k];
    if (x === undefined || x === null || x === '') { continue; }
    out[k] = typeof d === 'number' ? Number(x) : x;
  }
  return out as unknown as ScaleSettings;
}

/* ── REST bodies ── */
const unitField = Schema.optionalKey(Schema.String.check(Schema.makeFilter(s => (UNITS as readonly string[]).includes(s), msg(`unit ${UNIT_MSG}`))));
const numberField = (name: string) => Schema.optionalKey(Schema.Union([Schema.Number, Schema.String]).check(Schema.makeFilter(x => x !== '' && fin(Number(x)), msg(`${name} must be a number`))));
const boolField = (name: string) => Schema.optionalKey(Schema.Boolean.annotate(msg(`${name} must be true or false`)));

const LoadBody = Schema.Struct({ add: numberField('add'), remove: numberField('remove'), set: numberField('set'), unit: unitField });
const decodeLoadResult = Schema.decodeUnknownResult(LoadBody, { errors: 'all', onExcessProperty: 'ignore' });
export type LoadChange = { op: 'add' | 'remove' | 'set'; value: number; unit: Unit | null };
export function decodeLoadBody(body: unknown): Decoded<LoadChange> {
  const r = decodeLoadResult(body ?? {});
  if (Result.isFailure(r)) { return no(messages(r).join('; ')); }
  const b = r.success;
  const ops = (['add', 'remove', 'set'] as const).filter(k => b[k] !== undefined);
  if (ops.length !== 1) { return no('give exactly one of add, remove or set (a weight, in unit or the display unit)'); }
  const op = ops[0]!, value = Number(b[op]);
  if (value < 0) { return no(`${op} must be >= 0`); }
  return ok({ op, value, unit: (b.unit as Unit | undefined) ?? null });
}

const PresetBody = Schema.Struct({ value: Schema.Union([Schema.Number, Schema.String]).check(Schema.makeFilter(x => x !== '' && fin(Number(x)), msg('value must be a number'))).annotateKey({ messageMissingKey: 'value is required' }), unit: unitField });
const decodePresetResult = Schema.decodeUnknownResult(PresetBody, { errors: 'all', onExcessProperty: 'ignore' });
export function decodePresetBody(body: unknown): Decoded<{ value: number; unit: Unit | null }> {
  const r = decodePresetResult(body ?? {});
  if (Result.isFailure(r)) { return no(messages(r).join('; ')); }
  return ok({ value: Number(r.success.value), unit: (r.success.unit as Unit | undefined) ?? null });
}

/* PUT /api/scale/settings: the values a host (Fuuz) writes, weights in `unit` of the body or the display unit */
const WriteBody = Schema.Struct({
  target: numberField('target'), spill: numberField('spill'), fineFeed: numberField('fineFeed'),
  tolPlus: numberField('tolPlus'), tolMinus: numberField('tolMinus'),
  tolMode: Schema.optionalKey(Schema.String.check(Schema.makeFilter(s => s === 'weight' || s === 'percent', msg('tolMode must be weight or percent')))),
  unit: unitField, weightUnit: unitField, latchMode: boolField('latchMode'),
  motionBand: numberField('motionBand'), motionPeriod: numberField('motionPeriod'), settleTime: numberField('settleTime')
});
const decodeWriteResult = Schema.decodeUnknownResult(WriteBody, { errors: 'all', onExcessProperty: 'ignore' });
export interface WriteRequest {
  target?: number; spill?: number; fineFeed?: number; tolPlus?: number; tolMinus?: number; tolMode?: 'weight' | 'percent';
  unit?: Unit; weightUnit?: Unit; latchMode?: boolean; motionBand?: number; motionPeriod?: number; settleTime?: number
}
export function decodeWriteBody(body: unknown): Decoded<WriteRequest> {
  const r = decodeWriteResult(body ?? {});
  if (Result.isFailure(r)) { return no(messages(r).join('; ')); }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r.success)) { if (v !== undefined) { out[k] = ['tolMode', 'unit', 'weightUnit', 'latchMode'].includes(k) ? v : Number(v); } }
  if (!Object.keys(out).length) { return no('nothing to write: give target, spill, fineFeed, tolPlus, tolMinus, tolMode, unit, latchMode, motionBand, motionPeriod or settleTime'); }
  return ok(out as WriteRequest);
}

const FillBody = Schema.Struct({
  target: numberField('target'), unit: unitField, container: boolField('container'), autoTare: boolField('autoTare'),
  cycles: numberField('cycles'), holdS: numberField('holdS'), fastRate: numberField('fastRate'), fineRate: numberField('fineRate')
});
const decodeFillResult = Schema.decodeUnknownResult(FillBody, { errors: 'all', onExcessProperty: 'ignore' });
export function decodeFillBody(body: unknown, toKg: (v: number, u: Unit | undefined) => number): Decoded<FillOptions> {
  const r = decodeFillResult(body ?? {});
  if (Result.isFailure(r)) { return no(messages(r).join('; ')); }
  const b = r.success, o: FillOptions = {};
  const u = b.unit as Unit | undefined;
  if (b.target !== undefined) { o.targetKg = toKg(Number(b.target), u); }
  if (b.container !== undefined) { o.container = b.container; }
  if (b.autoTare !== undefined) { o.autoTare = b.autoTare; }
  if (b.cycles !== undefined) { if (!(Number(b.cycles) >= 0)) { return no('cycles must be >= 0 (0 = until stopped)'); } o.cycles = Number(b.cycles); }
  if (b.holdS !== undefined) { o.holdS = Math.max(0, Number(b.holdS)); }
  if (b.fastRate !== undefined) { if (!(Number(b.fastRate) > 0)) { return no('fastRate must be kg/s > 0'); } o.fastRateKgS = Number(b.fastRate); }
  if (b.fineRate !== undefined) { if (!(Number(b.fineRate) > 0)) { return no('fineRate must be kg/s > 0'); } o.fineRateKgS = Number(b.fineRate); }
  return ok(o);
}

/* tag addresses: the shared-data field a tag mirrors (sdf: wt0101 …) */
const Address = Schema.Struct({ sdf: Schema.optionalKey(Schema.Union([Schema.Undefined, Schema.Literal(''), Schema.String.check(Schema.makeFilter(s => /^(wt|sp|st|ce)\d{4}$/.test(s), msg('sdf must be a shared-data field like wt0101')))]).annotate(msg('sdf must be a shared-data field like wt0101'))) });
const decodeAddressResult = Schema.decodeUnknownResult(Address, { errors: 'all', onExcessProperty: 'ignore' });
export function addressErrors(a: unknown): string[] { return messages(decodeAddressResult(a ?? {})); }
