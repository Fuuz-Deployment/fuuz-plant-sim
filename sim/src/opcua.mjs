/*
 * opcua.mjs — the OPC UA face of the plant (contracts/namespace.md).
 *
 *   endpoint  opc.tcp://<host>:4850/UA/PlantSim, None/None, anonymous, alternate hostnames
 *   ns=1      urn:plant-sim (the server's applicationUri, so it is namespace index 1)
 *   node ids  ns=1;s=<path from the enterprise>, browse path = the app's Equipment codes
 *   folders   FolderType per hierarchy level; WorkUnits/modules are BaseObjectType with the archetype
 *             name as description; Status/, Events/, PLC/Facts/, PLC/Cmd/ sub-folders
 *   values    pulled on demand (timestamped_get) from the engine's flat tag store, with the OPC UA
 *             StatusCode and a sourceTimestamp in SIM time
 *   writes    PLC/Cmd/Request (String) → the machine's command mailbox
 *
 * Patterns from the ACE simulator that work against the Fuuz gateway: alternateHostname,
 * AnalogDataItem with a custom EUInformation (the literal unit string), timestamped_get with a
 * StatusCode, anonymous + SecurityPolicy.None.
 */
import * as opcua from 'node-opcua';
import { NAMESPACE_URI } from '../../contracts/lib/resolve.mjs';
import { Q } from './util.mjs';

const { OPCUAServer, Variant, DataType, DataValue, StatusCodes, makeEUInformation, SecurityPolicy, MessageSecurityMode } = opcua;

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

function coerce(dataType, v) {
  switch (dataType) {
    case 'Double': return typeof v === 'number' ? v : Number(v) || 0;
    case 'Int32': { const n = Math.round(Number(v) || 0); return Math.max(-2147483648, Math.min(2147483647, n)); }
    case 'UInt32': { const n = Math.round(Number(v) || 0); return n < 0 ? 0 : (n > 4294967295 ? 4294967295 : n); }
    case 'Boolean': return !!v;
    default: return v === undefined || v === null ? '' : String(v);
  }
}

export class PlantOpcua {
  constructor({ port = 4850, altHosts = ['plant-sim', 'localhost', '127.0.0.1', 'host.docker.internal'], log = console.log } = {}) {
    this.port = port;
    this.altHosts = altHosts;
    this.log = log;
    this.server = null;
    this.root = null;
    this.nodeCount = 0;
  }

  async start() {
    this.server = new OPCUAServer({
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
      // largest plant. (node-opcua's own defaults are 10 subscriptions per session, 100 per server.)
      maxAllowedSessionNumber: OPCUA_LIMITS.maxSessions,
      maxConnectionsPerEndpoint: OPCUA_LIMITS.maxConnectionsPerEndpoint,
      serverCapabilities: { maxSessions: OPCUA_LIMITS.maxSessions, maxSubscriptionsPerSession: OPCUA_LIMITS.maxSubscriptionsPerSession, maxSubscriptions: OPCUA_LIMITS.maxSubscriptions }
    });
    await this.server.initialize();
    const ns = this.server.engine.addressSpace.getOwnNamespace();
    if (ns.index !== 1 || ns.namespaceUri !== NAMESPACE_URI) { throw new Error('own namespace is ' + ns.index + ' ' + ns.namespaceUri + ', expected 1 ' + NAMESPACE_URI); }
    await this.server.start();
    this.log('[opcua] listening on ' + this.endpointUrl);
  }

  get endpointUrl() { return this.server ? this.server.getEndpointUrl() : null; }

  clear() {
    if (!this.root) { return; }
    const as = this.server.engine.addressSpace;
    try { as.deleteNode(this.root); } catch (e) { this.log('[opcua] delete failed: ' + e.message); }
    this.root = null;
    this.nodeCount = 0;
  }

