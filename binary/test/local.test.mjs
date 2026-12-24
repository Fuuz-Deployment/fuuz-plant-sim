/* the dashboard and the control API answer this computer only (src/local.mjs) */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { listenLocal } from '../src/local.mjs';

const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const call = (port, { host = 'localhost:' + port, method = 'GET', path = '/x', origin, address = '127.0.0.1' } = {}) => new Promise((resolve, reject) => {
  const q = http.request({ host: address, port, method, path, headers: { host, ...(origin ? { origin } : {}) }, timeout: 3000 }, r => { r.resume(); r.on('end', () => resolve(r.statusCode)); });
  q.on('error', reject); q.on('timeout', () => q.destroy(new Error('no answer'))); q.end();
});

test('listenLocal: loopback addresses only, this computer in Host, a local page in Origin for changes', async t => {
  const port = await freePort();
  const seen = [];
  const front = await listenLocal(http.createServer((q, s) => { seen.push(q.method); if (q.url === '/bad') { decodeURIComponent('%zz'); } s.end('ok'); }), port);
  t.after(() => front.close());
  assert.ok(front.addresses.length >= 1);
  assert.ok(front.addresses.every(a => a.address === '127.0.0.1' || a.address === '::1'), JSON.stringify(front.addresses));
  for (const a of Object.values(os.networkInterfaces()).flat().filter(a => a.family === 'IPv4' && !a.internal).slice(0, 2)) {
    await assert.rejects(call(port, { address: a.address }), 'reached over ' + a.address);
  }
  assert.equal(await call(port), 200);
  assert.equal(await call(port, { host: '127.0.0.1:' + port }), 200);
  assert.equal(await call(port, { method: 'POST' }), 200, 'no Origin: not a web page');
  assert.equal(await call(port, { method: 'POST', origin: 'http://localhost:5173' }), 200);
  const n = seen.length;
  for (const host of ['evil.example', 'evil.example:' + port, 'localhost.evil.example', '192.168.1.5:' + port]) { assert.equal(await call(port, { host }), 403, 'Host ' + host); }
  for (const origin of ['https://evil.example', 'null', 'http://localhost.evil.example']) { assert.equal(await call(port, { method: 'POST', origin }), 403, origin); }
  assert.equal(seen.length, n, 'none of those reached the server');
  assert.equal(await call(port, { path: '/bad' }), 400, 'a bad path gets an answer');
  await assert.rejects(listenLocal(http.createServer(), port), { code: 'EADDRINUSE' });
});

test('listenLocal in the Kōjō container: every address, with the same Host and Origin checks', async t => {
  const port = await freePort();
  const front = await listenLocal(http.createServer((q, s) => s.end('ok')), port, { inDocker: true });
  t.after(() => front.close());
  assert.deepEqual(front.addresses.map(a => a.address), ['0.0.0.0']);
  assert.equal(await call(port), 200);
  assert.equal(await call(port, { host: '192.168.1.5:' + port }), 403);
  assert.equal(await call(port, { method: 'POST', origin: 'https://evil.example' }), 403);
});
