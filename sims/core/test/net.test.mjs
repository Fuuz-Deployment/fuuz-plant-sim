/* net.ts: keep-alive, the per-client request queue, and a listener that follows the link. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { EventEmitter, once } from 'node:events';
import { keepAlive, requestQueue, followLink, KEEP_ALIVE_MS } from '../src/index.ts';
import { bothEnds, keepAliveMs, bytesTaken } from './sockets.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function listener(t, onSocket) {
  const s = net.createServer(sock => { sock.on('error', () => {}); onSocket(sock); }).listen(0, '127.0.0.1');
  await once(s, 'listening');
  t.after(() => s.close());
  return s.address().port;
}

test('keepAlive: a client that vanished is found, so its slot comes free', async t => {
  assert.equal(await keepAliveMs(await listener(t, s => { keepAlive(s); })), KEEP_ALIVE_MS);
  assert.equal(await keepAliveMs(await listener(t, () => {})), null, 'the check sees a listener without it');
});

test('requestQueue: one at a time, in order; an error is reported and the next request still runs', async t => {
  const errors = [], order = [];
  let push;
  const { client } = await bothEnds(await listener(t, s => { push = requestQueue(s, e => errors.push(e.message)); }));
  let running = 0;
  const task = n => async () => { assert.equal(++running, 1); await sleep(5); running--; order.push(n); if (n === 2) { throw new Error('two'); } };
  for (const n of [1, 2, 3]) { push(task(n)); }
  await new Promise(r => push(r));
  assert.deepEqual([order, errors], [[1, 2, 3], ['two']]);
  client.destroy();
});

test('requestQueue: a full queue stops reading, and reads on once there is room', async t => {
  let sock, seen = 0;
  const port = await listener(t, s => { sock = s; const push = requestQueue(s, () => {}, { max: 4 }); s.on('data', d => { for (const _ of d) { push(async () => { seen++; await sleep(1); }); } }); });
  const { client } = await bothEnds(port);
  client.write('123456');
  while (!seen) { await sleep(1); }
  assert.equal(sock.isPaused(), true);
  while (seen < 6) { await sleep(1); }
  await sleep(20);
  assert.equal(sock.isPaused(), false);
  client.write('7');
  for (let i = 0; i < 100 && seen < 7; i++) { await sleep(5); }
  assert.equal(seen, 7);
  client.destroy();
});

test('requestQueue: requests of a client that is gone are dropped; with afterClose they still run', async t => {
  for (const [opts, expected] of [[{}, 1], [{ afterClose: true }, 3]]) {
    let sock, push, ran = 0;
    const { client } = await bothEnds(await listener(t, s => { sock = s; s.on('error', () => {}); push = requestQueue(s, () => {}, opts); }));
    for (let i = 0; i < 3; i++) { push(async () => { ran++; await sleep(30); }); }
    await sleep(5);
    sock.destroy();
    await sleep(150);
    assert.equal(ran, expected);
    client.destroy();
  }
});

test('requestQueue: a client that does not read its answers is not answered into memory', async t => {
  let sock;
  const port = await listener(t, s => { sock = s; const push = requestQueue(s, () => {}); s.on('data', () => push(() => { s.write(Buffer.alloc(1e6)); })); });
  const { client } = await bothEnds(port);
  client.pause();
  for (let i = 0; i < 40; i++) { client.write('x'); await sleep(5); }
  assert.ok(sock.writableLength <= 1e6, `${sock.writableLength} bytes wait in memory`);
  client.destroy();
});

test('followLink: a listener that cannot open is tried again until it can; changes run one at a time', async () => {
  const sim = Object.assign(new EventEmitter(), { log: { add: e => said.push(e.summary) } }), said = [];
  let tries = 0;
  const link = followLink(sim, 'Test', async () => { if (++tries === 1) { throw new Error('port taken'); } }, 20);
  sim.emit('link');
  await sleep(100);
  assert.equal(tries, 2);
  assert.match(said[0], /Test: cannot listen: port taken; trying again/);
  await link.stop();
  sim.emit('link');
  await sleep(50);
  assert.equal(tries, 2);
});

test('bytesTaken: the check sees a listener that takes in everything', async t => {
  assert.equal(await bytesTaken(await listener(t, s => { s.resume(); s.on('error', () => {}); }), Buffer.from('0123456789'), { mb: 1, ms: 500 }), 1e6);
});
