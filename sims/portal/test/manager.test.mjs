// The launch panel's installed mode: version checks, container grouping, update detection, the job queue and the
// panel's request guards. Docker and the release are faked; the e2e run on a real engine is in install/README.md.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { imageVersion, compareVersions, groupContainers, simState, createManager, project } from '../manager.mjs';
import { createPanel, hostAllowed, pageCatalog, familyOf } from '../panel.mjs';

test('imageVersion reads a release tag and ignores latest and digests', () => {
  assert.equal(imageVersion('ghcr.io/fuuz-deployment/plant-sim-enip-logix:0.3.0'), '0.3.0');
  assert.equal(imageVersion('localhost:5000/plant-sim-x:v0.3.1'), '0.3.1');
  assert.equal(imageVersion('localhost:5000/plant-sim-x:latest'), null);
  assert.equal(imageVersion('eclipse-mosquitto'), null);
});

test('compareVersions orders major.minor.patch and pre-releases', () => {
  assert.equal(compareVersions('0.3.0', '0.3.1'), -1);
  assert.equal(compareVersions('0.10.0', '0.9.9'), 1);
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0);
  assert.equal(compareVersions('1.0.0-rc.1', '1.0.0'), -1);
});

const ps = (projectName, service, image, state = 'running', status = 'Up 2 minutes (healthy)') =>
  JSON.stringify({ Labels: `com.docker.compose.project=${projectName},com.docker.compose.service=${service}`, Names: `${projectName}-${service}-1`, State: state, Status: status, Image: image });

test('groupContainers and simState', () => {
  const g = groupContainers([ps('fuuz-sim-a', 'a', 'r/a:0.3.0'), ps('fuuz-sim-b', 'b', 'r/b:0.3.0', 'exited', 'Exited (137) 1 minute ago'), 'not json', JSON.stringify({ Labels: '' })].join('\n'));
  assert.deepEqual(Object.keys(g).sort(), ['fuuz-sim-a', 'fuuz-sim-b']);
  assert.equal(simState(g['fuuz-sim-a']).state, 'running');
  assert.equal(simState(g['fuuz-sim-a']).health, 'healthy');
  assert.equal(simState(g['fuuz-sim-b']).state, 'stopped');
  assert.equal(simState([]), null);
  assert.equal(simState([...g['fuuz-sim-a'], ...g['fuuz-sim-b']]).state, 'partial');
  const init = { service: 'init', state: 'exited', status: 'Exited (0) 5 minutes ago' };
  assert.equal(simState([...g['fuuz-sim-a'], init]).state, 'running', 'a finished one-shot helper is not a stopped service');
  assert.equal(simState([{ ...init, status: 'Exited (1) 5 minutes ago' }, ...g['fuuz-sim-a']]).state, 'partial');
});

const CATALOG = {
  version: '0.3.1', base: 'http://rel', source: 'test',
  sims: [
    { id: 'a', title: 'Sim A (OPC UA)', ui: 7001, ports: [7001, 4840], short: 'A', needs: [], bundles: ['x'], image: 'r/a:0.3.1' },
    { id: 'b', title: 'Sim B (MQTT)', ui: 7002, ports: [7002], short: 'B', needs: ['broker'], bundles: ['x'], image: 'r/b:0.3.1' },
    { id: 'c', title: 'Sim C', ui: 7003, ports: [7003], short: 'C', needs: [], image: 'r/c:0.3.1', open: '/console' }
  ],
  bundles: [{ id: 'x', title: 'X', description: 'a and b', sims: ['a', 'b'] }]
};

