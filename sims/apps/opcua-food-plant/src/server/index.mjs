/*
 * The OPC UA server for the food plant, on the shared core.
 *
 *   endpoint   opc.tcp://<host>:4840/UA/FoodPlant   (PROTOCOL_PORT, settings / env for the path)
 *   advertised OPCUA_ADVERTISED_ENDPOINTS adds endpoint URLs for clients behind Docker port mapping
 *   security   None + anonymous by default (what the Fuuz gateway uses); settings.security = 'all'
 *              adds Basic256Sha256 Sign and SignAndEncrypt; optional username / password
 *   ns=1       the server's applicationUri (device.identity.applicationUri); ns=2 PackML
 *   limits     2000 sessions, 1000 connections per endpoint, 1000 subscriptions per session: the
 *              Fuuz gateway opens one session per data point (sim/src/opcua.mjs, README § Gateway sizing)
 *
 * What the core drives here:
 *   values             live from the core on every read / sample (see nodes.mjs)
 *   tag add/upd/remove live: nodes added and removed in the running address space
 *   alarms             mirror variables + Alarms & Conditions (alarms.mjs)
 *   device rename,     the server RESTARTS (about a second): ApplicationName in GetEndpoints and the
 *   identity, settings certificate cannot change live in node-opcua; ServerStatus.BuildInfo follows too
 *   power off          the endpoint is shut down (port closed); power on starts a fresh server
 *   comm loss / flap   listener suspended and every client socket killed while the link is down
 *   refuse             listener suspended (new connections refused), existing sessions kept
 *   latency            every service request is delayed (on_request wrapped)
 *   protocol errors    reads answer BadCommunicationError at the fault's rate (nodes.mjs)
 *   not running        values freeze (the core does this)
 * Sessions are registered as core clients; service requests are counted and logged.
 */
import fs from 'node:fs';
import path from 'node:path';
import * as opcua from 'node-opcua';
import { nodesets } from 'node-opcua-nodesets';
import { TagNodes } from './nodes.mjs';
import { AlarmNodes } from './alarms.mjs';
import { PackMLNodes } from './packml-nodes.mjs';

const { OPCUAServer, OPCUACertificateManager, SecurityPolicy, MessageSecurityMode } = opcua;

export const OPCUA_LIMITS = Object.freeze({ maxSessions: 2000, maxConnectionsPerEndpoint: 1000, maxSubscriptionsPerSession: 1000, maxSubscriptions: 20000 });
const QUIET = new Set(['PublishRequest', 'RepublishRequest']);

export class FoodPlantServer {
  constructor(sim, runtime, { port = 4840, host, resourcePath = '/UA/FoodPlant', pkiDir, altHosts = [], advertised = [], version = '0.0.0' } = {}) {
    this.advertised = advertised;
    this.sim = sim;
    this.rt = runtime;
    this.port = port;
    this.host = host;
    this.resourcePath = resourcePath;
    this.pkiDir = pkiDir;
    this.altHosts = altHosts;
    this.version = version;
    this.server = null;
    this.tags = null; this.alarms = null; this.packml = null;
    this.sessions = new Map();   /* session nodeId string → core client handle */
    this.queue = Promise.resolve();
    this.suspended = false;
    this.restartTimer = null;
    this.handlers = {
      link: l => this.serial(() => this.applyLink(l)),
      device: e => { if (e.changed.some(k => ['name', 'identity', 'description', '*'].includes(k))) { this.restartSoon('device ' + e.changed.join(', ')); } },
      settings: e => { if (relevantSettingsChanged(e.prev, e.settings)) { this.restartSoon('settings'); } },
      structure: e => this.serial(() => this.applyStructure(e)),
      config: () => { if (this.alarms) { this.alarms.refreshIfChanged(); } }
    };
    for (const [ev, fn] of Object.entries(this.handlers)) { sim.on(ev, fn); }
  }

  /* run lifecycle steps one at a time */
  serial(fn) { this.queue = this.queue.then(fn).catch(e => { console.error('[opcua-food-plant] ' + (e.stack || e.message)); this.sim.log.add({ dir: 'error', summary: 'OPC UA server: ' + e.message }); }); return this.queue; }

  get settings() { return this.sim.cfg.settings || {}; }
  get endpointUrl() { return this.server ? this.server.getEndpointUrl() : null; }
  get running() { return !!this.server; }

