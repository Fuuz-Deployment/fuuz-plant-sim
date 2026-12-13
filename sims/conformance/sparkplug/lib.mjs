/*
 * Sparkplug B 3.0 conformance helpers (not shipped).
 *
 *   loadSpec()         every [tck-id-…] normative statement from the vendored spec chapters
 *                      (../specs/sparkplug, Eclipse Sparkplug 3.0.0, EPL-2.0), keyed by id, after
 *                      checking each file's SHA-256 so the cited text cannot drift
 *   Checker            check(id, ok, detail): an assertion that must name a tck-id present in the spec
 *   aedesRecorder()    in-process aedes broker (MQTT 3.1.1) recording CONNECT / SUBSCRIBE / PUBLISH /
 *                      disconnects in arrival order, with the QoS and retain flag each client sent
 *   fakeV5Broker()     a minimal MQTT 5.0 server on mqtt-packet (aedes has no 5.0) with the same log,
 *                      plus the DISCONNECT reason code
 *   validateEdgeNodes(events, checker, opts)
 *                      walks the log and asserts the Edge Node / Device statements per session
 *
 * Payloads are decoded with protobufjs and the Eclipse Tahu sparkplug_b.proto, independently of the
 * simulators' own codec (apps/mqtt-factory/src/sparkplug.mjs).
 */
import fs from 'node:fs';
import net from 'node:net';
import crypto from 'node:crypto';
import protobuf from 'protobufjs';
import mqttPacket from 'mqtt-packet';
import { Aedes } from 'aedes';

export const SPEC_DIR = new URL('../specs/sparkplug/', import.meta.url);
/* SHA-256 of the upstream git blobs (LF line endings) at eclipse-sparkplug/sparkplug tag v3.0.0, commit 8b76877131203e88eaa9f5415e6a55f1a8470d74 */
export const SPEC_FILES = {
  'Sparkplug_2_Principles.adoc': '1c66e4efe10f81762ff98219784acd9481bef2edc808b9c35d7f412a469b2371',
  'Sparkplug_4_Topics.adoc': '1de99b28de79d4a1deb17ade9e5aaedb1d206097ddea49e8575b885495ef7e66',
  'Sparkplug_5_Operational_Behavior.adoc': '7c7772189ec538e9b01b9020fa47a465333d98b905a6910e53800eb920c3d58a',
  'Sparkplug_6_Payloads.adoc': '336a208f4990f91ada3109317a87a0272846ff3cb6a9a592cdb04e75f49021ae',
  'LICENSE': '721c2da257578bace3332b14d8ea06643d7d26753e7ef25a837b4e904edc0bf5',
  'NOTICE': '432eca573e4448952231c74d87586fa1ca4bbebdfa49309e08462f0ab1dd7634'
};

/* git on Windows may check the files out with CRLF: hash and parse the LF form */
const readLf = name => fs.readFileSync(new URL(name, SPEC_DIR), 'utf8').replace(/\r\n/g, '\n');
export const sha256 = s => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

export function loadSpec() {
  const map = new Map();
  for (const [name, want] of Object.entries(SPEC_FILES)) {
    const text = readLf(name);
    const got = sha256(text);
    if (got !== want) { throw new Error(`vendored ${name}: SHA-256 ${got}, expected ${want} (re-vendor from v3.0.0 or update SOURCES.md)`); }
    if (!name.endsWith('.adoc')) { continue; }
    /* [tck-testable tck-id-X]#[yellow-background]*[tck-id-X] statement text*# — the outer id is the anchor */
    const re = /\[tck-testable (tck-id-[\w-]+)\]#\[yellow-background\]\*\[tck-id-[\w-]+\]\s*([\s\S]*?)\*#/g;
    let m;
    while ((m = re.exec(text))) {
      const line = text.slice(0, m.index).split('\n').length;
      map.set(m[1], { id: m[1], text: m[2].replace(/\s+/g, ' ').trim(), file: name, line });
    }
  }
  return map;
}

export class Checker {
  constructor(spec) { this.spec = spec; this.results = new Map(); }   /* id → { pass, fail, details[] } */
  check(id, ok, detail = '') {
    const s = this.spec.get(id);
    if (!s) { throw new Error(`${id} is not a statement in the vendored Sparkplug 3.0.0 spec`); }
    const r = this.results.get(id) || { pass: 0, fail: 0, details: [] };
    if (ok) { r.pass++; } else { r.fail++; if (r.details.length < 3) { r.details.push(detail); } }
    this.results.set(id, r);
    return ok;
  }
  failures() {
    return [...this.results].filter(([, r]) => r.fail).map(([id, r]) => {
      const s = this.spec.get(id);
      return `[${id}] (${s.file}:${s.line}) ${s.text}\n    ${r.fail} failure(s), e.g. ${r.details.join(' | ')}`;
    });
  }
  ids() { return [...this.results.keys()].sort(); }
}

/* ── Sparkplug payload decoding (Eclipse Tahu proto, vendored in apps/mqtt-factory, EPL-2.0) ── */
const PROTO = new URL('../../.sims/mqtt-factory/proto/sparkplug_b.proto', import.meta.url);
const root = protobuf.parse(fs.readFileSync(PROTO, 'utf8'), { keepCase: true }).root;
export const Payload = root.lookupType('org.eclipse.tahu.protobuf.Payload');
export const decode = buf => Payload.toObject(Payload.decode(buf), { longs: Number, bytes: Buffer, defaults: false });
export const encode = obj => Buffer.from(Payload.encode(Payload.fromObject(obj)).finish());
/* field presence (proto2 optional) from the decoded message itself, not from toObject defaults */
const has = (m, k) => m[k] !== undefined && m[k] !== null;

