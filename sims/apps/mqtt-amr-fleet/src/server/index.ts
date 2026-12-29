/*
 * The MQTT side of the AMR fleet: VDA 5050 2.0 per robot plus the fleet manager's own topics, and a small
 * fleet-manager REST API. The fleet itself is the FleetRuntime (../fleet.ts); this layer only publishes it.
 *
 *   one MQTT session per robot (its Will = connection CONNECTIONBROKEN):
 *     <iface>/<major>/<manufacturer>/<serial>/connection     QoS 1 retained  ONLINE on connect, OFFLINE on a clean stop
 *     …/state                                                QoS 0           on every robot event (min 250 ms apart) and every stateIntervalMs
 *     …/visualization                                        QoS 0           every visualizationIntervalMs
 *     …/factsheet                                            QoS 1 retained  on connect and on factsheetRequest
 *     …/order, …/instantActions                              subscribed      from a master control (Fuuz, a test)
 *   one session for the fleet manager (its Will = status offline):
 *     <fleetTopic>/status     retained   {"value":"online"|"offline", …}
 *     <fleetTopic>/kpi        retained   fleet KPIs, robots summary, chargers, closed aisles   every fleetIntervalMs
 *     <fleetTopic>/missions   retained   queue, active and recent missions                    every fleetIntervalMs and on change
 *     <fleetTopic>/events     not retained, one message per fleet event (mission done, fault, aisle closed …)
 *   the same session, with Fuuz (QoS 1, not retained):
 *     <fleetTopic>-needs      out   a robot asks for its next mission (fuuz-missions.ts)
 *     <fleetTopic>-orders     in    the answer: a mission, or none
 *     <fleetTopic>-steps      out   each phase of a requested mission, or that an offered one is refused (transactions.ts)
 *     <fleetTopic>-acks       in    Fuuz has recorded that step
 *     <fleetTopic>-news       in    missions wait in Fuuz: free robots ask now
 *                             All outside <fleetTopic>/#: the Fuuz gateway gives a message only to the first subscription it matches
 *
 * Device faults (sim.link()) act on every session through Conn (@fuuz-sims/mqtt-factory, src/server/conn.ts):
 * comm loss / power off drop the sockets without DISCONNECT, so the broker publishes each Will. Conn also bounds every
 * publish / subscribe by an ack timeout (10 s; a timeout or error drops the session, so the Will fires) and reconnects with
 * exponential backoff and jitter from reconnectDelayMs up to 60 s.
 *
 * What comes in (env, settings, addresses, VDA 5050 order / instantActions, mission requests) is decoded by schemas.ts.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { apiSecurity, originAllowed } from '@fuuz-sims/sdk';
import type { Link, Rng, SettingsEvent, Settings, Simulator } from '@fuuz-sims/sdk';
import { Conn, sleep } from '@fuuz-sims/mqtt-factory/src/server/conn.ts';
import type { ConnHost, ConnSettings } from '@fuuz-sims/mqtt-factory/src/server/conn.ts';
import type { FleetRuntime, InstantState, MissionRequestResult, Robot } from '../fleet.ts';
import { ROBOTS, SITE, TYPES } from '../site.ts';
import { VDA_VERSION, stateBody, visualizationBody, factsheetBody } from '../vda.ts';
import { addressErrors, decodeEnv, json, missionAck, missionOffer, settingsErrors, vdaInstantActions, vdaOrder } from './schemas.ts';
import type { MissionSource } from '../fleet-config.ts';
import { FuuzMissions } from './fuuz-missions.ts';
import { Transactions } from './transactions.ts';
import type { SentStep } from './transactions.ts';

/* the settings with their defaults; the values are as validateSettings let them through (numbers may be numeric strings) */
export interface FleetSettings {
  brokerUrl: string; username: string; password: string; mqttVersion: number | string; keepaliveS: number | string; reconnectDelayMs: number | string;
  clientIdPrefix: string; interfaceName: string; majorVersion: string; stateIntervalMs: number | string; visualizationIntervalMs: number | string;
  fleetIntervalMs: number | string; fleetTopic: string; missionSource: MissionSource; restPort: number | string; fleet: Record<string, unknown>;
}
type VdaTopic = 'state' | 'visualization' | 'connection' | 'factsheet';

