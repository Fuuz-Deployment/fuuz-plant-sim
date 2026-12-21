/* the Cloud page's Get started guide: example paths, the state-to-steps logic, and the tunnel test endpoint */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALLOWLIST, allow, facesFor, examplePath, describeFaces } from '../src/cloud-routes.mjs';
import { cloudManager, explainTest, LIMITS } from '../src/cloud.mjs';
import { cloudSteps } from '../src/cloud-guide.mjs';
import { hubApi } from '../src/hub.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kojo-guide-'));

/* ── example paths ── */

test('examplePath: every face of every simulator has one, and the allowlist lets GET through for it', () => {
  const apps = path.join(REPO, 'sims', 'apps');
  for (const n of fs.readdirSync(apps).filter(x => !x.startsWith('_') && fs.existsSync(path.join(apps, x, 'install', 'sim.json')))) {
    const j = JSON.parse(fs.readFileSync(path.join(apps, n, 'install', 'sim.json'), 'utf8'));
    const sim = { id: j.id, ui: j.ui, env: j.env || {} };
    for (const f of facesFor(sim)) {
      const ex = examplePath(f);
      assert.ok(!ex.startsWith('/'), j.id + ' ' + f.name + ': no leading slash');
      const a = allow({ sim, method: 'GET', rest: f.name + '/' + ex });
      assert.equal(a.ok, true, j.id + ' ' + f.name + ' ' + ex + ': ' + a.reason);
      assert.equal(a.write, false);
    }
  }
  const mtc = { id: 'mtconnect-cnc', ui: 7021, env: { INSTANCES: 'fanuc-lathe', FANUC_LATHE_PROTOCOL_PORT: '5021' } };
  assert.deepEqual(describeFaces(mtc).map(f => [f.name, f.example]), [['api', 'api/tags'], ['mtconnect-fanuc-lathe', 'current']]);
  const mock = facesFor({ id: 'sap-odata-mock', ui: 1, env: { PORT: '4004' } })[0];
  assert.equal(examplePath(mock), 'sap/opu/odata/sap/ZPP_PRODORD_SRV', 'a wildcard route gives its root');
  assert.ok(Object.keys(ALLOWLIST).length > 20);
});

/* ── the steps ── */

const NOW = Date.parse('2026-12-21T12:00:00Z');
const later = new Date(NOW + 86400000 * 30).toISOString();
const face = (name, example) => ({ name, example, port: 1, routes: [], writes: [], refuseQuery: [] });
const mtcSim = (o = {}) => ({ id: 'mtconnect-cnc', title: 'CNC machines (MTConnect)', exposable: true, why: null, exposed: false, faces: [face('api', 'api/tags'), face('mtconnect-fanuc-lathe', 'current')], ...o });
const keyRec = (o = {}) => ({ id: 'k_1', label: 'Build', hint: 'kojo_ab12cd34_AbCd…', sims: ['mtconnect-cnc'], access: 'read', created: new Date(NOW).toISOString(), expires: later, revoked: null, retireAt: null, ...o });
const data = (o = {}) => ({ provider: { provider: 'local', state: 'stopped' }, settings: { provider: 'local', port: 4895 }, base: 'http://127.0.0.1:4895', sims: [mtcSim()], keys: [], log: [], ...o });
const states = g => g.steps.map(s => s.id + ':' + s.state);

test('steps: nothing set up (Local only, nothing exposed)', () => {
  const g = cloudSteps(data(), { now: NOW });
  assert.deepEqual(states(g), ['tunnel:w', 'expose:n', 'key:n', 'connection:u', 'test:u']);
  assert.equal(g.local, true);
  assert.equal(g.sim, null, 'no simulator picked');
  assert.equal(g.current, 1, 'Local only counts as done (with its caveat); exposing is next');
  assert.match(g.steps[0].summary, /Fuuz cloud cannot reach it/);
  assert.match(g.steps[0].next, /not available yet/, 'says plainly that the tunnel service does not exist yet');
  assert.match(g.steps[1].next, /Pick a simulator/);
  assert.ok(g.steps.every(s => s.done || s.next), 'every step not done says what to do next');
});

