/*
 * The simulated NJ/NX OPC UA server, on node-opcua (PROTOCOL.md §2).
 *
 *   endpoint   opc.tcp://<host>:4840/ (OPCUA_PORT)
 *   security   settings.securityPolicies × settings.securityModes: None, Basic128Rsa15, Basic256,
 *              Basic256Sha256, Aes128Sha256RsaOaep, Aes256Sha256RsaPss with Sign / SignAndEncrypt.
 *              Preset default: Basic256Sha256 + both Aes, Sign and SignAndEncrypt; None off.
 *   users      settings.anonymous (off by default), settings.users [{ name, password, role }] with the
 *              roles Administrator, Designer, Maintainer, Operator, Observer; anonymous sessions get
 *              settings.anonymousRole (Observer by default)
 *   certs      self-signed server certificate made on first start (pki/own); client certificates:
 *              settings.clientCertificates 'trusted' rejects unknown ones into pki/rejected until moved
 *              to pki/trusted, 'auto' (default here) trusts any, in memory: it writes nothing to pki/trusted
 *   limits     settings.maxSessions (5), maxSubscriptions (100), maxMonitoredItems (2000)
 *   namespaces ns=1 the server's application URI, ns=2 DI, ns=3 PLCopen, ns=4 Omron (PROTOCOL.md §2.3)
 *   modes      the server keeps serving in PROGRAM mode and on a major fault;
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
import type { OPCUAServerEndPoint, ServerSecureChannelLayer, ServerSession } from 'node-opcua';
import type { ClientHandle, DeviceEvent, Link, SettingsEvent, Simulator, Tag } from '@fuuz-sims/sdk';
import { trustAnyClientCertificate } from '@fuuz-sims/sdk';
import { NxNodes } from './nodes.ts';
import type { ControllerStatus } from './nodes.ts';
import { opcuaEnabled, POLICY_NAMES } from '../schemas.ts';
import type { OmronSettings, PolicyName, RoleName } from '../schemas.ts';

const { OPCUAServer, OPCUACertificateManager, SecurityPolicy, MessageSecurityMode, UserTokenType, nodesets, WellKnownRoles, makeRoles } = opcua;
type Server = opcua.OPCUAServer;

export { opcuaEnabled };
export const NS_DI = 'http://opcfoundation.org/UA/DI/';
export const NS_PLCOPEN = 'http://PLCopen.org/OpcUa/IEC61131-3/';
export const NS_OMRON = 'urn:OMRON:NxOpcUaServer:FactoryAutomation';
const QUIET = new Set(['PublishRequest', 'RepublishRequest']);

export const POLICIES: Readonly<Record<PolicyName, opcua.SecurityPolicy>> = {
  None: SecurityPolicy.None, Basic128Rsa15: SecurityPolicy.Basic128Rsa15, Basic256: SecurityPolicy.Basic256, Basic256Sha256: SecurityPolicy.Basic256Sha256,
  Aes128Sha256RsaOaep: SecurityPolicy.Aes128_Sha256_RsaOaep, Aes256Sha256RsaPss: SecurityPolicy.Aes256_Sha256_RsaPss
};
export const ROLES: Readonly<Record<RoleName, opcua.WellKnownRoles[]>> = {
  Observer: [WellKnownRoles.AuthenticatedUser, WellKnownRoles.Observer],
  Operator: [WellKnownRoles.AuthenticatedUser, WellKnownRoles.Operator],
  Maintainer: [WellKnownRoles.AuthenticatedUser, WellKnownRoles.Supervisor],
  Designer: [WellKnownRoles.AuthenticatedUser, WellKnownRoles.Engineer],
  Administrator: [WellKnownRoles.AuthenticatedUser, WellKnownRoles.ConfigureAdmin, WellKnownRoles.SecurityAdmin]
};
const RESTART_KEYS = ['securityPolicies', 'securityModes', 'anonymous', 'anonymousRole', 'users', 'clientCertificates', 'expandArrays', 'maxSessions', 'maxSubscriptions', 'maxMonitoredItems', 'family'];
/* the policy / mode / role of a setting value, looked up the way the old obj[key] did (own keys only) */
const policyOf = (p: unknown): opcua.SecurityPolicy | undefined => ((POLICY_NAMES as readonly string[]).includes(String(p)) ? POLICIES[String(p) as PolicyName] : undefined);
const modeOf = (m: unknown): opcua.MessageSecurityMode | undefined => (m === 'Sign' || m === 'SignAndEncrypt' || m === 'None' ? MessageSecurityMode[m] : undefined);
const rolesOf = (r: unknown): opcua.WellKnownRoles[] | undefined => (Object.hasOwn(ROLES, String(r)) ? ROLES[String(r) as RoleName] : undefined);

