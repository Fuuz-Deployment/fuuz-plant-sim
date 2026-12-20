/* Test harness: start the app on random ports with a temp state file; modbus-serial is the client. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import ModbusRTU from 'modbus-serial';
import { main } from '../src/main.mjs';

export async function startApp(settings = {}, device = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'distillery-'));
  const ctx = await main({ env: { STATE_FILE: path.join(tmp, 'c.json'), UI_PORT: '0', UI_HOST: '127.0.0.1' }, handleSignals: false, protocolPort: 0, protocolHost: '127.0.0.1' });
  if (Object.keys(settings).length) { ctx.sim.setSettings(settings); }
  if (Object.keys(device).length) { ctx.sim.setDevice(device); }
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
  const api = (m, p, b) => fetch(`http://127.0.0.1:${ctx.port}${p}`, { method: m, headers: { 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }).then(async r => ({ status: r.status, body: await r.json() }));
  return { ...ctx, client, stop, api };
}

export const sleep = ms => new Promise(r => setTimeout(r, ms));
export const until = async (fn, ms = 8000, step = 50) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) { return v; } if (Date.now() - t0 > ms) { throw new Error('timed out waiting'); } await sleep(step); } };

/* decoders independent of the app's own encoder */
export const f32 = (arr, i) => { const b = Buffer.alloc(4); b.writeUInt16BE(arr[i + 1], 0); b.writeUInt16BE(arr[i], 2); return b.readFloatBE(0); };    /* low word first */
export const f32hi = (arr, i) => { const b = Buffer.alloc(4); b.writeUInt16BE(arr[i], 0); b.writeUInt16BE(arr[i + 1], 2); return b.readFloatBE(0); };
export const u32 = (arr, i) => ((arr[i + 1] << 16) | arr[i]) >>> 0;
export const toF32 = v => { const b = Buffer.alloc(4); b.writeFloatBE(v, 0); return [b.readUInt16BE(2), b.readUInt16BE(0)]; };    /* [low, high] */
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

/* the Fuuz blocks of README "## Fuuz subscriptions" */
export const BLOCKS = {
  COOK: { registerType: 'Input Register', address: 0, length: 20 },
  FERM: { registerType: 'Input Register', address: 100, length: 12 },
  STILL: { registerType: 'Input Register', address: 200, length: 16 },
  SPIRIT: { registerType: 'Input Register', address: 300, length: 14 },
  WHSE: { registerType: 'Input Register', address: 400, length: 16 },
  BOTTLE: { registerType: 'Input Register', address: 500, length: 18 },
  PLANT: { registerType: 'Input Register', address: 600, length: 10 },
  STATUS: { registerType: 'Discrete Input', address: 0, length: 16 }
};

export async function readBlock(c, b) {
  if (b.registerType === 'Input Register') { return (await c.readInputRegisters(b.address, b.length)).data; }
  if (b.registerType === 'Holding Register') { return (await c.readHoldingRegisters(b.address, b.length)).data; }
  if (b.registerType === 'Discrete Input') { return (await c.readDiscreteInputs(b.address, b.length)).data.slice(0, b.length); }
  return (await c.readCoils(b.address, b.length)).data.slice(0, b.length);
}

/* decode the 20 dashboard points exactly as the README table says */
export async function fuuzPoints(c) {
  const B = {};
  for (const [k, b] of Object.entries(BLOCKS)) { B[k] = await readBlock(c, b); }
  return {
    COOK_State: B.COOK[0], COOK_MashTemp: f32(B.COOK, 2), COOK_Batch: u32(B.COOK, 4),
    FV_Lead: B.FERM[0], FV_LeadState: B.FERM[1], FV_LeadTemp: f32(B.FERM, 2), FV_LeadABV: f32(B.FERM, 4),
    DBL_Cut: B.STILL[1], BS_LowWinesProof: f32(B.STILL, 2), DBL_SafeABV: f32(B.STILL, 4),
    SR_PGToday: f32(B.SPIRIT, 0),
    WH_BarrelsFilledToday: B.WHSE[0], WH_BarrelsInBond: u32(B.WHSE, 2), WH_RickhouseTemp: f32(B.WHSE, 4),
    BT_State: B.BOTTLE[0], BT_BPM: f32(B.BOTTLE, 2), BT_OEE: f32(B.BOTTLE, 4),
    PL_AlarmCode: B.PLANT[0],
    PL_Running: !!B.STATUS[0], DBL_OnHearts: !!B.STATUS[4]
  };
}
