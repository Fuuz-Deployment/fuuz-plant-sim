/*
 * opcua.mjs — the MES's OPC UA face.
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
import path from 'node:path';
import * as opcua from 'node-opcua';
import { STATE, SUBSTATE, RS, rsText } from './mes.mjs';

const { OPCUAServer, OPCUACertificateManager, nodesets, Variant, DataType, DataValue, StatusCodes, makeEUInformation, SecurityPolicy, MessageSecurityMode, ServiceFault, coerceLocalizedText } = opcua;

export const JC_URI = 'http://opcfoundation.org/UA/ISA95-JOBCONTROL_V2/';
export const MJ_URI = 'http://opcfoundation.org/UA/Machinery/Jobs/';

/* Fuuz gateway: one session per data point (sim/src/opcua.mjs, README "Gateway sizing") */
export const OPCUA_LIMITS = Object.freeze({ maxSessions: 2000, maxConnectionsPerEndpoint: 1000, maxSubscriptionsPerSession: 1000, maxSubscriptions: 20000 });

const METHODS = ['Store', 'StoreAndStart', 'Start', 'Update', 'Stop', 'Cancel', 'Clear', 'Pause', 'Resume', 'Abort', 'RevokeStart'];
const DT = {
  bool: DataType.Boolean, int8: DataType.SByte, int16: DataType.Int16, int32: DataType.Int32, int64: DataType.Int64,
  uint8: DataType.Byte, uint16: DataType.UInt16, uint32: DataType.UInt32, uint64: DataType.UInt64,
  float32: DataType.Float, float64: DataType.Double, string: DataType.String, datetime: DataType.DateTime
};
const QUALITY = { good: StatusCodes.Good, uncertain: StatusCodes.Uncertain, bad: StatusCodes.Bad };
const u64 = n => { const v = Math.max(0, Math.floor(+n || 0)); return [Math.floor(v / 4294967296), v % 4294967296]; };
const fromU64 = v => (Array.isArray(v) ? v[0] * 4294967296 + v[1] : +v);
const i64 = n => { const v = Math.trunc(+n || 0); const hi = Math.floor(v / 4294967296); return [hi, v - hi * 4294967296]; };
const lt = text => coerceLocalizedText({ text: String(text ?? ''), locale: 'en' });

function toOpcua(tag, v) {
  const one = x => {
    switch (tag.dataType) {
      case 'datetime': return new Date(x || 0);
      case 'uint64': return u64(x);
      case 'int64': return i64(x);
      default: return x;
    }
  };
  return Array.isArray(v) ? v.map(one) : one(v);
}
function fromOpcua(tag, v) {
  const one = x => {
    if (x instanceof Date) { return x.getTime(); }
    if (tag.dataType === 'uint64' || tag.dataType === 'int64') { return fromU64(x); }
    return x;
  };
  return Array.isArray(v) || ArrayBuffer.isView(v) ? Array.from(v, one) : one(v);
}

export class MesServer {
  /*
   * opts = { port, altHosts: [], advertisedUrls: ['opc.tcp://host:port'], applicationUri, pkiDir }
   */
  constructor(sim, mes, opts) {
    this.sim = sim;
    this.mes = mes;
    this.opts = opts;
    this.server = null;
    this.nodes = new Map();        /* tagId -> UAVariable */
    this.folders = new Map();      /* path -> folder node */
    this.channels = new Map();     /* channelId -> client handle */
    this.starting = null;
    this.suspended = false;
    this._jobListCache = null;
  }

  dbOffline() { return this.sim.alarms.list().some(a => a.kind === 'catalog' && a.id === 'DB_OFFLINE' && a.active); }

  get endpointUrl() { return this.server ? this.server.getEndpointUrl() : null; }
  get port() { return this.opts.port; }

  /* ── lifecycle ───────────────────────────────────────────────────────────────────────── */

  async start() {
    if (this.server) { return; }
    if (this.starting) { return this.starting; }
    this.starting = this._start().finally(() => { this.starting = null; });
    return this.starting;
  }

