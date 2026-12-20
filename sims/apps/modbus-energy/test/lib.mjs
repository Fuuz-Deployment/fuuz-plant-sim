/* Test harness: the app on random ports with a temp state file; modbus-serial is the independent client. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import ModbusRTU from 'modbus-serial';
import { main } from '../src/main.mjs';

export const sleep = ms => new Promise(r => setTimeout(r, ms));

export async function startApp(preset, settings = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'energy-'));
  const ctx = await main({ env: { STATE_FILE: path.join(tmp, 'c.json'), UI_PORT: '0', UI_HOST: '127.0.0.1', PRESET: preset }, handleSignals: false, protocolPort: 0, protocolHost: '127.0.0.1' });
  if (Object.keys(settings).length) { ctx.sim.setSettings(settings); }
  const clients = [];
  const client = async (unit = 1) => {
    const c = new ModbusRTU();
    await c.connectTCP('127.0.0.1', { port: ctx.server.port });
    c.setID(unit); c.setTimeout(2500);
    clients.push(c);
    return c;
  };
  const stop = async () => {
    for (const c of clients) { try { c.close(() => {}); } catch { /* closed */ } }
    await ctx.server.close(); await ctx.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  };
  const api = (m, p, b) => fetch(`http://127.0.0.1:${ctx.port}${p}`, { method: m, headers: { 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }).then(r => r.json());
  return { ...ctx, client, stop, api };
}

/* raw Modbus TCP request → reply PDU (Buffer) or null on timeout; independent of any client library */
export function raw(port, unit, pdu, ms = 1500) {
  return new Promise(res => {
    const s = net.connect(port, '127.0.0.1');
    const head = Buffer.alloc(7);
    head.writeUInt16BE(0x1234, 0); head.writeUInt16BE(0, 2); head.writeUInt16BE(pdu.length + 1, 4); head[6] = unit;
    let buf = Buffer.alloc(0);
    const t = setTimeout(() => { s.destroy(); res(null); }, ms);
    s.on('connect', () => s.write(Buffer.concat([head, pdu])));
    s.on('data', d => { buf = Buffer.concat([buf, d]); if (buf.length >= 6 && buf.length >= 6 + buf.readUInt16BE(4)) { clearTimeout(t); s.destroy(); res(buf.subarray(7, 6 + buf.readUInt16BE(4))); } });
    s.on('error', () => { clearTimeout(t); res(null); });
  });
}

/* word helpers, independent of the app's codec */
export const f32 = ([hi, lo]) => { const b = Buffer.alloc(4); b.writeUInt16BE(hi, 0); b.writeUInt16BE(lo, 2); return b.readFloatBE(0); };
export const i64 = w => { const b = Buffer.alloc(8); w.forEach((x, i) => b.writeUInt16BE(x, i * 2)); return Number(b.readBigInt64BE(0)); };
export const u32 = ([hi, lo]) => hi * 65536 + lo;
export const str = words => words.map(w => String.fromCharCode(w >> 8, w & 0xFF)).join('').replace(/\0+$/g, '');
export const toF32 = v => { const b = Buffer.alloc(4); b.writeFloatBE(v, 0); return [b.readUInt16BE(0), b.readUInt16BE(2)]; };
export const excCode = e => e?.modbusCode ?? (/Exception (\d+)/.exec(e?.message || '') || [])[1];
