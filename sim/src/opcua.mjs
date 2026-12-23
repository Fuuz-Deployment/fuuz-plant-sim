/*
 * opcua.mjs — the OPC UA face of the plant (contracts/namespace.md).
 *
 *   endpoint  opc.tcp://<host>:4850/UA/PlantSim, None/None, anonymous, alternate hostnames
 *   ns=1      urn:plant-sim (the server's applicationUri, so it is namespace index 1)
 *   node ids  ns=1;s=<path from the enterprise>, browse path = the app's Equipment codes
 *   folders   FolderType per hierarchy level; WorkUnits/modules are BaseObjectType with the archetype
 *             name as description; Status/, Events/, PLC/Facts/, PLC/Cmd/ sub-folders
 *   values    pulled on demand (timestamped_get) from the engine's flat tag store, with the OPC UA
 *             StatusCode and a sourceTimestamp in SIM time (contracts/timestamps.md)
 *   writes    PLC/Cmd/Request (String) → the machine's command mailbox; PLC/Cmd/MesWatchdog (UInt32, roofing).
 *             One validator (validateWrite) answers every client write with a typed reason.
 *
 * The address space is INCREMENTAL. build(engine) keeps a NodeId → node map: on a re-apply it re-points every
 * getter at the new engine (one shared reference, this.ref), adds new nodes, deletes only the NodeIds that
 * disappeared (and folders left empty), and updates descriptions, EngineeringUnits and EURange in place. A gateway
 * monitored item on a node that exists in both plants never notices the swap (contracts/namespace.md).
 *
 * Patterns from the ACE simulator that work against the Fuuz gateway: alternateHostname,
 * AnalogDataItem with a custom EUInformation (the literal unit string), timestamped_get with a
 * StatusCode, anonymous + SecurityPolicy.None.
 */
import * as opcua from 'node-opcua';
import { NAMESPACE_URI } from '../../contracts/lib/resolve.mjs';
import { Q } from './util.mjs';

const { OPCUAServer, Variant, DataType, DataValue, StatusCodes, makeEUInformation, SecurityPolicy, MessageSecurityMode, Range, VariantArrayType } = opcua;

const STATUS = new Map([
  [Q.Good, StatusCodes.Good], [Q.Uncertain, StatusCodes.Uncertain], [Q.UncertainLastUsableValue, StatusCodes.UncertainLastUsableValue],
  [Q.BadNotConnected, StatusCodes.BadNotConnected], [Q.BadOutOfRange, StatusCodes.BadOutOfRange]
]);
const statusOf = q => STATUS.get(q >>> 0) || StatusCodes.Good;
const DT = { Double: DataType.Double, Int32: DataType.Int32, UInt32: DataType.UInt32, Boolean: DataType.Boolean, String: DataType.String };
const ANALOG_CLASSES = new Set(['PROCESS', 'SETPOINT', 'COUNTER']);

/*
 * Server limits, sized for the Fuuz gateway's one-session-per-DeviceSubscription behaviour (see start()). The rule,
 * checked by test/unit.opcuaLimits.test.mjs: maxSessions and maxConnectionsPerEndpoint must exceed the number of
 * subscribable data points of the largest plant (all types, all sizes) plus SESSION_HEADROOM (collector, console,
 * a second gateway, test clients). Matches the PC fix of 2026-10-07 (coordinator).
 */
export const SESSION_HEADROOM = 50;
export const OPCUA_LIMITS = Object.freeze({
  maxSessions: 2000,
  maxConnectionsPerEndpoint: 1000,
  maxSubscriptionsPerSession: 1000,
  maxSubscriptions: 20000
});
const STOP_TIMEOUT_MS = 3000;

/*
 * Engine value → OPC UA value. NONFINITE marks a number the wire cannot honestly carry (NaN, ±Infinity, or a
 * non-numeric value in a numeric slot): the node then reads StatusCode BadOutOfRange with a null value
 * (OPC UA Part 4 § 7.11: when the StatusCode is Bad the value is to be ignored, and a server sets it to null).
 */
