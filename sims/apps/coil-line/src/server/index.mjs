/*
 * The OPC UA server of the coil line (plant-sim's server on the shared core).
 *
 *   endpoint   opc.tcp://<host>:4850/UA/PlantSim   (PROTOCOL_PORT, OPCUA_PATH), as plant-sim
 *   advertised OPCUA_ADVERTISED_ENDPOINTS adds endpoint URLs for clients behind Docker port mapping
 *   security   None + anonymous (what the Fuuz gateway uses)
 *   ns=1       urn:plant-sim, the server's applicationUri (device.identity.applicationUri)
 *   nodes      address-space.mjs (identical to plant-sim: browse names, node ids, types, descriptions)
 *   limits     2000 sessions, 1000 connections per endpoint, 1000 subscriptions per session, 20000
 *              subscriptions: the Fuuz gateway opens one session per DeviceSubscription
 *
 * The seven things every protocol server does with the core (apps/_template/src/server/index.mjs):
 *   power        power off shuts the endpoint down (port closed); power on starts a fresh server
 *   link         comm loss / flap: listener suspended and every client socket dropped while down;
 *                refuse: listener suspended, existing sessions kept
 *   clients      sessions are core clients (kick closes the session); requests are counted
 *   latency /    every service request is delayed by the latency fault; reads answer
 *   errors       BadCommunicationError at the protocolError fault's rate
 *   values       read on demand from the core (sim.get); writes go through the bridge to the engine
 *                and the core (sim.write(id, v, 'client'))
 *   live edits   a new plant rebuilds the address space in place (as plant-sim did); a core tag
 *                added / edited / removed adds / replaces / removes its node; a device rename or
 *                identity change restarts the server (ApplicationName and BuildInfo are fixed per run)
 *   logging      decoded service requests and write results into the protocol log
 */
import fs from 'node:fs';
import path from 'node:path';
import * as opcua from 'node-opcua';
import { PlantAddressSpace } from './address-space.mjs';

const { OPCUAServer, OPCUACertificateManager, SecurityPolicy, MessageSecurityMode } = opcua;

/* Sized for the Fuuz gateway's one-session-per-DeviceSubscription behaviour (plant-sim, 2026-10-07):
   maxSessions and maxConnectionsPerEndpoint must exceed the subscribable points of the largest plant
   plus SESSION_HEADROOM (test/opcua-limits.test.mjs). */
export const SESSION_HEADROOM = 50;
export const OPCUA_LIMITS = Object.freeze({ maxSessions: 2000, maxConnectionsPerEndpoint: 1000, maxSubscriptionsPerSession: 1000, maxSubscriptions: 20000 });
export const NAMESPACE_URI = 'urn:plant-sim';
const QUIET = new Set(['PublishRequest', 'RepublishRequest']);

export class PlantSimServer {
  constructor(sim, bridge, { port = 4850, host, resourcePath = '/UA/PlantSim', pkiDir, altHosts = [], advertised = [], version = '1.0.0' } = {}) {
    this.sim = sim;
    this.bridge = bridge;
    this.port = port;
    this.host = host;
    this.resourcePath = resourcePath;
    this.pkiDir = pkiDir;
    this.altHosts = altHosts;
    this.advertised = advertised;
    this.version = version;
    this.server = null;
    this.space = null;
    this.sessions = new Map();
    this.queue = Promise.resolve();
    this.suspended = false;
    this.restartTimer = null;
    this.simHandlers = {
      link: l => this.serial(() => this.applyLink(l)),
      /* only a real change of name / identity (a config reload emits changed ['*'] every time) */
      device: e => { if (e.changed.some(k => ['name', 'identity', '*'].includes(k)) && this.server && this.identityKey() !== this.startedIdentity) { this.restartSoon('device ' + e.changed.join(', ')); } },
      structure: e => { if (e.op !== 'reload') { this.serial(() => this.space?.structure(e)); } }
    };
    this.bridgeHandlers = {
      plant: e => this.serial(() => this.rebuild(e.engine, e.rebuild))
    };
    for (const [ev, fn] of Object.entries(this.simHandlers)) { sim.on(ev, fn); }
    for (const [ev, fn] of Object.entries(this.bridgeHandlers)) { bridge.on(ev, fn); }
    bridge.endpointUrl = () => this.endpointUrl;
  }

