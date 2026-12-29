/*
 * sims-e2e-client.cjs: the reading side of sims-e2e.mjs. It runs inside a container set up like the shared Fuuz gateway
 * (plant-floor network, the gateway's DNS and extra_hosts) and reaches every device of a plan the way the Fuuz gateway's
 * driver would: same address, same protocol.
 *
 *   node sims-e2e-client.cjs <plan.json>        prints one line: RESULT <json array of device results>
 *
 * plan.json: { sims: [ { id, devices: [ { id, kind, ... } ] } ] }. Simulators run in parallel, their devices one after
 * another. Kinds: opcua, modbus, eip, mqtt, http, openprotocol, tcp, zpl, weighscale, s7, local (a device on the gateway itself,
 * e.g. an HTTP Server ingest: nothing to reach on the simulator).
 * A device result: { sim, id, kind, target, ok, reads, failed, errors: [..], detail }. Every value read counts in reads
 * or failed; a device passes when nothing failed and something was read.
 */
'use strict';
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const plan = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const HERE = path.dirname(process.argv[2]);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what}: no answer in ${ms / 1000} s`)), ms))]);
const errText = e => (e && (e.message || e.code || String(e))) || 'error';

/* ---------- OPC UA: connect with the device's security settings, the endpoint checked; read every node twice ---------- */
/* One client certificate per application name for the whole run, as a Fuuz gateway keeps one: <plan dir>/pki/<name>.
   sims-e2e.mjs copies that folder in and keeps it from the first run to the last, so every read round presents the
   same certificate. A new certificate per read filled the simulators' pki/trusted (one file, and on macOS one open
   file, per round in omron-nx). */
const clientPkiDir = name => path.join(HERE, 'pki', String(name).replace(/[^\w.-]+/g, '_'));
async function opcua(d, r) {
  const { OPCUAClient, AttributeIds, MessageSecurityMode, SecurityPolicy, OPCUACertificateManager } = require('node-opcua');
  const applicationName = d.applicationName || 'FuuzDeviceGateway';
  const certDir = clientPkiDir(applicationName);
  fs.mkdirSync(certDir, { recursive: true });
  const clientCertificateManager = new OPCUACertificateManager({ rootFolder: certDir, automaticallyAcceptUnknownCertificate: true });
  const c = OPCUAClient.create({
    applicationName, endpointMustExist: true, clientCertificateManager,
    securityMode: MessageSecurityMode[d.securityMode || 'None'], securityPolicy: SecurityPolicy[d.securityPolicy || 'None'],
    connectionStrategy: { maxRetry: 3, initialDelay: 1000, maxDelay: 3000 }, requestedSessionTimeout: 60000
  });
  try {
    await withTimeout(c.connect(d.endpoint), 30000, 'connect ' + d.endpoint);
    const s = await withTimeout(c.createSession(), 20000, 'createSession');
    try {
      for (let pass = 0; pass < 2; pass++) {
        if (pass) { await sleep(3000); }
        const vals = await s.read(d.nodes.map(nodeId => ({ nodeId, attributeId: AttributeIds.Value })));
        vals.forEach((v, i) => {
          if (v.statusCode.name === 'Good') { r.reads++; } else { r.failed++; r.errors.push(`${d.nodes[i]}: ${v.statusCode.name}`); }
          if (pass === 1) { r.sample[d.nodes[i]] = v.value && v.value.value; }
        });
      }
    } finally { await s.close().catch(() => {}); }
  } finally { await c.disconnect().catch(() => {}); await clientCertificateManager.dispose().catch(() => {}); }
}

/* ---------- Modbus TCP: read each configured block twice (FC 1, 2, 3, 4) ---------- */
const FC = { 'Coil': 1, 'Discrete Input': 2, 'Holding Register': 3, 'Input Register': 4 };
function modbusConnect(host, port) {
  return new Promise((res, rej) => {
    const s = net.connect({ host, port });
    s.setNoDelay(true);
    const t = setTimeout(() => { s.destroy(); rej(new Error(`connect ${host}:${port}: timeout`)); }, 8000);
    s.once('connect', () => { clearTimeout(t); res(s); });
    s.once('error', e => { clearTimeout(t); rej(e); });
  });
}
function modbusRead(s, tid, unit, fc, addr, len) {
  return new Promise((res, rej) => {
    const req = Buffer.alloc(12);
    req.writeUInt16BE(tid, 0); req.writeUInt16BE(0, 2); req.writeUInt16BE(6, 4); req.writeUInt8(unit, 6);
    req.writeUInt8(fc, 7); req.writeUInt16BE(addr, 8); req.writeUInt16BE(len, 10);
    let buf = Buffer.alloc(0);
    const t = setTimeout(() => { cleanup(); rej(new Error('no answer in 5 s')); }, 5000);
    const onData = d => {
      buf = Buffer.concat([buf, d]);
      if (buf.length < 7 || buf.length < 6 + buf.readUInt16BE(4)) { return; }
      cleanup();
      if (buf.readUInt16BE(0) !== tid) { return rej(new Error(`transaction id ${buf.readUInt16BE(0)}, sent ${tid}`)); }
      const f = buf.readUInt8(7);
      if (f & 0x80) { return rej(new Error(`exception ${buf.readUInt8(8)}`)); }
      const n = buf.readUInt8(8);
      const want = fc <= 2 ? Math.ceil(len / 8) : len * 2;
      if (n !== want) { return rej(new Error(`byte count ${n}, expected ${want}`)); }
      res(buf.subarray(9, 9 + n));
    };
    const onErr = e => { cleanup(); rej(e); };
    const cleanup = () => { clearTimeout(t); s.off('data', onData); s.off('error', onErr); };
    s.on('data', onData); s.on('error', onErr);
    s.write(req);
  });
}
async function modbus(d, r) {
  const s = await modbusConnect(d.host, d.port);
  let tid = 1;
  try {
    for (let pass = 0; pass < 2; pass++) {
      if (pass) { await sleep(1500); }
      for (const b of d.blocks) {
        const fc = FC[b.registerType];
        const name = `${b.registerType} ${b.address}+${b.length}`;
        if (!fc) { r.failed++; r.errors.push(`${name}: unknown register type`); continue; }
        try {
          const data = await modbusRead(s, tid++, d.unitId ?? 1, fc, b.address, b.length);
          r.reads += b.length;
          if (pass === 1) { r.sample[name] = fc <= 2 ? [...data].map(x => x.toString(2).padStart(8, '0').split('').reverse().join('')).join('').slice(0, b.length) : Array.from({ length: Math.min(b.length, 6) }, (_, i) => data.readUInt16BE(i * 2)); }
        } catch (e) { r.failed += b.length; r.errors.push(`${name}: ${errText(e)}`); }
      }
    }
  } finally { s.destroy(); }
}

/* ---------- EtherNet/IP and S7: the Python clients (pycomm3 + pylogix, python-snap7) ---------- */
function py(args, ms) {
  return new Promise(res => {
    const p = spawn('python3', [path.join(HERE, 'sims-e2e-client.py'), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', x => { out += x; }); p.stderr.on('data', x => { out += x; });
    const t = setTimeout(() => p.kill('SIGKILL'), ms);
    p.on('close', () => { clearTimeout(t); const m = /PYRESULT (.*)/.exec(out); res(m ? JSON.parse(m[1]) : { error: 'no result: ' + out.slice(-800) }); });
  });
}
async function eip(d, r) {
  const x = await py(['eip', JSON.stringify({ ip: d.ip, slot: d.slot ?? 0, tags: d.tags })], 90000);
  if (x.error) { throw new Error(x.error); }
  for (const t of x.tags) {
    for (const client of ['pycomm3', 'pylogix']) {
      const v = t[client];
      if (v && v.ok) { r.reads++; } else { r.failed++; r.errors.push(`${t.tag} (${client}): ${v ? v.error : 'not read'}`); }
    }
    r.sample[t.tag] = t.pycomm3 && t.pycomm3.value;
  }
  r.detail = x.identity;
}
async function s7(d, r) {
  const x = await py(['s7', JSON.stringify(d)], 60000);
  if (x.error) { throw new Error(x.error); }
  for (const [k, v] of Object.entries(x.checks)) { if (v.ok) { r.reads++; r.sample[k] = v.value; } else { r.failed++; r.errors.push(`${k}: ${v.error}`); } }
}

/* ---------- MQTT: subscribe like the device's subscriptions and wait for a message from this run on each: a live one,
   or a retained one whose JSON timestamp is from after the simulator started (VDA 5050 connection and factsheet are
   published once, retained); a retained message older than that may be left from another run and does not count ---------- */
function fresh(payload, since) {
  if (!since) { return false; }
  try { const j = JSON.parse(payload.toString('utf8')); const t = Date.parse(j.timestamp || j.time || j.ts); return t >= since - 5000; } catch { return false; }
}
async function mqtt(d, r) {
  const m = require('mqtt');
  const c = m.connect(d.brokerUrl, { clientId: 'sims-e2e-' + Math.random().toString(16).slice(2, 10), reconnectPeriod: 0, connectTimeout: 10000 });
  await withTimeout(new Promise((res, rej) => { c.once('connect', res); c.once('error', rej); }), 15000, 'connect ' + d.brokerUrl);
  const got = new Map(d.subs.map(s => [s.id, { live: 0, retained: 0, topic: null }]));
  const match = (filter, topic) => {
    const f = filter.split('/'), t = topic.split('/');
    for (let i = 0; i < f.length; i++) { if (f[i] === '#') { return true; } if (f[i] !== '+' && f[i] !== t[i]) { return false; } }
    return f.length === t.length;
  };
  c.on('message', (topic, payload, packet) => {
    for (const s of d.subs) {
      if (s.topics.some(f => match(f, topic))) { const g = got.get(s.id); if (packet.retain && !fresh(payload, d.since)) { g.retained++; } else { g.live++; g.topic = g.topic || topic; } }
    }
  });
  try {
    await new Promise((res, rej) => c.subscribe([...new Set(d.subs.flatMap(s => s.topics))], { qos: 0 }, e => (e ? rej(e) : res())));
    const t0 = Date.now(), inTime = () => Date.now() - t0 < (d.waitMs || 30000);
    /* some topics only speak when asked: ask as a user does, again while the answer is no (no robot is free yet) */
    for (const call of d.calls || []) {
      const ask = { baseUrl: `http://host.docker.internal:${call.port}`, calls: [call] };
      let a;
      do { a = { reads: 0, failed: 0, errors: [], sample: {} }; await http(ask, a); } while (a.failed && inTime() && await sleep(1000).then(() => true));
      r.reads += a.reads; r.failed += a.failed; r.errors.push(...a.errors); Object.assign(r.sample, a.sample);
    }
    while (inTime() && [...got.values()].some(g => !g.live)) { await sleep(250); }
  } finally { c.end(true); }
  for (const s of d.subs) {
    const g = got.get(s.id);
    if (g.live) { r.reads++; r.sample[s.id] = `${g.live} live messages, e.g. ${g.topic}`; } else { r.failed++; r.errors.push(`${s.id} (${s.topics.join(', ')}): no live message in ${(d.waitMs || 30000) / 1000} s${g.retained ? ` (${g.retained} retained from before it started only)` : ''}`); }
  }
}

