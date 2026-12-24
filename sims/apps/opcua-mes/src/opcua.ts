/*
 * opcua.ts — the MES's OPC UA face.
 *
 *   endpoint   opc.tcp://<host>:4840/UA/MES   (resourcePath setting), None by default, alternate hostnames
 *   namespaces 0 base · 1 own (applicationUri, urn:plant-sims:opcua-mes) · 2 ISA-95 Job Control V2 ·
 *              3 Machinery Jobs (fixed load order, so the indices are stable; checked at start)
 *   Objects/JobManagement            Machinery JobManagementType (OPC 40001-3)
 *     JobOrderControl                ISA95JobOrderReceiverObjectType: Store, StoreAndStart, Start, Update,
 *                                    Stop, Cancel, Clear, Pause, Resume, Abort, RevokeStart → UInt64 ReturnStatus;
 *                                    JobOrderList, MaxDownloadableJobOrders, WorkMaster, EquipmentID, …
 *     JobOrderResults                ISA95JobResponseProviderObjectType: RequestJobResponseByJobOrderID /
 *                                    ByJobOrderState, JobOrderResponseList; raises MesJobOrderStatusEventType
 *   Objects/MES/…                    the core's tags (flat mirror, dispatch path, work centers, shift),
 *                                    ns=1;s=<tag.address.path>
 *
 * Faults (sim.link()): powerOff shuts the server down (the port closes) and power on rebuilds it;
 * refuse suspends the listener; commLoss / flap abruptly drop every channel; latency delays every
 * service request; protocolError answers Read / Write / Call / Browse with a ServiceFault
 * (BadInternalError). "Database offline" (catalog alarm DB_OFFLINE) makes every MES variable read
 * BadResourceUnavailable and every method answer ReturnStatus "Unable to accept" + bit 35.
 */
import fs from 'node:fs';
import {
  OPCUAServer, OPCUACertificateManager, nodesets, Variant, DataType, DataValue, StatusCodes, makeEUInformation, SecurityPolicy,
  MessageSecurityMode, ServiceFault, coerceLocalizedText, VariantArrayType, resolveNodeId, NodeId
} from 'node-opcua';
import type {
  AddressSpace, BaseNode, CallMethodResultOptions, ExtensionObject, ISessionContext, LocalizedText, Namespace, ServerSecureChannelLayer, ServerSession,
  StatusCode, UAEventType, UAObject, UAVariable, VariantOptions
} from 'node-opcua';
import type { ClientHandle, Link, Simulator, Tag } from '@fuuz-sims/sdk';
import { trustAnyClientCertificate } from '@fuuz-sims/sdk';
import { STATE, RS, rsText } from './mes.ts';
import type { CmdResult, Job, JobOrderInput, Mes } from './mes.ts';

export const JC_URI = 'http://opcfoundation.org/UA/ISA95-JOBCONTROL_V2/';
export const MJ_URI = 'http://opcfoundation.org/UA/Machinery/Jobs/';

/* Fuuz gateway: one session per data point (sim/src/opcua.mjs, README "Gateway sizing") */
export const OPCUA_LIMITS = Object.freeze({ maxSessions: 2000, maxConnectionsPerEndpoint: 1000, maxSubscriptionsPerSession: 1000, maxSubscriptions: 20000 });

const METHODS = ['Store', 'StoreAndStart', 'Start', 'Update', 'Stop', 'Cancel', 'Clear', 'Pause', 'Resume', 'Abort', 'RevokeStart'] as const;
type MethodName = (typeof METHODS)[number];
const DT: Record<string, DataType> = {
  bool: DataType.Boolean, int8: DataType.SByte, int16: DataType.Int16, int32: DataType.Int32, int64: DataType.Int64,
  uint8: DataType.Byte, uint16: DataType.UInt16, uint32: DataType.UInt32, uint64: DataType.UInt64,
  float32: DataType.Float, float64: DataType.Double, string: DataType.String, datetime: DataType.DateTime
};
const QUALITY: Record<string, StatusCode> = { good: StatusCodes.Good, uncertain: StatusCodes.Uncertain, bad: StatusCodes.Bad };
/* UInt64 / Int64 travel as [high, low] 32-bit words in node-opcua */
const u64 = (n: unknown): [number, number] => { const v = Math.max(0, Math.floor(Number(n) || 0)); return [Math.floor(v / 4294967296), v % 4294967296]; };
const fromU64 = (v: unknown): number => (Array.isArray(v) ? Number(v[0]) * 4294967296 + Number(v[1]) : Number(v));
const i64 = (n: unknown): [number, number] => { const v = Math.trunc(Number(n) || 0); const hi = Math.floor(v / 4294967296); return [hi, v - hi * 4294967296]; };
const lt = (text: unknown): LocalizedText => coerceLocalizedText({ text: String(text ?? ''), locale: 'en' })!;
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const pathOf = (t: Tag | undefined): string | undefined => { const p = t?.address?.['path']; return typeof p === 'string' ? p : undefined; };