export const NONFINITE = Symbol('nonfinite');
/* null / undefined (a standard tag with nothing to report, e.g. no cut line) still reads 0, as before */
const toNum = v => (typeof v === 'number' ? v : (v === null || v === undefined || v === '' ? 0 : (typeof v === 'boolean' ? +v : Number(v))));
export function coerce(dataType, v) {
  switch (dataType) {
    case 'Double': {
      const n = toNum(v);
      return Number.isFinite(n) ? n : NONFINITE;
    }
    case 'Int32':
    case 'UInt32': {
      const n = toNum(v);
      if (!Number.isFinite(n)) { return NONFINITE; }
      const r = Math.round(n);
      return dataType === 'Int32' ? Math.max(-2147483648, Math.min(2147483647, r)) : (r < 0 ? 0 : (r > 4294967295 ? 4294967295 : r));
    }
    case 'Boolean': return !!v;
    default: return v === undefined || v === null ? '' : String(v);
  }
}

/* ───────────────────────────── client writes ───────────────────────────── */
/* reason → the StatusCode the client gets */
export const WRITE_REASONS = Object.freeze({
  'not-writable': StatusCodes.BadNotWritable,
  'out-of-range': StatusCodes.BadOutOfRange,
  'type-mismatch': StatusCodes.BadTypeMismatch,
  'unknown': StatusCodes.BadNodeIdUnknown,
  'invalid-argument': StatusCodes.BadInvalidArgument   /* right type, unusable content (a mailbox that is not a command) */
});
export const MAX_REQUEST_CHARS = 65535;
const NUMERIC_TYPES = new Set([DataType.SByte, DataType.Byte, DataType.Int16, DataType.UInt16, DataType.Int32, DataType.UInt32, DataType.Float, DataType.Double]);

/*
 * The one validator for OPC UA client writes. kind: 'mailbox' (PLC/Cmd/Request), 'watchdog' (PLC/Cmd/MesWatchdog),
 * anything else is read-only. Runs before the engine sees anything, so a refused write changes nothing.
 * → { ok: true, value } | { ok: false, reason, message }
 */
export function validateWrite(kind, variant) {
  const no = (reason, message) => ({ ok: false, reason, message });
  if (kind !== 'mailbox' && kind !== 'watchdog') { return no('not-writable', 'read-only node'); }
  if (!variant || typeof variant !== 'object') { return no('type-mismatch', 'no value'); }
  if (variant.arrayType !== undefined && variant.arrayType !== VariantArrayType.Scalar) { return no('type-mismatch', 'arrays are not accepted'); }
  const v = variant.value;
  if (kind === 'mailbox') {
    if (variant.dataType !== DataType.String || typeof v !== 'string') { return no('type-mismatch', 'PLC/Cmd/Request takes a String'); }
    if (v.length > MAX_REQUEST_CHARS) { return no('out-of-range', 'request over ' + MAX_REQUEST_CHARS + ' characters'); }
    let req;
    try { req = JSON.parse(v); } catch (e) { return no('invalid-argument', 'request is not JSON: ' + e.message); }
    if (!req || typeof req !== 'object' || Array.isArray(req)) { return no('invalid-argument', 'request must be a JSON object {seq, code, type, payload}'); }
    if (typeof req.seq !== 'number' && typeof req.seq !== 'string') { return no('invalid-argument', 'request needs a numeric seq'); }
    if (!Number.isSafeInteger(Number(req.seq)) || String(req.seq).trim() === '') { return no('invalid-argument', 'request needs a whole number seq'); }
    return { ok: true, value: v };
  }
  /* watchdog: any changing UInt32 */
  if (!NUMERIC_TYPES.has(variant.dataType) || typeof v !== 'number') { return no('type-mismatch', 'PLC/Cmd/MesWatchdog takes a number (UInt32)'); }
  if (!Number.isFinite(v)) { return no('out-of-range', 'watchdog value is not finite'); }
  if (!Number.isInteger(v) || v < 0 || v > 4294967295) { return no('out-of-range', 'watchdog value outside UInt32: ' + v); }
  return { ok: true, value: v };
}

/* Rejected-write counters, and a log that does not flood: the first rejection per node logs at once, the rest are
   summed into at most one summary line per window (10 s). */
