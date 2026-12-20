/*
 * schemas.ts — Effect Schemas for everything that comes in from outside the process:
 *
 *   env              PROTOCOL_PORT, ADVERTISE_HOST (read once at start)
 *   settings         validateSettings (the SDK calls it on every settings change, import and preset load)
 *   tag addresses    validateAddress  (the SDK calls it for every tag): hs = line.field of the ~HS answer
 *   REST             POST /api/print { zpl }, POST /api/reset { conditions }, GET /api/labels ?since ?limit ?svg
 *
 * The ZPL stream itself (formats and ~ host commands on port 9100) is parsed in plain TS (zpl.ts): it is the hot path.
 * Each rule carries the message the simulator reports for it. Only this file imports effect: callers get string
 * lists or a plain Decoded result.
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
/* absent, undefined, null or '' = the default */
const optionalNumeric = (pred: (n: number) => boolean, message: string) =>
  Schema.optionalKey(Schema.Union([Schema.Undefined, Schema.Null, Schema.Literal(''), numeric(pred, message)]).annotate(msg(message)));
const isInt = (n: number) => Number.isSafeInteger(n);
const blank = (s: string) => s.trim() === '';

/* ── env ── */

const PORT = 'PROTOCOL_PORT must be a TCP port 0-65535';
const Env = Schema.Struct({
  PROTOCOL_PORT: Schema.optionalKey(Schema.String.check(Schema.makeFilter(s => s === '' || (/^\d+$/.test(s) && +s <= 65535), msg(PORT)))),
  ADVERTISE_HOST: Schema.optionalKey(Schema.String.check(Schema.makeFilter(s => !/[\s/]/.test(s), msg('ADVERTISE_HOST must be a host name or address'))))
});
const decodeEnvResult = Schema.decodeUnknownResult(Env, { errors: 'all', onExcessProperty: 'ignore' });
export interface PrinterEnv { protocolPort: number; advertiseHost: string }

/* the printer's environment → raw TCP port and advertised host (defaults 9100, localhost); throws on a bad value */
export function decodeEnv(env: Record<string, string | undefined>): PrinterEnv {
  const r = decodeEnvResult(stripUndefined({ PROTOCOL_PORT: env['PROTOCOL_PORT'], ADVERTISE_HOST: env['ADVERTISE_HOST'] }));
  if (Result.isFailure(r)) { throw new Error(messages(r).join('; ')); }
  return { protocolPort: +(r.success.PROTOCOL_PORT || 9100), advertiseHost: r.success.ADVERTISE_HOST || 'localhost' };
}
function stripUndefined(o: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(o)) { if (v !== undefined) { out[k] = v; } }
  return out;
}

/* ── settings ── */

export const DPI_OPTIONS = [152, 203, 300, 600] as const;
const SettingsChecks = Schema.Struct({
  dpi: optionalNumeric(n => (DPI_OPTIONS as readonly number[]).includes(n), 'dpi must be 152, 203, 300 or 600'),
  widthIn: optionalNumeric(n => Number.isFinite(n) && n > 0, 'widthIn must be a number of inches > 0'),
  lengthIn: optionalNumeric(n => Number.isFinite(n) && n > 0, 'lengthIn must be a number of inches > 0'),
  printMsPerLabel: optionalNumeric(n => Number.isFinite(n) && n >= 0, 'printMsPerLabel must be a number >= 0 (0 = instant)'),
  keepLabels: optionalNumeric(n => isInt(n) && n >= 1, 'keepLabels must be a whole number >= 1'),
  maxQueue: optionalNumeric(n => isInt(n) && n >= 1, 'maxQueue must be a whole number >= 1'),
  maxClients: optionalNumeric(n => isInt(n) && n >= 1, 'maxClients must be a whole number >= 1'),
  thermalTransfer: Schema.optionalKey(Schema.Union([Schema.Undefined, Schema.Null, Schema.Literal(''), Schema.Boolean]).annotate(msg('thermalTransfer must be true or false')))
});
const decodeSettingsResult = Schema.decodeUnknownResult(SettingsChecks, { errors: 'all', onExcessProperty: 'ignore' });

/* the settings errors, [] when valid */
export function settingsErrors(s: unknown): string[] { return messages(decodeSettingsResult(s ?? {})); }

/* ── tag addresses ── */

const HS = 'hs must be line.field, e.g. 1.b';
const Address = Schema.Struct({
  hs: Schema.optionalKey(Schema.Union([Schema.Undefined, Schema.Literal(''), Schema.Unknown.check(Schema.makeFilter(x => /^[123]\.[a-y]$/.test(String(x)), msg(HS)))]).annotate(msg(HS)))
});
const decodeAddressResult = Schema.decodeUnknownResult(Address, { errors: 'all', onExcessProperty: 'ignore' });

export function addressErrors(a: unknown): string[] { return messages(decodeAddressResult(a ?? {})); }

/* ── REST bodies and query ── */

const ZPL_REQUIRED = 'zpl (string) is required';
const PrintBody = Schema.Struct({
  zpl: Schema.String.annotate(msg(ZPL_REQUIRED)).annotateKey({ messageMissingKey: ZPL_REQUIRED }).check(Schema.makeFilter(s => !blank(s), msg(ZPL_REQUIRED)))
}).annotate(msg(ZPL_REQUIRED));
const decodePrintResult = Schema.decodeUnknownResult(PrintBody, { onExcessProperty: 'ignore' });

/* POST /api/print: { zpl } with some non-blank ZPL in it */
export function decodePrintBody(body: unknown): Decoded<{ zpl: string }> {
  const r = decodePrintResult(body);
  return Result.isSuccess(r) ? ok({ zpl: r.success.zpl }) : no(ZPL_REQUIRED);
}

/* POST /api/reset: { conditions: true } also clears the conditions; anything else (or no body) does not */
const ResetBody = Schema.Struct({ conditions: Schema.optionalKey(Schema.Unknown) });
const decodeResetResult = Schema.decodeUnknownResult(ResetBody, { onExcessProperty: 'ignore' });
export function decodeResetBody(body: unknown): { conditions: boolean } {
  const r = decodeResetResult(body);
  return { conditions: Result.isSuccess(r) && r.success.conditions === true };
}

/* GET /api/labels: ?since=<id> (default 0) ?limit=N (default 50) ?svg=1 */
const numberParam = (message: string) =>
  Schema.optionalKey(Schema.String.check(Schema.makeFilter(s => blank(s) || Number.isFinite(Number(s)), msg(message))));
const LabelsQuery = Schema.Struct({
  since: numberParam('since must be a label id'),
  limit: numberParam('limit must be a number of labels'),
  svg: Schema.optionalKey(Schema.String)
});
const decodeLabelsQueryResult = Schema.decodeUnknownResult(LabelsQuery, { errors: 'all', onExcessProperty: 'ignore' });
export interface LabelsQuery { since: number; limit: number; svg: boolean }

export function decodeLabelsQuery(q: URLSearchParams): Decoded<LabelsQuery> {
  const raw: Record<string, string> = {};
  for (const k of ['since', 'limit', 'svg']) { const v = q.get(k); if (v !== null) { raw[k] = v; } }
  const r = decodeLabelsQueryResult(raw);
  if (Result.isFailure(r)) { return no(messages(r).join('; ')); }
  const s = r.success;
  /* the same arithmetic as before: no or an empty limit means 50, anything below 1 means 1 */
  return ok({ since: +(s.since || 0), limit: Math.max(1, +(s.limit || 50)), svg: s.svg === '1' });
}
