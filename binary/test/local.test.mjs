/* the dashboard and the control API answer this computer only (src/local.mjs) */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { listenLocal, tailscaleName, defaultGateway, fromNeighbour } from '../src/local.mjs';
import { PROXIED } from './fixtures/proxied.mjs';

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

test('listenLocal: no page may show the dashboard or the console in a frame', async t => {
  const port = await freePort();
  const front = await listenLocal(http.createServer((q, s) => { s.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-cache' }); s.end('page'); }), port);
  t.after(() => front.close());
  const r = await fetch('http://127.0.0.1:' + port + '/');
  assert.equal(await r.text(), 'page');
  assert.equal(r.headers.get('content-type'), 'text/html', 'the page\'s own headers stay');
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.equal(r.headers.get('content-security-policy'), "frame-ancestors 'none'");
});

test('listenLocal: a request a proxy passed on is not this computer\'s, whatever its Host says', async t => {
  const port = await freePort(), host = 'my-mac.tail1234.ts.net';
  let name = null;
  const front = await listenLocal(http.createServer((q, s) => s.end('ok')), port, { remote: () => name });
  t.after(() => front.close());
  for (name of [null, host]) {
    for (const [what, headers] of Object.entries(PROXIED)) {
      for (const h of ['localhost', 'localhost:' + port, '127.0.0.1:' + port, '[::1]:' + port]) {
        for (const method of ['GET', 'POST']) { assert.equal(await call(port, { host: h, method, headers }), 403, what + ', ' + method + ' as ' + h); }
      }
    }
  }
  assert.equal(await call(port, { host, headers: PROXIED['tailscale serve'] }), 200, 'under the Tailscale name as before');
  assert.equal(await call(port, { host, headers: PROXIED['Tailscale Funnel'] }), 403);
});

test('the Kōjō container: not the containers next to it; the published port, the health check and Tailscale as before', async t => {
  const ifaces = { lo: [{ family: 'IPv4', address: '127.0.0.1', cidr: '127.0.0.1/8', internal: true }],
    eth0: [{ family: 'IPv4', address: '172.30.1.50', cidr: '172.30.1.50/24', internal: false }, { family: 'IPv6', address: 'fe80::1', cidr: 'fe80::1/64', internal: false }],
    eth1: [{ family: 'IPv4', address: '198.18.0.31', cidr: '198.18.0.31/24', internal: false }] };
  const gateway = defaultGateway('Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\neth0\t00000000\t01011EAC\t0003\t0\t0\t0\t00000000\t0\neth0\t00011EAC\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\n');
  assert.equal(gateway, '172.30.1.1');
  assert.equal(defaultGateway(''), null);
  const from = a => fromNeighbour(a, { ifaces, gateway });
  for (const a of ['172.30.1.240', '172.30.1.51', '198.18.0.240']) { assert.equal(from(a), true, a); }
  for (const a of ['172.30.1.1', '127.0.0.1', '172.30.1.50', '198.18.0.31', '192.168.65.1']) { assert.equal(from(a), false, a); }

  const port = await freePort(), host = 'my-mac.tail1234.ts.net';
  let source = '172.30.1.240';
  const front = await listenLocal(http.createServer((q, s) => s.end('ok')), port, { inDocker: true, remote: () => host, neighbour: () => from(source) });
  t.after(() => front.close());
  assert.equal(await call(port), 403, 'the gateway container as localhost');
  assert.equal(await call(port, { host }), 403, 'and under the Tailscale name');
  source = gateway;
  assert.equal(await call(port), 200, 'the published port');
  assert.equal(await call(port, { host, headers: PROXIED['tailscale serve'] }), 200, 'tailscale serve on the computer');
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
