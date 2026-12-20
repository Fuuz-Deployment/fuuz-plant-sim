/*
 * The CPU's built-in OPC UA server (S7-1500 FW 2.0+, S7-1200 FW 4.4+), next to S7comm on 102.
 *
 *   endpoint   opc.tcp://<host>:4840 (OPCUA_PORT), no resource path, security None + anonymous
 *              (what the Fuuz gateway's OPC UA client uses; a real CPU needs "guest" access on)
 *   namespaces ns=1 urn:SIMATIC.S7-<family>.OPC-UA.Application:<device name>
 *              ns=2 http://opcfoundation.org/UA/DI/         (registered, no types loaded)
 *              ns=3 http://www.siemens.com/simatic-s7-opcua (every PLC tag; nodes.mjs)
 *   on / off   settings.opcua (true / false); unset = on for family 1500 / 1200, off for 300
 *   values     live from the S7comm server's memory image, so S7comm writes show here and back
 *   changes    tag table or DB names: the address space is updated in place (only changed nodes are
 *              replaced; sessions and subscriptions on the others carry on). Device rename or
 *              family change: the server restarts (~0.5 s), as the application URI changes.
 *   faults     power off: endpoint closed; comm loss / flap: listener suspended, channels dropped,
 *              reads Bad while down; refuse: new connections refused; latency: requests delayed;
 *              protocol error: reads BadCommunicationError at the fault's rate. CPU STOP: values freeze.
 * Sessions are registered as core clients (protocol 'OPC UA').
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as opcua from 'node-opcua';
import { S7Nodes } from './nodes.mjs';

const { OPCUAServer, OPCUACertificateManager, SecurityPolicy, MessageSecurityMode, nodesets } = opcua;

export const NS_DI = 'http://opcfoundation.org/UA/DI/';
export const NS_S7 = 'http://www.siemens.com/simatic-s7-opcua';
const QUIET = new Set(['PublishRequest', 'RepublishRequest']);

export const opcuaEnabled = s => (s?.opcua === undefined || s?.opcua === null ? String(s?.family || '1500') !== '300' : s.opcua !== false && s.opcua !== 'false');

/* the host's own IPv4 addresses, advertised as endpoint hosts */
const ownIps = () => Object.values(os.networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address);

export class S7OpcuaServer {
  constructor(sim, mem, { port = 4840, host, pkiDir, altHosts = [], advertised = [], version = '0.0.0', rejects = null } = {}) {
    Object.assign(this, { sim, mem, port, host, pkiDir, altHosts, advertised, version, rejects });
    this.server = null;
    this.nodes = null;
    this.sessions = new Map();
    this.queue = Promise.resolve();
    this.suspended = false;
    this.restartTimer = null;
    this.syncTimer = null;
    this.handlers = {
      link: l => this.serial(() => this.applyLink(l)),
      device: e => { if (e.changed.some(k => ['name', 'identity', '*'].includes(k))) { this.restartSoon('device ' + e.changed.join(', ')); } },
      settings: e => this.serial(() => this.applySettings(e)),
      structure: () => this.syncSoon('tag table changed')
    };
    for (const [ev, fn] of Object.entries(this.handlers)) { sim.on(ev, fn); }
  }

  serial(fn) {
    this.queue = this.queue.then(fn).catch(e => { console.error('[s7-siemens] OPC UA: ' + (e.stack || e.message)); this.sim.log.add({ dir: 'error', summary: 'OPC UA server: ' + e.message }); });
    return this.queue;
  }

  get enabled() { return opcuaEnabled(this.sim.cfg.settings); }
  get running() { return !!this.server; }
  get endpointUrl() { return this.server ? `opc.tcp://${this.host && this.host !== '0.0.0.0' ? this.host : 'localhost'}:${this.port}` : null; }

  start() { return this.serial(() => this._start()); }
  stop() { return this.serial(() => this._stop()); }
  async close() {
    clearTimeout(this.restartTimer);
    clearTimeout(this.syncTimer);
    for (const [ev, fn] of Object.entries(this.handlers)) { this.sim.off(ev, fn); }
    await this.stop();
  }

