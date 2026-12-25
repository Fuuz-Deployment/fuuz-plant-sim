/* Control API, WebSocket and persistence through startSim, on a random port with a temp state file. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { startSim } from '../src/index.ts';

const appDir = new URL('../../apps/_template/', import.meta.url);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'simcore-'));
const stateFile = path.join(tmp, 'config.json');
let ctx, base;

const api = async (method, p, body, type = 'application/json') => {
  const r = await fetch(base + p, { method, headers: body !== undefined ? { 'content-type': type } : {}, body: body === undefined ? undefined : (type === 'application/json' ? JSON.stringify(body) : body) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* csv */ }
  return { status: r.status, json, text, headers: r.headers };
};

before(async () => {
  ctx = await startSim({
    app: { id: 'template', title: 'Template', protocol: 'none', version: '0.1.0' },
    appDir, defaultPreset: 'example-device', handleSignals: false,
    env: { STATE_FILE: stateFile, UI_PORT: '0', UI_HOST: '127.0.0.1', DEVICE_NAME: 'API-TEST' },
    meta: { addressFields: [{ key: 'path', label: 'Path', type: 'text' }], endpoints: () => [{ label: 'none', url: 'n/a' }] }
  });
  base = `http://127.0.0.1:${ctx.port}`;
});

