/*
 * schemas.ts — Effect Schemas for everything that comes in from outside the process:
 *
 *   env              PROTOCOL_PORT, DCGM_PORT, PROM_PORT, REDFISH_PORT, SLURM_PORT, ADVERTISE_HOST and
 *                    ADVERTISE_<MODBUS|DCGM|PROM|REDFISH|SLURM>_PORT (read once at start)
 *   settings         validateSettings (the SDK calls it on every settings change, import and preset load)
 *   tag addresses    validateAddress  (the SDK calls it for every tag): table, address, format, scale
 *   Modbus requests  the FC 3/4 read quantity and the FC 16 quantity / byte count
 *   Prometheus       the query / time parameters of /api/v1/query (GET query string or POST form body)
 *
 * Each rule carries the message the simulator reported before (word for word: the UI and tests show them).
 * Only this file imports effect: callers get string lists, plain values or Decoded results.
 * Per-register reads, the MBAP framing and the physics stay plain TypeScript.
 */
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as SchemaIssue from 'effect/SchemaIssue';
import { SETTINGS_DEFAULTS } from './model.ts';

/* what the decode functions below return */
export type Decoded<A> = { ok: true; value: A } | { ok: false; error: string };
const formatter = SchemaIssue.makeFormatterStandardSchemaV1();
const ALL = { errors: 'all', onExcessProperty: 'ignore' } as const;

/* the messages of a failed decode, in schema order; [] when it decoded */
function messages<A>(r: Result.Result<A, Schema.SchemaError>): string[] {
  if (Result.isSuccess(r)) { return []; }
  return [...new Set(formatter(r.failure.issue).issues.map(i => i.message))];
}

const msg = (message: string) => ({ message });
/* any value; pred decides (the old checks coerced with +x: Number and unary + agree on everything JSON holds) */
const rule = (pred: (x: unknown) => boolean, message: string) => Schema.Unknown.check(Schema.makeFilter(pred, msg(message)));
const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null;

/* ── env ── */

/* what server.listen() takes: '' (= the default), else anything Number() turns into an integer 0..65535 */
const isPort = (s: string) => s === '' || (Number.isInteger(+s) && +s >= 0 && +s <= 65535);
const envPort = (name: string) => Schema.optionalKey(Schema.String.check(Schema.makeFilter(isPort, msg(`${name} must be a TCP port 0-65535`))));
const PORT_KEYS = ['PROTOCOL_PORT', 'DCGM_PORT', 'PROM_PORT', 'REDFISH_PORT', 'SLURM_PORT'] as const;
const ADVERTISE_KEYS = ['ADVERTISE_MODBUS_PORT', 'ADVERTISE_DCGM_PORT', 'ADVERTISE_PROM_PORT', 'ADVERTISE_REDFISH_PORT', 'ADVERTISE_SLURM_PORT'] as const;
const Env = Schema.Struct({
  ...Object.fromEntries([...PORT_KEYS, ...ADVERTISE_KEYS].map(k => [k, envPort(k)])) as Record<typeof PORT_KEYS[number] | typeof ADVERTISE_KEYS[number], ReturnType<typeof envPort>>,
  ADVERTISE_HOST: Schema.optionalKey(Schema.String.check(Schema.makeFilter(s => !/[\s/]/.test(s), msg('ADVERTISE_HOST must be a host name or address'))))
});
const decodeEnvResult = Schema.decodeUnknownResult(Env, ALL);
const ENV_KEYS = [...PORT_KEYS, ...ADVERTISE_KEYS, 'ADVERTISE_HOST'] as const;

export interface Ports { modbus: number; dcgm: number; prom: number; redfish: number; slurm: number }
export interface DataCenterEnv {
  /* the listening ports (defaults 502, 9400, 9090, 80, 6820) */
  ports: Ports;
  /* the Device page endpoints: ADVERTISE_HOST (default localhost) and ADVERTISE_<FACE>_PORT, else the listening port */
  advertiseHost: string;
  advertise: Record<keyof Ports, string>;
}

