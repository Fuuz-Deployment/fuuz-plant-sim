/*
 * fleet.ts — the AMR fleet and its fleet manager, as one app-level runtime on top of sim-core.
 *
 * Like the auto plant's PlantRuntime it lives beside the protocol layer: the MQTT publisher (server/) reads the
 * robots, missions and KPIs from here and builds VDA 5050 / fleet messages; the runtime also writes a summary into
 * core tags (source 'model') so the config UI shows the fleet, and reacts to the scenario control tags
 * (address { fleetControl }). PROTOCOL.md § 3 describes the model.
 *
 * Fleet manager:  mission generator (Poisson per template, demand %) → queue → dispatcher (nearest available robot
 *                 of a compatible type with battery) → per-stop route on the site graph (Dijkstra, penalised by
 *                 occupied nodes, closed aisles excluded) → VDA 5050 order (nodes / edges / pick, drop, startCharging).
 * Traffic:        node reservations (a robot holds its node, both ends of its edge and up to `horizon` nodes ahead);
 *                 a station is claimed by the one robot heading for it. Waits → re-route → give way → deadlock alarm.
 * Robot:          accel / decel / corner speed limits, battery drain by speed and load, charging and opportunity
 *                 charging, e-stops, protective-field obstacles, localization loss, drive faults, low battery.
 * Time:           simulated seconds (sim.simT, so the core's timeFactor applies), sub-steps of 0.25 s.
 */
import type { Rng, SettingsEvent, Simulator, StructureEvent, ValueChange } from '@fuuz-sims/sdk';
import { SITE, TYPES, ROBOTS, MISSIONS, nodeById, stationById } from './site.ts';
import type { LoadType, MissionTemplate, RobotKind, RobotType, SiteNode, StationKind, StopAction } from './site.ts';
import { CONTROLS, DEFAULT_FLEET } from './fleet-config.ts';
import type { FleetConfig, MinMax } from './fleet-config.ts';
import { missionRequest } from './server/schemas.ts';
import type { VdaOrder } from './server/schemas.ts';

export { CONTROLS, DEFAULT_FLEET };
export type { FleetConfig, MinMax };

/* a mission type: a WMS template (MISSIONS) or one a user requests by hand (REQUEST_TYPES) */
export interface MissionDef { name: string; types: RobotKind[]; priority: number; slaS: number; needs?: string[]; stops?: MissionTemplate['stops']; ratePerH?: number }
/* mission types a user (dashboard, REST, MQTT) can request by hand, besides the WMS templates in MISSIONS */
export const REQUEST_TYPES: Record<string, MissionDef & { needs: string[] }> = {
  transport: { name: 'Transport (pick up and drop)', types: ['pallet', 'cart', 'tugger'], priority: 2, slaS: 900, needs: ['from', 'to'] },
  charge: { name: 'Send to charger', types: ['pallet', 'cart', 'tugger'], priority: 1, slaS: 900, needs: ['robot'] },
  park: { name: 'Send to parking', types: ['pallet', 'cart', 'tugger'], priority: 3, slaS: 900, needs: ['robot'] }
};
/* stations a transport can pick up at or drop at */
export const PICKDROP: StationKind[] = ['receiving', 'shipping', 'rack', 'pack', 'kit', 'line'];
export const LOADS = ['P-10422 Gearbox housing', 'P-20817 Wiring harness kit', 'P-31005 Seat frame', 'P-40233 Fastener bins', 'P-51190 Display module', 'P-60047 Packaging cartons', 'EPAL mixed SKU', 'Empty cart'];
/* mission lifecycle (phase), as the fleet manager reports it */
export const PHASES: readonly string[] = ['QUEUED', 'ASSIGNED', 'TO_SOURCE', 'LOADING', 'TO_DESTINATION', 'UNLOADING', 'TO_CHARGER', 'TO_PARKING', 'DONE', 'FAILED', 'CANCELLED'];
export const STATES: readonly string[] = ['IDLE', 'MOVING', 'WAITING', 'PICKING', 'DROPPING', 'TO_CHARGER', 'CHARGING', 'PARKING', 'PAUSED', 'OBSTACLE', 'ESTOP', 'LOST', 'FAULT'];

const DRIVE_FAULTS = ['Traction motor overcurrent (left wheel)', 'Drive controller CAN timeout', 'Lift actuator overload', 'Wheel encoder mismatch', 'Safety PLC watchdog', 'Bumper switch stuck'];
const AISLE_REASONS = ['Spill clean-up', 'Forklift working the aisle', 'Rack inspection', 'Pallet dropped in aisle', 'Maintenance crew'];

/* ── the fleet's state ── */

export interface Stop { station: string; action: StopAction }
export interface Mission {
  id: string; type: string; name: string; priority: number; stops: Stop[]; created: number; due: number;
  robot: string | null; leg: number; state: string; assignedAt: number | null; startedAt: number | null; attempts: number;
  source: string; types: RobotKind[]; phase: string; times: Record<string, string>;
  /* requested missions only (a template mission has no pinned key: the WMS may re-slot it) */
  pinned?: string | null; load?: string | null; requestId?: string | null;
  doneAt?: number;
}
export interface DoneMission {
  id: string; type: string; name: string; robot: string; result: string; durationS: number; onTime: boolean; doneAt: string; stops: string[];
  phase: string; source: string; requestId: string | null; load: string | null; times: Record<string, string>;
}
export type OrderActionType = 'pick' | 'drop' | 'startCharging';
/* a robot's task: drive to dest and run action there */
export type Task =
  | { kind: 'mission'; mission: Mission; dest: string; action: StopAction }
  | { kind: 'charge' | 'park'; dest: string; action: 'startCharging' | null }
  | { kind: 'order'; orderId: string; dest: string; action: OrderActionType | null; actionId: string | number | null | undefined };
export interface OrderAction { actionId: string | number; actionType: OrderActionType; nodeId: string; status: string; blockingType: 'HARD' }
export interface Order {
  orderId: string; orderUpdateId: number; baseSeq: number;
  nodes: Array<{ nodeId: string; sequenceId: number }>;
  edges: Array<{ edgeId: string | undefined; sequenceId: number; startNodeId: string; endNodeId: string }>;
  actions: OrderAction[]; done: boolean;
}
export interface Segment { from: string; to: string; len: number; s: number }
export type Wait =
  | { since: number; for: 'station' | 'route'; what: string; reslotted?: boolean }
  | { since: number; for: 'traffic'; what: string; by: string | undefined; step: number };
export interface Load { loadId: string; loadType: LoadType; weight: number }
export interface InstantState { actionId: string; actionType: string; actionStatus: string; resultDescription?: string | undefined }
export interface Robot {
  i: number; serial: string; type: RobotKind; T: RobotType;
  x: number; y: number; theta: number; v: number; node: string; seq: number; seg: Segment | null; route: string[];
  battery: number; soh: number; charging: boolean; cycles: number;
  task: Task | null; mission: Mission | null; handling: { action: 'pick' | 'drop'; left: number; actionId: string | number | undefined } | null;
  loads: Load[]; order: Order | null; instant: InstantState[]; wait: Wait | null;
  estop: { until: number; by: string } | null;
  obstacle: { until: number; since: number; replanned: boolean; edge: string | undefined } | null;
  lost: { until: number; since: number } | null;
  fault: { since: number; until: number; text: string; code: string } | null;
  paused: boolean; mode: string; lowWarned: boolean;
  distance: number; busyS: number; missionsDone: number; idleSince: number; state: string; stateSince: number;
  next: { estop: number; obstacle: number; lost: number; fault: number };
  locScore: number; avoid: Map<string, number>;
  offLane?: boolean;
  orderError?: { errorType: string; text: string; orderId: string; until: number } | null;
}
export interface FleetEvent { timestamp: string; level: string; type: string; robot: string | null; missionId: string | null | undefined; text: string }
export interface VdaError { errorType: string; errorLevel: string; errorDescription: string; errorReferences: Array<{ referenceKey: string; referenceValue: string | undefined }> }
export type MissionRequestResult =
  | { accepted: true; missionId: string; requestId: string | null; mission: ReturnType<FleetRuntime['missionView']> }
  | { accepted: false; reason: string; requestId: unknown };
/* what the runtime tells its listeners (the publisher): an event, a robot worth a VDA state now, a mission change */
export type FleetSignal = ['event', FleetEvent] | ['robot', Robot] | ['mission', Mission];
export type FleetListener = (...a: FleetSignal) => void;

const r1 = (x: number): number => Math.round(x * 10) / 10;
const r2 = (x: number): number => Math.round(x * 100) / 100;
const r3 = (x: number): number => Math.round(x * 1000) / 1000;
const num = (v: unknown, d: number): number => (v !== '' && v !== null && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : d);
interface XY { x: number; y: number }
const dist = (a: XY, b: XY): number => Math.hypot(a.x - b.x, a.y - b.y);
const ang = (a: XY, b: XY): number => Math.atan2(b.y - a.y, b.x - a.x);
const wrap = (a: number): number => Math.atan2(Math.sin(a), Math.cos(a));
/* a node of the site graph (ids from the graph itself, or checked against it) */
const nd = (id: string): SiteNode => nodeById[id]!;

/* graph */
const ADJ = new Map<string, Array<{ to: string; len: number; id: string }>>(SITE.nodes.map(n => [n.id, []]));
const EDGE_OF = new Map<string, string>();
for (const e of SITE.edges) {
  const len = dist(nd(e.a), nd(e.b));
  ADJ.get(e.a)!.push({ to: e.b, len, id: e.id }); ADJ.get(e.b)!.push({ to: e.a, len, id: e.id });
  EDGE_OF.set(e.a + '>' + e.b, e.id); EDGE_OF.set(e.b + '>' + e.a, e.id);
}
export const edgeId = (a: string, b: string): string | undefined => EDGE_OF.get(a + '>' + b);
/* holding spots: aisle nodes that are not the access node of a station (a robot waiting there blocks no station) */
const ACCESS = new Set(SITE.stations.map(s => s.from));
export const HOLD = new Set(SITE.nodes.filter(n => !n.station && !ACCESS.has(n.id)).map(n => n.id));

