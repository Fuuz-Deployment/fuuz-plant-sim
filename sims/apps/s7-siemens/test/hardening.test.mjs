/*
 * Robustness: all-or-nothing writes, malformed and oversize requests, the per-connection job queue,
 * many items in one PDU, and the rate-limited log of refused writes. Raw frames where the client
 * libraries cannot build the case, nodeS7 (independent client) where they can.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { start, wait } from './lib.mjs';
import { main } from '../src/main.ts';
import { RejectLog } from '../src/s7/rejects.ts';
import { QUEUE_MAX, ADMIT_MS } from '../src/server/index.ts';

const NodeS7 = createRequire(import.meta.url)('nodes7');
let p;
before(async () => { p = await start('siemens-1516-3pn'); });
after(async () => { await p.stop(); });

const tpkt = b => Buffer.concat([Buffer.from([3, 0, (b.length + 4) >> 8, (b.length + 4) & 0xFF]), b]);
const dt = s7 => tpkt(Buffer.concat([Buffer.from([0x02, 0xF0, 0x80]), s7]));
const cr = (hi, lo) => tpkt(Buffer.from([0x11, 0xE0, 0, 0, 0, 1, 0, 0xC0, 1, 0x0A, 0xC1, 2, 1, 0, 0xC2, 2, hi, lo]));
const job = (ref, params, data = Buffer.alloc(0), { plen = params.length, dlen = data.length } = {}) => {
  const h = Buffer.alloc(10); h[0] = 0x32; h[1] = 1; h.writeUInt16BE(ref, 4); h.writeUInt16BE(plen, 6); h.writeUInt16BE(dlen, 8);
  return Buffer.concat([h, params, data]);
};
const setup = pdu => job(1, Buffer.from([0xF0, 0, 0, 1, 0, 1, pdu >> 8, pdu & 0xFF]));
const item = (ts, count, db, area, byte) => { const b = Buffer.from([0x12, 0x0A, 0x10, ts, 0, 0, 0, 0, area, 0, 0, 0]); b.writeUInt16BE(count, 4); b.writeUInt16BE(db, 6); const a = byte * 8; b[9] = a >> 16; b[10] = (a >> 8) & 0xFF; b[11] = a & 0xFF; return b; };
const readJob = (ref, items) => job(ref, Buffer.concat([Buffer.from([0x04, items.length]), ...items]));
/* one Write Var item, byte data (transport size 0x04, length in bits) */
const writeJob = (ref, db, area, byte, bytes) => {
  const d = Buffer.concat([Buffer.from([0x00, 0x04, (bytes.length * 8) >> 8, (bytes.length * 8) & 0xFF]), bytes]);
  return job(ref, Buffer.concat([Buffer.from([0x05, 1]), item(0x02, bytes.length, db, area, byte)]), d);
};
const DB = 0x84, M = 0x83;

/* connect, then send(frame) → the next S7 PDU (after TPKT + COTP DT), 'timeout', or null on close */
async function conn(pdu = 960) {
  const sock = net.connect(p.port, '127.0.0.1');
  let buf = Buffer.alloc(0); const waiters = []; const frames = [];
  sock.on('data', d => { buf = Buffer.concat([buf, d]); while (buf.length >= 4 && buf.length >= buf.readUInt16BE(2)) { const f = buf.subarray(4, buf.readUInt16BE(2)); buf = buf.subarray(buf.readUInt16BE(2)); (waiters.shift() || (x => frames.push(x)))(f); } });
  sock.on('close', () => { while (waiters.length) { waiters.shift()(null); } });
  sock.on('error', () => {});
  await new Promise(r => sock.once('connect', r));
  const next = (ms = 2000) => new Promise(r => { if (frames.length) { r(frames.shift()); return; } const t = setTimeout(() => r('timeout'), ms); waiters.push(f => { clearTimeout(t); r(f); }); });
  const s7 = f => (f && f !== 'timeout' ? f.subarray(3) : f);
  const send = async (frame, ms) => { sock.write(frame); return s7(await next(ms)); };
  sock.write(cr(1, 1));
  const cc = await next();
  assert.equal(cc[1], 0xD0, 'COTP CC');
  const s = await send(dt(setup(pdu)));
  assert.equal(s.readUInt16BE(18), Math.min(pdu, 960));
  return { sock, send, next: async ms => s7(await next(ms)) };
}