export class WriteRejections {
  constructor(log, windowMs = 10000) {
    this.log = log; this.windowMs = windowMs;
    this.byReason = Object.fromEntries(Object.keys(WRITE_REASONS).map(k => [k, 0]));
    this.total = 0;
    this.seen = new Set();
    this.pending = 0; this.pendingBy = {};
    this.timer = null;
    this.last = null;
  }
  record(nodeId, reason, message) {
    this.byReason[reason] = (this.byReason[reason] || 0) + 1;
    this.total++;
    this.last = { nodeId, reason, message, at: new Date().toISOString() };
    if (!this.seen.has(nodeId) && this.seen.size < 10000) {
      this.seen.add(nodeId);
      this.log('[opcua] write to ' + nodeId + ' rejected (' + reason + ' → ' + WRITE_REASONS[reason].name + '): ' + message + ' (further rejections on this node go into a summary every ' + this.windowMs / 1000 + ' s)');
      return;
    }
    this.pending++;
    this.pendingBy[reason] = (this.pendingBy[reason] || 0) + 1;
    if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), this.windowMs);
      if (this.timer.unref) { this.timer.unref(); }
    }
  }
  flush() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (!this.pending) { return; }
    this.log('[opcua] ' + this.pending + ' more rejected write(s) in the last ' + this.windowMs / 1000 + ' s: ' + Object.entries(this.pendingBy).map(([k, n]) => k + ' ' + n).join(', ') + '; total ' + this.total);
    this.pending = 0; this.pendingBy = {};
  }
  close() { this.flush(); }
  snapshot() { return { total: this.total, byReason: { ...this.byReason }, nodes: this.seen.size, last: this.last }; }
}

const portError = (port, e) => {
  const msg = String(e?.message || e);
  if (e?.code === 'EADDRINUSE' || /EADDRINUSE|address already in use/i.test(msg)) {
    return Object.assign(new Error('OPC UA port ' + port + ' is already in use (EADDRINUSE): another plant-sim or OPC UA server is listening there. ' +
      'Stop it (Windows: netstat -ano | findstr :' + port + ' then taskkill /PID <pid> /F; Linux/macOS: lsof -i :' + port + '; Docker: docker ps) or set OPCUA_PORT to a free port.'), { code: 'EADDRINUSE', port });
  }
  return e instanceof Error ? e : new Error(msg);
};

export class PlantOpcua {
  constructor({ port = 4850, altHosts = ['plant-sim', 'localhost', '127.0.0.1', 'host.docker.internal'], log = console.log, stopTimeoutMs = STOP_TIMEOUT_MS } = {}) {
    this.port = port;
    this.altHosts = altHosts;
    this.log = log;
    this.stopTimeoutMs = stopTimeoutMs;
    this.server = null;
    this.ref = { engine: null };     /* the ONE reference every getter/setter reads: re-pointed by build() */
    this.nodes = new Map();          /* 's=<path>' → { node, sig, bind, meta } */
    this.lastBuild = null;
    this.writes = new WriteRejections(log);
    this._starting = null;
    this._stopping = null;
  }

  get nodeCount() { return this.nodes.size; }

  /* idempotent: a second start() while starting or started returns the same promise */
  start() {
    if (this._starting) { return this._starting; }
    this._starting = this._start().catch(e => { this._starting = null; throw e; });
    return this._starting;
  }