/* the environment → ports and endpoints; throws one message naming every bad value */
export function decodeEnv(env: Readonly<Record<string, string | undefined>>): DataCenterEnv {
  const given: Record<string, string> = {};
  for (const k of ENV_KEYS) { const v = env[k]; if (v !== undefined) { given[k] = v; } }
  const r = decodeEnvResult(given);
  if (Result.isFailure(r)) { throw new Error(messages(r).join('; ')); }
  const e: Readonly<Record<string, string | undefined>> = r.success;
  /* as before: an unset or empty variable is the default */
  const port = (k: string, d: number) => +(e[k] || d);
  const ports: Ports = { modbus: port('PROTOCOL_PORT', 502), dcgm: port('DCGM_PORT', 9400), prom: port('PROM_PORT', 9090), redfish: port('REDFISH_PORT', 80), slurm: port('SLURM_PORT', 6820) };
  const adv = (k: string, p: number) => e[k] || String(p);
  return {
    ports,
    advertiseHost: e['ADVERTISE_HOST'] || 'localhost',
    advertise: { modbus: adv('ADVERTISE_MODBUS_PORT', ports.modbus), dcgm: adv('ADVERTISE_DCGM_PORT', ports.dcgm), prom: adv('ADVERTISE_PROM_PORT', ports.prom), redfish: adv('ADVERTISE_REDFISH_PORT', ports.redfish), slurm: adv('ADVERTISE_SLURM_PORT', ports.slurm) }
  };
}

/* ── settings ── */

export const BOOL_FIELDS = ['cduAPump1Fail', 'cduAPump2Fail', 'cduBPump1Fail', 'cduBPump2Fail', 'cduALeak', 'cduBLeak', 'leakAutoIsolate', 'chillerTrip', 'crah1Fail', 'crah2Fail', 'utilityOutage', 'upsAFault', 'upsBFault', 'slurmRequireToken'] as const;
const POSITIVE = ['checkpointEveryMin', 'checkpointS', 'restartS', 'iterationS'] as const;
const TRAY = /^r0[1-4]-ct(0[1-9]|1[0-8])$/;
const GPU = /^r0[1-4]-ct(0[1-9]|1[0-8]):[0-3]$/;
/* [lowest, highest] */
const BOUNDS = {
  inferencePeakPct: [0, 100], inferenceTroughPct: [0, 100], gpuSlowdownC: [30, 150], gpuShutdownC: [30, 150],
  startHour: [0, 24], outdoorMeanC: [-60, 60], outdoorSwingC: [0, 60], outdoorOffsetC: [-60, 60]
} as const;
const BOUNDED = Object.keys(BOUNDS) as Array<keyof typeof BOUNDS>;
const SETTING_KEYS = ['trainingRacks', ...POSITIVE, ...BOOL_FIELDS, 'blockedTray', 'xidGpu', 'unmapped', ...BOUNDED] as const;

/* checked on the settings merged over the defaults (as before: an absent key is its default), in the old order */
const SettingsChecks = Schema.Struct({
  trainingRacks: rule(x => Number.isInteger(Number(x)) && Number(x) >= 0 && Number(x) <= 4, 'trainingRacks must be 0..4'),
  ...Object.fromEntries(POSITIVE.map(k => [k, rule(x => Number(x) > 0 && Number.isFinite(Number(x)), k + ' must be > 0')])) as Record<typeof POSITIVE[number], ReturnType<typeof rule>>,
  ...Object.fromEntries(BOOL_FIELDS.map(k => [k, rule(x => typeof x === 'boolean', k + ' must be true or false')])) as Record<typeof BOOL_FIELDS[number], ReturnType<typeof rule>>,
  blockedTray: rule(x => !x || TRAY.test(String(x)), 'blockedTray must look like r02-ct07'),
  xidGpu: rule(x => !x || GPU.test(String(x)), 'xidGpu must look like r03-ct11:2'),
  unmapped: rule(x => x === undefined || x === 'zero' || x === 'exception', 'unmapped must be zero or exception'),
  ...Object.fromEntries(BOUNDED.map(k => [k, rule(x => Number(x) >= BOUNDS[k][0] && Number(x) <= BOUNDS[k][1], `${k} must be ${BOUNDS[k][0]}..${BOUNDS[k][1]}`)])) as Record<keyof typeof BOUNDS, ReturnType<typeof rule>>
});
const decodeSettingsResult = Schema.decodeUnknownResult(SettingsChecks, ALL);