function toOpcua(tag: Tag, v: unknown): unknown {
  const one = (x: unknown): unknown => {
    switch (tag.dataType) {
      case 'datetime': return new Date((x || 0) as string | number);
      case 'uint64': return u64(x);
      case 'int64': return i64(x);
      default: return x;
    }
  };
  return Array.isArray(v) ? v.map(one) : one(v);
}
function fromOpcua(tag: Tag, v: unknown): unknown {
  const one = (x: unknown): unknown => {
    if (x instanceof Date) { return x.getTime(); }
    if (tag.dataType === 'uint64' || tag.dataType === 'int64') { return fromU64(x); }
    return x;
  };
  if (Array.isArray(v)) { return Array.from(v, one); }
  if (ArrayBuffer.isView(v)) { return Array.from(v as unknown as ArrayLike<unknown>, one); }
  return one(v);
}

/* the parts of a decoded ISA95JobOrderDataType argument this server reads (node-opcua has checked its DataType) */
interface Isa95JobOrderArg {
  jobOrderID?: string | null;
  description?: Array<{ text?: string | null }> | null;
  workMasterID?: Array<{ ID?: string | null }> | null;
  equipmentRequirements?: Array<{ ID?: string | null }> | null;
  materialRequirements?: Array<{ materialUse?: string | null; materialDefinitionID?: string | null; quantity?: string | null; engineeringUnits?: { displayName?: { text?: string | null } | null } | null }> | null;
  priority?: number | null;
  startTime?: Date | null;
  endTime?: Date | null;
  jobOrderParameters?: Array<{ ID?: string | null; value?: { value?: unknown } | null }> | null;
}

export interface MesServerOptions { port: number; altHosts: string[]; advertisedUrls: string[]; applicationUri: string; pkiDir: string }
/* the core's 'structure' event */
export interface StructureEvent { op: 'add' | 'remove' | 'update' | 'reload' | string; tag: Tag }

export class MesServer {
  sim: Simulator;
  mes: Mes;
  opts: MesServerOptions;
  server: OPCUAServer | null = null;
  nodes = new Map<string, UAVariable>();       /* tagId -> UAVariable */
  folders = new Map<string, UAObject>();       /* path -> folder node */
  channels = new Map<number, ClientHandle>();  /* channelId -> client handle */
  starting: Promise<void> | null = null;
  retryTimer: NodeJS.Timeout | undefined;
  suspended = false;
  _jobListCache: unknown = null;
  onMesChange: (() => void) | null = null;
  /* set once the address space is built (_start) */
  as!: AddressSpace;
  ns!: Namespace;
  jc = 0;
  mj = 0;
  jm: UAObject | null = null;
  joc: UAObject | null = null;
  jor: UAObject | null = null;
  eventType: UAEventType | null = null;

  /*
   * opts = { port, altHosts: [], advertisedUrls: ['opc.tcp://host:port'], applicationUri, pkiDir }
   */
  constructor(sim: Simulator, mes: Mes, opts: MesServerOptions) {
    this.sim = sim;
    this.mes = mes;
    this.opts = opts;
  }

  dbOffline(): boolean { return this.sim.alarms.list().some(a => a['kind'] === 'catalog' && a.id === 'DB_OFFLINE' && a.active); }

  get endpointUrl(): string | null { return this.server ? this.server.getEndpointUrl() : null; }
  get port(): number { return this.opts.port; }

  /* ── lifecycle ───────────────────────────────────────────────────────────────────────── */

  async start(): Promise<void> {
    if (this.server) { return; }
    if (this.starting) { return this.starting; }
    this.starting = this._start().finally(() => { this.starting = null; });
    return this.starting;
  }