/* a fake Docker engine: compose up/down change the projects; every call is recorded */
function fakeDocker(initial = {}) {
  const projects = structuredClone(initial), calls = [];
  const run = async (args, onLine = () => {}) => {
    calls.push(args.join(' '));
    if (args[0] === 'ps' && args.includes('{{json .}}')) {
      for (const [p, list] of Object.entries(projects)) { for (const c of list) { onLine(ps(p, c.service, c.image, c.state)); } }
      return 0;
    }
    if (args[0] === 'ps') { const p = args[args.indexOf('--filter') + 1].split('=').pop(); for (const c of projects[p] || []) { onLine(c.image); } return 0; }
    if (args[0] === 'network') { return args[1] === 'inspect' ? (projects.__net ? 0 : 1) : ((projects.__net = []), 0); }
    if (args[0] === 'image') { return 0; }
    if (args[0] === 'compose') {
      const p = args[2], op = args.find(a => ['up', 'down', 'pull', 'start', 'stop', 'restart'].includes(a));
      if (op === 'up') { const id = p.replace('fuuz-sim-', ''); const img = p === 'fuuz-sims-broker' ? 'eclipse-mosquitto:2' : CATALOG.sims.find(s => s.id === id).image; projects[p] = [{ service: id, image: img, state: 'running' }]; }
      if (op === 'down') { delete projects[p]; }
      if (op === 'stop') { for (const c of projects[p] || []) { c.state = 'exited'; } }
      if (op === 'start') { for (const c of projects[p] || []) { c.state = 'running'; } }
      onLine(`compose ${op} ${p}`);
      return 0;
    }
    return 1;
  };
  return { run, projects, calls };
}
const fakeFetch = (files = {}) => async url => {
  const name = url.split('/').pop();
  if (name === 'catalog.json') { return { ok: true, status: 200, json: async () => structuredClone(CATALOG), text: async () => JSON.stringify(CATALOG) }; }
  if (name in files || name.endsWith('.compose.yml')) { return { ok: true, status: 200, text: async () => files[name] || `name: ${name}\n` }; }
  return { ok: false, status: 404, text: async () => '' };
};
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'panel-'));
const settle = async m => { for (let i = 0; i < 200 && !m.idle(); i++) { await new Promise(r => setTimeout(r, 5)); } };

test('status: an older image tag than the release is an update', async () => {
  const d = fakeDocker({ 'fuuz-sim-a': [{ service: 'a', image: 'r/a:0.3.0', state: 'running' }] });
  const m = createManager({ base: 'http://rel/', dataDir: tmp(), run: d.run, fetchImpl: fakeFetch() });
  const st = await m.status();
  assert.equal(st.release.version, '0.3.1');
  const a = st.sims.find(s => s.id === 'a'), b = st.sims.find(s => s.id === 'b');
  assert.deepEqual([a.installed, a.version, a.latest, a.update], [true, '0.3.0', '0.3.1', true]);
  assert.deepEqual([b.installed, b.update], [false, false]);
  assert.equal(st.updates, 1);
  assert.equal(st.bundles[0].id, 'x');
});

test('install pulls the compose file from the release, starts the broker when needed; update recreates; remove cleans up', async () => {
  const d = fakeDocker(), dir = tmp();
  const m = createManager({ base: 'http://rel', dataDir: dir, run: d.run, fetchImpl: fakeFetch() });
  await m.enqueue('install', ['b']);
  await settle(m);
  assert.equal(m.jobs.at(-1).state, 'ok', m.jobs.at(-1).log.join('\n'));
  assert.ok(fs.existsSync(path.join(dir, 'b', 'docker-compose.yml')));
  assert.ok(d.projects['fuuz-sims-broker'], 'broker started for a sim that needs it');
  assert.ok(d.calls.some(c => c.startsWith('network create')));
  let st = await m.status();
  assert.equal(st.sims.find(s => s.id === 'b').state, 'running');

  d.projects['fuuz-sim-b'][0].image = 'r/b:0.3.0';
  assert.equal((await m.status()).sims.find(s => s.id === 'b').update, true);
  await m.enqueue('update', ['b']); await settle(m);
  st = await m.status();
  assert.equal(st.sims.find(s => s.id === 'b').update, false);
  assert.ok(d.calls.includes('image rm r/b:0.3.0'), 'the old image is dropped');

  await m.enqueue('stop', ['b']); await settle(m);
  assert.equal((await m.status()).sims.find(s => s.id === 'b').state, 'stopped');
  await m.enqueue('remove', ['b'], { removeData: true }); await settle(m);
  assert.ok(d.calls.some(c => c === 'compose -p fuuz-sim-b down --remove-orphans --volumes'));
  assert.equal(d.projects['fuuz-sim-b'], undefined);
  assert.equal(d.projects['fuuz-sims-broker'], undefined, 'the broker goes with the last sim that needs it');
  assert.ok(!fs.existsSync(path.join(dir, 'b')));
});

