/* The Modbus TCP listener's sockets: a client that vanished frees its connection, one that floods is not read ahead of its answers. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keepAliveMs, bytesTaken } from '../../../core/test/sockets.mjs';
import net from 'node:net';
import { raw, sleep, startApp } from './lib.mjs';

test('accepted sockets have keep-alive; a flood of requests is not read ahead of the answers', async () => {
  const app = await startApp('abb-acs880-fena21');
  try {
    assert.equal(await keepAliveMs(app.server.port), 30000);
    app.sim.injectFault({ target: 'device', type: 'latency', params: { ms: 500, jitterMs: 0 } });
    const n = await bytesTaken(app.server.port, Buffer.from([0, 1, 0, 0, 0, 6, 1, 3, 0, 0, 0, 1]));
    assert.ok(n < 1e6, `${n} of 4000000 bytes read`);
  } finally { await app.stop(); }
});

test('gateway: polls of an offline unit by clients that gave up do not hold the serial bus', async () => {
  const app = await startApp('schneider-link150-pm5560', { serialTimeoutMs: 400 });
  try {
    app.sim.setSettings({ units: app.sim.cfg.settings.units.map(u => (u.unit === 4 ? { ...u, present: false } : u)) });
    const read = Buffer.from([3, 0, 0, 0, 1]);
    /* 20 clients ask the offline unit and leave after 50 ms: 8 s of bus time, were they all waited for */
    for (let i = 0; i < 20; i++) { await raw(app.server.port, 4, read, 50); }
    const t0 = Date.now();
    const r = await raw(app.server.port, 1, read, 10000);
    assert.ok(r, 'the healthy unit answers');
    assert.ok(Date.now() - t0 < 1500, `after ${Date.now() - t0} ms`);
  } finally { await app.stop(); }
});

test('gateway: a client that sends more requests than the queue holds still gets every answer', async () => {
  const app = await startApp('schneider-link150-pm5560', { serialTimeoutMs: 20, missingUnit: 'exception0B' });
  try {
    const s = net.connect(app.server.port, '127.0.0.1');
    s.on('error', () => {});
    let answers = 0;
    s.on('data', d => { answers += d.length / 9; });
    const ask = Buffer.from([0, 1, 0, 0, 0, 6, 99, 3, 0, 0, 0, 1]);
    for (let i = 0; i < 60; i++) { s.write(ask); }
    for (let i = 0; i < 100 && answers < 60; i++) { await sleep(100); }
    assert.equal(answers, 60, 'a client that waits gets every answer');
    s.destroy();
  } finally { await app.stop(); }
});
