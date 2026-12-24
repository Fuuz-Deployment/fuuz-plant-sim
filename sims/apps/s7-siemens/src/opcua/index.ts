/*
 * The CPU's built-in OPC UA server (S7-1500 FW 2.0+, S7-1200 FW 4.4+), next to S7comm on 102.
 *
 *   endpoint   opc.tcp://<host>:4840 (OPCUA_PORT), no resource path, security None + anonymous
 *              (what the Fuuz gateway's OPC UA client uses; a real CPU needs "guest" access on)
 *   namespaces ns=1 urn:SIMATIC.S7-<family>.OPC-UA.Application:<device name>
 *              ns=2 http://opcfoundation.org/UA/DI/         (registered, no types loaded)
 *              ns=3 http://www.siemens.com/simatic-s7-opcua (every PLC tag; nodes.ts)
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
import type { OPCUAServerEndPoint, ServerSecureChannelLayer, ServerSession } from 'node-opcua';
import type { ClientHandle, DeviceEvent, Link, SettingsEvent, Simulator } from '@fuuz-sims/sdk';
import { trustAnyClientCertificate } from '@fuuz-sims/sdk';
import { S7Nodes } from './nodes.ts';
import type { Memory } from '../s7/memory.ts';
import type { RejectLog } from '../s7/rejects.ts';

const { OPCUAServer, OPCUACertificateManager, SecurityPolicy, MessageSecurityMode, nodesets } = opcua;
type Server = opcua.OPCUAServer;

export const NS_DI = 'http://opcfoundation.org/UA/DI/';
export const NS_S7 = 'http://www.siemens.com/simatic-s7-opcua';
const QUIET = new Set(['PublishRequest', 'RepublishRequest']);

type SettingsLike = { opcua?: unknown; family?: unknown; [k: string]: unknown } | null | undefined;
export const opcuaEnabled = (s: SettingsLike): boolean => (s?.opcua === undefined || s?.opcua === null ? String(s?.family || '1500') !== '300' : s.opcua !== false && s.opcua !== 'false');

/* the host's own IPv4 addresses, advertised as endpoint hosts */
const ownIps = (): string[] => Object.values(os.networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i!.address);

/* node-opcua internals the hooks below reach (not in its public types) */
interface EndPointInternals { _started: boolean; _preregisterChannel(channel: ServerSecureChannelLayer): void }
/* a service request as the 'request' event hands it over */
interface RequestLike {
  schema?: { name?: string };
  constructor?: { name?: string };
  requestHeader: { authenticationToken: opcua.NodeId };
  nodesToRead?: Array<{ nodeId?: { toString(): string } }> | null;
  nodesToWrite?: Array<{ nodeId?: { toString(): string } }> | null;
}
/* the core events the server follows */
interface Handlers { link: (l: Link) => void; device: (e: DeviceEvent) => void; settings: (e: SettingsEvent) => void; structure: () => void }

export interface OpcuaOptions {
  port?: number;
  host?: string | undefined;
  pkiDir: string;
  altHosts?: string[];
  advertised?: string[];
  version?: string;
  rejects?: RejectLog | null;
}

export class S7OpcuaServer {
  sim: Simulator;
  mem: Memory;
  port: number;
  host: string | undefined;
  pkiDir: string;
  altHosts: string[];
  advertised: string[];
  version: string;
  rejects: RejectLog | null;
  server: Server | null = null;
  nodes: S7Nodes | null = null;
  sessions = new Map<string, ClientHandle>();
  queue: Promise<unknown> = Promise.resolve();
  suspended = false;
  restartTimer: NodeJS.Timeout | undefined = undefined;
  retryTimer: NodeJS.Timeout | undefined = undefined;
  syncTimer: NodeJS.Timeout | undefined = undefined;
  handlers: Handlers;