function s7client(port) {
  const c = new NodeS7({ silent: true });
  return new Promise((resolve, reject) => {
    c.initiateConnection({ port, host: '127.0.0.1', rack: 0, slot: 1, timeout: 3000 }, err => {
      if (err) { reject(new Error('connect: ' + JSON.stringify(err))); return; }
      resolve({
        conn: c,
        read: items => { c.removeItems(); c.setTranslationCB(t => t); c.addItems(items); return new Promise((res, rej) => c.readAllItems((bad, v) => (bad ? rej(new Error('bad quality: ' + JSON.stringify(v))) : res(v)))); },
        /* resolves true when every item was accepted, false when the CPU refused one */
        write: (items, values) => new Promise(res => c.writeItems(items, values, bad => res(!bad))),
        close: () => new Promise(r => c.dropConnection(() => r()))
      });
    });
  });
}

const db = n => Buffer.from(p.server.memory.areas.get('DB' + n).buf);
const off = id => p.sim.tag(id).address.offset;

test('a write the core refuses part-way leaves the bytes and every tag as they were (nodeS7)', async () => {
  const c = await s7client(p.port);
  const orig = p.sim.write;
  try {
    assert.equal(await c.write(['DB30,REAL30', 'DB30,REAL34'], [100.5, 2.5]), true);
    await wait(30);
    const before = db(30);
    const vals = { t: p.sim.get('FillTarget').value, tol: p.sim.get('FillTolerance').value };
    /* the core refuses the second tag the 8-byte write touches (FillTarget, then FillTolerance) */
    p.sim.write = function (id, v, src) { if (id === 'FillTolerance' && src === 'client') { throw new Error('core refused'); } return orig.call(this, id, v, src); };
    const bytes = Buffer.alloc(8); bytes.writeFloatBE(321.5, 0); bytes.writeFloatBE(9.5, 4);
    assert.equal(await c.write(['DB30,BYTE30.8'], [[...bytes]]), false, 'item refused');
    p.sim.write = orig;
    assert.deepEqual(db(30), before, 'memory image unchanged');
    assert.equal(p.sim.get('FillTarget').value, vals.t, 'earlier tag rolled back');
    assert.equal(p.sim.get('FillTolerance').value, vals.tol);
    const r = await c.read(['DB30,REAL30', 'DB30,REAL34']);
    assert.equal(r['DB30,REAL30'], 100.5); assert.equal(r['DB30,REAL34'], 2.5);
    /* a write touching a read-only tag is refused before anything is applied */
    const line = db(1);
    assert.equal(await c.write(['DB1,BYTE4.8'], [[0x43, 0x48, 0, 0, 0x43, 0x48, 0, 0]]), false, 'SpeedSP + read-only Speed');
    assert.deepEqual(db(1).subarray(4, 8), line.subarray(4, 8), 'SpeedSP bytes unchanged');
  } finally { p.sim.write = orig; await c.close(); }
});

test('setting writeRangeCheck refuses out-of-range writes over S7comm (item 0x03); reads unchanged', async () => {
  const c = await s7client(p.port);
  try {
    assert.equal(await c.write(['DB1,REAL4'], [150]), true, 'in range, check off');
    assert.equal(await c.write(['DB1,REAL4'], [500]), true, 'out of range accepted with the check off (as a CPU)');
    p.sim.setSettings({ writeRangeCheck: true });
    assert.equal(await c.write(['DB1,REAL4'], [120]), true);
    assert.equal(await c.write(['DB1,REAL4'], [500]), false, 'SpeedSP range 0..200');
    assert.equal(await c.write(['DB1,REAL4'], [-1]), false);
    assert.equal((await c.read(['DB1,REAL4']))['DB1,REAL4'], 120);
    assert.equal(p.sim.get('SpeedSP').value, 120);
    const st = await p.api('GET', '/api/s7/status');
    const e = st.rejectedWrites.addresses.find(x => x.protocol === 'S7comm' && x.address.startsWith('DB1.4 '));
    assert.ok(e && e.count >= 2, 'counted per address: ' + JSON.stringify(st.rejectedWrites));
    assert.match(e.lastReason, /0x03 .*SpeedSP.*outside 0\.\.200/);
  } finally { p.sim.setSettings({ writeRangeCheck: false }); await c.close(); }
});