  serial(fn) { this.queue = this.queue.then(fn).catch(e => { console.error('[coil-line] ' + (e.stack || e.message)); this.sim.log.add({ dir: 'error', summary: 'OPC UA server: ' + e.message }); }); return this.queue; }

  identityKey() { const d = this.sim.cfg.device; return JSON.stringify([d.name, d.identity || {}]); }

  get endpointUrl() { return this.server ? this.server.getEndpointUrl() : null; }
  get running() { return !!this.server; }

  async start() { return this.serial(() => this._start()); }
  async stop() { return this.serial(() => this._stop()); }
  async close() {
    clearTimeout(this.restartTimer);
    for (const [ev, fn] of Object.entries(this.simHandlers)) { this.sim.off(ev, fn); }
    for (const [ev, fn] of Object.entries(this.bridgeHandlers)) { this.bridge.off(ev, fn); }
    await this.stop();
  }

  restartSoon(why) {
    clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => this.serial(async () => {
      if (!this.server) { return; }
      this.sim.log.add({ dir: 'info', summary: `OPC UA server restarting (${why})` });
      await this._stop();
      if (this.sim.link().powered) { await this._start(); }
    }), 300);
  }

  rebuild(engine, full) {
    if (!this.space) { return; }
    if (full || this.space.engine !== engine) {
      const n = this.space.build(engine);
      this.sim.log.add({ dir: 'info', summary: `OPC UA address space built: ${n} nodes under ${engine.plant.enterprise.code}/${engine.plant.site.code}` });
    } else {
      this.space.sync();
    }
  }

  async _start() {
    if (this.server || !this.sim.link().powered) { return; }
    this.startedIdentity = this.identityKey();
    const d = this.sim.cfg.device;
    const id = d.identity || {};
    fs.mkdirSync(this.pkiDir, { recursive: true });
    const serverCertificateManager = new OPCUACertificateManager({ rootFolder: this.pkiDir, automaticallyAcceptUnknownCertificate: true });
    const productUri = id.productUri || 'plant-sim';
    const server = new OPCUAServer({
      port: this.port,
      hostname: this.host,
      resourcePath: this.resourcePath,
      alternateHostname: this.altHosts,
      advertisedEndpoints: this.advertised.length ? this.advertised : undefined,
      serverCertificateManager,
      certificateFile: path.join(this.pkiDir, 'own', 'certs', 'server_cert.pem'),
      privateKeyFile: path.join(this.pkiDir, 'own', 'private', 'private_key.pem'),
      allowAnonymous: true,
      securityPolicies: [SecurityPolicy.None],
      securityModes: [MessageSecurityMode.None],
      serverInfo: { applicationUri: id.applicationUri || NAMESPACE_URI, productUri, applicationName: { text: d.name, locale: 'en' } },
      buildInfo: { productName: d.name, productUri, manufacturerName: id.manufacturerName || 'plant-sim', softwareVersion: id.softwareVersion || this.version, buildNumber: String(id.buildNumber || '1'), buildDate: new Date(0) },
      maxConnectionsPerEndpoint: OPCUA_LIMITS.maxConnectionsPerEndpoint,
      serverCapabilities: { maxSessions: OPCUA_LIMITS.maxSessions, maxSubscriptionsPerSession: OPCUA_LIMITS.maxSubscriptionsPerSession, maxSubscriptions: OPCUA_LIMITS.maxSubscriptions }
    });
    await server.initialize();
    const as = server.engine.addressSpace;
    const ns = as.getOwnNamespace();
    if (ns.index !== 1) { throw new Error('own namespace is ' + ns.index + ' ' + ns.namespaceUri + ', expected 1'); }
    this.space = new PlantAddressSpace(this.sim, this.bridge, as, {
      onWrite: (p, status, err) => { if (this.sim.log.on) { this.sim.log.add({ dir: status === 'Good' ? 'out' : 'error', summary: `Write ${p}: ${status}${err ? ' (' + err + ')' : ''}` }); } }
    });
    const n = this.space.build(this.bridge.engine);
    this.hookServer(server);
    await server.start();
    this.server = server;
    this.suspended = false;
    const l = this.sim.link();
    if (!l.up || !l.accept) { await this.applyLink(l); }
    this.sim.log.add({ dir: 'info', summary: `OPC UA server listening on ${server.getEndpointUrl()} (${n} nodes)` });
  }

  async _stop() {
    const server = this.server;
    if (!server) { return; }
    this.server = null;
    this.space = null;
    for (const c of this.sessions.values()) { c.close(); }
    this.sessions.clear();
    await server.shutdown(0);
  }

  hookServer(server) {
    /* node-opcua race: a connection accepted just before the listener is suspended or shut down reaches
       _preregisterChannel after _started went false and throws; drop such a channel instead */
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
        protocol: 'OPC UA', remote,
        info: { session: session.sessionName || '' },
        kick: () => { try { server.engine.closeSession(session.authenticationToken, true, 'Terminated'); } catch { /* gone */ } }
      });
      this.sessions.set(session.nodeId.toString(), c);
      if (this.sim.log.on) { this.sim.log.add({ dir: 'info', client: c.id, summary: `CreateSession "${session.sessionName || ''}" from ${remote}` }); }
    });
    server.on('session_activated', (session, token) => {
      this.sessions.get(session.nodeId.toString())?.update({ info: { user: token?.userName || 'anonymous' } });
    });
    server.on('session_closed', session => {
      const k = session.nodeId.toString();
      const c = this.sessions.get(k);
      if (c) { this.sessions.delete(k); c.close(); }
    });
    server.on('request', request => {
      const name = request.schema?.name || request.constructor?.name || 'Request';
      let client = null;
      try {
        const s = server.engine.getSession(request.requestHeader.authenticationToken);
        client = s ? this.sessions.get(s.nodeId.toString()) : null;
      } catch { /* before CreateSession */ }
      client?.request();
      if (!this.sim.log.on || QUIET.has(name)) { return; }
      this.sim.log.add({ dir: 'in', client: client?.id || null, summary: describe(name, request) });
    });
  }

  async applyLink(l) {
    if (!l.powered) {
      if (this.server) { await this._stop(); this.sim.log.add({ dir: 'info', summary: 'Power off: OPC UA endpoint closed' }); }
      return;
    }
    if (!this.server) { await this._start(); this.sim.log.add({ dir: 'info', summary: 'Power on: OPC UA endpoint open' }); return; }
    const ep = this.server.endpoints[0];
    const wantSuspended = !l.up || !l.accept;
    let suspending = null;
    if (wantSuspended && !this.suspended) { suspending = new Promise(r => ep.suspendConnection(() => r())); this.suspended = true; }
    if (!l.up) {
      ep.abruptlyInterruptChannels();
      if (this.sim.log.on) { this.sim.log.add({ dir: 'info', summary: 'Link down: client connections dropped' }); }
    }
    if (suspending) { await suspending; }
    if (!wantSuspended && this.suspended) { await new Promise(r => ep.restoreConnection(() => r())); this.suspended = false; }
  }
}

function describe(name, r) {
  const ids = list => (list || []).slice(0, 3).map(x => x.nodeId?.toString?.() || '').join(', ') + ((list || []).length > 3 ? ` … (${list.length})` : '');
  switch (name) {
    case 'ReadRequest': return `Read ${ids(r.nodesToRead)}`;
    case 'WriteRequest': return `Write ${(r.nodesToWrite || []).map(w => w.nodeId.toString() + ' = ' + JSON.stringify(w.value?.value?.value)).slice(0, 3).join(', ')}`;
    case 'BrowseRequest': return `Browse ${ids(r.nodesToBrowse)}`;
    case 'CreateMonitoredItemsRequest': return `CreateMonitoredItems x${(r.itemsToCreate || []).length} ${ids((r.itemsToCreate || []).map(i => i.itemToMonitor))}`;
    case 'TranslateBrowsePathsToNodeIdsRequest': return `TranslateBrowsePaths x${(r.browsePaths || []).length}`;
    default: return name.replace(/Request$/, '');
  }
}

export async function startServer(sim, bridge, opts) {
  const s = new PlantSimServer(sim, bridge, opts);
  await s.start();
  return s;
}
