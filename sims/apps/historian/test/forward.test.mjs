/* src/influxdb-server.ts forward(): InfluxDB listens on loopback, the historian's Node process serves its port */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { forward, freeLoopbackPort } from '../src/influxdb-server.ts';
import { keepAliveMs } from '../../../core/test/sockets.mjs';

test('forward: requests on the outer port reach the inner server, keep-alive included; close ends it', async () => {
  const inner = http.createServer((req, res) => { let b = ''; req.on('data', d => { b += d; }); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ path: req.url, body: b })); }); });
  const to = await freeLoopbackPort();
  await new Promise(r => inner.listen(to, '127.0.0.1', r));
  const fwd = await forward({ port: 0, bind: '127.0.0.1', to });
  try {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const ask = (p, body) => new Promise((resolve, reject) => {
      const q = http.request({ host: '127.0.0.1', port: fwd.port, path: p, method: body ? 'POST' : 'GET', agent }, r => { let t = ''; r.on('data', d => { t += d; }); r.on('end', () => resolve(JSON.parse(t))); });
      q.on('error', reject); q.end(body);
    });
    assert.deepEqual(await ask('/api/v3/query_sql?db=historian&q=SELECT%201'), { path: '/api/v3/query_sql?db=historian&q=SELECT%201', body: '' });
    assert.deepEqual(await ask('/api/v3/write_lp?db=historian', 'tag_history,site=A value=1'), { path: '/api/v3/write_lp?db=historian', body: 'tag_history,site=A value=1' });
    agent.destroy();
  } finally { fwd.close(); inner.close(); }
  await assert.rejects(() => fetch(`http://127.0.0.1:${fwd.port}/`, { signal: AbortSignal.timeout(2000) }));
});

test('forward: GET / is answered by /health, which the Fuuz gateway checks; every other path is passed on as it is', async () => {
  const inner = http.createServer((req, res) => { res.writeHead(req.url === '/health' ? 200 : 404); res.end(`${req.method} ${req.url} ${req.headers.accept}`); });
  const to = await freeLoopbackPort();
  await new Promise(r => inner.listen(to, '127.0.0.1', r));
  const fwd = await forward({ port: 0, bind: '127.0.0.1', to });
  try {
    const ask = async (p, method = 'GET') => { const r = await fetch(`http://127.0.0.1:${fwd.port}${p}`, { method, headers: { accept: 'application/json', connection: 'close' } }); return [r.status, await r.text()]; };
    assert.deepEqual(await ask('/'), [200, 'GET /health application/json']);
    assert.deepEqual(await ask('/nothing'), [404, 'GET /nothing application/json']);
    assert.deepEqual(await ask('/?q=1'), [404, 'GET /?q=1 application/json']);
    assert.deepEqual(await ask('/', 'POST'), [404, 'POST / application/json']);
  } finally { fwd.close(); inner.close(); }
});

test('forward: a port in use is an error, not a silent second listener', async () => {
  const a = await forward({ port: 0, bind: '127.0.0.1', to: 1 });
  try { await assert.rejects(() => forward({ port: a.port, bind: '127.0.0.1', to: 1 }), /EADDRINUSE/); } finally { a.close(); }
});

test('forward: accepted sockets have keep-alive', async () => {
  const fwd = await forward({ port: 0, bind: '127.0.0.1', to: 1 });
  try { assert.equal(await keepAliveMs(fwd.port), 30000); } finally { fwd.close(); }
});
