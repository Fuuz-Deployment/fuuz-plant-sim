/*
 * schemas.ts — Effect Schemas for everything that comes in from outside the process:
 *
 *   env              PROTOCOL_PORT, ADVERTISE_HOST (read once at start)
 *   settings         validateSettings (the SDK calls it on every settings change, import and preset load)
 *   tag addresses    validateAddress  (the SDK calls it for every tag)
 *   MID 0018 / 0019  the parameter-set and batch-size data fields a client sends
 *
 * Each rule carries the message the simulator reports for it, so API and log text stay readable. Only this file
 * imports effect: callers get string lists or a plain Decoded result.
 */
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as SchemaIssue from 'effect/SchemaIssue';

/* what the decode functions below return */
export type Decoded<A> = { ok: true; value: A } | { ok: false; error: string };
const ok = <A>(value: A): Decoded<A> => ({ ok: true, value });
const no = <A>(error: string): Decoded<A> => ({ ok: false, error });
const formatter = SchemaIssue.makeFormatterStandardSchemaV1();

/* the messages of a failed decode, in schema order; [] when it decoded */
function messages<A>(r: Result.Result<A, Schema.SchemaError>): string[] {
  if (Result.isSuccess(r)) { return []; }
  return [...new Set(formatter(r.failure.issue).issues.map(i => i.message))];
}

const msg = (message: string) => ({ message });
/* a number, or a string holding one (settings come from forms and hand-edited JSON); pred sees Number(x) */
const numeric = (pred: (n: number) => boolean, message: string) =>
  Schema.Union([Schema.Number, Schema.String]).annotate(msg(message)).check(Schema.makeFilter(x => pred(Number(x)), msg(message)));
const optionalNumeric = (pred: (n: number) => boolean, message: string) =>
  Schema.optionalKey(Schema.Union([Schema.Undefined, Schema.Null, numeric(pred, message)]).annotate(msg(message)));
const isInt = (n: number) => Number.isSafeInteger(n);

/* ── env ── */

const PORT = 'PROTOCOL_PORT must be a TCP port 0-65535';
const Env = Schema.Struct({
  PROTOCOL_PORT: Schema.optionalKey(Schema.String.check(Schema.makeFilter(s => s === '' || (/^\d+$/.test(s) && +s <= 65535), msg(PORT)))),
  ADVERTISE_HOST: Schema.optionalKey(Schema.String.check(Schema.makeFilter(s => !/[\s/]/.test(s), msg('ADVERTISE_HOST must be a host name or address'))))
});
const decodeEnvResult = Schema.decodeUnknownResult(Env, { errors: 'all', onExcessProperty: 'ignore' });
export interface ProtocolEnv { protocolPort: number; advertiseHost: string }

/* the protocol's environment → port and advertised host (defaults 4545, localhost); throws on a bad value */
export function decodeEnv(env: Record<string, string | undefined>): ProtocolEnv {
  const r = decodeEnvResult(stripUndefined({ PROTOCOL_PORT: env['PROTOCOL_PORT'], ADVERTISE_HOST: env['ADVERTISE_HOST'] }));
  if (Result.isFailure(r)) { throw new Error(messages(r).join('; ')); }
  return { protocolPort: +(r.success.PROTOCOL_PORT || 4545), advertiseHost: r.success.ADVERTISE_HOST || 'localhost' };
}
function stripUndefined(o: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(o)) { if (v !== undefined) { out[k] = v; } }
  return out;
}

/* ── settings ── */

export const SETTINGS_DEFAULTS = { keepAliveTimeoutS: 15, maxClients: 4, cellId: 1, channelId: 1 };
export type Settings = typeof SETTINGS_DEFAULTS;
const SettingsChecks = Schema.Struct({
  keepAliveTimeoutS: optionalNumeric(n => Number.isFinite(n) && n >= 0, 'keepAliveTimeoutS must be a number >= 0 (0 = never)'),
  maxClients: optionalNumeric(n => isInt(n) && n >= 1, 'maxClients must be a whole number >= 1'),
  cellId: optionalNumeric(n => isInt(n) && n >= 0 && n <= 9999, 'cellId must be a whole number 0-9999 (4 digits in MID 0002 / 0061)'),
  channelId: optionalNumeric(n => isInt(n) && n >= 0 && n <= 99, 'channelId must be a whole number 0-99 (2 digits in MID 0002 / 0061)')
});
const decodeSettingsResult = Schema.decodeUnknownResult(SettingsChecks, { errors: 'all', onExcessProperty: 'ignore' });

/* the settings errors, [] when valid */
export function settingsErrors(s: unknown): string[] { return messages(decodeSettingsResult(s)); }

/* the live settings: the defaults with the saved ones over them, as numbers */
export function settingsOf(s: Record<string, unknown> | undefined): Settings {
  const v = { ...SETTINGS_DEFAULTS, ...(s || {}) } as Record<keyof Settings, unknown>;
  const n = (k: keyof Settings) => (v[k] === undefined || v[k] === null || v[k] === '' ? SETTINGS_DEFAULTS[k] : Number(v[k]));
  return { keepAliveTimeoutS: n('keepAliveTimeoutS'), maxClients: n('maxClients'), cellId: n('cellId'), channelId: n('channelId') };
}

/* ── tag addresses ── */

const Address = Schema.Struct({
  mid: Schema.optionalKey(Schema.Union([Schema.Undefined, Schema.Literal(''), Schema.Union([Schema.String, Schema.Number]).check(Schema.makeFilter(x => /^\d{4}$/.test(String(x)), msg('mid must be 4 digits, e.g. 0061')))]).annotate(msg('mid must be 4 digits, e.g. 0061'))),
  param: Schema.optionalKey(Schema.Union([Schema.Undefined, Schema.Literal(''), Schema.Union([Schema.String, Schema.Number]).check(Schema.makeFilter(x => /^\d{2}$/.test(String(x)), msg('param must be 2 digits, e.g. 15')))]).annotate(msg('param must be 2 digits, e.g. 15')))
});
const decodeAddressResult = Schema.decodeUnknownResult(Address, { errors: 'all', onExcessProperty: 'ignore' });

export function addressErrors(a: unknown): string[] { return messages(decodeAddressResult(a ?? {})); }

/* ── MID 0018 / 0019 data ── */

/* MID 0018 data: a 3-digit parameter set 001-999 */
const Pset = Schema.String.check(Schema.makeFilter(d => { const p = +d.slice(0, 3); return p >= 1 && p <= 999; }, msg('parameter set must be 001-999')));
const decodePsetResult = Schema.decodeUnknownResult(Pset);
export function decodePset(data: string): Decoded<number> {
  const r = decodePsetResult(data);
  return Result.isSuccess(r) ? ok(+data.slice(0, 3)) : no(messages(r)[0] ?? 'invalid');
}

/* MID 0019 data: a 3-digit parameter set (0 = keep the current one) and the batch size >= 0 */
const Batch = Schema.String.check(Schema.makeFilter(d => +d.slice(3).trim() >= 0, msg('batch size must be a number >= 0')));
const decodeBatchResult = Schema.decodeUnknownResult(Batch);
export function decodeBatch(data: string): Decoded<{ pset: number; size: number }> {
  const r = decodeBatchResult(data);
  return Result.isSuccess(r) ? ok({ pset: +data.slice(0, 3), size: +data.slice(3).trim() }) : no(messages(r)[0] ?? 'invalid');
}
