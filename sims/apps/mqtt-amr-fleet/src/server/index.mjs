/*
 * The MQTT side of the AMR fleet: VDA 5050 2.0 per robot plus the fleet manager's own topics, and a small
 * fleet-manager REST API. The fleet itself is the FleetRuntime (../fleet.mjs); this layer only publishes it.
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
 *
 * Device faults (sim.link()) act on every session through Conn (../../mqtt-factory/src/server/conn.mjs): comm
 * loss / power off drop the sockets without DISCONNECT, so the broker publishes each Will.
 */
import http from 'node:http';
import { Conn, sleep } from '@plant-sim/mqtt-factory/src/server/conn.mjs';
import { CONTROLS, DEFAULT_FLEET } from '../fleet.mjs';
import { ROBOTS, SITE, TYPES } from '../site.mjs';
import { VDA_VERSION, stateBody, visualizationBody, factsheetBody } from '../vda.mjs';

export const DEFAULT_SETTINGS = {
  brokerUrl: '', username: '', password: '', mqttVersion: 4, keepaliveS: 30, reconnectDelayMs: 2000, clientIdPrefix: 'amr-fleet',
  interfaceName: 'uagv', majorVersion: 'v2', stateIntervalMs: 5000, visualizationIntervalMs: 1000, fleetIntervalMs: 5000,
  fleetTopic: 'acme/columbus-dc/fleet', restPort: 8090, fleet: {}
};
const SOFT = new Set(['stateIntervalMs', 'visualizationIntervalMs', 'fleetIntervalMs', 'reconnectDelayMs', 'fleet', 'restPort']);
const SEG = /^[A-Za-z0-9_.-]+$/;
const ROBOT_FIELDS = ['State', 'Battery', 'X', 'Y', 'Speed', 'Mission', 'Charging', 'Errors'];