  async _start() {
    const s = this.sim.cfg.settings || {};
    const d = this.sim.cfg.device;
    const id = d.identity || {};
    const secure = s.security === 'all';
    fs.mkdirSync(this.opts.pkiDir, { recursive: true });
    const certificateManager = new OPCUACertificateManager({ rootFolder: this.opts.pkiDir, automaticallyAcceptUnknownCertificate: true });
    const userManager = s.username ? { isValidUser: (u, p) => u === s.username && p === (s.password ?? '') } : undefined;
    const server = new OPCUAServer({
      port: this.opts.port,
      resourcePath: s.resourcePath || '/UA/MES',
      alternateHostname: this.opts.altHosts,
      /* extra endpoint URLs (e.g. opc.tcp://localhost:4842 when a forwarded port 4842 reaches 4840) */
      advertisedEndpoints: (this.opts.advertisedUrls || []).map(u => u.replace(/\/+$/, '') + (s.resourcePath || '/UA/MES')),
      nodeset_filename: [nodesets.standard, nodesets.isa95JobControl, nodesets.machineryJobs],
      serverCertificateManager: certificateManager,
      allowAnonymous: s.allowAnonymous !== false,
      userManager,
      securityPolicies: secure ? [SecurityPolicy.None, SecurityPolicy.Basic256Sha256] : [SecurityPolicy.None],
      securityModes: secure ? [MessageSecurityMode.None, MessageSecurityMode.Sign, MessageSecurityMode.SignAndEncrypt] : [MessageSecurityMode.None],
      serverInfo: { applicationUri: this.opts.applicationUri, productUri: id.productUri || 'urn:plant-sims:mes', applicationName: { text: d.name, locale: 'en' } },
      buildInfo: {
        productName: id.productName || 'MES', productUri: id.productUri || 'urn:plant-sims:mes', manufacturerName: id.manufacturer || 'plant-sims',
        softwareVersion: id.softwareVersion || '1.0.0', buildNumber: id.buildNumber || '1', buildDate: new Date('2026-01-01T00:00:00Z')
      },
      maxConnectionsPerEndpoint: OPCUA_LIMITS.maxConnectionsPerEndpoint,
      serverCapabilities: { maxSessions: OPCUA_LIMITS.maxSessions, maxSubscriptionsPerSession: OPCUA_LIMITS.maxSubscriptionsPerSession, maxSubscriptions: OPCUA_LIMITS.maxSubscriptions }
    });
    await server.initialize();
    const as = server.engine.addressSpace;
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
    await server.start();
    this.suspended = false;
    this._applyLink(this.sim.link());
    this.sim.log.add({ dir: 'info', summary: 'OPC UA server listening on ' + this.endpointUrl });
  }

  async stop() {
    const s = this.server;
    if (!s) { return; }
    this.server = null;
    for (const c of this.channels.values()) { c.close(); }
    this.channels.clear();
    await s.shutdown(0);
  }

  async restart(why) {
    this.sim.log.add({ dir: 'info', summary: 'OPC UA server restarting: ' + why });
    await this.stop();
    if (this.sim.link().powered) { await this.start(); }
  }

  /* ── faults and clients ──────────────────────────────────────────────────────────────── */

  _hookRequests() {
    const server = this.server;
    const orig = server.on_request.bind(server);
    server.on_request = (message, channel) => {
      const name = message.request.schema.name;
      const client = this.channels.get(channel.channelId);
      client?.request();
      if (this.sim.log.on && name !== 'PublishRequest') { this.sim.log.add({ dir: 'in', client: client?.id, summary: describe(message.request) }); }
      const l = this.sim.link();
      if (!l.up) { channel.abruptlyInterrupt?.(); return; }
      const go = () => {
        if (!this.server) { return; }
        if (l.error && /^(Read|Write|Call|Browse|BrowseNext|TranslateBrowsePathsToNodeIds)Request$/.test(name)) {
          client?.error('injected protocol error on ' + name);
          if (this.sim.log.on) { this.sim.log.add({ dir: 'error', client: client?.id, summary: name + ' → ServiceFault BadInternalError (injected)' }); }
          channel.send_response('MSG', new ServiceFault({ responseHeader: { serviceResult: StatusCodes.BadInternalError } }), message);
          return;
        }
        orig(message, channel);
      };
      if (l.latencyMs > 0 && name !== 'PublishRequest') { setTimeout(go, l.latencyMs); } else { go(); }
    };
    server.on('newChannel', (channel) => {
      const c = this.sim.clients.add({ protocol: 'OPC UA', remote: `${channel.remoteAddress || '?'}:${channel.remotePort || ''}`, info: { securityMode: MessageSecurityMode[channel.securityMode] || String(channel.securityMode ?? '') }, kick: () => channel.abruptlyInterrupt?.() });
      this.channels.set(channel.channelId, c);
    });
    server.on('closeChannel', (channel) => { const c = this.channels.get(channel.channelId); if (c) { c.close(); this.channels.delete(channel.channelId); } });
    server.on('session_activated', (session) => {
      const c = this.channels.get(session.channel?.channelId);
      c?.update({ info: { session: session.sessionName || String(session.nodeId), user: session.userIdentityToken?.userName || 'anonymous' } });
    });
  }

