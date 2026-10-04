/*
 * mock-plant.mjs — a stand-in for agent A's sim (not available while wave 1 runs).
 *
 *   - an OPC UA server (node-opcua) whose address space is built from resolvePlant() on
 *     contracts/fixtures: RF01 from the fixture binding, plus RF02 (the same fixture re-bound to
 *     the RF02 codes) so per-WorkUnit behaviour is exercised;
 *   - the control API's GET /plant and GET /tags?subscription=A|B (contracts/control-api.md);
 *   - helpers to drive values, quality, the Events/Ring and PLC/Facts/Ring mailboxes
 *     (data-classes.md, plc-interface.md) and to swap the plant.
 *
 * Nodes are the resolver's: nodeId ns=1;s=<path>, namespace urn:plant-sim (index 1).
 */
import http from 'node:http';
import net from 'node:net';
import { OPCUAServer, DataType, Variant, StatusCodes, StatusCode } from 'node-opcua';
import { NAMESPACE_URI } from '../../contracts/lib/resolve.mjs';
import { fixtureTags } from './fixture.mjs';

export { fixtureTags };

export const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  s.on('error', reject);
});

const DT = { Double: DataType.Double, Boolean: DataType.Boolean, String: DataType.String, Int32: DataType.Int32, UInt32: DataType.UInt32 };
const initial = t => (t.dataType === 'String' ? (t.signal.endsWith('Ring') ? '[]' : '') : t.dataType === 'Boolean' ? false : 0);

export async function startMockPlant({ synthetic = 0, opcPort, apiPort } = {}) {
  opcPort = opcPort || await freePort();
  apiPort = apiPort || await freePort();
  const allTags = fixtureTags({ synthetic });
  const server = new OPCUAServer({
    port: opcPort, resourcePath: '/UA/PlantSim', buildInfo: { productName: 'plant-sim mock' },
    /* the server's own namespace (index 1) IS urn:plant-sim, as namespace.md requires */
    serverInfo: { applicationUri: NAMESPACE_URI, productUri: 'plant-sim-mock', applicationName: { text: 'plant-sim mock' } },
    maxConnectionsPerEndpoint: 20, serverCapabilities: { maxMonitoredItemsPerSubscription: 100000 }
  });
  await server.initialize();
  const as = server.engine.addressSpace;
  const ns = as.getOwnNamespace();
  if (ns.index !== 1 || ns.namespaceUri !== NAMESPACE_URI) { throw new Error('mock: urn:plant-sim must be namespace 1, got ' + ns.index + ' ' + ns.namespaceUri); }
  const folders = new Map();
  const folderFor = parts => {
    const key = parts.join('/');
    if (!key) { return as.rootFolder.objects; }
    if (folders.has(key)) { return folders.get(key); }
    const parent = folderFor(parts.slice(0, -1));
    const f = ns.addFolder(parent, { browseName: parts[parts.length - 1], nodeId: 's=' + key });
    folders.set(key, f);
    return f;
  };
  const vars = new Map();
  for (const t of allTags) {
    const parts = t.path.split('/');
    const parent = folderFor(parts.slice(0, -1));
    const v = ns.addVariable({
      componentOf: parent, browseName: parts[parts.length - 1], nodeId: 's=' + t.path,
      dataType: DT[t.dataType] || DataType.Double, minimumSamplingInterval: 50
    });
    v.setValueFromSource(new Variant({ dataType: DT[t.dataType], value: initial(t) }), StatusCodes.Good, new Date());
    vars.set(t.path, { v, t });
  }
  await server.start();
  const endpoint = `opc.tcp://127.0.0.1:${opcPort}/UA/PlantSim`;

  /* mailbox state per WorkUnit */
  const rings = { fact: new Map(), event: new Map() };
  const ringPath = (wu, kind) => allTags.find(t => t.workunit === wu && t.signal === (kind === 'fact' ? 'PLC/Facts/Ring' : 'Events/Ring')).path;
  const seqPath = (wu, kind) => allTags.find(t => t.workunit === wu && t.signal === (kind === 'fact' ? 'PLC/Facts/Seq' : 'Events/Seq')).path;

  const set = (p, value, { status = StatusCodes.Good, ts = new Date() } = {}) => {
    const e = vars.get(p);
    if (!e) { throw new Error('mock: no node ' + p); }
    const sc = typeof status === 'number' ? StatusCode.makeStatusCode(status) : status;
    const variant = value === null ? new Variant({ dataType: DataType.Null }) : new Variant({ dataType: DT[e.t.dataType], value });
    e.v.setValueFromSource(variant, sc, ts);
  };

  /* append a record to a ring and publish the ring (and Seq) — kind: 'fact' | 'event' */
  const append = (kind, wu, rec, { publish = true, cap } = {}) => {
    const st = rings[kind].get(wu) || { seq: 0, ring: [] };
    rings[kind].set(wu, st);
    st.seq = rec.seq ?? st.seq + 1;
    const r = { id: kind === 'fact' ? `${wu}:${st.seq}` : `${wu}:E${st.seq}`, seq: st.seq, ...rec };
    r.workUnit = wu;          /* every ring record carries workUnit (data-classes.md, plc-interface.md) */
    if (kind === 'fact') {
      if (r.type === 'Count') { r.payload = { ...r.payload, postingKey: r.id }; }
    }
    st.ring.push(r);
    const max = cap || (kind === 'fact' ? 64 : 128);
    while (st.ring.length > max) { st.ring.shift(); }
    if (publish) { publishRing(kind, wu); }
    return r;
  };
  const publishRing = (kind, wu) => {
    const st = rings[kind].get(wu);
    set(seqPath(wu, kind), st.seq);
    set(ringPath(wu, kind), JSON.stringify(st.ring));
  };
  const resetRing = (kind, wu) => rings[kind].delete(wu);

  /* control API mock */
  let plant = { type: 'example', size: 'M', seed: 1, appliedAt: new Date().toISOString(), startSimTime: new Date(Date.now() - 1000).toISOString() };
  let tagFilter = () => true;
  const api = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const send = (c, o) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (url.pathname === '/plant') { return send(200, plant); }
    if (url.pathname === '/tags') {
      const sub = url.searchParams.get('subscription');
      return send(200, allTags.filter(tagFilter).filter(t => !sub || t.subscription === sub));
    }
    if (url.pathname === '/' || url.pathname === '/health') { return send(200, { ok: true, service: 'plant-sim-mock' }); }
    send(404, { error: 'no route' });
  });
  await new Promise(r => api.listen(apiPort, '127.0.0.1', r));
  const simControl = `http://127.0.0.1:${apiPort}`;

  return {
    endpoint, simControl, tags: allTags, set, append, publishRing, resetRing, rings,
    tag: (wu, signal) => allTags.find(t => t.workunit === wu && t.signal === signal),
    swapPlant(next, filter = () => true) { plant = next ? { ...plant, ...next, appliedAt: new Date().toISOString() } : null; tagFilter = filter; },
    async stop() { await new Promise(r => api.close(r)); await server.shutdown(0); }
  };
}