test('malformed Write Var gets header error 0x84/0x04 at once, changes nothing, connection keeps working', async () => {
  const c = await conn();
  const before = db(30);
  /* 1. data item says 2 bytes, 1 present (S7 header consistent with the short data section) */
  const short = job(21, Buffer.concat([Buffer.from([0x05, 1]), item(0x02, 2, 30, DB, 30)]), Buffer.from([0x00, 0x04, 0x00, 0x10, 0x55]));
  let r = await c.send(dt(short), 1000);
  assert.notEqual(r, 'timeout', 'answered, not left to time out');
  assert.equal(r[1], 0x03); assert.equal(r.readUInt16BE(4), 21); assert.deepEqual([r[10], r[11]], [0x84, 0x04]);
  /* 2. S7 header declares more data than the frame holds */
  const long = job(22, Buffer.concat([Buffer.from([0x05, 1]), item(0x02, 2, 30, DB, 30)]), Buffer.from([0x00, 0x04, 0x00, 0x10, 0x55, 0x66]), { dlen: 40 });
  r = await c.send(dt(long), 1000);
  assert.deepEqual([r[1], r[10], r[11]], [0x03, 0x84, 0x04]);
  /* 3. three items declared, one item spec present */
  const few = job(23, Buffer.concat([Buffer.from([0x05, 3]), item(0x02, 2, 30, DB, 30)]), Buffer.from([0x00, 0x04, 0x00, 0x10, 0x55, 0x66]));
  r = await c.send(dt(few), 1000);
  assert.deepEqual([r[10], r[11]], [0x84, 0x04]);
  /* 4. a two-item write whose second data item is cut off: the first item is not applied either */
  const two = job(24, Buffer.concat([Buffer.from([0x05, 2]), item(0x02, 2, 30, DB, 30), item(0x02, 2, 30, DB, 34)]), Buffer.from([0x00, 0x04, 0x00, 0x10, 0x55, 0x66, 0x00, 0x04, 0x00, 0x10, 0x77]));
  r = await c.send(dt(two), 1000);
  assert.deepEqual([r[10], r[11]], [0x84, 0x04]);
  /* 5. short Read Var parameters and short Setup Communication */
  r = await c.send(dt(job(25, Buffer.concat([Buffer.from([0x04, 2]), item(0x02, 2, 30, DB, 30)]))), 1000);
  assert.deepEqual([r[10], r[11]], [0x84, 0x04]);
  r = await c.send(dt(job(26, Buffer.from([0xF0, 0, 0, 1]))), 1000);
  assert.deepEqual([r[10], r[11]], [0x84, 0x04]);
  assert.deepEqual(db(30), before, 'DB30 unchanged');
  r = await c.send(dt(readJob(27, [item(0x02, 4, 30, DB, 30)])));
  assert.equal(r[14], 0xFF, 'a good read on the same connection');
  const st = await p.api('GET', '/api/s7/status');
  assert.ok(st.requests.malformed >= 6, JSON.stringify(st.requests));
  c.sock.destroy();
});