  constructor(sim: Simulator, mem: Memory, { port = 4840, host, pkiDir, altHosts = [], advertised = [], version = '0.0.0', rejects = null }: OpcuaOptions) {
    this.sim = sim;
    this.mem = mem;
    this.port = port;
    this.host = host;
    this.pkiDir = pkiDir;
    this.altHosts = altHosts;
    this.advertised = advertised;
    this.version = version;
    this.rejects = rejects;
    this.handlers = {
      link: l => { void this.serial(() => this.applyLink(l)); },
      device: e => { if (e.changed.some(k => ['name', 'identity', '*'].includes(k))) { this.restartSoon('device ' + e.changed.join(', ')); } },
      settings: e => { void this.serial(() => this.applySettings(e)); },
      structure: () => this.syncSoon('tag table changed')
    };
    this.listen('on');
  }

  /* subscribe to / unsubscribe from the core events */
  listen(how: 'on' | 'off'): void {
    const h = this.handlers;
    this.sim[how]('link', h.link); this.sim[how]('device', h.device); this.sim[how]('settings', h.settings); this.sim[how]('structure', h.structure);
  }

  serial(fn: () => unknown): Promise<unknown> {
    this.queue = this.queue.then(fn).catch((e: Error) => { console.error('[s7-siemens] OPC UA: ' + (e.stack || e.message)); this.sim.log.add({ dir: 'error', summary: 'OPC UA server: ' + e.message }); });
    return this.queue;
  }

  get enabled(): boolean { return opcuaEnabled(this.sim.cfg.settings); }
  get running(): boolean { return !!this.server; }
  get endpointUrl(): string | null { return this.server ? `opc.tcp://${this.host && this.host !== '0.0.0.0' ? this.host : 'localhost'}:${this.port}` : null; }

  /* the first start: its error is the caller's, so a taken port ends the program; later ones are logged (serial) */
  start(): Promise<void> {
    const run = this.queue.then(() => this._start());
    this.queue = run.catch(() => {});
    return run;
  }
  stop(): Promise<unknown> { return this.serial(() => this._stop()); }
  async close(): Promise<void> {
    clearTimeout(this.restartTimer);
    clearTimeout(this.syncTimer);
    this.listen('off');
    await this.stop();
    clearTimeout(this.retryTimer);
  }