/* A realistic event record body (data-classes.md § Event ring) by kind. */
export const sampleEvents = {
  state: (state, prevState, reason = null) => ({ kind: 'state', occurredAt: new Date().toISOString(), data: { state, prevState, reason, uow: 'C-2610-00042', job: 'TEST-WO-2101' } }),
  production: kind => ({ kind: 'production', occurredAt: new Date().toISOString(), data: { kind, uow: 'C-2610-00042', job: 'TEST-WO-2101', seq: 1, qty: 10, lengthM: 36, weightKg: 140.5, good: true, scrapReason: null, detail: { pieceLengthM: 3.6 } } }),
  alarm: () => ({ kind: 'alarm', occurredAt: new Date().toISOString(), data: { module: 'RF01-SHEAR', code: 'BRAKE_TIME', severity: 5, active: true, text: 'Brake stopping time 312 ms > 250 ms "limit"' } }),
  quality: () => ({ kind: 'quality', occurredAt: new Date().toISOString(), data: { characteristic: 'profileHeight', value: 32.04, target: 32, lsl: 31.5, usl: 32.5, inSpec: true, uow: 'C-2610-00042', job: 'TEST-WO-2101' } })
};
export const sampleFacts = {
  Count: (n = 10) => ({ type: 'Count', occurredAt: new Date().toISOString(), payload: { workOrderNumber: 'TEST-WO-2101', sequence: 1, pieces: n, pieceLengthM: 3.6, scrapPieces: 0 } }),
  Stop: () => ({ type: 'Stop', occurredAt: new Date().toISOString(), payload: { reasonHint: 'JAM', state: 'Fault' } }),
  Resume: () => ({ type: 'Resume', occurredAt: new Date().toISOString(), payload: {} }),
  CommandAck: () => ({ type: 'CommandAck', occurredAt: new Date().toISOString(), payload: { commandCode: 'CMD-000917', commandSeq: 42, message: 'ok' } })
};