export function validateSettings(s) {
  const errs = [];
  const v = { ...DEFAULT_SETTINGS, ...s };
  if (![4, 5].includes(+v.mqttVersion)) { errs.push('mqttVersion must be 4 (3.1.1) or 5'); }
  if (v.brokerUrl && !/^(mqtts?|wss?|tcp):\/\//.test(v.brokerUrl)) { errs.push('brokerUrl must start with mqtt://, mqtts://, ws:// or wss://'); }
  for (const k of ['interfaceName', 'majorVersion']) { if (!SEG.test(String(v[k]))) { errs.push(`${k}: one topic segment (letters, digits, _ - .)`); } }
  if (!/^v\d+$/.test(String(v.majorVersion))) { errs.push('majorVersion must look like v2'); }
  if (!(+v.stateIntervalMs >= 250 && +v.stateIntervalMs <= 30000)) { errs.push('stateIntervalMs must be 250..30000 (VDA 5050: at least every 30 s)'); }
  if (!(+v.visualizationIntervalMs >= 100)) { errs.push('visualizationIntervalMs must be >= 100'); }
  if (!(+v.fleetIntervalMs >= 250)) { errs.push('fleetIntervalMs must be >= 250'); }
  if (!v.fleetTopic || /[+#]/.test(v.fleetTopic) || /^\/|\/$/.test(v.fleetTopic)) { errs.push('fleetTopic: a topic without + # or leading / trailing /'); }
  if (!(Number.isInteger(+v.restPort) && +v.restPort >= 0 && +v.restPort < 65536)) { errs.push('restPort must be 0..65535 (0 = off)'); }
  const f = v.fleet;
  if (f !== undefined) {
    if (!f || typeof f !== 'object' || Array.isArray(f)) { errs.push('fleet must be an object'); return errs; }
    const known = new Set(Object.keys(DEFAULT_FLEET));
    for (const [k, x] of Object.entries(f)) {
      if (!known.has(k)) { errs.push('fleet: unknown setting ' + k); continue; }
      const d = DEFAULT_FLEET[k];
      if (typeof d === 'number' && !(Number.isFinite(+x) && +x >= 0)) { errs.push(`fleet.${k} must be a number >= 0`); }
      if (d && typeof d === 'object' && !(x && +x.min >= 0 && +x.max >= +x.min)) { errs.push(`fleet.${k} must be { min, max } with 0 <= min <= max`); }
    }
    if (f.startTime && Number.isNaN(Date.parse(f.startTime))) { errs.push('fleet.startTime must be an ISO date-time or empty'); }
    for (const k of ['lowBatteryPct', 'chargeTargetPct', 'opportunityPct', 'releaseMinPct', 'criticalBatteryPct']) { if (f[k] !== undefined && !(+f[k] <= 100)) { errs.push(`fleet.${k} must be <= 100`); } }
  }
  return errs;
}

export function validateAddress(tag) {
  const a = tag.address || {};
  if (a.fleetControl !== undefined) { return CONTROLS.includes(a.fleetControl) ? [] : ['fleetControl must be one of ' + CONTROLS.join(', ')]; }
  if (a.robot !== undefined) {
    const errs = [];
    if (!ROBOTS.some(r => r.serial === a.robot)) { errs.push('robot must be one of ' + ROBOTS.map(r => r.serial).join(', ')); }
    if (!ROBOT_FIELDS.includes(a.field)) { errs.push('field must be one of ' + ROBOT_FIELDS.join(', ')); }
    return errs;
  }
  if (a.kpi !== undefined) { return typeof a.kpi === 'string' && a.kpi ? [] : ['kpi must name a fleet KPI']; }
  return ['address needs robot + field, kpi, or fleetControl'];
}

/* one robot's MQTT session */
class AgvSession {
  constructor(pub, robot) {
    this.p = pub; this.serial = robot.serial;
    this.headers = { state: 0, visualization: 0, connection: 0, factsheet: 0 };
    this.lastState = 0; this.lastViz = 0; this.dirty = true;
    this.conn = new Conn(pub, {
      kind: 'VDA 5050',
      clientId: () => pub.clientId('agv', this.serial),
      info: () => ({ robot: this.serial, base: this.base() }),
      will: () => ({ topic: this.base() + '/connection', payload: JSON.stringify(this.header('connection', false, { connectionState: 'CONNECTIONBROKEN' })), qos: 1, retain: true }),
      onConnect: c => this._onConnect(c),
      onMessage: (t, p) => this._onMessage(t, p)
    });
  }
  robot() { return this.p.fleet.robots.find(r => r.serial === this.serial); }
  manufacturer() { return TYPES[ROBOTS.find(r => r.serial === this.serial).type].manufacturer; }
  base() { const s = this.p.settings(); return `${s.interfaceName}/${s.majorVersion}/${this.manufacturer()}/${this.serial}`; }
  header(topic, bump = true, body = {}) {
    const id = bump ? this.headers[topic]++ : this.headers[topic];
    return { headerId: id, timestamp: new Date().toISOString(), version: VDA_VERSION, manufacturer: this.manufacturer(), serialNumber: this.serial, ...body };
  }
  start() { this.conn.open(); }
  async _onConnect(c) {
    await c.subscribe([this.base() + '/order', this.base() + '/instantActions'], 0);
    await c.publish(this.base() + '/connection', JSON.stringify(this.header('connection', true, { connectionState: 'ONLINE' })), { qos: 1, retain: true });
    await this.publishFactsheet();
    await this.publishState();
    await this.publishViz();
  }
  async send(topic, body, opts = { qos: 0 }) {
    const l = this.p.sim.link();
    if (!this.conn.connected) { return false; }
    if (l.latencyMs) { await sleep(l.latencyMs); }
    let text = JSON.stringify(this.header(topic, true, body));
    if (l.error) { text = text.slice(0, text.length >> 1); this.conn.handle?.error('malformed VDA 5050 ' + topic); }
    return this.conn.publish(`${this.base()}/${topic}`, text, opts);
  }
  async publishState() {
    const r = this.robot(); if (!r) { return; }
    this.dirty = false;
    if (await this.send('state', stateBody(this.p.fleet, r))) {
      this.lastState = Date.now();
      if (this.p.sim.log.on) { this.conn.log('out', `VDA 5050 state ${this.serial} #${this.headers.state - 1} ${r.state}${r.order && !r.order.done ? ' ' + r.order.orderId : ''}`); }
    }
  }
  async publishViz() { const r = this.robot(); if (r && await this.send('visualization', visualizationBody(r))) { this.lastViz = Date.now(); } }
  async publishFactsheet() { const r = this.robot(); if (r) { await this.send('factsheet', factsheetBody(r), { qos: 1, retain: true }); } }

  _onMessage(topic, payload) {
    let msg;
    const kind = topic.split('/').pop();
    try { msg = JSON.parse(payload.toString('utf8')); } catch { this.conn.log('error', `VDA 5050: invalid JSON on ${topic}`); return; }
    this.conn.log('in', `VDA 5050 ${kind} ${this.serial}${msg.orderId ? ' ' + msg.orderId : ''}`);
    const f = this.p.fleet, r = this.robot();
    if (!r) { return; }
    if (kind === 'order') { f.acceptOrder(r, msg); }
    else if (kind === 'instantActions') {
      for (const a of msg.actions || msg.instantActions || []) {
        let status = 'FINISHED', result = '';
        switch (a.actionType) {
          case 'startPause': r.paused = true; break;
          case 'stopPause': r.paused = false; break;
          case 'cancelOrder': f.cancelOrder(r); break;
          case 'initPosition': if (r.lost) { f.relocalize(r, 'initPosition instant action'); } else { result = 'position already initialized'; } break;
          case 'factsheetRequest': this.publishFactsheet(); break;
          case 'stateRequest': break;
          case 'startCharging': {
            const ch = f.freeSpot(r, 'charger');
            if (ch && !r.mission) { f.setTask(r, { kind: 'charge', dest: ch, action: 'startCharging' }); } else { status = 'FAILED'; result = r.mission ? 'busy with a mission' : 'no free charger'; }
            break;
          }
          default: status = 'FAILED'; result = 'actionType not supported';
        }
        r.instant.unshift({ actionId: String(a.actionId || ''), actionType: String(a.actionType || ''), actionStatus: status, resultDescription: result || undefined });
        r.instant.length = Math.min(r.instant.length, 5);
      }
    }
    this.publishState();
  }
  async stop() { await this.conn.end(async c => { await c.publish(this.base() + '/connection', JSON.stringify(this.header('connection', true, { connectionState: 'OFFLINE' })), { qos: 1, retain: true }); }); }
}

export class FleetPublisher {
  constructor(sim, fleet, { brokerUrl, restPort } = {}) {
    this.sim = sim; this.fleet = fleet;
    this.envBroker = brokerUrl || process.env.BROKER_URL || 'mqtt://localhost:1883';
    this.restPortOverride = restPort;
    this.agvs = new Map();
    this.fleetConn = null; this.lastFleet = 0; this.missionsDirty = true; this.lastMissions = '';
    this.timer = null; this.busy = Promise.resolve(); this.http = null;
    this.handlers = [
      ['link', l => { if (!l.powered || !l.up) { for (const c of this.conns()) { if (c.connected) { c.drop(!l.powered ? 'power off' : 'link down'); } } } }],
      ['settings', e => {
        const keys = new Set([...Object.keys(e.settings || {}), ...Object.keys(e.prev || {})]);
        const hard = [...keys].filter(k => !SOFT.has(k) && JSON.stringify(e.settings?.[k]) !== JSON.stringify(e.prev?.[k]));
        if (hard.length) { this.serial(() => this.rebuild('settings changed: ' + hard.join(', '))); }
        if (JSON.stringify(e.settings?.restPort) !== JSON.stringify(e.prev?.restPort)) { this.serial(() => this.startRest()); }
      }]
    ];
    for (const [ev, fn] of this.handlers) { sim.on(ev, fn); }
    this.off = fleet.on((kind, p) => {
      if (kind === 'robot') { const a = this.agvs.get(p.serial); if (a) { a.dirty = true; } this.missionsDirty = true; }
      else if (kind === 'mission') { this.missionsDirty = true; }
      else if (kind === 'event') { this.missionsDirty = true; this.serial(() => this.fleetPub('events', p, false)); }
    });
  }
  settings() { return { ...DEFAULT_SETTINGS, ...(this.sim.cfg.settings || {}) }; }
  brokerUrl() { return this.settings().brokerUrl || this.envBroker; }
  clientId(kind, ...parts) { return [this.settings().clientIdPrefix, kind, ...parts].join('-').replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 120); }
  conns() { return [...[...this.agvs.values()].map(a => a.conn), ...(this.fleetConn ? [this.fleetConn] : [])]; }
  serial(fn) { this.busy = this.busy.then(fn).catch(e => this.sim.log.add({ dir: 'error', summary: 'fleet publisher: ' + e.message })); return this.busy; }
  fleetTopic() { return this.settings().fleetTopic; }
  status(v) { return JSON.stringify({ value: v, timestamp: Date.now(), site: SITE.name, robots: ROBOTS.length }); }

  build() {
    for (const r of ROBOTS) { const a = new AgvSession(this, r); this.agvs.set(r.serial, a); a.start(); }
    this.fleetConn = new Conn(this, {
      kind: 'Fleet manager',
      clientId: () => this.clientId('fleet-manager'),
      info: () => ({ base: this.fleetTopic() }),
      will: () => ({ topic: this.fleetTopic() + '/status', payload: this.status('offline'), qos: 1, retain: true }),
      onMessage: (t, p) => this._onRequest(t, p),
      onConnect: async c => {
        await c.subscribe([this.fleetTopic() + '/missions/request'], 1);
        await c.publish(this.fleetTopic() + '/status', this.status('online'), { qos: 1, retain: true });
        this.missionsDirty = true; await this.publishFleet();
      }
    });
    this.fleetConn.open();
  }
  async stopAll() {
    const agvs = [...this.agvs.values()], fc = this.fleetConn;
    this.agvs.clear(); this.fleetConn = null;
    await Promise.all([...agvs.map(a => a.stop().catch(() => {})), fc ? fc.end(async c => { await c.publish(this.fleetTopic() + '/status', this.status('offline'), { qos: 1, retain: true }); }).catch(() => {}) : null]);
  }
  async rebuild(why) { this.sim.log.add({ dir: 'info', summary: 'reconnecting every session: ' + why }); await this.stopAll(); this.build(); }

  /* <fleetTopic>/missions/request {type, from, to, robot, priority, load, requestId} → <fleetTopic>/missions/reply */
  _onRequest(topic, payload) {
    let req;
    try { req = JSON.parse(payload.toString('utf8')); } catch { req = null; }
    const res = req && typeof req === 'object' ? this.fleet.requestMission(req, 'MQTT') : { accepted: false, reason: 'invalid JSON', requestId: null };
    this.fleetConn?.log('in', `mission request over MQTT: ${res.accepted ? 'accepted ' + res.missionId : 'rejected: ' + res.reason}`);
    this.missionsDirty = true;
    this.serial(() => this.fleetPub('missions/reply', { timestamp: new Date().toISOString(), ...res }, false));
  }

  async fleetPub(sub, body, retain) {
    const c = this.fleetConn;
    if (!c?.connected) { return false; }
    const l = this.sim.link();
    if (l.latencyMs) { await sleep(l.latencyMs); }
    return c.publish(`${this.fleetTopic()}/${sub}`, JSON.stringify(body), { qos: 0, retain });
  }
  async publishFleet() {
    const k = this.fleet.kpi();
    k.robotsOnline = [...this.agvs.values()].filter(a => a.conn.connected).length;
    await this.fleetPub('kpi', k, true);
    await this.publishMissions(true);
    this.lastFleet = Date.now();
  }
  async publishMissions(force) {
    const m = this.fleet.missions();
    const sig = JSON.stringify([m.queued.map(x => x.id + x.phase), m.active.map(x => x.id + x.phase + x.robot), m.recent.map(x => x.id)]);
    if (!force && sig === this.lastMissions) { this.missionsDirty = false; return; }
    this.lastMissions = sig; this.missionsDirty = false;
    await this.fleetPub('missions', m, true);
  }

  /* the publish loop: 100 ms, everything by its own interval; robot events publish state at once (250 ms apart) */
  async cycle() {
    const s = this.settings(), now = Date.now();
    const jobs = [];
    for (const a of this.agvs.values()) {
      if (!a.conn.connected) { continue; }
      if (now - a.lastState >= +s.stateIntervalMs - 5 || (a.dirty && now - a.lastState >= 250)) { jobs.push(a.publishState()); }
      if (now - a.lastViz >= +s.visualizationIntervalMs - 5) { jobs.push(a.publishViz()); }
    }
    if (now - this.lastFleet >= +s.fleetIntervalMs - 5) { jobs.push(this.publishFleet()); }
    else if (this.missionsDirty && now - this.lastFleet > 500) { jobs.push(this.publishMissions(false)); }
    await Promise.all(jobs);
  }

  async start() {
    this.build();
    let running = false;
    this.timer = setInterval(() => { if (running) { return; } running = true; this.serial(() => this.cycle()).finally(() => { running = false; }); }, 100);
    await this.startRest();
    console.log(`[${this.sim.app.id}] ${ROBOTS.length} AMRs (VDA 5050 ${VDA_VERSION}) + fleet manager → ${this.brokerUrl()}${this.restPort ? `, fleet REST on :${this.restPort}` : ''}`);
  }
  async stop() {
    clearInterval(this.timer);
    for (const [ev, fn] of this.handlers) { this.sim.off(ev, fn); }
    this.off();
    await this.busy;
    await this.stopAll();
    await this.stopRest();
  }

  /* ── fleet-manager REST API (read + mission requests), like a MiR Fleet / OTTO Fleet Manager API ── */
  async stopRest() { const h = this.http; this.http = null; this.restPort = 0; if (h) { await new Promise(r => h.close(() => r())); } }
  async startRest() {
    await this.stopRest();
    /* opts.restPort (tests: 0 = any free port) wins; settings.restPort 0 = off */
    const port = this.restPortOverride !== undefined ? +this.restPortOverride : +this.settings().restPort;
    if (this.restPortOverride === undefined && !port) { return; }
    const f = this.fleet;
    const send = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); res.end(JSON.stringify(body)); };
    const robotView = r => ({ serial: r.serial, type: r.type, model: r.T.seriesName, manufacturer: r.T.manufacturer, state: r.state, mode: r.mode, battery: Math.round(r.battery * 10) / 10, charging: r.charging,
      position: { x: r.x, y: r.y, theta: r.theta, mapId: SITE.mapId, initialized: !r.lost }, speed: r.v, node: r.node, missionId: r.mission?.id || null, orderId: r.order && !r.order.done ? r.order.orderId : null,
      loads: r.loads, errors: f.errors(r), distanceM: Math.round(r.distance), missionsDone: r.missionsDone, batteryHealth: r.soh, chargeCycles: r.cycles });
    this.http = http.createServer((req, res) => {
      let u;   /* a malformed request line answers 400 and must not end the process */
      try { u = new URL(req.url, 'http://x'); } catch { res.writeHead(400, { 'content-type': 'text/plain' }); return res.end('bad request'); }
      const p = u.pathname.replace(/\/+$/, '');
      if (this.sim.log.on) { this.sim.log.add({ dir: 'in', summary: `REST ${req.method} ${p}` }); }
      const l = this.sim.link();
      if (!l.powered || !l.up || !l.accept) { req.socket.destroy(); return; }
      try {
        if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'GET,POST,DELETE' }); res.end(); return; }
        /* the root and /api/v1 answer like /status: an HTTP client's connection check (Fuuz HTTPClient) requests the base URL */
        if ((req.method === 'GET' || req.method === 'HEAD') && (p === '' || p === '/api/v1' || p === '/api/v1/status')) { return send(res, 200, { site: SITE.name, mapId: SITE.mapId, robots: ROBOTS.length, vda5050: VDA_VERSION, running: this.sim.isRunning() }); }
        if (req.method === 'GET' && p === '/api/v1/kpi') { return send(res, 200, f.kpi()); }
        if (req.method === 'GET' && p === '/api/v1/robots') { return send(res, 200, f.robots.map(robotView)); }
        if (req.method === 'GET' && p.startsWith('/api/v1/robots/')) { const r = f.robots.find(x => x.serial === decodeURIComponent(p.split('/').pop())); return r ? send(res, 200, robotView(r)) : send(res, 404, { error: 'no such robot' }); }
        if (req.method === 'GET' && p === '/api/v1/missions') { return send(res, 200, f.missions()); }
        if (req.method === 'GET' && p === '/api/v1/map') { return send(res, 200, { ...SITE, blocked: [...f.blocked.keys()] }); }
        if (req.method === 'GET' && p === '/api/v1/events') { return send(res, 200, f.events.slice(-50).reverse()); }
        if (req.method === 'GET' && p === '/api/v1/mission-options') { return send(res, 200, f.requestOptions()); }
        if (req.method === 'GET' && p.startsWith('/api/v1/missions/')) {
          const id = decodeURIComponent(p.split('/').pop());
          const m = f.queue.find(x => x.id === id) || f.active.get(id);
          const d = m ? f.missionView(m) : f.done.find(x => x.id === id);
          return d ? send(res, 200, d) : send(res, 404, { error: 'no mission ' + id });
        }
        /* POST /api/v1/missions: 201 with the mission, or 400 with the reason. POST /api/v1/mission-requests: always 200
           with { accepted, missionId, mission } or { accepted: false, reason } (for clients that treat 4xx as a failure). */
        if (req.method === 'POST' && (p === '/api/v1/missions' || p === '/api/v1/mission-requests')) {
          let b = '';
          req.on('data', d => { b += d; if (b.length > 65536) { req.destroy(); } });
          req.on('end', () => {
            let body;
            try { body = JSON.parse(b || '{}'); } catch { return send(res, p.endsWith('requests') ? 200 : 400, { accepted: false, reason: 'invalid JSON', error: 'invalid JSON' }); }
            const r = f.requestMission(body && typeof body === 'object' ? body : {}, String(body?.source || '').slice(0, 24) || 'REST');
            this.missionsDirty = true;
            if (p.endsWith('requests')) { return send(res, 200, r); }
            return r.accepted ? send(res, 201, r.mission) : send(res, 400, { error: r.reason });
          });
          return;
        }
        if (req.method === 'DELETE' && p.startsWith('/api/v1/missions/')) {
          const id = decodeURIComponent(p.split('/').pop()), i = f.queue.findIndex(m => m.id === id);
          if (i < 0) { return send(res, 404, { error: 'no queued mission ' + id }); }
          const [m] = f.queue.splice(i, 1); m.state = 'CANCELLED'; f.setPhase(m, 'CANCELLED');
          f.event('INFO', 'mission', `${m.id} canceled over REST`, null, m.id);
          this.missionsDirty = true;
          return send(res, 200, f.missionView(m));
        }
        send(res, 404, { error: 'not found', endpoints: ['GET /api/v1/status', 'GET /api/v1/kpi', 'GET /api/v1/robots[/<serial>]', 'GET /api/v1/missions[/<id>]', 'GET /api/v1/mission-options', 'POST /api/v1/missions {type, from, to, robot, priority, load}', 'POST /api/v1/mission-requests', 'DELETE /api/v1/missions/<id>', 'GET /api/v1/map', 'GET /api/v1/events'] });
      } catch (e) { send(res, 500, { error: e.message }); }
    });
    await new Promise((resolve, reject) => { this.http.once('error', reject); this.http.listen(port, process.env.REST_HOST || '0.0.0.0', resolve); });
    this.restPort = this.http.address().port;
  }
}

export async function startServer(sim, fleet, opts = {}) {
  const p = new FleetPublisher(sim, fleet, opts);
  await p.start();
  return p;
}
