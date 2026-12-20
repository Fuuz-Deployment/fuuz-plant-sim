/*
 * schemas.ts — Effect Schemas for what comes in from outside the process:
 *
 *   env              BROKER_URL (read once at start; the core reads its own PRESET, STATE_FILE, UI_PORT …)
 *   settings.plant   the plant model (validateSettings; the MQTT settings keep the mqtt-factory v1.4.0 checks)
 *   tag addresses    plantControl and onChange (the device / metric rules stay mqtt-factory's)
 *   UNS commands     the payload of <unsPrefix>/<device path>/<metric>/cmd: a JSON value, { "value": … }, or text
 *
 * Sparkplug NCMD / DCMD payloads are protobuf, decoded by the mqtt-factory edge node (sparkplug-node.mjs), which
 * this app reuses unchanged.
 *
 * Each rule carries the message the simulator reported before (tests and the UI read them). Only this file imports
 * effect: callers get string lists, a decoded value, or a throw at start.
 */
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as SchemaIssue from 'effect/SchemaIssue';
import { PLANT_CONTROLS } from '../layout.ts';

const formatter = SchemaIssue.makeFormatterStandardSchemaV1();
const OPTS = { errors: 'all', onExcessProperty: 'ignore' } as const;

/* the messages of a failed decode, in schema order; [] when it decoded */
function messages<A>(r: Result.Result<A, Schema.SchemaError>): string[] {
  if (Result.isSuccess(r)) { return []; }
  return [...new Set(formatter(r.failure.issue).issues.map(i => i.message))];
}

const msg = (message: string) => ({ message });
/* absent, or a number / numeric string / null (null counts as 0, as `+null` always did) that pred accepts */
const numeric = (pred: (n: number) => boolean, message: string) =>
  Schema.optionalKey(Schema.Union([Schema.Undefined, Schema.Number, Schema.String, Schema.Null]).annotate(msg(message))
    .check(Schema.makeFilter(x => pred(Number(x)), msg(message))));

/* ── env ── */

/* the URL schemes mqtt.js 5 connects with */
const BROKER_URL = /^(mqtts?|tcp|ssl|tls|wss?|wxs?|alis?):\/\/\S+$/i;
const Env = Schema.Struct({
  BROKER_URL: Schema.optionalKey(Schema.String.check(Schema.makeFilter(s => s === '' || BROKER_URL.test(s), msg('BROKER_URL must be an MQTT URL, e.g. mqtt://broker:1883 (mqtt, mqtts, tcp, ssl, tls, ws, wss)'))))
});
const decodeEnvResult = Schema.decodeUnknownResult(Env, OPTS);
export const DEFAULT_BROKER = 'mqtt://localhost:1883';
export interface PlantEnv { brokerUrl: string }

/* BROKER_URL → the default broker (empty or unset = mqtt://localhost:1883); throws on a value mqtt.js cannot connect to */
export function decodeEnv(env: Readonly<Record<string, string | undefined>>): PlantEnv {
  const v = env['BROKER_URL'];
  const r = decodeEnvResult(v === undefined ? {} : { BROKER_URL: v });
  if (Result.isFailure(r)) { throw new Error(messages(r).join('; ')); }
  return { brokerUrl: r.success.BROKER_URL || DEFAULT_BROKER };
}

/* ── settings.plant ── */

/* the keys of DEFAULT_PLANT (plant.ts), the only ones settings.plant may hold */
export const PLANT_KEYS = ['startTime', 'utcOffsetH', 'firstShiftStartH', 'shiftHours', 'breaks', 'bodyCycleS', 'bodyIdealCycleS', 'paintCycleS', 'eolCycleS',
  'bodyStoreCap', 'pbsCap', 'initialBodyStore', 'initialPbs', 'andonMtbfS', 'pressMtbfS', 'robotMtbfS', 'paintMtbfS', 'gaMtbfS',
  'pressScrapRate', 'paintDefectBase', 'eolRepairS', 'weldDefectKa', 'capLifeDresses', 'tipDressWelds', 'capChangeS'] as const;