  async _start(): Promise<void> {
    const s = this.sim.cfg.settings || {};
    const d = this.sim.cfg.device;
    const id = (d.identity || {}) as Record<string, string | undefined>;
    const resourcePath = (s['resourcePath'] as string | undefined) || '/UA/MES';
    const secure = s['security'] === 'all';
    fs.mkdirSync(this.opts.pkiDir, { recursive: true });
    const certificateManager = trustAnyClientCertificate(new OPCUACertificateManager({ rootFolder: this.opts.pkiDir }), StatusCodes);
    const userManager = s['username'] ? { isValidUser: (u: string, p: string) => u === s['username'] && p === (s['password'] ?? '') } : undefined;
    const server = new OPCUAServer({
      port: this.opts.port,
      resourcePath,
      alternateHostname: this.opts.altHosts,
      /* extra endpoint URLs (e.g. opc.tcp://localhost:4842 when a forwarded port 4842 reaches 4840) */
      advertisedEndpoints: (this.opts.advertisedUrls || []).map(u => u.replace(/\/+$/, '') + resourcePath),
      nodeset_filename: [nodesets.standard, nodesets.isa95JobControl, nodesets.machineryJobs],
      serverCertificateManager: certificateManager,
      allowAnonymous: s['allowAnonymous'] !== false,
      ...(userManager ? { userManager } : {}),
      securityPolicies: secure ? [SecurityPolicy.None, SecurityPolicy.Basic256Sha256] : [SecurityPolicy.None],
      securityModes: secure ? [MessageSecurityMode.None, MessageSecurityMode.Sign, MessageSecurityMode.SignAndEncrypt] : [MessageSecurityMode.None],
      serverInfo: { applicationUri: this.opts.applicationUri, productUri: id['productUri'] || 'urn:plant-sims:mes', applicationName: { text: d.name, locale: 'en' } },
      buildInfo: {
        productName: id['productName'] || 'MES', productUri: id['productUri'] || 'urn:plant-sims:mes', manufacturerName: id['manufacturer'] || 'plant-sims',
        softwareVersion: id['softwareVersion'] || '1.0.0', buildNumber: id['buildNumber'] || '1', buildDate: new Date('2026-01-01T00:00:00Z')
      },
      maxConnectionsPerEndpoint: OPCUA_LIMITS.maxConnectionsPerEndpoint,
      serverCapabilities: { maxSessions: OPCUA_LIMITS.maxSessions, maxSubscriptionsPerSession: OPCUA_LIMITS.maxSubscriptionsPerSession, maxSubscriptions: OPCUA_LIMITS.maxSubscriptions }
    });
    await server.initialize();
    const as = server.engine.addressSpace!;
    const own = as.getOwnNamespace();
    this.jc = as.getNamespaceIndex(JC_URI);
    this.mj = as.getNamespaceIndex(MJ_URI);
    if (own.index !== 1 || this.jc !== 2 || this.mj !== 3) { throw new Error(`namespace order changed: own ${own.index}, JC ${this.jc}, MJ ${this.mj} (expected 1, 2, 3)`); }
    this.server = server;
    this.as = as;
    this.ns = own;
    this.nodes.clear(); this.folders.clear(); this._jobListCache = null;
    this._buildJobManagement();
    this._buildTags();
    this._hookRequests();
    try { await server.start(); } catch (e) { await this.stop(); throw e; }
    this.suspended = false;
    void this._applyLink(this.sim.link());
    this.sim.log.add({ dir: 'info', summary: 'OPC UA server listening on ' + this.endpointUrl });
  }

  async stop(): Promise<void> {
    clearTimeout(this.retryTimer);
    const s = this.server;
    if (!s) { return; }
    this.server = null;
    for (const c of this.channels.values()) { c.close(); }
    this.channels.clear();
    await s.shutdown(0);
  }

  async restart(why: string): Promise<void> {
    this.sim.log.add({ dir: 'info', summary: 'OPC UA server restarting: ' + why });
    await this.stop();
    if (this.sim.link().powered) { await this.start(); }
  }

  /* ── faults and clients ──────────────────────────────────────────────────────────────── */

  _hookRequests(): void {
    const server = this.server!;
    const orig = server.on_request.bind(server);
    server.on_request = (message, channel) => {
      const name = message.request.schema.name;
      const client = this.channels.get(channel.channelId);
      client?.request();
      if (this.sim.log.on && name !== 'PublishRequest') { this.sim.log.add({ dir: 'in', client: client?.id ?? null, summary: describe(message.request) }); }
      const l = this.sim.link();
      if (!l.up) { channel.abruptlyInterrupt?.(); return; }
      const go = () => {
        if (!this.server) { return; }
        if (l.error && /^(Read|Write|Call|Browse|BrowseNext|TranslateBrowsePathsToNodeIds)Request$/.test(name)) {
          client?.error('injected protocol error on ' + name);
          if (this.sim.log.on) { this.sim.log.add({ dir: 'error', client: client?.id ?? null, summary: name + ' → ServiceFault BadInternalError (injected)' }); }
          channel.send_response('MSG', new ServiceFault({ responseHeader: { serviceResult: StatusCodes.BadInternalError } }), message);
          return;
        }
        orig(message, channel);
      };
      if (l.latencyMs > 0 && name !== 'PublishRequest') { setTimeout(go, l.latencyMs); } else { go(); }
    };
    server.on('newChannel', (channel: ServerSecureChannelLayer) => {
      const c = this.sim.clients.add({ protocol: 'OPC UA', remote: `${channel.remoteAddress || '?'}:${channel.remotePort || ''}`, info: { securityMode: MessageSecurityMode[channel.securityMode] || String(channel.securityMode ?? '') }, kick: () => channel.abruptlyInterrupt?.() });
      this.channels.set(channel.channelId, c);
    });
    server.on('closeChannel', (channel: ServerSecureChannelLayer) => { const c = this.channels.get(channel.channelId); if (c) { c.close(); this.channels.delete(channel.channelId); } });
    server.on('session_activated', (session: ServerSession) => {
      const chId = session.channel?.channelId;
      const c = chId === undefined ? undefined : this.channels.get(chId);
      const token = session.userIdentityToken as { userName?: string | null } | undefined;
      c?.update({ info: { session: session.sessionName || String(session.nodeId), user: token?.userName || 'anonymous' } });
    });
  }

  /* React to a link change (called on 'link' and after start). */
  async _applyLink(l: Link): Promise<void> {
    if (!l.powered) { await this.stop(); this.sim.log.add({ dir: 'info', summary: 'power off: OPC UA port closed' }); return; }
    if (!this.server) { await this.start(); return; }
    const eps = this.server.endpoints || [];
    if (!l.up) { for (const ep of eps) { ep.abruptlyInterruptChannels?.(); } }
    if (!l.accept && !this.suspended) {
      this.suspended = true;
      await Promise.all(eps.map(ep => new Promise<void>(r => ep.suspendConnection(() => r()))));
    } else if (l.accept && this.suspended) {
      this.suspended = false;
      await Promise.all(eps.map(ep => new Promise<void>(r => ep.restoreConnection(() => r()))));
    }
  }

