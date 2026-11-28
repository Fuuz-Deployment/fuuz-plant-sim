/* Test harness: start the app on random ports with a temp state file; modbus-serial is the client. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ModbusRTU from 'modbus-serial';
import { main } from '../src/main.mjs';

export async function startApp(settings = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fanuc-'));
  const ctx = await main({ env: { STATE_FILE: path.join(tmp, 'c.json'), UI_PORT: '0', UI_HOST: '127.0.0.1' }, handleSignals: false, protocolPort: 0, protocolHost: '127.0.0.1' });
  if (Object.keys(settings).length) { ctx.sim.setSettings(settings); }
  const clients = [];
  const client = async (unit = 1) => {
    const c = new ModbusRTU();
    await c.connectTCP('127.0.0.1', { port: ctx.server.port });
    c.setID(unit); c.setTimeout(1500);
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

export const sleep = ms => new Promise(r => setTimeout(r, ms));
export const until = async (fn, ms = 4000, step = 50) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) { return v; } if (Date.now() - t0 > ms) { throw new Error('timed out waiting'); } await sleep(step); } };

/* word helpers for the assertions (independent of the app's own encoder) */
export const f32lowFirst = ([lo, hi]) => { const b = Buffer.alloc(4); b.writeUInt16BE(hi, 0); b.writeUInt16BE(lo, 2); return b.readFloatBE(0); };
export const f32highFirst = ([hi, lo]) => f32lowFirst([lo, hi]);
export const toF32Words = (v, lowFirst = true) => { const b = Buffer.alloc(4); b.writeFloatBE(v, 0); const hi = b.readUInt16BE(0), lo = b.readUInt16BE(2); return lowFirst ? [lo, hi] : [hi, lo]; };
export const str = words => words.map(w => String.fromCharCode(w >> 8, w & 0xFF)).join('').replace(/\0+$/g, '').replace(/\0/g, '');

/* pulse a coil (UOP through F[] flags): write ON, wait, write OFF */
export async function pulse(c, addr, ms = 120) { await c.writeCoil(addr, true); await sleep(ms); await c.writeCoil(addr, false); await sleep(60); }
