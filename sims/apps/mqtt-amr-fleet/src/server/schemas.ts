/*
 * schemas.ts — Effect Schemas for what comes in from outside the process:
 *
 *   env               BROKER_URL, REST_PORT, REST_HOST (the core reads its own PRESET, STATE_FILE, UI_PORT …)
 *   settings          the MQTT / VDA 5050 / fleet-manager settings and settings.fleet (validateSettings)
 *   tag addresses     { robot, field }, { kpi } or { fleetControl } (validateAddress)
 *   VDA 5050          the JSON of <base>/order and <base>/instantActions from a master control
 *   mission requests  <fleetTopic>/missions/request and the REST POST bodies (the fleet then checks the values)
 *   acknowledgments   <fleetTopic>-acks: Fuuz recorded a mission step
 *   offers            <fleetTopic>-orders: Fuuz's answer to a robot that asked for a mission
 *
 * Each rule carries the message the simulator reported before (tests and the UI read them). Only this file imports
 * effect: callers get string lists, a Decoded result, or a throw at start.
 */
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as SchemaIssue from 'effect/SchemaIssue';
import { BROKER_URL_RULE, isBrokerUrl } from '@fuuz-sims/mqtt-factory/src/server/conn.ts';
import { CONTROLS, DEFAULT_FLEET, MISSION_SOURCES } from '../fleet-config.ts';
import { ROBOTS } from '../site.ts';

const formatter = SchemaIssue.makeFormatterStandardSchemaV1();
const OPTS = { errors: 'all', onExcessProperty: 'ignore' } as const;

/* what the payload decoders return */
export type Decoded<A> = { ok: true; value: A } | { ok: false; error: string };

/* the messages of a failed decode, in schema order; [] when it decoded */
function messages<A>(r: Result.Result<A, Schema.SchemaError>): string[] {
  if (Result.isSuccess(r)) { return []; }
  return [...new Set(formatter(r.failure.issue).issues.map(i => i.message))];
}
function decoded<A>(r: Result.Result<A, Schema.SchemaError>): Decoded<A> {
  return Result.isSuccess(r) ? { ok: true, value: r.success } : failed(r);
}
/* the first message of a failed decode */
const failed = (r: Result.Result<unknown, Schema.SchemaError>): { ok: false; error: string } => ({ ok: false, error: messages(r)[0] ?? 'invalid' });

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const msg = (message: string) => ({ message });
/* a JSON scalar (settings come from forms and hand-edited JSON) that pred accepts; pred sees the raw value */
const Scalar = Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Null, Schema.Undefined]);
const scalar = (pred: (x: unknown) => boolean, message: string) =>
  Scalar.annotate(msg(message)).check(Schema.makeFilter(x => pred(x), msg(message)));
/* a scalar whose number (Number(x), as `+x` always read it) pred accepts */
const numeric = (pred: (n: number) => boolean, message: string) => scalar(x => pred(Number(x)), message);
type Decode = (u: unknown) => Result.Result<unknown, Schema.SchemaError>;
const rule = (key: string, s: ReturnType<typeof scalar>): Decode => Schema.decodeUnknownResult(Schema.Struct({ [key]: Schema.optionalKey(s) }), OPTS);

/* ── env ── */

export const DEFAULT_BROKER = 'mqtt://localhost:1883';
/* the URL schemes mqtt.js 5 connects with */
const BROKER_URL = /^(mqtts?|tcp|ssl|tls|wss?|wxs?|alis?):\/\/\S+$/i;
const PORT = 'REST_PORT must be a port number 0..65535 (0 = any free port)';
const Env = Schema.Struct({
  BROKER_URL: Schema.optionalKey(Schema.String.check(Schema.makeFilter(s => s === '' || BROKER_URL.test(s), msg('BROKER_URL must be an MQTT URL, e.g. mqtt://broker:1883 (mqtt, mqtts, tcp, ssl, tls, ws, wss)')))),
  REST_PORT: Schema.optionalKey(Schema.String.check(Schema.makeFilter(s => s === '' || (Number.isInteger(Number(s)) && Number(s) >= 0 && Number(s) < 65536), msg(PORT)))),
  REST_HOST: Schema.optionalKey(Schema.String)
});
const decodeEnvResult = Schema.decodeUnknownResult(Env, OPTS);
export interface FleetEnv { brokerUrl: string; restPort: number | undefined; restHost: string }