  async start() { return this.serial(() => this._start()); }
  async stop() { return this.serial(() => this._stop()); }
  async close() {
    clearTimeout(this.restartTimer);
    for (const [ev, fn] of Object.entries(this.handlers)) { this.sim.off(ev, fn); }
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

  async _start() {
    if (this.server || !this.sim.link().powered) { return; }
    const d = this.sim.cfg.device;
    const id = d.identity || {};
    const s = this.settings;
    const applicationUri = id.applicationUri || 'urn:plant-sims:opcua-food-plant';
    const secure = s.security === 'all';
    const users = s.username ? [{ username: s.username, password: s.password || '' }] : [];
    fs.mkdirSync(this.pkiDir, { recursive: true });
    const serverCertificateManager = new OPCUACertificateManager({ rootFolder: this.pkiDir, automaticallyAcceptUnknownCertificate: true });
    const altHostnames = [...new Set([...this.altHosts, ...String(s.alternateHostnames || '').split(',').map(x => x.trim()).filter(Boolean)])];
    const server = new OPCUAServer({
      port: this.port,
      hostname: this.host,
      resourcePath: this.resourcePath,
      alternateHostname: altHostnames,
      /* Docker port mapping (host 4841 → container 4840): also advertise the URLs host-side clients use */
      advertisedEndpoints: this.advertised.length ? this.advertised : undefined,
      nodeset_filename: [nodesets.standard, nodesets.packML],
      serverCertificateManager,
      certificateFile: path.join(this.pkiDir, 'own', 'certs', 'server_cert.pem'),
      privateKeyFile: path.join(this.pkiDir, 'own', 'private', 'private_key.pem'),
      securityPolicies: secure ? [SecurityPolicy.None, SecurityPolicy.Basic256Sha256] : [SecurityPolicy.None],
      securityModes: secure ? [MessageSecurityMode.None, MessageSecurityMode.Sign, MessageSecurityMode.SignAndEncrypt] : [MessageSecurityMode.None],
      allowAnonymous: s.allowAnonymous !== false,
      userManager: { isValidUser: (u, p) => users.some(x => x.username === u && x.password === p) },
      serverInfo: { applicationUri, productUri: id.productUri || 'urn:plant-sims:food-plant', applicationName: { text: d.name, locale: 'en' } },
      buildInfo: {
        productName: d.name, productUri: id.productUri || 'urn:plant-sims:food-plant', manufacturerName: id.manufacturerName || 'plant-sims',
        softwareVersion: id.softwareVersion || this.version, buildNumber: String(id.buildNumber || '1'), buildDate: new Date(this.sim.startedAt)
      },
      maxConnectionsPerEndpoint: OPCUA_LIMITS.maxConnectionsPerEndpoint,
      serverCapabilities: { maxSessions: OPCUA_LIMITS.maxSessions, maxSubscriptionsPerSession: OPCUA_LIMITS.maxSubscriptionsPerSession, maxSubscriptions: OPCUA_LIMITS.maxSubscriptions }
    });
    await server.initialize();
    const as = server.engine.addressSpace;
    if (as.getOwnNamespace().index !== 1) { throw new Error('own namespace index is ' + as.getOwnNamespace().index + ', expected 1'); }
    this.tags = new TagNodes(this.sim, as, {
      onWrite: (t, err) => { if (this.sim.log.on) { this.sim.log.add({ dir: err ? 'error' : 'out', summary: `Write ${t.id}: ${err ? err.message : 'Good'}` }); } }
    });
    this.tags.build();
    this.alarms = new AlarmNodes(this.sim, this.tags, { conditions: s.alarmsAndConditions !== false });
    this.alarms.build();
    this.packml = new PackMLNodes(this.sim, this.rt, as);
    this.packml.build();
    this.hookServer(server);
    await server.start();
    this.server = server;
    this.suspended = false;
    const l = this.sim.link();
    if (!l.up || !l.accept) { await this.applyLink(l); }
    this.sim.log.add({ dir: 'info', summary: `OPC UA server listening on ${server.getEndpointUrl()} (${this.sim.tags().length} tags)` });
  }

  async _stop() {
    const server = this.server;
    if (!server) { return; }
    this.server = null;
    this.alarms?.dispose(); this.packml?.dispose();
    this.tags = null; this.alarms = null; this.packml = null;
    for (const c of this.sessions.values()) { c.close(); }
    this.sessions.clear();
    await server.shutdown(0);
  }

  hookServer(server) {
    /*
     * node-opcua race: a TCP connection accepted just before the listener is suspended or shut down
     * (power off, comm loss, refuse, restart) reaches _preregisterChannel after _started went false and
     * throws "OPCUAServerEndPoint must be started" as an uncaught exception. Drop such a channel instead.
     */
    for (const ep of server.endpoints) {
      const pre = ep._preregisterChannel.bind(ep);
      ep._preregisterChannel = channel => {
        if (ep._started) { pre(channel); return; }
        setImmediate(() => { try { channel.abruptlyInterrupt(); } catch { /* not initialized yet */ } });
      };
    }
    /* latency: delay every service request (OpenSecureChannel is handled below this layer) */
    const orig = server.on_request.bind(server);
    server.on_request = (message, channel) => {
      const ms = this.sim.link().latencyMs;
      if (ms > 0) { setTimeout(() => orig(message, channel), ms); } else { orig(message, channel); }
    };
    server.on('create_session', session => {
      const remote = session.channel ? `${session.channel.remoteAddress}:${session.channel.remotePort}` : 'unknown';
      const c = this.sim.clients.add({
        protocol: 'OPC UA', remote,
        info: { session: session.sessionName || '', security: session.channel?.securityMode !== undefined ? MessageSecurityMode[session.channel.securityMode] : '' },
        kick: () => { try { server.engine.closeSession(session.authenticationToken, true, 'Terminated'); } catch { /* gone */ } }
      });
      this.sessions.set(session.nodeId.toString(), c);
      if (this.sim.log.on) { this.sim.log.add({ dir: 'info', client: c.id, summary: `CreateSession "${session.sessionName || ''}" from ${remote}` }); }
    });
    server.on('session_activated', (session, token) => {
      const c = this.sessions.get(session.nodeId.toString());
      c?.update({ info: { user: token?.userName || 'anonymous' } });
    });
    server.on('session_closed', session => {
      const k = session.nodeId.toString();
      const c = this.sessions.get(k);
      if (c) { this.sessions.delete(k); c.close(); }
    });
    server.on('request', (request) => {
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
    /* suspendConnection stops accepting at once but calls back only when existing connections end
       (bounded by a timer), so start it, kill the sockets, then wait for it */
    let suspending = null;
    if (wantSuspended && !this.suspended) { suspending = new Promise(r => ep.suspendConnection(() => r())); this.suspended = true; }
    if (!l.up) {
      /* killClientSockets cannot reach the (private) transport in this node-opcua version; this can */
      ep.abruptlyInterruptChannels();
      if (this.sim.log.on) { this.sim.log.add({ dir: 'info', summary: 'Link down: client connections dropped' }); }
    }
    if (suspending) { await suspending; }
    if (!wantSuspended && this.suspended) { await new Promise(r => ep.restoreConnection(() => r())); this.suspended = false; }
  }

  async applyStructure(e) {
    if (!this.server || !this.tags) { return; }
    if (e.op === 'reload') { this.restartSoon('config reloaded'); return; }
    if (e.op === 'add') { this.tags.add(e.tag); }
    else if (e.op === 'update') { this.tags.add(e.tag); }
    else if (e.op === 'remove') { this.tags.remove(e.tag.id); }
    this.alarms.refreshIfChanged();
  }
}

function relevantSettingsChanged(a = {}, b = {}) {
  const keys = ['enterprise', 'site', 'security', 'allowAnonymous', 'username', 'password', 'alternateHostnames', 'alarmsAndConditions'];
  return keys.some(k => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
}

function describe(name, r) {
  const ids = list => (list || []).slice(0, 3).map(x => x.nodeId?.toString?.() || x.objectId?.toString?.() || '').join(', ') + ((list || []).length > 3 ? ` … (${list.length})` : '');
  switch (name) {
    case 'ReadRequest': return `Read ${ids(r.nodesToRead)}`;
    case 'WriteRequest': return `Write ${(r.nodesToWrite || []).map(w => w.nodeId.toString() + ' = ' + JSON.stringify(w.value?.value?.value)).slice(0, 3).join(', ')}`;
    case 'BrowseRequest': return `Browse ${ids(r.nodesToBrowse)}`;
    case 'CallRequest': return `Call ${(r.methodsToCall || []).map(m => m.methodId.toString()).join(', ')}`;
    case 'CreateMonitoredItemsRequest': return `CreateMonitoredItems x${(r.itemsToCreate || []).length} ${ids((r.itemsToCreate || []).map(i => i.itemToMonitor))}`;
    case 'TranslateBrowsePathsToNodeIdsRequest': return `TranslateBrowsePaths x${(r.browsePaths || []).length}`;
    default: return name.replace(/Request$/, '');
  }
}

/* entry used by main.mjs */
export async function startServer(sim, runtime, opts) {
  const s = new FoodPlantServer(sim, runtime, opts);
  await s.start();
  return s;
}