  /* React to a link change (called on 'link' and after start). */
  async _applyLink(l) {
    if (!l.powered) { await this.stop(); this.sim.log.add({ dir: 'info', summary: 'power off: OPC UA port closed' }); return; }
    if (!this.server) { await this.start(); return; }
    const eps = this.server.endpoints || [];
    if (!l.up) { for (const ep of eps) { ep.abruptlyInterruptChannels?.(); } }
    if (!l.accept && !this.suspended) {
      this.suspended = true;
      await Promise.all(eps.map(ep => new Promise(r => ep.suspendConnection(() => r()))));
    } else if (l.accept && this.suspended) {
      this.suspended = false;
      await Promise.all(eps.map(ep => new Promise(r => ep.restoreConnection(() => r()))));
    }
  }

  onLink(l) { this._applyLink(l).catch(e => this.sim.log.add({ dir: 'error', summary: 'link change failed: ' + e.message })); }

  /* Live device edits: rename / identity → ApplicationName and BuildInfo. */
  onDevice(changed) {
    if (!this.server) { return; }
    const d = this.sim.cfg.device;
    if (changed.includes('identity') || changed.includes('*')) { this.restart('identity changed').catch(e => this.sim.log.add({ dir: 'error', summary: e.message })); return; }
    if (changed.includes('name')) {
      this.server.serverInfo.applicationName = lt(d.name);
      for (const ep of this.server.endpoints || []) { for (const e of ep.endpointDescriptions?.() || []) { e.server.applicationName = lt(d.name); } }
    }
  }

  /* ── core tags → Objects/MES/… ───────────────────────────────────────────────────────── */

  _folder(p) {
    if (!p) { return this.as.rootFolder.objects; }
    if (this.folders.has(p)) { return this.folders.get(p); }
    const parts = p.split('/');
    const parent = this._folder(parts.slice(0, -1).join('/'));
    const f = this.ns.addObject({ browseName: parts[parts.length - 1], nodeId: 's=' + p, typeDefinition: 'FolderType', organizedBy: parent });
    this.folders.set(p, f);
    return f;
  }

  _buildTags() { for (const t of this.sim.tags()) { this._addTag(t); } }

  _addTag(t) {
    const p = t.address?.path;
    if (!p || this.nodes.has(t.id)) { return; }
    if (this.as.findNode(`ns=1;s=${p}`)) { this.sim.log.add({ dir: 'error', summary: `tag ${t.id}: node ${p} already exists; skipped` }); return; }
    const parts = p.split('/');
    const parent = this._folder(parts.slice(0, -1).join('/'));
    const sim = this.sim;
    const dt = DT[t.dataType] ?? DataType.String;
    const opts = {
      componentOf: parent, browseName: parts[parts.length - 1], nodeId: 's=' + p, dataType: dt, minimumSamplingInterval: 100,
      valueRank: t.arrayLength ? 1 : -1, arrayDimensions: t.arrayLength ? [t.arrayLength] : null,
      description: t.description || t.name,
      accessLevel: t.writable ? 'CurrentRead | CurrentWrite' : 'CurrentRead',
      userAccessLevel: t.writable ? 'CurrentRead | CurrentWrite' : 'CurrentRead',
      value: {
        timestamped_get: () => {
          const v = sim.get(t.id);
          const tag = v?.tag || t;
          if (!v) { return new DataValue({ statusCode: StatusCodes.BadNodeIdUnknown }); }
          if (this.dbOffline() && tag.address?.dbBacked !== false) { return new DataValue({ statusCode: StatusCodes.BadResourceUnavailable, serverTimestamp: new Date() }); }
          return new DataValue({ value: new Variant({ dataType: DT[tag.dataType] ?? DataType.String, arrayType: tag.arrayLength ? opcua.VariantArrayType.Array : opcua.VariantArrayType.Scalar, value: toOpcua(tag, v.value) }), statusCode: QUALITY[v.quality] ?? StatusCodes.Good, sourceTimestamp: new Date(v.ts), serverTimestamp: new Date() });
        },
        timestamped_set: async (dataValue) => {
          const tag = sim.tag(t.id);
          if (!tag) { return StatusCodes.BadNodeIdUnknown; }
          try { sim.write(t.id, fromOpcua(tag, dataValue.value.value), 'client'); return StatusCodes.Good; } catch (e) { return e.status === 403 ? StatusCodes.BadNotWritable : StatusCodes.BadInvalidArgument; }
        }
      }
    };
    const numeric = ['int8', 'int16', 'int32', 'int64', 'uint8', 'uint16', 'uint32', 'uint64', 'float32', 'float64'].includes(t.dataType);
    let node;
    if (numeric && !t.arrayLength && (t.unit || t.range)) {
      node = this.ns.addAnalogDataItem({ ...opts, engineeringUnits: makeEUInformation(t.unit || 'unitless', t.unit || '', t.unit || 'unitless'), engineeringUnitsRange: { low: t.range?.min ?? 0, high: t.range?.max ?? 1e9 } });
    } else {
      node = this.ns.addVariable(opts);
    }
    this.nodes.set(t.id, node);
  }

