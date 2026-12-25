/* The simulator end to end on real sockets: MT-SICS with several clients and SIR, the continuous output stream,
 * shared data with a produce callback during a fill, the REST API (load, tare, zero, settings written and read
 * back), and the core's faults (latency, protocol error, comm loss, power off) on every port. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { main } from '../src/main.ts';
import { decodeFrame } from '../src/continuous.ts';
import { bothEnds, bytesTaken, keepAliveMs } from '../../../core/test/sockets.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'scale-'));
let ctx, ports, base;
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* a line client: send a line, read n reply lines (CR LF) */
function lineClient(port) {
  const s = net.connect(port, '127.0.0.1');
  s.setEncoding('latin1');
  let buf = '';
  const lines = [];
  const waiters = [];
  const pump = () => { while (waiters.length && lines.length >= waiters[0].n) { const w = waiters.shift(); clearTimeout(w.t); w.r(lines.splice(0, w.n)); } };
  s.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\r\n')) >= 0) { lines.push(buf.slice(0, i)); buf = buf.slice(i + 2); } pump(); });
  s.on('error', () => {});
  s.on('close', () => { while (waiters.length) { const w = waiters.shift(); clearTimeout(w.t); w.r(null); } });
  const ready = new Promise(r => { s.once('connect', () => r(true)); s.once('close', () => r(false)); });
  const read = (n = 1, ms = 5000) => new Promise(r => { const w = { n, r, t: setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); r('TIMEOUT'); }, ms) }; waiters.push(w); pump(); });
  return { ready, sock: s, lines, send: (l, n = 1, ms) => { s.write(l + '\r\n'); return read(n, ms); }, read, close: () => s.destroy() };
}
/* the continuous stream: frames received in ms */
function frames(port, ms = 700) {
  return new Promise(resolve => {
    const s = net.connect(port, '127.0.0.1');
    let buf = Buffer.alloc(0);
    s.on('data', d => { buf = Buffer.concat([buf, d]); });
    s.on('error', () => {});
    setTimeout(() => { s.destroy(); const out = []; for (let i = buf.indexOf(2); i >= 0 && i + 18 <= buf.length; i = buf.indexOf(2, i + 18)) { out.push(buf.subarray(i, i + 18)); } resolve(out); }, ms);
  });
}
const api = async (m, p, b) => { const r = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }); return { status: r.status, body: await r.json() }; };
const status = async () => (await api('GET', '/api/scale')).body;
async function until(fn, ms = 8000) { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) { return v; } if (Date.now() > end) { return v; } await sleep(50); } }