  /* a port taken while the power was off is tried again until it is free */
  onLink(l: Link): void {
    clearTimeout(this.retryTimer);
    this._applyLink(l).catch((e: unknown) => {
      this.sim.log.add({ dir: 'error', summary: 'link change failed: ' + errText(e) + '; trying again' });
      clearTimeout(this.retryTimer);
      this.retryTimer = setTimeout(() => this.onLink(this.sim.link()), 2000);
    });
  }

  /* Live device edits: rename / identity → ApplicationName and BuildInfo. */
  onDevice(changed: string[]): void {
    if (!this.server) { return; }
    const d = this.sim.cfg.device;
    if (changed.includes('identity') || changed.includes('*')) { this.restart('identity changed').catch((e: unknown) => this.sim.log.add({ dir: 'error', summary: errText(e) })); return; }
    if (changed.includes('name')) {
      this.server.serverInfo.applicationName = lt(d.name);
      for (const ep of this.server.endpoints || []) { for (const e of ep.endpointDescriptions?.() || []) { e.server.applicationName = lt(d.name); } }
    }
  }

  /* ── core tags → Objects/MES/… ───────────────────────────────────────────────────────── */

  _folder(p: string): UAObject {
    if (!p) { return this.as.rootFolder.objects; }
    const known = this.folders.get(p);
    if (known) { return known; }
    const parts = p.split('/');
    const parent = this._folder(parts.slice(0, -1).join('/'));
    const f = this.ns.addObject({ browseName: parts[parts.length - 1]!, nodeId: 's=' + p, typeDefinition: 'FolderType', organizedBy: parent });
    this.folders.set(p, f);
    return f;
  }

  _buildTags(): void { for (const t of this.sim.tags()) { this._addTag(t); } }

  _addTag(t: Tag): void {
    const p = pathOf(t);
    if (!p || this.nodes.has(t.id)) { return; }
    if (this.as.findNode(`ns=1;s=${p}`)) { this.sim.log.add({ dir: 'error', summary: `tag ${t.id}: node ${p} already exists; skipped` }); return; }
    const parts = p.split('/');
    const parent = this._folder(parts.slice(0, -1).join('/'));
    const sim = this.sim;
    const dt = DT[t.dataType] ?? DataType.String;
    const opts = {
      componentOf: parent, browseName: parts[parts.length - 1]!, nodeId: 's=' + p, dataType: dt, minimumSamplingInterval: 100,
      valueRank: t.arrayLength ? 1 : -1, arrayDimensions: t.arrayLength ? [t.arrayLength] : null,
      ...(t.description || t.name ? { description: t.description || t.name } : {}),
      accessLevel: t['writable'] ? 'CurrentRead | CurrentWrite' : 'CurrentRead',
      userAccessLevel: t['writable'] ? 'CurrentRead | CurrentWrite' : 'CurrentRead',
      value: {
        timestamped_get: (): DataValue => {
          const v = sim.get(t.id);
          const tag = v?.tag || t;
          if (!v) { return new DataValue({ statusCode: StatusCodes.BadNodeIdUnknown }); }
          if (this.dbOffline() && tag.address?.['dbBacked'] !== false) { return new DataValue({ statusCode: StatusCodes.BadResourceUnavailable, serverTimestamp: new Date() }); }
          return new DataValue({ value: new Variant({ dataType: DT[tag.dataType] ?? DataType.String, arrayType: tag.arrayLength ? VariantArrayType.Array : VariantArrayType.Scalar, value: toOpcua(tag, v.value) }), statusCode: QUALITY[v.quality] ?? StatusCodes.Good, sourceTimestamp: new Date(v.ts), serverTimestamp: new Date() });
        },
        timestamped_set: async (dataValue: DataValue): Promise<StatusCode> => {
          const tag = sim.tag(t.id);
          if (!tag) { return StatusCodes.BadNodeIdUnknown; }
          try { sim.write(t.id, fromOpcua(tag, dataValue.value.value), 'client'); return StatusCodes.Good; } catch (e) { return (e as { status?: unknown } | null)?.status === 403 ? StatusCodes.BadNotWritable : StatusCodes.BadInvalidArgument; }
        }
      }
    };
    const numeric = ['int8', 'int16', 'int32', 'int64', 'uint8', 'uint16', 'uint32', 'uint64', 'float32', 'float64'].includes(t.dataType);
    let node: UAVariable;
    if (numeric && !t.arrayLength && (t.unit || t.range)) {
      node = this.ns.addAnalogDataItem({ ...opts, engineeringUnits: makeEUInformation(t.unit || 'unitless', t.unit || '', t.unit || 'unitless'), engineeringUnitsRange: { low: Number(t.range?.min ?? 0), high: Number(t.range?.max ?? 1e9) } });
    } else {
      node = this.ns.addVariable(opts);
    }
    this.nodes.set(t.id, node);
  }