  async _start() {
    const server = new OPCUAServer({
      port: this.port,
      resourcePath: '/UA/PlantSim',
      alternateHostname: this.altHosts,
      allowAnonymous: true,
      securityPolicies: [SecurityPolicy.None],
      securityModes: [MessageSecurityMode.None],
      serverInfo: { applicationUri: NAMESPACE_URI, productUri: 'plant-sim', applicationName: { text: 'plant-sim', locale: 'en' } },
      buildInfo: { productName: 'plant-sim', productUri: 'plant-sim', manufacturerName: 'plant-sim', softwareVersion: '1.0.0', buildNumber: '1', buildDate: new Date(0) },
      // The Fuuz gateway's opcuaClient driver (2026.9.1.x) opens ONE OPC UA SESSION (and connection) PER
      // DeviceSubscription: its subscriptionSetup calls client.createSession for each one, and every data point is
      // its own DeviceSubscription (240 on mesIsa95 today, 346+ at size L). With 50 sessions only the first 49
      // subscriptions (all CTL01) ever connected, and RF01 / RF02 / SL01 never delivered (found 2026-10-07).
      // Limits: contracts/namespace.md § Subscriptions; test/unit.opcuaLimits.test.mjs checks them against the
      // largest plant. (node-opcua's own defaults are 10 subscriptions per session, 100 per server.) The session cap
      // is serverCapabilities.maxSessions (the old top-level maxAllowedSessionNumber is deprecated, node-opcua W21).
      maxConnectionsPerEndpoint: OPCUA_LIMITS.maxConnectionsPerEndpoint,
      serverCapabilities: { maxSessions: OPCUA_LIMITS.maxSessions, maxSubscriptionsPerSession: OPCUA_LIMITS.maxSubscriptionsPerSession, maxSubscriptions: OPCUA_LIMITS.maxSubscriptions }
    });
    try {
      await server.initialize();
      const ns = server.engine.addressSpace.getOwnNamespace();
      if (ns.index !== 1 || ns.namespaceUri !== NAMESPACE_URI) { throw new Error('own namespace is ' + ns.index + ' ' + ns.namespaceUri + ', expected 1 ' + NAMESPACE_URI); }
      await server.start();
    } catch (e) {
      try { await server.shutdown(0); } catch { /* it never fully started */ }
      throw portError(this.port, e);
    }
    this.server = server;
    this.nodes.clear();
    this.log('[opcua] listening on ' + this.endpointUrl);
  }

  get endpointUrl() { return this.server ? this.server.getEndpointUrl() : null; }

  /* ───────────────────────────── address space ───────────────────────────── */
  _deleteSubtree(key) {
    const as = this.server.engine.addressSpace;
    const keys = [...this.nodes.keys()].filter(k => k === key || k.startsWith(key + '/')).sort((a, b) => b.length - a.length);
    for (const k of keys) {
      const e = this.nodes.get(k);
      this.nodes.delete(k);
      try { as.deleteNode(e.node); } catch (err) { this.log('[opcua] delete ' + k + ' failed: ' + err.message); }
    }
    return keys.length;
  }

  /* remove every node (tests, and a failed first build) */
  clear() {
    if (!this.server) { return; }
    const roots = [...this.nodes.keys()].filter(k => !k.slice(2).includes('/'));
    for (const r of roots) { this._deleteSubtree(r); }
    this.nodes.clear();
  }