/* Event rate per hour, exponentially weighted (tau s), seeded at perHour. */
class Rate {
  tau: number; acc: number;
  constructor(tau: number, perHour: number) { this.tau = tau; this.acc = (perHour * tau) / 3600; }
  time(dt: number): void { this.acc *= Math.exp(-dt / this.tau); }
  add(n = 1): void { this.acc += n; }
  get perHour(): number { return (this.acc / this.tau) * 3600; }
}
/* exponentially weighted mean of events */
class Mean { v: number; a: number; constructor(v: number, a = 0.08) { this.v = v; this.a = a; } add(x: number): void { this.v += (x - this.v) * this.a; } }

interface Stats {
  completed: number; failed: number; late: number; distance: number; energyKwh: number; trafficWaits: number;
  mph: Rate; waitsPh: Rate; onTime: Mean; missionS: Mean; queueS: Mean; util: number;
}

export class FleetRuntime {
  sim: Simulator;
  rng: Rng;
  timer: NodeJS.Timeout | null;
  listeners: Set<FleetListener>;
  _last: Map<string, unknown>;
  onValues: (batch: ValueChange[]) => void;
  onReload: (e: StructureEvent) => void;
  onSettings: (e: SettingsEvent) => void;
  _alarmText?: Record<string, string | null>;
  /* set by reset() */
  lastSim!: number;
  epoch!: number;
  now!: number;
  locks!: Map<string, string>;
  claims!: Map<string, string>;
  blocked!: Map<string, { reason: string; until: number; since: number }>;
  chargerDown!: Map<string, number>;
  queue!: Mission[];
  active!: Map<string, Mission>;
  done!: DoneMission[];
  events!: FleetEvent[];
  mSeq!: number;
  oSeq!: number;
  stats!: Stats;
  robots!: Robot[];
  nextGen!: Record<string, number>;
  nextAisle!: number;
  nextCharger!: number;
  shift!: { serial: number; letter: string | undefined; inShift: number; start: string };
  shiftKey?: number;
  deadlockUntil?: number;

  constructor(sim: Simulator) {
    this.sim = sim;
    this.rng = sim.rng.fork('fleet');
    this.timer = null;
    this.listeners = new Set();   /* (kind, payload) => void: 'event', 'robot' (state change worth a VDA state now) */
    this._last = new Map();
    this.onValues = batch => { for (const v of batch) { if (v.source !== 'model') { this.control(v.id, v.value); } } };
    this.onReload = e => { if (e.op === 'reload') { this.reset(); } };
    this.onSettings = e => { if (JSON.stringify(e.settings?.fleet) !== JSON.stringify(e.prev?.fleet)) { this.reset(); } };
    sim.on('values', this.onValues);
    sim.on('structure', this.onReload);
    sim.on('settings', this.onSettings);
    this.reset();
  }

