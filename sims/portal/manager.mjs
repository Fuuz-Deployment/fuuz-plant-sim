// manager.mjs: installs, removes, updates, starts and stops the simulators of a release on this Docker engine. The
// launch panel's installed mode (panel.mjs) runs it inside its container, next to the Docker socket; what it does
// matches the installers (sims/install): the same compose files from the same release, the same compose projects
// (fuuz-sim-<sim>, fuuz-sims-broker), the same plant-floor network. So a simulator the installer put there can be
// updated or removed here, and the other way round.
//
//   createManager({ base, dataDir, run, fetchImpl }) -> { status(), enqueue(op, ids, opts), jobs, catalog() }
//
// base       where the release's files are (catalog.json, <sim>.compose.yml, broker.compose.yml): SIMS_RELEASE_BASE,
//            the release the installer came from. catalog.json says which version is current: a simulator whose
//            image tag is older is offered an update.
// dataDir    where the compose files of what this panel installed are kept (a volume)
// run        (args, onLine) -> exit code of `docker <args>`; replaceable in tests
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

export const NETWORK = { name: 'plant-floor', subnet: '172.30.0.0/24' };
export const project = id => `fuuz-sim-${id}`;
const BROKER = 'fuuz-sims-broker';
const SHARED = { gateway: 'fuuz-sims-gateway', broker: BROKER, panel: 'fuuz-sims-panel' };
const CATALOG_TTL_MS = 5 * 60 * 1000;

/* "ghcr.io/fuuz-deployment/plant-sim-enip-logix:0.3.0" -> "0.3.0"; no version tag (latest, a digest) -> null */
export function imageVersion(ref = '') {
  const m = String(ref).match(/:(v?\d+\.\d+\.\d+(?:[-+][\w.]+)?)$/);
  return m ? m[1].replace(/^v/, '') : null;
}

/* -1, 0, 1 by major.minor.patch (a pre-release suffix sorts before its release) */
export function compareVersions(a, b) {
  const p = v => { const [core, pre] = String(v).replace(/^v/, '').split('-'); return { n: core.split('.').map(x => +x || 0), pre: pre || null }; };
  const x = p(a), y = p(b);
  for (let i = 0; i < 3; i++) { if ((x.n[i] || 0) !== (y.n[i] || 0)) { return (x.n[i] || 0) < (y.n[i] || 0) ? -1 : 1; } }
  if (x.pre === y.pre) { return 0; }
  if (!x.pre) { return 1; }
  if (!y.pre) { return -1; }
  return x.pre < y.pre ? -1 : 1;
}

const label = (labels, k) => (String(labels || '').split(',').find(s => s.startsWith(k + '=')) || '').slice(k.length + 1);

/* `docker ps -a --format {{json .}}` lines -> { project: [{ service, state, status, health, image, ports }] } */
export function groupContainers(lines) {
  const out = {};
  for (const line of String(lines).split('\n').filter(Boolean)) {
    let c; try { c = JSON.parse(line); } catch { continue; }
    const p = label(c.Labels, 'com.docker.compose.project');
    if (!p) { continue; }
    const health = (String(c.Status).match(/\((healthy|unhealthy|health: starting)\)/) || [])[1] || null;
    (out[p] ||= []).push({ service: label(c.Labels, 'com.docker.compose.service'), name: c.Names, state: c.State, status: c.Status, health, image: c.Image, ports: c.Ports || '' });
  }
  return out;
}

/* one simulator's state from its project's containers: running only if every one runs */
export function simState(containers = []) {
  if (!containers.length) { return null; }
  /* a one-shot helper (the gateway's init) that finished is not a stopped service while the rest run */
  if (containers.some(c => c.state === 'running')) { containers = containers.filter(c => !(c.state === 'exited' && /^Exited \(0\)/.test(c.status || ''))); }
  const running = containers.filter(c => c.state === 'running').length;
  const state = running === containers.length ? 'running' : running ? 'partial' : containers.some(c => c.state === 'restarting') ? 'restarting' : 'stopped';
  const unhealthy = containers.some(c => c.health === 'unhealthy');
  const main = containers.find(c => c.state === 'running') || containers[0];
  return { state, health: unhealthy ? 'unhealthy' : containers.some(c => c.health === 'health: starting') ? 'starting' : containers.some(c => c.health === 'healthy') ? 'healthy' : null, status: main.status };
}