export const DEFAULT_SETTINGS: FleetSettings = {
  brokerUrl: '', username: '', password: '', mqttVersion: 4, keepaliveS: 30, reconnectDelayMs: 2000, clientIdPrefix: 'amr-fleet',
  interfaceName: 'uagv', majorVersion: 'v2', stateIntervalMs: 5000, visualizationIntervalMs: 1000, fleetIntervalMs: 5000,
  fleetTopic: 'acme/columbus-dc/fleet', missionSource: 'simulator', restPort: 8090, fleet: {}
};
const SOFT = new Set(['stateIntervalMs', 'visualizationIntervalMs', 'fleetIntervalMs', 'reconnectDelayMs', 'fleet', 'restPort', 'missionSource']);

/* the settings (defaults filled in), settings.fleet among them; [] when valid */
export function validateSettings(s: Settings): string[] {
  return settingsErrors({ ...DEFAULT_SETTINGS, ...s });
}

/* a tag address: { robot, field }, { kpi } or { fleetControl } */
export function validateAddress(tag: { address?: Record<string, unknown> | null }): string[] {
  return addressErrors(tag.address || {});
}

/* one robot's MQTT session */
class AgvSession {
  p: FleetPublisher;
  serial: string;
  headers: Record<VdaTopic, number>;
  lastState: number; lastViz: number; dirty: boolean;
  early = { state: 0, viz: 0 };   /* share of the interval the next message comes early by: a robot sends when its loop gets to it, and never later than the interval */
  conn: Conn;
  /* its topics while this session lives: after a settings change the old ones still get their OFFLINE */
  readonly topic: string;
  constructor(pub: FleetPublisher, robot: { serial: string }) {
    this.p = pub; this.serial = robot.serial;
    const s = pub.settings();
    this.topic = `${s.interfaceName}/${s.majorVersion}/${this.manufacturer()}/${this.serial}`;
    this.headers = { state: 0, visualization: 0, connection: 0, factsheet: 0 };
    this.lastState = 0; this.lastViz = 0; this.dirty = true;
    this.conn = new Conn(pub.host, {
      kind: 'VDA 5050',
      clientId: () => pub.clientId('agv', this.serial),
      info: () => ({ robot: this.serial, base: this.base() }),
      will: () => ({ topic: this.base() + '/connection', payload: JSON.stringify(this.header('connection', false, { connectionState: 'CONNECTIONBROKEN' })), qos: 1, retain: true }),
      onConnect: c => this._onConnect(c),
      onMessage: (t, p) => this._onMessage(t, p)
    });
  }
  robot(): Robot | undefined { return this.p.fleet.robots.find(r => r.serial === this.serial); }
  manufacturer(): string { return TYPES[ROBOTS.find(r => r.serial === this.serial)!.type].manufacturer; }
  base(): string { return this.topic; }
  header(topic: VdaTopic, bump = true, body: object = {}) {
    const id = bump ? this.headers[topic]++ : this.headers[topic];
    return { headerId: id, timestamp: new Date().toISOString(), version: VDA_VERSION, manufacturer: this.manufacturer(), serialNumber: this.serial, ...body };
  }
  start(): void { this.conn.open(); }
  async _onConnect(c: Conn): Promise<void> {
    await c.subscribe([this.base() + '/order', this.base() + '/instantActions'], 0);
    await c.publish(this.base() + '/connection', JSON.stringify(this.header('connection', true, { connectionState: 'ONLINE' })), { qos: 1, retain: true });
    await this.publishFactsheet();
    await this.publishState();
    await this.publishViz();
  }
  async send(topic: VdaTopic, body: object, opts: { qos?: 0 | 1 | 2; retain?: boolean } = { qos: 0 }): Promise<boolean> {
    const l = this.p.sim.link();
    if (!this.conn.connected) { return false; }
    if (l.latencyMs) { await sleep(l.latencyMs); }
    let text = JSON.stringify(this.header(topic, true, body));
    if (l.error) { text = text.slice(0, text.length >> 1); this.conn.handle?.error('malformed VDA 5050 ' + topic); }
    return this.conn.publish(`${this.base()}/${topic}`, text, opts);
  }
  async publishState(): Promise<void> {
    const r = this.robot(); if (!r) { return; }
    this.dirty = false;
    this.early.state = this.p.earlyBy();
    if (await this.send('state', stateBody(this.p.fleet, r))) {
      this.lastState = Date.now();
      if (this.p.sim.log.on) { this.conn.log('out', `VDA 5050 state ${this.serial} #${this.headers.state - 1} ${r.state}${r.order && !r.order.done ? ' ' + r.order.orderId : ''}`); }
    }
  }
  async publishViz(): Promise<void> { this.early.viz = this.p.earlyBy(); const r = this.robot(); if (r && await this.send('visualization', visualizationBody(r))) { this.lastViz = Date.now(); } }
  async publishFactsheet(): Promise<void> { const r = this.robot(); if (r) { await this.send('factsheet', factsheetBody(r), { qos: 1, retain: true }); } }