/* BROKER_URL (empty or unset = mqtt://localhost:1883), REST_PORT (empty or unset = settings.restPort), REST_HOST
   (empty or unset = 0.0.0.0); throws on a value the simulator cannot use */
export function decodeEnv(env: Readonly<Record<string, string | undefined>>): FleetEnv {
  const pick: Record<string, string> = {};
  for (const k of ['BROKER_URL', 'REST_PORT', 'REST_HOST']) { const v = env[k]; if (v !== undefined) { pick[k] = v; } }
  const r = decodeEnvResult(pick);
  if (Result.isFailure(r)) { throw new Error(messages(r).join('; ')); }
  const e = r.success;
  return { brokerUrl: e.BROKER_URL || DEFAULT_BROKER, restPort: e.REST_PORT ? +e.REST_PORT : undefined, restHost: e.REST_HOST || '0.0.0.0' };
}

/* ── settings ── */

const SEG = /^[A-Za-z0-9_.-]+$/;
const segment = (k: string) => scalar(x => SEG.test(String(x)), `${k}: one topic segment (letters, digits, _ - .)`);
/* decoded one after another, so the errors come in the order the simulator always listed them */
const SETTINGS_CHECKS: Decode[] = [
  rule('mqttVersion', numeric(n => n === 4 || n === 5, 'mqttVersion must be 4 (3.1.1) or 5')),
  rule('brokerUrl', scalar(x => !x || isBrokerUrl(String(x)), BROKER_URL_RULE)),
  rule('interfaceName', segment('interfaceName')),
  rule('majorVersion', segment('majorVersion')),
  rule('majorVersion', scalar(x => /^v\d+$/.test(String(x)), 'majorVersion must look like v2')),
  rule('stateIntervalMs', numeric(n => n >= 250 && n <= 30000, 'stateIntervalMs must be 250..30000 (VDA 5050: at least every 30 s)')),
  rule('visualizationIntervalMs', numeric(n => n >= 100, 'visualizationIntervalMs must be >= 100')),
  rule('fleetIntervalMs', numeric(n => n >= 250, 'fleetIntervalMs must be >= 250')),
  rule('fleetTopic', scalar(x => !!x && !/[+#]/.test(String(x)) && !/^\/|\/$/.test(String(x)), 'fleetTopic: a topic without + # or leading / trailing /')),
  rule('missionSource', scalar(x => MISSION_SOURCES.some(s => s === x), 'missionSource must be simulator, fuuz or manual')),
  rule('restPort', numeric(n => Number.isInteger(n) && n >= 0 && n < 65536, 'restPort must be 0..65535 (0 = off)'))
];

/* the errors of the settings with their defaults filled in (validateSettings merges them), [] when valid */
export function settingsErrors(v: Record<string, unknown>): string[] {
  return [...SETTINGS_CHECKS.flatMap(decode => messages(decode(v))), ...fleetErrors(v['fleet'])];
}

/* ── settings.fleet ── */

const FLEET_KEYS = Object.keys(DEFAULT_FLEET);
const Range = (k: string) => {
  const m = `fleet.${k} must be { min, max } with 0 <= min <= max`;
  return Schema.Struct({ min: Schema.optionalKey(Schema.Unknown), max: Schema.optionalKey(Schema.Unknown) }).annotate(msg(m))
    .check(Schema.makeFilter(o => Number(o.min) >= 0 && Number(o.max) >= Number(o.min), msg(m)));
};
/* one decoder per key of DEFAULT_FLEET: numbers >= 0, { min, max } ranges; startTime is checked below */
const FLEET_VALUE: Record<string, Decode> = {};
for (const [k, d] of Object.entries(DEFAULT_FLEET)) {
  if (typeof d === 'number') { FLEET_VALUE[k] = Schema.decodeUnknownResult(numeric(n => Number.isFinite(n) && n >= 0, `fleet.${k} must be a number >= 0`), OPTS) as Decode; }
  else if (d && typeof d === 'object') { FLEET_VALUE[k] = Schema.decodeUnknownResult(Range(k), OPTS) as Decode; }
}
const PCT = ['lowBatteryPct', 'chargeTargetPct', 'opportunityPct', 'releaseMinPct', 'criticalBatteryPct'];
const FLEET_CHECKS: Decode[] = [
  rule('startTime', scalar(x => !x || !Number.isNaN(Date.parse(String(x))), 'fleet.startTime must be an ISO date-time or empty')),
  ...PCT.map(k => rule(k, scalar(x => x === undefined || Number(x) <= 100, `fleet.${k} must be <= 100`)))
];
const decodeFleetObject = Schema.decodeUnknownResult(Schema.Record(Schema.String, Schema.Unknown).annotate(msg('fleet must be an object')));

/* the errors of settings.fleet (undefined = the defaults), in the order of its keys, then startTime and the % limits */
export function fleetErrors(f: unknown): string[] {
  if (f === undefined) { return []; }
  if (Array.isArray(f) || !isRecord(f) || Result.isFailure(decodeFleetObject(f))) { return ['fleet must be an object']; }
  const errs: string[] = [];
  for (const [k, x] of Object.entries(f)) {
    if (!FLEET_KEYS.includes(k)) { errs.push('fleet: unknown setting ' + k); continue; }
    const decode = FLEET_VALUE[k];
    if (decode) { errs.push(...messages(decode(x))); }
  }
  return [...errs, ...FLEET_CHECKS.flatMap(decode => messages(decode(f)))];
}

/* ── tag addresses ── */

export const ROBOT_FIELDS = ['State', 'Battery', 'X', 'Y', 'Speed', 'Mission', 'Charging', 'Errors'] as const;
const SERIALS = ROBOTS.map(r => r.serial);
const decodeControl = Schema.decodeUnknownResult(Schema.Literals(CONTROLS).annotate(msg('fleetControl must be one of ' + CONTROLS.join(', '))));
const decodeRobot = Schema.decodeUnknownResult(Schema.Literals(SERIALS).annotate(msg('robot must be one of ' + SERIALS.join(', '))));
const decodeField = Schema.decodeUnknownResult(Schema.Literals(ROBOT_FIELDS).annotate(msg('field must be one of ' + ROBOT_FIELDS.join(', '))));
const KPI = 'kpi must name a fleet KPI';
const decodeKpi = Schema.decodeUnknownResult(Schema.String.annotate(msg(KPI)).check(Schema.makeFilter(s => s.length > 0, msg(KPI))));

/* a tag address: { fleetControl } wins, then { robot, field }, then { kpi } */
export function addressErrors(a: Record<string, unknown>): string[] {
  if (a['fleetControl'] !== undefined) { return messages(decodeControl(a['fleetControl'])); }
  if (a['robot'] !== undefined) { return [...messages(decodeRobot(a['robot'])), ...messages(decodeField(a['field']))]; }
  if (a['kpi'] !== undefined) { return messages(decodeKpi(a['kpi'])); }
  return ['address needs robot + field, kpi, or fleetControl'];
}

/* ── MQTT / REST payloads ── */

const decodeJsonResult = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown));
/* a message body as JSON */
export function json(text: string): Decoded<unknown> {
  const r = decodeJsonResult(text);
  return Result.isSuccess(r) ? { ok: true, value: r.success } : { ok: false, error: 'invalid JSON' };
}

/* VDA 5050 order: the fleet reads orderId, orderUpdateId, each node's nodeId, sequenceId, released and actions (actionType,
   actionId), and each edge's edgeId, sequenceId, startNodeId, endNodeId and actions */
const OrderAction = Schema.Struct({ actionType: Schema.optionalKey(Schema.Unknown), actionId: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number, Schema.Null]).annotate(msg('actionId must be a string'))) })
  .annotate(msg('order actions must be objects'));
