// The launch panel's installed mode: version checks, container grouping, update detection, the job queue and the
// panel's request guards. Docker and the release are faked; the e2e run on a real engine is in install/README.md.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { imageVersion, compareVersions, groupContainers, simState, createManager, project, publishedPorts, clashMessage } from '../manager.mjs';
import { createPanel, hostAllowed, pageCatalog, familyOf, PLANT_FLOOR_UPSTREAM } from '../panel.mjs';

test('imageVersion reads a release tag and ignores latest and digests', () => {
  assert.equal(imageVersion('ghcr.io/fuuz-deployment/plant-sim-enip-logix:0.3.0'), '0.3.0');
  assert.equal(imageVersion('localhost:5000/plant-sim-x:v0.3.1'), '0.3.1');
  assert.equal(imageVersion('localhost:5000/plant-sim-x:latest'), null);
  assert.equal(imageVersion(`ghcr.io/fuuz-deployment/plant-sim-x:1.4.0@sha256:${'e'.repeat(64)}`), '1.4.0');
  assert.equal(imageVersion('eclipse-mosquitto'), null);
});

test('compareVersions orders major.minor.patch and pre-releases', () => {
  assert.equal(compareVersions('0.3.0', '0.3.1'), -1);
  assert.equal(compareVersions('0.10.0', '0.9.9'), 1);
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0);
  assert.equal(compareVersions('1.0.0-rc.1', '1.0.0'), -1);
});

const ps = (projectName, service, image, state = 'running', status = 'Up 2 minutes (healthy)', ports = '') =>
  JSON.stringify({ Labels: `com.docker.compose.project=${projectName},com.docker.compose.service=${service}`, Names: `${projectName}-${service}-1`, State: state, Status: status, Image: image, Ports: ports });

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

