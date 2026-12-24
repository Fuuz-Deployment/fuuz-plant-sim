/*
 * The OPC UA server of the coil line (plant-sim's server on the shared core).
 *
 *   endpoint   opc.tcp://<host>:4862/UA/PlantSim   (PROTOCOL_PORT, OPCUA_PATH), as plant-sim
 *   advertised OPCUA_ADVERTISED_ENDPOINTS adds endpoint URLs for clients behind a port forward
 *   security   None + anonymous (what the Fuuz gateway uses)
 *   ns=1       urn:plant-sim, the server's applicationUri (device.identity.applicationUri)
 *   nodes      address-space.ts (identical to plant-sim: browse names, node ids, types, descriptions)
 *   limits     2000 sessions, 1000 connections per endpoint, 1000 subscriptions per session, 20000
 *              subscriptions: the Fuuz gateway opens one session per DeviceSubscription
 *
 * The seven things every protocol server does with the core (apps/_template/src/server/index.ts):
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
import type { OPCUAServerEndPoint, ServerSecureChannelLayer, ServerSession } from 'node-opcua';
import type { ClientHandle, DeviceEvent, Link, Sim, StructureEvent } from '@fuuz-sims/sdk';
import { trustAnyClientCertificate } from '@fuuz-sims/sdk';
import { PlantAddressSpace } from './address-space.ts';
import type { PlantBridge } from '../bridge.ts';
import type { Engine } from '../engine/engine.ts';
import { messageOf } from '../engine/types.ts';

const { OPCUAServer, OPCUACertificateManager, SecurityPolicy, MessageSecurityMode } = opcua;
type Server = opcua.OPCUAServer;

export interface ServerOptions { port?: number; host?: string; resourcePath?: string; pkiDir: string; altHosts?: string[]; advertised?: string[]; version?: string }
/* node-opcua internals the hooks below reach (not in its public types) */
interface EndPointInternals { _started: boolean; _preregisterChannel(channel: ServerSecureChannelLayer): void }
/* a service request as the 'request' event hands it over */
interface RequestLike { schema?: { name?: string }; constructor?: { name?: string }; requestHeader: { authenticationToken: opcua.NodeId }; [k: string]: unknown }

/* Sized for the Fuuz gateway's one-session-per-DeviceSubscription behaviour (plant-sim, 2026-10-07):
   maxSessions and maxConnectionsPerEndpoint must exceed the subscribable points of the largest plant
   plus SESSION_HEADROOM (test/unit.opcuaLimits.test.mjs). */
export const SESSION_HEADROOM = 50;
export const OPCUA_LIMITS = Object.freeze({ maxSessions: 2000, maxConnectionsPerEndpoint: 1000, maxSubscriptionsPerSession: 1000, maxSubscriptions: 20000 });
export const NAMESPACE_URI = 'urn:plant-sim';
const QUIET = new Set(['PublishRequest', 'RepublishRequest']);

export class PlantSimServer {
  sim: Sim;
  bridge: PlantBridge;
  port: number;
  host: string | undefined;
  resourcePath: string;
  pkiDir: string;
  altHosts: string[];
  advertised: string[];
  version: string;
  server: Server | null;
  space: PlantAddressSpace | null;
  sessions: Map<string, ClientHandle>;
  queue: Promise<unknown>;
  suspended: boolean;
  restartTimer: NodeJS.Timeout | undefined;
  retryTimer: NodeJS.Timeout | undefined;
  startedIdentity: string | undefined;
  simHandlers: { link: (l: Link) => void; device: (e: DeviceEvent) => void; structure: (e: StructureEvent) => void };
  bridgeHandlers: { plant: (e: { engine: Engine; rebuild: boolean }) => void };
  constructor(sim: Sim, bridge: PlantBridge, { port = 4862, host, resourcePath = '/UA/PlantSim', pkiDir, altHosts = [], advertised = [], version = '1.0.0' }: ServerOptions) {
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
    this.restartTimer = undefined;
    this.retryTimer = undefined;
    this.simHandlers = {
      link: (l: Link) => { void this.serial(() => this.applyLink(l)); },
      /* only a real change of name / identity (a config reload emits changed ['*'] every time) */
      device: (e: DeviceEvent) => { if (e.changed.some(k => ['name', 'identity', '*'].includes(k)) && this.server && this.identityKey() !== this.startedIdentity) { this.restartSoon('device ' + e.changed.join(', ')); } },
      structure: (e: StructureEvent) => { if (e.op !== 'reload') { void this.serial(() => this.space?.structure(e)); } }
    };
    this.bridgeHandlers = {
      plant: (e: { engine: Engine; rebuild: boolean }) => { void this.serial(() => this.rebuild(e.engine, e.rebuild)); }
    };
    for (const [ev, fn] of Object.entries(this.simHandlers)) { sim.on(ev, fn); }
    for (const [ev, fn] of Object.entries(this.bridgeHandlers)) { bridge.on(ev, fn); }
    bridge.endpointUrl = () => this.endpointUrl;
  }

