/* Test helpers: start a persona on random ports, clients for both faces, the Python test venv. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import ModbusRTU from 'modbus-serial';
import * as opcua from 'node-opcua';
import { main } from '../src/main.ts';

const { OPCUAClient, OPCUACertificateManager, MessageSecurityMode, SecurityPolicy, UserTokenType, AttributeIds, StatusCodes } = opcua;

export const sleep = ms => new Promise(r => setTimeout(r, ms));
export const until = async (fn, ms = 8000, step = 100) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v || Date.now() - t0 > ms) { return v; } await sleep(step); } };
/* after setSettings: wait out the OPC UA server's restart debounce (300 ms), then its queued stop/start, so the next
   connection reaches the restarted server, not the old one about to close (a fixed sleep was too short on Windows CI) */
export const settled = async p => { await sleep(500); let q; do { q = p.opcua.queue; await q; } while (q !== p.opcua.queue); };
export const portOpen = port => new Promise(r => { const c = net.connect(port, '127.0.0.1'); c.once('connect', () => { c.destroy(); r(true); }); c.once('error', () => r(false)); });

/* the simulator test users of the presets (tools/make-preset.mjs) */
export const OPERATOR = { userName: 'fuuzgw', password: 'PlantSim2026' };
export const OBSERVER = { userName: 'viewer', password: 'ViewOnly2026' };

export async function start(preset = 'omron-nx102-9000', { settings, device } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'omron-'));
  const ctx = await main({ env: { STATE_FILE: path.join(tmp, 'c.json'), UI_PORT: '0', UI_HOST: '127.0.0.1', PRESET: preset }, handleSignals: false, modbusPort: 0, opcuaPort: 0, protocolHost: '127.0.0.1' });
  /* deterministic: the state model stays where a test puts it */
  ctx.sim.setState('Running', true);
  if (settings) { ctx.sim.setSettings(settings); }
  if (device) { ctx.sim.setDevice(device); }
  const base = `http://127.0.0.1:${ctx.port}`;
  const api = (m, p, b) => fetch(base + p, { method: m, headers: { 'content-type': 'application/json' }, body: b === undefined ? undefined : JSON.stringify(b) }).then(r => r.json());
  const mbs = [];
  const mb = async (unit = 1, timeout = 1500) => {
    const c = new ModbusRTU();
    await c.connectTCP('127.0.0.1', { port: ctx.modbus.port });
    c.setID(unit); c.setTimeout(timeout);
    mbs.push(c);
    return c;
  };
  return {
    ...ctx, tmp, base, api, mb,
    stop: async () => {
      for (const c of mbs) { try { c.close(() => {}); } catch { /* closed */ } }
      await ctx.shutdown();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };
}