  /* update the address space in place (debounced: an import emits one event per tag) */
  syncSoon(why) {
    clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(() => this.serial(async () => {
      if (!this.server || !this.nodes) { return; }
      const r = this.nodes.sync();
      if (r.added || r.removed) { this.sim.log.add({ dir: 'info', summary: `OPC UA address space updated (${why}): ${r.removed} node${r.removed === 1 ? '' : 's'} removed, ${r.added} added` }); }
    }), 50);
  }

  restartSoon(why) {
    clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => this.serial(async () => {
      if (!this.server) { return; }
      this.sim.log.add({ dir: 'info', summary: `OPC UA server restarting (${why})` });
      await this._stop();
      await this._start();
    }), 300);
  }

  async applySettings({ settings, prev }) {
    const was = opcuaEnabled(prev), now = opcuaEnabled(settings);
    if (was !== now) { if (now) { await this._start(); } else { await this._stop(); this.sim.log.add({ dir: 'info', summary: 'OPC UA server off' }); } return; }
    if (now && String(prev?.family) !== String(settings?.family)) { this.restartSoon('CPU family'); return; }
    if (now && JSON.stringify(prev?.dbs) !== JSON.stringify(settings?.dbs)) { this.syncSoon('DB list'); }
  }

  async _start() {
    if (this.server || !this.enabled || !this.sim.link().powered) { return; }
    const d = this.sim.cfg.device;
    const fam = String(this.sim.cfg.settings?.family || '1500');
    const series = fam === '300' ? 'S7-300' : `S7-${fam}`;
    const applicationUri = `urn:SIMATIC.${series}.OPC-UA.Application:${d.name}`;
    fs.mkdirSync(this.pkiDir, { recursive: true });
    const serverCertificateManager = new OPCUACertificateManager({ rootFolder: this.pkiDir, automaticallyAcceptUnknownCertificate: true });
    const alternateHostname = [...new Set([...this.altHosts, ...ownIps()])];
    const id = d.identity || {};
    const server = new OPCUAServer({
      port: this.port,
      hostname: this.host && this.host !== '0.0.0.0' ? this.host : undefined,
      alternateHostname,
      advertisedEndpoints: this.advertised.length ? this.advertised : undefined,
      nodeset_filename: [nodesets.standard],
      serverCertificateManager,
      certificateFile: path.join(this.pkiDir, 'own', 'certs', 'server_cert.pem'),
      privateKeyFile: path.join(this.pkiDir, 'own', 'private', 'private_key.pem'),
      securityPolicies: [SecurityPolicy.None],
      securityModes: [MessageSecurityMode.None],
      allowAnonymous: true,
      serverInfo: { applicationUri, productUri: `urn:SIMATIC.${series}.OPC-UA.Application`, applicationName: { text: `SIMATIC.${series}.OPC-UA.Application:${d.name}`, locale: 'en' } },
      buildInfo: {
        productName: id.moduleTypeName || `SIMATIC ${series}`, productUri: `urn:SIMATIC.${series}.OPC-UA.Application`, manufacturerName: 'Siemens AG',
        softwareVersion: id.firmware || this.version, buildNumber: String(id.hwVersion ?? '1'), buildDate: new Date(this.sim.startedAt)
      },
      maxConnectionsPerEndpoint: 1000,
      serverCapabilities: { maxSessions: 2000, maxSubscriptionsPerSession: 1000, maxSubscriptions: 20000 }
    });
    await server.initialize();
    const as = server.engine.addressSpace;
    const di = as.registerNamespace(NS_DI);
    const ns = as.registerNamespace(NS_S7);
    if (di.index !== 2 || ns.index !== 3) { throw new Error(`namespace indexes ${di.index} / ${ns.index}, expected 2 / 3`); }
    this.nodes = new S7Nodes(this.sim, this.mem, as, {
      ns, rejects: this.rejects, onWrite: (t, err) => { if (this.sim.log.on) { this.sim.log.add({ dir: err ? 'error' : 'out', summary: `OPC UA write ${t.name}: ${err ? err.message : 'Good'}` }); } }
    });
    this.nodes.build(d.name);
    this.hookServer(server);
    await server.start();
    this.port = server.endpoints[0].port;   /* keep an ephemeral port across restarts */
    this.server = server;
    this.suspended = false;
    const l = this.sim.link();
    if (!l.up || !l.accept) { await this.applyLink(l); }
    console.log(`[${this.sim.app.id}] OPC UA on ${this.endpointUrl} (ns=3, ${this.nodes.vars.size} tags)`);
    this.sim.log.add({ dir: 'info', summary: `OPC UA server listening on ${this.endpointUrl} (${this.nodes.vars.size} tags)` });
  }

  async _stop() {
    const server = this.server;
    if (!server) { return; }
    this.server = null;
    this.nodes = null;
    for (const c of this.sessions.values()) { c.close(); }
    this.sessions.clear();
    await server.shutdown(0);
  }

  hookServer(server) {
    /* node-opcua race (as in opcua-food-plant): a channel accepted while the listener is being suspended / shut down */
    for (const ep of server.endpoints) {
      const pre = ep._preregisterChannel.bind(ep);
      ep._preregisterChannel = channel => {
        if (ep._started) { pre(channel); return; }
        setImmediate(() => { try { channel.abruptlyInterrupt(); } catch { /* not initialized yet */ } });
      };
    }
    const orig = server.on_request.bind(server);
    server.on_request = (message, channel) => {
      const ms = this.sim.link().latencyMs;
      if (ms > 0) { setTimeout(() => orig(message, channel), ms); } else { orig(message, channel); }
    };
    server.on('create_session', session => {
      const remote = session.channel ? `${session.channel.remoteAddress}:${session.channel.remotePort}` : 'unknown';
      const c = this.sim.clients.add({
        protocol: 'OPC UA', remote, info: { session: session.sessionName || '' },
        kick: () => { try { server.engine.closeSession(session.authenticationToken, true, 'Terminated'); } catch { /* gone */ } }
      });
      this.sessions.set(session.nodeId.toString(), c);
      if (this.sim.log.on) { this.sim.log.add({ dir: 'info', client: c.id, summary: `OPC UA CreateSession "${session.sessionName || ''}" from ${remote}` }); }
    });
    server.on('session_closed', session => {
      const k = session.nodeId.toString();
      const c = this.sessions.get(k);
      if (c) { this.sessions.delete(k); c.close(); }
    });
    server.on('request', request => {
      const name = request.schema?.name || request.constructor?.name || 'Request';
      let client = null;
      try { const s = server.engine.getSession(request.requestHeader.authenticationToken); client = s ? this.sessions.get(s.nodeId.toString()) : null; } catch { /* before CreateSession */ }
      client?.request();
      if (!this.sim.log.on || QUIET.has(name)) { return; }
      const ids = list => (list || []).slice(0, 3).map(x => x.nodeId?.toString?.() || '').join(', ') + ((list || []).length > 3 ? ` … (${list.length})` : '');
      const summary = name === 'ReadRequest' ? `OPC UA Read ${ids(request.nodesToRead)}` : name === 'WriteRequest' ? `OPC UA Write ${ids(request.nodesToWrite)}` : 'OPC UA ' + name.replace(/Request$/, '');
      this.sim.log.add({ dir: 'in', client: client?.id || null, summary });
    });
  }

  async applyLink(l) {
    if (!l.powered) {
      if (this.server) { await this._stop(); this.sim.log.add({ dir: 'info', summary: 'Power off: OPC UA endpoint closed' }); }
      return;
    }
    if (!this.server) { await this._start(); return; }
    const ep = this.server.endpoints[0];
    const wantSuspended = !l.up || !l.accept;
    let suspending = null;
    if (wantSuspended && !this.suspended) { suspending = new Promise(r => ep.suspendConnection(() => r())); this.suspended = true; }
    if (!l.up) { ep.abruptlyInterruptChannels(); }
    if (suspending) { await suspending; }
    if (!wantSuspended && this.suspended) { await new Promise(r => ep.restoreConnection(() => r())); this.suspended = false; }
  }
}

export async function startOpcua(sim, mem, opts) {
  const s = new S7OpcuaServer(sim, mem, opts);
  await s.start();
  return s;
}