  /* drop the old address space, build the one for this engine's plant */
  build(engine) {
    this.clear();
    const as = this.server.engine.addressSpace;
    const ns = as.getOwnNamespace();
    const plant = engine.plant;
    let count = 0;
    /* FolderType instances; addFolder() refuses a non-folder parent (a WorkUnit object), addObject does not */
    const folder = (parent, o) => ns.addObject({ ...o, typeDefinition: 'FolderType', organizedBy: parent });
    const ent = folder(as.rootFolder.objects, { browseName: plant.enterprise.code, nodeId: 's=' + plant.enterprise.code, description: 'Enterprise ' + plant.enterprise.code });
    this.root = ent;
    const sitePath = plant.enterprise.code + '/' + plant.site.code;
    const site = folder(ent, { browseName: plant.site.code, nodeId: 's=' + sitePath, description: 'Site ' + plant.site.code });
    count += 2;
    const byPath = new Map([[plant.enterprise.code, ent], [sitePath, site]]);
    const objs = new Map();
    for (const m of plant.machines) { objs.set(m.path, m.archetypeName); for (const mod of m.modules) { objs.set(mod.path, mod.archetypeName); } }
    for (const n of plant.nodes) {
      const parent = byPath.get(n.pathParts.slice(0, -1).join('/'));
      let node;
      if (objs.has(n.path)) { node = ns.addObject({ organizedBy: parent, browseName: n.code, nodeId: 's=' + n.path, description: objs.get(n.path) }); }
      else { node = folder(parent, { browseName: n.code, nodeId: 's=' + n.path, description: n.level + ' ' + n.name }); }
      byPath.set(n.path, node);
      count++;
    }
    /* sub-folders inside a WorkUnit/module (Status/, PLC/Facts/ …) */
    const folderFor = (ownerPath, rel) => {
      const parts = rel.split('/');
      let p = ownerPath, node = byPath.get(ownerPath);
      for (const part of parts.slice(0, -1)) {
        const np = p + '/' + part;
        if (!byPath.has(np)) { byPath.set(np, folder(node, { browseName: part, nodeId: 's=' + np })); count++; }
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
      const ownerPath = tag.path.slice(0, tag.path.length - tag.signal.length - 1);   /* WorkUnit or module path */
      const parent = folderFor(ownerPath, tag.signal);
      const browseName = tag.signal.split('/').pop();
      const dt = DT[tag.dataType] ?? DataType.String;
      const ring = machineByTagPath.get(tag.path);
      const opts = { componentOf: parent, browseName, nodeId: 's=' + tag.path, dataType: tag.dataType, minimumSamplingInterval: 100 };
      if (ring) {
        const mc = ring.m;
        opts.value = { timestamped_get: () => {
          const list = ring.ring === 'events' ? mc.eventRing : mc.factRing;
          const last = list.length ? list[list.length - 1]._t : engine.startMs;
          return new DataValue({ value: new Variant({ dataType: DataType.String, value: ring.ring === 'events' ? mc.eventsJson() : mc.factsJson() }), statusCode: StatusCodes.Good, sourceTimestamp: new Date(last), serverTimestamp: new Date() });
        } };
        opts.description = ring.ring === 'events' ? 'Event ring: JSON array of the last 128 events (contracts/data-classes.md)' : 'Fact ring: JSON array of the last 64 facts (contracts/plc-interface.md)';
        ns.addVariable(opts);
      } else if (tag.writable && engine.watchdogTag?.has(tag.path)) {
        /* roofing: PLC/Cmd/MesWatchdog (UInt32), written by Fuuz every few seconds (contracts/roll-former-hmi.md § D6) */
        const path = tag.path;
        opts.accessLevel = 'CurrentRead | CurrentWrite';
        opts.userAccessLevel = 'CurrentRead | CurrentWrite';
        opts.description = 'Fuuz watchdog: write any changing UInt32 every few seconds; unchanged for watchdogSec = Fuuz gone';
        opts.value = {
          get: () => new Variant({ dataType: DataType.UInt32, value: coerce('UInt32', engine.val[i]) }),
          set: variant => {
            if (typeof variant.value !== 'number') { return StatusCodes.BadTypeMismatch; }
            const r = engine.writeWatchdogByPath(path, variant.value);
            return r.ok ? StatusCodes.Good : StatusCodes.BadInvalidArgument;
          }
        };
        ns.addVariable(opts);
      } else if (tag.writable) {
        const path = tag.path;
        const mc = engine.requestTag.get(path);
        opts.accessLevel = 'CurrentRead | CurrentWrite';
        opts.userAccessLevel = 'CurrentRead | CurrentWrite';
        opts.description = 'Command mailbox: write one JSON {seq, code, type, payload} (contracts/plc-interface.md)';
        opts.value = {
          get: () => new Variant({ dataType: DataType.String, value: mc ? mc.cmdRequest : '' }),
          set: variant => {
            if (variant.dataType !== DataType.String) { return StatusCodes.BadTypeMismatch; }
            const r = engine.writeRequestByPath(path, variant.value);
            return r.error ? StatusCodes.BadInvalidArgument : StatusCodes.Good;
          }
        };
        ns.addVariable(opts);
      } else {
        const getter = () => new DataValue({
          value: new Variant({ dataType: dt, value: coerce(tag.dataType, engine.val[i]) }),
          statusCode: statusOf(engine.q[i]),
          sourceTimestamp: new Date(engine.ts[i] || engine.startMs),
          serverTimestamp: new Date()
        });
        const numeric = tag.dataType === 'Double' || tag.dataType === 'Int32' || tag.dataType === 'UInt32';
        if (numeric && ANALOG_CLASSES.has(tag.class)) {
          const hiDefault = tag.class === 'COUNTER' ? (tag.dataType === 'UInt32' ? 4294967295 : 1e9) : 1000;
          ns.addAnalogDataItem({
            ...opts,
            description: (tag.standard ? 'standard ' : '') + tag.class + ' ' + tag.signal,
            engineeringUnits: makeEUInformation(tag.unit || 'unitless', tag.unit || '', tag.unit || 'unitless'),
            engineeringUnitsRange: { low: typeof tag.lo === 'number' ? tag.lo : 0, high: typeof tag.hi === 'number' ? tag.hi : hiDefault },
            value: { timestamped_get: getter }
          });
        } else {
          const states = tag.states && tag.states.length ? ' [' + tag.states.join('|') + ']' : '';
          ns.addVariable({ ...opts, description: tag.class + ' ' + tag.signal + states, value: { timestamped_get: getter } });
        }
      }
      count++;
    }
    this.nodeCount = count;
    this.log('[opcua] address space built: ' + count + ' nodes under ' + plant.enterprise.code + '/' + plant.site.code);
    return count;
  }

  async stop() {
    if (this.server) { await this.server.shutdown(500); this.server = null; }
  }
}