test('steps: cloudflared without a token or hostname says what it needs; set up but stopped is done', () => {
  let g = cloudSteps(data({ settings: { provider: 'cloudflared', port: 4895 }, provider: { provider: 'cloudflared', state: 'unconfigured', needs: ['the path to a cloudflared binary (Cloud › Tunnel)', 'a connector token (today your Cloudflare tunnel\'s token; later from the Fuuz tunnel service)'] }, base: null }), { now: NOW });
  assert.equal(g.steps[0].state, 'n');
  assert.match(g.steps[0].next, /cloudflared binary.*connector token.*public hostname/);
  assert.match(g.steps[0].next, /Zero Trust/);
  assert.equal(g.current, 0);
  g = cloudSteps(data({ settings: { provider: 'cloudflared', hostname: 'kojo.example.com' }, provider: { provider: 'cloudflared', state: 'stopped', needs: [] }, base: 'https://kojo.example.com' }), { now: NOW });
  assert.equal(g.steps[0].state, 'y');
  assert.match(g.steps[0].summary, /starts when you expose/);
  g = cloudSteps(data({ settings: { provider: 'cloudflared', hostname: 'kojo.example.com' }, provider: { provider: 'cloudflared', state: 'failed', needs: [], error: 'cloudflared is not at C:\\x' }, base: 'https://kojo.example.com' }), { now: NOW });
  assert.equal(g.steps[0].state, 'n');
  assert.match(g.steps[0].next, /not at/);
});

test('steps: a simulator picked by ?sim=, then exposed, faces with the real base URLs', () => {
  let g = cloudSteps(data(), { sim: 'mtconnect-cnc', now: NOW });
  assert.equal(g.sim.id, 'mtconnect-cnc');
  assert.equal(g.steps[1].state, 'n');
  assert.match(g.steps[1].next, /Switch on Expose/);
  g = cloudSteps(data({ sims: [mtcSim({ exposed: true })], provider: { provider: 'local', state: 'running' } }), { now: NOW });
  assert.equal(g.sim.id, 'mtconnect-cnc', 'the exposed one, when none is picked');
  assert.deepEqual(states(g).slice(0, 3), ['tunnel:w', 'expose:y', 'key:n']);
  assert.equal(g.current, 2);
  assert.deepEqual(g.faces, [
    { name: 'mtconnect-fanuc-lathe', example: 'current', connection: 'kojo-mtconnect-cnc-mtconnect-fanuc-lathe', baseUrl: 'http://127.0.0.1:4895/s/mtconnect-cnc/mtconnect-fanuc-lathe/' },
    { name: 'api', example: 'api/tags', connection: 'kojo-mtconnect-cnc-api', baseUrl: 'http://127.0.0.1:4895/s/mtconnect-cnc/api/' }], 'the protocol face first, the control API last');
  assert.match(g.steps[2].next, /Generate a key/);
  assert.match(cloudSteps(data(), { sim: 'mtconnect-cnc', now: NOW }).steps[2].next, /Expose a simulator first/);
  const no = cloudSteps(data({ sims: [mtcSim({ exposable: false, why: 'its sim.json marks it as connected to real equipment' })] }), { sim: 'mtconnect-cnc', now: NOW });
  assert.equal(no.steps[1].state, 'n');
  assert.match(no.steps[1].next, /real equipment/);
  assert.deepEqual(no.faces, []);
});