/* Spec § 6.4.16 datatypes */
export const DT = { Int8: 1, Int16: 2, Int32: 3, Int64: 4, UInt8: 5, UInt16: 6, UInt32: 7, UInt64: 8, Float: 9, Double: 10, Boolean: 11, String: 12, DateTime: 13, Text: 14, UUID: 15, DataSet: 16, Bytes: 17, File: 18, Template: 19, PropertySet: 20, PropertySetList: 21 };
const BASIC = new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);   /* Basic types: Int8 … Text */
const VALID_METRIC_DT = n => Number.isInteger(n) && n >= 1 && n <= 34;
const VALID_PROPERTY_DT = n => BASIC.has(n) || n === DT.PropertySet || n === DT.PropertySetList;
const VALUE_KEYS = ['int_value', 'long_value', 'float_value', 'double_value', 'boolean_value', 'string_value', 'bytes_value', 'dataset_value', 'template_value', 'extension_value'];
const hasValue = m => VALUE_KEYS.some(k => has(m, k));

/* ── brokers that record ── */
const now = () => Date.now();

export async function aedesRecorder() {
  const broker = await Aedes.createBroker();
  const events = [];
  broker.preConnect = (client, packet, cb) => {
    events.push({ kind: 'connect', clientId: packet.clientId, version: packet.protocolVersion, clean: packet.clean, properties: packet.properties, will: packet.will ? { topic: packet.will.topic, payload: Buffer.from(packet.will.payload || []), qos: packet.will.qos, retain: !!packet.will.retain } : null, at: now() });
    cb(null, true);
  };
  broker.on('subscribe', (subs, client) => { if (client) { events.push({ kind: 'subscribe', clientId: client.id, subs: subs.map(s => ({ topic: s.topic, qos: s.qos })), at: now() }); } });
  broker.on('publish', (packet, client) => {
    if (!client || packet.topic.startsWith('$SYS')) { return; }
    events.push({ kind: 'publish', clientId: client.id, topic: packet.topic, payload: Buffer.from(packet.payload || []), qos: packet.qos, retain: !!packet.retain, at: now() });
  });
  broker.on('clientDisconnect', client => events.push({ kind: 'gone', clientId: client.id, at: now() }));
  const server = net.createServer(broker.handle);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const url = `mqtt://127.0.0.1:${server.address().port}`;
  return { url, events, broker, close: async () => { await new Promise(r => broker.close(r)); await new Promise(r => server.close(r)); } };
}

/*
 * Minimal MQTT 5.0 server for one purpose: recording what an edge node sends over 5.0. QoS 0/1 only,
 * no retained store, fans PUBLISH out to matching subscribers (enough for NCMD from a test client).
 */
