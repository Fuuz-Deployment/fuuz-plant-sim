import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { parseSettings, proxiedNames, cloudHosts, caddyfile, hostsFile, createProxyStore, PLACEHOLDER } from '../src/proxy.mjs';
import { createNetctl } from '../src/server.mjs';

const dev = { mode: 'proxy', pairHost: 'https://Box.example.ts.net/', upstreamApi: 'api-box.example.ts.net', internalHost: 'box.mfgx.localhost' };

test('direct mode needs nothing and proxies nothing', () => {
  const s = parseSettings({ mode: 'direct', pairHost: 'ignored.example.com' });
  assert.deepEqual(s, { mode: 'direct', pairHost: '', upstreamApi: '', upstreamApp: '', internalHost: '' });
  assert.deepEqual(proxiedNames(s), { api: [], app: [] });
  assert.deepEqual(cloudHosts(s), []);
  const cf = caddyfile(s);
  assert.match(cf, new RegExp(PLACEHOLDER + ' \\{'));
  assert.doesNotMatch(cf, /reverse_proxy/);
});

test('proxy settings are cleaned and checked', () => {
  const s = parseSettings(dev);
  assert.equal(s.pairHost, 'box.example.ts.net');
  assert.equal(s.upstreamApp, 'box.example.ts.net', 'the app host defaults to the pair host');
  assert.throws(() => parseSettings({ mode: 'proxy', upstreamApi: 'a.b' }), /pairHost is required/);
  assert.throws(() => parseSettings({ mode: 'proxy', pairHost: 'a.b' }), /upstreamApi is required/);
  assert.throws(() => parseSettings({ mode: 'proxy', pairHost: 'bad host', upstreamApi: 'a.b' }), /not a host name/);
  assert.throws(() => parseSettings({ mode: 'sideways' }), /mode must be/);
});

test('the proxy answers every name the gateway builds and forwards to the real hosts', () => {
  const s = parseSettings(dev);
  assert.deepEqual(proxiedNames(s), {
    api: ['api.box.example.ts.net', 'api.api-box.example.ts.net', 'api.box.mfgx.localhost'],
    app: ['box.mfgx.localhost']
  });
  const cf = caddyfile(s);
  assert.match(cf, /api\.box\.example\.ts\.net, api\.api-box\.example\.ts\.net, api\.box\.mfgx\.localhost \{\n\ttls internal/);
  /* *.ts.net names would go to Caddy's Tailscale manager (no tailscaled here: TLS alert); a no-op manager stops that */
  assert.match(cf, /tls internal \{\n\t\tget_certificate http http:\/\/127\.0\.0\.1:2021\/no-cert\n\t\}/);
  assert.match(cf, /http:\/\/127\.0\.0\.1:2021 \{\n\trespond 204\n\}/);
  assert.match(cf, /reverse_proxy https:\/\/api-box\.example\.ts\.net/);
  /* a dead pooled upstream connection must fail, not hang the gateway's sync after a restart */
  assert.match(cf, /dial_timeout 10s\n\t+response_header_timeout 120s\n\t+keepalive 30s/);
  assert.match(cf, /handle \/subscription\*/, 'Socket.IO on the internal host goes to the API host');
  assert.match(cf, /reverse_proxy https:\/\/box\.example\.ts\.net/);
  assert.equal(hostsFile(s, '172.30.0.241').trim().split('\n').slice(1).join('|'),
    '172.30.0.241 api.box.example.ts.net|172.30.0.241 api.api-box.example.ts.net|172.30.0.241 api.box.mfgx.localhost|172.30.0.241 box.mfgx.localhost');
  assert.ok(cloudHosts(s).includes('api-box.example.ts.net') && cloudHosts(s).includes('box.example.ts.net'));
});

test('the store writes the files, survives a restart, and feeds the WAN cut list', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-'));
  try {
    const a = createProxyStore({ dir });
    assert.equal(a.init(), null);
    assert.match(fs.readFileSync(path.join(dir, 'Caddyfile'), 'utf8'), /direct mode/);
    a.set(dev);
    const b = createProxyStore({ dir });
    assert.equal(b.get().mode, 'proxy');
    assert.equal(b.get().pairHost, 'box.example.ts.net');
    assert.match(fs.readFileSync(path.join(dir, 'hosts'), 'utf8'), /172\.30\.0\.241 api\.box\.example\.ts\.net/);
    const n = createNetctl({ exec: async () => ({ code: 1, stdout: '', stderr: '' }), log: {}, cloudHosts: 'fixed.example.com', proxy: b });
    const st = await n.status();
    assert.ok(st.cloudHosts.includes('fixed.example.com') && st.cloudHosts.includes('api.box.example.ts.net'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('PUT /proxy validates and GET returns what was saved', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-'));
  try {
    const n = createNetctl({ exec: async () => ({ code: 1, stdout: '', stderr: '' }), log: {}, proxy: createProxyStore({ dir }) });
    const call = (method, url, body) => new Promise(resolve => {
      const req = Object.assign(new EventEmitter(), { method, url });
      const res = { code: 0, writeHead(c) { this.code = c; }, end(b) { resolve({ code: this.code, body: b ? JSON.parse(b) : null }); } };
      n.handler(req, res);
      if (body !== undefined) { req.emit('data', JSON.stringify(body)); }
      req.emit('end');
    });
    assert.equal((await call('PUT', '/proxy', { mode: 'proxy' })).code, 400);
    const ok = await call('PUT', '/proxy', dev);
    assert.equal(ok.code, 200);
    assert.equal(ok.body.names.api.length, 3);
    assert.equal((await call('GET', '/proxy')).body.mode, 'proxy');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

