/*
 * Open Protocol torque-controller driver for the Fuuz Device Gateway (a plant-sim experiment).
 *
 * How it loads: the gateway scans its drivers folder (and every folder in FUUZ_DRIVER_PATHS) for a manifest.json and
 * requires the bundle it names; the bundle's `default` export must be a class with a static DRIVER_ID. A device in Fuuz
 * can only name a driver id the tenant's catalog has, and tenants cannot add ids, so this driver registers as
 * `tcpSocket` (driver type tcp: subscription type tcpSocketReceiveData, functions tcpWrite → write, tcpStatus → status).
 * The official TCP Socket driver has the same id: it ships as the TCPClient package (whose code registers tcpSocket). When
 * it is installed, this driver EXTENDS it: a device whose configuration says "protocol": "openProtocol" gets the Open
 * Protocol handling below, and every other TCP Socket device runs the official code unchanged. Without it, this driver
 * is a plain TCP client too (protocol "raw").
 *
 * The base class: everything that talks to Fuuz (device requests, function calls with schema validation, status sync,
 * publishing to device subscriptions, store and forward) is the shared `Device` class compiled into every official
 * driver bundle. This file contains none of that code: at device construction it requires an official driver bundle
 * the gateway already has, walks its class chain to that base, and extends it. So the gateway needs at least one
 * official driver installed (any device using an official driver installs one; HTTPClient is the lightest).
 *
 * Open Protocol (ASCII, 20-character header, NUL-terminated), the client side:
 *   connect → MID 0001 start → 0002 ack → MID 0060 subscribe to last tightening → 0005
 *   every result: MID 0061 rev 1 → parsed and published as JSON to each tcpSocketReceiveData subscription → MID 0062 ack
 *   MID 9999 keep-alive every keepAliveSeconds; reconnect after reconnectSeconds when the socket drops
 *   tcpWrite { data }: "0042" / "0018:007" / a JSON { "mid": "0019", "data": "00104" } sends that MID; anything else
 *   is written as raw text. protocol: "raw" turns the Open Protocol handling off (a plain TCP client).
 */
'use strict';
const net = require('net');
const fs = require('fs');
const path = require('path');

const VERSION = require('./manifest.json').version;
const NUL = '\u0000';
const pad0 = (v, w) => String(Math.max(0, Math.round(+v || 0))).padStart(w, '0').slice(-w);
const frame = (mid, data = '', rev = 1) => pad0(20 + data.length, 4) + pad0(mid, 4) + pad0(rev, 3) + '0' + '01' + '01' + '    ' + data + NUL;
const F0061 = [['01', 'cellId', 4], ['02', 'channelId', 2], ['03', 'controllerName', 25, 'a'], ['04', 'vin', 25, 'a'], ['05', 'jobId', 2], ['06', 'pset', 3],
  ['07', 'batchSize', 4], ['08', 'batchCounter', 4], ['09', 'tighteningStatus', 1], ['10', 'torqueStatus', 1], ['11', 'angleStatus', 1], ['12', 'torqueMin', 6, 't'],
  ['13', 'torqueMax', 6, 't'], ['14', 'torqueTarget', 6, 't'], ['15', 'torque', 6, 't'], ['16', 'angleMin', 5], ['17', 'angleMax', 5], ['18', 'angleTarget', 5],
  ['19', 'angle', 5], ['20', 'timestamp', 19, 'a'], ['21', 'psetChangedAt', 19, 'a'], ['22', 'batchStatus', 1], ['23', 'tighteningId', 10]];
const LIMIT = ['Low', 'OK', 'High'];
function parse0061(data) {
  const r = {};
  let p = 0;
  for (const [id, key, w, kind] of F0061) {
    if (data.slice(p, p + 2) !== id) { throw new Error(`MID 0061: expected parameter ${id} at ${p}`); }
    const raw = data.slice(p + 2, p + 2 + w);
    r[key] = kind === 'a' ? raw.trimEnd() : kind === 't' ? +raw / 100 : +raw;
    p += 2 + w;
  }
  r.ok = r.tighteningStatus === 1;
  r.status = r.ok ? 'OK' : 'NOK';
  r.torqueResult = LIMIT[r.torqueStatus] || String(r.torqueStatus);
  r.angleResult = LIMIT[r.angleStatus] || String(r.angleStatus);
  r.batch = ['NOK', 'OK', 'Not used'][r.batchStatus] || String(r.batchStatus);
  return r;
}

