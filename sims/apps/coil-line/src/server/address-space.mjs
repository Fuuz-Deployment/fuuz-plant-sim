/*
 * address-space.mjs — the plant as OPC UA nodes, node for node as plant-sim built it
 * (sim/src/opcua.mjs, contracts/namespace.md), with values served from the core.
 *
 *   ns=1      urn:plant-sim (the server's applicationUri)
 *   node ids  ns=1;s=<path from the enterprise>; browse names are the equipment codes
 *   folders   FolderType per hierarchy level; WorkUnits / modules are BaseObjectType with the
 *             archetype name as description; Status/, Events/, PLC/Facts/, PLC/Cmd/ sub-folders
 *   variables AnalogItemType (EngineeringUnits, EURange) for numeric PROCESS / SETPOINT / COUNTER
 *             signals, BaseDataVariableType otherwise; Events/Ring and PLC/Facts/Ring are JSON strings
 *   writes    PLC/Cmd/Request (String) → the machine's command mailbox; PLC/Cmd/MesWatchdog (UInt32)
 *
 * An engine tag gets a node only while its core tag exists (deleting the tag in the UI removes the
 * node). Core tags that are not engine tags (added in the UI) get a plain variable at their
 * address.path (a full path from the enterprise; FolderType for missing segments).
 */
import * as opcua from 'node-opcua';
import { nodeKind, uaDescription, hiDefault } from '../tags.mjs';

const { Variant, DataType, DataValue, StatusCodes, makeEUInformation } = opcua;

/* engine quality codes (src/engine/util.mjs Q) → StatusCode, as plant-sim mapped them */
const STATUS = new Map([
  [0x00000000, StatusCodes.Good], [0x40000000, StatusCodes.Uncertain], [0x40900000, StatusCodes.UncertainLastUsableValue],
  [0x808A0000, StatusCodes.BadNotConnected], [0x803C0000, StatusCodes.BadOutOfRange]
]);
const statusOf = q => STATUS.get(q >>> 0) || StatusCodes.Good;
const CORE_QUALITY = { uncertain: StatusCodes.Uncertain, bad: StatusCodes.Bad };
const DT = { Double: DataType.Double, Int32: DataType.Int32, UInt32: DataType.UInt32, Boolean: DataType.Boolean, String: DataType.String };
/* core data types → UA (for core tags that are not engine tags) */
const CORE_UA = {
  bool: ['Boolean', DataType.Boolean], int8: ['SByte', DataType.SByte], int16: ['Int16', DataType.Int16], int32: ['Int32', DataType.Int32],
  uint8: ['Byte', DataType.Byte], uint16: ['UInt16', DataType.UInt16], uint32: ['UInt32', DataType.UInt32],
  float32: ['Float', DataType.Float], float64: ['Double', DataType.Double], string: ['String', DataType.String], datetime: ['DateTime', DataType.DateTime],
  int64: ['Double', DataType.Double], uint64: ['Double', DataType.Double]
};

export function coerceUa(dataType, v) {
  switch (dataType) {
    case 'Double': case 'Float': return typeof v === 'number' ? v : Number(v) || 0;
    case 'Int32': { const n = Math.round(Number(v) || 0); return Math.max(-2147483648, Math.min(2147483647, n)); }
    case 'UInt32': { const n = Math.round(Number(v) || 0); return n < 0 ? 0 : (n > 4294967295 ? 4294967295 : n); }
    case 'Int16': case 'SByte': case 'Byte': case 'UInt16': return Math.round(Number(v) || 0);
    case 'Boolean': return !!v;
    case 'DateTime': return new Date(v);
    default: return v === undefined || v === null ? '' : String(v);
  }
}

export class PlantAddressSpace {
  constructor(sim, bridge, addressSpace, { onWrite } = {}) {
    this.sim = sim;
    this.bridge = bridge;
    this.as = addressSpace;
    this.ns = addressSpace.getOwnNamespace();
    this.onWrite = onWrite;
    this.root = null;
    this.engine = null;
    this.byPath = new Map();     /* folder / object path → node */
    this.vars = new Map();       /* variable path → { node, engine: bool } */
    this.created = [];
    this.nodeCount = 0;
  }

  /* delete every node this builder made, children first */
  clear() {
    for (const n of this.created.reverse()) { try { this.ns.deleteNode(n); } catch { /* already gone with its parent */ } }
    this.created = [];
    this.root = null; this.engine = null;
    this.byPath.clear(); this.vars.clear();
    this.nodeCount = 0;
  }

  track(node) { this.created.push(node); return node; }