test('steps: a key in memory, an older key, and keys that do not count (revoked, expired, retired, other scope)', () => {
  const exposed = { sims: [mtcSim({ exposed: true })] };
  const mem = { key: 'kojo_ab12cd34_' + 'x'.repeat(43), record: keyRec() };
  let g = cloudSteps(data({ ...exposed, keys: [keyRec()] }), { key: mem, now: NOW });
  assert.equal(g.steps[2].state, 'y');
  assert.equal(g.key, mem);
  assert.match(g.steps[2].summary, /shown once/);
  g = cloudSteps(data({ ...exposed, keys: [keyRec()] }), { now: NOW });
  assert.equal(g.steps[2].state, 'y', 'a key issued earlier counts');
  assert.equal(g.key, null, 'but is not in memory: the test asks to paste it');
  assert.match(g.steps[2].summary, /issue another/);
  for (const k of [keyRec({ revoked: new Date(NOW).toISOString() }), keyRec({ expires: new Date(NOW - 1).toISOString() }), keyRec({ retireAt: new Date(NOW - 1).toISOString() }), keyRec({ sims: ['opcua-mes'] })]) {
    assert.equal(cloudSteps(data({ ...exposed, keys: [k] }), { now: NOW }).steps[2].state, 'n', JSON.stringify(k));
  }
  g = cloudSteps(data({ ...exposed, keys: [keyRec({ revoked: new Date(NOW).toISOString() })] }), { key: mem, now: NOW });
  assert.equal(g.key, null, 'a key revoked since it was issued is not used for the test');
});

test('steps: the connection and the test: passed and waiting, Kojo\'s own test is not Fuuz, Fuuz got through', () => {
  const base = data({ sims: [mtcSim({ exposed: true })], keys: [keyRec()] });
  const mem = { key: 'k', record: keyRec() };
  let g = cloudSteps(base, { key: mem, now: NOW });
  assert.deepEqual(states(g), ['tunnel:w', 'expose:y', 'key:y', 'connection:u', 'test:u']);
  assert.equal(g.current, 3);
  g = cloudSteps(base, { key: mem, made: { 'mtconnect-cnc': true }, now: NOW });
  assert.equal(g.steps[3].state, 'y', 'the user says the connection exists');
  assert.equal(cloudSteps(base, { key: mem, made: { other: true }, now: NOW }).steps[3].state, 'u', 'for this simulator only');
  const passed = { sim: 'mtconnect-cnc', ok: true, status: 200, ms: 40, text: 'ok' };
  g = cloudSteps(base, { key: mem, test: passed, made: true, now: NOW });
  assert.equal(g.steps[4].state, 'w');
  assert.equal(g.steps[4].done, false, 'a passed test still waits for Fuuz');
  assert.match(g.steps[4].summary, /Waiting for the first request from Fuuz/);
  assert.equal(g.current, 4);
  const failed = { sim: 'mtconnect-cnc', ok: false, status: 403, ms: 40, verdict: 'bot', text: 'Cloudflare bot protection answered' };
  g = cloudSteps(base, { key: mem, test: failed, now: NOW });
  assert.equal(g.steps[4].state, 'n');
  assert.match(g.steps[4].next, /bot protection/);
  assert.equal(cloudSteps(base, { key: mem, test: { ...passed, sim: 'other' }, now: NOW }).steps[4].state, 'u', 'a test of another simulator does not count');
  /* the request log: Kojo's own test, a refused call, then Fuuz */
  const at = new Date(NOW).toISOString();
  const selfTest = { at, sim: 'mtconnect-cnc', method: 'GET', path: '/s/mtconnect-cnc/mtconnect-fanuc-lathe/current', status: 200, keyId: 'k_1', selfTest: true, source: '127.0.0.1' };
  const refused = { ...selfTest, selfTest: false, status: 401, source: '3.3.3.3' };
  const otherKey = { ...selfTest, selfTest: false, keyId: 'k_9', source: '3.3.3.3' };
  g = cloudSteps({ ...base, log: [selfTest, refused, otherKey] }, { key: mem, test: passed, now: NOW });
  assert.equal(g.fuuz, null, 'none of these is Fuuz getting through with this key');
  const fuuz = { ...selfTest, selfTest: false, source: '3.3.3.3' };
  g = cloudSteps({ ...base, log: [fuuz, selfTest] }, { key: mem, test: passed, now: NOW });
  assert.equal(g.fuuz, fuuz);
  assert.deepEqual(states(g), ['tunnel:w', 'expose:y', 'key:y', 'connection:y', 'test:y']);
  assert.equal(g.current, 5, 'all done');
  assert.match(g.steps[4].summary, /Fuuz got through/);
});