  /*
   * Sync the address space to this engine's plant. Same NodeId and same kind → the node stays (getters re-bound,
   * properties updated); new NodeId → added; NodeId gone → deleted (deepest first). A NodeId whose kind changed
   * (folder ↔ object, data type, analog ↔ plain) is replaced with its subtree. → node count
   */
  build(engine) {
    if (!this.server) { throw new Error('OPC UA server is not started'); }
    const as = this.server.engine.addressSpace;
    const ns = as.getOwnNamespace();
    const plant = engine.plant;
    const ref = this.ref;
    ref.engine = engine;
    const stats = { added: 0, kept: 0, replaced: 0, removed: 0 };
    const want = new Set();

    /* ensure(key, sig, create, update, bind): key = 's=<path>'. `bind` is copied into the entry's binding (what its
       getters read) before the node is created or kept, so node-opcua's first read already sees it. → the map entry */
    const ensure = (key, sig, create, update, bind) => {
      want.add(key);
      let e = this.nodes.get(key);
      if (e && e.sig !== sig) { this._deleteSubtree(key); e = null; stats.replaced++; stats.added--; }
      if (e && bind) { Object.assign(e.bind, bind); }
      if (!e) {
        e = { sig, bind: { ...bind }, meta: {} };
        e.node = create(e);
        this.nodes.set(key, e);
        stats.added++;
      } else { stats.kept++; }
      if (update) { update(e); }
      return e;
    };
    const describe = (e, text) => {
      if (e.meta.description === text) { return; }
      if (e.meta.description !== undefined) { try { e.node.setDescription(text); } catch { /* old node-opcua */ } }
      e.meta.description = text;
    };
    /* FolderType instances; addFolder() refuses a non-folder parent (a WorkUnit object), addObject does not */
    const folder = (parent, path, browseName, description) => ensure('s=' + path, 'folder',
      () => ns.addObject({ browseName, nodeId: 's=' + path, description, typeDefinition: 'FolderType', organizedBy: parent }),
      e => describe(e, description)).node;

    const entPath = plant.enterprise.code;
    const ent = folder(as.rootFolder.objects, entPath, plant.enterprise.code, 'Enterprise ' + plant.enterprise.code);
    const sitePath = entPath + '/' + plant.site.code;
    const site = folder(ent, sitePath, plant.site.code, 'Site ' + plant.site.code);
    const byPath = new Map([[entPath, ent], [sitePath, site]]);
    const objs = new Map();
    for (const m of plant.machines) { objs.set(m.path, m.archetypeName); for (const mod of m.modules) { objs.set(mod.path, mod.archetypeName); } }
    for (const n of plant.nodes) {
      const parent = byPath.get(n.pathParts.slice(0, -1).join('/'));
      let node;
      if (objs.has(n.path)) {
        const description = objs.get(n.path);
        node = ensure('s=' + n.path, 'object', () => ns.addObject({ organizedBy: parent, browseName: n.code, nodeId: 's=' + n.path, description }), e => describe(e, description)).node;
      } else { node = folder(parent, n.path, n.code, n.level + ' ' + n.name); }
      byPath.set(n.path, node);
    }
    /* sub-folders inside a WorkUnit/module (Status/, PLC/Facts/ …) */
    const folderFor = (ownerPath, rel) => {
      const parts = rel.split('/');
      let p = ownerPath, node = byPath.get(ownerPath);
      for (const part of parts.slice(0, -1)) {
        const np = p + '/' + part;
        if (!byPath.has(np)) { byPath.set(np, folder(node, np, part, undefined)); }
        p = np; node = byPath.get(np);
      }
      return node;
    };
    const machineByTagPath = new Map();
    for (const mc of engine.machines) {
      const s = mc.std;
      if (s.EventsRing !== undefined) { machineByTagPath.set(engine.tags[s.EventsRing].path, { m: mc, ring: 'events' }); }
      if (s.FactsRing !== undefined) { machineByTagPath.set(engine.tags[s.FactsRing].path, { m: mc, ring: 'facts' }); }
    }

    for (let i = 0; i < engine.tags.length; i++) {
      const tag = engine.tags[i];
      const key = 's=' + tag.path;
      const ownerPath = tag.path.slice(0, tag.path.length - tag.signal.length - 1);   /* WorkUnit or module path */
      const parent = folderFor(ownerPath, tag.signal);
      const browseName = tag.signal.split('/').pop();
      const dt = DT[tag.dataType] ?? DataType.String;
      const ring = machineByTagPath.get(tag.path);
      const opts = () => ({ componentOf: parent, browseName, nodeId: key, dataType: tag.dataType, minimumSamplingInterval: 100 });
      if (ring) {
        const description = ring.ring === 'events' ? 'Event ring: JSON array of the last 128 events (contracts/data-classes.md)' : 'Fact ring: JSON array of the last 64 facts (contracts/plc-interface.md)';
        ensure(key, 'ring:' + ring.ring, e => {
          const b = e.bind;
          return ns.addVariable({ ...opts(), description, value: { timestamped_get: () => {
            const mc = b.mc;
            const list = b.ring === 'events' ? mc.eventRing : mc.factRing;
            const last = list.length ? list[list.length - 1]._t : ref.engine.startMs;
            return new DataValue({ value: new Variant({ dataType: DataType.String, value: b.ring === 'events' ? mc.eventsJson() : mc.factsJson() }), statusCode: StatusCodes.Good, sourceTimestamp: new Date(last), serverTimestamp: new Date() });
          } } });
        }, e => describe(e, description), { mc: ring.m, ring: ring.ring, i });
      } else if (tag.writable && engine.watchdogTag?.has(tag.path)) {
        /* roofing: PLC/Cmd/MesWatchdog (UInt32), written by Fuuz every few seconds (contracts/roll-former-hmi.md § D6) */
        ensure(key, 'watchdog', e => {
          const b = e.bind;
          return ns.addVariable({
            ...opts(), accessLevel: 'CurrentRead | CurrentWrite', userAccessLevel: 'CurrentRead | CurrentWrite',
            description: 'Fuuz watchdog: write any changing UInt32 every few seconds; unchanged for watchdogSec = Fuuz gone',
            value: {
              get: () => { const v = coerce('UInt32', ref.engine.val[b.i]); return new Variant({ dataType: DataType.UInt32, value: v === NONFINITE ? 0 : v }); },
              set: variant => this._write(key, 'watchdog', variant, v => {
                if (!ref.engine.watchdogTag?.has(b.path)) { return { reason: 'unknown', message: 'no watchdog at ' + b.path + ' in the active plant' }; }
                const r = ref.engine.writeWatchdogByPath(b.path, v);
                return r.ok ? null : { reason: 'invalid-argument', message: r.error || 'refused' };
              })
            }
          });
        }, null, { i, path: tag.path });
      } else if (tag.writable) {
        ensure(key, 'mailbox', e => {
          const b = e.bind;
          return ns.addVariable({
            ...opts(), accessLevel: 'CurrentRead | CurrentWrite', userAccessLevel: 'CurrentRead | CurrentWrite',
            description: 'Command mailbox: write one JSON {seq, code, type, payload} (contracts/plc-interface.md)',
            value: {
              get: () => { const mc = ref.engine.requestTag.get(b.path); return new Variant({ dataType: DataType.String, value: mc ? mc.cmdRequest : '' }); },
              set: variant => this._write(key, 'mailbox', variant, v => {
                if (!ref.engine.requestTag.has(b.path)) { return { reason: 'unknown', message: 'no command mailbox at ' + b.path + ' in the active plant' }; }
                const r = ref.engine.writeRequestByPath(b.path, v);
                return r.error ? { reason: 'invalid-argument', message: r.error } : null;
              })
            }
          });
        }, null, { i, path: tag.path });
      } else {
        const numeric = tag.dataType === 'Double' || tag.dataType === 'Int32' || tag.dataType === 'UInt32';
        const analog = numeric && ANALOG_CLASSES.has(tag.class);
        const getterFor = b => () => {
          const eng = ref.engine;
          const k = b.i;
          const v = coerce(b.dataType, eng.val[k]);
          const sourceTimestamp = new Date(eng.ts[k] || eng.startMs);
          if (v === NONFINITE) { return new DataValue({ statusCode: StatusCodes.BadOutOfRange, sourceTimestamp, serverTimestamp: new Date() }); }
          return new DataValue({ value: new Variant({ dataType: b.dt, value: v }), statusCode: statusOf(eng.q[k]), sourceTimestamp, serverTimestamp: new Date() });
        };
        if (analog) {
          const hiDefault = tag.class === 'COUNTER' ? (tag.dataType === 'UInt32' ? 4294967295 : 1e9) : 1000;
          const unit = tag.unit || '';
          const low = typeof tag.lo === 'number' ? tag.lo : 0, high = typeof tag.hi === 'number' ? tag.hi : hiDefault;
          const description = (tag.standard ? 'standard ' : '') + tag.class + ' ' + tag.signal;
          ensure(key, 'analog:' + tag.dataType, e => {
            e.meta.eu = unit; e.meta.range = low + ':' + high;
            return ns.addAnalogDataItem({
              ...opts(), description,
              engineeringUnits: makeEUInformation(unit || 'unitless', unit, unit || 'unitless'),
              engineeringUnitsRange: { low, high },
              value: { timestamped_get: getterFor(e.bind) }
            });
          }, e => {
            describe(e, description);
            if (e.meta.eu !== unit) {
              e.meta.eu = unit;
              e.node.engineeringUnits?.setValueFromSource(new Variant({ dataType: DataType.ExtensionObject, value: makeEUInformation(unit || 'unitless', unit, unit || 'unitless') }));
            }
            if (e.meta.range !== low + ':' + high) {
              e.meta.range = low + ':' + high;
              e.node.euRange?.setValueFromSource(new Variant({ dataType: DataType.ExtensionObject, value: new Range({ low, high }) }));
            }
          }, { i, dataType: tag.dataType, dt });
        } else {
          const states = tag.states && tag.states.length ? ' [' + tag.states.join('|') + ']' : '';
          const description = tag.class + ' ' + tag.signal + states;
          ensure(key, 'var:' + tag.dataType, e => ns.addVariable({ ...opts(), description, value: { timestamped_get: getterFor(e.bind) } }),
            e => describe(e, description), { i, dataType: tag.dataType, dt });
        }
      }
    }

    /* NodeIds that are gone, deepest first (a folder that lost every child is gone too: it is not in `want`) */
    const gone = [...this.nodes.keys()].filter(k => !want.has(k)).sort((a, b) => b.length - a.length);
    for (const k of gone) { if (this.nodes.has(k)) { stats.removed += this._deleteSubtree(k); } }

    const count = this.nodes.size;
    this.lastBuild = { at: new Date().toISOString(), plant: plant.plantType + '/' + plant.size, nodes: count, ...stats };
    this.log('[opcua] address space synced: ' + count + ' nodes under ' + entPath + '/' + plant.site.code + ' (added ' + stats.added + ', kept ' + stats.kept + ', replaced ' + stats.replaced + ', removed ' + stats.removed + ')');
    return count;
  }