const OrderNode = Schema.Struct({ nodeId: Schema.optionalKey(Schema.Unknown), sequenceId: Schema.optionalKey(Schema.Unknown), released: Schema.optionalKey(Schema.Unknown), actions: Schema.optionalKey(Schema.Union([Schema.Array(OrderAction), Schema.Null]).annotate(msg('node actions must be a list'))) })
  .annotate(msg('order nodes must be objects'));
const OrderEdge = Schema.Struct({ edgeId: Schema.optionalKey(Schema.Unknown), sequenceId: Schema.optionalKey(Schema.Unknown), startNodeId: Schema.optionalKey(Schema.Unknown), endNodeId: Schema.optionalKey(Schema.Unknown),
  actions: Schema.optionalKey(Schema.Union([Schema.Array(Schema.Unknown), Schema.Null]).annotate(msg('edge actions must be a list'))) })
  .annotate(msg('order edges must be objects'));
const Order = Schema.Struct({
  orderId: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number, Schema.Null]).annotate(msg('orderId must be a string'))),
  orderUpdateId: Schema.optionalKey(Schema.Unknown),
  nodes: Schema.optionalKey(Schema.Unknown),
  edges: Schema.optionalKey(Schema.Union([Schema.Array(OrderEdge), Schema.Null]).annotate(msg('order edges must be a list of objects')))
});
const decodeOrderResult = Schema.decodeUnknownResult(Order, OPTS);
const decodeNodesResult = Schema.decodeUnknownResult(Schema.Array(OrderNode), OPTS);
export type VdaOrderAction = typeof OrderAction.Type;
export type VdaOrderNode = typeof OrderNode.Type;
export interface VdaOrder { orderId?: string | number | null; orderUpdateId?: unknown; nodes: readonly VdaOrderNode[]; edges?: ReadonlyArray<typeof OrderEdge.Type> | null }