/* ── what a test answer means ── */

test('explainTest: the status codes in plain words', () => {
  const v = o => explainTest(o).verdict;
  assert.equal(v({ status: 200 }), 'ok');
  assert.equal(explainTest({ status: 200 }).ok, true);
  assert.match(explainTest({ status: 200, local: true }).text, /not reachable from Fuuz cloud/);
  assert.equal(v({ status: 401, body: '{"error":"unauthorized"}' }), 'key');
  assert.match(explainTest({ status: 401 }).text, /Request log/);
  assert.equal(v({ status: 403, body: '<!DOCTYPE html><title>Just a moment...</title><script src="/cdn-cgi/challenge-platform/h/b/orchestrate"></script>' }), 'bot');
  assert.match(explainTest({ status: 403, body: 'Just a moment...' }).text, /Bot Fight Mode/);
  assert.equal(v({ status: 403, body: '<title>Attention Required! | Cloudflare</title> Sorry, you have been blocked' }), 'edge');
  assert.equal(v({ status: 403, body: 'nope' }), 'forbidden');
  assert.equal(v({ error: 'timeout' }), 'timeout');
  assert.match(explainTest({ error: 'timeout' }).text, /tunnel is down/);
  assert.equal(v({ error: 'ENOTFOUND' }), 'unreachable');
  assert.equal(v({ status: 502, body: '{"error":"the simulator is not running"}' }), 'sim');
  assert.equal(v({ status: 530, body: 'error code: 1033' }), 'tunnel');
  assert.equal(v({ status: 302 }), 'redirect');
  assert.equal(v({ status: 404 }), 'notfound');
  assert.equal(v({ status: 429 }), 'limited');
  assert.equal(v({ status: 418 }), 'other');
});

/* ── the tunnel test endpoint, with a fake fetch ── */

const KEYLIKE = /kojo_[a-z0-9]{8}_[A-Za-z0-9_-]{43}/;
function fakeFetch(answer) {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url, init });
    const a = typeof answer === 'function' ? await answer(url, init) : answer;
    return { status: a.status, headers: { get: k => (k === 'content-type' ? a.type || 'text/plain' : null) }, text: async () => a.body || '' };
  };
  f.calls = calls;
  return f;
}
function mgr(t, { fetch, provider = 'local', limits = {} } = {}) {
  const home = tmp(), logs = [];
  const list = [{ id: 'mtconnect-cnc', title: 'CNC', ui: 1, env: { INSTANCES: 'fanuc-lathe', FANUC_LATHE_PROTOCOL_PORT: '2' }, dir: home }, { id: 'opcua-mes', title: 'MES', ui: 3, env: {}, dir: home }];
  const cloud = cloudManager({ home, sims: () => list, log: l => logs.push(l), port: 0, provider, limits, fetch, readSimJson: () => ({}) });
  t.after(async () => { await cloud.shutdown(); fs.rmSync(home, { recursive: true, force: true }); });
  return { cloud, logs, list };
}

test('tunnel test: validates the key, the simulator, the face and the path before calling anything', async t => {
  const f = fakeFetch({ status: 200, body: '<MTConnectStreams/>' });
  const { cloud } = mgr(t, { fetch: f });
  const { key } = cloud.issue({ label: 'B', sims: ['mtconnect-cnc'] });
  await assert.rejects(cloud.test({ key, sim: 'mtconnect-cnc' }), e => e.status === 409 && /not exposed/.test(e.message), 'not exposed yet');
  await cloud.expose('mtconnect-cnc', true);
  await assert.rejects(cloud.test({ key: 'nope', sim: 'mtconnect-cnc' }), e => e.status === 400 && /kojo_/.test(e.message), 'not a key');
  await assert.rejects(cloud.test({ key: key + ' x', sim: 'mtconnect-cnc' }), e => e.status === 400);
  await assert.rejects(cloud.test({ key, sim: 'nope' }), e => e.status === 404);
  await assert.rejects(cloud.test({ key, sim: 'mtconnect-cnc', face: 'ssh' }), /no face/);
  for (const p of ['api/faults', '../../api/hub/info', 'current?interval=1', 'sample?interval=1000', '%2e%2e/x', 'probe#x', 'a b']) {
    await assert.rejects(cloud.test({ key, sim: 'mtconnect-cnc', face: 'mtconnect-fanuc-lathe', path: p }), e => e.status === 400, p);
  }
  await assert.rejects(cloud.test({ key, sim: 'mtconnect-cnc', face: 'api', path: 'api/tags/x/write' }), e => e.status === 400, 'a write');
  assert.equal(f.calls.length, 0, 'nothing was called');
});