  _removeTag(id: string): void {
    const n = this.nodes.get(id);
    if (!n) { return; }
    try { this.as.deleteNode(n); } catch (e) { this.sim.log.add({ dir: 'error', summary: 'delete node failed: ' + errText(e) }); }
    this.nodes.delete(id);
  }

  /* 'structure' events: tags added / changed / removed while clients are connected */
  onStructure(e: StructureEvent): void {
    if (!this.server) { return; }
    if (e.op === 'reload') { this.restart('config reloaded').catch((err: unknown) => this.sim.log.add({ dir: 'error', summary: errText(err) })); return; }
    if (e.op === 'add') { this._addTag(e.tag); }
    if (e.op === 'remove') { this._removeTag(e.tag.id); }
    if (e.op === 'update') { this._removeTag(e.tag.id); this._addTag(e.tag); }
  }

  /* ── Job Management ──────────────────────────────────────────────────────────────────── */

  _eo(name: string, fields: Record<string, unknown>): ExtensionObject {
    const dt = this.as.findDataType(name, this.jc);
    if (!dt) { throw new Error('data type ' + name + ' missing in the ISA-95 Job Control nodeset'); }
    return this.as.constructExtensionObject(dt, fields);
  }

  _stateEO(job: Job): ExtensionObject[] {
    const st = this.mes.stateOf(job);
    const out = [this._eo('ISA95StateDataType', { browsePath: { elements: [] }, stateText: lt(st.state), stateNumber: st.number })];
    if (st.sub) {
      out.push(this._eo('ISA95StateDataType', {
        browsePath: { elements: [{ referenceTypeId: resolveNodeId('HasComponent'), isInverse: false, includeSubtypes: true, targetName: { namespaceIndex: this.jc, name: st.state } }] },
        stateText: lt(st.sub), stateNumber: st.subNumber
      }));
    }
    return out;
  }

  _jobOrderEO(job: Job): ExtensionObject {
    const eu = (u: string | undefined) => makeEUInformation(u || 'ea', u || 'ea', u || 'each');
    return this._eo('ISA95JobOrderDataType', {
      jobOrderID: job.id,
      description: job.description ? [lt(job.description)] : [],
      workMasterID: [this._eo('ISA95WorkMasterDataType', { ID: job.workMasterID, description: lt('Routing for ' + job.item) })],
      startTime: job.scheduledStart || undefined,
      endTime: job.scheduledEnd || undefined,
      priority: job.priority,
      jobOrderParameters: (job.parameters || []).map(p => this._eo('ISA95ParameterDataType', { ID: String(p.id ?? p.ID ?? ''), value: new Variant(typeof p.value === 'number' ? { dataType: DataType.Double, value: p.value } : { dataType: DataType.String, value: String(p.value ?? '') }) })),
      equipmentRequirements: [this._eo('ISA95EquipmentDataType', { ID: job.workCenter, equipmentUse: 'Production' })],
      materialRequirements: [this._eo('ISA95MaterialDataType', { materialDefinitionID: job.item, materialUse: 'Produced', quantity: String(job.qtyPlanned), engineeringUnits: eu(job.uom) })],
      personnelRequirements: job.operator ? [this._eo('ISA95PersonnelDataType', { ID: job.operator, personnelUse: 'Operator' })] : []
    });
  }

  _jobResponseEO(job: Job): ExtensionObject {
    const eu = (u: string | undefined) => makeEUInformation(u || 'ea', u || 'ea', u || 'each');
    const P = (id: string, value: unknown, u?: string) => this._eo('ISA95ParameterDataType', { ID: id, value: new Variant(typeof value === 'number' ? { dataType: DataType.Double, value } : { dataType: DataType.String, value: String(value) }), engineeringUnits: u ? eu(u) : undefined });
    const mats = [this._eo('ISA95MaterialDataType', { materialDefinitionID: job.item, materialLotID: job.lotId || '', materialUse: 'Produced', quantity: String(job.qtyGood), engineeringUnits: eu(job.uom) })];
    if (job.qtyScrap) { mats.push(this._eo('ISA95MaterialDataType', { materialDefinitionID: job.item, materialLotID: job.lotId || '', materialUse: 'Scrapped', quantity: String(job.qtyScrap), engineeringUnits: eu(job.uom) })); }
    for (const c of job.consumed || []) { mats.push(this._eo('ISA95MaterialDataType', { materialDefinitionID: c.materialDefinitionID, materialLotID: c.materialLotID, materialUse: 'Consumed', quantity: String(c.quantity), engineeringUnits: eu(c.uom) })); }
    return this._eo('ISA95JobResponseDataType', {
      jobResponseID: 'JR-' + job.id,
      description: lt(job.description || ''),
      jobOrderID: job.id,
      startTime: job.actualStart || undefined,
      endTime: job.actualEnd || undefined,
      jobState: this._stateEO(job),
      jobResponseData: [P('RunTime', +job.runS.toFixed(1), 's'), P('DownTime', +job.downS.toFixed(1), 's'), P('QtyGood', job.qtyGood, job.uom), P('QtyScrap', job.qtyScrap, job.uom), ...(job.quality || []).map(q => P('QC.' + q.id, q.value, q.uom)), ...(job.quality || []).map(q => P('QC.' + q.id + '.Result', q.result))],
      equipmentActuals: [this._eo('ISA95EquipmentDataType', { ID: job.workCenter, equipmentUse: 'Production' })],
      personnelActuals: job.operator ? [this._eo('ISA95PersonnelDataType', { ID: job.operator, personnelUse: 'Operator' })] : [],
      materialActuals: mats
    });
  }