const ownIps = () => Object.values(os.networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal).map(i => (i as os.NetworkInterfaceInfo).address);

/* a settings.users entry as the server reads it (validateSettings checked it) */
interface User { name?: unknown; password?: unknown; role?: unknown }

export interface NxOpcuaOptions {
  port?: number | undefined;
  host?: string | undefined;
  pkiDir: string;
  altHosts?: string[];
  advertised?: string[];
  version?: string;
  settings: () => OmronSettings;
  controller: () => ControllerStatus;
}

/* node-opcua internals the hooks below reach (not in its public types) */
interface EndPointInternals {
  _started: boolean;
  _preregisterChannel(channel: ServerSecureChannelLayer): void;
  _endpoints?: Array<{ userIdentityTokens?: Array<{ tokenType: opcua.UserTokenType }> | null }>;
}
/* a service request as the 'request' event hands it over */
type NodeRef = { nodeId?: { toString?: () => string } };
interface RequestLike {
  schema?: { name?: string };
  constructor?: { name?: string };
  requestHeader: { authenticationToken: opcua.NodeId };
  nodesToRead?: NodeRef[] | null;
  nodesToWrite?: NodeRef[] | null;
}

export class NxOpcuaServer {
  sim: Simulator;
  port: number;
  host: string | undefined;
  pkiDir: string;
  altHosts: string[];
  advertised: string[];
  version: string;
  settings: () => OmronSettings;
  controller: () => ControllerStatus;
  server: Server | null = null;
  nodes: NxNodes | null = null;
  certManager: opcua.OPCUACertificateManager | null = null;
  sessions = new Map<string, ClientHandle>();
  queue: Promise<unknown> = Promise.resolve();
  suspended = false;
  restartTimer: NodeJS.Timeout | undefined = undefined;
  retryTimer: NodeJS.Timeout | undefined = undefined;
  handlers: { link: (l: Link) => void; device: (e: DeviceEvent) => void; settings: (e: SettingsEvent) => void; structure: () => void };

  constructor(sim: Simulator, { port = 4840, host, pkiDir, altHosts = [], advertised = [], version = '0.0.0', settings, controller }: NxOpcuaOptions) {
    this.sim = sim;
    this.port = port;
    this.host = host;
    this.pkiDir = pkiDir;
    this.altHosts = altHosts;
    this.advertised = advertised;
    this.version = version;
    this.settings = settings;
    this.controller = controller;
    this.handlers = {
      link: l => { this.serial(() => this.applyLink(l)); },
      device: e => { if (e.changed.some(k => ['name', 'identity', '*'].includes(k))) { this.restartSoon('device ' + e.changed.join(', ')); } },
      settings: e => { this.serial(() => this.applySettings(e)); },
      structure: () => this.restartSoon('variable table changed')
    };
    sim.on('link', this.handlers.link);
    sim.on('device', this.handlers.device);
    sim.on('settings', this.handlers.settings);
    sim.on('structure', this.handlers.structure);
  }