const cid = (p, c) => crypto.createHash('sha256').update(`${p}/${c.service}`).digest('hex').slice(0, 12);
/* a fake Docker engine: compose up/down change the projects; every call is recorded */
function fakeDocker(initial = {}) {
  const projects = structuredClone(initial), calls = [];
  const run = async (args, onLine = () => {}) => {
    calls.push(args.join(' '));
    if (args[0] === 'ps' && args.includes('{{json .}}')) {
      for (const [p, list] of Object.entries(projects)) { if (p.startsWith('__')) { continue; } for (const c of list) { onLine(ps(p, c.service, c.image, c.state, undefined, c.ports)); } }
      return 0;
    }
    if (args[0] === 'ps') { const p = args[args.indexOf('--filter') + 1].split('=').pop(); for (const c of projects[p] || []) { onLine(args.includes('-aq') ? cid(p, c) : c.image); } return 0; }
    if (args[0] === 'rm') {   /* containers by id; -v takes their anonymous volumes (c.anon) with them */
      for (const [p, list] of Object.entries(projects)) {
        if (p.startsWith('__')) { continue; }
        for (const c of [...list]) { if (args.includes(cid(p, c))) { list.splice(list.indexOf(c), 1); if (args.includes('-v') && c.anon) { projects.__volumes = (projects.__volumes || []).filter(v => v !== c.anon); } } }
        if (!list.length) { delete projects[p]; }
      }
      return 0;
    }
    if (args[0] === 'network') { return args[1] === 'inspect' ? (projects.__net ? 0 : 1) : ((projects.__net = []), 0); }
    if (args[0] === 'image') { return 0; }
    if (args[0] === 'volume') {   /* projects.__volumes: volumes that exist, Compose-labeled or not */
      const vols = projects.__volumes || [];
      if (args[1] === 'ls') { vols.forEach(v => onLine(v)); return 0; }
      if (args[1] === 'rm') { const i = vols.indexOf(args[2]); if (i < 0) { return 1; } vols.splice(i, 1); return 0; }
    }
    if (args[0] === 'compose') {
      if (args.includes('config')) {   /* Docker's normalised view of the compose file: what the policy check reads */
        const p = args[2], id = p.replace('fuuz-sim-', '');
        const image = p === 'fuuz-sims-broker' ? 'eclipse-mosquitto:2.1.4-alpine' : `ghcr.io/fuuz-deployment/plant-sim-${id}:0.3.1`;
        fs.writeFileSync(args[args.indexOf('-o') + 1], JSON.stringify(projects.__config?.(p) || { name: p, services: { [id]: { image, volumes: [{ type: 'volume', source: `${id}-data`, target: '/data' }] } } }));
        return 0;
      }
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

test('remove with data also deletes volumes named for the project that Compose did not label (restored from a backup)', async () => {
  const d = fakeDocker({ 'fuuz-sim-b': [{ service: 'b', image: 'r/b:0.3.1', state: 'running' }] });
  d.projects.__volumes = ['fuuz-sim-b_b-data', 'fuuz-sim-bb_data', 'fuuz-sims-broker_data', 'other'];
  const m = createManager({ base: 'http://rel/', dataDir: tmp(), run: d.run, fetchImpl: fakeFetch() });
  await m.enqueue('remove', ['b'], { removeData: true }); await settle(m);
  assert.deepEqual(d.projects.__volumes, ['fuuz-sim-bb_data', 'fuuz-sims-broker_data', 'other']);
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

test('panel: /probe/<ui port>/ reaches the simulator at its catalog upstream (the plant-floor network), only there', async t => {
  const http = await import('node:http');
  const seen = [];
  const sim = http.createServer((q, r) => {
    if (q.url === '/') { r.writeHead(301, { location: '/index.html' }); return r.end(); }   // QuestDB's console does this
    if (q.url === '/away') { r.writeHead(302, { location: '//other.example/x' }); return r.end(); }
    seen.push({ url: q.url, host: q.headers.host }); r.end('sim page');
  });
  await new Promise(r => sim.listen(0, '127.0.0.1', r));
  t.after(() => sim.close());
  const simPort = sim.address().port;
  /* a port nothing listens on, for the fallback (the UI port on the Docker host) */
  const free = await new Promise(r => { const s = http.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  const manager = { catalog: async () => ({ sims: [{ id: 'a', ui: 7093, upstream: `127.0.0.1:${simPort}` }, { id: 'b', ui: free, upstream: `evil.example:${simPort}` }] }) };
  const server = createPanel({ manager, upstream: '127.0.0.1', upstreams: /^(127\.0\.0\.1):(\d+)$/ });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  const redirect = await fetch(url + '/probe/7093?x=1', { redirect: 'manual' });
  assert.equal(redirect.status, 301, 'the page loads its assets relative to its path: the trailing slash matters');
  assert.equal(redirect.headers.get('location'), '/probe/7093/?x=1');
  const r = await fetch(url + '/probe/7093/assets/app.js?v=2');
  assert.equal(await r.text(), 'sim page');
  assert.deepEqual(seen[0], { url: '/assets/app.js?v=2', host: `127.0.0.1:7093` }, 'the prefix is stripped; Host is the panel\'s name on the UI port');
  const own = await fetch(url + '/probe/7093/', { redirect: 'manual' });
  assert.equal(own.headers.get('location'), '/probe/7093/index.html', 'a redirect to the simulator\'s own path stays under its /probe/<port>/');
  assert.equal((await fetch(url + '/probe/7093/away', { redirect: 'manual' })).headers.get('location'), '//other.example/x', 'other redirects pass as they are');
  /* an upstream outside the allowed network is ignored: the UI port on the Docker host instead (nothing there here) */
  assert.equal((await fetch(url + `/probe/${free}/`)).status, 502);
  assert.equal(seen.length, 1);
  assert.ok(PLANT_FLOOR_UPSTREAM.test('172.30.0.93:8080'));
  assert.ok(!PLANT_FLOOR_UPSTREAM.test('10.0.0.1:8080'));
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

test('install refuses a compose file that fails its checksum or the policy, and keeps the one in use', async () => {
  const d = fakeDocker(), dir = tmp();
  const good = 'name: fuuz-sim-a\n';
  const hash = t => crypto.createHash('sha256').update(t).digest('hex');
  let served = good, cat = { ...structuredClone(CATALOG), files: { 'a.compose.yml': { sha256: hash(good) } } };
  const fetchImpl = async url => {
    const name = url.split('/').pop();
    if (name === 'catalog.json') { return { ok: true, status: 200, json: async () => structuredClone(cat) }; }
    return { ok: true, status: 200, text: async () => served };
  };
  const m = createManager({ base: 'http://rel', dataDir: dir, run: d.run, fetchImpl });
  await m.enqueue('install', ['a']); await settle(m);
  assert.equal(m.jobs.at(-1).state, 'ok', m.jobs.at(-1).log.join('\n'));
  assert.ok(m.jobs.at(-1).log.some(l => /checksum and contents checked/.test(l)));
  const file = path.join(dir, 'a', 'docker-compose.yml');
  const ups = () => d.calls.filter(c => / up /.test(c)).length, n = ups();

  served = good + '# changed on the way\n';
  await m.enqueue('update', ['a']); await settle(m);
  assert.equal(m.jobs.at(-1).state, 'failed');
  assert.match(m.jobs.at(-1).error, /does not match the release's checksum/);

  cat = structuredClone(CATALOG);   /* an older release without checksums: the policy still applies */
  d.projects.__config = p => ({ name: p, services: { a: { image: 'ghcr.io/fuuz-deployment/plant-sim-a:0.3.1', privileged: true, volumes: [{ type: 'bind', source: '/', target: '/host' }] } } });
  await m.enqueue('update', ['a']); await settle(m);
  assert.equal(m.jobs.at(-1).state, 'failed');
  assert.match(m.jobs.at(-1).error, /asks for more than a simulator may have.*privileged/);
  assert.equal(fs.readFileSync(file, 'utf8'), good, 'the compose file in use is untouched');
  assert.equal(ups(), n, 'nothing was started');
  assert.deepEqual(fs.readdirSync(path.join(dir, 'a')), ['docker-compose.yml'], 'no leftovers');
});

test('catalog: entries whose id is not a plain simulator id are dropped', async () => {
  const d = fakeDocker();
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ ...structuredClone(CATALOG), sims: [...CATALOG.sims, { id: '../../etc', title: 'x', image: 'r/x:1' }, { id: 'A B', title: 'y' }, null] }) });
  const m = createManager({ base: 'http://rel', dataDir: tmp(), run: d.run, fetchImpl });
  assert.deepEqual((await m.status()).sims.map(s => s.id), ['a', 'b', 'c']);
  await assert.rejects(m.enqueue('install', ['../../etc']), /must name simulators/);
});

/* ── the Fuuz Marketplace: approved factory-sim-* listings, each simulator released from its own repo ── */
import { checkSim, marketSims, mergeCatalog } from '../market.mjs';

const MARKET = 'https://market.test';
const REL = 'https://github.com/Fuuz-Deployment/factory-sim-a/releases/download/v1.2.0';
const A_COMMIT = 'a1'.repeat(20);
const A_COMPOSE = `name: fuuz-sim-a\nservices:\n  a:\n    image: ghcr.io/fuuz-deployment/plant-sim-a:1.2.0@sha256:${'d'.repeat(64)}\n`;
const A_SIM = {
  schemaVersion: 1, id: 'a', title: 'Sim A (OPC UA)', ui: 7001, ports: [7001, 4840], short: 'A', needs: [], bundles: ['x'], health: null, open: null,
  version: '1.2.0', commit: A_COMMIT, repo: 'https://github.com/Fuuz-Deployment/factory-sim-a', base: REL, upstream: '172.30.0.10:8080',
  image: `ghcr.io/fuuz-deployment/plant-sim-a:1.2.0@sha256:${'d'.repeat(64)}`, compose: { file: 'a.compose.yml', sha256: crypto.createHash('sha256').update(A_COMPOSE).digest('hex') },
  package: `${REL}/plant-sim-a-1.0.0.fuuz`, packageName: 'Plant Sim A'
};
const LISTINGS = { ok: true, listings: [
  { id: 'factory-sim-a', latest: { tag: 'v1.2.0' } },
  { id: 'factory-sim-pkg-only', latest: { tag: 'v1.0.0' } },     /* a package released before its simulator moved: no sim.json */
  { id: 'si-units', latest: { tag: 'v1.0.0' } },                  /* not a simulator */
  { id: 'factory-sim-odd', latest: { tag: 'latest' } }            /* not a plain version */
] };
const marketFetch = ({ sim = A_SIM, compose = A_COMPOSE, listings = LISTINGS, approved = A_COMMIT, seen = [] } = {}) => async url => {
  seen.push(url);
  if (url === `${MARKET}/api/listings`) { return { ok: true, status: 200, json: async () => structuredClone(listings) }; }
  if (url === `${MARKET}/api/listings/factory-sim-a`) { return { ok: true, status: 200, json: async () => ({ ok: true, listing: { id: 'factory-sim-a', versions: [{ tag: 'v1.2.0', commit: approved }, { tag: 'v1.1.0', commit: 'f'.repeat(40) }] } }) }; }
  if (url === `${REL}/sim.json`) { return { ok: true, status: 200, json: async () => structuredClone(sim) }; }
  if (url === `${REL}/a.compose.yml`) { return { ok: true, status: 200, text: async () => compose }; }
  if (url.startsWith('https://')) { return { ok: false, status: 404, json: async () => ({}), text: async () => '' }; }
  return fakeFetch()(url);
};

test('marketSims: approved factory-sim-* listings with a sim.json in their release; checked; cached', async () => {
  const dir = tmp(), seen = [];
  const m = await marketSims({ market: MARKET, fetchImpl: marketFetch({ seen }), cacheDir: dir });
  assert.deepEqual(m.sims.map(s => [s.id, s.version, s.source, s.listing]), [['a', '1.2.0', 'marketplace', 'factory-sim-a']]);
  assert.equal(m.error, null);
  assert.ok(!seen.some(u => u.includes('si-units') || u.includes('factory-sim-odd')), 'only factory-sim-* listings at vX.Y.Z are read');
  const again = await marketSims({ market: MARKET, fetchImpl: async url => { if (url.endsWith('/api/listings')) { return { ok: true, status: 200, json: async () => LISTINGS }; } throw new Error('offline'); }, cacheDir: dir });
  assert.equal(again.sims[0].id, 'a', 'a release\'s sim.json is read from the cache afterwards');
  assert.deepEqual(await marketSims({ market: '' }), { sims: [], error: null, listings: 0 });
});

test('marketSims: a release built from another commit than the one Fuuz approved is refused', async () => {
  const m = await marketSims({ market: MARKET, fetchImpl: marketFetch({ approved: 'b2'.repeat(20) }), cacheDir: tmp() });
  assert.deepEqual(m.sims, []);
  assert.match(m.error, /factory-sim-a: .*not the approved/);
  const none = await marketSims({ market: MARKET, fetchImpl: marketFetch({ approved: null }), cacheDir: tmp() });
  assert.match(none.error, /no approved commit/);
});

test('checkSim: a release can only describe itself', () => {
  const ctx = { owner: 'Fuuz-Deployment', listing: 'factory-sim-a', version: '1.2.0', commit: A_COMMIT };
  assert.equal(checkSim(A_SIM, ctx).id, 'a');
  assert.throws(() => checkSim({ ...A_SIM, commit: 'b2'.repeat(20) }, ctx), /not the approved/);
  assert.throws(() => checkSim({ ...A_SIM, commit: undefined }, ctx), /not the approved/);
  assert.throws(() => checkSim(A_SIM, { ...ctx, commit: null }), /no approved commit/);
  assert.throws(() => checkSim({ ...A_SIM, version: '1.3.0' }, ctx), /not the approved/);
  assert.throws(() => checkSim({ ...A_SIM, base: 'https://github.com/evil/x/releases/download/v1.2.0' }, ctx), /not this release/);
  assert.throws(() => checkSim({ ...A_SIM, id: '../x' }, ctx), /simulator id/);
  assert.throws(() => checkSim({ ...A_SIM, compose: { file: 'other.yml', sha256: A_SIM.compose.sha256 } }, ctx), /compose/);
  assert.throws(() => checkSim({ ...A_SIM, package: 'https://elsewhere/x.fuuz' }, ctx), /package/);
});

test('mergeCatalog: an approved simulator replaces the suite\'s entry; bundles follow the descriptors', () => {
  const ctx = { owner: 'Fuuz-Deployment', listing: 'factory-sim-a', version: '1.2.0', commit: A_COMMIT };
  const c = mergeCatalog(CATALOG, [{ ...checkSim(A_SIM, ctx), bundles: [] },
    { ...checkSim({ ...A_SIM, id: 'n', compose: { ...A_SIM.compose, file: 'n.compose.yml' }, bundles: ['x'] }, ctx) }]);
  assert.deepEqual(c.sims.map(s => [s.id, s.source]), [['a', 'marketplace'], ['b', 'suite'], ['c', 'suite'], ['n', 'marketplace']]);
  assert.deepEqual(c.bundles[0].sims, ['b', 'n'], 'a left bundle x in its new release; n joined it');
});

test('manager: a marketplace simulator installs from its own release, checked against its sim.json', async () => {
  const d = fakeDocker(), dir = tmp();
  const m = createManager({ base: 'http://rel', dataDir: dir, run: d.run, fetchImpl: marketFetch(), market: MARKET });
  const st = await m.status();
  const a = st.sims.find(s => s.id === 'a');
  assert.deepEqual([a.source, a.listing, a.latest], ['marketplace', 'factory-sim-a', '1.2.0']);
  assert.deepEqual(st.marketplace, { url: MARKET, sims: 1, error: null });
  await m.enqueue('install', ['a']); await settle(m);
  assert.equal(m.jobs.at(-1).state, 'ok', m.jobs.at(-1).log.join('\n'));
  assert.equal(fs.readFileSync(path.join(dir, 'a', 'docker-compose.yml'), 'utf8'), A_COMPOSE);

  const bad = createManager({ base: 'http://rel', dataDir: tmp(), run: d.run, fetchImpl: marketFetch({ compose: A_COMPOSE + '    privileged: true\n' }), market: MARKET });
  await bad.enqueue('install', ['a']); await settle(bad);
  assert.equal(bad.jobs.at(-1).state, 'failed');
  assert.match(bad.jobs.at(-1).error, /checksum/);
});

test('manager: the marketplace unreachable keeps the last good list; the suite catalog still works', async () => {
  const dir = tmp();
  await createManager({ base: 'http://rel', dataDir: dir, run: fakeDocker().run, fetchImpl: marketFetch(), market: MARKET }).status();
  const off = async url => (url.startsWith(MARKET) || url.startsWith('https://')) ? (() => { throw new Error('offline'); })() : fakeFetch()(url);
  const st = await createManager({ base: 'http://rel', dataDir: dir, run: fakeDocker().run, fetchImpl: off, market: MARKET }).status();
  assert.equal(st.sims.find(s => s.id === 'a').source, 'marketplace');
  assert.match(st.marketplace.error, /offline/);
});

test('manager: an installed simulator the list does not have is still shown and can be stopped or removed, not installed', async () => {
  const d = fakeDocker({ 'fuuz-sim-z': [{ service: 'z', image: 'ghcr.io/fuuz-deployment/plant-sim-z:1.0.0', state: 'running' }] });
  const offline = async () => { throw new Error('offline'); };
  const m = createManager({ base: 'http://rel', dataDir: tmp(), run: d.run, fetchImpl: offline, market: MARKET });
  const st = await m.status();
  assert.match(st.marketplace.error, /offline/);
  const z = st.sims.find(s => s.id === 'z');
  assert.deepEqual([z.source, z.installed, z.state, z.version, z.update], ['unlisted', true, 'running', '1.0.0', false]);
  await assert.rejects(m.enqueue('install', ['z']), /not z/);
  await m.enqueue('stop', ['z']); await settle(m);
  assert.equal(d.projects['fuuz-sim-z'][0].state, 'exited');
  const job = await m.enqueue('remove', ['z'], { removeData: true }); await settle(m);
  assert.equal(m.jobs.find(j => j.id === job.id).state, 'ok');
  assert.equal(d.projects['fuuz-sim-z'], undefined);
  assert.equal((await m.status()).sims.some(s => s.id === 'z'), false);
});

test('manager: a simulator the marketplace could not be read for this time keeps its last good entry', async () => {
  const dir = tmp();
  await createManager({ base: 'http://rel', dataDir: dir, run: fakeDocker().run, fetchImpl: marketFetch(), market: MARKET }).status();
  fs.rmSync(path.join(dir, 'market'), { recursive: true, force: true });   /* no cached sim.json: it must be fetched again */
  const flaky = async url => url === `${REL}/sim.json` ? { ok: false, status: 502, json: async () => ({}) } : marketFetch()(url);
  const st = await createManager({ base: 'http://rel', dataDir: dir, run: fakeDocker().run, fetchImpl: flaky, market: MARKET }).status();
  assert.match(st.marketplace.error, /factory-sim-a: HTTP 502/);
  assert.equal(st.sims.find(s => s.id === 'a').source, 'marketplace');
  assert.equal(st.marketplace.sims, 1);
});

test('remove also deletes the containers\' anonymous volumes (the broker image\'s /mosquitto/log), never a named one', async () => {
  const anonB = 'f'.repeat(64);
  const d = fakeDocker({ 'fuuz-sim-b': [{ service: 'b', image: 'r/b:0.3.1', state: 'running' }], 'fuuz-sims-broker': [{ service: 'broker', image: 'eclipse-mosquitto:2', state: 'running', anon: anonB }], __volumes: [anonB, 'fuuz-sim-b_b-data'] });
  const m = createManager({ base: 'http://rel', dataDir: tmp(), run: d.run, fetchImpl: fakeFetch() });
  await m.enqueue('remove', ['b']); await settle(m);
  assert.equal(m.jobs.at(-1).state, 'ok', m.jobs.at(-1).log.join('\n'));
  assert.equal(d.projects['fuuz-sims-broker'], undefined, 'the broker goes with the last simulator that used it');
  assert.deepEqual(d.projects.__volumes, ['fuuz-sim-b_b-data'], 'its anonymous volume went with it; the data volume stays');
  assert.ok(d.calls.some(c => c.startsWith('rm -f -v ')));
});

test('remove with data also deletes the broker\'s data when the broker goes with the last simulator that used it', async () => {
  const d = fakeDocker({ 'fuuz-sim-b': [{ service: 'b', image: 'r/b:0.3.1', state: 'running' }], 'fuuz-sims-broker': [{ service: 'broker', image: 'eclipse-mosquitto:2', state: 'running' }], __volumes: ['fuuz-sims-broker_broker-data', 'fuuz-sim-b_b-data'] });
  const m = createManager({ base: 'http://rel', dataDir: tmp(), run: d.run, fetchImpl: fakeFetch() });
  await m.enqueue('remove', ['b'], { removeData: true }); await settle(m);
  assert.equal(m.jobs.at(-1).state, 'ok', m.jobs.at(-1).log.join('\n'));
  assert.deepEqual(d.projects.__volumes, []);
  const keep = fakeDocker({ 'fuuz-sim-b': [{ service: 'b', image: 'r/b:0.3.1', state: 'running' }], 'fuuz-sims-broker': [{ service: 'broker', image: 'eclipse-mosquitto:2', state: 'running' }], __volumes: ['fuuz-sims-broker_broker-data'] });
  const m2 = createManager({ base: 'http://rel', dataDir: tmp(), run: keep.run, fetchImpl: fakeFetch() });
  await m2.enqueue('remove', ['b']); await settle(m2);
  assert.deepEqual(keep.projects.__volumes, ['fuuz-sims-broker_broker-data'], 'without remove-data the broker keeps its data');
});

test('publishedPorts reads host ports, ranges and IPv6 out of docker ps, not exposed-only ones', () => {
  assert.deepEqual(publishedPorts('0.0.0.0:7010->8080/tcp, [::]:7010->8080/tcp, 127.0.0.1:502-503->502-503/tcp, 9000/tcp').sort((a, b) => a - b), [502, 503, 7010]);
  assert.deepEqual(publishedPorts(''), []);
  assert.deepEqual(publishedPorts(undefined), []);
});

test('clashMessage names the container, its compose project and the command that frees the port', () => {
  const m = clashMessage('a', [{ container: 'plant-sims-a-1', project: 'plant-sims', ports: [7001, 4840] }, { container: 'stray', project: null, ports: [4840] }]);
  assert.match(m, /^Ports 4840, 7001 of a are already in use: /);
  assert.match(m, /plant-sims-a-1 \(compose project plant-sims\) holds 7001, 4840/);
  assert.match(m, /docker compose -p plant-sims stop and docker stop stray/);
});

test('start, restart and update stop before Docker when another running container holds a port, and say which', async () => {
  const d = fakeDocker({
    'fuuz-sim-a': [{ service: 'a', image: 'r/a:0.3.0', state: 'exited', ports: '' }],
    'plant-sims': [{ service: 'opcua-a', image: 'local/a:dev', state: 'running', ports: '127.0.0.1:7001->8080/tcp, 127.0.0.1:4840->4840/tcp' }],
    'plant-sims-old': [{ service: 'gone', image: 'local/a:dev', state: 'exited', ports: '127.0.0.1:7001->8080/tcp' }]
  });
  const errors = [];
  const m = createManager({ base: 'http://rel', dataDir: tmp(), run: d.run, fetchImpl: fakeFetch(), log: { log() {}, error: e => errors.push(e) } });
  for (const op of ['start', 'restart', 'update']) {
    await m.enqueue(op, ['a']); await settle(m);
    const j = m.jobs.at(-1);
    assert.equal(j.state, 'failed', op);
    assert.match(j.error, /Ports 4840, 7001 of a are already in use: plant-sims-opcua-a-1 \(compose project plant-sims\)/, op);
    assert.doesNotMatch(j.error, /plant-sims-old/, 'a stopped container holds no port');
    assert.ok(!d.calls.some(c => c.startsWith(`compose -p fuuz-sim-a ${op}`) || c.startsWith('compose -p fuuz-sim-a -f')), `${op}: compose not run`);
  }
  assert.equal(errors.length, 3, 'each failure is logged on the server');
  assert.match(errors[0], /^job \w+ start a FAILED at a: Ports 4840, 7001 of a/);

  /* its own containers' ports are not a clash: once the other stack is stopped, start goes through */
  d.projects['plant-sims'][0].state = 'exited';
  d.projects['fuuz-sim-a'][0].ports = '127.0.0.1:7001->8080/tcp';
  await m.enqueue('start', ['a']); await settle(m);
  assert.equal(m.jobs.at(-1).state, 'ok', m.jobs.at(-1).log.join('\n'));
  assert.ok(m.jobs.at(-1).log.includes('ports free: 7001, 4840'));
});

test('a failed compose step reports Docker\'s own reason, not only its exit code', async () => {
  const d = fakeDocker({ 'fuuz-sim-a': [{ service: 'a', image: 'r/a:0.3.1', state: 'exited' }] });
  const run = async (args, onLine) => {
    if (args[0] === 'compose' && args.includes('start')) { onLine(' Container fuuz-sim-a-a-1  Starting'); onLine('Error response from daemon: driver failed programming external connectivity: Bind for 127.0.0.1:7001 failed: port is already allocated'); return 1; }
    return d.run(args, onLine);
  };
  const m = createManager({ base: 'http://rel', dataDir: tmp(), run, fetchImpl: fakeFetch(), log: null });
  await m.enqueue('start', ['a']); await settle(m);
  assert.match(m.jobs.at(-1).error, /^docker compose start failed \(exit 1\): Error response from daemon: .*port is already allocated$/);
});