  /* the JobOrder input argument (an ISA95JobOrderDataType) → the engine's job order, null when it is not one */
  _readJobOrder(value: unknown): JobOrderInput | null {
    if (!value || typeof value !== 'object') { return null; }
    const eo = value as Isa95JobOrderArg;
    const first = <T>(a: T[] | null | undefined): T | null => (Array.isArray(a) && a.length ? a[0] ?? null : null);
    const produced = (eo.materialRequirements || []).find(m => !m.materialUse || /produc/i.test(m.materialUse)) || first(eo.materialRequirements);
    const eq = first(eo.equipmentRequirements);
    return {
      jobOrderID: eo.jobOrderID,
      description: first(eo.description)?.text || undefined,
      workMasterID: first(eo.workMasterID)?.ID || undefined,
      workCenter: eq?.ID || undefined,
      item: produced?.materialDefinitionID || undefined,
      quantity: produced?.quantity !== undefined && produced?.quantity !== null && produced?.quantity !== '' ? +produced.quantity : undefined,
      uom: produced?.engineeringUnits?.displayName?.text || undefined,
      priority: eo.priority === undefined || eo.priority === null ? undefined : eo.priority,
      startTime: eo.startTime && +eo.startTime > 0 ? eo.startTime : undefined,
      endTime: eo.endTime && +eo.endTime > 0 ? eo.endTime : undefined,
      parameters: (eo.jobOrderParameters || []).map(p => ({ id: p.ID, value: p.value?.value }))
    };
  }