  /* validate → apply → StatusCode. apply(value) returns null (done) or { reason, message } */
  _write(key, kind, variant, apply) {
    const nodeId = 'ns=1;' + key;
    const r = validateWrite(kind, variant);
    if (!r.ok) { this.writes.record(nodeId, r.reason, r.message); return WRITE_REASONS[r.reason]; }
    let refused;
    try { refused = apply(r.value); } catch (e) { refused = { reason: 'invalid-argument', message: 'error: ' + e.message }; }
    if (refused) { this.writes.record(nodeId, refused.reason, refused.message); return WRITE_REASONS[refused.reason]; }
    return StatusCodes.Good;
  }

  /* ───────────────────────────── observability ───────────────────────────── */
  _monitoredItemCount() {
    const eng = this.server?.engine;
    if (!eng) { return 0; }
    let n = 0;
    try {
      for (const session of Object.values(eng._sessions || {})) {
        for (const s of session.publishEngine?.subscriptions || []) { n += s.monitoredItemCount || 0; }
      }
    } catch { return null; }
    return n;
  }

  /* GET /opcua (contracts/control-api.md) */
  status() {
    const s = this.server;
    return {
      endpoint: this.endpointUrl, listening: !!s, port: this.port,
      sessions: s ? s.currentSessionCount : 0,
      subscriptions: s ? s.currentSubscriptionCount : 0,
      monitoredItems: this._monitoredItemCount(),
      nodes: this.nodes.size,
      lastBuild: this.lastBuild,
      limits: OPCUA_LIMITS,
      rejectedWrites: this.writes.snapshot()
    };
  }

  /* ───────────────────────────── lifecycle ───────────────────────────── */
  /* idempotent; shutdown with a timeout, then force-close the client sockets */
  stop() {
    if (this._stopping) { return this._stopping; }
    const server = this.server;
    if (!server) { return Promise.resolve(); }
    this._stopping = (async () => {
      this.writes.close();
      const shutdown = server.shutdown(500).then(() => false, e => { this.log('[opcua] shutdown error: ' + e.message); return false; });
      let timer;
      const timedOut = await Promise.race([shutdown, new Promise(r => { timer = setTimeout(() => r(true), this.stopTimeoutMs); })]);
      clearTimeout(timer);
      if (timedOut) {
        this.log('[opcua] shutdown did not finish in ' + this.stopTimeoutMs + ' ms; closing client sockets');
        for (const ep of server.endpoints || []) { try { ep.killClientSockets(() => {}); } catch { /* already closed */ } }
        await Promise.race([shutdown, new Promise(r => { timer = setTimeout(r, 1000); })]);
        clearTimeout(timer);
      }
      this.server = null;
      this.nodes.clear();
      this.ref.engine = null;
      this._starting = null;
    })().finally(() => { this._stopping = null; });
    return this._stopping;
  }
}