  /* settings.fleet over the defaults (validateSettings checked it) */
  get cfg(): FleetConfig { return { ...DEFAULT_FLEET, ...((this.sim.cfg.settings?.['fleet'] || {}) as Partial<FleetConfig>) }; }
  on(fn: FleetListener): () => boolean { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(...a: FleetSignal): void { for (const fn of this.listeners) { try { fn(...a); } catch { /* listener bug */ } } }

  /* ── plumbing ── */
  uni(a: number, b: number): number { return this.rng.uniform(a, b); }
  range(r: MinMax): number { return this.uni(r.min, r.max); }
  exp(mean: number): number { return this.rng.exp(Math.max(1, mean)); }
  iso(simS: number = this.now): string { return new Date(this.epoch + simS * 1000).toISOString(); }
  ms(simS: number = this.now): number { return Math.round(this.epoch + simS * 1000); }
  raise(id: string, text?: string): void { try { this.sim.raiseAlarm(id, text ? { text } : undefined); } catch { /* not in the catalog */ } }
  clearAlarm(id: string): void { try { if (this.sim.alarms.list().some(a => a.active && a.id === id)) { this.sim.clearAlarm(id); } } catch { /* ignore */ } }
  w(id: string, value: unknown): void {
    if (!this.sim.tag(id)) { return; }
    if (Object.is(this._last.get(id), value)) { return; }
    this._last.set(id, value);
    try { this.sim.write(id, value, 'model'); } catch { /* tag removed or retyped */ }
  }
  event(level: string, type: string, text: string, robot: Robot | null = null, missionId: string | null | undefined = null): void {
    const e: FleetEvent = { timestamp: this.iso(), level, type, robot: robot?.serial || null, missionId, text };
    this.events.push(e); if (this.events.length > 100) { this.events.shift(); }
    if (this.sim.log.on) { this.sim.log.add({ dir: 'info', summary: `fleet ${level}: ${text}` }); }
    this.emit('event', e);
  }

  /* ── state ── */
  reset(): void {
    const c = this.cfg;
    this.lastSim = this.sim.simT;
    this.epoch = ((c.startTime ? Date.parse(c.startTime) : 0) || this.sim.clock?.() || Date.now()) - this.sim.simT * 1000;
    this.now = this.sim.simT;
    this.locks = new Map();      /* aisle nodeId -> serial (intersection locks) */
    this.claims = new Map();     /* stationId -> serial */
    this.blocked = new Map();    /* edgeId -> { reason, until } */
    this.chargerDown = new Map(); /* stationId -> until */
    this.queue = []; this.active = new Map(); this.done = []; this.events = this.events || [];
    this.mSeq = 1000 + Math.floor(this.rng.next() * 8000);
    this.oSeq = 1;
    this.stats = {
      completed: 0, failed: 0, late: 0, distance: 0, energyKwh: 0, trafficWaits: 0,
      mph: new Rate(3600, 110), waitsPh: new Rate(3600, 8), onTime: new Mean(0.95, 0.05), missionS: new Mean(205), queueS: new Mean(45), util: 0.55
    };
    this.robots = ROBOTS.map((d, i) => {
      const T = TYPES[d.type], at = nd(d.home);
      const r: Robot = {
        i, serial: d.serial, type: d.type, T, x: at.x, y: at.y, theta: this.homeTheta(d.home), v: 0, node: d.home, seq: 0, seg: null, route: [],
        battery: r1(this.range(c.batteryStart)), soh: r1(this.uni(86, 99)), charging: false, cycles: Math.floor(this.uni(150, 900)),
        task: null, mission: null, handling: null, loads: [], order: null, instant: [], wait: null,
        estop: null, obstacle: null, lost: null, fault: null, paused: false, mode: 'AUTOMATIC', lowWarned: false,
        distance: 0, busyS: 0, missionsDone: 0, idleSince: 0, state: 'IDLE', stateSince: 0,
        next: { estop: this.exp(c.estopMtbfS), obstacle: this.exp(c.obstacleMtbfS), lost: this.exp(c.locLossMtbfS), fault: this.exp(c.driveFaultMtbfS) },
        locScore: r3(this.uni(0.86, 0.97)), avoid: new Map()
      };
      this.claims.set(d.home, d.serial);
      return r;
    });
    /* robots that start on a charger and need it are charging */
    for (const r of this.robots) { if (stationById[r.node]?.kind === 'charger' && r.battery < c.chargeTargetPct) { r.charging = true; } }
    this.nextGen = Object.fromEntries(Object.keys(MISSIONS).map(k => [k, this.genGap(k)]));
    this.nextAisle = this.exp(c.aisleBlockMtbfS);
    this.nextCharger = this.exp(c.chargerFaultMtbfS);
    this.clock();
    this.seedShift();
    for (let k = 0; k < 4; k++) { this.newMission(Object.keys(MISSIONS)[k % 5]!); }
    this._last.clear();
    for (const a of ['AMR_ESTOP', 'AMR_LOCALIZATION', 'AMR_DRIVE_FAULT', 'AMR_LOW_BATTERY', 'AISLE_BLOCKED', 'CHARGER_FAULT', 'TRAFFIC_DEADLOCK', 'MISSION_QUEUE_LATE']) { this.clearAlarm(a); }
    this.publishTags();
  }

  homeTheta(id: string): number { const s = stationById[id]; if (!s) { return 0; } return r3(ang(s, nd(s.from))); }

  /* ── shift clock: 3 × 8 h from 06:00 plant time; counters reset at shift change ── */
  clock(): void {
    const c = this.cfg;
    const localS = (this.epoch + this.now * 1000) / 1000 + c.utcOffsetH * 3600;
    const len = c.shiftHours * 3600, rel = localS - c.firstShiftStartH * 3600;
    const serial = Math.floor(rel / len);
    const perDay = Math.max(1, Math.round(24 / c.shiftHours));
    this.shift = { serial, letter: 'ABCDEFGH'[((serial % perDay) + perDay) % perDay], inShift: rel - serial * len,
      start: new Date((serial * len + c.firstShiftStartH * 3600 - c.utcOffsetH * 3600) * 1000).toISOString() };
    if (this.shiftKey !== undefined && this.shiftKey !== serial) {
      Object.assign(this.stats, { completed: 0, failed: 0, late: 0, distance: 0, energyKwh: 0, trafficWaits: 0 });
      this.event('INFO', 'shift', `Shift ${this.shift.letter} started`);
    }
    this.shiftKey = serial;
  }

  /* joined mid-shift: counters as if the shift had run normally so far */
  seedShift(): void {
    const h = this.shift.inShift / 3600, s = this.stats;
    s.completed = Math.floor(h * 110); s.failed = Math.floor(h * 0.6); s.late = Math.floor(s.completed * 0.05);
    s.distance = h * 10 * 0.55 * 1.3 * 3600; s.energyKwh = h * 10 * 0.45; s.trafficWaits = Math.floor(h * 8);
  }

  genGap(k: string): number {
    const c = this.cfg, t = MISSIONS[k]!;
    /* settings.fleet.demandPct x the Sim_DemandPct control (both % of the templates' ratePerH) */
    const rate = (t.ratePerH * (Math.max(0, num(c.demandPct, 100)) / 100) * Math.max(0, num(this.controlValue('DemandPct', 100), 100))) / 100;
    return rate > 0 ? this.exp(3600 / rate) : 1e9;
  }

  newMission(k: string, opts: { priority?: number; source?: string } = {}): Mission | null {
    const t = MISSIONS[k];
    if (!t) { return null; }
    if (this.queue.length >= this.cfg.maxQueue) { return null; }
    const stops = t.stops.map(([opts_, action]): Stop => ({ station: opts_[Math.floor(this.rng.next() * opts_.length)]!, action }));
    const m: Mission = { id: 'M-' + this.mSeq++, type: k, name: t.name, priority: opts.priority || t.priority, stops, created: this.now, due: this.now + t.slaS,
      robot: null, leg: 0, state: 'QUEUED', assignedAt: null, startedAt: null, attempts: 0, source: opts.source || 'WMS', types: t.types, phase: 'QUEUED', times: { QUEUED: this.iso() } };
    this.queue.push(m);
    return m;
  }

  setPhase(m: Mission | null | undefined, phase: string): void {
    if (!m || m.phase === phase) { return; }
    m.phase = phase; m.times ||= {}; m.times[phase] = this.iso();
    this.emit('mission', m);
  }

  /* Pick lists for a mission request: what a user can choose on this site, and what each type needs. */
  requestOptions() {
    const all: Record<string, MissionDef & { manual?: boolean }> = { ...Object.fromEntries(Object.entries(REQUEST_TYPES).map(([id, t]) => [id, { ...t, manual: true }])), ...MISSIONS };
    return {
      types: Object.entries(all).map(([id, t]) => ({ id, name: t.name, robotTypes: t.types, priority: t.priority, slaS: t.slaS, needs: t.needs || [], template: !t.manual,
        stops: t.stops ? t.stops.map(([o, a]) => ({ action: a, stations: o })) : undefined })),
      stations: SITE.stations.map(x => ({ id: x.id, name: x.name, kind: x.kind, pickDrop: PICKDROP.includes(x.kind), out: x.kind === 'charger' && this.chargerDown.has(x.id) })),
      robots: this.robots.map(r => ({ serial: r.serial, type: r.type, model: r.T.seriesName, state: r.state, battery: Math.round(r.battery), available: !r.fault && !r.estop && !r.lost })),
      priorities: [{ value: 1, label: '1 · urgent' }, { value: 2, label: '2 · normal' }, { value: 3, label: '3 · low' }],
      loads: LOADS
    };
  }

  /* A mission request from a user (dashboard through Fuuz, REST, MQTT): validated, then queued for the dispatcher.
     req { type, from, to, robot ('any' or a serial), priority 1-3, load, requestId }. Returns { accepted, missionId, mission }
     or { accepted: false, reason }. */
  requestMission(body: unknown = {}, source = 'REST'): MissionRequestResult {
    const c = this.cfg;
    const raw = body && typeof body === 'object' ? (body as { requestId?: unknown }).requestId : undefined;
    const reject = (reason: string): MissionRequestResult => { this.event('WARNING', 'request', `Mission request from ${source} rejected: ${reason}`); return { accepted: false, reason, requestId: raw || null }; };
    const decoded = missionRequest(body);
    if (!decoded.ok) { return reject(decoded.error); }
    const req = decoded.value;
    const str = (v: unknown): string => (v === undefined || v === null ? '' : String(v).trim());
    const type = str(req.type), def: MissionDef | undefined = REQUEST_TYPES[type] || MISSIONS[type];
    if (!def) { return reject(`unknown mission type "${type}"; one of ${[...Object.keys(REQUEST_TYPES), ...Object.keys(MISSIONS)].join(', ')}`); }
    let priority = def.priority;
    if (str(req.priority)) { priority = Number(req.priority); if (![1, 2, 3].includes(priority)) { return reject('priority must be 1, 2 or 3'); } }
    const load = str(req.load);
    if (load && (load.length > 40 || !/^[A-Za-z0-9 ._/()-]+$/.test(load))) { return reject('load: up to 40 letters, digits, spaces and . _ / ( ) -'); }
    if (this.queue.length >= c.maxQueue) { return reject(`the mission queue is full (${c.maxQueue})`); }
    const rs = str(req.robot);
    let robot: Robot | null = null;
    if (rs && rs.toLowerCase() !== 'any') {
      robot = this.robots.find(r => r.serial === rs.toUpperCase()) ?? null;
      if (!robot) { return reject(`unknown robot ${rs}`); }
      if (!def.types.includes(robot.type)) { return reject(`${robot.serial} is a ${robot.type} robot; a ${def.name} needs a ${def.types.join(' or ')} robot`); }
      if (robot.fault || robot.estop || robot.lost) { return reject(`${robot.serial} is not available: ${robot.fault ? 'faulted (' + robot.fault.code + ')' : robot.estop ? 'emergency stop' : 'localization lost'}`); }
      if (type !== 'charge' && robot.battery < c.lowBatteryPct + 3) { return reject(`${robot.serial} battery is low (${Math.round(robot.battery)} %); send it to a charger first`); }
    } else if (def.needs?.includes('robot')) { return reject(`choose a robot to ${type === 'charge' ? 'charge' : 'park'}`); }
    else if (!this.robots.some(r => def.types.includes(r.type) && !r.fault && !r.estop && !r.lost)) { return reject(`no ${def.types.join(' or ')} robot is available (all faulted, e-stopped or lost)`); }
    const station = (v: unknown, kinds: StationKind[], what: string): { err: string; id?: undefined } | { id: string; err?: undefined } => {
      const id = str(v).toUpperCase(), st = stationById[id];
      if (!id) { return { err: `choose a ${what}` }; }
      if (!st) { return { err: `unknown station ${id}` }; }
      if (!kinds.includes(st.kind)) { return { err: `${id} (${st.kind}) cannot be a ${what}` }; }
      return { id };
    };
    let stops: Stop[];
    if (type === 'transport') {
      const a = station(req.from, PICKDROP, 'source station'), b = station(req.to, PICKDROP, 'destination station');
      if (a.err !== undefined) { return reject(a.err); }
      if (b.err !== undefined) { return reject(b.err); }
      if (a.id === b.id) { return reject('source and destination are the same station'); }
      stops = [{ station: a.id, action: 'pick' }, { station: b.id, action: 'drop' }];
    } else if (type === 'charge' || type === 'park') {
      const kind = type === 'charge' ? 'charger' : 'park';
      let to: string | null = str(req.to).toUpperCase();
      if (to) {
        const b = station(to, [kind], type === 'charge' ? 'charger' : 'parking spot');
        if (b.err !== undefined) { return reject(b.err); }
        if (type === 'charge' && this.chargerDown.has(to)) { return reject(`${to} is out of service`); }
      } else {
        to = this.freeSpot(robot, kind);
        if (!to) { return reject(`no free ${type === 'charge' ? 'charger' : 'parking spot'}`); }
      }
      stops = [{ station: to, action: type === 'charge' ? 'startCharging' : null }];
    } else {
      stops = (def.stops || []).map(([o, action]): Stop => ({ station: o[Math.floor(this.rng.next() * o.length)]!, action }));
    }
    const m: Mission = { id: 'M-' + this.mSeq++, type, name: def.name, priority, stops, created: this.now, due: this.now + def.slaS, robot: null, leg: 0, state: 'QUEUED',
      assignedAt: null, startedAt: null, attempts: 0, source, types: def.types, pinned: robot?.serial || null, load: load || null, requestId: str(req.requestId) || null,
      phase: 'QUEUED', times: { QUEUED: this.iso() } };
    this.queue.push(m);
    this.event('INFO', 'request', `${m.id} ${m.name} requested by ${source}: ${m.stops.map(x => x.station).join(' → ')}${m.pinned ? ' on ' + m.pinned : ''}${load ? ' · ' + load : ''}`, robot, m.id);
    this.emit('mission', m);
    return { accepted: true, missionId: m.id, requestId: m.requestId ?? null, mission: this.missionView(m) };
  }

  /* ── controls (scenarios, tests) ── */
  robotOf(v: unknown): Robot | null {
    if (v === '' || v === null || v === undefined) { return null; }
    const s = String(v).trim();
    if (s.toLowerCase() === 'random') { return this.robots[Math.floor(this.rng.next() * this.robots.length)]!; }
    return this.robots.find(r => r.serial === s.toUpperCase()) || (/^\d+$/.test(s) ? this.robots[+s - 1] : null) || null;
  }
  controlValue(k: string, d: unknown): unknown { const t = this.sim.tags().find(x => x.address?.['fleetControl'] === k); return t ? this.sim.get(t.id)?.value : d; }

  control(id: string, value: unknown): void {
    const t = this.sim.tag(id);
    const k = t?.address?.['fleetControl'];
    if (!k || value === '' || value === 0 || value === null) { return; }
    const reset = () => setImmediate(() => { try { this.sim.write(id, typeof value === 'string' ? '' : 0, 'model'); } catch { /* gone */ } });
    const r = this.robotOf(value);
    switch (k) {
      case 'EStop': if (r) { this.doEstop(r); reset(); } break;
      case 'Obstacle': if (r) { this.doObstacle(r, 60); reset(); } break;
      case 'LocalizationLoss': if (r) { this.doLost(r); reset(); } break;
      case 'DriveFault': if (r) { this.doFault(r); reset(); } break;
      case 'LowBattery': if (r) { r.battery = Math.min(r.battery, 14); r.lowWarned = false; reset(); } break;
      case 'BlockAisle': { this.blockAisle(String(value)); reset(); break; }
      case 'ChargerFault': { const ch = /^CHG-\d$/i.test(String(value)) ? String(value).toUpperCase() : 'CHG-' + (num(value, 1)); if (stationById[ch]) { this.chargerFault(ch); } reset(); break; }
      case 'ClearFaults': this.clearAll(); reset(); break;
      case 'Mission': { const m = this.newMission(String(value), { priority: 1, source: 'UI' }); if (m) { this.event('INFO', 'mission', `${m.id} ${m.name} requested (${m.stops.map(s => s.station).join(' → ')})`, null, m.id); } reset(); break; }
      default: break;   /* DemandPct is read where it applies */
    }
  }

  clearAll(): void {
    for (const r of this.robots) {
      r.estop = null; r.obstacle = null; r.fault = null; r.paused = false; r.mode = 'AUTOMATIC';
      if (r.lost) { this.relocalize(r, 'fault reset'); }
    }
    for (const e of [...this.blocked.keys()]) { this.blocked.delete(e); }
    this.chargerDown.clear();
    this.event('INFO', 'reset', 'All faults cleared');
  }

  /* ── faults ── */
  doEstop(r: Robot, by = 'operator'): void {
    if (r.estop) { return; }
    r.estop = { until: this.now + this.range(this.cfg.estopResetS), by };
    r.v = 0;
    this.event('ERROR', 'estop', `${r.serial}: emergency stop pressed (${by})`, r, r.mission?.id);
    this.emit('robot', r);
  }
  doObstacle(r: Robot, maxS?: number): void {
    if (r.obstacle || !r.seg) { return; }
    r.obstacle = { until: this.now + Math.min(maxS ?? 1e9, this.range(this.cfg.obstacleClearS)), since: this.now, replanned: false, edge: edgeId(r.seg.from, r.seg.to) };
    this.event('WARNING', 'obstacle', `${r.serial}: protective field violated, obstacle in path on ${r.obstacle.edge}`, r, r.mission?.id);
    this.emit('robot', r);
  }
  doLost(r: Robot): void {
    if (r.lost) { return; }
    r.lost = { until: this.now + this.range(this.cfg.locRecoverS), since: this.now };
    r.locScore = r3(this.uni(0.08, 0.3)); r.v = 0;
    this.event('ERROR', 'localization', `${r.serial}: localization lost (scan match score ${r.locScore})`, r, r.mission?.id);
    this.emit('robot', r);
  }
  relocalize(r: Robot, how: string): void {
    if (!r.lost) { return; }
    r.lost = null; r.locScore = r3(this.uni(0.86, 0.97)); r.mode = 'AUTOMATIC';
    this.event('INFO', 'localization', `${r.serial}: position re-initialized (${how})`, r);
    this.emit('robot', r);
  }
  doFault(r: Robot): void {
    if (r.fault) { return; }
    const text = DRIVE_FAULTS[Math.floor(this.rng.next() * DRIVE_FAULTS.length)]!;
    r.fault = { since: this.now, until: this.now + this.range(this.cfg.repairS), text, code: 'DRV-' + (100 + Math.floor(this.rng.next() * 60)) };
    r.v = 0; r.mode = 'SERVICE';
    this.event('ERROR', 'fault', `${r.serial}: drive fault ${r.fault.code} ${text}; service called`, r, r.mission?.id);
    /* a mission not yet loaded goes back to the queue for another robot */
    if (r.mission && !r.loads.length) { this.requeue(r, 'robot faulted'); }
    this.emit('robot', r);
  }
  requeue(r: Robot, why: string): void {
    const m = r.mission;
    if (!m) { return; }
    m.robot = null; m.state = 'QUEUED'; m.leg = 0; m.attempts++;
    this.setPhase(m, 'QUEUED');
    this.active.delete(m.id);
    this.queue.unshift(m);
    this.event('WARNING', 'mission', `${m.id} re-queued: ${why}`, r, m.id);
    r.mission = null;
    this.setTask(r, null);
  }
  blockAisle(spec: string): void {
    let e: string | null | undefined = null;
    const m = /^([A-Z0-9-]+)\s*[-–>]\s*([A-Z0-9-]+)$/i.exec(spec.trim());
    const pair = m ? [m[1]!.toUpperCase(), m[2]!.toUpperCase()] as const : null;
    if (pair) { e = edgeId(pair[0], pair[1]); }
    if (!e) {
      const aisle = SITE.edges.filter(x => !nd(x.a).station && !nd(x.b).station && !this.blocked.has(x.id) && !/W\d/.test(x.id));
      e = aisle[Math.floor(this.rng.next() * aisle.length)]?.id;
    }
    if (!e) { return; }
    const reason = AISLE_REASONS[Math.floor(this.rng.next() * AISLE_REASONS.length)]!;
    this.blocked.set(e, { reason, until: this.now + this.range(this.cfg.aisleBlockS), since: this.now });
    this.event('WARNING', 'aisle', `Aisle ${e.slice(2)} closed: ${reason}`);
    for (const r of this.robots) { if (r.route.length && this.routeUses(r, e)) { this.replan(r, 'aisle closed'); } }
  }
  chargerFault(ch: string): void {
    if (this.chargerDown.has(ch)) { return; }
    this.chargerDown.set(ch, this.now + this.range(this.cfg.chargerRepairS));
    this.event('WARNING', 'charger', `${ch}: charger fault (no output), out of service`);
    for (const r of this.robots) { if (r.node === ch && r.charging) { r.charging = false; this.setTask(r, null); } else if (r.task?.dest === ch) { this.setTask(r, null); } }
  }
  routeUses(r: Robot, e: string): boolean {
    let prev = r.seg ? r.seg.to : r.node;
    for (const n of r.route) { if (edgeId(prev, n) === e) { return true; } prev = n; }
    return false;
  }

  /* ── routing ── */
  plan(r: Robot, from: string, to: string, avoidNodes: Set<string> = new Set()): string[] | null {
    if (from === to) { return []; }
    const distM = new Map<string, number>([[from, 0]]), prev = new Map<string, string>(), open = new Set<string>([from]);
    while (open.size) {
      let u: string | null = null, best = Infinity;
      for (const n of open) { const d = distM.get(n)!; if (d < best) { best = d; u = n; } }
      open.delete(u!);
      if (u === to) { break; }
      for (const e of ADJ.get(u!)!) {
        if (this.blocked.has(e.id) || (r.avoid.get(e.id) || 0) > this.now) { continue; }
        if (e.to !== to && (nd(e.to).station || avoidNodes.has(e.to))) { continue; }
        const o = this.locks.get(e.to), ob = o && o !== r.serial ? this.robots.find(x => x.serial === o) : null;
        const d = best + e.len + (ob ? (ob.estop || ob.lost || ob.fault ? 80 : 6) : 0);
        if (d < (distM.get(e.to) ?? Infinity)) { distM.set(e.to, d); prev.set(e.to, u!); open.add(e.to); }
      }
    }
    if (!prev.has(to)) { return null; }
    const path = [to];
    while (path[0] !== from) { path.unshift(prev.get(path[0]!)!); }
    path.shift();
    return path;
  }
  pathLen(from: string, path: string[]): number { let d = 0, p = nd(from); for (const n of path) { d += dist(p, nd(n)); p = nd(n); } return d; }

  /* start (or change) a robot's task: { kind: mission|charge|park|order, dest, action, actionId } */
  setTask(r: Robot, task: Task | null): void {
    if (r.task?.dest && this.claims.get(r.task.dest) === r.serial && r.task.dest !== r.node) { this.claims.delete(r.task.dest); }
    r.task = task;
    r.wait = null;
    r.route = r.seg ? [r.seg.to] : [];
    if (!task) { r.order = r.order && { ...r.order, done: true }; return; }
    const start = r.seg ? r.seg.to : r.node;
    if (task.dest === start && !r.seg) { this.newOrder(r, []); this.arrive(r); return; }
    const owner = this.claims.get(task.dest);
    if (owner && owner !== r.serial) { r.wait = { since: this.now, for: 'station', what: task.dest }; this.newOrder(r, null); return; }
    this.claims.set(task.dest, r.serial);
    const path = this.plan(r, start, task.dest);
    if (!path) { r.wait = { since: this.now, for: 'route', what: task.dest }; this.newOrder(r, null); return; }
    r.route = r.seg ? [r.seg.to, ...path] : path;
    this.newOrder(r, path);
    this.emit('robot', r);
  }

  /* VDA 5050 order for the robot's current task (path null = not yet routable: an order with the base node only) */
  newOrder(r: Robot, path: string[] | null): void {
    const t = r.task!;
    const id = t.kind === 'mission' ? `${t.mission.id}-${t.mission.leg + 1}` : t.kind === 'order' ? t.orderId : `${t.kind.toUpperCase()}-${r.serial}-${this.oSeq++}`;
    const actionId = t.kind === 'order' ? t.actionId : undefined;
    const actions: OrderAction[] = t.action ? [{ actionId: actionId || `${id}-${t.action}`, actionType: t.action, nodeId: t.dest, status: 'WAITING', blockingType: 'HARD' }] : [];
    r.order = { orderId: id, orderUpdateId: 0, baseSeq: r.seq, nodes: [], edges: [], actions, done: false };
    this.orderPath(r, path || []);
  }
  orderPath(r: Robot, path: string[]): void {
    const o = r.order!;
    const start = r.seg ? r.seg.to : r.node;
    const nodes = r.seg ? [r.seg.from, start, ...path] : [start, ...path];
    o.nodes = nodes.map((n, k) => ({ nodeId: n, sequenceId: r.seq + 2 * k }));
    o.edges = nodes.slice(1).map((n, k) => ({ edgeId: edgeId(nodes[k]!, n), sequenceId: r.seq + 2 * k + 1, startNodeId: nodes[k]!, endNodeId: n }));
  }
  replan(r: Robot, why: string, avoid: Set<string> = new Set()): boolean {
    if (!r.task) { return false; }
    const start = r.seg ? r.seg.to : r.node;
    const path = this.plan(r, start, r.task.dest, avoid);
    if (!path) { return false; }
    r.route = r.seg ? [r.seg.to, ...path] : path;
    if (r.order) { r.order.orderUpdateId++; this.orderPath(r, path); }
    if (why && this.sim.log.on) { this.sim.log.add({ dir: 'info', summary: `fleet: ${r.serial} re-routed (${why})` }); }
    this.emit('robot', r);
    return true;
  }
  holdSpot(r: Robot): string | null {
    let best: string | null = null, bd = Infinity;
    for (const id of HOLD) {
      if (this.robots.some(x => x !== r && ((!x.seg && x.node === id) || x.route[x.route.length - 1] === id))) { continue; }
      const n = nd(id), d = Math.abs(n.x - r.x) + Math.abs(n.y - r.y);
      if (d < bd) { bd = d; best = id; }
    }
    return best;
  }
  /* the WMS re-slots a stop to a free alternative location of the same kind when its station stays busy */
  reslot(r: Robot): boolean {
    const m = r.mission!, stop = m.stops[m.leg]!;
    if (r.wait && r.wait.for !== 'traffic') { r.wait.reslotted = true; }
    /* a requested mission keeps the stations the user chose */
    const tpl = MISSIONS[m.type];
    if (!tpl || 'pinned' in m) { return false; }
    const opts = tpl.stops[m.leg]![0].filter(o => o !== stop.station && !this.claims.get(o) && !this.robots.some(x => x.node === o));
    if (!opts.length) { return false; }
    const was = stop.station;
    stop.station = opts[Math.floor(this.rng.next() * opts.length)]!;
    this.event('INFO', 'mission', `${m.id}: ${was} busy, re-slotted to ${stop.station}`, r, m.id);
    this.startLeg(r);
    return true;
  }

  /* ── dispatcher ── */
  available(r: Robot, m: Mission | null = null): boolean {
    const c = this.cfg;
    const ready = !r.mission && !r.fault && !r.estop && !r.lost && !r.paused && r.mode === 'AUTOMATIC' && r.task?.kind !== 'order';
    /* a charge or park request takes its robot whatever its battery; a pinned request takes it off a charger */
    if (m && (m.type === 'charge' || m.type === 'park')) { return ready; }
    return ready && r.battery >= c.lowBatteryPct + 3 && (!r.charging || r.battery >= c.releaseMinPct || (m?.pinned === r.serial && r.battery >= c.lowBatteryPct + 10));
  }
  dispatch(): void {
    if (!this.queue.length) { return; }
    this.queue.sort((a, b) => a.priority - b.priority || a.created - b.created);
    for (const m of [...this.queue]) {
      const types = m.types || MISSIONS[m.type]!.types;
      const first = stationById[m.stops[0]!.station]!;
      let best: Robot | null = null, bd = Infinity;
      for (const r of this.robots) {
        if (!types.includes(r.type) || (m.pinned && r.serial !== m.pinned) || !this.available(r, m)) { continue; }
        const d = Math.abs(r.x - first.x) + Math.abs(r.y - first.y) + (r.charging ? 25 : 0);
        if (d < bd) { bd = d; best = r; }
      }
      if (!best) { continue; }
      this.queue.splice(this.queue.indexOf(m), 1);
      m.robot = best.serial; m.state = 'ASSIGNED'; m.assignedAt = this.now; m.startedAt ??= this.now;
      this.active.set(m.id, m);
      this.stats.queueS.add(this.now - m.created);
      best.mission = m; best.charging = false;
      this.setPhase(m, 'ASSIGNED');
      this.event('INFO', 'mission', `${m.id} ${m.name} assigned to ${best.serial} (${m.stops.map(s => s.station).join(' → ')})`, best, m.id);
      this.startLeg(best);
    }
  }
  startLeg(r: Robot): void {
    const m = r.mission!, s = m.stops[m.leg]!;
    m.state = 'ACTIVE';
    this.setPhase(m, s.action === 'pick' ? 'TO_SOURCE' : s.action === 'drop' ? 'TO_DESTINATION' : s.action === 'startCharging' ? 'TO_CHARGER' : 'TO_PARKING');
    this.setTask(r, { kind: 'mission', mission: m, dest: s.station, action: s.action });
  }

  /* what an idle robot does: charge when low, opportunity-charge, else park */
  idlePolicy(r: Robot): void {
    const c = this.cfg;
    if (r.task || r.mission || r.fault || r.estop || r.lost || r.paused || r.mode !== 'AUTOMATIC') { return; }
    /* linger a few seconds after finishing, so the master control sees the finished order before the next one */
    if (this.now - r.idleSince < 4) { return; }
    const here = stationById[r.node]?.kind;
    if (here === 'charger' && !this.chargerDown.has(r.node)) {
      if (r.charging || r.battery < c.chargeTargetPct - 5) { r.charging = r.battery < c.chargeTargetPct; }
      return;
    }
    const wantCharge = r.battery < c.lowBatteryPct || (r.battery < c.opportunityPct && this.now - r.idleSince > 20);
    if (wantCharge) {
      const ch = this.freeSpot(r, 'charger');
      if (ch) { this.setTask(r, { kind: 'charge', dest: ch, action: 'startCharging' }); return; }
      if (r.battery < c.lowBatteryPct) { this.bumpCharger(); }
    }
    if (here === 'park') { return; }
    if (here === 'charger') { return; }
    const p = this.freeSpot(r, 'park') || this.freeSpot(r, 'charger');
    if (p) { this.setTask(r, { kind: p.startsWith('CHG') ? 'charge' : 'park', dest: p, action: p.startsWith('CHG') ? 'startCharging' : null }); }
  }
  freeSpot(r: Robot | null, kind: StationKind): string | null {
    let best: string | null = null, bd = Infinity;
    for (const s of SITE.stations) {
      if (s.kind !== kind || (kind === 'charger' && this.chargerDown.has(s.id))) { continue; }
      const o = this.claims.get(s.id) || this.robots.find(x => x !== r && x.node === s.id)?.serial;
      if (o && o !== r!.serial) { continue; }
      const d = Math.abs(r!.x - s.x) + Math.abs(r!.y - s.y);
      if (d < bd) { bd = d; best = s.id; }
    }
    return best;
  }
  /* no charger free for a robot that needs one: send a full robot sitting on a charger to park */
  bumpCharger(): void {
    const c = this.cfg;
    const occ = this.robots.filter(x => stationById[x.node]?.kind === 'charger' && !x.task && !x.mission && x.battery >= c.releaseMinPct && !x.fault && !x.estop && !x.lost)
      .sort((a, b) => b.battery - a.battery)[0];
    if (!occ) { return; }
    const p = this.freeSpot(occ, 'park');
    if (p) { occ.charging = false; this.setTask(occ, { kind: 'park', dest: p, action: null }); }
  }

  /* ── loop ── */
  start(): this { this.lastSim = this.sim.simT; this.timer = setInterval(() => this.tick(), 250); return this; }
  stop(): void {
    clearInterval(this.timer ?? undefined); this.timer = null;
    this.sim.off('values', this.onValues); this.sim.off('structure', this.onReload); this.sim.off('settings', this.onSettings);
  }
  tick(): void {
    let dt = this.sim.simT - this.lastSim;
    this.lastSim = this.sim.simT;
    if (!this.sim.isRunning() || dt <= 0) { return; }
    dt = Math.min(dt, 2 * 3600);
    const n = Math.min(40000, Math.ceil(dt / 0.25));
    const h = dt / n;
    for (let i = 0; i < n; i++) { this.step(h); }
    this.publishTags();
  }

  step(dt: number): void {
    const c = this.cfg;
    this.now += dt;
    this.clock();
    /* demand */
    for (const k of Object.keys(MISSIONS)) {
      const left = this.nextGen[k]! - dt;
      this.nextGen[k] = left;
      if (left <= 0) { this.nextGen[k] = this.genGap(k); this.newMission(k); }
    }
    /* site events */
    this.nextAisle -= dt; if (this.nextAisle <= 0) { this.nextAisle = this.exp(c.aisleBlockMtbfS); this.blockAisle('random'); }
    this.nextCharger -= dt; if (this.nextCharger <= 0) { this.nextCharger = this.exp(c.chargerFaultMtbfS); this.chargerFault(`CHG-${1 + Math.floor(this.rng.next() * 4)}`); }
    for (const [e, b] of this.blocked) { if (this.now >= b.until) { this.blocked.delete(e); this.event('INFO', 'aisle', `Aisle ${e.slice(2)} re-opened`); } }
    for (const [ch, until] of this.chargerDown) { if (this.now >= until) { this.chargerDown.delete(ch); this.event('INFO', 'charger', `${ch}: charger back in service`); } }
    this.dispatch();
    let busy = 0;
    for (const r of this.robots) { this.robotStep(r, dt); if (r.mission) { busy++; } }
    this.stats.util += (busy / this.robots.length - this.stats.util) * (1 - Math.exp(-dt / 1800));
    this.stats.mph.time(dt); this.stats.waitsPh.time(dt);
    this.alarms();
  }

  robotStep(r: Robot, dt: number): void {
    const c = this.cfg, T = r.T;
    /* random faults (exponential clocks, only while working) */
    if (r.mode === 'AUTOMATIC' && !r.estop && !r.lost && !r.fault) {
      for (const k of ['estop', 'obstacle', 'lost', 'fault'] as const) {
        if (k === 'obstacle' && !(r.seg && r.v > 0.2)) { continue; }
        if (k !== 'obstacle' && !r.mission) { continue; }
        r.next[k] -= dt;
        if (r.next[k] <= 0) {
          r.next[k] = this.exp(c[({ estop: 'estopMtbfS', obstacle: 'obstacleMtbfS', lost: 'locLossMtbfS', fault: 'driveFaultMtbfS' } as const)[k]]);
          ({ estop: () => this.doEstop(r, 'safety scanner / operator'), obstacle: () => this.doObstacle(r), lost: () => this.doLost(r), fault: () => this.doFault(r) })[k]();
        }
      }
    }
    /* recoveries */
    if (r.estop && this.now >= r.estop.until) { r.estop = null; this.event('INFO', 'estop', `${r.serial}: e-stop reset, resuming`, r, r.mission?.id); this.emit('robot', r); }
    if (r.lost && this.now >= r.lost.until) { this.relocalize(r, 'operator set initial position'); }
    if (r.fault && this.now >= r.fault.until) { r.fault = null; r.mode = 'AUTOMATIC'; this.event('INFO', 'fault', `${r.serial}: repaired, back in service`, r); this.emit('robot', r); }
    if (r.lost && r.mode === 'AUTOMATIC') { r.mode = 'MANUAL'; }
    if (r.obstacle) {
      if (this.now >= r.obstacle.until) { r.obstacle = null; this.emit('robot', r); }
      else if (!r.obstacle.replanned && this.now - r.obstacle.since > c.obstacleReplanS && r.seg) {
        r.obstacle.replanned = true;
        if (this.turnBack(r, edgeId(r.seg.from, r.seg.to), `path blocked on ${r.obstacle.edge}`)) { r.obstacle = null; }
      }
    }
    /* a robot stuck with a fault or lost localization is pushed / driven off the lane by service after a while */
    const stuckSince = r.fault?.since ?? r.lost?.since;
    if (stuckSince !== undefined && !r.offLane && this.now - stuckSince > 90) {
      r.offLane = true;
      for (const [n, o] of [...this.locks]) { if (o === r.serial) { this.locks.delete(n); } }
      /* and gives up the station it was heading for, so others can use it meanwhile */
      if (r.task?.dest && r.node !== r.task.dest && this.claims.get(r.task.dest) === r.serial) { this.claims.delete(r.task.dest); }
      r.wait = null;
      this.event('INFO', 'traffic', `${r.serial}: moved clear of the aisle by service`, r);
    }
    if (r.offLane && !r.fault && !r.lost) { r.offLane = false; if (r.task) { const t = r.task; r.task = null; this.setTask(r, t); } }
    /* battery */
    const loaded = r.loads.length > 0;
    let pctH = T.drainIdlePctH + (T.drainDrivePctH - T.drainIdlePctH) * Math.min(1, r.v / T.speedMax) * (1 + (loaded ? T.loadFactor : 0));
    pctH /= r.soh / 100;
    if (r.charging && stationById[r.node]?.kind === 'charger' && !this.chargerDown.has(r.node)) {
      const taper = r.battery > 80 ? 0.4 + 0.6 * (100 - r.battery) / 20 : 1;
      const gain = (T.chargePctMin * 60 * taper) * dt / 3600;
      r.battery = Math.min(100, r.battery + gain);
      this.stats.energyKwh += (gain / 100) * T.batteryKwh / 0.92;
      if (r.battery >= c.chargeTargetPct) { r.charging = false; r.cycles++; this.event('INFO', 'charge', `${r.serial}: charged to ${Math.round(r.battery)} %`, r); this.emit('robot', r); }
    } else {
      const loss = pctH * dt / 3600;
      r.battery = Math.max(0, r.battery - loss);
      this.stats.energyKwh += (loss / 100) * T.batteryKwh;
    }
    if (r.battery < c.lowBatteryPct - 5 && !r.lowWarned) { r.lowWarned = true; this.event('WARNING', 'battery', `${r.serial}: battery low (${Math.round(r.battery)} %)`, r); this.emit('robot', r); }
    if (r.battery > c.lowBatteryPct) { r.lowWarned = false; }
    if (r.battery <= c.criticalBatteryPct * 0.4 && !r.fault) { r.fault = { since: this.now, until: this.now + 1800, text: 'Battery depleted: towed to charger', code: 'BAT-001' }; r.mode = 'SERVICE'; this.event('ERROR', 'battery', `${r.serial}: battery depleted, stopped`, r); }
    if (r.fault && r.fault.code === 'BAT-001' && this.now + 1 >= r.fault.until) { r.battery = 35; }

    /* handling (pick / drop / charging start) */
    if (r.handling && !r.estop && !r.fault) {
      r.handling.left -= dt;
      if (r.handling.left <= 0) { this.finishHandling(r); }
    }
    this.idlePolicy(r);
    /* waiting for a station or a route */
    if (r.task && r.wait && (r.wait.for === 'station' || r.wait.for === 'route') && !r.seg) {
      const owner = this.claims.get(r.task.dest);
      const waited = this.now - r.wait.since;
      if (!owner || owner === r.serial) { const t = r.task; r.task = null; this.setTask(r, t); }
      else if ((r.task.kind === 'charge' || r.task.kind === 'park') && waited > 20) { this.setTask(r, null); }
      else if (r.task.kind === 'mission' && waited > 30 && !r.wait.reslotted && this.reslot(r)) { /* re-slotted to a free alternative */ }
      else if (waited > 5 && !r.route.length && stationById[r.node] && !['park', 'charger'].includes(stationById[r.node]!.kind)) {
        /* don't wait on a station others need: pull into the nearest free holding spot */
        const h = this.holdSpot(r);
        if (h) { const path = this.plan(r, r.node, h); if (path) { r.route = path; } }
      }
    }
    /* stalled (a give-way or turn-back whose onward route failed): route again from here */
    if (r.task && !r.seg && !r.route.length && !r.wait && !r.handling && r.node !== r.task.dest && !this.halted(r)) { const t = r.task; r.task = null; this.setTask(r, t); }
    this.move(r, dt);
    if (r.mission) { r.busyS += dt; }
    this.updateState(r);
  }

  halted(r: Robot): unknown { return r.estop || r.lost || r.fault || r.paused || r.obstacle || r.handling; }

  move(r: Robot, dt: number): void {
    const T = r.T;
    if (this.halted(r)) {
      r.v = (r.estop || r.lost || r.fault) ? 0 : Math.max(0, r.v - T.decel * 2.5 * dt);
      if (r.seg && r.v > 0) { this.advance(r, r.v * dt); }
      if (!r.seg) { r.v = 0; }
      return;
    }
    if (!r.seg) {
      /* no route: pulled over, off the intersection */
      if (!r.route.length) { r.v = 0; this.unlock(r, r.node); return; }
      /* leaving an aisle node crosses its intersection: lock it first */
      if (!this.lock(r, r.node)) { this.trafficWait(r, r.node); r.v = 0; return; }
      if (r.wait?.for === 'traffic') { r.wait = null; }
      const a = nd(r.node), b = nd(r.route[0]!);
      r.seg = { from: r.node, to: r.route[0]!, len: dist(a, b), s: 0 };
      r.theta = r3(ang(a, b));
      this.emit('robot', r);
    }
    const seg = r.seg, rem = seg.len - seg.s, N = seg.to;
    const vmax = r.loads.length ? T.speedLoaded : T.speedMax;
    let target = vmax, waitFor: string | null = null;
    /* the intersection ahead: lock it within braking distance (+2.5 m), else stop 2.2 m short of it */
    if (!nd(N).station && this.locks.get(N) !== r.serial && rem <= Math.min(4.4, 2.5 + (r.v * r.v) / (2 * T.decel))) {
      if (!this.lock(r, N)) { waitFor = N; target = Math.min(target, Math.sqrt(2 * T.decel * Math.max(0, rem - 2.2))); }
    }
    /* end of route and corners */
    let d = rem, prevA = ang(nd(seg.from), nd(N)), at = N;
    for (let k = 1; k < 8; k++) {
      const nxt = r.route[k];
      if (!nxt) { target = Math.min(target, Math.sqrt(2 * T.decel * d)); break; }
      const a2 = ang(nd(at), nd(nxt));
      if (Math.abs(wrap(a2 - prevA)) > 0.35) { target = Math.min(target, Math.sqrt(T.cornerSpeed ** 2 + 2 * T.decel * d)); }
      d += dist(nd(at), nd(nxt)); prevA = a2; at = nxt;
    }
    /* car following: keep 2.6 m behind a robot ahead in the same lane (this edge, or the next one) */
    for (const o of this.robots) {
      if (o === r || !o.seg || o.offLane) { continue; }
      let gap: number | null = null;
      if (o.seg.from === seg.from && o.seg.to === N && o.seg.s > seg.s) { gap = o.seg.s - seg.s; }
      else if (o.seg.from === N && o.seg.to === r.route[1]) { gap = rem + o.seg.s; }
      if (gap !== null) { target = Math.min(target, Math.sqrt(2 * T.decel * Math.max(0, gap - 2.6))); if (gap < 4 && o.v < 0.05) { waitFor ||= o.serial; } }
    }
    if (waitFor) { if (r.v < 0.05) { this.trafficWait(r, waitFor); } }
    else if (r.wait?.for === 'traffic') { r.wait = null; }
    if (!waitFor) { target = Math.max(target, 0.08); }
    r.v = r.v < target ? Math.min(target, r.v + T.accel * dt) : Math.max(target, r.v - T.decel * 1.5 * dt);
    if (r.v < 0.01 && waitFor) { r.v = 0; return; }
    this.advance(r, r.v * dt);
  }

  /* intersection locks: one robot at a time inside an aisle node's zone (2.5 m approach, 1.5 m exit) */
  lock(r: Robot, n: string): boolean { if (nd(n).station || r.offLane) { return true; } const o = this.locks.get(n); if (o && o !== r.serial) { return false; } this.locks.set(n, r.serial); return true; }
  unlock(r: Robot, n: string): void { if (this.locks.get(n) === r.serial) { this.locks.delete(n); } }

  advance(r: Robot, len: number): void {
    const seg = r.seg!;
    const step = Math.min(len, seg.len - seg.s);
    seg.s += step; r.distance += step; this.stats.distance += step;
    if (seg.s >= 1.5) { this.unlock(r, seg.from); }
    const A = nd(seg.from), B = nd(seg.to), f = seg.len ? seg.s / seg.len : 1;
    /* two-lane aisles: drive 0.6 m right of the center line (eased in and out at the nodes); spurs are one lane */
    const lane = A.station || B.station ? 0 : 0.6 * Math.min(1, seg.s / 1.5, (seg.len - seg.s) / 1.5);
    const ux = (B.x - A.x) / (seg.len || 1), uy = (B.y - A.y) / (seg.len || 1);
    r.x = r2(A.x + (B.x - A.x) * f + uy * lane); r.y = r2(A.y + (B.y - A.y) * f - ux * lane);
    if (seg.s >= seg.len - 1e-6) { this.nodeReached(r); }
  }

  nodeReached(r: Robot): void {
    const from = r.seg!.from, to = r.seg!.to;
    r.seg = null; r.node = to; r.seq += 2; r.route.shift();
    const B = nd(to); r.x = B.x; r.y = B.y;
    this.unlock(r, from);
    if (stationById[from] && this.claims.get(from) === r.serial) { this.claims.delete(from); }
    if (r.task && to === r.task.dest) { r.v = 0; this.arrive(r); }
    if (!r.route.length) { r.v = 0; this.unlock(r, to); }
    this.emit('robot', r);
  }

  /* reverse along the current edge and route on from its start, avoiding `avoid` (an edge id or a node id) */
  turnBack(r: Robot, avoid: string | undefined, why: string): boolean {
    const s = r.seg!;
    const e = edgeId(s.from, s.to);
    const avoidNodes = new Set<string>();
    if (avoid === e && e) { r.avoid.set(e, this.now + 120); } else if (avoid) { avoidNodes.add(avoid); }
    const rest = r.task ? this.plan(r, s.from, r.task.dest, avoidNodes) : [];
    if (r.task && !rest) { return false; }
    r.seg = { from: s.to, to: s.from, len: s.len, s: s.len - s.s };
    r.theta = r3(wrap(r.theta + Math.PI)); r.v = 0;
    r.route = [s.from, ...(rest || [])];
    if (r.order) { r.order.orderUpdateId++; this.orderPath(r, rest || []); }
    this.event('WARNING', 'traffic', `${r.serial}: ${why}, turning back and re-routing`, r, r.mission?.id);
    return true;
  }

  /* waiting for an intersection (node id) or for a stopped robot ahead (serial) */
  trafficWait(r: Robot, what: string): void {
    const c = this.cfg;
    const by = nodeById[what] ? this.locks.get(what) : what;
    if (!r.wait || r.wait.for !== 'traffic' || r.wait.what !== what) {
      r.wait = { since: this.now, for: 'traffic', what, by, step: 0 };
      return;
    }
    const w = r.wait, waited = this.now - w.since;
    w.by = by || w.by;
    if (w.step === 0 && waited > 2) { w.step = 1; this.stats.trafficWaits++; this.stats.waitsPh.add(); this.emit('robot', r); }
    /* blocked by a robot that is not moving on: go round (unless it sits where we are going) */
    if (w.step === 1 && waited > c.trafficReplanS) {
      w.step = 2;
      const blocker = this.robots.find(x => x.serial === w.by);
      const stuck = blocker && (blocker.estop || blocker.lost || blocker.fault || blocker.obstacle || blocker.wait);
      if (r.seg && r.task && stuck) {
        const avoid = nodeById[what] ? what : r.seg.to;
        if (avoid !== r.task.dest && this.turnBack(r, avoid, `blocked by ${w.by} at ${avoid}`)) { r.wait = null; return; }
      }
    }
    if (waited > c.deadlockS * 2 && w.step < 4) {
      w.step = 4;
      this.deadlockUntil = this.now + 90;
      const b = this.robots.find(x => x.serial === w.by);
      this.raise('TRAFFIC_DEADLOCK', `Traffic blocked: ${r.serial} waiting ${Math.round(waited)} s for ${w.by}${b ? ' (' + b.state + ')' : ''}`);
      this.event('WARNING', 'traffic', `${r.serial} blocked for ${Math.round(waited)} s by ${w.by}${b ? ' (' + b.state + ')' : ''}`, r, r.mission?.id);
    }
  }

  arrive(r: Robot): void {
    const t = r.task!;
    const a = r.order?.actions.find(x => x.nodeId === r.node && x.status === 'WAITING');
    if (t.action === 'startCharging') {
      if (a) { a.status = 'FINISHED'; }
      r.charging = !this.chargerDown.has(r.node);
      if (r.charging) { this.event('INFO', 'charge', `${r.serial}: charging at ${r.node} (${Math.round(r.battery)} %)`, r); }
      r.task = null; r.idleSince = this.now;
      if (r.order) { r.order.done = true; }
      if (r.mission && t.kind === 'mission') { this.completeMission(r, r.mission, 'COMPLETED'); }
      return;
    }
    if (t.action === 'pick' || t.action === 'drop') {
      if (a) { a.status = 'RUNNING'; }
      if (r.mission && t.kind === 'mission') { this.setPhase(r.mission, t.action === 'pick' ? 'LOADING' : 'UNLOADING'); }
      const dur = r.T.handleS[t.action] * this.uni(0.85, 1.3);
      r.handling = { action: t.action, left: dur, actionId: a?.actionId };
      this.emit('robot', r);
      return;
    }
    r.task = null; r.idleSince = this.now;
    if (r.order) { r.order.done = true; }
    if (r.mission && t.kind === 'mission') { this.completeMission(r, r.mission, 'COMPLETED'); }
  }

  finishHandling(r: Robot): void {
    const h = r.handling!, m = r.mission;
    r.handling = null;
    const a = r.order?.actions.find(x => x.actionId === h.actionId);
    if (a) { a.status = 'FINISHED'; }
    if (h.action === 'pick') {
      const n = r.type === 'tugger' && m?.type === 'milkrun' ? 3 : 1;
      for (let k = 0; k < n; k++) {
        r.loads.push({ loadId: k === 0 && m?.load ? m.load : `${r.T.loadType === 'EPAL' ? 'LPN' : r.T.loadType === 'CART' ? 'CRT' : 'TRN'}-${String(Math.floor(this.uni(100000, 999999)))}`, loadType: r.T.loadType,
          weight: Math.round(r.T.loadType === 'EPAL' ? this.uni(180, 950) : r.T.loadType === 'CART' ? this.uni(60, 320) : this.uni(150, 450)) });
      }
    } else if (h.action === 'drop') {
      if (m?.type === 'milkrun') { r.loads.shift(); } else { r.loads = []; }
    }
    if (r.order) { r.order.done = true; }
    r.task = null; r.idleSince = this.now;
    if (m) {
      m.leg++;
      if (m.leg < m.stops.length) { this.startLeg(r); }
      else { this.completeMission(r, m, 'COMPLETED'); }
    }
    this.emit('robot', r);
  }

  completeMission(r: Robot, m: Mission, result: string): void {
    const durS = this.now - m.created, onTime = this.now <= m.due;
    m.state = result; m.doneAt = this.now;
    this.setPhase(m, result === 'COMPLETED' ? 'DONE' : 'FAILED');
    this.active.delete(m.id);
    this.done.unshift({ id: m.id, type: m.type, name: m.name, robot: r.serial, result, durationS: Math.round(durS), onTime, doneAt: this.iso(), stops: m.stops.map(s => s.station),
      phase: m.phase, source: m.source, requestId: m.requestId || null, load: m.load || null, times: m.times });
    if (this.done.length > 20) { this.done.pop(); }
    r.mission = null; r.loads = []; r.missionsDone++; r.idleSince = this.now;
    if (result === 'COMPLETED') {
      this.stats.completed++; this.stats.mph.add(); this.stats.onTime.add(onTime ? 1 : 0); this.stats.missionS.add(durS);
      if (!onTime) { this.stats.late++; }
      this.event(onTime ? 'INFO' : 'WARNING', 'mission', `${m.id} ${m.name} completed by ${r.serial} in ${Math.round(durS)} s${onTime ? '' : ' (late)'}`, r, m.id);
    } else {
      this.stats.failed++;
      this.event('WARNING', 'mission', `${m.id} ${m.name} ${result.toLowerCase()} on ${r.serial}`, r, m.id);
    }
  }

  /* a VDA 5050 order from a master control (MQTT .../order): drive to its last node, run that node's pick / drop /
     startCharging action. Returns null, or the reason it was rejected (reported in state.errors for 60 s). */
  acceptOrder(r: Robot, msg: VdaOrder): string | null {
    const nodes = msg.nodes;
    const last = nodes[nodes.length - 1];
    const reject = (type: string, text: string): string => this.rejectOrder(r, msg.orderId, text, type);
    if (!msg?.orderId || !last) { return reject('validationError', 'order has no orderId or no nodes'); }
    const bad = nodes.find(n => !nodeById[String(n.nodeId)]);
    if (bad) { return reject('validationError', `unknown nodeId ${String(bad.nodeId)} on map ${SITE.mapId}`); }
    if (r.task?.kind === 'order' && r.order?.orderId === msg.orderId) {
      if (!r.order.done) { r.order.orderUpdateId = Number(msg.orderUpdateId) || r.order.orderUpdateId; }
      return null;
    }
    if (r.mission || r.handling) { return reject('orderError', `busy with mission ${r.mission?.id || ''}`.trim()); }
    if (r.fault || r.estop || r.lost) { return reject('orderError', 'robot not ready (error active)'); }
    const isOrderAction = (x: unknown): x is OrderActionType => x === 'pick' || x === 'drop' || x === 'startCharging';
    const act = (last.actions || []).find(a => isOrderAction(a.actionType));
    const at = act?.actionType;
    const actionType = isOrderAction(at) ? at : null;
    r.charging = false; r.orderError = null;
    this.setTask(r, { kind: 'order', orderId: String(msg.orderId), dest: String(last.nodeId), action: actionType, actionId: act?.actionId });
    if (r.order) { r.order.orderUpdateId = Number(msg.orderUpdateId) || 0; }
    this.event('INFO', 'order', `${r.serial}: order ${msg.orderId} accepted (to ${last.nodeId}${act ? ', ' + act.actionType : ''})`, r);
    return null;
  }

  /* an order rejected: the reason is reported in state.errors for 60 s (also for a payload that is not a VDA 5050 order) */
  rejectOrder(r: Robot, orderId: unknown, text: string, type = 'validationError'): string {
    r.orderError = { errorType: type, text, orderId: String(orderId || ''), until: this.now + 60 };
    this.event('WARNING', 'order', `${r.serial}: order ${String(orderId || '?')} rejected: ${text}`, r);
    return text;
  }

  cancelOrder(r: Robot): void {
    if (r.mission) { this.requeue(r, 'order canceled by master control'); }
    else { this.setTask(r, null); }
    r.handling = null;
  }

  updateState(r: Robot): void {
    const s = r.fault ? 'FAULT' : r.estop ? 'ESTOP' : r.lost ? 'LOST' : r.obstacle ? 'OBSTACLE' : r.paused ? 'PAUSED'
      : r.handling ? (r.handling.action === 'pick' ? 'PICKING' : 'DROPPING') : r.charging ? 'CHARGING'
        : r.wait && r.task && r.v < 0.05 ? 'WAITING'
          : r.task ? (r.task.kind === 'charge' ? 'TO_CHARGER' : r.task.kind === 'park' ? 'PARKING' : 'MOVING') : 'IDLE';
    if (s !== r.state) { r.state = s; r.stateSince = this.now; if (s === 'IDLE') { r.idleSince = this.now; } this.emit('robot', r); }
  }

  /* ── alarms (catalog ids; text names the robots) ── */
  alarms(): void {
    const set = <X>(id: string, list: X[], text: (l: X[]) => string): void => { if (list.length) { const t = text(list); if (this._alarmText?.[id] !== t) { (this._alarmText ||= {})[id] = t; this.raise(id, t); } } else if (this._alarmText?.[id]) { this._alarmText[id] = null; this.clearAlarm(id); } };
    set('AMR_ESTOP', this.robots.filter(r => r.estop), l => `E-stop active: ${l.map(r => r.serial).join(', ')}`);
    set('AMR_LOCALIZATION', this.robots.filter(r => r.lost), l => `Localization lost: ${l.map(r => r.serial).join(', ')}`);
    set('AMR_DRIVE_FAULT', this.robots.filter(r => r.fault), l => `Robot out of service: ${l.map(r => `${r.serial} ${r.fault!.code}`).join(', ')}`);
    set('AMR_LOW_BATTERY', this.robots.filter(r => r.battery < this.cfg.lowBatteryPct - 5), l => `Battery low: ${l.map(r => r.serial).join(', ')}`);
    set('AISLE_BLOCKED', [...this.blocked.keys()], l => `Aisle closed: ${l.map(e => e.slice(2)).join(', ')}`);
    set('CHARGER_FAULT', [...this.chargerDown.keys()], l => `Charger out of service: ${l.join(', ')}`);
    const late = this.queue.filter(m => this.now > m.due);
    set('MISSION_QUEUE_LATE', late, l => `Queued missions past due (oldest ${l[0]!.id})`);
    if (this.deadlockUntil && this.now > this.deadlockUntil) { this.deadlockUntil = 0; this.clearAlarm('TRAFFIC_DEADLOCK'); }
  }

  /* ── views (publisher, REST, tags) ── */
  kpi() {
    const R = this.robots, c = this.cfg;
    const avail = R.filter(r => !r.fault && !r.estop && !r.lost);
    const byState: Record<string, number> = Object.fromEntries(STATES.map(s => [s, 0])); for (const r of R) { byState[r.state] = byState[r.state]! + 1; }
    const byType: Record<string, { total: number; busy: number; available: number }> = {}; for (const r of R) { const b = byType[r.type] ||= { total: 0, busy: 0, available: 0 }; b.total++; if (r.mission) { b.busy++; } if (!r.fault && !r.estop && !r.lost) { b.available++; } }
    const minR = R.reduce((a, b) => (b.battery < a.battery ? b : a));
    const oldest = this.queue.reduce((a, m) => Math.max(a, this.now - m.created), 0);
    return {
      timestamp: this.iso(), site: SITE.name, mapId: SITE.mapId, shift: this.shift.letter, shiftStart: this.shift.start,
      robotsTotal: R.length, available: avail.length, availabilityPct: r1((100 * avail.length) / R.length),
      busy: R.filter(r => r.mission).length, idle: byState.IDLE, charging: byState.CHARGING, faulted: R.length - avail.length,
      utilizationPct: r1(this.stats.util * 100), missionsPerHour: r1(this.stats.mph.perHour), missionsCompletedShift: this.stats.completed, missionsFailedShift: this.stats.failed,
      onTimePct: r1(this.stats.onTime.v * 100), avgMissionTimeS: Math.round(this.stats.missionS.v), avgQueueWaitS: Math.round(this.stats.queueS.v),
      queueLength: this.queue.length, activeMissions: this.active.size, oldestQueuedS: Math.round(oldest),
      avgBatteryPct: r1(R.reduce((a, r) => a + r.battery, 0) / R.length), minBatteryPct: r1(minR.battery), minBatteryRobot: minR.serial,
      batteryHealthAvgPct: r1(R.reduce((a, r) => a + r.soh, 0) / R.length),
      trafficWaitsPerHour: r1(this.stats.waitsPh.perHour), trafficWaitsShift: this.stats.trafficWaits,
      distanceKmShift: r2(this.stats.distance / 1000), energyKwhShift: r2(this.stats.energyKwh),
      chargersTotal: SITE.stations.filter(s => s.kind === 'charger').length, chargersInUse: R.filter(r => r.charging).length, chargersFaulted: this.chargerDown.size,
      activeErrors: R.reduce((a, r) => a + this.errors(r).length, 0),
      blockedAisles: [...this.blocked].map(([e, b]) => ({ edgeId: e, reason: b.reason, leftS: Math.round(b.until - this.now) })),
      chargers: SITE.stations.filter(s => s.kind === 'charger').map(s => ({ id: s.id, state: this.chargerDown.has(s.id) ? 'FAULT' : R.some(r => r.node === s.id && r.charging) ? 'CHARGING' : R.some(r => r.node === s.id) ? 'OCCUPIED' : 'FREE', robot: R.find(r => r.node === s.id)?.serial || null })),
      robots: R.map(r => ({ serial: r.serial, type: r.type, state: r.state, battery: r1(r.battery), mission: r.mission?.id || null, x: r.x, y: r.y })),
      byState, byType, lowBatteryPct: c.lowBatteryPct
    };
  }
  missionView(m: Mission) {
    const st = m.stops.map(s => s.station);
    return { id: m.id, type: m.type, name: m.name, priority: m.priority, state: m.state, robot: m.robot, from: st[0], to: st[st.length - 1], stops: st, leg: m.leg,
      createdAt: this.iso(m.created), dueAt: this.iso(m.due), ageS: Math.round(this.now - m.created), late: this.now > m.due, source: m.source,
      phase: m.phase, times: m.times, requestId: m.requestId || null, load: m.load || null, pinned: m.pinned || null };
  }
  missions() {
    return { timestamp: this.iso(), queued: this.queue.slice(0, 20).map(m => this.missionView(m)), queueLength: this.queue.length,
      active: [...this.active.values()].map(m => this.missionView(m)), recent: this.done.slice(0, 15) };
  }

  /* VDA 5050 errors of a robot (errorType / errorLevel per the standard; types are vendor-defined) */
  errors(r: Robot): VdaError[] {
    const E: VdaError[] = [];
    const ref = (k: string, v: string | undefined) => ({ referenceKey: k, referenceValue: v });
    if (r.estop) { E.push({ errorType: 'emergencyStop', errorLevel: 'FATAL', errorDescription: `Emergency stop pressed (${r.estop.by}); manual reset required`, errorReferences: [] }); }
    if (r.obstacle) { E.push({ errorType: 'obstacleDetected', errorLevel: 'WARNING', errorDescription: 'Protective field violated: obstacle in path', errorReferences: [ref('edgeId', r.obstacle.edge)] }); }
    if (r.lost) { E.push({ errorType: 'localizationError', errorLevel: 'FATAL', errorDescription: `Localization lost: scan match score ${r.locScore} below 0.5; initPosition required`, errorReferences: [ref('nodeId', r.node)] }); }
    if (r.fault) { E.push({ errorType: r.fault.code.startsWith('BAT') ? 'batteryDepleted' : 'driveFault', errorLevel: 'FATAL', errorDescription: `${r.fault.code} ${r.fault.text}`, errorReferences: [] }); }
    if (r.battery < this.cfg.lowBatteryPct - 5) { E.push({ errorType: 'batteryLow', errorLevel: 'WARNING', errorDescription: `Battery ${Math.round(r.battery)} % below ${this.cfg.lowBatteryPct - 5} %`, errorReferences: [] }); }
    if (r.orderError && r.orderError.until > this.now) { E.push({ errorType: r.orderError.errorType, errorLevel: 'WARNING', errorDescription: r.orderError.text, errorReferences: [ref('orderId', r.orderError.orderId)] }); }
    if (r.wait?.for === 'route') { E.push({ errorType: 'noRouteFound', errorLevel: 'WARNING', errorDescription: `No route to ${r.wait.what}`, errorReferences: [ref('nodeId', r.wait.what)] }); }
    if (r.charging === false && r.task?.kind === 'charge' && this.chargerDown.has(r.task.dest)) { E.push({ errorType: 'chargingError', errorLevel: 'WARNING', errorDescription: `${r.task.dest} out of service`, errorReferences: [] }); }
    return E;
  }

  /* ── core tags (address { robot, field } / { kpi } ) ── */
  publishTags(): void {
    for (const r of this.robots) {
      const p = r.serial.replace(/-/g, '_');
      this.w(p + '_State', r.state); this.w(p + '_Battery', r1(r.battery)); this.w(p + '_X', r1(r.x)); this.w(p + '_Y', r1(r.y));
      this.w(p + '_Speed', r2(r.v)); this.w(p + '_Mission', r.mission?.id || ''); this.w(p + '_Charging', !!r.charging);
      this.w(p + '_Errors', this.errors(r).map(e => e.errorType).join(','));
    }
    const k = this.kpi();
    for (const f of ['available', 'availabilityPct', 'busy', 'charging', 'utilizationPct', 'missionsPerHour', 'missionsCompletedShift', 'onTimePct', 'avgMissionTimeS', 'queueLength', 'activeMissions', 'avgBatteryPct', 'trafficWaitsPerHour', 'distanceKmShift'] as const) {
      this.w('Fleet_' + f, k[f]);
    }
  }
}
