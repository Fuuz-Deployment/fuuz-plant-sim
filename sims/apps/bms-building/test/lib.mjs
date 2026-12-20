/* Test harness: start the app on random ports with a temp state file; modbus-serial and node-opcua are the clients. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import ModbusRTU from 'modbus-serial';
import * as opcua from 'node-opcua';
import { main } from '../src/main.mjs';

const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

export async function startApp({ preset = 'acme-columbus-b1-july', settings = {}, opcua: withOpcua = true } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bms-'));
  const opcuaPort = await freePort();
  const ctx = await main({
    env: { STATE_FILE: path.join(tmp, 'c.json'), UI_PORT: '0', UI_HOST: '127.0.0.1', PRESET: preset, PKI_DIR: path.join(tmp, 'pki') },
    handleSignals: false, protocolPort: 0, protocolHost: '127.0.0.1', opcuaPort
  });
  if (!withOpcua) { await ctx.opcua.stop(); }
  ctx.sim.setRandomFaults([]);
  ctx.sim.setSettings({ autoFaults: false, ...settings });
  const clients = [];
  const client = async (unit = 1) => {
    const c = new ModbusRTU();
    await c.connectTCP('127.0.0.1', { port: ctx.modbus.port });
    c.setID(unit); c.setTimeout(2000);
    clients.push(c);
    return c;
  };
  const stop = async () => {
    for (const c of clients) { try { c.close(() => {}); } catch { /* closed */ } }
    await ctx.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  };
  const val = id => ctx.sim.get(id)?.value;
  /* plant clock */
  const clock = () => ctx.sim.model.clock();
  const minute = () => { const d = clock(); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
  const fast = (tf = 1800) => ctx.sim.setDevice({ timeFactor: tf, updateMs: 200 });
  const opcuaUrl = `opc.tcp://localhost:${opcuaPort}/UA/BMS`;
  return { ...ctx, client, stop, val, clock, minute, fast, opcuaUrl, tmp };
}

export const sleep = ms => new Promise(r => setTimeout(r, ms));
export const until = async (fn, ms = 20000, step = 50) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) { return v; } if (Date.now() - t0 > ms) { throw new Error('timed out waiting'); } await sleep(step); } };
/* run the plant clock forward to a local time (minutes after midnight) on the current or next day */
export async function runTo(app, minuteOfDay, { tf = 3600, ms = 120000 } = {}) {
  const day0 = app.clock().getUTCDate();
  app.fast(tf);
  await until(() => app.minute() >= minuteOfDay || app.clock().getUTCDate() !== day0, ms, 20);
  app.sim.setDevice({ timeFactor: 1, updateMs: 1000 });
  await sleep(300);
}
/* run the plant clock forward by a number of simulated minutes */
export async function runFor(app, minutes, { tf = 1800, ms = 120000 } = {}) {
  const t0 = app.clock().getTime();
  app.fast(tf);
  await until(() => app.clock().getTime() - t0 >= minutes * 60000, ms, 20);
  app.sim.setDevice({ timeFactor: 1, updateMs: 1000 });
  await sleep(300);
}

/* decoders independent of the app's own encoder (32-bit values high word first by default) */
export const f32 = (arr, i) => { const b = Buffer.alloc(4); b.writeUInt16BE(arr[i], 0); b.writeUInt16BE(arr[i + 1], 2); return b.readFloatBE(0); };
export const f32lo = (arr, i) => { const b = Buffer.alloc(4); b.writeUInt16BE(arr[i + 1], 0); b.writeUInt16BE(arr[i], 2); return b.readFloatBE(0); };
export const u32 = (arr, i) => ((arr[i] << 16) | arr[i + 1]) >>> 0;
export const toF32 = v => { const b = Buffer.alloc(4); b.writeFloatBE(v, 0); return [b.readUInt16BE(0), b.readUInt16BE(2)]; };
export const str = words => words.map(w => String.fromCharCode(w >> 8, w & 0xFF)).join('').replace(/\0+$/g, '').replace(/\0/g, '');

/* raw Modbus TCP request → { fc, data } (data = PDU after the function code), or null on timeout */
export function raw(port, pdu, unit = 1, ms = 1000) {
  return new Promise(res => {
    const s = net.connect(port, '127.0.0.1');
    const t = setTimeout(() => { s.destroy(); res(null); }, ms);
    let buf = Buffer.alloc(0);
    s.on('connect', () => { const h = Buffer.alloc(7); h.writeUInt16BE(0x1234, 0); h.writeUInt16BE(0, 2); h.writeUInt16BE(pdu.length + 1, 4); h[6] = unit; s.write(Buffer.concat([h, Buffer.from(pdu)])); });
    s.on('data', d => { buf = Buffer.concat([buf, d]); if (buf.length >= 6 && buf.length >= 6 + buf.readUInt16BE(4)) { clearTimeout(t); s.destroy(); res({ tid: buf.readUInt16BE(0), unit: buf[6], fc: buf[7], data: buf.subarray(8) }); } });
    s.on('error', () => { clearTimeout(t); res(null); });
  });
}

export async function uaOpen(url) {
  const client = opcua.OPCUAClient.create({ endpointMustExist: false, connectionStrategy: { maxRetry: 0, initialDelay: 100, maxDelay: 200 }, requestedSessionTimeout: 30000 });
  await client.connect(url);
  const session = await client.createSession();
  return { client, session, close: async () => { try { await session.close(); } catch { /* gone */ } try { await client.disconnect(); } catch { /* gone */ } } };
}
export { opcua };