  serial(fn: () => unknown): Promise<unknown> { this.queue = this.queue.then(fn).catch((e: unknown) => { console.error('[coil-line] ' + ((e as Error).stack || messageOf(e))); this.sim.log.add({ dir: 'error', summary: 'OPC UA server: ' + messageOf(e) }); }); return this.queue; }

  identityKey(): string { const d = this.sim.cfg.device; return JSON.stringify([d.name, d.identity || {}]); }

  get endpointUrl(): string | null { return this.server ? this.server.getEndpointUrl() : null; }
  get running(): boolean { return !!this.server; }

  /* the first start: its error is the caller's, so a taken port ends the program; later ones are logged (serial) */
  start(): Promise<void> {
    const run = this.queue.then(() => this._start());
    this.queue = run.catch(() => {});
    return run;
  }
  async stop(): Promise<unknown> { return this.serial(() => this._stop()); }
  async close(): Promise<void> {
    clearTimeout(this.restartTimer);
    for (const [ev, fn] of Object.entries(this.simHandlers)) { this.sim.off(ev, fn); }
    for (const [ev, fn] of Object.entries(this.bridgeHandlers)) { this.bridge.off(ev, fn); }
    await this.stop();
    clearTimeout(this.retryTimer);
  }

  restartSoon(why: string): void {
    clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => void this.serial(async () => {
      if (!this.server) { return; }
      this.sim.log.add({ dir: 'info', summary: `OPC UA server restarting (${why})` });
      await this._stop();
      await this._reopen();
    }), 300);
  }

  rebuild(engine: Engine, full: boolean): void {
    if (!this.space) { return; }
    if (full || this.space.engine !== engine) {
      const n = this.space.build(engine);
      this.sim.log.add({ dir: 'info', summary: `OPC UA address space built: ${n} nodes under ${engine.plant.enterprise.code}/${engine.plant.site.code}` });
    } else {
      this.space.sync();
    }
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
    if (this.server || !this.sim.link().powered) { return; }
    this.startedIdentity = this.identityKey();
    const d = this.sim.cfg.device;
    const id = (d.identity || {}) as Record<string, string | undefined>;
    fs.mkdirSync(this.pkiDir, { recursive: true });
    const serverCertificateManager = trustAnyClientCertificate(new OPCUACertificateManager({ rootFolder: this.pkiDir }), opcua.StatusCodes);
    const productUri = id.productUri || 'plant-sim';
    const server = new OPCUAServer({
      port: this.port,
      ...(this.host !== undefined ? { hostname: this.host } : {}),
      resourcePath: this.resourcePath,
      alternateHostname: this.altHosts,
      ...(this.advertised.length ? { advertisedEndpoints: this.advertised } : {}),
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
    const as = server.engine.addressSpace!;
    const ns = as.getOwnNamespace();
    if (ns.index !== 1) { throw new Error('own namespace is ' + ns.index + ' ' + ns.namespaceUri + ', expected 1'); }
    this.space = new PlantAddressSpace(this.sim, this.bridge, as, {
      onWrite: (p, status, err) => { if (this.sim.log.on) { this.sim.log.add({ dir: status === 'Good' ? 'out' : 'error', summary: `Write ${p}: ${status}${err ? ' (' + err + ')' : ''}` }); } }
    });
    const n = this.space.build(this.bridge.engine);
    this.hookServer(server);
    try { await server.start(); } catch (e) { await server.shutdown(0); throw e; }
    this.server = server;
    this.suspended = false;
    const l = this.sim.link();
    if (!l.up || !l.accept) { await this.applyLink(l); }
    this.sim.log.add({ dir: 'info', summary: `OPC UA server listening on ${server.getEndpointUrl()} (${n} nodes)` });
  }

  async _stop(): Promise<void> {
    const server = this.server;
    if (!server) { return; }
    this.server = null;
    this.space = null;
    for (const c of this.sessions.values()) { c.close(); }
    this.sessions.clear();
    await server.shutdown(0);
  }

  hookServer(server: Server): void {
    /* node-opcua race: a connection accepted just before the listener is suspended or shut down reaches
       _preregisterChannel after _started went false and throws; drop such a channel instead */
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
        protocol: 'OPC UA', remote,
        info: { session: session.sessionName || '' },
        kick: () => { try { server.engine.closeSession(session.authenticationToken, true, 'Terminated'); } catch { /* gone */ } }
      });
      this.sessions.set(session.nodeId.toString(), c);
      if (this.sim.log.on) { this.sim.log.add({ dir: 'info', client: c.id, summary: `CreateSession "${session.sessionName || ''}" from ${remote}` }); }
    });
    server.on('session_activated', (session: ServerSession, token: opcua.UserIdentityToken) => {
      this.sessions.get(session.nodeId.toString())?.update({ info: { user: (token as { userName?: string } | undefined)?.userName || 'anonymous' } });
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
      this.sim.log.add({ dir: 'in', client: client?.id || null, summary: describe(name, request) });
    });
  }

  async applyLink(l: Link): Promise<void> {
    if (!l.powered) {
      if (this.server) { await this._stop(); this.sim.log.add({ dir: 'info', summary: 'Power off: OPC UA endpoint closed' }); }
      return;
    }
    if (!this.server) { await this._reopen(); this.sim.log.add({ dir: 'info', summary: 'Power on: OPC UA endpoint open' }); return; }
    /* (the server always has its one endpoint) */
    const ep = this.server.endpoints[0] as OPCUAServerEndPoint;
    const wantSuspended = !l.up || !l.accept;
    let suspending: Promise<void> | null = null;
    if (wantSuspended && !this.suspended) { suspending = new Promise<void>(r => ep.suspendConnection(() => r())); this.suspended = true; }
    if (!l.up) {
      ep.abruptlyInterruptChannels();
      if (this.sim.log.on) { this.sim.log.add({ dir: 'info', summary: 'Link down: client connections dropped' }); }
    }
    if (suspending) { await suspending; }
    if (!wantSuspended && this.suspended) { await new Promise<void>(r => ep.restoreConnection(() => r())); this.suspended = false; }
  }
}