export function createManager({ base, dataDir = '/data', docker = 'docker', run, fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  if (!base) { throw new Error('no release base URL (SIMS_RELEASE_BASE)'); }
  base = base.replace(/\/+$/, '');
  fs.mkdirSync(dataDir, { recursive: true });
  const jobs = [];
  let busy = false;
  let cat = null, catAt = 0, catError = null;

  const runDocker = run || ((args, onLine = () => {}) => new Promise(resolve => {
    const p = spawn(docker, args, { cwd: dataDir });
    const feed = b => String(b).split(/\r?\n/).filter(Boolean).forEach(onLine);
    p.stdout.on('data', feed); p.stderr.on('data', feed);
    p.on('error', e => { onLine(String(e.message)); resolve(127); });
    p.on('close', code => resolve(code ?? 1));
  }));
  const capture = async args => { const lines = []; const code = await runDocker(args, l => lines.push(l)); return { code, out: lines.join('\n') }; };

  /* the release's catalog: cached, refreshed every few minutes (and on demand), the last good copy kept on disk */
  async function catalog({ refresh = false } = {}) {
    if (cat && !refresh && now() - catAt < CATALOG_TTL_MS) { return cat; }
    try {
      const r = await fetchImpl(`${base}/catalog.json`, { signal: AbortSignal.timeout(15000), headers: { 'cache-control': 'no-cache' } });
      if (!r.ok) { throw new Error(`catalog.json: HTTP ${r.status}`); }
      const c = await r.json();
      if (!Array.isArray(c.sims) || !c.version) { throw new Error('catalog.json has no sims or version'); }
      cat = c; catAt = now(); catError = null;
      fs.writeFileSync(path.join(dataDir, 'catalog.json'), JSON.stringify(c));
    } catch (e) {
      catError = e.message; catAt = now();
      if (!cat) { try { cat = JSON.parse(fs.readFileSync(path.join(dataDir, 'catalog.json'), 'utf8')); } catch { /* none yet */ } }
    }
    return cat;
  }

  async function containers() {
    const r = await capture(['ps', '-a', '--filter', 'label=com.docker.compose.project', '--format', '{{json .}}']);
    if (r.code !== 0) { return { error: r.out.split('\n')[0] || `docker exited ${r.code}` }; }
    return { projects: groupContainers(r.out) };
  }

  async function status({ refresh = false } = {}) {
    const [c, k] = await Promise.all([containers(), catalog({ refresh })]);
    const projects = c.projects || {};
    const sims = (k?.sims || []).map(s => {
      const list = projects[project(s.id)] || [];
      const st = simState(list);
      const versions = [...new Set(list.map(x => imageVersion(x.image)).filter(Boolean))];
      const installed = versions.sort(compareVersions)[0] || null;    /* the oldest, if a project mixes images */
      const latest = imageVersion(s.image) || k.version;
      return {
        id: s.id, title: s.title, ui: s.ui, ports: s.ports, bundles: s.bundles || [], needs: s.needs || [], open: s.open || null,
        installed: !!list.length, state: st?.state || null, health: st?.health || null, status: st?.status || null,
        version: installed, latest, update: !!(list.length && installed && latest && compareVersions(installed, latest) < 0),
        managedHere: fs.existsSync(path.join(dataDir, s.id, 'docker-compose.yml'))
      };
    });
    const shared = Object.fromEntries(Object.entries(SHARED).map(([k2, p]) => [k2, simState(projects[p] || [])]));
    /* the panel can't recreate itself mid-request: a newer one in the release is offered through the installer */
    const panelNow = (projects[SHARED.panel] || []).map(x => imageVersion(x.image)).find(Boolean) || null;
    const panelLatest = imageVersion(k?.panel?.image || '');
    if (shared.panel) { Object.assign(shared.panel, { version: panelNow, latest: panelLatest, update: !!(panelNow && panelLatest && compareVersions(panelNow, panelLatest) < 0) }); }
    return {
      release: { base, version: k?.version || null, source: k?.source || null, checkedAt: catAt ? new Date(catAt).toISOString() : null, error: catError },
      docker: c.error ? { ok: false, error: c.error } : { ok: true },
      sims, bundles: k?.bundles || [], shared, updates: sims.filter(s => s.update).length,
      jobs: jobs.slice(-10).map(view)
    };
  }

  async function download(file, dest) {
    const r = await fetchImpl(`${base}/${file}`, { signal: AbortSignal.timeout(30000) });
    if (!r.ok) { throw new Error(`${base}/${file}: HTTP ${r.status}`); }
    const text = await r.text();
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest + '.download', text);
    fs.renameSync(dest + '.download', dest);
  }

  async function ensureNetwork(job) {
    if ((await capture(['network', 'inspect', NETWORK.name])).code === 0) { return; }
    const r = await capture(['network', 'create', '--subnet', NETWORK.subnet, NETWORK.name]);
    if (r.code !== 0 && (await capture(['network', 'inspect', NETWORK.name])).code !== 0) { throw new Error(`could not create network ${NETWORK.name}: ${r.out}`); }
    job.log.push(`network ${NETWORK.name} created`);
  }

  const projectImages = async p => {
    const r = await capture(['ps', '-a', '--filter', `label=com.docker.compose.project=${p}`, '--format', '{{.Image}}']);
    return r.code === 0 ? [...new Set(r.out.split('\n').filter(Boolean))] : [];
  };
  /* images a project no longer runs (the previous version after an update); an image still in use elsewhere stays */
  async function dropImages(job, images) {
    for (const img of images) {
      const r = await capture(['image', 'rm', img]);
      if (r.code === 0) { job.log.push(`removed image ${img}`); }
    }
  }

  async function compose(job, p, file, args) {
    const a = ['compose', '-p', p, ...(file ? ['-f', file] : []), ...args];
    job.log.push('$ docker ' + a.join(' '));
    const code = await runDocker(a, l => { job.log.push(l); if (job.log.length > 400) { job.log.splice(0, job.log.length - 400); } });
    if (code !== 0) { throw new Error(`docker compose ${args[0]} failed (exit ${code})`); }
  }

  async function startBroker(job) {
    const list = (await containers()).projects?.[BROKER] || [];
    if (simState(list)?.state === 'running') { return; }
    const file = path.join(dataDir, 'broker', 'docker-compose.yml');
    await download('broker.compose.yml', file);
    await compose(job, BROKER, file, ['up', '-d', '--remove-orphans']);
  }

  /* install, or update to the release's current version: fresh compose, pull, recreate; volumes (settings) stay */
  async function install(job, id, k) {
    const s = k.sims.find(x => x.id === id);
    const file = path.join(dataDir, id, 'docker-compose.yml');
    await download(`${id}.compose.yml`, file);
    await ensureNetwork(job);
    if ((s.needs || []).includes('broker')) { await startBroker(job); }
    const before = await projectImages(project(id));
    await compose(job, project(id), file, ['pull', '--quiet']);
    await compose(job, project(id), file, ['up', '-d', '--remove-orphans']);
    const after = await projectImages(project(id));
    await dropImages(job, before.filter(i => !after.includes(i)));
  }

  async function remove(job, id, { removeData = false } = {}) {
    const images = await projectImages(project(id));
    await compose(job, project(id), null, ['down', '--remove-orphans', ...(removeData ? ['--volumes'] : [])]);
    await dropImages(job, images);
    fs.rmSync(path.join(dataDir, id), { recursive: true, force: true });
    /* the broker goes with the last simulator that used it */
    const k = await catalog();
    const projects = (await containers()).projects || {};
    const stillNeeded = (k?.sims || []).some(s => (s.needs || []).includes('broker') && projects[project(s.id)]?.length);
    if (!stillNeeded && projects[BROKER]?.length) { await compose(job, BROKER, null, ['down', '--remove-orphans']); }
  }

  const OPS = {
    install: (job, id, k) => install(job, id, k),
    update: (job, id, k) => install(job, id, k),
    remove: (job, id, k, o) => remove(job, id, o),
    start: (job, id) => compose(job, project(id), null, ['start']),
    stop: (job, id) => compose(job, project(id), null, ['stop']),
    restart: (job, id) => compose(job, project(id), null, ['restart']),
  };

  async function pump() {
    if (busy) { return; }
    const job = jobs.find(j => j.state === 'queued');
    if (!job) { return; }
    busy = true;
    job.state = 'running'; job.startedAt = new Date(now()).toISOString();
    try {
      const k = await catalog({ refresh: job.op === 'update' || job.op === 'install' });
      if (!k) { throw new Error(`no catalog from ${base}`); }
      for (const id of job.sims) {
        job.current = id;
        job.log.push(`── ${job.op} ${id}`);
        await OPS[job.op](job, id, k, job.opts);
        job.done.push(id);
      }
      job.state = 'ok';
    } catch (e) {
      job.state = 'failed'; job.error = e.message; job.log.push(`failed: ${e.message}`);
    }
    job.current = null; job.endedAt = new Date(now()).toISOString();
    busy = false;
    while (jobs.length > 50) { jobs.shift(); }
    pump();
  }

  /* op on ids; checks them against the catalog first, so only the release's simulators are ever touched */
  async function enqueue(op, ids, opts = {}) {
    if (!OPS[op]) { throw Object.assign(new Error(`unknown operation ${op}`), { code: 400 }); }
    const k = await catalog();
    const known = new Set((k?.sims || []).map(s => s.id));
    const list = [...new Set(Array.isArray(ids) ? ids : [])];
    const unknown = list.filter(id => typeof id !== 'string' || !known.has(id));
    if (!list.length || unknown.length) { throw Object.assign(new Error(`sims must name simulators of the release${unknown.length ? ': not ' + unknown.join(', ') : ''}`), { code: 400 }); }
    const job = { id: crypto.randomUUID().slice(0, 8), op, sims: list, opts: { removeData: !!opts.removeData }, state: 'queued', log: [], done: [], queuedAt: new Date(now()).toISOString() };
    jobs.push(job);
    pump();
    return view(job);
  }

  function view(j) { return { id: j.id, op: j.op, sims: j.sims, services: j.sims, state: j.state, current: j.current || null, done: j.done, error: j.error || null, log: j.log.slice(-40), queuedAt: j.queuedAt, startedAt: j.startedAt, endedAt: j.endedAt }; }

  return { status, enqueue, catalog, jobs, view, idle: () => !busy && !jobs.some(j => j.state === 'queued') };
}
