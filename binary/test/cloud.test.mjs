/* the Kōjō cloud tunnel (phase 1): keys, the allowlist, the tunnel listener, the providers, the hub API */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { keyStore, installIdentity, secretFile, bearer, KEY_RE } from '../src/cloud-keys.mjs';
import { ALLOWLIST, allow, facesFor, refusal, NEVER } from '../src/cloud-routes.mjs';
import { LocalProvider, CloudflaredProvider } from '../src/cloud-tunnel.mjs';
import { cloudManager, rateLimiter } from '../src/cloud.mjs';
import { hubApi } from '../src/hub.mjs';
import { PROXIED } from './fixtures/proxied.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const FAKE_CF = path.join(HERE, 'fixtures', 'fake-cloudflared.mjs');
const POSIX = process.platform !== 'win32';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kojo-cloud-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
async function until(fn, ms = 5000) { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) { return true; } await sleep(50); } return false; }

/* ── keys ── */

test('keys: kojo_<install>_<256 bits>, only the hash is stored (0600), the key is shown once', () => {
  const dir = tmp();
  try {
    const ks = keyStore(dir, { installId: 'ab12cd34' });
    const { key, record } = ks.issue({ label: 'MES build', sims: ['opcua-food-plant'] });
    assert.match(key, KEY_RE);
    assert.ok(key.startsWith('kojo_ab12cd34_'));
    assert.equal(Buffer.from(key.slice(14), 'base64url').length, 32, '256 random bits');
    const file = fs.readFileSync(ks.file, 'utf8');
    assert.ok(!file.includes(key) && !file.includes(key.slice(14)), 'the key itself is not on disk');
    assert.ok(file.includes(crypto.createHash('sha256').update(key).digest('hex')), 'its SHA-256 is');
    if (POSIX) { assert.equal(fs.statSync(ks.file).mode & 0o777, 0o600); }
    assert.equal(record.access, 'read');
    assert.equal(Math.round((Date.parse(record.expires) - Date.parse(record.created)) / 86400000), 90, 'expires in 90 days by default');
    assert.ok(!('hash' in record) && ks.list().every(k => !('hash' in k)), 'the hash is never handed out');
    assert.ok(record.hint.endsWith('…') && !record.hint.includes(key.slice(-20)));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('damaged cloud files are kept as .bad and reported, not overwritten', async t => {
  const home = tmp(), dir = path.join(home, 'cloud'), lines = [], files = ['install.json', 'keys.json', 'cloud.json'];
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(dir);
  for (const f of files) { fs.writeFileSync(path.join(dir, f), '{"keys":[{"id":"k_1"'); }
  const cloud = cloudManager({ home, sims: () => [], port: 0, log: l => lines.push(l) });
  cloud.issue({ label: 'A', sims: ['x'] });
  await cloud.setSettings({ hostname: 'abc123.sims.fuuz.app' });
  for (const f of files) {
    assert.equal(fs.readFileSync(path.join(dir, f + '.bad'), 'utf8'), '{"keys":[{"id":"k_1"');
    assert.doesNotThrow(() => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
    assert.ok(lines.some(l => l.includes(f + '.bad')), f);
  }
});

test('keys: validate, wrong, malformed, another install, expiry, revoke', () => {
  const dir = tmp();
  let t = Date.parse('2026-12-20T12:00:00Z');
  try {
    const ks = keyStore(dir, { installId: 'ab12cd34', now: () => t });
    const a = ks.issue({ label: 'A', sims: ['x'], days: 1 });
    const b = ks.issue({ label: 'B', sims: ['x', 'y'], access: 'read-write' });
    assert.equal(ks.validate(a.key).ok, true);
    assert.equal(ks.validate(b.key).key.label, 'B');
    assert.equal(ks.validate(a.key.slice(0, -1) + (a.key.endsWith('A') ? 'B' : 'A')).reason, 'unknown key');
    assert.equal(ks.validate('nope').reason, 'malformed');
    assert.equal(ks.validate(null).reason, 'malformed');
    assert.equal(ks.validate(a.key.replace('ab12cd34', 'ffffffff')).reason, 'another install');
    t += 86400000 + 1;
    assert.equal(ks.validate(a.key).reason, 'expired');
    assert.equal(ks.validate(b.key).ok, true);
    ks.revoke(b.record.id);
    assert.equal(ks.validate(b.key).reason, 'revoked');
    assert.throws(() => ks.revoke('k_none'), /no key/);
    assert.throws(() => ks.issue({ label: '', sims: ['x'] }), /label/);
    assert.throws(() => ks.issue({ label: 'L', sims: [] }), /simulators/);
    assert.throws(() => ks.issue({ label: 'L', sims: ['x'], access: 'admin' }), /access/);
    assert.throws(() => ks.issue({ label: 'L', sims: ['x'], days: 999 }), /expiry/);
    /* use is counted and survives a reload */
    const c = ks.issue({ label: 'C', sims: ['x'] });
    ks.touch(c.record.id); ks.touch(c.record.id); ks.close();
    const again = keyStore(dir, { installId: 'ab12cd34', now: () => t });
    assert.equal(again.get(c.record.id).requests, 2);
    assert.ok(again.get(c.record.id).lastUsed);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('keys: rotation issues the new key first; the old one works through the overlap, then not', () => {
  const dir = tmp();
  let t = Date.parse('2026-12-20T12:00:00Z');
  try {
    const ks = keyStore(dir, { installId: 'ab12cd34', now: () => t });
    const old = ks.issue({ label: 'Tenant', sims: ['x'], access: 'read-write' });
    const r = ks.rotate(old.record.id, { overlapHours: 2 });
    assert.notEqual(r.key, old.key);
    assert.equal(r.record.label, 'Tenant'); assert.deepEqual(r.record.sims, ['x']); assert.equal(r.record.access, 'read-write');
    assert.equal(r.record.rotatedFrom, old.record.id); assert.equal(r.old.rotatedTo, r.record.id);
    assert.equal(ks.validate(old.key).ok, true, 'both work during the overlap');
    assert.equal(ks.validate(r.key).ok, true);
    t += 2 * 3600000;
    assert.equal(ks.validate(old.key).reason, 'retired (rotated)');
    assert.equal(ks.validate(r.key).ok, true);
    ks.revoke(old.record.id);
    assert.throws(() => ks.rotate(old.record.id), /revoked/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('keys: the hash compare is constant-time and runs over every key, even for a malformed or matching key', () => {
  const dir = tmp();
  const real = crypto.timingSafeEqual;
  let calls = 0;
  crypto.timingSafeEqual = (a, b) => { calls++; return real(a, b); };
  try {
    const ks = keyStore(dir, { installId: 'ab12cd34' });
    const first = ks.issue({ label: 'A', sims: ['x'] });
    ks.issue({ label: 'B', sims: ['x'] }); ks.issue({ label: 'C', sims: ['x'] });
    calls = 0; ks.validate('garbage'); assert.equal(calls, 3, 'a malformed key is compared with all three');
    calls = 0; assert.equal(ks.validate(first.key).ok, true); assert.equal(calls, 3, 'no early exit on a match');
    calls = 0; ks.validate('kojo_ab12cd34_' + 'A'.repeat(43)); assert.equal(calls, 3);
  } finally { crypto.timingSafeEqual = real; fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the install identity and secret files: user-only (0600 on POSIX), the private key never handed out', () => {
  const dir = tmp();
  try {
    const id = installIdentity(dir);
    assert.match(id.installId, /^[a-z0-9]{8}$/);
    assert.match(id.publicKey, /BEGIN PUBLIC KEY/);
    assert.ok(!('privateKey' in id));
    if (POSIX) { assert.equal(fs.statSync(id.file).mode & 0o777, 0o600); }
    assert.equal(installIdentity(dir).installId, id.installId, 'stable');
    const s = secretFile(path.join(dir, 'connector-token'));
    s.set('eyJhIjoiYiJ9');
    assert.equal(s.get(), 'eyJhIjoiYiJ9');
    if (POSIX) { assert.equal(fs.statSync(s.file).mode & 0o777, 0o600); }
    s.set(''); assert.equal(s.has(), false);
    assert.equal(bearer('Bearer abc'), 'abc'); assert.equal(bearer('Basic abc'), null); assert.equal(bearer(undefined), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

/* ── the allowlist ── */

const sim = (id, env = {}, ui = 7000) => ({ id, ui, env });
const ok = (s, method, rest, extra = {}) => allow({ sim: s, method, rest, ...extra }).ok;

test('allowlist: every simulator in sims/apps has an entry, and every face finds its port in sim.json', () => {
  const apps = path.join(REPO, 'sims', 'apps');
  const ids = fs.readdirSync(apps).filter(n => !n.startsWith('_') && fs.existsSync(path.join(apps, n, 'install', 'sim.json')));
  assert.ok(ids.length >= 24);
  for (const n of ids) {
    const j = JSON.parse(fs.readFileSync(path.join(apps, n, 'install', 'sim.json'), 'utf8'));
    assert.ok(ALLOWLIST[j.id], 'no allowlist entry for ' + j.id);
    const faces = facesFor({ id: j.id, ui: j.ui, env: j.env || {} });
    const declared = Object.entries(ALLOWLIST[j.id].faces).reduce((n2, [, f]) => n2 + (f.instances ? String(j.env[f.instances]).split(',').length : 1), 0);
    assert.equal(faces.length, declared, j.id + ': a face has no port in sim.json');
    for (const f of faces) { assert.ok((j.ports || []).includes(f.port) || j.id === 'mtconnect-cnc', j.id + ' ' + f.name + ' port ' + f.port + ' is not one of its ports'); }
    assert.equal(refusal({ id: j.id, ui: j.ui, env: j.env }, j), null, j.id + ' should be exposable');
  }
});

test('allowlist: the control API read side only; faults, config, run/stop, writes refused', () => {
  const s = sim('opcua-food-plant');
  for (const p of ['api/api/tags', 'api/api/tags/Line1.Temp', 'api/api/device', 'api/api/health', 'api/api/alarms', 'api/api/snapshot']) { assert.ok(ok(s, 'GET', p), p); }
  assert.ok(ok(s, 'HEAD', 'api/api/tags'));
  for (const [m, p] of [['POST', 'api/api/faults'], ['GET', 'api/api/faults'], ['GET', 'api/api/config/export'], ['POST', 'api/api/config/import'], ['PUT', 'api/api/device'], ['POST', 'api/api/device/state'],
    ['DELETE', 'api/api/tags/x'], ['PUT', 'api/api/tags/x'], ['POST', 'api/api/tags'], ['GET', 'api/api/log'], ['GET', 'api/api/clients'], ['POST', 'api/api/scenarios/a/run'], ['POST', 'api/api/presets'],
    ['GET', 'api/api/hub/info'], ['GET', 'api/mcp'], ['GET', 'api/ws'], ['GET', 'api/'], ['GET', 'api/console'], ['GET', 'opcua/x'], ['GET', 'api/api/tags/../faults'], ['GET', 'api/api/tags/%2e%2e/faults'], ['GET', 'api/api/tags%2Fx'], ['GET', 'api//api/tags']]) {
    assert.equal(ok(s, m, p), false, m + ' ' + p);
  }
});

test('allowlist: a path is decoded once, so the check and the simulator read the same name', () => {
  const s = sim('opcua-food-plant'), write = f => allow({ sim: s, method: 'POST', rest: 'api/api/tags/' + f + '/write', writeFields: ['A'] });
  assert.equal(write('%41').ok, true, '%41 is A');
  assert.equal(write('%2541').ok, false, '%2541 is the name %41');
  assert.equal(allow({ sim: s, method: 'GET', rest: 'api/api/tags/%25zz' }).ok, true, 'a name with a percent sign: no throw');
  assert.equal(allow({ sim: s, method: 'GET', rest: 'api/api/tags/%zz' }).ok, false);
});

test('listener: a simulator that dies in the middle of an answer ends the request, once in the log', async t => {
  const { cloud, list } = await rig(t);
  const dies = http.createServer((q, r) => { r.writeHead(200, { 'content-length': '1000' }); r.write('half'); setTimeout(() => q.socket.destroy(), 30); });
  await new Promise(r => dies.listen(0, '127.0.0.1', r));
  t.after(() => { dies.closeAllConnections(); dies.close(); });
  list[1].ui = dies.address().port;
  await cloud.expose('opcua-mes', true);
  const key = cloud.issue({ label: 'A', sims: ['opcua-mes'] }).key;
  const before = cloud.log().length;
  await assert.rejects(fetch('http://127.0.0.1:' + cloud.port() + '/s/opcua-mes/api/api/tags', { headers: { authorization: 'Bearer ' + key }, signal: AbortSignal.timeout(3000) }).then(r => r.text()), e => e.name !== 'TimeoutError');
  await new Promise(r => setTimeout(r, 50));
  assert.equal(cloud.log().length, before + 1);
});

test('allowlist: writes only to named fields', () => {
  const s = sim('opcua-food-plant');
  assert.equal(ok(s, 'POST', 'api/api/tags/Setpoint/write'), false, 'off by default');
  const a = allow({ sim: s, method: 'POST', rest: 'api/api/tags/Setpoint/write', writeFields: ['Setpoint'] });
  assert.equal(a.ok, true); assert.equal(a.write, true); assert.equal(a.field, 'Setpoint');
  assert.equal(ok(s, 'POST', 'api/api/tags/Other/write', { writeFields: ['Setpoint'] }), false);
});

test('allowlist: SAP OData, MTConnect, i3X, historian, AMR REST, Redfish', () => {
  const s4 = sim('sap-s4hana', { PROTOCOL_PORT: '8123' });
  assert.ok(ok(s4, 'GET', 'odata/sap/opu/odata/sap/API_PRODUCT_SRV/A_Product', { search: '?$top=5' }));
  assert.ok(ok(s4, 'GET', 'odata/sap/opu/odata/sap/API_PRODUCT_SRV/$metadata'));
  assert.ok(ok(s4, 'GET', 'api/api/s4/orders'));
  assert.equal(ok(s4, 'POST', 'odata/sap/opu/odata/sap/API_PRODUCT_SRV/$batch'), false);
  assert.equal(ok(s4, 'PATCH', 'odata/sap/opu/odata/sap/API_PRODUCT_SRV/A_Product(\'1\')'), false);
  assert.equal(ok(s4, 'POST', 'odata/sim/reset'), false);
  assert.equal(ok(s4, 'POST', 'api/api/s4/call'), false);
  const mock = sim('sap-odata-mock', { PORT: '8122' }, 8122);
  assert.ok(ok(mock, 'GET', 'odata/sap/opu/odata/sap/ZPP_PRODORD_SRV/ProductionOrderSet'));
  assert.equal(ok(mock, 'GET', 'odata/sap/opu/odata/sap/OTHER_SRV/X'), false);
  const ecc = sim('sap-ecc', { PROTOCOL_PORT: '8121' });
  assert.ok(ok(ecc, 'GET', 'rfc/rfc/v1/functions'));
  assert.equal(ok(ecc, 'POST', 'rfc/rfc/v1/call'), false);
  assert.equal(ok(ecc, 'POST', 'api/api/ecc/reset'), false);
  const mtc = sim('mtconnect-cnc', { INSTANCES: 'fanuc-lathe,haas-vf2', FANUC_LATHE_PROTOCOL_PORT: '5021', HAAS_VF2_PROTOCOL_PORT: '5022' });
  assert.deepEqual(facesFor(mtc).map(f => [f.name, f.port]), [['api', 7000], ['mtconnect-fanuc-lathe', 5021], ['mtconnect-haas-vf2', 5022]]);
  assert.ok(ok(mtc, 'GET', 'mtconnect-haas-vf2/current'));
  assert.ok(ok(mtc, 'GET', 'mtconnect-haas-vf2/sample', { search: '?from=1&count=100' }));
  assert.ok(ok(mtc, 'GET', 'mtconnect-fanuc-lathe/Lathe1/probe'));
  assert.equal(ok(mtc, 'GET', 'mtconnect-haas-vf2/current', { search: '?interval=1000' }), false, 'streaming is refused');
  assert.equal(ok(mtc, 'PUT', 'mtconnect-haas-vf2/Lathe1'), false);
  const i3x = sim('i3x-packaging', { PROTOCOL_PORT: '8071' });
  assert.ok(ok(i3x, 'GET', 'i3x/v1/objects'));
  assert.ok(ok(i3x, 'POST', 'i3x/v1/objects/value'), 'a read by POST');
  assert.equal(ok(i3x, 'PUT', 'i3x/v1/objects/value'), false);
  assert.equal(ok(i3x, 'POST', 'i3x/v1/subscriptions'), false);
  const hist = sim('historian', { HISTORIAN_DB_PORT: '9124', HF_STATUS_PORT: '7127' });
  assert.ok(ok(hist, 'GET', 'influx/api/v3/query_sql', { search: '?db=x&q=select+1' }));
  assert.equal(ok(hist, 'POST', 'influx/api/v3/write_lp'), false);
  assert.equal(ok(hist, 'GET', 'influx/query'), false);
  assert.match(refusal(sim('historian', { HISTORIAN_DB_PORT: '9124', HISTORIAN_URL: 'http://influx:8181' })), /real-device/);
  const amr = sim('mqtt-amr-fleet', { REST_PORT: '8053' });
  assert.ok(ok(amr, 'GET', 'rest/api/v1/robots/AMR-1'));
  assert.equal(ok(amr, 'POST', 'rest/api/v1/missions'), false);
  assert.equal(ok(amr, 'DELETE', 'rest/api/v1/missions/1'), false);
  const dc = sim('ai-datacenter', { REDFISH_PORT: '8481', PROM_PORT: '9491', DCGM_PORT: '9481', SLURM_PORT: '6881' });
  assert.ok(ok(dc, 'GET', 'redfish/redfish/v1/Systems/node1'));
  assert.ok(ok(dc, 'POST', 'prometheus/api/v1/query'));
  assert.equal(ok(dc, 'PATCH', 'redfish/redfish/v1/Systems/node1'), false);
  const coil = sim('coil-line', { CONTROL_PORT: '4863' });
  assert.ok(ok(coil, 'GET', 'control/state'));
  assert.equal(ok(coil, 'POST', 'control/plant'), false, 'no plant swap');
  assert.equal(ok(coil, 'POST', 'control/backfill'), false, 'no backfill');
  assert.equal(ok(coil, 'GET', 'control/backfill/1'), false);
  assert.equal(ok(coil, 'GET', 'control/stream'), false);
  assert.match(refusal(sim('not-a-sim')), /no cloud allowlist/);
  assert.match(refusal(sim('opcua-food-plant'), { realDevice: true }), /real equipment/);
  assert.ok(NEVER.length > 3);
});

test('rateLimiter: fixed windows', () => {
  let t = 0;
  const r = rateLimiter(2, 1000, () => t);
  assert.equal(r.hit('a'), true); assert.equal(r.hit('a'), true); assert.equal(r.hit('a'), false); assert.equal(r.hit('b'), true);
  t = 1000; assert.equal(r.hit('a'), true);
});

/* ── the listener, end to end on localhost with the local provider and a stand-in simulator ── */

async function fakeSim() {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization || null, cookie: req.headers.cookie || null, body });
      if (req.url.startsWith('/api/slow')) { return; }
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'sid=1' });
      res.end(JSON.stringify({ path: req.url, method: req.method }));
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  return { port: srv.address().port, seen, close: () => new Promise(r => { srv.closeAllConnections?.(); srv.close(r); }) };
}
const call = (port, p, { method = 'GET', headers = {}, body = null } = {}) => new Promise((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, path: p, method, headers }, res => { let b = ''; res.on('data', d => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b })); });
  req.on('error', reject);
  if (body) { req.write(body); }
  req.end();
});

async function rig(t, { limits = {}, simJson = {} } = {}) {
  const home = tmp(), up = await fakeSim();
  const logs = [];
  const list = [{ id: 'opcua-food-plant', title: 'Food plant', ui: up.port, env: {}, dir: home }, { id: 'opcua-mes', title: 'MES', ui: up.port, env: {}, dir: home }];
  const cloud = cloudManager({ home, sims: () => list, log: l => logs.push(l), port: 0, provider: 'local', limits, readSimJson: s => simJson[s.id] || {} });
  t.after(async () => { await cloud.shutdown(); await up.close(); fs.rmSync(home, { recursive: true, force: true }); });
  return { home, up, cloud, logs, list };
}

test('listener: local provider, expose one simulator, read with the key; without, wrong, other sim, revoked all 401; a forbidden route 404', async t => {
  const { cloud, up, logs } = await rig(t, { limits: { failsPerSourcePerMin: 100 } });
  assert.equal(cloud.status().listener.running, false, 'nothing listens until something is exposed');
  await cloud.expose('opcua-food-plant', true);
  const port = cloud.port();
  assert.ok(port);
  assert.equal(cloud.status().provider.state, 'running');
  assert.equal(cloud.status().provider.url, 'http://127.0.0.1:' + port);
  const { key, record } = cloud.issue({ label: 'MES build', sims: ['opcua-food-plant', 'opcua-mes'] });
  const auth = { authorization: 'Bearer ' + key };

  const good = await call(port, '/s/opcua-food-plant/api/api/tags?x=1', { headers: { ...auth, cookie: 'a=b', 'x-sim-authorization': 'Basic dTpw' } });
  assert.equal(good.status, 200);
  assert.deepEqual(JSON.parse(good.body), { path: '/api/tags?x=1', method: 'GET' });
  assert.equal(good.headers['set-cookie'], undefined, 'no cookies back');
  const fwd = up.seen.at(-1);
  assert.equal(fwd.authorization, 'Basic dTpw', 'X-Sim-Authorization goes on as Authorization');
  assert.equal(fwd.cookie, null, 'nothing else goes on');
  const plain = await call(port, '/s/opcua-food-plant/api/api/tags', { headers: auth });
  assert.equal(plain.status, 200);
  assert.equal(up.seen.at(-1).authorization, null, 'the Kōjō key is never sent on');

  const unauth = { status: 401, body: '{"error":"unauthorized"}' };
  const same = r => ({ status: r.status, body: r.body });
  assert.deepEqual(same(await call(port, '/s/opcua-food-plant/api/api/tags')), unauth, 'no key');
  assert.deepEqual(same(await call(port, '/s/opcua-food-plant/api/api/tags', { headers: { authorization: 'Bearer kojo_' + cloud.identity.installId + '_' + 'x'.repeat(43) } })), unauth, 'wrong key');
  assert.deepEqual(same(await call(port, '/s/opcua-food-plant/api/api/tags', { headers: { authorization: 'Basic ' + key } })), unauth, 'not a bearer');
  /* a good key on a route the allowlist does not forward: 404, saying so and listing the base URLs that work */
  const route = r => { assert.equal(r.status, 404); const j = JSON.parse(r.body); assert.match(j.error, /is not an allowed route on opcua-food-plant/); assert.ok(j.baseUrls.some(b => b.base === '/s/opcua-food-plant/api/')); };
  route(await call(port, '/s/opcua-food-plant/api/api/faults', { headers: auth, method: 'POST', body: '{}' }));
  route(await call(port, '/s/opcua-food-plant/api/api/config/export', { headers: auth }));
  assert.deepEqual(same(await call(port, '/s/opcua-mes/api/api/tags', { headers: auth })), unauth, 'in scope but not exposed');
  assert.deepEqual(same(await call(port, '/api/hub/info', { headers: auth })), unauth, 'the console API is not here');
  assert.deepEqual(same(await call(port, '/', { headers: auth })), unauth, 'nor the console');
  assert.deepEqual(same(await call(port, '/mcp', { headers: auth, method: 'POST', body: '{}' })), unauth, 'nor MCP');
  route(await call(port, '/s/opcua-food-plant/api/api/hub/quit', { headers: auth, method: 'POST' }));
  assert.equal(up.seen.filter(s => /faults|config|hub|mcp/.test(s.url)).length, 0, 'none of them reached the simulator');

  assert.equal(cloud.keys.get(record.id).requests, 2, 'use is counted');
  cloud.revoke(record.id);
  assert.deepEqual(same(await call(port, '/s/opcua-food-plant/api/api/tags', { headers: auth })), unauth, 'revoked');

  const lg = cloud.log();
  assert.ok(lg.some(e => e.status === 401 && e.reason === 'key: revoked'));
  assert.ok(lg.some(e => e.reason === 'key: malformed'));
  assert.ok(lg.every(e => !JSON.stringify(e).includes(key)), 'the request log never holds the key');
  assert.ok(logs.length && logs.every(l => !l.includes(key) && !l.includes(key.slice(14))), 'nor the app log');
  assert.ok(logs.some(l => /refused 127\.0\.0\.1 GET/.test(l)), 'failed attempts are logged');
});

test('listener: other kinds of key scope: another simulator, read-only key writing, write of a named field', async t => {
  const { cloud, up } = await rig(t);
  await cloud.expose('opcua-food-plant', true, { writes: ['Setpoint'] });
  await cloud.expose('opcua-mes', true);
  const port = cloud.port();
  const ro = cloud.issue({ label: 'A', sims: ['opcua-mes'] }).key;
  const rw = cloud.issue({ label: 'B', sims: ['opcua-food-plant'], access: 'read-write' }).key;
  const roFood = cloud.issue({ label: 'C', sims: ['opcua-food-plant'] }).key;
  const h = k => ({ authorization: 'Bearer ' + k, 'content-type': 'application/json' });
  assert.equal((await call(port, '/s/opcua-food-plant/api/api/tags', { headers: h(ro) })).status, 401, 'not in its scope');
  assert.equal((await call(port, '/s/opcua-mes/api/api/tags', { headers: h(ro) })).status, 200);
  assert.equal((await call(port, '/s/opcua-food-plant/api/api/tags/Setpoint/write', { method: 'POST', headers: h(roFood), body: '{"value":1}' })).status, 401, 'read-only key');
  assert.equal((await call(port, '/s/opcua-food-plant/api/api/tags/Other/write', { method: 'POST', headers: h(rw), body: '{"value":1}' })).status, 404, 'field not named');
  const w = await call(port, '/s/opcua-food-plant/api/api/tags/Setpoint/write', { method: 'POST', headers: h(rw), body: '{"value":1}' });
  assert.equal(w.status, 200);
  assert.equal(up.seen.at(-1).body, '{"value":1}');
  assert.equal((await call(port, '/s/opcua-mes/api/api/tags/Setpoint/write', { method: 'POST', headers: h(rw), body: '{"value":1}' })).status, 401);
});

test('listener: 64 KB body limit, failed attempts limited per source, never a good key', async t => {
  const { cloud } = await rig(t, { limits: { failsPerSourcePerMin: 3, perKeyPerMin: 12, timeoutMs: 300 } });
  await cloud.expose('opcua-food-plant', true, { writes: ['Setpoint'] });
  const port = cloud.port();
  const key = cloud.issue({ label: 'A', sims: ['opcua-food-plant'], access: 'read-write' }).key;
  const h = { authorization: 'Bearer ' + key, 'content-type': 'application/json' };
  const big = await call(port, '/s/opcua-food-plant/api/api/tags/Setpoint/write', { method: 'POST', headers: { ...h, 'content-length': String(64 * 1024 + 1) }, body: 'x'.repeat(64 * 1024 + 1) });
  assert.equal(big.status, 413);
  assert.equal((await call(port, '/s/opcua-food-plant/api/api/tags/Setpoint/write', { method: 'POST', headers: h, body: '{"value":"' + 'x'.repeat(60000) + '"}' })).status, 200, 'under 64 KB is fine');
  /* failed attempts: 3 get 401, then 429; a good key from that source still works (tenants can share an address) */
  const st = [];
  for (let i = 0; i < 5; i++) { st.push((await call(port, '/s/opcua-food-plant/api/api/tags', { headers: { authorization: 'Bearer nope' } })).status); }
  assert.deepEqual(st.slice(0, 3), [401, 401, 401]);
  assert.equal(st[3], 429); assert.equal(st[4], 429);
  assert.equal((await call(port, '/s/opcua-food-plant/api/api/tags', { headers: h })).status, 200);
  const locked = await call(port, '/s/opcua-food-plant/api/api/tags', { headers: { authorization: 'Bearer nope' } });
  assert.ok(Number(locked.headers['retry-after']) >= 1);
  /* more bad requests than a key may make: the good key from the same address is not locked out */
  for (let i = 0; i < 15; i++) { await call(port, '/s/opcua-food-plant/api/api/tags', i % 2 ? {} : { headers: { authorization: 'Bearer nope' } }); }
  assert.equal((await call(port, '/s/opcua-food-plant/api/api/tags', { headers: h })).status, 200, 'after a flood without a key');
  assert.equal((await call(port, '/x', { method: 'POST', headers: { 'content-length': String(64 * 1024 + 1) }, body: 'x'.repeat(64 * 1024 + 1) })).status, 429, 'nothing but the limit without a key');
});

test('listener: per-key limit and the response timeout', async t => {
  const { cloud, up, list } = await rig(t, { limits: { perKeyPerMin: 3, timeoutMs: 300 } });
  /* a simulator whose tags never answer */
  const hang = http.createServer(() => {});
  await new Promise(r => hang.listen(0, '127.0.0.1', r));
  t.after(() => { hang.closeAllConnections?.(); hang.close(); });
  list[1].ui = hang.address().port;
  await cloud.expose('opcua-mes', true);
  const port = cloud.port();
  const key = cloud.issue({ label: 'A', sims: ['opcua-mes'] }).key;
  const h = { authorization: 'Bearer ' + key };
  const t0 = Date.now();
  const r = await call(port, '/s/opcua-mes/api/api/tags', { headers: h });
  assert.equal(r.status, 504); assert.ok(Date.now() - t0 < 3000);
  await call(port, '/s/opcua-mes/api/api/tags', { headers: h });
  await call(port, '/s/opcua-mes/api/api/tags', { headers: h });
  assert.equal((await call(port, '/s/opcua-mes/api/api/tags', { headers: h })).status, 429, 'per key');
  const other = cloud.issue({ label: 'B', sims: ['opcua-mes'] }).key;
  assert.equal((await call(port, '/s/opcua-mes/api/api/none', { headers: { authorization: 'Bearer ' + other } })).status, 404, 'another key has its own limit');
  assert.ok(up);
});

test('exposure: refused for real-device settings; ends when switched off; kept after quit by default, unless Keep after quit is off', async t => {
  const { cloud, home, list } = await rig(t, { simJson: { 'opcua-mes': { realDevice: true } } });
  await assert.rejects(cloud.expose('opcua-mes', true), /real equipment/);
  await assert.rejects(cloud.expose('nope', true), /no simulator/);
  await cloud.expose('opcua-food-plant', true);
  assert.equal(cloud.status().listener.running, true);
  await cloud.expose('opcua-food-plant', false);
  assert.equal(cloud.status().listener.running, false, 'the listener stops with the last exposure');
  await cloud.expose('opcua-food-plant', true);
  assert.equal(cloud.status().exposed.find(e => e.id === 'opcua-food-plant').pinned, true, 'Keep after quit is on by default');
  list.push({ id: 'sap-odata-mock', title: 'OData', ui: 1, env: { PORT: '18122' }, dir: home });
  await cloud.expose('sap-odata-mock', true, { pinned: false });
  await cloud.shutdown();
  const again = cloudManager({ home, sims: () => list, port: 0, provider: 'local' });
  t.after(() => again.shutdown());
  assert.deepEqual(again.status().exposed.map(e => e.id), ['opcua-food-plant'], 'only the pinned one stays');
  assert.deepEqual(await again.init(), ['opcua-food-plant'], 'init names the kept ones, for the app to start them');
  assert.equal(again.status().listener.running, true, 'and comes back on start');
});

test('exposure: a simulator set up for a real device after it was exposed is refused at once, and dropped on the next start', async t => {
  const simJson = {};
  const { cloud, home, list, logs } = await rig(t, { simJson });
  await cloud.expose('opcua-food-plant', true);
  await cloud.expose('opcua-mes', true);
  const { key } = cloud.issue({ label: 'x', sims: ['opcua-food-plant'] });
  const read = () => call(cloud.status().listener.port, '/s/opcua-food-plant/api/api/tags', { headers: { authorization: 'Bearer ' + key } });
  assert.equal((await read()).status, 200);
  simJson['opcua-food-plant'] = { realDevice: true };
  assert.equal((await read()).status, 401);
  assert.ok(logs.some(l => /real equipment/.test(l)), 'the log says why');
  await cloud.shutdown();
  const again = cloudManager({ home, sims: () => list, port: 0, provider: 'local', readSimJson: s => simJson[s.id] || {} });
  t.after(() => again.shutdown());
  assert.deepEqual(await again.init(), ['opcua-mes']);
});

/* ── providers ── */

test('provider: local', async () => {
  const p = new LocalProvider();
  assert.equal(p.status().state, 'stopped');
  await p.start({ port: 4999 });
  assert.equal(p.status().url, 'http://127.0.0.1:4999');
  await p.stop();
  assert.equal(p.status().state, 'stopped');
});

test('provider: cloudflared says what it needs without a binary or token', async () => {
  let bin = null, tok = null;
  const p = new CloudflaredProvider({ binary: () => bin, token: () => tok });
  assert.equal(p.status().state, 'unconfigured');
  assert.match(p.status().note, /path to a cloudflared binary/);
  assert.match(p.status().note, /connector token/);
  bin = path.join(os.tmpdir(), 'no-such-cloudflared'); tok = 't';
  assert.match((await p.start({ port: 1 })).note, /not at/);
  assert.equal(p.child, null, 'nothing started');
});

test('provider: a cloudflared that cannot be started is failed, not running, and stop returns', async t => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'cloudflared');
  const p = new CloudflaredProvider({ binary: () => bin, token: () => 't', logFile: path.join(dir, 'cloudflared.log') });
  p.needs = () => []; /* the file goes away between the check and the start */
  await p.start({ port: 1 });
  assert.ok(await until(() => p.status().state === 'failed'), p.status().state);
  assert.match(p.status().error, /not at/);
  await sleep(2100); /* past the timer that takes a quiet cloudflared for running */
  assert.equal(p.status().state, 'failed');
  const stopped = await Promise.race([p.stop(), sleep(3000)]);
  assert.equal(stopped?.state, 'stopped');
  await p.start({ port: 1 });
  assert.equal((await Promise.race([p.stop(), sleep(3000)]))?.state, 'stopped', 'also right after the start');
});

test('provider: cloudflared lifecycle with a fake binary: start, token in TUNNEL_TOKEN not argv, connected, restart after a crash, stop', async t => {
  const dir = tmp();
  const out = path.join(dir, 'starts.jsonl');
  process.env.FAKE_CF_OUT = out; process.env.FAKE_CF_EXIT_FIRST = '1';
  const token = 'eyJhIjoiY29ubmVjdG9yLXRva2VuIn0';
  const logs = [];
  const p = new CloudflaredProvider({ binary: () => FAKE_CF, token: () => token, hostname: () => 'abc123.sims.fuuz.app', logFile: path.join(dir, 'cloudflared.log'), log: l => logs.push(l), backoff: [100, 100] });
  t.after(async () => { await p.stop(); delete process.env.FAKE_CF_OUT; delete process.env.FAKE_CF_EXIT_FIRST; fs.rmSync(dir, { recursive: true, force: true }); });
  const s = await p.start({ port: 4999 });
  assert.ok(['starting', 'running'].includes(s.state));
  assert.equal(s.url, 'https://abc123.sims.fuuz.app');
  assert.ok(await until(() => fs.existsSync(out)));
  const first = JSON.parse(fs.readFileSync(out, 'utf8').split('\n')[0]);
  assert.deepEqual(first.argv, ['tunnel', '--no-autoupdate', 'run']);
  assert.equal(first.token, token, 'the token comes in TUNNEL_TOKEN');
  assert.ok(!first.argv.join(' ').includes(token), 'not on the command line');
  /* the first one crashes after 200 ms: it is started again */
  assert.ok(await until(() => fs.readFileSync(out, 'utf8').split('\n').filter(Boolean).length >= 2), 'restarted after the crash');
  assert.ok(logs.some(l => /exited/.test(l)));
  assert.ok(await until(() => p.status().connected), 'connected (its log line)');
  assert.equal(p.status().state, 'running');
  const pid = p.status().pid;
  await p.stop();
  assert.equal(p.status().state, 'stopped');
  assert.equal(p.child, null);
  assert.ok(await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }), 'the process is gone');
  const n = fs.readFileSync(out, 'utf8').split('\n').filter(Boolean).length;
  await sleep(400);
  assert.equal(fs.readFileSync(out, 'utf8').split('\n').filter(Boolean).length, n, 'not restarted after stop');
  assert.ok(!fs.readFileSync(path.join(dir, 'cloudflared.log'), 'utf8').includes(token), 'its log never holds the token');
});

test('provider: the cloud manager starts cloudflared with the first exposure and stops it with the last', async t => {
  const dir = tmp();
  const out = path.join(dir, 'starts.jsonl');
  process.env.FAKE_CF_OUT = out;
  const up = await fakeSim();
  const list = [{ id: 'opcua-food-plant', title: 'Food plant', ui: up.port, env: {}, dir }];
  const cloud = cloudManager({ home: dir, sims: () => list, port: 0 });
  t.after(async () => { await cloud.shutdown(); await up.close(); delete process.env.FAKE_CF_OUT; fs.rmSync(dir, { recursive: true, force: true }); });
  await cloud.setSettings({ provider: 'cloudflared', cloudflaredPath: FAKE_CF, hostname: 'abc123.sims.fuuz.app', token: 'tok-123' });
  assert.equal(cloud.status().provider.state, 'stopped');
  assert.equal(cloud.token.get(), 'tok-123');
  await cloud.expose('opcua-food-plant', true);
  assert.ok(await until(() => fs.existsSync(out)));
  assert.equal(cloud.status().hostname, 'https://abc123.sims.fuuz.app');
  const pid = cloud.status().provider.pid;
  assert.ok(pid);
  /* through cloudflared the source is its cf-connecting-ip */
  const key = cloud.issue({ label: 'A', sims: ['opcua-food-plant'] }).key;
  await call(cloud.port(), '/s/opcua-food-plant/api/api/tags', { headers: { authorization: 'Bearer ' + key, 'cf-connecting-ip': '203.0.113.9' } });
  assert.equal(cloud.log().at(-1).source, '203.0.113.9');
  await cloud.expose('opcua-food-plant', false);
  assert.equal(cloud.status().provider.state, 'stopped');
  assert.ok(await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }));
});

test('a tunnel port in use at start: saving another one starts the listener', async t => {
  const home = tmp(), up = await fakeSim(), busy = net.createServer();
  await new Promise(r => busy.listen(0, '127.0.0.1', r));
  const list = [{ id: 'opcua-food-plant', title: 'Food plant', ui: up.port, env: {}, dir: home }];
  fs.mkdirSync(path.join(home, 'cloud'));
  fs.writeFileSync(path.join(home, 'cloud', 'cloud.json'), JSON.stringify({ exposed: { 'opcua-food-plant': { pinned: true, writes: [] } }, settings: { port: busy.address().port } }));
  const cloud = cloudManager({ home, sims: () => list });
  t.after(async () => { await cloud.shutdown(); await up.close(); busy.close(); fs.rmSync(home, { recursive: true, force: true }); });
  await cloud.init();
  assert.equal(cloud.port(), null);
  await assert.rejects(cloud.setSettings({ port: busy.address().port }), /in use/);
  const port = await freePort();
  await cloud.setSettings({ port });
  assert.equal(cloud.port(), port);
});

/* ── the hub API ── */

const fakeReq = (method, url, body = null, headers = {}) => {
  const req = new http.IncomingMessage(new net.Socket());
  Object.assign(req, { method, url, headers: { host: 'localhost:4880', ...headers } });
  process.nextTick(() => { if (body != null) { req.push(JSON.stringify(body)); } req.push(null); });
  return req;
};
const fakeRes = () => { const r = { status: 0, body: '', writeHead(s) { r.status = s; }, end(b) { r.body = b || ''; r.done?.(); } }; r.wait = new Promise(res => { r.done = res; }); return r; };
async function hubCall(h, method, p, body, headers) { const res = fakeRes(); h(fakeReq(method, p, body, headers), res, p); await res.wait; return { status: res.status, json: JSON.parse(res.body) }; }

test('hub API /api/hub/cloud: status, issue (the key once), revoke, settings without the token; changes only from this computer', async t => {
  const { cloud, list } = await rig(t);
  const h = hubApi({ manager: { sims: () => list, roots: [] }, settings: { get: () => ({}), tenants: () => [], active: () => null, setup: () => ({}) }, cloud, engine: () => ({}), quit: () => {}, version: 'x', appName: 'Kōjō' });
  const st = await hubCall(h, 'GET', '/api/hub/cloud');
  assert.equal(st.status, 200);
  assert.deepEqual(st.json.sims.map(s => [s.id, s.exposable]), [['opcua-food-plant', true], ['opcua-mes', true]]);
  assert.equal(st.json.anyExposed, false);
  assert.equal((await hubCall(h, 'POST', '/api/hub/cloud/expose', { sim: 'opcua-food-plant' }, { origin: 'https://evil.example' })).status, 403, 'not from another page');
  assert.equal((await hubCall(h, 'POST', '/api/hub/cloud/expose', { sim: 'opcua-food-plant' }, { host: 'kojo.example:4880' })).status, 403);
  /* passed on by a proxy, with this computer's name put in Host: not this computer */
  for (const [name, headers] of Object.entries(PROXIED)) {
    assert.equal((await hubCall(h, 'POST', '/api/hub/cloud/expose', { sim: 'opcua-food-plant' }, headers)).status, 403, name);
    assert.equal((await hubCall(h, 'GET', '/api/hub/cloud', null, headers)).status, 403, name + ' GET');
  }
  const ex = await hubCall(h, 'POST', '/api/hub/cloud/expose', { sim: 'opcua-food-plant' });
  assert.equal(ex.json.anyExposed, true);
  const k = await hubCall(h, 'POST', '/api/hub/cloud/keys', { label: 'MES', sims: ['opcua-food-plant'] });
  assert.match(k.json.key, KEY_RE);
  const after = await hubCall(h, 'GET', '/api/hub/cloud');
  assert.ok(!JSON.stringify(after.json).includes(k.json.key), 'the key is not shown again');
  assert.ok(!JSON.stringify(after.json).includes(crypto.createHash('sha256').update(k.json.key).digest('hex')), 'nor its hash');
  assert.equal(after.json.keys.length, 1);
  const set = await hubCall(h, 'POST', '/api/hub/cloud/settings', { token: 'secret-token-1', hostname: 'abc.sims.fuuz.app' });
  assert.equal(set.json.settings.hasToken, true);
  assert.ok(!JSON.stringify(set.json).includes('secret-token-1'));
  assert.equal((await hubCall(h, 'POST', '/api/hub/cloud/settings', { port: 80 })).status, 400);
  assert.equal((await hubCall(h, 'POST', '/api/hub/cloud/settings', { cloudflaredPath: 'relative/cloudflared' })).status, 400);
  const rv = await hubCall(h, 'POST', '/api/hub/cloud/keys/' + k.json.record.id + '/revoke');
  assert.ok(rv.json.key.revoked);
  assert.equal((await hubCall(h, 'POST', '/api/hub/cloud/expose', { sim: 'opcua-food-plant', on: false })).json.anyExposed, false);
});