  /* update the address space in place (debounced: an import emits one event per tag) */
  syncSoon(why: string): void {
    clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(() => this.serial(async () => {
      if (!this.server || !this.nodes) { return; }
      const r = this.nodes.sync();
      if (r.added || r.removed) { this.sim.log.add({ dir: 'info', summary: `OPC UA address space updated (${why}): ${r.removed} node${r.removed === 1 ? '' : 's'} removed, ${r.added} added` }); }
    }), 50);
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
    if (now && String(prev?.['family']) !== String(settings?.['family'])) { this.restartSoon('CPU family'); return; }
    if (now && JSON.stringify(prev?.['dbs']) !== JSON.stringify(settings?.['dbs'])) { this.syncSoon('DB list'); }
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
    const d = this.sim.cfg.device;
    const fam = String(this.sim.cfg.settings?.['family'] || '1500');
    const series = fam === '300' ? 'S7-300' : `S7-${fam}`;
    const applicationUri = `urn:SIMATIC.${series}.OPC-UA.Application:${d.name}`;
    fs.mkdirSync(this.pkiDir, { recursive: true });
    const serverCertificateManager = trustAnyClientCertificate(new OPCUACertificateManager({ rootFolder: this.pkiDir }), opcua.StatusCodes);
    const alternateHostname = [...new Set([...this.altHosts, ...ownIps()])];
    const id = (d.identity || {}) as Record<string, unknown>;
    const server = new OPCUAServer({
      port: this.port,
      ...(this.host && this.host !== '0.0.0.0' ? { hostname: this.host } : {}),
      alternateHostname,
      ...(this.advertised.length ? { advertisedEndpoints: this.advertised } : {}),
      nodeset_filename: [nodesets.standard],
      serverCertificateManager,
      certificateFile: path.join(this.pkiDir, 'own', 'certs', 'server_cert.pem'),
      privateKeyFile: path.join(this.pkiDir, 'own', 'private', 'private_key.pem'),
      securityPolicies: [SecurityPolicy.None],
      securityModes: [MessageSecurityMode.None],
      allowAnonymous: true,
      serverInfo: { applicationUri, productUri: `urn:SIMATIC.${series}.OPC-UA.Application`, applicationName: { text: `SIMATIC.${series}.OPC-UA.Application:${d.name}`, locale: 'en' } },
      buildInfo: {
        productName: id['moduleTypeName'] ? String(id['moduleTypeName']) : `SIMATIC ${series}`, productUri: `urn:SIMATIC.${series}.OPC-UA.Application`, manufacturerName: 'Siemens AG',
        softwareVersion: id['firmware'] ? String(id['firmware']) : this.version, buildNumber: String(id['hwVersion'] ?? '1'), buildDate: new Date(this.sim.startedAt)
      },
      maxConnectionsPerEndpoint: 1000,
      serverCapabilities: { maxSessions: 2000, maxSubscriptionsPerSession: 1000, maxSubscriptions: 20000 }
    });
    await server.initialize();
    const as = server.engine.addressSpace;
    if (!as) { throw new Error('the OPC UA address space was not created'); }
    const di = as.registerNamespace(NS_DI);
    const ns = as.registerNamespace(NS_S7);
    if (di.index !== 2 || ns.index !== 3) { throw new Error(`namespace indexes ${di.index} / ${ns.index}, expected 2 / 3`); }
    const nodes = new S7Nodes(this.sim, this.mem, as, {
      ns, rejects: this.rejects, onWrite: (t, err) => { if (this.sim.log.on) { this.sim.log.add({ dir: err ? 'error' : 'out', summary: `OPC UA write ${t.name}: ${err ? err.message : 'Good'}` }); } }
    });
    this.nodes = nodes;
    nodes.build(d.name);
    this.hookServer(server);
    try { await server.start(); } catch (e) { await server.shutdown(0); throw e; }
    this.port = server.endpoints[0]!.port;   /* keep an ephemeral port across restarts */
    this.server = server;
    this.suspended = false;
    const l = this.sim.link();
    if (!l.up || !l.accept) { await this.applyLink(l); }
    console.log(`[${this.sim.app.id}] OPC UA on ${this.endpointUrl} (ns=3, ${nodes.vars.size} tags)`);
    this.sim.log.add({ dir: 'info', summary: `OPC UA server listening on ${this.endpointUrl} (${nodes.vars.size} tags)` });
  }

  async _stop(): Promise<void> {
    const server = this.server;
    if (!server) { return; }
    this.server = null;
    this.nodes = null;
    for (const c of this.sessions.values()) { c.close(); }
    this.sessions.clear();
    await server.shutdown(0);
  }

  hookServer(server: Server): void {
    /* node-opcua race (as in opcua-food-plant): a channel accepted while the listener is being suspended / shut down */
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
      if (this.sim.log.on) { this.sim.log.add({ dir: 'info', client: c.id, summary: `OPC UA CreateSession "${session.sessionName || ''}" from ${remote}` }); }
    });
    server.on('session_closed', (session: ServerSession) => {
      const k = session.nodeId.toString();
      const c = this.sessions.get(k);
      if (c) { this.sessions.delete(k); c.close(); }
    });
    server.on('request', (req: opcua.Request) => {
      const request = req as unknown as RequestLike;
      const name = request.schema?.name || request.constructor?.name || 'Request';
      let client: ClientHandle | null | undefined = null;
      try { const s = server.engine.getSession(request.requestHeader.authenticationToken); client = s ? this.sessions.get(s.nodeId.toString()) : null; } catch { /* before CreateSession */ }
      client?.request();
      if (!this.sim.log.on || QUIET.has(name)) { return; }
      const ids = (list: RequestLike['nodesToRead']): string => (list || []).slice(0, 3).map(x => x.nodeId?.toString?.() || '').join(', ') + ((list || []).length > 3 ? ` … (${(list || []).length})` : '');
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

export async function startOpcua(sim: Simulator, mem: Memory, opts: OpcuaOptions): Promise<S7OpcuaServer> {
  const s = new S7OpcuaServer(sim, mem, opts);
  try { await s.start(); } catch (e) { await s.close(); throw e; }
  return s;
}