test('tunnel test: calls only the configured hostname, with the bearer, no redirects; the key is not logged or kept', async t => {
  const f = fakeFetch({ status: 200, type: 'text/xml', body: '<MTConnectStreams>' + 'x'.repeat(1000) + '</MTConnectStreams>' });
  const { cloud, logs } = mgr(t, { fetch: f, provider: null });
  await cloud.setSettings({ provider: 'cloudflared', hostname: 'kojo.example.com' });
  await cloud.expose('mtconnect-cnc', true);
  const { key } = cloud.issue({ label: 'B', sims: ['mtconnect-cnc'] });
  const r = await cloud.test({ key, sim: 'mtconnect-cnc', face: 'mtconnect-fanuc-lathe', url: 'https://evil.example/x', host: 'evil.example' });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, 'https://kojo.example.com/s/mtconnect-cnc/mtconnect-fanuc-lathe/current', 'the configured hostname and the face\'s example path; a url in the body is ignored');
  assert.equal(f.calls[0].init.method, 'GET');
  assert.equal(f.calls[0].init.redirect, 'manual');
  assert.equal(f.calls[0].init.headers.authorization, 'Bearer ' + key);
  assert.ok(f.calls[0].init.signal, 'it can be timed out');
  assert.equal(r.status, 200); assert.equal(r.ok, true); assert.equal(r.verdict, 'ok'); assert.equal(r.local, false);
  assert.equal(r.snippet.length, 300, 'the first 300 characters');
  assert.equal(r.contentType, 'text/xml');
  assert.equal(typeof r.ms, 'number');
  assert.ok(!JSON.stringify(r).includes(key), 'the answer does not carry the key');
  assert.ok(!logs.some(l => l.includes(key) || KEYLIKE.test(l)), 'nor the app log');
  assert.ok(!JSON.stringify(cloud.log()).includes(key));
  assert.ok(!fs.readdirSync(cloud.dir).some(n => fs.statSync(path.join(cloud.dir, n)).isFile() && fs.readFileSync(path.join(cloud.dir, n), 'utf8').includes(key)), 'nor any file');
  /* an explicit allowed path */
  await cloud.test({ key, sim: 'mtconnect-cnc', face: 'mtconnect-fanuc-lathe', path: '/probe' });
  assert.equal(f.calls[1].url, 'https://kojo.example.com/s/mtconnect-cnc/mtconnect-fanuc-lathe/probe');
  /* no hostname: refused, nothing called */
  await cloud.setSettings({ hostname: '' });
  await assert.rejects(cloud.test({ key, sim: 'mtconnect-cnc' }), e => e.status === 409 && /hostname/.test(e.message));
  assert.equal(f.calls.length, 2);
});