  _onMessage(topic: string, payload: Buffer): void {
    const kind = topic.split('/').pop();
    const parsed = json(payload.toString('utf8'));
    if (!parsed.ok) {
      this.conn.log('error', `VDA 5050: invalid JSON on ${topic}`);
      const to = this.robot();
      if (kind === 'order' && to) { this.p.fleet.rejectOrder(to, '', 'invalid JSON'); void this.publishState(); }
      return;
    }
    const msg = parsed.value;
    const orderId = msg && typeof msg === 'object' ? (msg as { orderId?: unknown }).orderId : undefined;
    this.conn.log('in', `VDA 5050 ${kind} ${this.serial}${orderId ? ' ' + String(orderId) : ''}`);
    const f = this.p.fleet, r = this.robot();
    if (!r) { return; }
    if (kind === 'order') {
      const order = vdaOrder(msg);
      if (order.ok) { f.acceptOrder(r, order.value); } else { f.rejectOrder(r, orderId, order.error); }
    }
    else if (kind === 'instantActions') {
      const actions = vdaInstantActions(msg);
      if (!actions.ok) { this.conn.log('error', `VDA 5050: ${actions.error} on ${topic}`); return; }
      for (const a of actions.value) {
        const st: InstantState = { actionId: String(a.actionId || ''), actionType: String(a.actionType || ''), actionStatus: 'FINISHED' };
        let status = 'FINISHED', result = '';
        switch (a.actionType) {
          case 'startPause': r.paused = true; break;
          case 'stopPause': r.paused = false; break;
          case 'cancelOrder':
            if (f.cancelOrder(r, st)) { status = st.actionStatus; } else { status = 'FAILED'; result = 'no order to cancel'; f.rejectOrder(r, '', result, 'noOrderToCancel'); }
            break;
          case 'initPosition': if (r.lost) { f.relocalize(r, 'initPosition instant action'); } else { result = 'position already initialized'; } break;
          case 'factsheetRequest': void this.publishFactsheet(); break;
          case 'stateRequest': break;
          case 'startCharging': {
            const ch = f.freeSpot(r, 'charger');
            const busy = r.mission ? 'busy with a mission' : r.task?.kind === 'order' ? 'busy with an order' : '';
            if (ch && !busy) { f.setTask(r, { kind: 'charge', dest: ch, action: 'startCharging' }); } else { status = 'FAILED'; result = busy || 'no free charger'; }
            break;
          }
          default: status = 'FAILED'; result = 'actionType not supported';
        }
        r.instant.unshift(Object.assign(st, { actionStatus: status, resultDescription: result || undefined }));
        r.instant.length = Math.min(r.instant.length, 5);
      }
    }
    void this.publishState();
  }
  async stop(): Promise<void> { await this.conn.end(async c => { await c.publish(this.base() + '/connection', JSON.stringify(this.header('connection', true, { connectionState: 'OFFLINE' })), { qos: 1, retain: true }); }); }
}