export async function fakeV5Broker() {
  const events = [];
  const clients = new Set();
  const match = (filter, topic) => {
    const f = filter.split('/'), t = topic.split('/');
    for (let i = 0; i < f.length; i++) { if (f[i] === '#') { return true; } if (f[i] !== '+' && f[i] !== t[i]) { return false; } if (t[i] === undefined) { return false; } }
    return f.length === t.length;
  };
  const server = net.createServer(sock => {
    const c = { sock, id: null, subs: [], version: 5, gone: false, will: null, cleanDisconnect: false };
    clients.add(c);
    const parser = mqttPacket.parser({ protocolVersion: 5 });
    const send = p => { if (!sock.destroyed) { sock.write(mqttPacket.generate(p, { protocolVersion: c.version })); } };
    const fanout = (topic, payload, qos, retain) => {
      for (const o of clients) { if (o !== c && !o.gone && o.subs.some(s => match(s, topic))) { o.sock.write(mqttPacket.generate({ cmd: 'publish', topic, payload, qos: 0, retain }, { protocolVersion: o.version })); } }
    };
    const end = () => {
      if (c.gone) { return; }
      c.gone = true; clients.delete(c);
      if (c.will && !c.cleanDisconnect) { events.push({ kind: 'publish', clientId: c.id, topic: c.will.topic, payload: c.will.payload, qos: c.will.qos, retain: c.will.retain, at: now(), will: true }); fanout(c.will.topic, c.will.payload, c.will.qos, c.will.retain); }
      events.push({ kind: 'gone', clientId: c.id, at: now() });
    };
    parser.on('packet', p => {
      switch (p.cmd) {
        case 'connect':
          c.id = p.clientId; c.version = p.protocolVersion;
          c.will = p.will ? { topic: p.will.topic, payload: Buffer.from(p.will.payload || []), qos: p.will.qos, retain: !!p.will.retain } : null;
          events.push({ kind: 'connect', clientId: p.clientId, version: p.protocolVersion, clean: p.clean, properties: p.properties || {}, will: c.will, at: now() });
          send({ cmd: 'connack', sessionPresent: false, reasonCode: 0, returnCode: 0 });
          break;
        case 'subscribe':
          events.push({ kind: 'subscribe', clientId: c.id, subs: p.subscriptions.map(s => ({ topic: s.topic, qos: s.qos })), at: now() });
          c.subs.push(...p.subscriptions.map(s => s.topic));
          send({ cmd: 'suback', messageId: p.messageId, granted: p.subscriptions.map(s => Math.min(1, s.qos)) });
          break;
        case 'publish':
          events.push({ kind: 'publish', clientId: c.id, topic: p.topic, payload: Buffer.from(p.payload || []), qos: p.qos, retain: !!p.retain, at: now() });
          if (p.qos === 1) { send({ cmd: 'puback', messageId: p.messageId, reasonCode: 0 }); }
          if (p.qos === 2) { send({ cmd: 'pubrec', messageId: p.messageId, reasonCode: 0 }); }
          fanout(p.topic, p.payload, p.qos, p.retain);
          break;
        case 'pubrel': send({ cmd: 'pubcomp', messageId: p.messageId, reasonCode: 0 }); break;
        case 'pingreq': send({ cmd: 'pingresp' }); break;
        case 'disconnect': {
          const rc = p.reasonCode ?? 0;
          events.push({ kind: 'disconnect', clientId: c.id, reasonCode: rc, at: now() });
          c.cleanDisconnect = rc !== 4;   /* 0x04 Disconnect with Will Message: the server publishes the Will */
          end(); sock.end();
          break;
        }
        default: break;
      }
    });
    parser.on('error', () => sock.destroy());
    sock.on('data', d => parser.parse(d));
    sock.on('close', end);
    sock.on('error', () => {});
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const url = `mqtt://127.0.0.1:${server.address().port}`;
  return { url, events, close: async () => { for (const c of clients) { c.sock.destroy(); } await new Promise(r => server.close(r)); } };
}

/* ── the validator ── */

const NS = 'spBv1.0';
const ID_OK = s => typeof s === 'string' && s.length > 0 && !/[+/#]/.test(s);
const topicMatch = (filter, topic) => {
  const f = filter.split('/'), t = topic.split('/');
  for (let i = 0; i < f.length; i++) { if (f[i] === '#') { return true; } if (t[i] === undefined || (f[i] !== '+' && f[i] !== t[i])) { return false; } }
  return f.length === t.length;
};

/*
 * events: the recorder log. opts: { group, skewMs (timestamp window), hostClients: Set of client ids that are not
 * edge nodes, rebirthTolMs: DATA already in flight when an NCMD arrives }.
 * Returns { sessions: [{ edge, clientId, bdSeq, births, ... }] } for scenario-level assertions.
 */
export function validateEdgeNodes(events, ck, opts = {}) {
  const group = opts.group;
  const skew = opts.skewMs ?? 60000;
  const tol = opts.rebirthTolMs ?? 100;
  const sessions = [];
  const byClient = new Map();          /* clientId → current session */
  const lastBdSeq = new Map();         /* edge → bdSeq of its previous CONNECT */
  const ncmdAt = new Map();            /* edge → time of the last NCMD rebirth sent by a host client */

  for (const e of events) {
    if (e.kind === 'connect') {
      const w = e.will;
      const isEdge = w && w.topic.startsWith(`${NS}/${group}/NDEATH/`);
      if (!isEdge) { byClient.delete(e.clientId); continue; }
      const edge = w.topic.split('/')[3];
      const s = { edge, clientId: e.clientId, connect: e, subs: [], pubs: [], bdSeq: null, seq: null, nbirths: [], devices: new Map(), nodeAliases: new Map(), nodeNames: new Set(), templates: new Map(), dataSinceBirth: false, ended: null };
      sessions.push(s); byClient.set(e.clientId, s);
      checkConnect(s, e, ck, lastBdSeq);
      continue;
    }
    if (e.kind === 'publish' && opts.hostClients?.has(e.clientId)) {
      const p = e.topic.split('/');
      if (p[0] === NS && p[1] === group && p[2] === 'NCMD') {
        let rebirth = false;
        try { rebirth = (decode(e.payload).metrics || []).some(m => m.name === 'Node Control/Rebirth' && m.boolean_value === true); } catch { /* not ours */ }
        if (rebirth) { ncmdAt.set(p[3], e.at); }
      }
      continue;
    }
    const s = byClient.get(e.clientId);
    if (!s) { continue; }
    if (e.kind === 'subscribe') { s.subs.push(...e.subs.map(x => ({ ...x, at: e.at, beforeBirth: !s.nbirths.length }))); continue; }
    if (e.kind === 'gone' || e.kind === 'disconnect') { if (!s.ended) { s.ended = e; } if (e.kind === 'disconnect') { s.disconnect = e; } continue; }
    if (e.kind !== 'publish') { continue; }
    if (!e.topic.startsWith(NS + '/')) { continue; }
    checkPublish(s, e, ck, { group, skew, tol, ncmdAt });
  }
  return { sessions };
}

function checkConnect(s, e, ck, lastBdSeq) {
  const w = e.will;
  ck.check('tck-id-message-flow-edge-node-birth-publish-will-message', !!w, s.edge);
  ck.check('tck-id-payloads-ndeath-will-message', !!w, s.edge);
  ck.check('tck-id-message-flow-edge-node-birth-publish-will-message-topic', w.topic === `${NS}/${w.topic.split('/')[1]}/NDEATH/${s.edge}` && w.topic.split('/').length === 4, w.topic);
  ck.check('tck-id-topics-ndeath-topic', w.topic.split('/').length === 4 && w.topic.split('/')[2] === 'NDEATH', w.topic);
  ck.check('tck-id-message-flow-edge-node-birth-publish-will-message-qos', w.qos === 1, 'will qos ' + w.qos);
  ck.check('tck-id-payloads-ndeath-will-message-qos', w.qos === 1, 'will qos ' + w.qos);
  ck.check('tck-id-message-flow-edge-node-birth-publish-will-message-will-retained', w.retain === false, 'will retain ' + w.retain);
  ck.check('tck-id-payloads-ndeath-will-message-retain', w.retain === false, 'will retain ' + w.retain);
  if (e.version === 5) {
    const sei = e.properties?.sessionExpiryInterval ?? 0;
    ck.check('tck-id-principles-persistence-clean-session-50', e.clean === true && sei === 0, `clean ${e.clean}, session expiry ${sei}`);
  } else {
    ck.check('tck-id-principles-persistence-clean-session-311', e.clean === true, `clean ${e.clean}`);
  }
  let p = null;
  try { p = decode(w.payload); } catch (err) { /* below */ }
  ck.check('tck-id-message-flow-edge-node-birth-publish-will-message-payload', !!p, s.edge + ': will payload is not a Sparkplug protobuf');
  if (!p) { return; }
  const ms = p.metrics || [];
  const bd = ms.find(m => m.name === 'bdSeq');
  ck.check('tck-id-topics-ndeath-payload', ms.length === 1 && !!bd, `${ms.length} metrics: ${ms.map(m => m.name)}`);
  ck.check('tck-id-topics-ndeath-seq', !has(p, 'seq'), 'will payload has seq ' + p.seq);
  ck.check('tck-id-payloads-ndeath-seq', !has(p, 'seq'), 'will payload has seq ' + p.seq);
  const okBd = !!bd && bd.datatype === DT.Int64 && has(bd, 'long_value') && bd.long_value >= 0 && bd.long_value <= 255;
  ck.check('tck-id-message-flow-edge-node-birth-publish-will-message-payload-bdSeq', okBd, `bdSeq ${JSON.stringify(bd)}`);
  if (!okBd) { return; }
  s.bdSeq = bd.long_value;
  if (lastBdSeq.has(s.edge)) {
    const want = (lastBdSeq.get(s.edge) + 1) % 256;
    ck.check('tck-id-message-flow-edge-node-birth-publish-will-message-payload-bdSeq', s.bdSeq === want, `${s.edge}: bdSeq ${s.bdSeq} after ${lastBdSeq.get(s.edge)}`);
    ck.check('tck-id-topics-nbirth-bdseq-increment', s.bdSeq === want, `${s.edge}: bdSeq ${s.bdSeq} after ${lastBdSeq.get(s.edge)}`);
  }
  lastBdSeq.set(s.edge, s.bdSeq);
}

function checkTimestamp(ck, ids, ts, at, skew, what) {
  const ok = Number.isFinite(ts) && ts > 0;
  for (const id of ids.present) { ck.check(id, ok, what + ': no timestamp'); }
  if (ok) { for (const id of ids.utc) { ck.check(id, Math.abs(ts - at) <= skew, `${what}: timestamp ${ts} is ${ts - at} ms from the receive time (UTC ms expected)`); } }
}

/* every metric of a birth: name, datatype, value/is_null, timestamp, alias rules, properties, datasets, templates */
function checkBirthMetric(s, m, ck, where, { nbirth }) {
  ck.check(nbirth ? 'tck-id-topics-nbirth-metrics' : 'tck-id-topics-dbirth-metrics', has(m, 'name') && has(m, 'datatype') && (hasValue(m) || m.is_null === true), `${where}: ${m.name ?? 'alias ' + m.alias}`);
  ck.check('tck-id-payloads-metric-datatype-req', has(m, 'datatype'), `${where}: ${m.name} has no datatype`);
  if (has(m, 'datatype')) { ck.check('tck-id-payloads-metric-datatype-value', VALID_METRIC_DT(m.datatype), `${where}: ${m.name} datatype ${m.datatype}`); }
  ck.check(nbirth ? 'tck-id-operational-behavior-data-publish-nbirth-values' : 'tck-id-operational-behavior-data-publish-dbirth-values', m.is_null === true ? !hasValue(m) : hasValue(m), `${where}: ${m.name} value/is_null`);
  ck.check('tck-id-payloads-name-birth-data-requirement', has(m, 'timestamp'), `${where}: ${m.name} has no timestamp`);
  if (has(m, 'alias')) { ck.check('tck-id-payloads-alias-birth-requirement', has(m, 'name'), `${where}: alias ${m.alias} without a name`); }
  checkProperties(m, ck, where, true);
  if (m.datatype === DT.DataSet && m.dataset_value) { checkDataSet(m.dataset_value, ck, `${where}: ${m.name}`); }
  if (m.datatype === DT.Template && m.template_value) {
    const t = m.template_value;
    ck.check('tck-id-payloads-template-is-definition', has(t, 'is_definition'), `${where}: ${m.name}`);
    if (has(t, 'version')) { ck.check('tck-id-payloads-template-version', typeof t.version === 'string', `${where}: ${m.name}`); }
    if (t.is_definition) {
      ck.check('tck-id-payloads-template-definition-nbirth-only', nbirth, `${where}: template definition ${m.name} outside NBIRTH`);
      ck.check('tck-id-payloads-template-definition-is-definition', t.is_definition === true, m.name);
      ck.check('tck-id-payloads-template-is-definition-definition', t.is_definition === true, m.name);
      ck.check('tck-id-payloads-template-definition-ref', !has(t, 'template_ref'), `${where}: definition ${m.name} has template_ref ${t.template_ref}`);
      ck.check('tck-id-payloads-template-ref-definition', !has(t, 'template_ref'), `${where}: definition ${m.name}`);
      for (const p of t.parameters || []) {
        ck.check('tck-id-payloads-template-parameter-name-required', typeof p.name === 'string' && p.name.length > 0, `${m.name} parameter`);
        ck.check('tck-id-payloads-template-parameter-type-req', has(p, 'type'), `${m.name}.${p.name}`);
        if (has(p, 'type')) { ck.check('tck-id-payloads-template-parameter-type-value', BASIC.has(p.type), `${m.name}.${p.name} type ${p.type}`); }
      }
      s.templates.set(m.name, new Set((t.metrics || []).map(x => x.name)));
    } else {
      checkTemplateInstance(s, m, t, ck, where, true);
    }
  }
}

function checkTemplateInstance(s, m, t, ck, where, birth) {
  ck.check('tck-id-payloads-template-instance-is-definition', t.is_definition === false || !has(t, 'is_definition') && !birth, `${where}: ${m.name ?? m.alias}`);
  ck.check('tck-id-payloads-template-is-definition-instance', t.is_definition === false || !has(t, 'is_definition') && !birth, `${where}: ${m.name ?? m.alias}`);
  if (!birth && !has(t, 'template_ref')) { return; }
  ck.check('tck-id-payloads-template-instance-ref', typeof t.template_ref === 'string' && s.templates.has(t.template_ref), `${where}: ${m.name ?? m.alias} template_ref ${t.template_ref}`);
  ck.check('tck-id-payloads-template-ref-instance', typeof t.template_ref === 'string', `${where}: ${m.name ?? m.alias}`);
  ck.check('tck-id-payloads-template-definition-nbirth', s.templates.has(t.template_ref), `${where}: no NBIRTH definition for ${t.template_ref}`);
  const def = s.templates.get(t.template_ref);
  if (!def) { return; }
  const names = (t.metrics || []).map(x => x.name);
  ck.check('tck-id-payloads-template-instance-members', names.every(n => def.has(n)), `${where}: members ${names} vs definition ${[...def]}`);
  ck.check('tck-id-payloads-template-definition-members', names.every(n => def.has(n)), `${where}: instance member not in the definition`);
  if (birth) { ck.check('tck-id-payloads-template-instance-members-birth', def.size === names.length && [...def].every(n => names.includes(n)), `${where}: members ${names} vs definition ${[...def]}`); }
}

function checkProperties(m, ck, where, birth) {
  const ps = m.properties;
  if (!ps) { return; }
  const keys = ps.keys || [], values = ps.values || [];
  ck.check('tck-id-payloads-propertyset-keys-array-size', keys.length === values.length, `${where}: ${keys.length} keys, ${values.length} values`);
  ck.check('tck-id-payloads-propertyset-values-array-size', keys.length === values.length, `${where}: ${keys.length} keys, ${values.length} values`);
  values.forEach((v, i) => {
    if (birth) { ck.check('tck-id-payloads-metric-propertyvalue-type-req', has(v, 'type'), `${where}: property ${keys[i]}`); }
    if (has(v, 'type')) { ck.check('tck-id-payloads-metric-propertyvalue-type-value', VALID_PROPERTY_DT(v.type), `${where}: property ${keys[i]} type ${v.type}`); }
    if (keys[i] === 'Quality') {
      ck.check('tck-id-payloads-propertyset-quality-value-type', v.type === DT.Int32, `${where}: Quality type ${v.type}`);
      ck.check('tck-id-payloads-propertyset-quality-value-value', has(v, 'int_value') && [0, 192, 500].includes(v.int_value), `${where}: Quality ${JSON.stringify(v)}`);
    }
  });
}

function checkDataSet(d, ck, where) {
  const cols = d.columns || [], types = d.types || [];
  ck.check('tck-id-payloads-dataset-column-size', Number(d.num_of_columns) === cols.length, `${where}: num_of_columns ${d.num_of_columns}, ${cols.length} columns`);
  ck.check('tck-id-payloads-dataset-column-num-headers', cols.length === types.length, `${where}: ${cols.length} columns, ${types.length} types`);
  ck.check('tck-id-payloads-dataset-types-num', cols.length === types.length, `${where}`);
  ck.check('tck-id-payloads-dataset-parameter-type-req', types.length > 0, `${where}: no types`);
  ck.check('tck-id-payloads-dataset-types-value', types.every(t => BASIC.has(t)), `${where}: types ${types}`);
}

/* per-metric chronological order within one payload (several values of one metric must be in time order) */
function checkOrder(ms, ck, id, where) {
  const last = new Map();
  for (const m of ms) {
    if (m.is_historical) { continue; }
    const k = m.name ?? 'alias:' + m.alias;
    if (last.has(k)) { ck.check(id, (m.timestamp ?? 0) >= last.get(k), `${where}: ${k} out of order`); }
    last.set(k, m.timestamp ?? 0);
  }
  ck.check(id, true);
}

function checkPublish(s, e, ck, { group, skew, tol, ncmdAt }) {
  const parts = e.topic.split('/');
  const [, g, type, edge, device] = parts;
  if (g !== group || edge !== s.edge) { return; }
  const where = `${type} ${edge}${device ? '/' + device : ''}`;
  const isDev = ['DBIRTH', 'DDEATH', 'DDATA', 'DCMD'].includes(type);
  ck.check('tck-id-topic-structure', parts.length === (isDev ? 5 : 4) && parts[0] === NS, e.topic);
  ck.check('tck-id-topic-structure-namespace-a', parts[0] === NS, e.topic);
  ck.check('tck-id-topic-structure-namespace-valid-group-id', ID_OK(g), g);
  ck.check('tck-id-topic-structure-namespace-valid-edge-node-id', ID_OK(edge), edge);
  if (isDev) {
    ck.check('tck-id-topic-structure-namespace-device-id-associated-message-types', parts.length === 5 && !!device, e.topic);
    ck.check('tck-id-topic-structure-namespace-valid-device-id', ID_OK(device), e.topic);
  } else {
    ck.check('tck-id-topic-structure-namespace-device-id-non-associated-message-types', parts.length === 4, e.topic);
  }
  let p = null;
  try { p = decode(e.payload); } catch { /* below */ }
  const payloadId = { NBIRTH: 'tck-id-message-flow-edge-node-birth-publish-nbirth-payload', DBIRTH: 'tck-id-message-flow-device-birth-publish-dbirth-payload' }[type];
  if (payloadId) { ck.check(payloadId, !!p, where + ': not a Sparkplug protobuf'); }
  if (!p) { ck.check('tck-id-topic-structure', false, where + ': undecodable payload'); return; }
  const ms = p.metrics || [];
  const qos0 = e.qos === 0, noRetain = e.retain === false;
  const qr = (qid, rid, ...more) => { ck.check(qid, qos0, `${where} qos ${e.qos}`); ck.check(rid, noRetain, `${where} retain`); for (const id of more) { ck.check(id, qos0 && noRetain, `${where} qos ${e.qos} retain ${e.retain}`); } };

  /* seq: one counter per edge node session, NBIRTH 0, then +1 mod 256 */
  const seqStep = (ids) => {
    ck.check('tck-id-payloads-sequence-num-always-included', has(p, 'seq'), where + ': no seq');
    if (!has(p, 'seq')) { return; }
    const want = s.seq === null ? null : (s.seq + 1) % 256;
    for (const id of ids) { ck.check(id, p.seq >= 0 && p.seq <= 255 && (want === null || p.seq === want), `${where}: seq ${p.seq}, expected ${want}`); }
    ck.check('tck-id-payloads-sequence-num-incrementing', want === null || p.seq === want, `${where}: seq ${p.seq}, expected ${want}`);
    s.seq = p.seq;
  };

  if (type === 'NBIRTH') {
    const rebirth = s.nbirths.length > 0;
    s.nbirths.push({ at: e.at, p, dbirths: [] });
    s.seq = null; s.devices = new Map(); s.nodeAliases = new Map(); s.nodeNames = new Set(); s.templates = new Map(); s.dataSinceBirth = false; s.allAliases = new Set();
    ck.check('tck-id-topics-nbirth-topic', parts.length === 4, e.topic);
    ck.check('tck-id-message-flow-edge-node-birth-publish-nbirth-topic', parts.length === 4 && edge === s.edge, e.topic);
    ck.check('tck-id-message-flow-edge-node-birth-publish-connect', !!s.connect, where);
    ck.check('tck-id-principles-birth-certificates-order', rebirth || s.pubs.length === 0, `${where}: ${s.pubs.length} messages before the first NBIRTH`);
    qr('tck-id-message-flow-edge-node-birth-publish-nbirth-qos', 'tck-id-message-flow-edge-node-birth-publish-nbirth-retained', 'tck-id-topics-nbirth-mqtt', 'tck-id-payloads-nbirth-qos', 'tck-id-payloads-nbirth-retain');
    ck.check('tck-id-topics-nbirth-seq-num', p.seq === 0, `${where}: seq ${p.seq}`);
    ck.check('tck-id-payloads-nbirth-seq', has(p, 'seq') && p.seq >= 0 && p.seq <= 255, `${where}: seq ${p.seq}`);
    ck.check('tck-id-payloads-sequence-num-req-nbirth', has(p, 'seq') && p.seq >= 0 && p.seq <= 255, `${where}: seq ${p.seq}`);
    ck.check('tck-id-message-flow-edge-node-birth-publish-nbirth-payload-seq', has(p, 'seq') && p.seq >= 0 && p.seq <= 255, `${where}: seq ${p.seq}`);
    s.seq = p.seq ?? null;
    checkTimestamp(ck, { present: ['tck-id-topics-nbirth-timestamp', 'tck-id-payloads-nbirth-timestamp'], utc: ['tck-id-payloads-timestamp-in-UTC'] }, p.timestamp, e.at, skew, where);
    const bd = ms.find(m => m.name === 'bdSeq');
    ck.check('tck-id-topics-nbirth-bdseq-included', !!bd, where);
    ck.check('tck-id-payloads-nbirth-bdseq', !!bd, where);
    ck.check('tck-id-message-flow-edge-node-birth-publish-nbirth-payload-bdSeq', !!bd && bd.datatype === DT.Int64 && bd.long_value === s.bdSeq, `${where}: bdSeq ${bd?.long_value} (datatype ${bd?.datatype}), Will had ${s.bdSeq}`);
    ck.check('tck-id-topics-nbirth-bdseq-matching', bd?.long_value === s.bdSeq, `${where}: bdSeq ${bd?.long_value}, Will had ${s.bdSeq}`);
    ck.check('tck-id-payloads-nbirth-bdseq-repeat', bd?.long_value === s.bdSeq, `${where}: bdSeq ${bd?.long_value}, Will had ${s.bdSeq}`);
    ck.check('tck-id-payloads-ndeath-bdseq', bd?.long_value === s.bdSeq, `${where}: bdSeq ${bd?.long_value}, Will had ${s.bdSeq}`);
    if (rebirth) { ck.check('tck-id-operational-behavior-data-commands-rebirth-action-3', bd?.long_value === s.bdSeq, `${where}: rebirth bdSeq ${bd?.long_value}, Will had ${s.bdSeq}`); }
    const rb = ms.find(m => m.name === 'Node Control/Rebirth');
    const rbOk = !!rb && rb.datatype === DT.Boolean && rb.boolean_value === false;
    for (const id of ['tck-id-topics-nbirth-rebirth-metric', 'tck-id-payloads-nbirth-rebirth-req']) { ck.check(id, rbOk, `${where}: ${JSON.stringify(rb)}`); }
    ck.check('tck-id-operational-behavior-data-commands-rebirth-name', !!rb, where);
    ck.check('tck-id-operational-behavior-data-commands-rebirth-datatype', rb?.datatype === DT.Boolean, `${where}: datatype ${rb?.datatype}`);
    ck.check('tck-id-operational-behavior-data-commands-rebirth-value', rb?.boolean_value === false, `${where}: value ${rb?.boolean_value}`);
    const aliased = ms.some(m => has(m, 'alias'));
    if (aliased) { ck.check('tck-id-operational-behavior-data-commands-rebirth-name-aliases', rb && !has(rb, 'alias'), `${where}: Rebirth alias ${rb?.alias}`); }
    for (const m of ms) {
      checkBirthMetric(s, m, ck, where, { nbirth: true });
      if (has(m, 'alias')) { ck.check('tck-id-payloads-alias-uniqueness', !s.allAliases.has(m.alias), `${where}: alias ${m.alias} reused`); s.allAliases.add(m.alias); s.nodeAliases.set(m.alias, m.name); }
      s.nodeNames.add(m.name);
    }
    checkOrder(ms, ck, 'tck-id-operational-behavior-data-publish-nbirth-order', where);
    /* the NCMD subscription must exist (QoS 1) before the NBIRTH */
    const ncmd = s.subs.find(x => x.beforeBirth && topicMatch(x.topic, `${NS}/${g}/NCMD/${edge}`));
    ck.check('tck-id-message-flow-edge-node-ncmd-subscribe', !!ncmd && ncmd.qos === 1, `${where}: NCMD subscription ${JSON.stringify(ncmd)}`);
    const nc = ncmdAt.get(edge);
    if (rebirth && nc) {
      /* rebirth-action-1: once the NCMD reached the broker, DATA stops (tolerating publishes already in flight) */
      const late = s.pubs.filter(x => x.at > nc + tol && /^(N|D)DATA$/.test(x.type));
      ck.check('tck-id-operational-behavior-data-commands-rebirth-action-1', late.length === 0, `${where}: ${late.length} DATA published ${tol} ms or more after the Rebirth NCMD and before the NBIRTH (seq ${late.map(x => x.seq)})`);
      ncmdAt.delete(edge);
    }
    s.pubs.push({ type, at: e.at, seq: p.seq });
    return;
  }

  if (!s.nbirths.length && type !== 'NDEATH') {
    ck.check('tck-id-principles-birth-certificates-order', false, `${where} before any NBIRTH in the session`);
    s.pubs.push({ type, at: e.at, seq: p.seq });
    return;
  }

  switch (type) {
    case 'DBIRTH': {
      ck.check('tck-id-topics-dbirth-topic', parts.length === 5, e.topic);
      ck.check('tck-id-message-flow-device-birth-publish-dbirth-topic', parts.length === 5, e.topic);
      ck.check('tck-id-message-flow-device-birth-publish-nbirth-wait', s.nbirths.length > 0, where);
      ck.check('tck-id-message-flow-device-birth-publish-dbirth-match-edge-node-topic', g === group && edge === s.edge, e.topic);
      qr('tck-id-message-flow-device-birth-publish-dbirth-qos', 'tck-id-message-flow-device-birth-publish-dbirth-retained', 'tck-id-topics-dbirth-mqtt', 'tck-id-payloads-dbirth-qos', 'tck-id-payloads-dbirth-retain');
      ck.check('tck-id-payloads-dbirth-seq', has(p, 'seq'), where);
      seqStep(['tck-id-topics-dbirth-seq', 'tck-id-payloads-dbirth-seq-inc', 'tck-id-message-flow-device-birth-publish-dbirth-payload-seq']);
      checkTimestamp(ck, { present: ['tck-id-topics-dbirth-timestamp', 'tck-id-payloads-dbirth-timestamp'], utc: ['tck-id-payloads-timestamp-in-UTC'] }, p.timestamp, e.at, skew, where);
      const prev = s.devices.get(device);
      /* only the first birth sequence of the session: a device re-born after its DDEATH may follow DATA */
      if (!prev) { ck.check('tck-id-payloads-dbirth-order', !s.dataSinceBirth, `${where}: DBIRTH after NDATA/DDATA in the birth sequence`); }
      if (!s.dataSinceBirth) { s.nbirths.at(-1).dbirths.push(device); }
      const dev = { born: true, aliases: new Map(), names: new Set() };
      if (prev) { for (const a of prev.aliases.keys()) { s.allAliases.delete(a); } }
      for (const m of ms) {
        checkBirthMetric(s, m, ck, where, { nbirth: false });
        if (has(m, 'alias')) { ck.check('tck-id-payloads-alias-uniqueness', !s.allAliases.has(m.alias), `${where}: alias ${m.alias} reused`); s.allAliases.add(m.alias); dev.aliases.set(m.alias, m.name); }
        dev.names.add(m.name);
      }
      checkOrder(ms, ck, 'tck-id-operational-behavior-data-publish-dbirth-order', where);
      s.devices.set(device, dev);
      const sub = s.subs.find(x => topicMatch(x.topic, `${NS}/${g}/DCMD/${edge}/${device}`));
      ck.check('tck-id-message-flow-device-dcmd-subscribe', !!sub && sub.qos === 1, `${where}: DCMD subscription ${JSON.stringify(sub)}`);
      break;
    }
    case 'NDATA': case 'DDATA': {
      const n = type === 'NDATA';
      s.dataSinceBirth = true;
      ck.check(n ? 'tck-id-topics-ndata-topic' : 'tck-id-topics-ddata-topic', parts.length === (n ? 4 : 5), e.topic);
      qr(n ? 'tck-id-topics-ndata-mqtt' : 'tck-id-topics-ddata-mqtt', n ? 'tck-id-payloads-ndata-retain' : 'tck-id-payloads-ddata-retain', n ? 'tck-id-payloads-ndata-qos' : 'tck-id-payloads-ddata-qos');
      ck.check(n ? 'tck-id-payloads-ndata-seq' : 'tck-id-payloads-ddata-seq', has(p, 'seq'), where);
      seqStep(n ? ['tck-id-topics-ndata-seq-num', 'tck-id-payloads-ndata-seq-inc'] : ['tck-id-topics-ddata-seq-num', 'tck-id-payloads-ddata-seq-inc']);
      checkTimestamp(ck, { present: n ? ['tck-id-topics-ndata-timestamp', 'tck-id-payloads-ndata-timestamp'] : ['tck-id-topics-ddata-timestamp', 'tck-id-payloads-ddata-timestamp'], utc: ['tck-id-payloads-timestamp-in-UTC'] }, p.timestamp, e.at, skew, where);
      const dev = n ? null : s.devices.get(device);
      ck.check(n ? 'tck-id-payloads-ndata-order' : 'tck-id-payloads-ddata-order', n ? s.nbirths.length > 0 : !!dev?.born, `${where}: DATA before its birth (or after DDEATH)`);
      const aliases = n ? s.nodeAliases : dev?.aliases || new Map();
      const names = n ? s.nodeNames : dev?.names || new Set();
      for (const m of ms) {
        const known = has(m, 'alias') ? aliases.has(m.alias) : names.has(m.name);
        ck.check(n ? 'tck-id-topics-nbirth-metric-reqs' : 'tck-id-topics-dbirth-metric-reqs', known, `${where}: ${m.name ?? 'alias ' + m.alias} not in the birth`);
        ck.check(n ? 'tck-id-operational-behavior-data-publish-nbirth' : 'tck-id-operational-behavior-data-publish-dbirth', known, `${where}: ${m.name ?? 'alias ' + m.alias} not in the birth`);
        const birthAliased = has(m, 'alias') || [...aliases.values()].includes(m.name);
        if (birthAliased) { ck.check('tck-id-payloads-alias-data-cmd-requirement', has(m, 'alias') && !has(m, 'name'), `${where}: ${m.name ?? ''} alias ${m.alias}`); }
        else { ck.check('tck-id-payloads-name-requirement', has(m, 'name'), `${where}: alias-less metric without a name`); }
        ck.check('tck-id-payloads-name-birth-data-requirement', has(m, 'timestamp'), `${where}: ${m.name ?? 'alias ' + m.alias} has no timestamp`);
        if (has(m, 'timestamp')) { ck.check('tck-id-payloads-metric-timestamp-in-UTC', m.timestamp > Date.UTC(2000, 0, 1) && m.timestamp <= e.at + skew, `${where}: metric timestamp ${m.timestamp}`); }
        ck.check('tck-id-payloads-metric-datatype-not-req', !has(m, 'datatype'), `${where}: ${m.name ?? 'alias ' + m.alias} carries datatype ${m.datatype}`);
        checkProperties(m, ck, where, false);
        if (m.template_value) {
          ck.check('tck-id-payloads-template-definition-nbirth-only', m.template_value.is_definition !== true, `${where}: template definition in DATA`);
          checkTemplateInstance(s, m, m.template_value, ck, where, false);
        }
        if (m.dataset_value) { checkDataSet(m.dataset_value, ck, where); }
      }
      checkOrder(ms, ck, n ? 'tck-id-operational-behavior-data-publish-nbirth-order' : 'tck-id-operational-behavior-data-publish-dbirth-order', where);
      break;
    }
    case 'DDEATH': {
      ck.check('tck-id-topics-ddeath-topic', parts.length === 5, e.topic);
      qr('tck-id-topics-ddeath-mqtt', 'tck-id-topics-ddeath-mqtt');
      ck.check('tck-id-payloads-ddeath-seq', has(p, 'seq'), where);
      ck.check('tck-id-payloads-ddeath-seq-number', has(p, 'seq'), where);
      seqStep(['tck-id-topics-ddeath-seq-num', 'tck-id-payloads-ddeath-seq-inc']);
      checkTimestamp(ck, { present: ['tck-id-payloads-ddeath-timestamp'], utc: ['tck-id-payloads-timestamp-in-UTC'] }, p.timestamp, e.at, skew, where);
      const dev = s.devices.get(device);
      if (dev) { dev.born = false; }
      break;
    }
    case 'NDEATH': {
      /* published by the Edge Node itself (intentional disconnect / primary host offline) or as its Will */
      ck.check('tck-id-topics-ndeath-topic', parts.length === 4, e.topic);
      ck.check('tck-id-topics-ndeath-seq', !has(p, 'seq'), where + ' has seq ' + p.seq);
      ck.check('tck-id-payloads-ndeath-seq', !has(p, 'seq'), where + ' has seq ' + p.seq);
      const bd = ms.find(m => m.name === 'bdSeq');
      ck.check('tck-id-topics-ndeath-payload', ms.length === 1 && !!bd, `${where}: ${ms.map(m => m.name)}`);
      ck.check('tck-id-payloads-ndeath-bdseq', bd?.long_value === s.bdSeq, `${where}: bdSeq ${bd?.long_value}, session ${s.bdSeq}`);
      /* keep the first: after DISCONNECT 0x04 the broker also publishes the Will (a second NDEATH, a moment later) */
      if (!s.ndeath) { s.ndeath = { at: e.at, qos: e.qos, retain: e.retain }; }
      break;
    }
    default: break;
  }
  s.pubs.push({ type, at: e.at, seq: p.seq });
}