const POSITIVE = ['bodyCycleS', 'bodyIdealCycleS', 'paintCycleS', 'eolCycleS', 'andonMtbfS', 'pressMtbfS', 'robotMtbfS', 'paintMtbfS', 'gaMtbfS', 'shiftHours', 'bodyStoreCap', 'pbsCap', 'tipDressWelds', 'capLifeDresses', 'capChangeS'] as const;
const NON_NEGATIVE = ['initialBodyStore', 'initialPbs', 'pressScrapRate', 'paintDefectBase', 'weldDefectKa'] as const;
const structOf = <K extends string>(keys: readonly K[], field: (k: K) => ReturnType<typeof numeric>) =>
  Schema.Struct(Object.fromEntries(keys.map(k => [k, field(k)])) as Record<K, ReturnType<typeof numeric>>);

const PlantObject = Schema.Record(Schema.String, Schema.Unknown).annotate(msg('plant must be an object'));
const START_TIME = 'plant.startTime must be an ISO date-time or empty';
/* the keys settings.plant holds: only those of DEFAULT_PLANT */
const decodeKeys = Schema.decodeUnknownResult(Schema.Array(Schema.String.check(Schema.makeFilter(k => (PLANT_KEYS as readonly string[]).includes(k) || 'plant: unknown setting ' + k))), OPTS);
/* the groups are decoded one after another, so the errors come in the order the simulator always listed them */
type Decode = (u: unknown) => Result.Result<unknown, Schema.SchemaError>;
const PLANT_CHECKS: Decode[] = [
  Schema.decodeUnknownResult(structOf(POSITIVE, k => numeric(n => n > 0, `plant.${k} must be > 0`)), OPTS),
  Schema.decodeUnknownResult(structOf(NON_NEGATIVE, k => numeric(n => n >= 0, `plant.${k} must be >= 0`)), OPTS),
  Schema.decodeUnknownResult(Schema.Struct({
    shiftHours: numeric(n => n >= 4 && n <= 12, 'plant.shiftHours must be 4..12'),
    utcOffsetH: numeric(n => n >= -12 && n <= 14, 'plant.utcOffsetH must be -12..14'),
    firstShiftStartH: numeric(n => n >= 0 && n < 24, 'plant.firstShiftStartH must be 0..23'),
    /* empty (or any falsy value) = the wall clock at start */
    startTime: Schema.optionalKey(Schema.Union([Schema.Undefined, Schema.Null, Schema.String, Schema.Number]).annotate(msg(START_TIME))
      .check(Schema.makeFilter(x => !x || !Number.isNaN(Date.parse(String(x))), msg(START_TIME))))
  }), OPTS),
  (p: unknown) => decodeKeys(Object.keys(p as object))
];
const decodePlantObject = Schema.decodeUnknownResult(PlantObject);

/* the errors of settings.plant (absent = the defaults), [] when valid */
export function plantErrors(p: unknown): string[] {
  if (p === undefined) { return []; }
  if (Array.isArray(p) || Result.isFailure(decodePlantObject(p))) { return ['plant must be an object']; }
  return PLANT_CHECKS.flatMap(decode => messages(decode(p)));
}

/* ── tag addresses (the auto plant's own keys) ── */

const CONTROL = 'plantControl must be one of ' + PLANT_CONTROLS.join(', ');
const decodeControlResult = Schema.decodeUnknownResult(Schema.Literals(PLANT_CONTROLS).annotate(msg(CONTROL)));
const decodeOnChangeResult = Schema.decodeUnknownResult(Schema.Union([Schema.Undefined, Schema.Boolean]).annotate(msg('onChange must be true or false')));

/* address.plantControl (when present): one of PLANT_CONTROLS */
export function plantControlErrors(v: unknown): string[] { return messages(decodeControlResult(v)); }
/* address.onChange: absent, true or false */
export function onChangeErrors(v: unknown): string[] { return messages(decodeOnChangeResult(v)); }

/* ── UNS command payloads ── */

const decodeJsonResult = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown));
const decodeWrappedResult = Schema.decodeUnknownResult(Schema.Struct({ value: Schema.Unknown }), { onExcessProperty: 'ignore' });

/* the value a <metric>/cmd message writes: its JSON value, the "value" of a JSON object that has one, else the text itself */
export function unsCommandValue(text: string): unknown {
  const json = decodeJsonResult(text);
  const v = Result.isSuccess(json) ? json.success : text;
  if (v === null || typeof v !== 'object' || Array.isArray(v)) { return v; }
  const wrapped = decodeWrappedResult(v);
  return Result.isSuccess(wrapped) ? wrapped.success.value : v;
}