test('enqueue accepts only the release\'s simulators and known operations', async () => {
  const m = createManager({ base: 'http://rel', dataDir: tmp(), run: fakeDocker().run, fetchImpl: fakeFetch() });
  await assert.rejects(m.enqueue('install', ['nope']), /not nope/);
  await assert.rejects(m.enqueue('install', []), /sims must/);
  await assert.rejects(m.enqueue('exec', ['a']), /unknown operation/);
  await assert.rejects(m.enqueue('install', ['../a']), /not/);
  assert.equal(project('a'), 'fuuz-sim-a');
});

test('the catalog falls back to the last good copy when the release is unreachable', async () => {
  const dir = tmp();
  const m1 = createManager({ base: 'http://rel', dataDir: dir, run: fakeDocker().run, fetchImpl: fakeFetch() });
  await m1.catalog();
  const m2 = createManager({ base: 'http://rel', dataDir: dir, run: fakeDocker().run, fetchImpl: async () => { throw new Error('offline'); } });
  const st = await m2.status();
  assert.equal(st.release.version, '0.3.1');
  assert.match(st.release.error, /offline/);
});

test('panel helpers', () => {
  assert.ok(hostAllowed('localhost:7990', ['localhost']));
  assert.ok(hostAllowed('[::1]:7990', ['::1']));
  assert.ok(!hostAllowed('evil.example:7990', ['localhost']));
  assert.ok(!hostAllowed('', ['localhost']));
  const pc = pageCatalog(CATALOG);
  assert.equal(pc.length, 3);
  assert.equal(pc[0].family, 'OPC UA');
  assert.equal(pc[2].uiPort, null, 'a sim with its own console has no live feed');
  assert.equal(familyOf('SAP S/4HANA'), 'Business systems');
});

test('panel: Host, Origin and JSON checks, status and install', async t => {
  const d = fakeDocker();
  const m = createManager({ base: 'http://rel', dataDir: tmp(), run: d.run, fetchImpl: fakeFetch() });
  const server = createPanel({ manager: m, upstream: '127.0.0.1' });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const port = server.address().port, url = `http://127.0.0.1:${port}`;
  const req = (p, o = {}) => fetch(url + p, o);
  assert.equal((await req('/health')).status, 200);
  const st = await (await req('/launcher/status')).json();
  assert.equal(st.mode, 'installed'); assert.equal(st.tokenRequired, false); assert.equal(st.sims.length, 3);
  const svc = await (await req('/services.json')).json();
  assert.equal(svc.catalog.length, 3);
  assert.equal((await req('/launcher/install', { method: 'POST', body: 'sims=a' })).status, 415);
  assert.equal((await req('/launcher/install', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://evil.example' }, body: '{"sims":["a"]}' })).status, 403);
  assert.equal((await req('/launcher/install', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"sims":["zz"]}' })).status, 400);
  const ok = await req('/launcher/install', { method: 'POST', headers: { 'content-type': 'application/json', origin: url.replace('127.0.0.1', 'localhost') }, body: '{"sims":["a"]}' });
  assert.equal(ok.status, 202);
  const job = (await ok.json()).job;
  await settle(m);
  assert.equal((await (await req(`/launcher/jobs/${job.id}`)).json()).state, 'ok');
  assert.equal((await req('/probe/9999/')).status, 404, 'only simulator ports are proxied');
  /* a page on another host name (DNS rebinding) gets nothing */
  const http = await import('node:http');
  const code = await new Promise(r => http.get({ host: '127.0.0.1', port, path: '/launcher/status', headers: { host: 'attacker.example' } }, res => { res.resume(); r(res.statusCode); }));
  assert.equal(code, 403);
});

test('panel: with PANEL_TOKEN, installs and removals need the token; status says so', async t => {
  const d = fakeDocker();
  const m = createManager({ base: 'http://rel', dataDir: tmp(), run: d.run, fetchImpl: fakeFetch() });
  const server = createPanel({ manager: m, upstream: '127.0.0.1', token: 'panel-tok' });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  const post = (headers = {}) => fetch(url + '/launcher/install', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{"sims":["a"]}' });
  assert.equal((await (await fetch(url + '/launcher/status')).json()).tokenRequired, true);
  assert.equal((await post()).status, 401);
  assert.equal((await post({ 'x-launcher-token': 'panel-toé' })).status, 401);
  assert.equal((await post({ origin: 'null', 'x-launcher-token': 'panel-tok' })).status, 403);
  assert.equal((await post({ 'x-launcher-token': 'panel-tok' })).status, 202);
  await settle(m);
});