/* a log line for a service request: the first node ids it names */
type Ref = { nodeId?: { toString(): string } };
type WriteRef = { nodeId: { toString(): string }; value?: { value?: { value?: unknown } } };
function describe(name: string, r: RequestLike): string {
  const list = <T>(x: unknown): T[] | undefined => x as T[] | undefined;
  const ids = (l: Ref[] | undefined) => (l || []).slice(0, 3).map(x => x.nodeId?.toString?.() || '').join(', ') + ((l || []).length > 3 ? ` … (${l!.length})` : '');
  switch (name) {
    case 'ReadRequest': return `Read ${ids(list<Ref>(r['nodesToRead']))}`;
    case 'WriteRequest': return `Write ${(list<WriteRef>(r['nodesToWrite']) || []).map(w => w.nodeId.toString() + ' = ' + JSON.stringify(w.value?.value?.value)).slice(0, 3).join(', ')}`;
    case 'BrowseRequest': return `Browse ${ids(list<Ref>(r['nodesToBrowse']))}`;
    case 'CreateMonitoredItemsRequest': { const items = list<{ itemToMonitor: Ref }>(r['itemsToCreate']); return `CreateMonitoredItems x${(items || []).length} ${ids((items || []).map(i => i.itemToMonitor))}`; }
    case 'TranslateBrowsePathsToNodeIdsRequest': return `TranslateBrowsePaths x${(list<unknown>(r['browsePaths']) || []).length}`;
    default: return name.replace(/Request$/, '');
  }
}

export async function startServer(sim: Sim, bridge: PlantBridge, opts: ServerOptions): Promise<PlantSimServer> {
  const s = new PlantSimServer(sim, bridge, opts);
  try { await s.start(); } catch (e) { await s.close(); throw e; }
  return s;
}