test('tunnel test: a timeout, a network error and Cloudflare\'s challenge are explained', async t => {
  const hang = (url, init) => new Promise((resolve, reject) => { init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))); });
  const { cloud } = mgr(t, { fetch: fakeFetch(hang), limits: { testTimeoutMs: 100 } });
  await cloud.expose('mtconnect-cnc', true);
  const { key } = cloud.issue({ label: 'B', sims: ['mtconnect-cnc'] });
  const t0 = Date.now();
  const r = await cloud.test({ key, sim: 'mtconnect-cnc' });
  assert.ok(Date.now() - t0 < 2000);
  assert.equal(r.verdict, 'timeout'); assert.equal(r.status, null); assert.equal(r.ok, false);
  assert.equal(r.local, true);
  assert.equal(LIMITS.testTimeoutMs, 10000, 'the default is 10 s');

  const { cloud: c2 } = mgr(t, { fetch: async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }); } });
  await c2.expose('mtconnect-cnc', true);
  const k2 = c2.issue({ label: 'B', sims: ['mtconnect-cnc'] }).key;
  const r2 = await c2.test({ key: k2, sim: 'mtconnect-cnc' });
  assert.equal(r2.verdict, 'unreachable'); assert.match(r2.text, /ENOTFOUND/);

  const { cloud: c3 } = mgr(t, { fetch: fakeFetch({ status: 403, type: 'text/html', body: '<!DOCTYPE html><html><head><title>Just a moment...</title>' }) });
  await c3.expose('mtconnect-cnc', true);
  const k3 = c3.issue({ label: 'B', sims: ['mtconnect-cnc'] }).key;
  const r3 = await c3.test({ key: k3, sim: 'mtconnect-cnc' });
  assert.equal(r3.status, 403); assert.equal(r3.verdict, 'bot'); assert.match(r3.snippet, /Just a moment/);
});

/* ── through the real local listener, and the hub API ── */

const fakeReq = (method, url, body = null, headers = {}) => {
  const req = new http.IncomingMessage(new net.Socket());
  Object.assign(req, { method, url, headers: { host: 'localhost:4880', ...headers } });
  process.nextTick(() => { if (body != null) { req.push(JSON.stringify(body)); } req.push(null); });
  return req;
};
const fakeRes = () => { const r = { status: 0, body: '', writeHead(s) { r.status = s; }, end(b) { r.body = b || ''; r.done?.(); } }; r.wait = new Promise(res => { r.done = res; }); return r; };
async function hubCall(h, method, p, body, headers) { const res = fakeRes(); h(fakeReq(method, p, body, headers), res, p); await res.wait; return { status: res.status, json: JSON.parse(res.body) }; }

test('tunnel test end to end (Local only, the real listener): 200, marked as Kojo\'s own test in the log, then a Fuuz request turns the step green', async t => {
  const up = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/xml' }); res.end('<MTConnectStreams path="' + req.url + '"/>'); });
  await new Promise(r => up.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => { up.closeAllConnections?.(); up.close(r); }));
  const home = tmp();
  const list = [{ id: 'mtconnect-cnc', title: 'CNC', ui: up.address().port, env: { INSTANCES: 'fanuc-lathe', FANUC_LATHE_PROTOCOL_PORT: String(up.address().port) }, dir: home }];
  const cloud = cloudManager({ home, sims: () => list, port: 0, provider: 'local', readSimJson: () => ({}) });
  t.after(async () => { await cloud.shutdown(); fs.rmSync(home, { recursive: true, force: true }); });
  const h = hubApi({ manager: { sims: () => list, roots: [] }, settings: { get: () => ({}), tenants: () => [], active: () => null, setup: () => ({}) }, cloud, engine: () => ({}), quit: () => {}, version: 'x', appName: 'Kojo' });
  await hubCall(h, 'POST', '/api/hub/cloud/expose', { sim: 'mtconnect-cnc' });
  const k = (await hubCall(h, 'POST', '/api/hub/cloud/keys', { label: 'Build', sims: ['mtconnect-cnc'] })).json;
  assert.equal((await hubCall(h, 'POST', '/api/hub/cloud/test', { key: k.key, sim: 'mtconnect-cnc', face: 'mtconnect-fanuc-lathe' }, { origin: 'https://evil.example' })).status, 403, 'not from another page');
  const r = await hubCall(h, 'POST', '/api/hub/cloud/test', { key: k.key, sim: 'mtconnect-cnc', face: 'mtconnect-fanuc-lathe' });
  assert.equal(r.status, 200);
  assert.equal(r.json.status, 200); assert.equal(r.json.verdict, 'ok'); assert.equal(r.json.local, true);
  assert.equal(r.json.url, cloud.status().base + '/s/mtconnect-cnc/mtconnect-fanuc-lathe/current');
  assert.match(r.json.snippet, /MTConnectStreams path="\/current"/);
  const bad = await hubCall(h, 'POST', '/api/hub/cloud/test', { key: 'kojo_' + cloud.identity.installId + '_' + 'A'.repeat(43), sim: 'mtconnect-cnc' });
  assert.equal(bad.json.status, 401); assert.equal(bad.json.verdict, 'key');
  let st = (await hubCall(h, 'GET', '/api/hub/cloud')).json;
  assert.ok(!JSON.stringify(st).includes(k.key), 'the key is nowhere in the status');
  const own = st.log.find(e => e.status === 200);
  assert.equal(own.selfTest, true); assert.equal(own.keyId, k.record.id);
  const mem = { key: k.key, record: k.record };
  let g = cloudSteps(st, { key: mem, test: { ...r.json, sim: 'mtconnect-cnc' } });
  assert.equal(g.steps[4].state, 'w', 'Kojo\'s own test is not Fuuz');
  /* Fuuz calls (no self-test header) */
  const res = await fetch(st.base + '/s/mtconnect-cnc/mtconnect-fanuc-lathe/current', { headers: { authorization: 'Bearer ' + k.key, 'user-agent': 'axios/1.7' } });
  assert.equal(res.status, 200);
  st = (await hubCall(h, 'GET', '/api/hub/cloud')).json;
  g = cloudSteps(st, { key: mem, test: { ...r.json, sim: 'mtconnect-cnc' } });
  assert.equal(g.steps[4].state, 'y');
  assert.equal(g.fuuz.selfTest, false);
  /* a forged self-test header does not hide a request */
  await fetch(st.base + '/s/mtconnect-cnc/mtconnect-fanuc-lathe/current', { headers: { authorization: 'Bearer ' + k.key, 'x-kojo-selftest': 'guess' } });
  assert.equal(cloud.log().at(-1).selfTest, false);
});