const CONFIGURATION_SCHEMA = {
  type: 'object',
  properties: {
    host: { title: 'Host', description: 'The torque controller host name or IP address.', type: 'string' },
    port: { title: 'Port', description: 'The Open Protocol port (4545 on most controllers).', type: 'number', default: 4545 },
    protocol: { title: 'Protocol', description: 'openProtocol: start, subscribe to tightening results, keep-alive and acknowledge. raw: a plain TCP client that publishes whatever arrives.', type: 'string', enum: ['openProtocol', 'raw'], default: 'openProtocol' },
    keepAliveSeconds: { title: 'Keep-alive (s)', description: 'MID 9999 interval; controllers drop a client that is silent for 15 s.', type: 'number', default: 10 },
    reconnectSeconds: { title: 'Reconnect (s)', description: 'Wait before reconnecting after the socket drops.', type: 'number', default: 5 },
    writeOnConnect: { title: 'Write on Connect', type: 'boolean', default: false },
    dataFlowId: { type: 'string' }
  },
  required: ['host', 'port', 'writeOnConnect']
};
const FUNCTION_SCHEMAS = {
  write: {
    title: 'Write', description: 'Send an Open Protocol MID ("0042", "0018:007", or { "mid": "0019", "data": "00104" }) or raw text to the controller.',
    request: { type: 'object', properties: { data: { title: 'Data', type: 'string' } }, required: ['data'] },
    response: { type: 'object', properties: { response: { type: 'string', title: 'Response Message' } } }
  },
  status: {
    title: 'Status', description: 'Connection and Open Protocol session state.', request: null,
    response: { type: 'object', properties: { ok: { type: 'boolean' }, message: { type: 'string' }, info: { type: 'object' } }, required: ['ok', 'message', 'info'] }
  }
};

/* the shared Device base class, from an official driver bundle the gateway already loaded */
let BASE = null;
function findBase() {
  if (BASE) { return BASE; }
  let device = null, official = null;
  const roots = [path.dirname(__dirname), path.join(process.cwd(), 'drivers'), ...String(process.env.FUUZ_DRIVER_PATHS || '').split(':').filter(Boolean)];
  for (const root of [...new Set(roots)]) {
    let dirs = [];
    try { dirs = fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => path.join(root, d.name)); } catch { continue; }
    for (const dir of dirs) {
      if (path.resolve(dir) === path.resolve(__dirname)) { continue; }
      try {
        const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
        if (!m.bundle) { continue; }
        const D = require(path.join(dir, m.bundle)).default;
        if (!D || D === module.exports.default) { continue; }
        if (D.DRIVER_ID === 'tcpSocket' && !official) { official = D; }
        let C = D;
        while (C && Object.getPrototypeOf(C) && !(C.prototype && Object.prototype.hasOwnProperty.call(C.prototype, '_subscriptionSetupInternal'))) { C = Object.getPrototypeOf(C); }
        if (!device && C && C.prototype && typeof C.prototype.publishToDeviceSubscription === 'function') { device = C; }
      } catch { /* not a driver, or one we cannot load: try the next */ }
    }
  }
  /* each official bundle compiles its own copy of Device, with its own private fields: when extending the official TCP
     driver, the Device whose methods we call must be the one in ITS chain, not another bundle's copy */
  if (official) {
    let C = official;
    while (C && Object.getPrototypeOf(C) && !(C.prototype && Object.prototype.hasOwnProperty.call(C.prototype, '_subscriptionSetupInternal'))) { C = Object.getPrototypeOf(C); }
    if (C && C.prototype && typeof C.prototype.publishToDeviceSubscription === 'function') { device = C; }
  }
  BASE = device ? { device, official } : null;
  return BASE;
}

