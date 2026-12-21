/* Test helpers: start the app on free ports, a raw EtherNet/IP client for byte-level checks, the Python venv. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { main } from '../src/main.ts';

export async function start(extra = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'enip-test-'));
  const ctx = await main({
    env: { STATE_FILE: path.join(tmp, 'config.json'), UI_PORT: '0', UI_HOST: '127.0.0.1', PRESET: extra.preset || 'ab-1756-l83e' },
    handleSignals: false, protocolPort: extra.port ?? 0, protocolHost: '127.0.0.1', udp: extra.udp ?? true
  });
  ctx.sim.setSettings({ emptySlotDelayMs: 300 });
  const base = `http://127.0.0.1:${ctx.port}`;
  const api = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  return { ...ctx, port: ctx.server.port, api, stop: async () => { await ctx.close(); fs.rmSync(tmp, { recursive: true, force: true }); } };
}

/* ── raw client ── */

export const sleep = ms => new Promise(r => setTimeout(r, ms));

export function sym(...names) {
  const parts = [];
  for (const n of names) {
    if (typeof n === 'number') { parts.push(n < 256 ? Buffer.from([0x28, n]) : Buffer.from([0x29, 0, n & 0xFF, n >> 8])); continue; }
    const b = Buffer.from(n, 'latin1');
    parts.push(Buffer.from([0x91, b.length]), b, b.length & 1 ? Buffer.from([0]) : Buffer.alloc(0));
  }
  return Buffer.concat(parts);
}

export function request(service, pathBuf, data = Buffer.alloc(0)) {
  return Buffer.concat([Buffer.from([service, pathBuf.length / 2]), pathBuf, data]);
}

export const u16 = v => { const b = Buffer.alloc(2); b.writeUInt16LE(v); return b; };
export const u32 = v => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); return b; };

export class RawClient {
  constructor(port, host = '127.0.0.1') { this.port = port; this.host = host; this.buf = Buffer.alloc(0); this.waiters = []; this.closed = false; this.session = 0; this.seq = 0; }
  connect() {
    return new Promise((res, rej) => {
      let up = false;
      this.sock = net.connect(this.port, this.host, () => { up = true; res(this); });
      this.sock.on('data', d => { this.buf = Buffer.concat([this.buf, d]); this.drain(); });
      this.sock.on('close', () => { this.closed = true; for (const w of this.waiters.splice(0)) { clearTimeout(w.t); w.res(null); } if (!up) { rej(new Error('connection closed before connect')); } });
      this.sock.on('error', e => { if (!up) { rej(e); } });
    });
  }
  drain() {
    while (this.buf.length >= 24) {
      const len = this.buf.readUInt16LE(2);
      if (this.buf.length < 24 + len) { return; }
      const f = this.buf.subarray(0, 24 + len); this.buf = this.buf.subarray(24 + len);
      const w = this.waiters.shift();
      if (w) { clearTimeout(w.t); w.res(f); }
    }
  }
  send(cmd, body = Buffer.alloc(0), context = Buffer.from('testctx1'), timeout = 5000) {
    const h = Buffer.alloc(24);
    h.writeUInt16LE(cmd, 0); h.writeUInt16LE(body.length, 2); h.writeUInt32LE(this.session, 4); context.copy(h, 12);
    return new Promise(res => {
      const w = { res, t: setTimeout(() => { this.waiters.splice(this.waiters.indexOf(w), 1); res('TIMEOUT'); }, timeout) };
      this.waiters.push(w);
      this.sock.write(Buffer.concat([h, body]));
    });
  }
  async register() { const r = await this.send(0x65, Buffer.from([1, 0, 0, 0])); this.session = r.readUInt32LE(4); return r; }
  /* SendRRData with one CIP message; returns { frame, cip } */
  async rr(cip, timeout) {
    const body = Buffer.concat([u32(0), u16(10), u16(2), u16(0), u16(0), u16(0xB2), u16(cip.length), cip]);
    const f = await this.send(0x6F, body, undefined, timeout);
    if (!f || f === 'TIMEOUT') { return { frame: f, cip: null }; }
    return { frame: f, cip: f.length > 40 ? f.subarray(40) : null, status: f.readUInt32LE(8) };
  }
  /* Unconnected Send wrapper to 1,<slot> */
  ucmm(cip, slot = 0, tick = 0x0A, ticks = 0x05) {
    const pad = cip.length & 1 ? Buffer.from([0]) : Buffer.alloc(0);
    return request(0x52, Buffer.from([0x20, 0x06, 0x24, 0x01]), Buffer.concat([Buffer.from([tick, ticks]), u16(cip.length), cip, pad, Buffer.from([1, 0, 0x01, slot])]));
  }
  forwardOpen({ size = 504, large = false, slot = 0, serial = 0x1234, vendor = 0x1337, orig = 42, path } = {}) {
    const cpath = path || Buffer.from([0x01, slot, 0x20, 0x02, 0x24, 0x01]);
    const parts = [Buffer.from([0x0A, 0x0E]), u32(0), u32(0x12345678), u16(serial), u16(vendor), u32(orig), Buffer.from([3, 0, 0, 0]), u32(2000000)];
    if (large) { parts.push(u32((0x4200 << 16) + size), u32(2000000), u32((0x4200 << 16) + size)); } else { parts.push(u16(0x4200 + size), u32(2000000), u16(0x4200 + size)); }
    parts.push(Buffer.from([0xA3, cpath.length / 2]), cpath);
    return request(large ? 0x5B : 0x54, Buffer.from([0x20, 0x06, 0x24, 0x01]), Buffer.concat(parts));
  }
  async open(opts) {
    const r = await this.rr(this.forwardOpen(opts));
    if (r.cip && r.cip[2] === 0) { this.otId = r.cip.readUInt32LE(4); this.toId = r.cip.readUInt32LE(8); }
    return r;
  }
  async unit(cip, seq = ++this.seq) {
    const body = Buffer.concat([u32(0), u16(0), u16(2), u16(0xA1), u16(4), u32(this.otId), u16(0xB1), u16(cip.length + 2), u16(seq), cip]);
    const f = await this.send(0x70, body);
    if (!f || f === 'TIMEOUT') { return { frame: f, cip: null }; }
    return { frame: f, status: f.readUInt32LE(8), connId: f.length > 40 ? f.readUInt32LE(36) : null, seq: f.length > 46 ? f.readUInt16LE(44) : null, cip: f.length > 46 ? f.subarray(46) : null };
  }
  close() { this.sock?.destroy(); }
}

/* the Python venv with pylogix / pycomm3 (.venv-test), or SIMS_PYTHON */
export function findPython() {
  if (process.env.SIMS_PYTHON && fs.existsSync(process.env.SIMS_PYTHON)) { return process.env.SIMS_PYTHON; }
  const sims = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  for (const p of [path.join(sims, '.venv-test', 'Scripts', 'python.exe'), path.join(sims, '.venv-test', 'bin', 'python')]) { if (fs.existsSync(p)) { return p; } }
  return null;
}