export interface PublisherOptions { brokerUrl?: string | undefined; restPort?: number | undefined }

export class FleetPublisher {
  sim: Simulator;
  fleet: FleetRuntime;
  envBroker: string;
  restHost: string;
  restPortOverride: number | undefined;
  restPort = 0;
  agvs: Map<string, AgvSession>;
  fleetConn: Conn | null;
  lastFleet: number; missionsDirty: boolean; lastMissions: string;
  timer: NodeJS.Timeout | null;
  busy: Promise<unknown>;
  http: http.Server | null;
  handlers: Array<[string, (e: never) => void]>;
  off: () => boolean;
  transactions = new Transactions();
  fuuz: FuuzMissions;
  /* what every Conn reads: the simulator, the MQTT settings and the broker URL */
  readonly host: ConnHost;
  readonly random: Rng;

  constructor(sim: Simulator, fleet: FleetRuntime, { brokerUrl, restPort }: PublisherOptions = {}) {
    this.sim = sim; this.fleet = fleet;
    this.random = sim.rng.fork('publish');
    this.host = { sim, settings: () => this.connSettings(), brokerUrl: () => this.brokerUrl() };
    const env = decodeEnv(process.env);
    this.envBroker = brokerUrl || env.brokerUrl;
    this.restHost = env.restHost;
    this.restPortOverride = restPort;
    this.fuuz = new FuuzMissions(fleet, { source: () => this.settings().missionSource, connected: () => !!this.fleetConn?.connected,
      publish: need => this.fleetPub('-needs', need, false, 1) });
    fleet.ownDemand = this.settings().missionSource === 'simulator';
    this.agvs = new Map();
    this.fleetConn = null; this.lastFleet = 0; this.missionsDirty = true; this.lastMissions = '';
    this.timer = null; this.busy = Promise.resolve(); this.http = null;
    this.handlers = [
      ['link', (l: Link) => { if (!l.powered || !l.up) { for (const c of this.conns()) { if (c.connected) { c.drop(!l.powered ? 'power off' : 'link down'); } } } }],
      ['settings', (e: SettingsEvent) => {
        fleet.ownDemand = this.settings().missionSource === 'simulator';
        const keys = new Set([...Object.keys(e.settings || {}), ...Object.keys(e.prev || {})]);
        const hard = [...keys].filter(k => !SOFT.has(k) && JSON.stringify(e.settings?.[k]) !== JSON.stringify(e.prev?.[k]));
        if (hard.length) { this.serial(() => this.rebuild('settings changed: ' + hard.join(', '))); }
        if (JSON.stringify(e.settings?.restPort) !== JSON.stringify(e.prev?.restPort)) { this.serial(() => this.startRest()); }
      }]
    ];
    for (const [ev, fn] of this.handlers) { sim.on(ev, fn as (...a: unknown[]) => void); }
    this.off = fleet.on((kind, p) => {
      if (kind === 'robot') { const a = this.agvs.get(p.serial); if (a) { a.dirty = true; } this.missionsDirty = true; }
      else if (kind === 'mission') { this.missionsDirty = true; this.fuuz.phase(p); if ('pinned' in p) { this.publishStep(this.transactions.step(p)); } }
      else if (kind === 'event') { this.missionsDirty = true; this.serial(() => this.fleetPub('/events', p, false)); }
    });
  }
  settings(): FleetSettings { return { ...DEFAULT_SETTINGS, ...(this.sim.cfg.settings || {}) } as FleetSettings; }
  brokerUrl(): string { return this.settings().brokerUrl || this.envBroker; }
  /* the MQTT settings as Conn reads them (it coerces with + and || itself, so numeric strings behave as before) */
  connSettings(): ConnSettings {
    const s = this.settings();
    return { mqttVersion: s.mqttVersion, keepaliveS: +s.keepaliveS, username: s.username, password: s.password, reconnectDelayMs: +s.reconnectDelayMs };
  }
  clientId(kind: string, ...parts: string[]): string { return [this.settings().clientIdPrefix, kind, ...parts].join('-').replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 120); }
  conns(): Conn[] { return [...[...this.agvs.values()].map(a => a.conn), ...(this.fleetConn ? [this.fleetConn] : [])]; }
  serial(fn: () => unknown): Promise<unknown> { this.busy = this.busy.then(fn).catch((e: Error) => this.sim.log.add({ dir: 'error', summary: 'fleet publisher: ' + e.message })); return this.busy; }
  /* the topic of the running session, as AgvSession.topic */
  topic = '';
  fleetTopic(): string { return this.topic || this.settings().fleetTopic; }
  status(v: string): string { return JSON.stringify({ value: v, timestamp: Date.now(), site: SITE.name, robots: ROBOTS.length }); }

  build(): void {
    this.topic = this.settings().fleetTopic;
    for (const r of ROBOTS) { const a = new AgvSession(this, r); this.agvs.set(r.serial, a); a.start(); }
    this.fleetConn = new Conn(this.host, {
      kind: 'Fleet manager',
      clientId: () => this.clientId('fleet-manager'),
      info: () => ({ base: this.fleetTopic() }),
      will: () => ({ topic: this.fleetTopic() + '/status', payload: this.status('offline'), qos: 1, retain: true }),
      onMessage: (t, p) => this.onMessage(t, p),
      onConnect: async c => {
        await c.subscribe(['/missions/request', '-orders', '-acks', '-news'].map(x => this.fleetTopic() + x), 1);
        await c.publish(this.fleetTopic() + '/status', this.status('online'), { qos: 1, retain: true });
        this.missionsDirty = true; await this.publishFleet();
      }
    });
    this.fleetConn.open();
  }
  async stopAll(): Promise<void> {
    const agvs = [...this.agvs.values()], fc = this.fleetConn;
    this.agvs.clear(); this.fleetConn = null;
    await Promise.all([...agvs.map(a => a.stop().catch(() => {})), fc ? fc.end(async c => { await c.publish(this.fleetTopic() + '/status', this.status('offline'), { qos: 1, retain: true }); }).catch(() => {}) : null]);
  }
  async rebuild(why: string): Promise<void> { this.sim.log.add({ dir: 'info', summary: 'reconnecting every session: ' + why }); await this.stopAll(); this.build(); }

  /* the clock of a step starts when it is due: a publisher that is behind counts */
  publishStep(s: SentStep): void {
    this.serial(async () => { if (await this.fleetPub('-steps', { missionId: s.missionId, fuuzId: s.fuuzId, requestId: s.requestId, route: s.route, seq: s.seq, phase: s.phase, robot: s.robot, sentAt: s.sentAt }, false, 1)) { this.transactions.delivered(s.missionId, s.seq); } });
  }

  private onMessage(topic: string, payload: Buffer): void {
    const kind = topic.slice(this.fleetTopic().length);
    if (kind === '/missions/request') { this._onRequest(topic, payload); return; }
    const parsed = json(payload.toString('utf8'));
    const bad = (why: string): void => { this.fleetConn?.log('error', `${topic}: ${why}`); };
    if (!parsed.ok) { bad('invalid JSON'); return; }
    if (kind === '-acks') {
      const a = missionAck(parsed.value), r = a.ok ? this.transactions.ack(a.value) : { ok: false, reason: a.error };
      if (!r.ok) { bad(String(r.reason)); }
    } else if (kind === '-orders') {
      const o = missionOffer(parsed.value);
      if (!o.ok) { bad(o.error); return; }
      const m = o.value.mission, r = this.fuuz.offer(o.value);
      this.missionsDirty = true;
      /* MQTT has no reply: an accepted mission reports its first step, a refused one says so here */
      if (m && r.had && !this.transactions.repeat(m.id)) { r.accepted = false; r.reason = 'It was run before'; }
      if (m && !r.accepted) {
        this.serial(() => this.fleetPub('-steps', { missionId: m.id, fuuzId: m.fuuzId, needId: o.value.needId, seq: 0, phase: 'REFUSED', retry: r.retry ?? false, reason: r.reason, sentAt: new Date().toISOString() }, false, 1));
      }
    } else if (kind === '-news') { this.fuuz.news(parsed.value && typeof parsed.value === 'object' ? parsed.value : {}); }
  }

  /* <fleetTopic>/missions/request {type, from, to, robot, priority, load, requestId} → <fleetTopic>/missions/reply */
  _onRequest(_topic: string, payload: Buffer): void {
    const since = this.transactions.now();
    const parsed = json(payload.toString('utf8'));
    const req = parsed.ok ? parsed.value : null;
    const res: MissionRequestResult = req && typeof req === 'object' ? this.fleet.requestMission(req, 'MQTT') : { accepted: false, reason: 'invalid JSON', requestId: null };
    if (res.accepted) { this.transactions.answered(res.missionId, since, (req as { sentAt?: unknown }).sentAt); }
    this.fleetConn?.log('in', `mission request over MQTT: ${res.accepted ? 'accepted ' + res.missionId : 'rejected: ' + res.reason}`);
    this.missionsDirty = true;
    this.serial(() => this.fleetPub('/missions/reply', { timestamp: new Date().toISOString(), ...res }, false));
  }

  async fleetPub(suffix: string, body: unknown, retain: boolean, qos: 0 | 1 = 0): Promise<boolean> {
    const c = this.fleetConn;
    if (!c?.connected) { return false; }
    const l = this.sim.link();
    if (l.latencyMs) { await sleep(l.latencyMs); }
    return c.publish(this.fleetTopic() + suffix, JSON.stringify(body), { qos, retain });
  }
  async publishFleet(): Promise<void> {
    const k = { ...this.fleet.kpi(), robotsOnline: [...this.agvs.values()].filter(a => a.conn.connected).length };
    await this.fleetPub('/kpi', k, true);
    await this.publishMissions(true);
    this.lastFleet = Date.now();
  }
  async publishMissions(force: boolean): Promise<void> {
    const m = this.fleet.missions();
    const sig = JSON.stringify([m.queued.map(x => x.id + x.phase), m.active.map(x => x.id + x.phase + x.robot), m.recent.map(x => x.id)]);
    if (!force && sig === this.lastMissions) { this.missionsDirty = false; return; }
    this.lastMissions = sig; this.missionsDirty = false;
    await this.fleetPub('/missions', m, true);
  }

  earlyBy(): number { return Math.min(0.5, 0.2 * this.sim.irregularity()) * this.random.next(); }

  /* the publish loop: 100 ms, everything by its own interval; robot events publish state at once (250 ms apart) */
  async cycle(): Promise<void> {
    const s = this.settings(), now = Date.now();
    if (this.sim.isRunning()) { this.fuuz.tick(); }
    if (this.fleetConn?.connected) { for (const x of this.transactions.due()) { this.publishStep(x); } }
    const jobs: Array<Promise<unknown>> = [];
    for (const a of this.agvs.values()) {
      if (!a.conn.connected) { continue; }
      if (now - a.lastState >= +s.stateIntervalMs * (1 - a.early.state) - 5 || (a.dirty && now - a.lastState >= 250)) { jobs.push(a.publishState()); }
      if (now - a.lastViz >= +s.visualizationIntervalMs * (1 - a.early.viz) - 5) { jobs.push(a.publishViz()); }
    }
    if (now - this.lastFleet >= +s.fleetIntervalMs - 5) { jobs.push(this.publishFleet()); }
    else if (this.missionsDirty && now - this.lastFleet > 500) { jobs.push(this.publishMissions(false)); }
    await Promise.all(jobs);
  }

  async start(): Promise<void> {
    this.build();
    let running = false;
    this.timer = setInterval(() => { if (running) { return; } running = true; this.serial(() => this.cycle()).finally(() => { running = false; }); }, 100);
    await this.startRest();
    console.log(`[${this.sim.app.id}] ${ROBOTS.length} AMRs (VDA 5050 ${VDA_VERSION}) + fleet manager → ${this.brokerUrl()}${this.restPort ? `, fleet REST on :${this.restPort}` : ''}`);
  }
  async stop(): Promise<void> {
    clearInterval(this.timer ?? undefined);
    for (const [ev, fn] of this.handlers) { this.sim.off(ev, fn as (...a: unknown[]) => void); }
    this.off();
    await this.busy;
    await this.stopAll();
    await this.stopRest();
  }

  /* ── fleet-manager REST API (read + mission requests), like a MiR Fleet / OTTO Fleet Manager API ── */
  async stopRest(): Promise<void> { const h = this.http; this.http = null; this.restPort = 0; if (h) { await new Promise<void>(r => h.close(() => r())); } }
  async startRest(): Promise<void> {
    await this.stopRest();
    /* opts.restPort (tests: 0 = any free port) wins; settings.restPort 0 = off */
    const port = this.restPortOverride !== undefined ? +this.restPortOverride : +this.settings().restPort;
    if (this.restPortOverride === undefined && !port) { return; }
    const f = this.fleet, { origins } = apiSecurity();
    const send = (res: http.ServerResponse, code: number, body: unknown): void => { res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); res.end(JSON.stringify(body)); };
    const robotView = (r: Robot) => ({ serial: r.serial, type: r.type, model: r.T.seriesName, manufacturer: r.T.manufacturer, state: r.state, mode: r.mode, battery: Math.round(r.battery * 10) / 10, charging: r.charging,
      position: { x: r.x, y: r.y, theta: r.theta, mapId: SITE.mapId, initialized: !r.lost }, speed: r.v, node: r.node, missionId: r.mission?.id || null, orderId: r.order && !r.order.done ? r.order.orderId : null,
      loads: r.loads, errors: f.errors(r), distanceM: Math.round(r.distance), missionsDone: r.missionsDone, batteryHealth: r.soh, chargeCycles: r.cycles });
    const server = this.http = http.createServer((req, res) => {
      let u: URL;   /* a malformed request line answers 400 and must not end the process */
      try { u = new URL(String(req.url), 'http://x'); } catch { res.writeHead(400, { 'content-type': 'text/plain' }); res.end('bad request'); return; }
      const p = u.pathname.replace(/\/+$/, '');
      const method = req.method === 'HEAD' ? 'GET' : req.method;   /* Node leaves the body of a HEAD answer out */
      let id = '';
      try { id = decodeURIComponent(p.split('/').pop()!); } catch { send(res, 400, { error: 'malformed URL' }); return; }
      if (this.sim.log.on) { this.sim.log.add({ dir: 'in', summary: `REST ${req.method} ${p}` }); }
      const l = this.sim.link();
      if (!l.powered || !l.up || !l.accept) { req.socket.destroy(); return; }
      try {
        /* a page on another site may read, not change the fleet; a client that sends no Origin (Fuuz, a script) may do both */
        const { origin, host } = req.headers, allowed = originAllowed(origin, host, origins);
        if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': allowed ? 'GET,POST,DELETE' : 'GET' }); res.end(); return; }
        if (method !== 'GET' && !allowed) { return send(res, 403, { error: `origin ${origin} may not change this fleet (SIM_ALLOWED_ORIGINS)` }); }
        /* the root and /api/v1 answer like /status: an HTTP client's connection check (Fuuz HTTPClient) requests the base URL */
        if (method === 'GET' && (p === '' || p === '/api/v1' || p === '/api/v1/status')) { return send(res, 200, { site: SITE.name, mapId: SITE.mapId, robots: ROBOTS.length, vda5050: VDA_VERSION, running: this.sim.isRunning() }); }
        if (method === 'GET' && p === '/api/v1/kpi') { return send(res, 200, f.kpi()); }
        if (method === 'GET' && p === '/api/v1/robots') { return send(res, 200, f.robots.map(robotView)); }
        if (method === 'GET' && p.startsWith('/api/v1/robots/')) { const r = f.robots.find(x => x.serial === id); return r ? send(res, 200, robotView(r)) : send(res, 404, { error: 'no such robot' }); }
        if (method === 'GET' && p === '/api/v1/missions') { return send(res, 200, f.missions()); }
        if (method === 'GET' && p === '/api/v1/mission-transactions') { return send(res, 200, this.transactions.view()); }
        if (method === 'GET' && p === '/api/v1/map') { return send(res, 200, { ...SITE, blocked: [...f.blocked.keys()] }); }
        if (method === 'GET' && p === '/api/v1/events') { return send(res, 200, f.events.slice(-50).reverse()); }
        if (method === 'GET' && p === '/api/v1/mission-options') { return send(res, 200, f.requestOptions()); }
        if (method === 'GET' && p.startsWith('/api/v1/missions/')) {
          const m = f.queue.find(x => x.id === id) || f.active.get(id);
          const d = m ? f.missionView(m) : f.done.find(x => x.id === id);
          return d ? send(res, 200, d) : send(res, 404, { error: 'no mission ' + id });
        }
        /* POST /api/v1/missions: 201 with the mission, or 400 with the reason. POST /api/v1/mission-requests: always 200
           with { accepted, missionId, mission } or { accepted: false, reason } (for clients that treat 4xx as a failure). */
        if (req.method === 'POST' && ['/api/v1/missions', '/api/v1/mission-requests'].includes(p)) {
          const since = this.transactions.now();
          let b = '';
          req.on('data', (d: Buffer) => { b += d; if (b.length > 65536) { req.destroy(); } });
          req.on('end', () => {
            const parsed = json(b || '{}');
            if (!parsed.ok) { return send(res, p.endsWith('requests') ? 200 : 400, { accepted: false, reason: 'invalid JSON', error: 'invalid JSON' }); }
            const body = parsed.value;
            const { source, sentAt } = (body && typeof body === 'object' ? body : {}) as { source?: unknown; sentAt?: unknown };
            let r: MissionRequestResult;
            try { r = f.requestMission(body && typeof body === 'object' ? body : {}, String(source || '').slice(0, 24) || 'REST'); } catch (e) { return send(res, 500, { error: (e as Error).message }); }
            this.missionsDirty = true;
            if (r.accepted) { this.transactions.answered(r.missionId, since, sentAt); }
            if (p.endsWith('requests')) { return send(res, 200, r); }
            return r.accepted ? send(res, 201, r.mission) : send(res, 400, { error: r.reason });
          });
          return;
        }
        if (req.method === 'DELETE' && p.startsWith('/api/v1/missions/')) {
          const m = f.cancelQueued(id, 'REST');
          if (!m) { return send(res, 404, { error: 'no queued mission ' + id }); }
          this.missionsDirty = true;
          return send(res, 200, f.missionView(m));
        }
        send(res, 404, { error: 'not found', endpoints: ['GET /api/v1/status', 'GET /api/v1/kpi', 'GET /api/v1/robots[/<serial>]', 'GET /api/v1/missions[/<id>]', 'GET /api/v1/mission-options', 'POST /api/v1/missions {type, from, to, robot, priority, load}', 'POST /api/v1/mission-requests', 'GET /api/v1/mission-transactions', 'DELETE /api/v1/missions/<id>', 'GET /api/v1/map', 'GET /api/v1/events'] });
      } catch (e) { send(res, 500, { error: (e as Error).message }); }
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, this.restHost, resolve); });
    this.restPort = (server.address() as AddressInfo).port;
  }
}

export async function startServer(sim: Simulator, fleet: FleetRuntime, opts: PublisherOptions = {}): Promise<FleetPublisher> {
  const p = new FleetPublisher(sim, fleet, opts);
  await p.start();
  return p;
}
