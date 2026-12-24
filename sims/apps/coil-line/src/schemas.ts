/*
 * schemas.ts — Effect Schemas for what comes in from outside the process:
 *
 *   env              PROTOCOL_PORT / OPCUA_PORT, OPCUA_PATH, OPCUA_ALT_HOSTS, OPCUA_ADVERTISED_ENDPOINTS, ADVERTISE_HOST,
 *                    ADVERTISE_PORT, ADVERTISE_CONTROL_PORT, PKI_DIR, CONTROL_PORT, UI_HOST, PLANT_ROOT, PLANT_STATE_FILE,
 *                    QDB_HTTP, AUTO_MES, DEFAULT_PLANT, DEFAULT_SIZE, SEED (decoded when main() starts; a bad value throws)
 *   settings         settings.plant { type, size, seed? } (makeSettingsErrors: the SDK calls it on every settings change)
 *   tag addresses    address.path (addressErrors: the SDK calls it for every tag)
 *   control API      the JSON bodies of the plant-sim control API's POST routes (port 4863 and /api/plant-sim/* on the UI port)
 *   command mailbox  the PLC/Cmd/Request envelope {seq, code, type, payload} (machine.ts writeRequest); the payload of each
 *                    command type stays the engine's to check, with its own NACK messages
 *   plant state      the engine resume file (PLANT_STATE_FILE, default <dir of STATE_FILE>/plant.json)
 *
 * Values written by OPC UA clients are not decoded here: the stack refuses a variant of the wrong built-in type and the bridge
 * checks the two writable nodes (PLC/Cmd/Request String, PLC/Cmd/MesWatchdog UInt32) as before.
 *
 * Every rule carries the message the simulator reports for it (word for word as before the rewrite). Only this file imports
 * effect: callers get string lists, a decoded value, or a throw.
 */
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as SchemaIssue from 'effect/SchemaIssue';
import { httpError } from './engine/types.ts';

const formatter = SchemaIssue.makeFormatterStandardSchemaV1();
const opts = { errors: 'all', onExcessProperty: 'ignore' } as const;

/* the messages of a failed decode, in schema order; [] when it decoded */
function messages<A>(r: Result.Result<A, Schema.SchemaError>): string[] {
  if (Result.isSuccess(r)) { return []; }
  return [...new Set(formatter(r.failure.issue).issues.map(i => i.message))];
}

const msg = (message: string) => ({ message });
/* an optional key that may also be present as undefined; any other value must pass s */
const optional = <S extends Schema.Top>(s: S, message: string) => Schema.optionalKey(Schema.Union([Schema.Undefined, s]).annotate(msg(message)));
const list = (s: string): string[] => s.split(',').map(x => x.trim()).filter(Boolean);

/* ── env ── */