  folder(parent, o) { return this.track(this.ns.addObject({ ...o, typeDefinition: 'FolderType', organizedBy: parent })); }

  /* the engine's plant (sim/src/opcua.mjs build(), unchanged in structure) */
  build(engine) {
    this.clear();
    if (!engine) { return 0; }
    const plant = engine.plant;
    const ent = this.folder(this.as.rootFolder.objects, { browseName: plant.enterprise.code, nodeId: 's=' + plant.enterprise.code, description: 'Enterprise ' + plant.enterprise.code });
    this.root = ent;
    this.engine = engine;
    const sitePath = plant.enterprise.code + '/' + plant.site.code;
    const site = this.folder(ent, { browseName: plant.site.code, nodeId: 's=' + sitePath, description: 'Site ' + plant.site.code });
    this.nodeCount = 2;
    this.byPath.set(plant.enterprise.code, ent);
    this.byPath.set(sitePath, site);
    const objs = new Map();
    for (const m of plant.machines) { objs.set(m.path, m.archetypeName); for (const mod of m.modules) { objs.set(mod.path, mod.archetypeName); } }
    for (const n of plant.nodes) {
      const parent = this.byPath.get(n.pathParts.slice(0, -1).join('/'));
      const node = objs.has(n.path)
        ? this.track(this.ns.addObject({ organizedBy: parent, browseName: n.code, nodeId: 's=' + n.path, description: objs.get(n.path) }))
        : this.folder(parent, { browseName: n.code, nodeId: 's=' + n.path, description: n.level + ' ' + n.name });
      this.byPath.set(n.path, node);
      this.nodeCount++;
    }
    for (let i = 0; i < engine.tags.length; i++) { this.addEngineTag(i); }
    for (const t of this.sim.tags()) { if (!this.vars.has(this.pathOf(t))) { this.addExtra(t); } }
    return this.nodeCount;
  }

  pathOf(t) { return t.address?.path || (this.engine ? this.engine.plant.enterprise.code + '/' + this.engine.plant.site.code + '/Tags/' + t.id : 'Tags/' + t.id); }

  /* sub-folders inside a WorkUnit / module (Status/, PLC/Facts/ …) */
  folderFor(ownerPath, rel) {
    let p = ownerPath, node = this.byPath.get(ownerPath);
    for (const part of rel.split('/').slice(0, -1)) {
      const np = p + '/' + part;
      if (!this.byPath.has(np)) { this.byPath.set(np, this.folder(node, { browseName: part, nodeId: 's=' + np })); this.nodeCount++; }
      p = np; node = this.byPath.get(np);
    }
    return node;
  }

  /* value of a node: from the core, with the engine's StatusCode and sim-time stamp unless a core fault applies */
  dataValue(path, uaTypeName, uaType) {
    const now = new Date();
    if (this.sim.link().error) { return new DataValue({ statusCode: StatusCodes.BadCommunicationError, serverTimestamp: now, sourceTimestamp: now }); }
    const id = this.bridge.idByPath.get(path);
    const cur = id ? this.sim.get(id) : null;
    if (!cur) { return new DataValue({ statusCode: StatusCodes.BadNodeIdUnknown, serverTimestamp: now }); }
    const i = this.bridge.engineIndex(id);
    const coreFault = cur.quality !== 'good' || this.sim.faults.forTarget(id).length > 0;
    return new DataValue({
      value: new Variant({ dataType: uaType, value: coerceUa(uaTypeName, cur.value) }),
      statusCode: cur.quality !== 'good' ? CORE_QUALITY[cur.quality] : (i >= 0 ? statusOf(this.bridge.engineQuality(i)) : StatusCodes.Good),
      sourceTimestamp: new Date(coreFault || i < 0 ? cur.ts : this.bridge.engineTs(i)),
      serverTimestamp: now
    });
  }

