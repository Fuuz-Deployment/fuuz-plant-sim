/* Raw S7comm frames for the cases the client libraries do not expose. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { start, wait } from './lib.mjs';

let p;
before(async () => { p = await start('siemens-1215c'); });
after(async () => { await p.stop(); });

const tpkt = b => Buffer.concat([Buffer.from([3, 0, (b.length + 4) >> 8, (b.length + 4) & 0xFF]), b]);
const dt = s7 => tpkt(Buffer.concat([Buffer.from([0x02, 0xF0, 0x80]), s7]));
const cr = (hi, lo) => tpkt(Buffer.from([0x11, 0xE0, 0, 0, 0, 1, 0, 0xC0, 1, 0x0A, 0xC1, 2, 1, 0, 0xC2, 2, hi, lo]));
const job = (ref, params, data = Buffer.alloc(0)) => { const h = Buffer.alloc(10); h[0] = 0x32; h[1] = 1; h.writeUInt16BE(ref, 4); h.writeUInt16BE(params.length, 6); h.writeUInt16BE(data.length, 8); return Buffer.concat([h, params, data]); };
const setup = pdu => job(1, Buffer.from([0xF0, 0, 0, 1, 0, 1, pdu >> 8, pdu & 0xFF]));
const item = (ts, count, db, area, byte) => { const b = Buffer.from([0x12, 0x0A, 0x10, ts, 0, 0, 0, 0, area, 0, 0, 0]); b.writeUInt16BE(count, 4); b.writeUInt16BE(db, 6); const a = byte * 8; b[9] = a >> 16; b[10] = (a >> 8) & 0xFF; b[11] = a & 0xFF; return b; };

/* connect, return { send(frame) → next TPKT payload (after COTP) or null on close, sock } */
async function conn(hi = 1, lo = 1) {
  const sock = net.connect(p.port, '127.0.0.1');
  let buf = Buffer.alloc(0); const waiters = []; const frames = [];
  sock.on('data', d => { buf = Buffer.concat([buf, d]); while (buf.length >= 4 && buf.length >= buf.readUInt16BE(2)) { const f = buf.subarray(4, buf.readUInt16BE(2)); buf = buf.subarray(buf.readUInt16BE(2)); (waiters.shift() || (x => frames.push(x)))(f); } });
  sock.on('close', () => { while (waiters.length) { waiters.shift()(null); } });
  sock.on('error', () => {});
  await new Promise(r => sock.once('connect', r));
  const next = (ms = 2000) => new Promise(r => { if (frames.length) { r(frames.shift()); return; } const t = setTimeout(() => r('timeout'), ms); waiters.push(f => { clearTimeout(t); r(f); }); });
  const send = (frame, ms) => { sock.write(frame); return next(ms); };
  const cc = await send(cr(hi, lo));
  return { sock, send, cc, s7: f => (f && f !== 'timeout' ? f.subarray(3) : f) };
}

test('OP connection type (0x02, FactoryTalk Optix default) is accepted; S7 Basic too', async () => {
  for (const hi of [2, 3]) { const c = await conn(hi, 1); assert.equal(c.cc[1], 0xD0, 'COTP CC'); c.sock.destroy(); }
});

test('unknown connection type and wrong slot get a COTP DR', async () => {
  const a = await conn(0x10, 1); assert.equal(a.cc[1], 0x80);
  const b = await conn(1, 2); assert.equal(b.cc[1], 0x80);
});

test('a reply larger than the PDU gets header error 0x8500; a short write gets item 0x07', async () => {
  const c = await conn();
  const s = c.s7(await c.send(dt(setup(240))));
  assert.equal(s.readUInt16BE(18), 240);
  /* two 120-byte items: 14 + 124 + 124 = 262 > 240 */
  const big = c.s7(await c.send(dt(job(2, Buffer.concat([Buffer.from([0x04, 2]), item(0x02, 120, 10, 0x84, 0), item(0x02, 120, 1, 0x84, 0)])))));
  assert.equal(big[1], 3); assert.equal(big[10], 0x85); assert.equal(big[11], 0x00);
  const ok = c.s7(await c.send(dt(job(3, Buffer.concat([Buffer.from([0x04, 1]), item(0x02, 120, 10, 0x84, 0)])))));
  assert.equal(ok[10], 0); assert.equal(ok[14], 0xFF);
  const range = c.s7(await c.send(dt(job(5, Buffer.concat([Buffer.from([0x04, 1]), item(0x02, 230, 10, 0x84, 0)])))));
  assert.equal(range[14], 0x05, 'past the end of DB10 → 0x05');
  /* write 4 bytes of data for a 2-byte item → 0x07 */
  const data = Buffer.from([0x00, 0x04, 0x00, 0x20, 1, 2, 3, 4]);
  const w = c.s7(await c.send(dt(job(4, Buffer.concat([Buffer.from([0x05, 1]), item(0x02, 2, 30, 0x84, 2)]), data))));
  assert.equal(w[14], 0x07);
  assert.equal(w.readUInt16BE(4), 4, 'PDU reference echoed');
  c.sock.destroy();
});

