/*
 * schemas.ts — Effect Schemas for what comes into a Logix controller from outside the process:
 *
 *   env              PROTOCOL_PORT, NETWORK_PORT, BIND_HOST, LISTIDENTITY_PORT, ADVERTISE_IP, ADVERTISE_HOST, ADVERTISE_PORT
 *                    (decoded once per controller at start: src/launch.ts runs several in one process)
 *   settings         the shape of the protocol settings (validateSettings in main.ts): slot, chassis, limits,
 *                    keyswitch, modes, advertiseIp, programs, and that udts / tags are objects
 *   tag addresses    the shape of a tag address (validateAddress in main.ts): tagPath syntax, type, access, role,
 *                    and for simulator-control tags the control name
 *
 * Each rule carries the message the simulator has always reported for it, word for word (the UI and tests show
 * them). Only this file imports effect: callers get string lists or plain values. What needs the whole tag
 * database (UDT layouts, declared tags, how core tags map onto Logix tags) stays plain TypeScript in
 * logix/image.ts, and so do the CIP framing and the Write Tag data (memory bytes of the matched Logix type).
 */
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as SchemaIssue from 'effect/SchemaIssue';
import type { EnvInput } from '@fuuz-sims/sdk';
import { ACCESS_NAMES, parseTagPath } from './logix/image.ts';
import { ATOMIC } from './logix/types.ts';
import { ROLES } from './line.ts';
import { SETTINGS_DEFAULTS } from './controller.ts';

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

/* the simulator-control tags' controls, and the Logix types a tag's address may name */
export const CONTROLS = ['slot', 'maxConnections', 'download'] as const;
export const TYPES: readonly string[] = [...Object.keys(ATOMIC).filter(t => t !== 'DWORD'), 'STRING'];

/* ── env ── */

const isPort = (s: string) => s === '' || (/^\d+$/.test(s) && +s <= 65535);
const port = (k: string) => Schema.optionalKey(Schema.String.check(Schema.makeFilter(isPort, msg(`${k} must be a TCP port 0-65535`))));
const host = (k: string) => Schema.optionalKey(Schema.String.check(Schema.makeFilter(s => !/[\s/]/.test(s), msg(`${k} must be a host name or address`))));
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const Env = Schema.Struct({
  PROTOCOL_PORT: port('PROTOCOL_PORT'),
  NETWORK_PORT: port('NETWORK_PORT'),
  BIND_HOST: host('BIND_HOST'),
  LISTIDENTITY_PORT: port('LISTIDENTITY_PORT'),
  ADVERTISE_IP: Schema.optionalKey(Schema.String.check(Schema.makeFilter(s => s === '' || IPV4.test(s), msg('ADVERTISE_IP must be an IPv4 address')))),
  ADVERTISE_HOST: host('ADVERTISE_HOST'),
  ADVERTISE_PORT: port('ADVERTISE_PORT')
});
const decodeEnvResult = Schema.decodeUnknownResult(Env, ALL);
const ENV_KEYS = ['PROTOCOL_PORT', 'NETWORK_PORT', 'BIND_HOST', 'LISTIDENTITY_PORT', 'ADVERTISE_IP', 'ADVERTISE_HOST', 'ADVERTISE_PORT'] as const;

export interface LogixEnv {
  /* the EtherNet/IP port to listen on, TCP and UDP (default 44818) */
  protocolPort: number;
  /* a second TCP port, on every address, for a gateway on another computer (NETWORK_PORT; undefined = none) */
  networkPort: number | undefined;
  /* the address to listen on (BIND_HOST; undefined = every address) */
  bindHost: string | undefined;
  /* the port ListIdentity reports (default 44818) */
  listIdentityPort: number;
  /* the IP ListIdentity reports, as given (unset or '' = settings.advertiseIp, else the socket's local address) */
  advertiseIp: string | undefined;
  /* the Device page endpoint: <advertiseHost>:<endpointPort> */
  advertiseHost: string;
  /* ADVERTISE_PORT, else PROTOCOL_PORT, else 44818 */
  endpointPort: number;
}

/* one controller's environment → its ports and addresses; throws on a bad value */
export function decodeEnv(env: EnvInput): LogixEnv {
  const given: Record<string, string> = {};
  for (const k of ENV_KEYS) { const v = env[k]; if (v !== undefined) { given[k] = v; } }
  const r = decodeEnvResult(given);
  if (Result.isFailure(r)) { throw new Error(messages(r).join('; ')); }
  const e = r.success;
  return {
    protocolPort: +(e.PROTOCOL_PORT || 44818),
    networkPort: +(e.NETWORK_PORT || 0) || undefined,
    bindHost: e.BIND_HOST || undefined,
    listIdentityPort: +(e.LISTIDENTITY_PORT || 44818),
    advertiseIp: e.ADVERTISE_IP,
    advertiseHost: e.ADVERTISE_HOST || 'localhost',
    endpointPort: +(e.ADVERTISE_PORT || e.PROTOCOL_PORT || 44818)
  };
}