after(async () => { await ctx.shutdown(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('health: 503 with the reason while the simulator cannot tick, 200 again once it can', async () => {
  ctx.sim.tick = () => { throw new Error('boom'); };
  try {
    await new Promise(r => setTimeout(r, 200));
    const h = await api('GET', '/api/health');
    assert.equal(h.status, 503);
    assert.equal(h.json.ok, false);
    assert.match(h.json.error, /boom/);
  } finally { delete ctx.sim.tick; }
  await new Promise(r => setTimeout(r, 200));
  const h = await api('GET', '/api/health');
  assert.deepEqual([h.status, h.json.ok, h.json.error], [200, true, undefined]);
});

test('meta, health, device (first-boot DEVICE_NAME applied)', async () => {
  const m = await api('GET', '/api/meta');
  assert.equal(m.status, 200);
  assert.ok(m.json.generatorTypes.sine && m.json.deviceFaults.latency && m.json.dataTypes.includes('float32'));
  assert.equal(m.json.addressFields[0].key, 'path');
  assert.equal(m.json.presets[0].id, 'example-device');
  assert.equal((await api('GET', '/api/health')).json.ok, true);
  assert.equal((await api('GET', '/api/device')).json.name, 'API-TEST');
});

test('rename, rate change, validation errors', async () => {
  const r = await api('PUT', '/api/device', { name: 'MIXER-9', updateMs: 500 });
  assert.equal(r.status, 200);
  assert.equal(r.json.name, 'MIXER-9');
  assert.equal(r.json.updateMs, 500);
  const bad = await api('PUT', '/api/device', { updateMs: 1 });
  assert.equal(bad.status, 400);
  assert.ok(Array.isArray(bad.json.details));
});

test('tags CRUD, write, CSV export/import', async () => {
  const add = await api('POST', '/api/tags', { id: 'Flow', name: 'Tank.Flow', dataType: 'float32', unit: 'l/min', writable: true, generator: { type: 'manual', value: 3 } });
  assert.equal(add.status, 201);
  assert.equal((await api('POST', '/api/tags', { id: 'Flow' })).status, 409);
  const w = await api('POST', '/api/tags/Flow/write', { value: 12.25 });
  assert.equal(w.json.value, 12.25);
  assert.equal((await api('GET', '/api/tags/Flow')).json.value, 12.25);
  const up = await api('PUT', '/api/tags/Flow', { unit: 'm3/h', updateMs: 250 });
  assert.equal(up.json.unit, 'm3/h');
  assert.equal(up.json.intervalMs, 250);
  const csv = await api('GET', '/api/tags?format=csv');
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  assert.match(csv.text, /^id,name,description,dataType/);
  assert.equal((await api('DELETE', '/api/tags/Flow')).status, 200);
  assert.equal((await api('GET', '/api/tags/Flow')).status, 404);
  const imp = await api('POST', '/api/tags/import?mode=merge', 'id,name,dataType,generator\r\nExtra,Extra.One,int16,"{""type"":""constant"",""value"":5}"\r\n', 'text/csv');
  assert.equal(imp.status, 200);
  assert.equal((await api('GET', '/api/tags/Extra')).json.dataType, 'int16');
});

test('faults, alarms, scenarios, model state over the API', async () => {
  const f = await api('POST', '/api/faults', { target: 'device', type: 'latency', params: { ms: 100 } });
  assert.equal(f.status, 201);
  assert.equal((await api('GET', '/api/device')).json.link.latencyMs, 100);
  assert.equal((await api('DELETE', '/api/faults/' + f.json.id)).status, 200);
  assert.equal((await api('POST', '/api/faults', { target: 'Nope', type: 'stuck' })).status, 400);

  const raised = await api('POST', '/api/alarms/LOW_AIR/raise', {});
  assert.ok(raised.json.find(a => a.id === 'LOW_AIR'));
  await api('POST', '/api/alarms/LOW_AIR/clear', {});
  await api('POST', '/api/alarms/ack-all', {});
  assert.equal((await api('GET', '/api/alarms')).json.active.find(a => a.id === 'LOW_AIR'), undefined);
  assert.ok((await api('GET', '/api/alarms/history')).json.length >= 3);

  const run = await api('POST', '/api/scenarios/sensor-failure/run', {});
  assert.equal(run.json[0].id, 'sensor-failure');
  await api('POST', '/api/scenarios/sensor-failure/stop', {});
  assert.equal((await api('GET', '/api/faults')).json.active.length, 0);

  const st = await api('POST', '/api/device/state', { state: 'Idle' });
  assert.equal(st.json.state, 'Idle');
  assert.equal(st.json.stateHeld, true);
  assert.equal((await api('POST', '/api/device/state', { release: true })).json.stateHeld, false);
});

test('WebSocket: hello snapshot, then live values and events', async () => {
  const ws = new WebSocket(base.replace('http', 'ws') + '/ws');
  const msgs = [];
  await new Promise((res, rej) => { ws.on('message', d => { msgs.push(JSON.parse(d)); }); ws.on('open', res); ws.on('error', rej); });
  await new Promise(r => setTimeout(r, 1300));
  await api('POST', '/api/alarms/ESTOP/raise', {});
  await new Promise(r => setTimeout(r, 200));
  ws.close();
  assert.equal(msgs[0].type, 'hello');
  assert.ok(msgs[0].snapshot.tags.length > 5);
  const vals = msgs.filter(m => m.type === 'values').flatMap(m => m.data);
  assert.ok(vals.some(v => v.id === 'Speed'), 'live Speed values arrive');
  assert.ok(msgs.some(m => m.type === 'alarm' && m.data.alarm.id === 'ESTOP'));
  assert.ok(msgs.some(m => m.type === 'device'));
  await api('POST', '/api/alarms/ESTOP/clear', {});
});

test('config persists, exports, and resets to the preset', async () => {
  await new Promise(r => setTimeout(r, 400));   /* debounced save */
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(saved.device.name, 'MIXER-9');
  assert.ok(saved.tags.find(t => t.id === 'Extra'));
  const ex = await api('GET', '/api/config/export');
  assert.equal(ex.json.device.name, 'MIXER-9');
  const reset = await api('POST', '/api/config/reset', {});
  assert.equal(reset.status, 200);
  assert.equal(reset.json.device.name, 'EXAMPLE-01');
  assert.equal(reset.json.tags.find(t => t.id === 'Extra'), undefined);
});

test('static UI fallback page when the UI is not built, 404 for unknown API routes', async () => {
  const r = await fetch(base + '/');
  assert.equal(r.status, 200);
  assert.equal((await api('GET', '/api/nope')).status, 404);
});

test('a malformed URL gets 400 and the simulator keeps running', async () => {
  assert.equal((await fetch(base + '/%E0%A4%A')).status, 400);
  assert.equal((await fetch(base + '/api/tags/%E0%A4%A')).status, 400);
  assert.equal((await api('GET', '/api/health')).status, 200);
});

test('origin rules: same private host any port, allowlist, and no Origin pass; foreign origins do not', async () => {
  const { originAllowed } = await import('../src/api.ts');
  assert.equal(originAllowed(undefined, 'localhost:7045'), true);
  assert.equal(originAllowed('http://localhost:8099', 'localhost:7045'), true);
  assert.equal(originAllowed('http://fuuz-sims', 'fuuz-sims:7045'), true);
  assert.equal(originAllowed('http://pc.tail1234.ts.net:8099', 'pc.tail1234.ts.net:7045'), true);
  assert.equal(originAllowed('http://192.168.1.20', '192.168.1.20:7045'), true);
  assert.equal(originAllowed('https://evil.example', 'localhost:7045'), false);
  assert.equal(originAllowed('null', 'localhost:7045'), false);
  /* DNS rebinding: a public name that resolves to this machine is not "the same host" */
  assert.equal(originAllowed('http://evil.example', 'evil.example:7045'), false);
  assert.equal(originAllowed('https://acme.fuuz.app', 'localhost:7045', ['https://acme.fuuz.app']), true);
  assert.equal(originAllowed('https://evil.example', 'localhost:7045', ['*']), true);
});

test('a cross-site page cannot change the simulator, and gets no CORS grant', async () => {
  const before = (await api('GET', '/api/device')).json.name;
  const r = await fetch(base + '/api/device', { method: 'PUT', headers: { 'content-type': 'text/plain', origin: 'https://evil.example' }, body: JSON.stringify({ name: 'PWNED' }) });
  assert.equal(r.status, 403);
  assert.equal(r.headers.get('access-control-allow-origin'), null);
  assert.equal((await api('GET', '/api/device')).json.name, before);
  const pre = await fetch(base + '/api/faults', { method: 'OPTIONS', headers: { origin: 'https://evil.example' } });
  assert.equal(pre.status, 403);
  const ok = await fetch(base + '/api/device', { headers: { origin: 'http://127.0.0.1:8099' } });
  assert.equal(ok.headers.get('access-control-allow-origin'), 'http://127.0.0.1:8099');
});

/* fetch cannot set Host */
const statusAs = (host, p = '/api/device') => new Promise((res, rej) => { http.get({ port: ctx.port, host: '127.0.0.1', path: p, headers: { host } }, r => { r.resume(); res(r.statusCode); }).on('error', rej); });

test('reads answer under this machine\'s names only (DNS rebinding), plus the hosts of SIM_ALLOWED_ORIGINS', async () => {
  for (const h of ['localhost:1', '127.0.0.1', '[::1]:80', '192.168.1.20:7045', 'host.docker.internal:7141', 'fuuz-sims:7045', 'pc.local', 'nas.home.arpa', 'pc.tail1234.ts.net']) { assert.equal(await statusAs(h), 200, h); }
  assert.equal(await statusAs('evil.example:7045'), 403);
  const { hostAllowed } = await import('../src/api.ts');
  assert.equal(hostAllowed(undefined), true);
  assert.equal(hostAllowed('sims.acme.com:8080', ['https://sims.acme.com']), true);
  assert.equal(hostAllowed('evil.example', ['https://sims.acme.com']), false);
  assert.equal(hostAllowed('evil.example', ['*']), true);
  const ws = new WebSocket(`ws://127.0.0.1:${ctx.port}/ws`, { headers: { host: 'evil.example' } });
  await new Promise(r => ws.on('error', r));
});

test('a malformed WebSocket frame closes that client only', async () => {
  const sock = net.connect(ctx.port, '127.0.0.1');
  sock.write('GET /ws HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n');
  await new Promise(r => sock.once('data', r));
  sock.write(Buffer.from([0xff, 0xff, 0xff, 0xff]));
  sock.resume();
  await new Promise(r => { sock.on('close', r); sock.on('error', () => {}); });
  assert.equal((await api('GET', '/api/health')).status, 200);
});

test('a datetime beyond what a Date holds does not stop the live feed', async () => {
  await api('POST', '/api/tags', { id: 'When', dataType: 'datetime', writable: true, generator: { type: 'manual', value: 0 } });
  const ws = new WebSocket(`ws://127.0.0.1:${ctx.port}/ws`), got = new Set();
  ws.on('message', m => { const d = JSON.parse(m); if (d.type === 'values') { for (const v of d.data) { got.add(v.id); } } });
  await new Promise(r => ws.on('open', r));
  assert.equal((await api('POST', '/api/tags/When/write', { value: 1e18 })).status, 200);
  for (let i = 0; i < 100 && !(got.has('When') && got.has('Speed')); i++) { await new Promise(r => setTimeout(r, 20)); }
  ws.close();
  assert.ok(got.has('When') && got.has('Speed'));
});

test('ids are decoded once, and a device name outside ASCII still exports', async () => {
  ctx.sim.setAlarmCatalog([...ctx.sim.cfg.alarms, { id: '50%25', text: 'literal' }]);
  assert.equal((await api('POST', `/api/alarms/${encodeURIComponent('50%25')}/raise`, {})).status, 200);
  await api('PUT', '/api/device', { name: 'Mischer Süd ✓' });
  assert.equal((await api('GET', '/api/config/export')).status, 200);
});

test('a saved config that cannot be used is kept beside the state file (newest 5), and the preset starts', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'rej-')), file = path.join(dir, 'config.json');
  const boot = () => startSim({ app: { id: 't', title: 'T', protocol: 'x', version: '0' }, appDir, defaultPreset: 'example-device', handleSignals: false, env: { STATE_FILE: file, UI_PORT: '0', UI_HOST: '127.0.0.1', DEVICE_NAME: 'FROM-ENV' } });
  for (let i = 0; i < 7; i++) {
    const text = i % 2 ? `{ broken ${i}` : JSON.stringify({ device: { name: 'x', updateMs: 1 }, tags: [], i });
    fs.writeFileSync(file, text);
    const c = await boot();
    assert.equal(c.sim.cfg.device.name, 'FROM-ENV');
    await c.shutdown();
    const kept = fs.readdirSync(dir).filter(f => f.startsWith('config.json.rejected-')).sort();
    assert.equal(kept.length, Math.min(i + 1, 5));
    assert.equal(fs.readFileSync(path.join(dir, kept.at(-1)), 'utf8'), text);
  }
});

test('a port in use rejects startSim and leaves nothing running', async () => {
  let sim;
  await assert.rejects(startSim({ app: { id: 't', title: 'T', protocol: 'x', version: '0' }, appDir, defaultPreset: 'example-device', handleSignals: false, routes: (_r, s) => { sim = s; }, env: { STATE_FILE: path.join(tmp, 'busy.json'), UI_PORT: String(ctx.port), UI_HOST: '127.0.0.1' } }), { code: 'EADDRINUSE' });
  assert.equal(sim.timer, null);
});