test('pipelined jobs (AmQ) are answered in order with their PDU references', async () => {
  const c = await conn();
  await c.send(dt(setup(240)));
  const r1 = dt(job(11, Buffer.concat([Buffer.from([0x04, 1]), item(0x02, 4, 1, 0x84, 4)])));
  const r2 = dt(job(12, Buffer.concat([Buffer.from([0x04, 1]), item(0x02, 2, 0, 0x83, 10)])));
  c.sock.write(Buffer.concat([r1, r2]));   /* both in one TCP segment */
  const a = c.s7(await c.send(Buffer.alloc(0)));
  const b = c.s7(await c.send(Buffer.alloc(0)));
  assert.deepEqual([a.readUInt16BE(4), b.readUInt16BE(4)], [11, 12]);
  c.sock.destroy();
});

test('unknown SZL → userdata error 0xD401', async () => {
  const c = await conn();
  await c.send(dt(setup(240)));
  const h = Buffer.from([0x32, 0x07, 0, 0, 0, 5, 0, 8, 0, 8]);
  const par = Buffer.from([0x00, 0x01, 0x12, 0x04, 0x11, 0x44, 0x01, 0x00]);
  const dat = Buffer.from([0xFF, 0x09, 0x00, 0x04, 0x0F, 0x99, 0x00, 0x00]);
  const r = c.s7(await c.send(dt(Buffer.concat([h, par, dat]))));
  assert.equal(r[1], 0x07);
  assert.equal(r.readUInt16BE(10 + 10), 0xD401);
  c.sock.destroy();
});

test('injected protocol errors and comm loss', async () => {
  const c = await conn();
  await c.send(dt(setup(240)));
  const f = p.sim.injectFault({ target: 'device', type: 'protocolError', params: { rate: 1 } });
  const r = c.s7(await c.send(dt(job(7, Buffer.concat([Buffer.from([0x04, 1]), item(0x02, 4, 1, 0x84, 4)])))));
  assert.equal(r[10], 0x85);
  p.sim.clearFault(f.id);
  const loss = p.sim.injectFault({ target: 'device', type: 'commLoss' });
  await wait(100);
  assert.equal(c.sock.destroyed || (await c.send(dt(setup(240)), 500)) === null, true, 'existing connection dropped');
  p.sim.clearFault(loss.id);
  await wait(100);
  const again = await conn();
  assert.equal(again.cc[1], 0xD0);
  again.sock.destroy();
});

test('connection limit: the n+1th COTP connect is refused', async () => {
  p.sim.setSettings({ maxConnections: 2 });
  const a = await conn(), b = await conn(), c = await conn();
  assert.equal(a.cc[1], 0xD0); assert.equal(b.cc[1], 0xD0); assert.equal(c.cc[1], 0x80);
  a.sock.destroy(); b.sock.destroy();
  p.sim.setSettings({ maxConnections: 16 });
});

test('a truncated or empty-TSAP connect request closes that socket and the server keeps serving', async () => {
  for (const bad of [Buffer.from([3, 0, 0, 7, 0x02, 0xE0, 0]), tpkt(Buffer.from([0x08, 0xE0, 0, 0, 0, 1, 0, 0xC2, 0]))]) {
    const sock = net.connect(p.port, '127.0.0.1');
    sock.on('error', () => {});
    await new Promise(r => sock.once('connect', r));
    sock.write(bad);
    await Promise.race([new Promise(r => sock.once('close', r)), wait(1500)]);
    sock.destroy();
  }
  const ok = await conn(1, 1); assert.equal(ok.cc[1], 0xD0, 'still accepts a good connect'); ok.sock.destroy();
});