/* the settings errors, [] when valid */
export function settingsErrors(raw: unknown): string[] {
  const s: Record<string, unknown> = { ...SETTINGS_DEFAULTS, ...(isRecord(raw) ? raw : {}) };
  /* every key present (undefined when unset), so each rule runs on what the old code saw */
  const errors = messages(decodeSettingsResult(Object.fromEntries(SETTING_KEYS.map(k => [k, s[k]]))));
  if (!errors.length && Number(s['gpuShutdownC']) <= Number(s['gpuSlowdownC'])) { errors.push('gpuShutdownC must be above gpuSlowdownC'); }
  return errors;
}

/* ── tag addresses ── */

export const FORMATS = ['int16', 'uint16', 'uint32'] as const;
export type Format = typeof FORMATS[number];
const AddressChecks = Schema.Struct({
  table: rule(x => x === 'inputRegister' || x === 'holdingRegister', 'table must be inputRegister, holdingRegister or internal'),
  address: rule(x => Number.isInteger(Number(x)) && Number(x) >= 0 && Number(x) <= 65534, 'address must be 0..65534'),
  format: rule(x => !x || (FORMATS as readonly unknown[]).includes(x), 'format must be ' + FORMATS.join(', ')),
  scale: rule(x => x === undefined || Number(x) > 0, 'scale must be > 0')
});
const decodeAddressResult = Schema.decodeUnknownResult(AddressChecks, ALL);

/* a Modbus-mapped address block (table set and not internal): every field's error, in order */
export function addressErrors(a: Record<string, unknown>): string[] {
  return messages(decodeAddressResult({ table: a['table'], address: a['address'], format: a['format'], scale: a['scale'] }));
}

/* ── Modbus requests ── */

/* FC 3 / 4: 1..125 registers (else exception 03 'quantity <n>') */
const decodeReadQtyResult = Schema.decodeUnknownResult(Schema.Number.check(Schema.makeFilter(q => (q >= 1 && q <= 125) || `quantity ${q}`)));
export function readQuantityError(qty: number): string | null { return messages(decodeReadQtyResult(qty))[0] ?? null; }

/* FC 16: 1..123 registers, byte count = 2 × quantity, and the PDU holds exactly that many bytes */
const WriteMultiple = Schema.Struct({ qty: Schema.Number, byteCount: Schema.Number, pduLength: Schema.Number })
  .check(Schema.makeFilter(w => w.qty >= 1 && w.qty <= 123 && w.byteCount === w.qty * 2 && w.pduLength === 6 + w.byteCount, msg('bad quantity / byte count')));
const decodeWriteMultipleResult = Schema.decodeUnknownResult(WriteMultiple);
export function writeMultipleError(w: { qty: number; byteCount: number; pduLength: number }): string | null {
  return messages(decodeWriteMultipleResult(w))[0] ?? null;
}

/* ── Prometheus /api/v1/query ── */

/* Unix seconds of a time parameter: a number, or an RFC 3339 time; NaN when it is neither */
export const promTime = (t: string): number => (/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/i.test(t) ? Date.parse(t) / 1000 : t.trim() === '' ? NaN : Number(t));
const EMPTY_QUERY = 'invalid parameter "query": empty query';
const PromQuery = Schema.Struct({
  query: Schema.String.annotate(msg(EMPTY_QUERY)).check(Schema.makeFilter(q => q.length > 0, msg(EMPTY_QUERY))),
  time: Schema.NullOr(Schema.String).check(Schema.makeFilter(t => !t || Number.isFinite(promTime(t)) || `invalid parameter "time": cannot parse ${JSON.stringify(t)} to a valid timestamp`))
});
const decodePromQueryResult = Schema.decodeUnknownResult(PromQuery);

/* the query (required, non-empty) and the evaluation time (the first value of each; time absent or '' = now) */
export function decodePromQuery(params: URLSearchParams): Decoded<{ query: string; time: string | null }> {
  const r = decodePromQueryResult({ query: params.get('query'), time: params.get('time') });
  return Result.isSuccess(r) ? { ok: true, value: r.success } : { ok: false, error: messages(r)[0] ?? EMPTY_QUERY };
}