/* the decoded JSON of <base>/order; a payload that is not an object, or nodes that are not a list, is an order without
   orderId / nodes (rejected as before) */
export function vdaOrder(u: unknown): Decoded<VdaOrder> {
  if (!isRecord(u)) { return { ok: true, value: { nodes: [] } }; }
  const o = decodeOrderResult(u);
  if (Result.isFailure(o)) { return failed(o); }
  const { nodes: raw, ...rest } = o.success;
  if (!Array.isArray(raw)) { return { ok: true, value: { ...rest, nodes: [] } }; }
  const n = decodeNodesResult(raw);
  if (Result.isFailure(n)) { return failed(n); }
  return { ok: true, value: { ...rest, nodes: n.success } };
}

/* VDA 5050 instantActions: actions (or instantActions), each read for actionType and actionId */
const InstantAction = Schema.Struct({ actionType: Schema.optionalKey(Schema.Unknown), actionId: Schema.optionalKey(Schema.Unknown) })
  .annotate(msg('instantActions: each action must be an object'));
const decodeInstantResult = Schema.decodeUnknownResult(Schema.Array(InstantAction).annotate(msg('instantActions: actions must be a list')), OPTS);
export type VdaInstantAction = typeof InstantAction.Type;

/* the actions of <base>/instantActions (a payload that is not an object has none) */
export function vdaInstantActions(u: unknown): Decoded<readonly VdaInstantAction[]> {
  if (!isRecord(u)) { return { ok: true, value: [] }; }
  const list = u['actions'] || u['instantActions'] || [];
  return decoded(decodeInstantResult(list));
}