/* client PKIs (making a client certificate takes a moment): one shared, or a fresh one by name */
const pkis = new Map();
const clientPki = async (name = 'shared') => {
  if (!pkis.has(name)) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omron-client-pki-'));
    const m = new OPCUACertificateManager({ rootFolder: dir, automaticallyAcceptUnknownCertificate: true });
    await m.initialize();
    pkis.set(name, { m, dir });
  }
  return pkis.get(name).m;
};
export async function disposeClients() {
  for (const name of [...pkis.keys()]) { await disposeClient(name); }
}
/* one client PKI by name: its certificate manager disposed (its folder watchers closed) and its folder deleted */
export async function disposeClient(name) {
  const p = pkis.get(name);
  if (!p) { return; }
  pkis.delete(name);
  try { await p.m.dispose(); } catch { /* gone */ }
  fs.rmSync(p.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
/* the client certificate a client PKI presents (base64 of its DER, as in a .pem), once a client has made it */
export const clientCertificateBase64 = name => {
  const p = pkis.get(name);
  const pem = p ? fs.readFileSync(path.join(p.dir, 'own', 'certs', 'client_certificate.pem'), 'utf8') : '';
  return pem.replace(/-----[^-]+-----|\s+/g, '');
};

export async function ua(p, { user = OPERATOR, mode = 'SignAndEncrypt', policy = 'Basic256Sha256', anonymous = false, pki: pkiName } = {}) {
  const client = OPCUAClient.create({
    applicationName: 'omron-nx-test', endpointMustExist: false, connectionStrategy: { maxRetry: 0, initialDelay: 100, maxDelay: 200 }, requestedSessionTimeout: 30000,
    securityMode: MessageSecurityMode[mode], securityPolicy: SecurityPolicy[policy], clientCertificateManager: await clientPki(pkiName)
  });
  let session;
  try {
    await client.connect(`opc.tcp://127.0.0.1:${p.opcua.port}/`);
    session = await client.createSession(anonymous ? { type: UserTokenType.Anonymous } : { type: UserTokenType.UserName, ...user });
  } catch (e) { try { await client.disconnect(); } catch { /* gone */ } throw e; }
  return {
    client, session,
    read: nodeId => session.read({ nodeId, attributeId: AttributeIds.Value }),
    value: async nodeId => { const dv = await session.read({ nodeId, attributeId: AttributeIds.Value }); if (dv.statusCode !== StatusCodes.Good) { throw new Error(nodeId + ': ' + dv.statusCode.name); } return dv.value.value; },
    write: (nodeId, dataType, value) => session.write({ nodeId, attributeId: AttributeIds.Value, value: { value: { dataType, value } } }),
    close: async () => { try { await session.close(); } catch { /* gone */ } try { await client.disconnect(); } catch { /* gone */ } }
  };
}

/* decoders independent of the app's encoder: Omron memory order, lower word at the lower register */
export const f32 = (r, i) => { const b = Buffer.alloc(4); b.writeUInt16BE(r[i + 1], 0); b.writeUInt16BE(r[i], 2); return b.readFloatBE(0); };
export const f64 = (r, i) => { const b = Buffer.alloc(8); for (let k = 0; k < 4; k++) { b.writeUInt16BE(r[i + 3 - k], k * 2); } return b.readDoubleBE(0); };
export const u32 = (r, i) => ((r[i + 1] << 16) | r[i]) >>> 0;
export const toF32 = v => { const b = Buffer.alloc(4); b.writeFloatBE(v, 0); return [b.readUInt16BE(2), b.readUInt16BE(0)]; };

/* raw Modbus request → { fc, data } or null on timeout */
export function raw(port, pdu, unit = 1, ms = 1000) {
  return new Promise(res => {
    const s = net.connect(port, '127.0.0.1');
    const t = setTimeout(() => { s.destroy(); res(null); }, ms);
    let buf = Buffer.alloc(0);
    s.on('connect', () => { const h = Buffer.alloc(7); h.writeUInt16BE(0x0102, 0); h.writeUInt16BE(0, 2); h.writeUInt16BE(pdu.length + 1, 4); h[6] = unit; s.write(Buffer.concat([h, Buffer.from(pdu)])); });
    s.on('data', d => { buf = Buffer.concat([buf, d]); if (buf.length >= 6 && buf.length >= 6 + buf.readUInt16BE(4)) { clearTimeout(t); s.destroy(); res({ tid: buf.readUInt16BE(0), unit: buf[6], fc: buf[7], data: buf.subarray(8) }); } });
    s.on('error', () => { clearTimeout(t); res(null); });
    s.on('close', () => { clearTimeout(t); res(null); });
  });
}

/* the Python test venv (.venv-test) or SIMS_PYTHON, when it has the module */
export function python(mod) {
  const root = fileURLToPath(new URL('../../../.venv-test/', import.meta.url));
  const cands = [process.env.SIMS_PYTHON, path.join(root, 'Scripts', 'python.exe'), path.join(root, 'bin', 'python')].filter(p => p && fs.existsSync(p));
  return cands.find(p => spawnSync(p, ['-I', '-c', 'import ' + mod], { encoding: 'utf8' }).status === 0) || null;
}

/* run a python script (async, so the server keeps running); its last stdout line is JSON */
export function runPy(py, script, args = [], ms = 60000) {
  return new Promise((resolve, reject) => {
    const p = spawn(py, ['-I', '-c', script, ...args.map(String)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err += d; });
    const t = setTimeout(() => { p.kill(); reject(new Error('python timed out: ' + err)); }, ms);
    p.on('close', code => {
      clearTimeout(t);
      const line = out.trim().split(/\r?\n/).pop();
      try { resolve(JSON.parse(line)); } catch { reject(new Error(`python exit ${code}: ${err || out}`)); }
    });
  });
}