before(async () => {
  ctx = await main({ env: { STATE_FILE: path.join(tmp, 'c.json'), UI_PORT: '0', UI_HOST: '127.0.0.1' }, handleSignals: false, ports: { sics: 0, continuous: 0, sharedData: 0 }, rng: () => 0.5 });
  ports = ctx.server.ports;
  base = `http://127.0.0.1:${ctx.port}`;
  await api('PUT', '/api/settings', { powerUpZero: false });
  await until(async () => (await status()).stable);
});
after(async () => { await ctx.shutdown(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('MT-SICS over TCP: two clients at once, S / SI / T / Z, unknown command ES, and SIR until the next command', async () => {
  const a = lineClient(ports.sics), b = lineClient(ports.sics);
  assert.equal(await a.ready, true);
  assert.equal(await b.ready, true);
  assert.deepEqual(await a.send('I4'), ['I4 A "WS60-26-000141"']);
  await api('POST', '/api/scale/load', { add: 12.34 });
  const [s] = await b.send('S');
  assert.equal(s, 'S S      12.34 kg');
  assert.deepEqual(await a.send('SI'), ['S S      12.34 kg']);
  assert.deepEqual(await a.send('NOPE'), ['ES']);
  assert.deepEqual(await b.send('T'), ['T S      12.34 kg']);
  assert.deepEqual(await a.send('S'), ['S S       0.00 kg']);
  assert.deepEqual(await a.send('TAC'), ['TAC A']);
  a.sock.write('SIR\r\n');
  const many = await a.read(5, 3000);
  assert.ok(Array.isArray(many) && many.every(l => /^S S +12\.34 kg$/.test(l)), JSON.stringify(many));
  a.sock.write('@\r\n');
  await sleep(400);
  const after = a.lines.filter(l => l.startsWith('I4'));
  assert.equal(after.length, 1, '@ answered once');
  a.lines.length = 0;
  await sleep(300);
  assert.equal(a.lines.length, 0, 'SIR stopped');
  const clients = await api('GET', '/api/clients');
  assert.ok(clients.body.filter(c => c.protocol === 'MT-SICS').length >= 2);
  a.close(); b.close();
  await api('POST', '/api/scale/unload');
});

test('the scale stands still while the device is stopped; the time factor speeds it up; a closed client\'s queued commands are dropped', async () => {
  const t = () => ctx.scale.time;
  ctx.sim.setDevice({ run: 'stop' });
  await sleep(100);
  const t0 = t();
  await sleep(300);
  assert.equal(t(), t0);
  ctx.sim.setDevice({ run: 'run', timeFactor: 10 });
  await sleep(300);
  assert.ok(t() - t0 > 1500, `${t() - t0} ms in 300 ms`);
  ctx.sim.setDevice({ timeFactor: 1 });
  const c = lineClient(ports.sics);
  await c.ready;
  const lat = ctx.sim.injectFault({ target: 'device', type: 'latency', params: { ms: 300 } });
  c.sock.write('SI\r\nD "LATE"\r\n');
  await sleep(100);
  c.close();
  await sleep(900);
  ctx.sim.clearFault(lat.id);
  assert.notEqual((await status()).display, 'LATE');
});

test('continuous output over TCP: about 10 frames a second, valid checksums, the live weight', async () => {
  await api('POST', '/api/scale/load', { add: 5 });
  await until(async () => (await status()).stable);
  const f = await frames(ports.continuous, 1050);
  assert.ok(f.length >= 8 && f.length <= 13, `${f.length} frames in ~1 s`);
  for (const x of f) { const d = decodeFrame(x); assert.equal(d.checksumOk, true); assert.equal(d.fixedBits, true); }
  const d = decodeFrame(f[f.length - 1]);
  assert.deepEqual([d.weight, d.net, d.motion, d.kg, d.dp], [5, false, false, true, 4]);
  await api('POST', '/api/scale/unload');
});

test('shared data over TCP: read, write, and the produce callback during a fill sequence', async () => {
  const c = lineClient(ports.sharedData);
  await c.ready;
  assert.deepEqual(await c.send('read wt0103'), ['00R001~kg~~']);
  assert.deepEqual(await c.send('write sp0105=10 sp0110=1 sp0109=0.1'), ['00R002~OK~']);
  assert.deepEqual(await c.send('read sp0105'), ['00R003~10.00~kg~']);
  assert.deepEqual(await c.send('callback st0102 st0108', 2), ['00R004~OK~', '00C005~st0102=0^st0108=0']);
  const r = await api('POST', '/api/scale/fill', { cycles: 1, holdS: 1, fastRate: 5, fineRate: 0.5 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const cb = await c.read(1, 20000);
  assert.match(cb[0], /^00C\d{3}~st0102=1\^st0108=1$/);
  const ev = (await api('GET', '/api/scale/events?limit=200')).body.events;
  const prod = ev.filter(e => e.type === 'produce');
  assert.equal(prod.length, 1);
  assert.ok(Math.abs(prod[0].netKg - 10) <= 0.05);
  await until(async () => (await status()).phase === 'idle', 15000);
  c.close();
  await api('PUT', '/api/scale/settings', { target: 25, fineFeed: 2, spill: 0.2 });
});

test('REST: settings written in lb are read back and confirmed; a bad value is refused', async () => {
  const w = await api('PUT', '/api/scale/settings', { unit: 'lb', target: 50, tolPlus: 0.1, tolMinus: 0.1, motionBand: 2, motionPeriod: 0.5 });
  assert.equal(w.status, 200, JSON.stringify(w.body));
  assert.equal(w.body.confirmed, true, w.body.mismatches?.join('; '));
  assert.equal(w.body.readBack.unit, 'lb');
  assert.ok(Math.abs(w.body.readBack.target - 50) < 1e-6);
  const s = await status();
  assert.equal(s.unitLabel, 'lb');
  assert.equal(s.target, 50);
  const bad = await api('PUT', '/api/scale/settings', { motionPeriod: 99 });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /motionPeriodS must be 0.1 to 10 s/);
  const none = await api('PUT', '/api/scale/settings', {});
  assert.equal(none.status, 400);
  await api('PUT', '/api/scale/settings', { unit: 'kg', target: 25, tolPlus: 0.05, tolMinus: 0.05, motionBand: 1, motionPeriod: 0.3 });
});

test('REST: load, tare, preset tare, zero and their codes', async () => {
  await api('POST', '/api/scale/load', { set: 2 });
  const t = await api('POST', '/api/scale/tare');
  assert.deepEqual([t.status, t.body.code, t.body.tare], [200, 'S', 2]);
  const p = await api('POST', '/api/scale/tare/preset', { value: 500, unit: 'g' });
  assert.deepEqual([p.body.code, p.body.tare, p.body.net], ['A', 0.5, 1.5]);
  await api('POST', '/api/scale/tare/clear');
  const z = await api('POST', '/api/scale/zero');
  assert.deepEqual([z.status, z.body.code], [409, '+'], '2 kg is outside the 1.2 kg zero range');
  assert.equal((await api('POST', '/api/scale/load', { add: -1 })).status, 400);
  await api('POST', '/api/scale/unload');
});

test('faults on every port: latency, protocol error, comm loss, power off', async () => {
  let f = (await api('POST', '/api/faults', { target: 'device', type: 'latency', params: { ms: 300 } })).body;
  let c = lineClient(ports.sics); await c.ready;
  const t0 = Date.now();
  await c.send('SI');
  assert.ok(Date.now() - t0 >= 280, 'MT-SICS answer delayed');
  await api('DELETE', '/api/faults/' + f.id);

  f = (await api('POST', '/api/faults', { target: 'device', type: 'protocolError', params: { rate: 1 } })).body;
  assert.deepEqual(await c.send('SI'), ['ET']);
  const sd = lineClient(ports.sharedData); await sd.ready;
  assert.match((await sd.send('read wt0101'))[0], /^99R/);
  const bad = await frames(ports.continuous, 400);
  assert.ok(bad.length > 0 && bad.every(x => decodeFrame(x).checksumOk === false), 'continuous frames carry a bad checksum');
  await api('DELETE', '/api/faults/' + f.id);
  sd.close();

  f = (await api('POST', '/api/faults', { target: 'device', type: 'commLoss' })).body;
  await sleep(150);
  assert.equal(c.sock.destroyed || (await c.send('SI', 1, 500)) === null, true, 'existing connection dropped');
  await api('DELETE', '/api/faults/' + f.id);

  f = (await api('POST', '/api/faults', { target: 'device', type: 'powerOff' })).body;
  await sleep(150);
  for (const p of [ports.sics, ports.continuous, ports.sharedData]) { const x = lineClient(p); assert.equal(await x.ready, false, `port ${p} closed while powered off`); }
  assert.equal((await status()).powered, false);
  await api('DELETE', '/api/faults/' + f.id);
  await sleep(200);
  c = lineClient(ports.sics);
  assert.equal(await c.ready, true, 'ports back after power on');
  assert.match((await c.send('SI'))[0], /^S [SD] /);
  c.close();
  const log = (await api('GET', '/api/log')).body;
  assert.ok(log.some(e => e.summary.includes('power off')));
});

test('a port taken while the power is off is tried again until it is free', async () => {
  const taken = net.createServer(), port = ports.continuous;
  const seq0 = ctx.sim.log.seq, errors = () => ctx.sim.log.entries.filter(e => e.seq > seq0 && e.dir === 'error' && /trying again/.test(e.summary)).length;
  const answers = () => new Promise(r => { const s = net.connect(port, '127.0.0.1'); s.on('connect', () => { s.destroy(); r(true); }); s.on('error', () => r(false)); });
  const f = ctx.sim.injectFault({ target: 'device', type: 'powerOff' });
  try {
    await sleep(300);
    await new Promise((r, j) => taken.once('error', j).listen(port, '0.0.0.0', r));
    ctx.sim.clearFault(f.id);
    await sleep(300);
    assert.equal(errors(), 1);
  } finally { await new Promise(r => taken.close(r)); }
  await sleep(2500);
  assert.equal(await answers(), true);
});

test('every port: accepted sockets have keep-alive; a flood of commands is not read ahead of the answers', async () => {
  for (const port of [ports.sics, ports.continuous, ports.sharedData]) { assert.equal(await keepAliveMs(port), 30000); }
  const f = ctx.sim.injectFault({ target: 'device', type: 'latency', params: { ms: 500, jitterMs: 0 } });
  try { for (const port of [ports.sics, ports.sharedData]) { const n = await bytesTaken(port, Buffer.from('SI\r\n')); assert.ok(n < 1e6, `${n} of 4000000 bytes read`); } } finally { ctx.sim.clearFault(f.id); }
});

test('a client that does not read: frames and repeated weights are skipped, not kept in memory', async () => {
  for (const [port, ask] of [[ports.continuous, null], [ports.sics, 'SIR\r\n']]) {
    const { client, sock } = await bothEnds(port);
    if (ask) { client.write(ask); }
    const write = sock.write;
    let sent = 0;
    sock.write = function (...a) { sent++; return write.apply(this, a); };
    await sleep(500);
    assert.ok(sent > 0, 'the stream runs');
    Object.defineProperty(sock, 'writableLength', { get: () => 1e6, configurable: true });
    await sleep(100);
    sent = 0;
    await sleep(500);
    assert.equal(sent, 0, 'nothing more is queued');
    delete sock.writableLength;
    await sleep(500);
    assert.ok(sent > 0, 'the stream goes on once the client reads');
    client.destroy();
  }
});