/* ── settings ── */

/* judged on the defaults with the given settings over them, as before: null or '' replaces a default and counts as 0 */
const int = (k: string, lo: number, hi: number) => check(x => { const n = Number(x); return Number.isInteger(n) && n >= lo && n <= hi; }, `${k} must be an integer ${lo}..${hi}`);
const isObject = (x: unknown) => typeof x === 'object' && !Array.isArray(x);   /* null passes, as before (read as {}) */
const SettingsChecks = Schema.Struct({
  slot: int('slot', 0, 255),
  chassisSize: int('chassisSize', 1, 256),
  emptySlotDelayMs: int('emptySlotDelayMs', 0, 60000),
  maxConnectionSize: int('maxConnectionSize', 500, 65535),
  maxConnections: int('maxConnections', 0, 4096),
  maxSessions: int('maxSessions', 1, 4096),
  protocolErrorStatus: int('protocolErrorStatus', 1, 255),
  connLimitCode: check(x => [0x0113, 0x011A].includes(Number(x)), 'connLimitCode must be 275 (0x0113) or 282 (0x011A)'),
  keyswitch: check(oneOf(['remote', 'run', 'prog']), 'keyswitch must be remote, run or prog'),
  notRunningMode: check(oneOf(['program', 'faulted']), 'notRunningMode must be program or faulted'),
  advertiseIp: check(x => !x || IPV4.test(String(x)), 'advertiseIp must be an IPv4 address'),
  programs: check(x => Array.isArray(x) && !x.some(p => !/^[A-Za-z_]\w{0,39}$/.test(String(p))), 'programs must be a list of Logix names'),
  udts: check(isObject, 'udts must be an object { NAME: { members: [...] } }'),
  tags: check(isObject, 'tags must be an object { "Base": { type, dims?, access? } }')
});
const decodeSettingsResult = Schema.decodeUnknownResult(SettingsChecks, ALL);

/* the defaults with the given settings over them (what validateSettings judges and the image is built from) */
export const mergedSettings = (raw: unknown): Record<string, unknown> => ({ ...SETTINGS_DEFAULTS, ...(raw as Record<string, unknown> | null | undefined) });

/* the settings' shape errors in the old order, [] when valid (the tag database is checked against cfg.tags after) */
export function settingsErrors(raw: unknown): string[] { return messages(decodeSettingsResult(mergedSettings(raw))); }

/* ── tag addresses ── */

const falsyOr = (pred: (x: unknown) => boolean) => (x: unknown): boolean => !x || pred(x);
const optionalCheck = (pred: (x: unknown) => boolean, message: string) => Schema.optionalKey(check(falsyOr(pred), message));

/* a simulator-control tag (internal: true): only its control name */
const decodeInternalResult = Schema.decodeUnknownResult(Schema.Struct({
  control: optionalCheck(oneOf(CONTROLS), 'control must be one of ' + CONTROLS.join(', '))
}), ALL);

/* the tagPath syntax (a missing tagPath is "tagPath is required"); the first problem only, as parseTagPath throws it */
const decodeTagPathResult = Schema.decodeUnknownResult(Schema.Unknown.check(Schema.makeFilter((x: unknown) => {
  try { parseTagPath(x); return true; } catch (e) { return 'tagPath: ' + (e as Error).message; }
})));

/* type, access and role, each reported */
const decodeAddressFieldsResult = Schema.decodeUnknownResult(Schema.Struct({
  type: optionalCheck(x => TYPES.includes(String(x).toUpperCase()) || /^[A-Za-z_]\w*$/.test(String(x)), 'type must be a Logix type'),
  access: optionalCheck(oneOf(ACCESS_NAMES), 'access must be ' + ACCESS_NAMES.join(', ')),
  role: optionalCheck(oneOf(ROLES), 'role must be one of ' + ROLES.join(', '))
}), ALL);

/* true for a simulator-control tag (not in the controller) */
export const isInternal = (a: Readonly<Record<string, unknown>>): boolean => a['internal'] === true || a['internal'] === 'true';

/* the shape errors of a tag address, in the old order and words; [] when valid (the live tag database check comes after) */
export function addressErrors(a: Readonly<Record<string, unknown>>): string[] {
  if (isInternal(a)) { return messages(decodeInternalResult(a)); }
  const path = messages(decodeTagPathResult(a['tagPath']));
  if (path.length) { return path; }
  return messages(decodeAddressFieldsResult(a));
}