  _buildJobManagement(): void {
    const as = this.as;
    const optionals = [...METHODS.map(m => 'JobOrderControl.' + m), 'JobOrderResults.JobOrderResponseList'];
    const jmType = as.findObjectType('JobManagementType', this.mj);
    if (!jmType) { throw new Error('JobManagementType missing in the Machinery Jobs nodeset'); }
    const jm = jmType.instantiate({ browseName: 'JobManagement', nodeId: 's=JobManagement', organizedBy: as.rootFolder.objects, optionals, description: 'ISA-95 Job Control (OPC 10031-4) in the Machinery Job Management layout (OPC 40001-3)' });
    const joc = jm.getChildByName('JobOrderControl') as UAObject | null;
    const jor = jm.getChildByName('JobOrderResults') as UAObject | null;
    if (!joc || !jor) { throw new Error('JobOrderControl / JobOrderResults missing on JobManagement'); }
    this.jm = jm; this.joc = joc; this.jor = jor;

    /* variables */
    const prop = (node: BaseNode, name: string): UAVariable | null => (node.getChildByName(name, this.jc) || node.getChildByName(name)) as UAVariable | null;
    const bindVal = (name: string, fn: () => unknown, dataType: DataType, arr = false) => {
      const v = prop(joc, name);
      if (!v) { return; }
      v.bindVariable({ get: () => new Variant({ dataType, ...(arr ? { arrayType: VariantArrayType.Array } : {}), value: fn() }) }, true);
    };
    const offlineGuard = (node: UAVariable | null, fn: () => Variant) => node?.bindVariable({ timestamped_get: () => (this.dbOffline() ? new DataValue({ statusCode: StatusCodes.BadResourceUnavailable }) : new DataValue({ value: fn(), statusCode: StatusCodes.Good, sourceTimestamp: new Date(), serverTimestamp: new Date() })) }, true);
    bindVal('MaxDownloadableJobOrders', () => this.mes.maxJobs(), DataType.UInt16);
    bindVal('EquipmentID', () => this.mes.workCenters().map(w => w.id), DataType.String, true);
    bindVal('MaterialDefinitionID', () => this.mes.cfg.items.map(i => i.id), DataType.String, true);
    bindVal('MaterialClassID', () => [...new Set(this.mes.cfg.items.map(i => i.materialClass || 'FinishedGood'))], DataType.String, true);
    bindVal('PersonnelID', () => this.mes.cfg.operators || [], DataType.String, true);
    bindVal('PhysicalAssetID', () => this.mes.workCenters().map(w => w.id.replace(/^WC-/, 'PA-')), DataType.String, true);
    bindVal('WorkMaster', () => this.mes.cfg.items.map(i => this._eo('ISA95WorkMasterDataType', { ID: i.workMaster || 'WM-' + i.id, description: lt(i.description || i.id) })), DataType.ExtensionObject, true);
    offlineGuard(prop(joc, 'JobOrderList'), () => new Variant({ dataType: DataType.ExtensionObject, arrayType: VariantArrayType.Array, value: this.mes.list().map(j => this._eo('ISA95JobOrderAndStateDataType', { jobOrder: this._jobOrderEO(j), state: this._stateEO(j) })) }));
    const resp = prop(jor, 'JobOrderResponseList');
    if (resp) { offlineGuard(resp, () => new Variant({ dataType: DataType.ExtensionObject, arrayType: VariantArrayType.Array, value: this.mes.list().filter(j => STATE[j.state] >= 3).map(j => this._jobResponseEO(j)) })); }
    /* the receiver's own FiniteStateMachine CurrentState: the most advanced job state (Running if any job runs) */
    const cs = joc.getComponentByName('CurrentState') as UAVariable | null;
    if (cs) {
      const order = ['Running', 'Interrupted', 'AllowedToStart', 'NotAllowedToStart', 'Ended', 'Aborted'];
      const current = () => { const set = new Set<string>(this.mes.list().map(j => j.state)); return order.find(x => set.has(x)) || 'NotAllowedToStart'; };
      cs.bindVariable({ get: () => new Variant({ dataType: DataType.LocalizedText, value: lt(current()) }) }, true);
      const idp = cs.getPropertyByName('Id');
      const stateNode = joc.getChildByName('NotAllowedToStart', this.jc);
      idp?.bindVariable({ get: () => { const n = joc.getChildByName(current(), this.jc) || stateNode; return new Variant({ dataType: DataType.NodeId, value: n ? n.nodeId : NodeId.nullNodeId }); } }, true);
    }

    /* methods */
    const rsOut = (rs: number): VariantOptions => ({ dataType: DataType.UInt64, arrayType: VariantArrayType.Scalar, value: u64(rs) });
    const delay = async () => { const ms = Number(this.sim.cfg.settings?.['methodDelayMs'] || 0); if (ms > 0) { await new Promise(r => setTimeout(r, ms)); } };
    const after = (method: string, args: unknown, r: CmdResult) => {
      if (this.sim.log.on) { this.sim.log.add({ dir: r.rs === RS.OK ? 'out' : 'error', summary: `${method}(${String(args)}) → ReturnStatus ${r.rs} ${r.text}` }); }
      this.onMesChange?.();
    };
    /* the Comment argument: LocalizedText[] → one string */
    const commentOf = (a: unknown): string => (Array.isArray(a) ? a.map((x: { text?: string | null } | null) => x?.text).filter(Boolean).join(' ') : '');
    type Handler = (args: Variant[]) => Promise<CallMethodResultOptions>;
    const withJobOrder = (method: string, fn: (j: JobOrderInput, comment: string) => CmdResult): Handler => async ([jo, comment]) => {
      await delay();
      const j = this._readJobOrder(jo?.value);
      const r = !j ? { rs: RS.INVALID_REQUEST, text: rsText(RS.INVALID_REQUEST) } : fn(j, commentOf(comment?.value));
      after(method, j?.jobOrderID ?? '?', r);
      return { statusCode: StatusCodes.Good, outputArguments: [rsOut(r.rs)] };
    };
    const withId = (method: string, fn: (id: string, comment: string) => CmdResult): Handler => async ([id, comment]) => {
      await delay();
      const r = fn(String(id?.value ?? ''), commentOf(comment?.value));
      after(method, id?.value, r);
      return { statusCode: StatusCodes.Good, outputArguments: [rsOut(r.rs)] };
    };
    const impl: Record<MethodName, Handler> = {
      Store: withJobOrder('Store', (j, c) => this.mes.store(j, { comment: c })),
      StoreAndStart: withJobOrder('StoreAndStart', (j, c) => this.mes.storeAndStart(j, { comment: c })),
      Update: withJobOrder('Update', j => this.mes.update(j)),
      Start: withId('Start', id => this.mes.start(id)),
      Stop: withId('Stop', id => this.mes.stop(id)),
      Cancel: withId('Cancel', id => this.mes.cancel(id)),
      Clear: withId('Clear', id => this.mes.clear(id)),
      Pause: withId('Pause', id => this.mes.pause(id)),
      Resume: withId('Resume', id => this.mes.resume(id)),
      Abort: withId('Abort', id => this.mes.abort(id)),
      RevokeStart: withId('RevokeStart', id => this.mes.revokeStart(id))
    };
    for (const m of METHODS) {
      const node = joc.getMethodByName(m, this.jc);
      if (!node) { throw new Error('method ' + m + ' missing on JobOrderControl'); }
      /* keep both parameters: node-opcua tells a promise method from a callback one by its arity (2 vs 3) */
      node.bindMethod(async (inputArguments: Variant[], _context: ISessionContext) => {
        if (this.dbOffline()) { return { statusCode: StatusCodes.Good, outputArguments: [rsOut(RS.UNABLE_TO_ACCEPT + RS.DATABASE_OFFLINE)] }; }
        return impl[m](inputArguments);
      });
    }
    const byId = jor.getMethodByName('RequestJobResponseByJobOrderID', this.jc);
    const byState = jor.getMethodByName('RequestJobResponseByJobOrderState', this.jc);
    if (!byId || !byState) { throw new Error('RequestJobResponse methods missing on JobOrderResults'); }
    byId.bindMethod(async ([id]: Variant[], _context: ISessionContext) => {
      await delay();
      const jobId = String(id?.value ?? '');
      const job = this.mes.get(jobId);
      const rs = this.dbOffline() ? RS.UNABLE_TO_ACCEPT + RS.DATABASE_OFFLINE : (job ? RS.OK : RS.UNKNOWN_ID);
      const eo = job && rs === RS.OK ? this._jobResponseEO(job) : this._eo('ISA95JobResponseDataType', { jobResponseID: '', jobOrderID: jobId, jobState: [] });
      return { statusCode: StatusCodes.Good, outputArguments: [{ dataType: DataType.ExtensionObject, value: eo }, rsOut(rs)] };
    });
    byState.bindMethod(async ([states]: Variant[], _context: ISessionContext) => {
      await delay();
      const none: VariantOptions = { dataType: DataType.ExtensionObject, arrayType: VariantArrayType.Array, value: [] };
      if (this.dbOffline()) { return { statusCode: StatusCodes.Good, outputArguments: [none, rsOut(RS.UNABLE_TO_ACCEPT + RS.DATABASE_OFFLINE)] }; }
      /* JobOrderState: ISA95StateDataType[] — only the stateNumbers matter */
      const list: unknown[] = Array.isArray(states?.value) ? states.value : [];
      const nums = list.map(s => (s as { stateNumber?: unknown } | null)?.stateNumber).filter((n): n is number => Number.isFinite(n));
      if (!nums.length) { return { statusCode: StatusCodes.Good, outputArguments: [none, rsOut(RS.INVALID_REQUEST)] }; }
      return { statusCode: StatusCodes.Good, outputArguments: [{ dataType: DataType.ExtensionObject, arrayType: VariantArrayType.Array, value: this.mes.byStates(nums).map(j => this._jobResponseEO(j)) }, rsOut(RS.OK)] };
    });

    /* events: a concrete subtype of the abstract ISA95JobOrderStatusEventType, notified up to Server */
    const base = as.findEventType('ISA95JobOrderStatusEventType', this.jc);
    if (!base) { throw new Error('ISA95JobOrderStatusEventType missing in the ISA-95 Job Control nodeset'); }
    this.eventType = this.ns.addEventType({ browseName: 'MesJobOrderStatusEventType', subtypeOf: base, isAbstract: false });
    const serverObj = as.rootFolder.objects.server;
    jm.setEventNotifier(1);
    jor.setEventNotifier(1);
    serverObj.addReference({ referenceType: 'HasNotifier', nodeId: jm });
    jm.addReference({ referenceType: 'HasNotifier', nodeId: jor });
  }