const isPort = (s: string) => /^\d+$/.test(s) && +s <= 65535;
const isHost = (s: string) => s !== '' && !/[\s/]/.test(s);
/* parsed the way node-opcua parses an advertised endpoint (it throws on the server start otherwise) */
const isEndpointUrl = (u: string) => { try { new URL(u.replace(/^opc\.tcp:\/\//i, 'http://')); return true; } catch { return false; } };
const isHttpUrl = (u: string) => { try { return /^https?:$/.test(new URL(u).protocol); } catch { return false; } };
/* CONTROL_PORT: a port, or '' / 0 / off / false for not served (any case, spaces around) */
const CONTROL_OFF = new Set(['', '0', 'off', 'false']);
const isControlPort = (s: string) => CONTROL_OFF.has(s.trim().toLowerCase()) || isPort(s.trim());
/* '' = unset, any other value must pass pred */
const envString = (pred: (s: string) => boolean, message: string) => Schema.optionalKey(Schema.String.check(Schema.makeFilter(s => s === '' || pred(s), msg(message))));

const Env = Schema.Struct({
  PROTOCOL_PORT: envString(isPort, 'PROTOCOL_PORT must be a TCP port 0-65535'),
  OPCUA_PORT: envString(isPort, 'OPCUA_PORT must be a TCP port 0-65535'),
  ADVERTISE_PORT: envString(isPort, 'ADVERTISE_PORT must be a TCP port 0-65535'),
  ADVERTISE_CONTROL_PORT: envString(isPort, 'ADVERTISE_CONTROL_PORT must be a TCP port 0-65535'),
  ADVERTISE_HOST: envString(isHost, 'ADVERTISE_HOST must be a host name or address'),
  /* node-opcua asserts the path starts with / (after turning \ into /) */
  OPCUA_PATH: envString(s => /^[/\\]/.test(s) && !/\s/.test(s), 'OPCUA_PATH must be a resource path starting with /, e.g. /UA/PlantSim'),
  OPCUA_ALT_HOSTS: envString(s => list(s).every(isHost), 'OPCUA_ALT_HOSTS must be a comma list of host names or addresses'),
  OPCUA_ADVERTISED_ENDPOINTS: envString(s => list(s).every(isEndpointUrl), 'OPCUA_ADVERTISED_ENDPOINTS must be a comma list of opc.tcp://host:port/path URLs'),
  PKI_DIR: Schema.optionalKey(Schema.String),
  CONTROL_PORT: Schema.optionalKey(Schema.String.check(Schema.makeFilter(isControlPort, msg('CONTROL_PORT must be a TCP port 0-65535, or off')))),
  UI_HOST: envString(isHost, 'UI_HOST must be a host name or address'),
  PLANT_ROOT: Schema.optionalKey(Schema.String),
  PLANT_STATE_FILE: Schema.optionalKey(Schema.String),
  QDB_HTTP: envString(isHttpUrl, 'QDB_HTTP must be an http:// or https:// URL'),
  AUTO_MES: Schema.optionalKey(Schema.String),
  DEFAULT_PLANT: Schema.optionalKey(Schema.String),
  DEFAULT_SIZE: Schema.optionalKey(Schema.String),
  SEED: Schema.optionalKey(Schema.String)
});
const decodeEnvResult = Schema.decodeUnknownResult(Env, opts);
const ENV_KEYS = Object.keys(Env.fields) as Array<keyof typeof Env.fields>;

export interface CoilEnv {
  /* OPC UA port: PROTOCOL_PORT, else OPCUA_PORT (default 4862) */
  port: number;
  /* endpoint resource path (default /UA/PlantSim) */
  resourcePath: string;
  /* OPCUA_ALT_HOSTS, trimmed, empty items dropped */
  altHosts: string[];
  /* OPCUA_ADVERTISED_ENDPOINTS, trimmed, empty items and duplicates dropped */
  advertised: string[];
  /* the Device page endpoints: ADVERTISE_HOST (default localhost), ADVERTISE_PORT (default the OPC UA port),
     ADVERTISE_CONTROL_PORT (default the control port) */
  advertiseHost: string;
  advertisePort: number;
  advertiseControlPort: number;
  /* PKI_DIR, or null for <dir of STATE_FILE>/pki */
  pkiDir: string | null;
  /* the plant-sim control API port (default 4863); 0 = not served */
  controlPort: number;
  /* the control API's bind address (UI_HOST, default 0.0.0.0) */
  uiHost: string;
  plantRoot: string | null;
  plantStateFile: string | null;
  qdbHttp: string | null;
  autoMes: boolean;
  /* first boot: DEFAULT_PLANT / DEFAULT_SIZE (null = unset) and SEED (a string, as the env gives it) */
  defaultPlant: string | null;
  defaultSize: string | null;
  seed: string | null;
}

/* CONTROL_PORT → the port, 0 when off (as controlPort() in main.ts always read it) */
export function controlPortOf(v: string | undefined): number {
  const s = String(v ?? '4863').trim().toLowerCase();
  return CONTROL_OFF.has(s) ? 0 : +s;
}

/* the coil-line environment with its defaults; throws on a bad value */
export function decodeEnv(env: Record<string, string | undefined>): CoilEnv {
  const picked: Record<string, string> = {};
  for (const k of ENV_KEYS) { const v = env[k]; if (v !== undefined) { picked[k] = v; } }
  const r = decodeEnvResult(picked);
  if (Result.isFailure(r)) { throw new Error(messages(r).join('; ')); }
  const e = r.success;
  const port = +(e.PROTOCOL_PORT || e.OPCUA_PORT || 4862);
  const controlPort = controlPortOf(e.CONTROL_PORT);
  return {
    port,
    resourcePath: e.OPCUA_PATH || '/UA/PlantSim',
    altHosts: list(e.OPCUA_ALT_HOSTS ?? ''),
    advertised: [...new Set(list(e.OPCUA_ADVERTISED_ENDPOINTS ?? ''))],
    advertiseHost: e.ADVERTISE_HOST || 'localhost',
    advertisePort: e.ADVERTISE_PORT ? +e.ADVERTISE_PORT : port,
    advertiseControlPort: e.ADVERTISE_CONTROL_PORT ? +e.ADVERTISE_CONTROL_PORT : controlPort,
    pkiDir: e.PKI_DIR || null,
    controlPort,
    uiHost: e.UI_HOST || '0.0.0.0',
    plantRoot: e.PLANT_ROOT || null,
    plantStateFile: e.PLANT_STATE_FILE || null,
    qdbHttp: e.QDB_HTTP || null,
    autoMes: e.AUTO_MES === '1',
    defaultPlant: e.DEFAULT_PLANT || null,
    defaultSize: e.DEFAULT_SIZE || null,
    seed: e.SEED || null
  };
}

/* ── settings ── */

/* a plant type's sizes (plant.ts plantTypes) */
export type KnownPlants = Map<string, { sizes: Record<string, unknown> }>;
const PLANT_KEYS = ['type', 'size', 'seed'];
const PLANT_OBJECT = 'plant must be an object { type, size, seed? }';
const rule = (pred: (p: Record<string, unknown>) => string[]) => Schema.makeFilter<Record<string, unknown>>(p => pred(p));

/*
 * settings.plant { type, size, seed? }, rule by rule in the order the messages have always come in.
 * known() lists the plant types (read once, on the first settings.plant that needs it).
 */
export function makeSettingsErrors(known: () => KnownPlants): (s: unknown) => string[] {
  const Plant = Schema.Record(Schema.String, Schema.Unknown).annotate(msg(PLANT_OBJECT)).check(
    rule(p => Object.keys(p).filter(k => !PLANT_KEYS.includes(k)).map(k => 'plant.' + k + ' is not a plant setting (type, size, seed)')),
    rule(p => (['S', 'M', 'L'].includes(p['size'] as string) ? [] : ['plant.size must be S, M or L'])),
    rule(p => {
      const types = known();
      const t = types.get(p['type'] as string);
      if (!t) { return ['plant.type must be one of ' + [...types.keys()].join(', ')]; }
      return p['size'] && !t.sizes[p['size'] as string] ? ['plant type ' + String(p['type']) + ' has no size ' + String(p['size'])] : [];
    }),
    rule(p => {
      const seed = p['seed'];
      return seed !== undefined && !(typeof seed === 'number' || (typeof seed === 'string' && seed !== '')) ? ['plant.seed must be a number or a string'] : [];
    })
  );
  const decode = Schema.decodeUnknownResult(Schema.Struct({ plant: optional(Plant, PLANT_OBJECT) }), opts);
  return s => messages(decode(s));
}

/* the plant the settings select (absent fields fall back to the caller's defaults) */
export interface PlantSelection { type?: string; size?: string; seed?: string | number }
export function plantSelectionOf(settings: Record<string, unknown> | undefined): PlantSelection {
  const p = settings?.['plant'];
  return p && typeof p === 'object' ? p as PlantSelection : {};
}

/* ── tag addresses ── */

const PATH = 'path must be segments separated by / (no empty segments)';
const PATH_RE = /^[^/\s][^/]*(\/[^/]+)*$/;
const Address = Schema.Struct({
  path: optional(Schema.Union([Schema.Literal(''), Schema.String.check(Schema.makeFilter(s => PATH_RE.test(s), msg(PATH)))]).annotate(msg(PATH)), PATH)
});
const decodeAddressResult = Schema.decodeUnknownResult(Address, opts);

/* a tag address's errors (null / absent = no address), [] when valid */
export function addressErrors(a: unknown): string[] { return messages(decodeAddressResult(a || {})); }

/* ── control API bodies ── */

const BODY = 'body must be a JSON object';
/* a required non-empty string: message names it */
const required = (message: string) => Schema.String.annotate(msg(message)).check(Schema.makeFilter(s => s !== '', msg(message))).annotateKey({ messageMissingKey: message });
const any = Schema.optionalKey(Schema.Unknown);

const Bodies = {
  /* POST /plant: LiveSim.apply checks type, size, modes */
  plant: Schema.Struct({ type: any, size: any, seed: any, faultRate: any, noise: any, modes: any }),
  /* POST /params: LiveSim.setParams coerces and clamps each value */
  params: Schema.Struct({ timeFactor: any, paused: any, faultRate: any, noise: any }),
  inject: Schema.Struct({
    machine: required('machine and failureMode are required'), failureMode: required('machine and failureMode are required'),
    startP: any, pfHours: any, hold: any
  }),
  clear: Schema.Struct({ machine: required('machine is required'), failureMode: optional(Schema.NullOr(Schema.String), 'failureMode must be a string') }),
  /* POST /sensor-fault: Engine.injectSensorFault checks path / machine / fault */
  sensorFault: Schema.Struct({ path: any, machine: any, fault: any, holdSec: any }),
  /* POST /machines/:code/mode: Engine.setMode checks the mode */
  mode: Schema.Struct({ mode: any }),
  command: Schema.Struct({ type: required('type is required'), payload: any, code: any }),
  roof: Schema.Struct({ action: required('action is required'), value: any }),
  /* POST /backfill: LiveSim.startBackfill checks the window */
  backfill: Schema.Struct({ from: any, to: any, days: any, truth: any, chunkHours: any, scenarios: any })
};
export type BodyKind = keyof typeof Bodies;
export type Body<K extends BodyKind> = Schema.Schema.Type<(typeof Bodies)[K]>;
const isObject = Schema.decodeUnknownResult(Schema.Record(Schema.String, Schema.Unknown));
const bodyDecoders: { [K in BodyKind]: (u: unknown) => Result.Result<Body<K>, Schema.SchemaError> } = {
  plant: Schema.decodeUnknownResult(Bodies.plant, opts),
  params: Schema.decodeUnknownResult(Bodies.params, opts),
  inject: Schema.decodeUnknownResult(Bodies.inject, opts),
  clear: Schema.decodeUnknownResult(Bodies.clear, opts),
  sensorFault: Schema.decodeUnknownResult(Bodies.sensorFault, opts),
  mode: Schema.decodeUnknownResult(Bodies.mode, opts),
  command: Schema.decodeUnknownResult(Bodies.command, opts),
  roof: Schema.decodeUnknownResult(Bodies.roof, opts),
  backfill: Schema.decodeUnknownResult(Bodies.backfill, opts)
};

/* a control API body, decoded; throws a 400 with the first message (as the routes did) */
export function decodeBody<K extends BodyKind>(kind: K, body: unknown): Body<K> {
  if (Result.isFailure(isObject(body))) { throw httpError(400, BODY); }
  const r = bodyDecoders[kind](body);
  if (Result.isFailure(r)) { throw httpError(400, messages(r)[0] ?? BODY); }
  return r.success;
}

/* ── the command mailbox (PLC/Cmd/Request) ── */

/* seq: a whole number ("12" or 12) that fits LastSeq, a UInt32 above the 0 it starts at; payload: an object (or array), else {} */
const MAX_SEQ = 0xFFFFFFFF;
export const SEQ_ERROR = `request needs a whole number seq (1 to ${MAX_SEQ})`;
export const isSeq = (x: unknown): boolean => (typeof x === 'number' || typeof x === 'string') && Number.isInteger(Number(x)) && Number(x) >= 1 && Number(x) <= MAX_SEQ;
const Request = Schema.Struct({
  seq: Schema.Unknown.check(Schema.makeFilter(isSeq, msg(SEQ_ERROR))),
  type: any, code: any, payload: any
});
const decodeRequestResult = Schema.decodeUnknownResult(Request, opts);
export interface MailboxRequest { seq: number; type: string; code: unknown; payload: Record<string, unknown> }

/* the envelope of a parsed mailbox write, or null (SEQ_ERROR) */
export function decodeRequest(raw: unknown): MailboxRequest | null {
  if (!raw || typeof raw !== 'object') { return null; }
  const r = decodeRequestResult(raw);
  if (Result.isFailure(r)) { return null; }
  const q = r.success;
  const payload = q.payload && typeof q.payload === 'object' ? q.payload as Record<string, unknown> : {};
  return { seq: Number(q.seq), type: String(q.type || ''), code: q.code ?? null, payload };
}

/* ── the plant state file ── */

const Seqs = Schema.Struct({ facts: Schema.optionalKey(Schema.Number), events: Schema.optionalKey(Schema.Number), cmdLastSeq: Schema.optionalKey(Schema.Number), clean: Schema.optionalKey(Schema.Boolean) });
const PlantState = Schema.Struct({
  type: Schema.optionalKey(Schema.String),
  size: Schema.optionalKey(Schema.String),
  seed: Schema.optionalKey(Schema.Union([Schema.Number, Schema.String])),
  appliedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  faultRate: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  noise: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  simTime: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  modes: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  seqs: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Seqs)))
});
export type PlantState = Schema.Schema.Type<typeof PlantState>;
export type ResumeSeqs = NonNullable<PlantState['seqs']>;
const decodePlantStateResult = Schema.decodeUnknownResult(PlantState, opts);

/* the state file's content as written by LiveSim.persist(), or null (missing, unreadable, or not that shape) */
export function decodePlantState(u: unknown): PlantState | null {
  if (!u || typeof u !== 'object') { return null; }
  const r = decodePlantStateResult(u);
  return Result.isSuccess(r) ? r.success : null;
}