  serial(fn: () => unknown): Promise<unknown> {
    this.queue = this.queue.then(fn).catch((e: Error) => { console.error('[omron-nx] OPC UA: ' + (e.stack || e.message)); this.sim.log.add({ dir: 'error', summary: 'OPC UA server: ' + e.message }); });
    return this.queue;
  }

  get enabled(): boolean { return opcuaEnabled(this.settings()); }
  get running(): boolean { return !!this.server; }
  get endpointUrl(): string | null { return this.server ? `opc.tcp://${this.host && this.host !== '0.0.0.0' ? this.host : 'localhost'}:${this.port}/` : null; }

  /* the first start: its error is the caller's, so a taken port ends the program; later ones are logged (serial) */
  start(): Promise<void> {
    const run = this.queue.then(() => this._start());
    this.queue = run.catch(() => {});
    return run;
  }
  stop(): Promise<unknown> { return this.serial(() => this._stop()); }
  async close(): Promise<void> {
    clearTimeout(this.restartTimer);
    this.sim.off('link', this.handlers.link);
    this.sim.off('device', this.handlers.device);
    this.sim.off('settings', this.handlers.settings);
    this.sim.off('structure', this.handlers.structure);
    await this.stop();
    clearTimeout(this.retryTimer);
  }

  restartSoon(why: string): void {
    clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => this.serial(async () => {
      if (!this.server) { return; }
      this.sim.log.add({ dir: 'info', summary: `OPC UA server restarting (${why})` });
      await this._stop();
      await this._reopen();
    }), 300);
  }

  async applySettings({ settings, prev }: SettingsEvent): Promise<void> {
    const was = opcuaEnabled(prev), now = opcuaEnabled(settings);
    if (was !== now) { if (now) { await this._reopen(); } else { await this._stop(); this.sim.log.add({ dir: 'info', summary: 'OPC UA server off' }); } return; }
    if (now && RESTART_KEYS.some(k => JSON.stringify(prev?.[k]) !== JSON.stringify(settings?.[k]))) { this.restartSoon('settings'); }
  }

  /* keep both parameters of isValidUser and the one of getUserRoles (node-opcua looks at the arity) */
  userManager(s: OmronSettings): opcua.UserManagerOptions {
    const users: User[] = Array.isArray(s.users) ? s.users as User[] : [];
    return {
      isValidUser: (name: string, password: string) => users.some(u => u.name === name && u.password === password),
      getUserRoles: (name: string) => makeRoles(rolesOf(users.find(u => u.name === name)?.role) || [WellKnownRoles.AuthenticatedUser])
    };
  }

  /* open the endpoint again after power on or a restart; a port taken meanwhile is tried again until it is free */
  async _reopen(): Promise<void> {
    try { await this._start(); } catch (e) {
      clearTimeout(this.retryTimer);
      this.retryTimer = setTimeout(() => this.serial(() => this._reopen()), 2000);
      throw e;
    }
  }

  async _start(): Promise<void> {
    if (this.server || !this.enabled || !this.sim.link().powered) { return; }
    const s = this.settings();
    const d = this.sim.cfg.device;
    const id = (d.identity || {}) as Record<string, unknown>;
    fs.mkdirSync(this.pkiDir, { recursive: true });
    /* 'auto' trusts any client certificate in memory: nothing is written to pki/trusted (one file and, on macOS, one
       open file per certificate ever seen, @fuuz-sims/sdk opcua-pki.ts); 'trusted' files unknown ones in pki/rejected */
    const serverCertificateManager = new OPCUACertificateManager({ rootFolder: this.pkiDir, automaticallyAcceptUnknownCertificate: false });
    if (s.clientCertificates !== 'trusted') { trustAnyClientCertificate(serverCertificateManager, opcua.StatusCodes); }
    await serverCertificateManager.initialize();
    this.certManager = serverCertificateManager;
    const policies = ((s.securityPolicies || []) as unknown[]).filter(p => policyOf(p));
    const modes = ((s.securityModes || []) as unknown[]).map(modeOf).filter((m): m is opcua.MessageSecurityMode => !!m);
    const secured = policies.filter(p => p !== 'None');
    const securityModes = [...(policies.includes('None') ? [MessageSecurityMode.None] : []), ...(secured.length ? modes : [])];
    const securityPolicies = [...(policies.includes('None') ? [SecurityPolicy.None] : []), ...(modes.length ? secured.map(p => policyOf(p) as opcua.SecurityPolicy) : [])];
    if (!securityModes.length) { throw new Error('no security policy / mode enabled'); }
    const applicationUri = `urn:OMRON:NxOpcUaServer:${d.name}`;
    const maxSessions = Number(s.maxSessions) || 5, maxSubscriptions = Number(s.maxSubscriptions) || 100, maxMonitoredItems = Number(s.maxMonitoredItems) || 2000;
    const server = new OPCUAServer({
      port: this.port,
      ...(this.host && this.host !== '0.0.0.0' ? { hostname: this.host } : {}),
      alternateHostname: [...new Set([...this.altHosts, ...ownIps()])],
      ...(this.advertised.length ? { advertisedEndpoints: this.advertised } : {}),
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
        productName: (id['model'] || 'NX102-9000') as string, productUri: 'urn:OMRON:NxOpcUaServer', manufacturerName: 'OMRON Corporation',
        softwareVersion: (id['unitVersion'] || this.version) as string, buildNumber: String(id['unitVersion'] || '1'), buildDate: new Date(this.sim.startedAt)
      },
      maxConnectionsPerEndpoint: Math.max(maxSessions, 5) + 5,
      serverCapabilities: {
        maxSessions, maxSubscriptions, maxMonitoredItems,
        maxSubscriptionsPerSession: maxSubscriptions, maxMonitoredItemsPerSubscription: maxMonitoredItems
      }
    });
    await server.initialize();
    const as = server.engine.addressSpace;
    if (!as) { throw new Error('the OPC UA address space was not created'); }
    const di = as.registerNamespace(NS_DI);
    const plc = as.registerNamespace(NS_PLCOPEN);
    const ns = as.registerNamespace(NS_OMRON);
    if (di.index !== 2 || plc.index !== 3 || ns.index !== 4) { throw new Error(`namespace indexes ${di.index}/${plc.index}/${ns.index}, expected 2/3/4`); }
    const nodes = new NxNodes(this.sim, as, {
      ns, controller: this.controller, settings: this.settings,
      onWrite: (t: Tag, err: Error | null, r?: string) => { if (this.sim.log.on) { this.sim.log.add({ dir: err ? 'error' : 'out', summary: `OPC UA write ${t.address['var']}: ${err ? err.message : r === 'ignored' ? 'Good (program output, overwritten next scan)' : 'Good'}` }); } }
    });
    this.nodes = nodes;
    nodes.build(d.name);
    /* no X.509 user tokens: the NJ/NX server authenticates users by name / password or anonymously only */
    for (const ep of server.endpoints) {
      for (const e of (ep as unknown as EndPointInternals)._endpoints || []) { e.userIdentityTokens = (e.userIdentityTokens || []).filter(t => t.tokenType !== UserTokenType.Certificate); }
    }
    this.hookServer(server);
    try { await server.start(); } catch (e) { await server.shutdown(0); await this.disposeCertificates(); throw e; }
    this.port = (server.endpoints[0] as OPCUAServerEndPoint).port;
    this.server = server;
    this.suspended = false;
    const l = this.sim.link();
    if (!l.up || !l.accept) { await this.applyLink(l); }
    console.log(`[${this.sim.app.id}] OPC UA on ${this.endpointUrl} (ns=4, ${nodes.vars.size} variables)`);
    this.sim.log.add({ dir: 'info', summary: `OPC UA server listening on ${this.endpointUrl} (${nodes.vars.size} variables)` });
  }

  async _stop(): Promise<void> {
    const server = this.server;
    if (!server) { return; }
    this.server = null;
    this.nodes = null;
    for (const c of this.sessions.values()) { c.close(); }
    this.sessions.clear();
    await server.shutdown(0);
    await this.disposeCertificates();
  }

  async disposeCertificates(): Promise<void> {
    const cm = this.certManager; this.certManager = null;
    try { await cm?.dispose(); } catch { /* already disposed */ }
  }

  hookServer(server: Server): void {
    for (const endpoint of server.endpoints) {
      const ep = endpoint as unknown as EndPointInternals;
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
    server.on('create_session', (session: ServerSession) => {
      const remote = session.channel ? `${session.channel.remoteAddress}:${session.channel.remotePort}` : 'unknown';
      const c = this.sim.clients.add({
        protocol: 'OPC UA', remote, info: { session: session.sessionName || '' },
        kick: () => { try { server.engine.closeSession(session.authenticationToken, true, 'Terminated'); } catch { /* gone */ } }
      });
      this.sessions.set(session.nodeId.toString(), c);
      if (this.sim.log.on) { this.sim.log.add({ dir: 'info', client: c.id, summary: `OPC UA CreateSession "${session.sessionName || ''}" from ${remote} (${String(session.channel?.securityPolicy ?? '').split('#')[1] || '?'})` }); }
    });
    server.on('session_activated', (session: ServerSession) => {
      const c = this.sessions.get(session.nodeId.toString());
      const tok = session.userIdentityToken as { userName?: string | null } | undefined;
      const user = tok?.userName || 'Anonymous';
      c?.update({ info: { session: session.sessionName || '', user } });
    });
    server.on('session_closed', (session: ServerSession) => {
      const k = session.nodeId.toString();
      const c = this.sessions.get(k);
      if (c) { this.sessions.delete(k); c.close(); }
    });
    server.on('request', (req: opcua.Request) => {
      const request = req as unknown as RequestLike;
      const name = request.schema?.name || request.constructor?.name || 'Request';
      let client: ClientHandle | null = null;
      try {
        const s = server.engine.getSession(request.requestHeader.authenticationToken);
        client = s ? this.sessions.get(s.nodeId.toString()) ?? null : null;
      } catch { /* before CreateSession */ }
      client?.request();
      if (!this.sim.log.on || QUIET.has(name)) { return; }
      const ids = (list: NodeRef[] | null | undefined) => (list || []).slice(0, 3).map(x => x.nodeId?.toString?.() || '').join(', ') + ((list || []).length > 3 ? ` … (${(list as NodeRef[]).length})` : '');
      const summary = name === 'ReadRequest' ? `OPC UA Read ${ids(request.nodesToRead)}` : name === 'WriteRequest' ? `OPC UA Write ${ids(request.nodesToWrite)}` : 'OPC UA ' + name.replace(/Request$/, '');
      this.sim.log.add({ dir: 'in', client: client?.id || null, summary });
    });
  }

  async applyLink(l: Link): Promise<void> {
    if (!l.powered) {
      if (this.server) { await this._stop(); this.sim.log.add({ dir: 'info', summary: 'Power off: OPC UA endpoint closed' }); }
      return;
    }
    if (!this.server) { await this._reopen(); return; }
    const ep = this.server.endpoints[0] as OPCUAServerEndPoint;
    const wantSuspended = !l.up || !l.accept;
    let suspending: Promise<void> | null = null;
    if (wantSuspended && !this.suspended) { suspending = new Promise<void>(r => ep.suspendConnection(() => r())); this.suspended = true; }
    if (!l.up) { ep.abruptlyInterruptChannels(); }
    if (suspending) { await suspending; }
    if (!wantSuspended && this.suspended) { await new Promise<void>(r => ep.restoreConnection(() => r())); this.suspended = false; }
  }
}

export async function startOpcua(sim: Simulator, opts: NxOpcuaOptions): Promise<NxOpcuaServer> {
  const s = new NxOpcuaServer(sim, opts);
  try { await s.start(); } catch (e) { await s.close(); throw e; }
  return s;
}