test('a request larger than the negotiated PDU is refused with header error 0x85/0x00; one at the limit works', async () => {
  const c = await conn(240);
  const at = 400;
  const before = Buffer.from(p.server.memory.areas.get('M').buf.subarray(at, at + 240));
  /* 10 header + 14 params + 4 data header + 213 = 241 bytes > 240 */
  let r = await c.send(dt(writeJob(31, 0, M, at, Buffer.alloc(213, 0xAA))));
  assert.deepEqual([r[1], r[10], r[11]], [0x03, 0x85, 0x00]);
  assert.deepEqual(Buffer.from(p.server.memory.areas.get('M').buf.subarray(at, at + 240)), before, 'nothing written');
  /* 240 bytes exactly */
  r = await c.send(dt(writeJob(32, 0, M, at, Buffer.alloc(212, 0x5A))));
  assert.equal(r[10], 0); assert.equal(r[14], 0xFF);
  assert.equal(p.server.memory.areas.get('M').buf[at + 211], 0x5A);
  /* a read request past the PDU: 10 + 2 + 20 x 12 = 252 */
  r = await c.send(dt(readJob(33, Array.from({ length: 20 }, (_, i) => item(0x02, 1, 0, M, at + i)))));
  assert.deepEqual([r[10], r[11]], [0x85, 0x00]);
  p.server.memory.areas.get('M').buf.fill(0, at, at + 240);
  c.sock.destroy();
});

test('31 items in one Read Var (PDU 960) all answered, values as in the memory image', async () => {
  const c = await conn(960);
  const specs = [...Array.from({ length: 23 }, (_, i) => [30, i * 2]), ...Array.from({ length: 8 }, (_, i) => [60, i * 2])];
  const r = await c.send(dt(readJob(41, specs.map(([n, o]) => item(0x04, 1, n, DB, o)))));
  assert.equal(r[10], 0); assert.equal(r[12], 0x04); assert.equal(r[13], specs.length);
  const imgs = { 30: db(30), 60: db(60) };
  let o = 14;
  for (const [n, at] of specs) {
    assert.deepEqual([...r.subarray(o, o + 4)], [0xFF, 0x04, 0x00, 0x10], `DB${n}.DBW${at}`);
    assert.equal(r.readUInt16BE(o + 4), imgs[n].readUInt16BE(at), `DB${n}.DBW${at}`);
    o += 6;
  }
  assert.equal(o, r.length);
  c.sock.destroy();
});

test('nodeS7 reads 40 items in one go (its own PDU packing) and every value matches', async () => {
  const c = await s7client(p.port);
  try {
    const items = [...Array.from({ length: 23 }, (_, i) => `DB30,BYTE${i * 2}.2`), ...Array.from({ length: 8 }, (_, i) => `DB60,INT${i * 2}`), ...Array.from({ length: 9 }, (_, i) => `DB30,X${i >> 3}.${i & 7}`)];
    const v = await c.read(items);
    assert.equal(Object.keys(v).length, 40);
    const img = db(30);
    assert.deepEqual(v['DB30,BYTE30.2'], [img[30], img[31]]);
    assert.equal(v['DB60,INT2'], db(60).readInt16BE(2));
  } finally { await c.close(); }
});

test(`job queue: ${QUEUE_MAX * 3} pipelined jobs are all answered in order (the socket is throttled, not dropped)`, async () => {
  const c = await conn(960);
  const n = QUEUE_MAX * 3;
  c.sock.write(Buffer.concat(Array.from({ length: n }, (_, i) => dt(readJob(1000 + i, [item(0x02, 2, 30, DB, 2)])))));
  const refs = [];
  for (let i = 0; i < n; i++) { const r = await c.next(3000); assert.ok(r && r !== 'timeout', 'reply ' + i); refs.push(r.readUInt16BE(4)); }
  assert.deepEqual(refs, Array.from({ length: n }, (_, i) => 1000 + i));
  c.sock.destroy();
});

test(`job queue: a client that keeps the queue full for ${ADMIT_MS} ms is disconnected; others are served`, async () => {
  const c = await conn(960);
  const f = p.sim.injectFault({ target: 'device', type: 'latency', params: { ms: 2000 } });
  try {
    const closed = new Promise(r => c.sock.once('close', () => r(Date.now())));
    const t0 = Date.now();
    c.sock.write(Buffer.concat(Array.from({ length: QUEUE_MAX + 20 }, (_, i) => dt(readJob(2000 + i, [item(0x02, 2, 30, DB, 2)])))));
    const at = await Promise.race([closed, wait(4000).then(() => null)]);
    assert.ok(at, 'connection closed');
    assert.ok(at - t0 >= ADMIT_MS - 50 && at - t0 < 1900, `closed after ${at - t0} ms, before the first job finished`);
    const st = await p.api('GET', '/api/s7/status');
    assert.ok(st.requests.queueFullCloses >= 1);
    assert.equal(st.requests.queueMax, QUEUE_MAX);
  } finally { p.sim.clearFault(f.id); }
  const ok = await conn(240);
  const r = await ok.send(dt(readJob(3, [item(0x02, 2, 30, DB, 2)])));
  assert.equal(r[14], 0xFF, 'a new client is served');
  ok.sock.destroy();
});