  /* Raise a job order status event (from the MES engine's 'state' callback). */
  raiseJobEvent(job: Job, why: string | undefined): void {
    if (!this.server || !this.jor || !this.eventType) { return; }
    try {
      const st = this.mes.stateOf(job);
      this.jor.raiseEvent(this.eventType, {
        message: { dataType: DataType.LocalizedText, value: lt(`${job.id} ${st.state}${st.sub ? '.' + st.sub : ''}${why ? ' (' + why + ')' : ''}`) },
        severity: { dataType: DataType.UInt16, value: st.state === 'Aborted' ? 600 : 200 },
        sourceName: { dataType: DataType.String, value: 'JobOrderControl' },
        jobOrder: { dataType: DataType.ExtensionObject, value: this._jobOrderEO(job) },
        jobState: { dataType: DataType.ExtensionObject, arrayType: VariantArrayType.Array, value: this._stateEO(job) },
        jobResponse: { dataType: DataType.ExtensionObject, value: this._jobResponseEO(job) }
      });
    } catch (e) {
      this.sim.log.add({ dir: 'error', summary: 'raise event failed: ' + errText(e) });
    }
  }
}

/* one log line for a request: the service and the first node ids */
interface RequestLike {
  schema: { name: string };
  nodesToRead?: Array<{ nodeId: NodeId }> | null;
  nodesToWrite?: Array<{ nodeId: NodeId }> | null;
  methodsToCall?: Array<{ methodId: NodeId }> | null;
  nodesToBrowse?: unknown[] | null;
  itemsToCreate?: unknown[] | null;
}
function describe(request: object): string {
  const req = request as RequestLike;
  const n = req.schema.name.replace(/Request$/, '');
  switch (n) {
    case 'Read': return `Read ${req.nodesToRead?.length ?? 0} node(s)${req.nodesToRead?.length ? ': ' + req.nodesToRead.slice(0, 3).map(x => x.nodeId.toString()).join(', ') : ''}`;
    case 'Write': return `Write ${req.nodesToWrite?.length ?? 0} node(s)${req.nodesToWrite?.length ? ': ' + req.nodesToWrite.slice(0, 3).map(x => x.nodeId.toString()).join(', ') : ''}`;
    case 'Call': return 'Call ' + (req.methodsToCall || []).map(m => m.methodId.toString()).join(', ');
    case 'Browse': return `Browse ${req.nodesToBrowse?.length ?? 0} node(s)`;
    case 'CreateMonitoredItems': return `CreateMonitoredItems ${req.itemsToCreate?.length ?? 0}`;
    default: return n;
  }
}
