/* The Open Protocol torque controller end to end: framing, start, subscribe, pushed results, acks, keep-alive. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { main } from '../src/main.ts';
import { keepAliveMs, bytesTaken } from '../../../core/test/sockets.mjs';
import { frame, split, parseHeader, parse0061, result0061, MID0061_FIELDS } from '../src/server/openprotocol.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'op-'));
let ctx, port, base;

/* an Open Protocol client: send a frame, collect every message the controller sends */
function client() {
  const s = net.connect(port, '127.0.0.1');
  s.setEncoding('latin1');
  let buf = '';
  const inbox = [], waiters = [];
  s.on('data', d => { const r = split(buf + d); buf = r.rest; for (const m of r.messages) { const h = parseHeader(m); const w = waiters.findIndex(x => x.mid === h.mid); if (w >= 0) { waiters.splice(w, 1)[0].res(h); } else { inbox.push(h); } } });
  s.on('error', () => {});
  const closed = new Promise(r => s.on('close', r));
  const ready = new Promise(r => { s.once('connect', () => r(true)); s.once('close', () => r(false)); });
  const next = (mid, ms = 3000) => {
    const i = inbox.findIndex(x => x.mid === mid);
    if (i >= 0) { return Promise.resolve(inbox.splice(i, 1)[0]); }
    return new Promise(res => { const w = { mid, res }; waiters.push(w); setTimeout(() => { const j = waiters.indexOf(w); if (j >= 0) { waiters.splice(j, 1); res(null); } }, ms); });
  };
  return { ready, closed, next, send: (mid, data = '') => s.write(frame(mid, data), 'latin1'), raw: t => s.write(t, 'latin1'), close: () => s.destroy() };
}
const api = (m, p, b) => fetch(base + p, { method: m, headers: { 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }).then(r => r.json());

before(async () => {
  ctx = await main({ env: { STATE_FILE: path.join(tmp, 'c.json'), UI_PORT: '0', UI_HOST: '127.0.0.1' }, handleSignals: false, protocolPort: 0 });
  port = ctx.server.port;
  base = `http://127.0.0.1:${ctx.port}`;
});
after(async () => { await ctx.server.close(); await ctx.shutdown(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('framing: header layout, length, NUL; MID 0061 rev 1 round-trips and is 231 characters', () => {
  const f = frame(1);
  assert.equal(f, '00200001001000101    \u0000'.replace('00200001001000101    ', '00200001001' + '0' + '01' + '01' + '    '));
  assert.equal(f.length, 21);
  const r = { cellId: 1, channelId: 1, controllerName: 'TQ-ST10', vin: 'VIN1', jobId: 1, pset: 3, batchSize: 4, batchCounter: 2, tighteningStatus: 1, torqueStatus: 1, angleStatus: 1,
    torqueMin: 18, torqueMax: 22, torqueTarget: 20, torque: 20.37, angleMin: 30, angleMax: 90, angleTarget: 60, angle: 57, timestamp: '2026-11-30:10:00:00', psetChangedAt: '2026-11-30:06:00:00', batchStatus: 0, tighteningId: 12345 };
  const m = result0061(r);
  assert.equal(m.length, 232);                      /* 231 + NUL */
  const h = parseHeader(split(m).messages[0]);
  assert.equal(h.length, 231); assert.equal(h.mid, '0061');
  assert.deepEqual(parse0061(h.data), r);
  assert.equal(MID0061_FIELDS.length, 23);
});

test('start, subscribe, a pushed result, ack, keep-alive, errors', async () => {
  const c = client();
  assert.equal(await c.ready, true);
  c.send(60);
  assert.equal((await c.next('0004')).data, '006097');           /* not started */
  c.send(1);
  const ack = await c.next('0002');
  assert.match(ack.data, /^010001020103TQ-ST10/);
  c.send(1);
  assert.equal((await c.next('0004')).data, '000196');           /* already connected */
  c.send(9999);
  assert.ok(await c.next('9999'));
  c.send(60);
  assert.equal((await c.next('0005')).data, '0060');
  c.send(60);
  assert.equal((await c.next('0004')).data, '006009');           /* subscription exists */
  ctx.server.tighten();
  const res = await c.next('0061');
  const r = parse0061(res.data);
  assert.equal(r.controllerName, 'TQ-ST10');
  assert.equal(r.tighteningId, 1);
  assert.ok(r.torque > 10 && r.torque < 30);
  c.send(62);
  const tags = Object.fromEntries((await api('GET', '/api/tags')).map(t => [t.id, t.value]));
  assert.equal(tags.TighteningId, 1);
  assert.ok(Math.abs(tags.LastTorque - r.torque) < 0.001);   /* float32 tag */
  assert.equal(tags.TighteningStatus, r.tighteningStatus ? 'OK' : 'NOK');
  c.send(1234);
  assert.equal((await c.next('0004')).data, '123499');           /* unknown MID */
  c.send(18, '007');
  assert.equal((await c.next('0005')).data, '0018');
  assert.equal(Object.fromEntries((await api('GET', '/api/tags')).map(t => [t.id, t.value])).Pset, 7);
  c.send(42);
  assert.equal((await c.next('0005')).data, '0042');
  c.send(43);
  assert.equal((await c.next('0005')).data, '0043');
  c.send(63);
  assert.equal((await c.next('0005')).data, '0063');
  c.close();
});

test('the controller closes a client that stops sending keep-alives', async () => {
  await api('PUT', '/api/settings', { keepAliveTimeoutS: 1 });
  const c = client();
  await c.ready;
  c.send(1);
  await c.next('0002');
  const t0 = Date.now();
  await c.closed;
  assert.ok(Date.now() - t0 < 4000);
  await api('PUT', '/api/settings', { keepAliveTimeoutS: 15 });
});

test('power off closes the port', async () => {
  await api('POST', '/api/faults', { target: 'device', type: 'powerOff' });
  await new Promise(r => setTimeout(r, 300));
  const c = client();
  assert.equal(await c.ready, false);
  const fx = await api('GET', '/api/faults');
  for (const f of (fx.active || fx)) { if (f.type === 'powerOff') { await api('DELETE', '/api/faults/' + f.id); } }
});

const until = async (fn, ms = 8000) => { const t0 = Date.now(); while (!await fn()) { if (Date.now() - t0 > ms) { throw new Error('timed out'); } await new Promise(r => setTimeout(r, 50)); } };

test('a length header that does not match the message → 0004 invalid data', async () => {
  await until(async () => { const c = client(); const ok = await c.ready; c.close(); return ok; });
  const c = client();
  await c.ready;
  c.send(1);
  await c.next('0002');
  c.raw('9999' + frame(43).slice(4));
  assert.equal((await c.next('0004')).data, '004301');
  c.send(43);
  assert.equal((await c.next('0005')).data, '0043', 'the connection goes on');
  c.close();
});

test('time acceleration loses no rundowns: at 60x and 2 s a cycle about 30 a second', async () => {
  await api('PUT', '/api/device', { timeFactor: 60 });
  ctx.sim.write('CycleTimeS', 2, 'client');
  const id = () => ctx.sim.get('TighteningId').value;
  await until(() => ctx.sim.deviceView().state === 'Running');
  await new Promise(r => setTimeout(r, 500));
  const n0 = id(), t0 = ctx.sim.simT;
  await new Promise(r => setTimeout(r, 2000));
  const expected = (ctx.sim.simT - t0) / 2;
  await api('PUT', '/api/device', { timeFactor: 1 });
  assert.ok(id() - n0 > expected * 0.7, `${id() - n0} rundowns, about ${expected} expected`);
});

test('the tightening id goes on after a restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-id-'));
  const start = () => main({ env: { STATE_FILE: path.join(dir, 'c.json'), UI_PORT: '0', UI_HOST: '127.0.0.1' }, handleSignals: false, protocolPort: 0 });
  try {
    for (const last of [2, 4]) {
      const x = await start();
      x.server.tighten(); x.server.tighten();
      const id = x.sim.get('TighteningId').value;
      await x.server.close(); await x.shutdown();
      assert.equal(id, last);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('power on while another program holds the port: logged and tried again, then it listens', async () => {
  const f = ctx.sim.injectFault({ target: 'device', type: 'powerOff' });
  const squatter = net.createServer();
  try {
    await until(() => new Promise(r => { squatter.once('error', () => r(false)); squatter.listen(port, '0.0.0.0', () => r(true)); }));
    ctx.sim.clearFault(f.id);
    await until(() => ctx.sim.log.entries.some(e => /cannot listen on .*EADDRINUSE/.test(e.summary)));
    await new Promise(r => squatter.close(r));
    await until(async () => { const c = client(); const ok = await c.ready; c.close(); return ok; });
  } finally { squatter.close(); }
});

test('accepted sockets have keep-alive; a flood of messages is not read ahead of the answers', async () => {
  assert.equal(await keepAliveMs(port), 30000);
  const f = ctx.sim.injectFault({ target: 'device', type: 'latency', params: { ms: 500, jitterMs: 0 } });
  try {
    const n = await bytesTaken(port, Buffer.from(frame(9999), 'latin1'));
    assert.ok(n < 1e6, `${n} of 4000000 bytes read`);
  } finally { ctx.sim.clearFault(f.id); }
});

test('after the computer slept the tool goes on from now: no burst of the results it did not make', async () => {
  let ahead = 0;
  const x = await main({ env: { STATE_FILE: path.join(tmp, 'slept.json'), UI_PORT: '0', UI_HOST: '127.0.0.1' }, handleSignals: false, protocolPort: 0, clock: () => Date.now() + ahead });
  try {
    x.sim.setState('Running', true);
    const made = () => Number(x.sim.get('TighteningId').value);
    await new Promise(r => setTimeout(r, 600));
    const before = made();
    ahead = 10 * 3600e3;
    await new Promise(r => setTimeout(r, 1000));
    assert.ok(made() - before <= 2, `${made() - before} tightenings at once`);
    x.sim.setDevice({ timeFactor: 200 });
    const t = made();
    await new Promise(r => setTimeout(r, 2000));
    assert.ok(made() - t > 20, `time acceleration still makes several per tick: ${made() - t}`);
  } finally { await x.server.close(); await x.shutdown(); }
});