test('explainTest: Cloudflare\'s own 502 page is read with what Kojo saw (found on a real tunnel)', () => {
  const cf502 = '<!DOCTYPE html><html><head><title>kojo-custtest.fuuz.dev | 502: Bad gateway</title></head></html>';
  /* Kojo answered 502 "the simulator is not running" and Cloudflare passed back its own page */
  const r = explainTest({ status: 502, body: cf502, seen: { status: 502, reason: 'upstream: ECONNREFUSED' } });
  assert.equal(r.verdict, 'sim');
  assert.match(r.text, /is not running/);
  assert.equal(explainTest({ status: 502, body: cf502, seen: { status: 504, reason: 'timeout' } }).verdict, 'sim');
  /* Kojo never saw it: the tunnel is down */
  assert.equal(explainTest({ status: 502, body: cf502, seen: null }).verdict, 'tunnel');
});

test('steps: exposed but not running asks to start it, with a Start button; running is done', () => {
  const d = data({ sims: [mtcSim({ exposed: true })], provider: { provider: 'local', state: 'running' } });
  let g = cloudSteps(d, { now: NOW, run: { 'mtconnect-cnc': { state: 'stopped', canStart: true } } });
  assert.equal(g.steps[1].state, 'n');
  assert.match(g.steps[1].summary, /not running/);
  assert.match(g.steps[1].next, /Start/);
  assert.equal(g.steps[1].start, 'mtconnect-cnc');
  g = cloudSteps(d, { now: NOW, run: { 'mtconnect-cnc': { state: 'running', canStart: false } } });
  assert.equal(g.steps[1].state, 'y');
  g = cloudSteps(d, { now: NOW });
  assert.equal(g.steps[1].state, 'y', 'no run state (an older page): as before');
});

test('explainTest: Kojo\'s own 404 for a route it does not forward', () => {
  const r = explainTest({ status: 404, body: '{"error":"GET api/current is not an allowed route on mtconnect-cnc (route not allowed)"}' });
  assert.equal(r.verdict, 'route');
  assert.equal(explainTest({ status: 404, body: 'Not Found' }).verdict, 'notfound');
});