  addEngineTag(i) {
    const engine = this.engine;
    const tag = engine.tags[i];
    const id = this.bridge.idByPath.get(tag.path);
    if (!id || this.vars.has(tag.path)) { return null; }
    const core = this.sim.tag(id);
    const ownerPath = tag.path.slice(0, tag.path.length - tag.signal.length - 1);   /* WorkUnit or module path */
    const parent = this.folderFor(ownerPath, tag.signal);
    const browseName = tag.signal.split('/').pop();
    const dt = DT[tag.dataType] ?? DataType.String;
    const path = tag.path;
    const kind = nodeKind(tag);
    const opts = { componentOf: parent, browseName, nodeId: 's=' + tag.path, dataType: tag.dataType, minimumSamplingInterval: 100 };
    const get = () => this.dataValue(path, tag.dataType, dt);
    let node;
    if (kind === 'events' || kind === 'facts') {
      node = this.ns.addVariable({ ...opts, description: uaDescription(tag), value: { timestamped_get: get } });
    } else if (kind === 'watchdog' || kind === 'request') {
      opts.accessLevel = 'CurrentRead | CurrentWrite';
      opts.userAccessLevel = 'CurrentRead | CurrentWrite';
      node = this.ns.addVariable({
        ...opts,
        description: uaDescription(tag),
        value: {
          timestamped_get: get,
          set: variant => this.write(path, variant, kind === 'request' ? 'String' : 'UInt32')
        }
      });
    } else if (kind === 'analog') {
      const lo = core?.range?.min ?? (typeof tag.lo === 'number' ? tag.lo : 0);
      const hi = core?.range?.max ?? (typeof tag.hi === 'number' ? tag.hi : hiDefault(tag));
      const unit = core ? core.unit : tag.unit;
      node = this.ns.addAnalogDataItem({
        ...opts,
        description: uaDescription(tag),
        engineeringUnits: makeEUInformation(unit || 'unitless', unit || '', unit || 'unitless'),
        engineeringUnitsRange: { low: lo, high: hi },
        value: { timestamped_get: get }
      });
    } else {
      node = this.ns.addVariable({ ...opts, description: uaDescription(tag), value: { timestamped_get: get } });
    }
    this.track(node);
    this.vars.set(path, { node, engine: true });
    this.nodeCount++;
    return node;
  }

  write(path, variant, expected) {
    const id = this.bridge.idByPath.get(path);
    if (!id) { return StatusCodes.BadNodeIdUnknown; }
    const uaName = DataType[variant.dataType];
    if (expected === 'String' && variant.dataType !== DataType.String) { this.onWrite?.(path, 'BadTypeMismatch'); return StatusCodes.BadTypeMismatch; }
    const r = this.bridge.clientWrite(id, variant.value, uaName);
    this.onWrite?.(path, r.status, r.error);
    return StatusCodes[r.status] ?? StatusCodes.BadInternalError;
  }

  /* a core tag that is not an engine tag */
  addExtra(t) {
    const path = this.pathOf(t);
    if (this.vars.has(path)) { return null; }
    const parts = path.split('/').filter(Boolean);
    let parent = this.as.rootFolder.objects, p = '';
    for (const part of parts.slice(0, -1)) {
      p = p ? p + '/' + part : part;
      if (!this.byPath.has(p)) { this.byPath.set(p, this.folder(parent, { browseName: part, nodeId: 's=' + p })); }
      parent = this.byPath.get(p);
    }
    const [name, uaType] = CORE_UA[t.dataType] || CORE_UA.string;
    const access = t.writable ? 'CurrentRead | CurrentWrite' : 'CurrentRead';
    const node = this.ns.addVariable({
      componentOf: parent, browseName: parts[parts.length - 1], nodeId: 's=' + path, dataType: name, description: t.description || t.name,
      minimumSamplingInterval: 100, accessLevel: access, userAccessLevel: access,
      value: {
        timestamped_get: () => this.dataValue(path, name, uaType),
        set: t.writable ? variant => this.write(path, variant, null) : undefined
      }
    });
    this.track(node);
    this.vars.set(path, { node, engine: false });
    return node;
  }

  remove(path) {
    const v = this.vars.get(path);
    if (!v) { return; }
    this.vars.delete(path);
    this.created = this.created.filter(n => n !== v.node);
    try { this.ns.deleteNode(v.node); } catch { /* gone */ }
  }

  /* bring the nodes in line with the core tag list (same plant) */
  sync() {
    if (!this.engine) { return; }
    const want = new Set(this.sim.tags().map(t => this.pathOf(t)));
    for (const p of [...this.vars.keys()]) { if (!want.has(p)) { this.remove(p); } }
    for (let i = 0; i < this.engine.tags.length; i++) { this.addEngineTag(i); }
    for (const t of this.sim.tags()) { if (!this.vars.has(this.pathOf(t))) { this.addExtra(t); } }
  }

  /* one core tag added / edited / removed */
  structure(e) {
    if (!this.engine) { return; }
    if (e.op === 'remove') { this.remove(this.pathOf(e.tag)); return; }
    if (e.op === 'update') {
      if (e.prev) { this.remove(this.pathOf(e.prev)); }
      this.remove(this.pathOf(e.tag));
    }
    const p = this.pathOf(e.tag);
    const i = this.engine.tags.findIndex(t => t.path === p);
    if (i >= 0) { this.addEngineTag(i); } else { this.addExtra(e.tag); }
  }
}