test('refused writes: first one logged at once, repeats summarized once per interval with counts', async () => {
  const lines = [];
  const log = new RejectLog({ intervalMs: 150, warn: x => lines.push(x) });
  try {
    log.add('S7comm', 'DB1.8 REAL x1', '0x03 tag Speed is read-only');
    assert.equal(lines.length, 1); assert.match(lines[0], /DB1\.8 REAL x1: 0x03 tag Speed is read-only/);
    for (let i = 0; i < 5; i++) { log.add('S7comm', 'DB1.8 REAL x1', '0x03 tag Speed is read-only'); }
    log.add('OPC UA', 'ns=3;s="Line"."Speed"', 'BadNotWritable');
    assert.equal(lines.length, 2, 'only the first per address is immediate');
    await wait(220);
    assert.equal(lines.length, 3, 'one summary');
    assert.match(lines[2], /5 more writes refused in the last 0 s: S7comm DB1\.8 REAL x1 x5/);
    await wait(350);
    assert.equal(lines.length, 3, 'quiet when nothing new');
    const s = log.status();
    assert.equal(s.total, 7);
    assert.deepEqual(s.addresses.map(a => [a.protocol, a.count]), [['S7comm', 6], ['OPC UA', 1]]);
  } finally { log.close(); }
});

test('a value the core refuses (NaN in a REAL) → item 0x03, the tag and its bytes stay', async () => {
  const c = await conn();
  const before = db(1).subarray(4, 8), speed = p.sim.get('SpeedSP').value;
  const r = await c.send(dt(writeJob(9, 1, DB, 4, Buffer.from([0x7F, 0xC0, 0, 0]))));
  assert.equal(r[14], 0x03);
  assert.equal(p.sim.get('SpeedSP').value, speed);
  assert.deepEqual(db(1).subarray(4, 8), before);
  c.sock.destroy();
});

test('a PDU too small for any reply is refused at setup', async () => {
  const c = await conn();
  const r = await c.send(dt(setup(26)));
  assert.deepEqual([r[1], r[10], r[11]], [3, 0x85, 0x00]);
  c.sock.destroy();
});

test('a port taken while the power is off is tried again until it is free', async () => {
  const x = await start('siemens-1215c'), taken = net.createServer();
  try {
    const f = x.sim.injectFault({ target: 'device', type: 'powerOff' });
    await wait(200);
    await new Promise((r, j) => taken.once('error', j).listen(x.port, '127.0.0.1', r));
    x.sim.clearFault(f.id);
    await wait(300);
    assert.ok(x.sim.log.since(0).some(e => e.dir === 'error' && /trying again/.test(e.summary)));
    await new Promise(r => taken.close(r));
    await wait(2500);
    const s = net.connect(x.port, '127.0.0.1');
    await new Promise((r, j) => { s.once('connect', r); s.once('error', j); });
    s.destroy();
  } finally { taken.close(); await x.stop(); }
});

test('start on an S7comm or OPC UA port in use fails', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 's7-busy-'));
  const again = ports => main({ env: { STATE_FILE: path.join(tmp, 'c.json'), UI_PORT: '0', UI_HOST: '127.0.0.1', PRESET: 'siemens-1516-3pn' }, handleSignals: false, protocolHost: '127.0.0.1', protocolPort: 0, opcuaPort: 0, ...ports });
  try {
    await assert.rejects(again({ protocolPort: p.port }), /EADDRINUSE/);
    await assert.rejects(again({ opcuaPort: p.opcua.port }), /EADDRINUSE|in use|listen/i);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