  _removeTag(id) {
    const n = this.nodes.get(id);
    if (!n) { return; }
    try { this.as.deleteNode(n); } catch (e) { this.sim.log.add({ dir: 'error', summary: 'delete node failed: ' + e.message }); }
    this.nodes.delete(id);
  }

  /* 'structure' events: tags added / changed / removed while clients are connected */
  onStructure(e) {
    if (!this.server) { return; }
    if (e.op === 'reload') { this.restart('config reloaded').catch(err => this.sim.log.add({ dir: 'error', summary: err.message })); return; }
    if (e.op === 'add') { this._addTag(e.tag); }
    if (e.op === 'remove') { this._removeTag(e.tag.id); }
    if (e.op === 'update') { this._removeTag(e.tag.id); this._addTag(e.tag); }
  }

  /* ── Job Management ──────────────────────────────────────────────────────────────────── */

  _dt(name) { return this.as.findDataType(name, this.jc); }
  _eo(name, fields) { return this.as.constructExtensionObject(this._dt(name), fields); }

  _stateEO(job) {
    const st = this.mes.stateOf(job);
    const out = [this._eo('ISA95StateDataType', { browsePath: { elements: [] }, stateText: lt(st.state), stateNumber: st.number })];
    if (st.sub) {
      out.push(this._eo('ISA95StateDataType', {
        browsePath: { elements: [{ referenceTypeId: opcua.resolveNodeId('HasComponent'), isInverse: false, includeSubtypes: true, targetName: { namespaceIndex: this.jc, name: st.state } }] },
        stateText: lt(st.sub), stateNumber: st.subNumber
      }));
    }
    return out;
  }