/* ---------- HTTP Client: the calls the package's flows make, checked by what the flow expects back ---------- */
async function http(d, r) {
  for (const call of d.calls) {
    const name = `${call.method} ${call.path}`;
    try {
      const res = await fetch(d.baseUrl.replace(/\/+$/, '') + call.path, {
        method: call.method, headers: { ...(d.headers || {}), ...(call.headers || {}) },
        body: call.body === undefined ? undefined : (typeof call.body === 'string' ? call.body : JSON.stringify(call.body)),
        signal: AbortSignal.timeout(call.timeoutMs || 15000)
      });
      const text = await res.text();
      if (res.status < 200 || res.status > 299) { throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`); }
      const why = verdict(call.expect || 'ok', text);
      if (why) { throw new Error(why); }
      r.reads++; r.sample[name] = text.slice(0, 120);
    } catch (e) { r.failed++; r.errors.push(`${name}: ${errText(e)}${e.cause ? ' (' + (e.cause.code || e.cause.message) + ')' : ''}`); }
  }
}
/* null when the body is what the flow wants, else why not */
function verdict(expect, text) {
  const json = () => { try { return JSON.parse(text); } catch { return undefined; } };
  const [kind, arg] = String(expect).split(/:(.*)/s);
  switch (kind) {
    case 'ok': return null;
    case 'json': { const j = json(); if (j === undefined) { return 'not JSON: ' + text.slice(0, 120); } if (j && (j.status === 'error' || j.error)) { return 'error in answer: ' + text.slice(0, 200); } return null; }
    case 'rows': { const j = json(); return Array.isArray(j) && j.length ? null : 'no rows: ' + text.slice(0, 200); }
    case 'promql': { const j = json(); return j && j.status === 'success' && j.data && j.data.result && j.data.result.length ? null : 'no series: ' + text.slice(0, 200); }
    case 'mtconnect': return /<MTConnectStreams[\s>]/.test(text) && !/<MTConnectError[\s>]/.test(text) ? null : 'not an MTConnectStreams document: ' + text.slice(0, 200);
    case 'contains': return text.includes(arg) ? null : `no "${arg}" in: ` + text.slice(0, 200);
    /* a SOAP envelope with no fault, and no BAPI RETURN of type E or A */
    case 'soap': return /<([\w-]+:)?Envelope[\s>]/.test(text) && !/<([\w-]+:)?Fault[\s>]/.test(text) && !/<TYPE>[EA]<\/TYPE>/.test(text) ? null : 'SOAP fault, BAPI error or no envelope: ' + text.slice(0, 300);
    case 'odata': { const j = json(); return j && j.d && (Array.isArray(j.d.results) ? j.d.results.length : true) ? null : 'no OData d.results: ' + text.slice(0, 200); }
    default: return 'unknown expectation ' + expect;
  }
}

/* ---------- Open Protocol (Atlas Copco): MID 0001 start, expect 0002; MID 0060 result subscribe, expect 0005 ---------- */
const opFrame = (mid, data = '') => Buffer.from(String(20 + data.length).padStart(4, '0') + mid + '001' + '0' + '01' + '01' + '    ' + data + '\0', 'latin1');
async function openprotocol(d, r) {
  const s = await modbusConnect(d.host, d.port);
  let buf = '';
  const waitMid = (ms) => new Promise((res, rej) => {
    const t = setTimeout(() => { s.off('data', on); rej(new Error('no answer in ' + ms / 1000 + ' s')); }, ms);
    const on = x => {
      buf += x.toString('latin1');
      const i = buf.indexOf('\0');
      if (i < 0) { return; }
      const f = buf.slice(0, i); buf = buf.slice(i + 1);
      clearTimeout(t); s.off('data', on); res(f);
    };
    s.on('data', on);
  });
  try {
    for (const [mid, want] of [['0001', '0002'], ['0060', '0005']]) {
      s.write(opFrame(mid));
      try {
        const f = await waitMid(5000);
        const got = f.slice(4, 8);
        if (got === want) { r.reads++; r.sample['MID ' + mid] = f.slice(0, 60); } else { r.failed++; r.errors.push(`MID ${mid}: answered MID ${got} ${f.slice(20, 80)}`); }
      } catch (e) { r.failed++; r.errors.push(`MID ${mid}: ${errText(e)}`); }
    }
  } finally { s.destroy(); }
}

async function tcp(d, r) { const s = await modbusConnect(d.host, d.port); s.destroy(); r.reads++; }

/* ---------- ZPL: print a label on the raw port, find it in the printer's API ---------- */
async function zpl(d, r) {
  const nonce = 'E2E' + Date.now().toString(36).toUpperCase();
  const before = await (await fetch(d.api + '/api/labels?limit=1', { signal: AbortSignal.timeout(8000) })).json();
  const since = before.labels && before.labels[0] ? before.labels[0].id : 0;
  const s = await modbusConnect(d.host, d.port);
  await new Promise(res => s.end(`^XA^FO40,40^A0N,40,40^FD${nonce}^FS^XZ`, res));
  r.reads++;
  const t0 = Date.now();
  let found = null;
  while (Date.now() - t0 < 20000 && !found) {
    await sleep(500);
    const j = await (await fetch(`${d.api}/api/labels?since=${since}`, { signal: AbortSignal.timeout(8000) })).json();
    found = (j.labels || []).find(l => JSON.stringify(l).includes(nonce));
  }
  if (found) { r.reads++; r.sample.label = { id: found.id, nonce }; } else { r.failed++; r.errors.push(`label ${nonce} sent to ${d.host}:${d.port} did not show in ${d.api}/api/labels`); }
}

/* ---------- weigh scale: MT-SICS (I4, SI, S), the continuous output (frames with a good checksum) and shared data
   (read wt0101 / wt0103, write sp0105 and read it back), each on its own TCP port ---------- */
function lineReader(s) {
  let buf = '';
  const lines = [], waiters = [];
  s.setEncoding('latin1');
  s.on('data', x => { buf += x; let i; while ((i = buf.indexOf('\r\n')) >= 0) { lines.push(buf.slice(0, i)); buf = buf.slice(i + 2); } while (waiters.length && lines.length) { waiters.shift()(lines.shift()); } });
  return (line, ms = 5000) => new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`${line}: no answer in ${ms / 1000} s`)), ms);
    waiters.push(l => { clearTimeout(t); res(l); });
    s.write(line + '\r\n');
  });
}
async function weighscale(d, r) {
  const check = (what, line, re) => { if (re.test(line)) { r.reads++; r.sample[what] = line; } else { r.failed++; r.errors.push(`${what}: ${line}`); } };
  const sics = await modbusConnect(d.host, d.sics);
  try {
    const ask = lineReader(sics);
    check('I4', await ask('I4'), /^I4 A "[^"]+"$/);
    check('SI', await ask('SI'), /^S [SD] +-?\d+(\.\d+)? \S+$/);
    check('S', await ask('S', 8000), /^S S +-?\d+(\.\d+)? \S+$/);
  } catch (e) { r.failed++; r.errors.push('MT-SICS: ' + errText(e)); } finally { sics.destroy(); }
  try {
    const c = await modbusConnect(d.host, d.continuous);
    let buf = Buffer.alloc(0);
    c.on('data', x => { buf = Buffer.concat([buf, x]); });
    await sleep(1000);
    c.destroy();
    const frames = [];
    for (let i = buf.indexOf(2); i >= 0 && i + 18 <= buf.length; i = buf.indexOf(2, i + 18)) { frames.push(buf.subarray(i, i + 18)); }
    const good = frames.filter(f => f[16] === 0x0d && (f.reduce((a, b) => a + b, 0) & 0x7f) === 0);
    if (frames.length >= 5 && good.length === frames.length) { r.reads++; r.sample.continuous = `${frames.length} frames in 1 s, checksums good, weight ${good[good.length - 1].toString('latin1', 4, 10)}`; }
    else { r.failed++; r.errors.push(`continuous: ${frames.length} frames, ${frames.length - good.length} bad`); }
  } catch (e) { r.failed++; r.errors.push('continuous: ' + errText(e)); }
  const sd = await modbusConnect(d.host, d.shared);
  try {
    const ask = lineReader(sd);
    check('read wt0101 wt0103', await ask('read wt0101 wt0103'), /^00R\d{3}~-?\d+(\.\d+)?~\S+~\S+~~$/);
    const before = await ask('read sp0105');
    check('read sp0105', before, /^00R\d{3}~\d+(\.\d+)?~\S+~$/);
    const v = before.split('~')[1];
    check('write sp0105', await ask(`write sp0105=${v}`), /^00R\d{3}~OK~$/);
    check('read back sp0105', await ask('read sp0105'), new RegExp(`^00R\\d{3}~${v.replace('.', '\\.')}~`));
  } catch (e) { r.failed++; r.errors.push('shared data: ' + errText(e)); } finally { sd.destroy(); }
}

const KINDS = { opcua, modbus, eip, s7, mqtt, http, openprotocol, tcp, zpl, weighscale };

async function runDevice(simId, d, since) {
  d = { since, ...d };
  const r = { sim: simId, id: d.id, kind: d.kind, target: d.target, ok: false, reads: 0, failed: 0, errors: [], sample: {}, ms: 0 };
  const t0 = Date.now();
  if (d.kind === 'local') { r.ok = true; r.detail = d.note; return r; }
  try {
    const fn = KINDS[d.kind];
    if (!fn) { throw new Error('no client for kind ' + d.kind); }
    await withTimeout(fn(d, r), d.timeoutMs || 180000, d.kind + ' ' + d.target);
  } catch (e) { r.failed = Math.max(r.failed, 1); r.errors.push(errText(e)); }
  r.ms = Date.now() - t0;
  r.ok = r.failed === 0 && r.reads > 0;
  return r;
}

(async () => {
  const results = [];
  await Promise.all(plan.sims.map(async sim => { for (const d of sim.devices) { results.push(await runDevice(sim.id, d, sim.since)); } }));
  console.log('RESULT ' + JSON.stringify(results));
  process.exit(0);
})().catch(e => { console.log('RESULT ' + JSON.stringify([{ sim: '*', id: '*', ok: false, failed: 1, reads: 0, errors: [errText(e)] }])); process.exit(1); });
