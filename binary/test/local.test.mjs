/* the dashboard and the control API answer this computer only (src/local.mjs) */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { listenLocal, tailscaleName } from '../src/local.mjs';

const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const call = (port, { host = 'localhost:' + port, method = 'GET', path = '/x', origin, headers = {}, address = '127.0.0.1' } = {}) => new Promise((resolve, reject) => {
  const q = http.request({ host: address, port, method, path, headers: { host, ...(origin ? { origin } : {}), ...headers }, timeout: 3000 }, r => { r.resume(); r.on('end', () => resolve(r.statusCode)); });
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

test('tailscaleName: the full Tailscale name, however it was pasted; nothing else', () => {
  assert.equal(tailscaleName(' https://My-Mac.tail1234.ts.net/ '), 'my-mac.tail1234.ts.net');
  assert.equal(tailscaleName('my-mac.tail1234.ts.net.'), 'my-mac.tail1234.ts.net');
  assert.equal(tailscaleName(''), '');
  for (const x of ['my-mac', 'ts.net', 'tail1234.ts.net', 'evil.example', 'a.b.ts.net.evil.example', 'a.b.ts.net/x', 'a.b.ts.net:80']) { assert.equal(tailscaleName(x), null, x); }
});

test('listenLocal with a Tailscale name: that name only, its own page only, nothing from the internet; off when it is empty', async t => {
  const port = await freePort(), host = 'my-mac.tail1234.ts.net';
  let name = null;
  const front = await listenLocal(http.createServer((q, s) => s.end('ok')), port, { remote: () => name });
  t.after(() => front.close());
  assert.equal(await call(port, { host }), 403, 'off');
  name = host;
  assert.equal(await call(port, { host }), 200);
  assert.equal(await call(port, { host, method: 'POST', origin: 'https://' + host }), 200);
  for (const origin of ['https://evil.example', 'https://other.tail1234.ts.net', 'http://localhost:4880', 'null', 'https://' + host + ':7011']) { assert.equal(await call(port, { host, method: 'POST', origin }), 403, origin); }
  assert.equal(await call(port, { host, headers: { 'tailscale-funnel-request': '?1' } }), 403, 'Tailscale Funnel');
  assert.equal(await call(port, { host: 'other.tail1234.ts.net' }), 403);
  assert.equal(await call(port), 200, 'this computer as before');
  assert.equal(await call(port, { method: 'POST', origin: 'https://' + host }), 403, 'a Tailscale page does not reach the localhost name');
});