let Impl = null;
function implementation() {
  if (Impl) { return Impl; }
  const found = findBase();
  if (!found) { throw new Error('The Open Protocol driver extends the gateway\'s own Device class, taken from an installed official driver. Install any official driver on this gateway (for example add an HTTP Client device), then restart the gateway.'); }

  const Device = found.device, Official = found.official, Parent = Official || Device;
  const own = cfg => (cfg.protocol || (Official ? 'raw' : 'openProtocol')) === 'openProtocol' || !Official;

  class OpenProtocolDevice extends Parent {
    constructor(args) {
      super(args);
      this.op = { socket: null, connected: false, started: false, subscribed: false, buf: '', lastRx: null, results: 0, errors: 0, last: null, timers: [] };
      this.subs = new Set();
    }
    get cfg() { return { port: 4545, protocol: Official ? 'raw' : 'openProtocol', keepAliveSeconds: 10, reconnectSeconds: 5, ...(this.configuration || {}) }; }
    /* true: this driver handles the device; false: the official TCP Socket driver does, unchanged */
    get mine() { return own(this.cfg); }

    async resume() { if (!this.mine) { return super.resume(); } await Device.prototype.resume.call(this); this.connect(); }
    async pause() { if (!this.mine) { return super.pause(); } this.disconnect(); await Device.prototype.pause.call(this); }

    connect() {
      if (this.op.socket) { return; }
      const { host, port, protocol, keepAliveSeconds } = this.cfg;
      if (!host) { this.setStatusInternal({ ok: false, message: 'No host configured', info: {} }); return; }
      this.op.stopped = false;
      const s = net.connect({ host, port: +port });
      this.op.socket = s;
      s.setEncoding('latin1');
      s.on('connect', () => {
        this.op.connected = true; this.op.buf = '';
        this.log.info(`Connected to ${host}:${port}`);
        if (protocol === 'openProtocol') {
          this.send(frame(1));
          const ka = setInterval(() => { if (this.op.connected) { this.send(frame(9999)); } }, Math.max(1, +keepAliveSeconds) * 1000);
          this.op.timers.push(ka);
        }
        this.setStatusInternal({ ok: true, message: `Connected to ${host}:${port}`, info: this.info() });
      });
      s.on('data', d => this.onData(d));
      s.on('error', e => { this.op.errors++; this.log.warn(`Socket error: ${e.message}`); this.setStatusInternal({ ok: false, message: e.message, info: this.info() }); });
      s.on('close', () => {
        this.op.connected = false; this.op.started = false; this.op.subscribed = false; this.op.socket = null;
        this.op.timers.forEach(clearInterval); this.op.timers = [];
        if (this.op.stopped) { return; }
        this.setStatusInternal({ ok: false, message: `Disconnected; reconnecting in ${this.cfg.reconnectSeconds} s`, info: this.info() });
        this.op.reconnect = setTimeout(() => { this.op.reconnect = null; this.connect(); }, Math.max(1, +this.cfg.reconnectSeconds) * 1000);
      });
    }
    disconnect() {
      this.op.stopped = true;
      if (this.op.reconnect) { clearTimeout(this.op.reconnect); this.op.reconnect = null; }
      this.op.timers.forEach(clearInterval); this.op.timers = [];
      if (this.op.socket) { try { if (this.op.started) { this.op.socket.write(frame(3), 'latin1'); } } catch { /* closing */ } this.op.socket.destroy(); this.op.socket = null; }
    }
    send(msg) { if (this.op.socket && this.op.connected) { this.op.socket.write(msg, 'latin1'); } }

    onData(d) {
      this.op.lastRx = new Date().toISOString();
      if (this.cfg.protocol !== 'openProtocol') { this.publishAll({ data: d, receivedAt: this.op.lastRx }); return; }
      this.op.buf += d;
      let i;
      while ((i = this.op.buf.indexOf(NUL)) >= 0) {
        const m = this.op.buf.slice(0, i).replace(/^[\r\n]+/, ''); this.op.buf = this.op.buf.slice(i + 1);
        if (m.length >= 20) { this.onMessage(m); }
      }
      if (this.op.buf.length > 65536) { this.op.buf = ''; }
    }
    onMessage(m) {
      const mid = m.slice(4, 8), data = m.slice(20);
      if (mid === '9999') { return; }
      if (mid === '0002') {
        this.op.started = true;
        this.op.controllerName = data.slice(12, 37).trim();
        this.log.info(`Open Protocol session started with ${this.op.controllerName || 'controller'}`);
        this.send(frame(60));
        return;
      }
      if (mid === '0005') { if (data.slice(0, 4) === '0060') { this.op.subscribed = true; this.setStatusInternal({ ok: true, message: `Subscribed to tightening results on ${this.op.controllerName || this.cfg.host}`, info: this.info() }); } return; }
      if (mid === '0004') {
        const failed = data.slice(0, 4), code = data.slice(4, 6);
        if (failed === '0060' && code === '09') { this.op.subscribed = true; return; }   /* already subscribed */
        if (failed === '0001' && code === '96') { this.op.started = true; this.send(frame(60)); return; }
        this.op.errors++;
        this.log.warn(`Controller refused MID ${failed}: error ${code}`);
        this.publishAll({ mid: '0004', failedMid: failed, errorCode: +code, receivedAt: this.op.lastRx });
        return;
      }
      if (mid === '0061') {
        try {
          const r = parse0061(data);
          this.op.results++; this.op.last = r;
          this.publishAll({ mid: '0061', ...r, receivedAt: this.op.lastRx });
        } catch (e) { this.op.errors++; this.log.warn(e.message); }
        this.send(frame(62));
        return;
      }
      this.publishAll({ mid, data: data.trimEnd(), receivedAt: this.op.lastRx });
    }
    publishAll(data) { for (const id of this.subs) { this.publishToDeviceSubscription({ deviceSubscriptionId: id, data }); } }
    info() { const { connected, started, subscribed, lastRx, results, errors, controllerName } = this.op; return { host: this.cfg.host, port: this.cfg.port, protocol: this.cfg.protocol, connected, started, subscribed, controllerName: controllerName || null, lastMessageAt: lastRx, results, errors, lastResult: this.op.last, driverVersion: VERSION }; }

    async subscriptionSetup(sub) { if (!this.mine) { return super.subscriptionSetup(sub); } this.subs.add(sub.id); return {}; }
    async destroySubscription(state) { if (!this.mine) { return super.destroySubscription(state); } if (state && state.deviceSubscriptionId) { this.subs.delete(state.deviceSubscriptionId); } }

    async write(req, opts) {
      if (!this.mine) { return super.write(req, opts); }
      const { data } = req;
      if (!this.op.connected) { throw new Error('Not connected to the controller'); }
      let msg = String(data);
      if (this.cfg.protocol === 'openProtocol') {
        let mid = null, body = '';
        try { const j = JSON.parse(msg); if (j && j.mid) { mid = j.mid; body = j.data || ''; } } catch { /* not JSON */ }
        const m = /^(\d{4})(?::(.*))?$/s.exec(msg);
        if (!mid && m) { mid = m[1]; body = m[2] || ''; }
        if (mid) { this.send(frame(+mid, body)); return { response: `Sent MID ${pad0(mid, 4)}` }; }
      }
      this.op.socket.write(msg, 'latin1');
      return { response: `Wrote ${msg.length} characters` };
    }
    async status() {
      if (!this.mine) { return super.status(); }
      const ok = this.op.connected && (this.cfg.protocol !== 'openProtocol' || this.op.subscribed);
      return { ok, message: !this.op.connected ? `Not connected to ${this.cfg.host}:${this.cfg.port}` : ok ? `Receiving tightening results (${this.op.results} so far)` : 'Connected; Open Protocol session starting', info: this.info() };
    }
  }
  Object.assign(OpenProtocolDevice, { DRIVER_ID: 'tcpSocket', DRIVER_LABEL: Official ? (Official.DRIVER_LABEL || 'TCP Socket') + ' + Open Protocol' : 'TCP Socket (Open Protocol)', DRIVER_TYPE: 'tcp', DRIVER_TYPE_LABEL: 'TCP',
    DRIVER_CONFIGURATION_SCHEMA: Official && Official.DRIVER_CONFIGURATION_SCHEMA ? { ...Official.DRIVER_CONFIGURATION_SCHEMA, properties: { ...CONFIGURATION_SCHEMA.properties, ...Official.DRIVER_CONFIGURATION_SCHEMA.properties, protocol: CONFIGURATION_SCHEMA.properties.protocol, keepAliveSeconds: CONFIGURATION_SCHEMA.properties.keepAliveSeconds, reconnectSeconds: CONFIGURATION_SCHEMA.properties.reconnectSeconds } } : CONFIGURATION_SCHEMA,
    DRIVER_FUNCTION_SCHEMAS: (Official && Official.DRIVER_FUNCTION_SCHEMAS) || FUNCTION_SCHEMAS });
  Impl = OpenProtocolDevice;
  return Impl;
}

/* What the gateway loads: the static description, and a constructor that returns the real device (built on the gateway's
   own Device class) once a device is created. */
class OpenProtocolDriver {
  constructor(args) { const C = implementation(); return new C(args); }
  static async getDriverDevices() { return []; }
}
Object.assign(OpenProtocolDriver, { DRIVER_ID: 'tcpSocket', DRIVER_LABEL: 'TCP Socket (Open Protocol)', DRIVER_TYPE: 'tcp', DRIVER_TYPE_LABEL: 'TCP', DRIVER_CONFIGURATION_SCHEMA: CONFIGURATION_SCHEMA, DRIVER_FUNCTION_SCHEMAS: FUNCTION_SCHEMAS });

module.exports = { default: OpenProtocolDriver, parse0061, frame };