/* a mission request { type, from, to, robot, priority, load, requestId }: each field a JSON scalar */
const REQUEST_FIELDS = ['type', 'from', 'to', 'robot', 'priority', 'load', 'requestId'] as const;
const field = (k: string) => Schema.optionalKey(Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Null]).annotate(msg(`${k} must be text or a number`)));
const MissionRequestSchema = Schema.Struct(Object.fromEntries(REQUEST_FIELDS.map(k => [k, field(k)])) as Record<typeof REQUEST_FIELDS[number], ReturnType<typeof field>>);
const decodeRequestResult = Schema.decodeUnknownResult(MissionRequestSchema, OPTS);
export type MissionRequest = typeof MissionRequestSchema.Type;

/* a mission request body; anything but an object (a list too) is an empty request, as before */
export function missionRequest(u: unknown): Decoded<MissionRequest> {
  return decoded(decodeRequestResult(isRecord(u) ? u : {}));
}

/* the Fuuz flow's answer to a robot that asked { needId, startedAt, answeredAt, waiting, reason, mission: null | { id, fuuzId, ...a mission request } } */
const OfferedMission = Schema.Struct({ id: Schema.String.check(Schema.makeFilter(s => /^[A-Za-z0-9_-]{1,40}$/.test(s), msg('mission.id: letters, digits, _ and -'))), fuuzId: Schema.String, ...MissionRequestSchema.fields });
const OfferText = Schema.optionalKey(Schema.Union([Schema.String, Schema.Null]).annotate(msg('startedAt, answeredAt and reason must be text')));
const MissionOfferSchema = Schema.Struct({
  needId: Schema.String, startedAt: OfferText, answeredAt: OfferText, reason: OfferText,
  waiting: Schema.optionalKey(Schema.Union([Schema.Number, Schema.Null]).annotate(msg('waiting must be a number'))),
  mission: Schema.optionalKey(Schema.Union([OfferedMission, Schema.Null]))
}).annotate(msg('an answer needs needId, and a mission needs id and fuuzId'));
const decodeOfferResult = Schema.decodeUnknownResult(MissionOfferSchema, OPTS);
export type MissionOffer = typeof MissionOfferSchema.Type;
export function missionOffer(u: unknown): Decoded<MissionOffer> {
  if (!isRecord(u) || typeof u['needId'] !== 'string') { return { ok: false, error: 'an answer needs needId (text)' }; }
  const m = u['mission'];
  if (m && (!isRecord(m) || typeof m['id'] !== 'string' || typeof m['fuuzId'] !== 'string')) { return { ok: false, error: 'a mission needs id and fuuzId (text)' }; }
  return decoded(decodeOfferResult(u));
}

/* the acknowledgment of a mission step { missionId, seq, startedAt, answeredAt, ok, error }: the last four from the Fuuz flow */
const Text = Schema.optionalKey(Schema.Union([Schema.String, Schema.Null]).annotate(msg('startedAt, answeredAt and error must be text')));
const MissionAckSchema = Schema.Struct({
  missionId: Schema.String, seq: Schema.Number,
  startedAt: Text, answeredAt: Text, error: Text, ok: Schema.optionalKey(Schema.Boolean.annotate(msg('ok must be true or false')))
}).annotate(msg('an acknowledgment needs missionId and seq'));
const decodeAckResult = Schema.decodeUnknownResult(MissionAckSchema, OPTS);
export type MissionAck = typeof MissionAckSchema.Type;
export function missionAck(u: unknown): Decoded<MissionAck> {
  if (!isRecord(u) || typeof u['missionId'] !== 'string' || typeof u['seq'] !== 'number') { return { ok: false, error: 'an acknowledgment needs missionId (text) and seq (a number)' }; }
  return decoded(decodeAckResult(u));
}
