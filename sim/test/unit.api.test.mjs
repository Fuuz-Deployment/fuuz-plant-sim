/* the control API and web pages: another site's page may not read or change the plant (src/api.mjs allowedOrigin) */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApi } from '../src/api.mjs';

test('control API: a page on the same computer name may use it, another site may not; a bad path gets 400', async t => {
  const applied = [];
  const api = createApi({ health: () => ({ ok: true }), apply: async b => { applied.push(b); return { ok: true }; } });
  await new Promise(r => api.listen(0, '127.0.0.1', r));
  t.after(() => { api.closeAllConnections(); api.close(); });
  const port = api.address().port;
  const call = (method, path, { host = 'localhost:' + port, origin } = {}) => new Promise((resolve, reject) => {
    const q = http.request({ host: '127.0.0.1', port, method, path, headers: { host, ...(origin ? { origin } : {}) }, timeout: 3000 }, r => { r.resume(); r.on('end', () => resolve([r.statusCode, r.headers['access-control-allow-origin'] || null])); });
    q.on('error', reject); q.on('timeout', () => q.destroy(new Error('no answer'))); q.end(method === 'POST' ? '{}' : undefined);
  });
  assert.deepEqual(await call('POST', '/plant'), [202, null], 'not a browser');
  assert.deepEqual(await call('POST', '/plant', { origin: 'http://localhost:8099' }), [202, 'http://localhost:8099'], 'the console on another port');
  assert.deepEqual(await call('POST', '/plant', { host: 'pc-name', origin: 'http://pc-name:8099' }), [202, 'http://pc-name:8099'], 'the console over the network');
  assert.equal(applied.length, 3);
  assert.deepEqual(await call('POST', '/plant', { origin: 'https://evil.example' }), [403, null]);
  assert.deepEqual(await call('OPTIONS', '/plant', { origin: 'https://evil.example' }), [403, null]);
  assert.deepEqual(await call('POST', '/plant', { host: 'evil.example', origin: 'http://evil.example' }), [403, null], 'a site pointed at this computer');
  assert.deepEqual(await call('GET', '/health', { origin: 'https://evil.example' }), [200, null], 'its page cannot read the answer');
  assert.equal(applied.length, 3);
  assert.equal((await call('GET', '//'))[0], 400);
  assert.equal((await call('GET', '/%zz'))[0], 400);
});