  _jobOrderEO(job) {
    const eu = u => makeEUInformation(u || 'ea', u || 'ea', u || 'each');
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

  _jobResponseEO(job) {
    const eu = u => makeEUInformation(u || 'ea', u || 'ea', u || 'each');
    const P = (id, value, u) => this._eo('ISA95ParameterDataType', { ID: id, value: new Variant(typeof value === 'number' ? { dataType: DataType.Double, value } : { dataType: DataType.String, value: String(value) }), engineeringUnits: u ? eu(u) : undefined });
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

  _readJobOrder(eo) {
    if (!eo || typeof eo !== 'object') { return null; }
    const first = a => (Array.isArray(a) && a.length ? a[0] : null);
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

  _buildJobManagement() {
    const as = this.as;
    const optionals = [...METHODS.map(m => 'JobOrderControl.' + m), 'JobOrderResults.JobOrderResponseList'];
    const jm = as.findObjectType('JobManagementType', this.mj).instantiate({ browseName: 'JobManagement', nodeId: 's=JobManagement', organizedBy: as.rootFolder.objects, optionals, description: 'ISA-95 Job Control (OPC 10031-4) in the Machinery Job Management layout (OPC 40001-3)' });
    const joc = jm.getChildByName('JobOrderControl');
    const jor = jm.getChildByName('JobOrderResults');
    this.jm = jm; this.joc = joc; this.jor = jor;

    /* variables */
    const prop = (node, name) => node.getChildByName(name, this.jc) || node.getChildByName(name);
    const bindVal = (name, fn, dataType, arr = false) => {
      const v = prop(joc, name);
      if (!v) { return; }
      v.bindVariable({ get: () => new Variant({ dataType, arrayType: arr ? opcua.VariantArrayType.Array : undefined, value: fn() }) }, true);
    };
    const offlineGuard = (node, fn) => node.bindVariable({ timestamped_get: () => (this.dbOffline() ? new DataValue({ statusCode: StatusCodes.BadResourceUnavailable }) : new DataValue({ value: fn(), statusCode: StatusCodes.Good, sourceTimestamp: new Date(), serverTimestamp: new Date() })) }, true);
    bindVal('MaxDownloadableJobOrders', () => this.mes.maxJobs(), DataType.UInt16);
    bindVal('EquipmentID', () => this.mes.workCenters().map(w => w.id), DataType.String, true);
    bindVal('MaterialDefinitionID', () => this.mes.cfg.items.map(i => i.id), DataType.String, true);
    bindVal('MaterialClassID', () => [...new Set(this.mes.cfg.items.map(i => i.materialClass || 'FinishedGood'))], DataType.String, true);
    bindVal('PersonnelID', () => this.mes.cfg.operators || [], DataType.String, true);
    bindVal('PhysicalAssetID', () => this.mes.workCenters().map(w => w.id.replace(/^WC-/, 'PA-')), DataType.String, true);
    bindVal('WorkMaster', () => this.mes.cfg.items.map(i => this._eo('ISA95WorkMasterDataType', { ID: i.workMaster || 'WM-' + i.id, description: lt(i.description || i.id) })), DataType.ExtensionObject, true);
    offlineGuard(prop(joc, 'JobOrderList'), () => new Variant({ dataType: DataType.ExtensionObject, arrayType: opcua.VariantArrayType.Array, value: this.mes.list().map(j => this._eo('ISA95JobOrderAndStateDataType', { jobOrder: this._jobOrderEO(j), state: this._stateEO(j) })) }));
    const resp = prop(jor, 'JobOrderResponseList');
    if (resp) { offlineGuard(resp, () => new Variant({ dataType: DataType.ExtensionObject, arrayType: opcua.VariantArrayType.Array, value: this.mes.list().filter(j => STATE[j.state] >= 3).map(j => this._jobResponseEO(j)) })); }
    /* the receiver's own FiniteStateMachine CurrentState: the most advanced job state (Running if any job runs) */
    const cs = joc.getComponentByName('CurrentState');
    if (cs) {
      cs.bindVariable({ get: () => { const order = ['Running', 'Interrupted', 'AllowedToStart', 'NotAllowedToStart', 'Ended', 'Aborted']; const set = new Set(this.mes.list().map(j => j.state)); const s = order.find(x => set.has(x)) || 'NotAllowedToStart'; return new Variant({ dataType: DataType.LocalizedText, value: lt(s) }); } }, true);
      const idp = cs.getPropertyByName('Id');
      const stateNode = joc.getChildByName('NotAllowedToStart', this.jc);
      idp?.bindVariable({ get: () => { const order = ['Running', 'Interrupted', 'AllowedToStart', 'NotAllowedToStart', 'Ended', 'Aborted']; const set = new Set(this.mes.list().map(j => j.state)); const s = order.find(x => set.has(x)) || 'NotAllowedToStart'; const n = joc.getChildByName(s, this.jc) || stateNode; return new Variant({ dataType: DataType.NodeId, value: n ? n.nodeId : opcua.NodeId.nullNodeId }); } }, true);
    }

    /* methods */
    const rsOut = (rs) => ({ dataType: DataType.UInt64, arrayType: opcua.VariantArrayType.Scalar, value: u64(rs) });
    const delay = async () => { const ms = +(this.sim.cfg.settings?.methodDelayMs || 0); if (ms > 0) { await new Promise(r => setTimeout(r, ms)); } };
    const after = (method, args, r) => {
      if (this.sim.log.on) { this.sim.log.add({ dir: r.rs === RS.OK ? 'out' : 'error', summary: `${method}(${args}) → ReturnStatus ${r.rs} ${r.text}` }); }
      this.onMesChange?.();
    };
    const commentOf = a => (Array.isArray(a) ? a.map(x => x?.text).filter(Boolean).join(' ') : '');
    const withJobOrder = (method, fn) => async ([jo, comment]) => {
      await delay();
      const j = this._readJobOrder(jo.value);
      const r = !j ? { rs: RS.INVALID_REQUEST, text: rsText(RS.INVALID_REQUEST) } : fn(j, commentOf(comment.value));
      after(method, j?.jobOrderID ?? '?', r);
      return { statusCode: StatusCodes.Good, outputArguments: [rsOut(r.rs)] };
    };
    const withId = (method, fn) => async ([id, comment]) => {
      await delay();
      const r = fn(String(id.value ?? ''), commentOf(comment?.value));
      after(method, id.value, r);
      return { statusCode: StatusCodes.Good, outputArguments: [rsOut(r.rs)] };
    };
    const impl = {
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
      node.bindMethod(async (inputArguments, _context) => {
        if (this.dbOffline()) { return { statusCode: StatusCodes.Good, outputArguments: [rsOut(RS.UNABLE_TO_ACCEPT + RS.DATABASE_OFFLINE)] }; }
        return impl[m](inputArguments);
      });
    }
    const byId = jor.getMethodByName('RequestJobResponseByJobOrderID', this.jc);
    byId.bindMethod(async ([id], _context) => {
      await delay();
      const job = this.mes.get(String(id.value ?? ''));
      const rs = this.dbOffline() ? RS.UNABLE_TO_ACCEPT + RS.DATABASE_OFFLINE : (job ? RS.OK : RS.UNKNOWN_ID);
      const eo = job && rs === RS.OK ? this._jobResponseEO(job) : this._eo('ISA95JobResponseDataType', { jobResponseID: '', jobOrderID: String(id.value ?? ''), jobState: [] });
      return { statusCode: StatusCodes.Good, outputArguments: [{ dataType: DataType.ExtensionObject, value: eo }, rsOut(rs)] };
    });
    const byState = jor.getMethodByName('RequestJobResponseByJobOrderState', this.jc);
    byState.bindMethod(async ([states], _context) => {
      await delay();
      if (this.dbOffline()) { return { statusCode: StatusCodes.Good, outputArguments: [{ dataType: DataType.ExtensionObject, arrayType: opcua.VariantArrayType.Array, value: [] }, rsOut(RS.UNABLE_TO_ACCEPT + RS.DATABASE_OFFLINE)] }; }
      const list = Array.isArray(states.value) ? states.value : [];
      const nums = list.map(s => s?.stateNumber).filter(n => Number.isFinite(n));
      if (!nums.length) { return { statusCode: StatusCodes.Good, outputArguments: [{ dataType: DataType.ExtensionObject, arrayType: opcua.VariantArrayType.Array, value: [] }, rsOut(RS.INVALID_REQUEST)] }; }
      return { statusCode: StatusCodes.Good, outputArguments: [{ dataType: DataType.ExtensionObject, arrayType: opcua.VariantArrayType.Array, value: this.mes.byStates(nums).map(j => this._jobResponseEO(j)) }, rsOut(RS.OK)] };
    });

    /* events: a concrete subtype of the abstract ISA95JobOrderStatusEventType, notified up to Server */
    const base = as.findEventType('ISA95JobOrderStatusEventType', this.jc);
    this.eventType = this.ns.addEventType({ browseName: 'MesJobOrderStatusEventType', subtypeOf: base, isAbstract: false });
    const serverObj = as.rootFolder.objects.server;
    jm.setEventNotifier(1);
    jor.setEventNotifier(1);
    serverObj.addReference({ referenceType: 'HasNotifier', nodeId: jm });
    jm.addReference({ referenceType: 'HasNotifier', nodeId: jor });
  }

  /* Raise a job order status event (from the MES engine's 'state' callback). */
  raiseJobEvent(job, why) {
    if (!this.server || !this.jor) { return; }
    try {
      const st = this.mes.stateOf(job);
      this.jor.raiseEvent(this.eventType, {
        message: { dataType: DataType.LocalizedText, value: lt(`${job.id} ${st.state}${st.sub ? '.' + st.sub : ''}${why ? ' (' + why + ')' : ''}`) },
        severity: { dataType: DataType.UInt16, value: st.state === 'Aborted' ? 600 : 200 },
        sourceName: { dataType: DataType.String, value: 'JobOrderControl' },
        jobOrder: { dataType: DataType.ExtensionObject, value: this._jobOrderEO(job) },
        jobState: { dataType: DataType.ExtensionObject, arrayType: opcua.VariantArrayType.Array, value: this._stateEO(job) },
        jobResponse: { dataType: DataType.ExtensionObject, value: this._jobResponseEO(job) }
      });
    } catch (e) {
      this.sim.log.add({ dir: 'error', summary: 'raise event failed: ' + e.message });
    }
  }
}

function describe(req) {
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
