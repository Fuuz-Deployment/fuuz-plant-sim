/*
 * The NJ/NX CPU Unit's built-in OPC UA server (W588-E1-13), on node-opcua.
 *
 *   endpoint   opc.tcp://<host>:4840/  (W588 §3-2-2 p.3-7 / §6-1-1: "opc.tcp://[IP address]:[port No.]/",
 *              port 1025-65535, default 4840; port 1 only on NX102); OPCUA_PORT
 *   security   settings.securityPolicies × settings.securityModes (W588 §3-2-6 p.3-26/3-27): None,
 *              Basic128Rsa15, Basic256, Basic256Sha256, Aes128Sha256RsaOaep, Aes256Sha256RsaPss with
 *              Sign / SignAndEncrypt. Unit 1.64+ default: Basic256Sha256 + both Aes, Sign and
 *              SignAndEncrypt; None off.
 *   users      settings.anonymous (Prohibit by default since unit 1.43 / NX102-xx20 1.36),
 *              settings.users [{ name, password, role }] with the Sysmac roles Administrator, Designer,
 *              Maintainer, Operator, Observer (W588 §3-2-6 p.3-27, §5-1-3 p.5-7/5-8); anonymous acts
 *              as Observer (settings.anonymousRole, 'Administrator' before unit 1.62 / 1.63 / 1.34)
 *   certs      self-signed server certificate made on first start (pki/own); client certificates:
 *              settings.clientCertificates 'trusted' rejects unknown ones into pki/rejected until moved
 *              to pki/trusted (W588 §5-1-1/5-1-2), 'auto' (default here) trusts any            [deviation]
 *   limits     settings.maxSessions (5), maxSubscriptions (100), maxMonitoredItems (2000) (W588 p.1-4)
 *   namespaces ns=1 the server's application URI, ns=2 DI, ns=3 PLCopen, ns=4 Omron    [assumed, PROTOCOL.md §3.3]
 *   modes      the server keeps serving in PROGRAM mode and on a major fault (W588 §4-1-4 p.4-3/4-4);
 *              DeviceStatus shows it, values freeze because the program is not executing
 *   on / off   settings.opcua; a controller without an OPC UA server (NX1P2, CP2E) has it false
 *   faults     power off: endpoint closed; comm loss / flap: listener suspended, channels dropped,
 *              reads Bad; refuse: new connections refused; latency: requests delayed; protocol
 *              error: reads BadCommunicationError at the fault's rate
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as opcua from 'node-opcua';
import { NxNodes } from './nodes.mjs';

const { OPCUAServer, OPCUACertificateManager, SecurityPolicy, MessageSecurityMode, UserTokenType, nodesets, WellKnownRoles, makeRoles } = opcua;

export const NS_DI = 'http://opcfoundation.org/UA/DI/';
export const NS_PLCOPEN = 'http://PLCopen.org/OpcUa/IEC61131-3/';
export const NS_OMRON = 'urn:OMRON:NxOpcUaServer:FactoryAutomation';
const QUIET = new Set(['PublishRequest', 'RepublishRequest']);

export const POLICIES = {
  None: SecurityPolicy.None, Basic128Rsa15: SecurityPolicy.Basic128Rsa15, Basic256: SecurityPolicy.Basic256, Basic256Sha256: SecurityPolicy.Basic256Sha256,
  Aes128Sha256RsaOaep: SecurityPolicy.Aes128_Sha256_RsaOaep, Aes256Sha256RsaPss: SecurityPolicy.Aes256_Sha256_RsaPss
};
export const ROLES = {
  Observer: [WellKnownRoles.AuthenticatedUser, WellKnownRoles.Observer],
  Operator: [WellKnownRoles.AuthenticatedUser, WellKnownRoles.Operator],
  Maintainer: [WellKnownRoles.AuthenticatedUser, WellKnownRoles.Supervisor],
  Designer: [WellKnownRoles.AuthenticatedUser, WellKnownRoles.Engineer],
  Administrator: [WellKnownRoles.AuthenticatedUser, WellKnownRoles.ConfigureAdmin, WellKnownRoles.SecurityAdmin]
};
const RESTART_KEYS = ['securityPolicies', 'securityModes', 'anonymous', 'anonymousRole', 'users', 'clientCertificates', 'expandArrays', 'maxSessions', 'maxSubscriptions', 'maxMonitoredItems', 'family'];

export const opcuaEnabled = s => s?.opcua === true || s?.opcua === 'true';

const ownIps = () => Object.values(os.networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address);

export class NxOpcuaServer {
  constructor(sim, { port = 4840, host, pkiDir, altHosts = [], advertised = [], version = '0.0.0', settings, controller } = {}) {
    Object.assign(this, { sim, port, host, pkiDir, altHosts, advertised, version, settings, controller });
    this.server = null;
    this.nodes = null;
    this.sessions = new Map();
    this.queue = Promise.resolve();
    this.suspended = false;
    this.restartTimer = null;
    this.handlers = {
      link: l => this.serial(() => this.applyLink(l)),
      device: e => { if (e.changed.some(k => ['name', 'identity', '*'].includes(k))) { this.restartSoon('device ' + e.changed.join(', ')); } },
      settings: e => this.serial(() => this.applySettings(e)),
      structure: () => this.restartSoon('variable table changed')
    };
    for (const [ev, fn] of Object.entries(this.handlers)) { sim.on(ev, fn); }
  }

  serial(fn) {
    this.queue = this.queue.then(fn).catch(e => { console.error('[omron-nx] OPC UA: ' + (e.stack || e.message)); this.sim.log.add({ dir: 'error', summary: 'OPC UA server: ' + e.message }); });
    return this.queue;
  }

  get enabled() { return opcuaEnabled(this.settings()); }
  get running() { return !!this.server; }
  get endpointUrl() { return this.server ? `opc.tcp://${this.host && this.host !== '0.0.0.0' ? this.host : 'localhost'}:${this.port}/` : null; }

  start() { return this.serial(() => this._start()); }
  stop() { return this.serial(() => this._stop()); }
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
      await this._start();
    }), 300);
  }

  async applySettings({ settings, prev }) {
    const was = opcuaEnabled(prev), now = opcuaEnabled(settings);
    if (was !== now) { if (now) { await this._start(); } else { await this._stop(); this.sim.log.add({ dir: 'info', summary: 'OPC UA server off' }); } return; }
    if (now && RESTART_KEYS.some(k => JSON.stringify(prev?.[k]) !== JSON.stringify(settings?.[k]))) { this.restartSoon('settings'); }
  }

  userManager(s) {
    const users = Array.isArray(s.users) ? s.users : [];
    return {
      isValidUser: (name, password) => users.some(u => u.name === name && u.password === password),
      getUserRoles: name => makeRoles(ROLES[users.find(u => u.name === name)?.role] || [WellKnownRoles.AuthenticatedUser])
    };
  }

  async _start() {
    if (this.server || !this.enabled || !this.sim.link().powered) { return; }
    const s = this.settings();
    const d = this.sim.cfg.device;
    const id = d.identity || {};
    fs.mkdirSync(this.pkiDir, { recursive: true });
    const serverCertificateManager = new OPCUACertificateManager({ rootFolder: this.pkiDir, automaticallyAcceptUnknownCertificate: s.clientCertificates !== 'trusted' });
    await serverCertificateManager.initialize();
    this.certManager = serverCertificateManager;
    const policies = (s.securityPolicies || []).filter(p => POLICIES[p]);
    const modes = (s.securityModes || []).map(m => MessageSecurityMode[m]).filter(Boolean);
    const secured = policies.filter(p => p !== 'None');
    const securityModes = [...(policies.includes('None') ? [MessageSecurityMode.None] : []), ...(secured.length ? modes : [])];
    const securityPolicies = [...(policies.includes('None') ? [SecurityPolicy.None] : []), ...(modes.length ? secured.map(p => POLICIES[p]) : [])];
    if (!securityModes.length) { throw new Error('no security policy / mode enabled'); }
    const applicationUri = `urn:OMRON:NxOpcUaServer:${d.name}`;
    const server = new OPCUAServer({
      port: this.port,
      hostname: this.host && this.host !== '0.0.0.0' ? this.host : undefined,
      alternateHostname: [...new Set([...this.altHosts, ...ownIps()])],
      advertisedEndpoints: this.advertised.length ? this.advertised : undefined,
      resourcePath: '/',
      nodeset_filename: [nodesets.standard],
      serverCertificateManager,
      certificateFile: path.join(this.pkiDir, 'own', 'certs', 'server_cert.pem'),
      privateKeyFile: path.join(this.pkiDir, 'own', 'private', 'private_key.pem'),
      securityPolicies,
      securityModes,
      allowAnonymous: s.anonymous === true,
      userManager: this.userManager(s),
      serverInfo: { applicationUri, productUri: 'urn:OMRON:NxOpcUaServer', applicationName: { text: `NxOpcUaServer@${d.name}`, locale: 'en' } },
      buildInfo: {
        productName: id.model || 'NX102-9000', productUri: 'urn:OMRON:NxOpcUaServer', manufacturerName: 'OMRON Corporation',
        softwareVersion: id.unitVersion || this.version, buildNumber: String(id.unitVersion || '1'), buildDate: new Date(this.sim.startedAt)
      },
      maxConnectionsPerEndpoint: Math.max(+s.maxSessions || 5, 5) + 5,
      serverCapabilities: {
        maxSessions: +s.maxSessions || 5, maxSubscriptions: +s.maxSubscriptions || 100, maxMonitoredItems: +s.maxMonitoredItems || 2000,
        maxSubscriptionsPerSession: +s.maxSubscriptions || 100, maxMonitoredItemsPerSubscription: +s.maxMonitoredItems || 2000
      }
    });
    await server.initialize();
    const as = server.engine.addressSpace;
    const di = as.registerNamespace(NS_DI);
    const plc = as.registerNamespace(NS_PLCOPEN);
    const ns = as.registerNamespace(NS_OMRON);
    if (di.index !== 2 || plc.index !== 3 || ns.index !== 4) { throw new Error(`namespace indexes ${di.index}/${plc.index}/${ns.index}, expected 2/3/4`); }
    this.nodes = new NxNodes(this.sim, as, {
      ns, controller: this.controller, settings: this.settings,
      onWrite: (t, err, r) => { if (this.sim.log.on) { this.sim.log.add({ dir: err ? 'error' : 'out', summary: `OPC UA write ${t.address.var}: ${err ? err.message : r === 'ignored' ? 'Good (program output, overwritten next scan)' : 'Good'}` }); } }
    });
    this.nodes.build(d.name);
    /* no X.509 user tokens: the NJ/NX server authenticates users by name / password or anonymously only (W588 §5-1-2) */
    for (const ep of server.endpoints) { for (const d of ep._endpoints || []) { d.userIdentityTokens = (d.userIdentityTokens || []).filter(t => t.tokenType !== UserTokenType.Certificate); } }
    this.hookServer(server);
    await server.start();
    this.port = server.endpoints[0].port;
    this.server = server;
    this.suspended = false;
    const l = this.sim.link();
    if (!l.up || !l.accept) { await this.applyLink(l); }
    console.log(`[${this.sim.app.id}] OPC UA on ${this.endpointUrl} (ns=4, ${this.nodes.vars.size} variables)`);
    this.sim.log.add({ dir: 'info', summary: `OPC UA server listening on ${this.endpointUrl} (${this.nodes.vars.size} variables)` });
  }

  async _stop() {
    const server = this.server;
    if (!server) { return; }
    this.server = null;
    this.nodes = null;
    for (const c of this.sessions.values()) { c.close(); }
    this.sessions.clear();
    await server.shutdown(0);
    const cm = this.certManager; this.certManager = null;
    try { await cm?.dispose(); } catch { /* already disposed */ }
  }

  hookServer(server) {
    for (const ep of server.endpoints) {
      const pre = ep._preregisterChannel.bind(ep);
      ep._preregisterChannel = channel => {
        if (ep._started) { pre(channel); return; }
        setImmediate(() => { try { channel.abruptlyInterrupt(); } catch { /* not initialised yet */ } });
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
      if (this.sim.log.on) { this.sim.log.add({ dir: 'info', client: c.id, summary: `OPC UA CreateSession "${session.sessionName || ''}" from ${remote} (${session.channel?.securityPolicy?.split('#')[1] || '?'})` }); }
    });
    server.on('session_activated', session => {
      const c = this.sessions.get(session.nodeId.toString());
      const tok = session.userIdentityToken;
      const user = tok?.userName || 'Anonymous';
      c?.update({ info: { session: session.sessionName || '', user } });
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

export async function startOpcua(sim, opts) {
  const s = new NxOpcuaServer(sim, opts);
  await s.start();
  return s;
}
