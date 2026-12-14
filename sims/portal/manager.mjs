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
// market     the Fuuz Marketplace (SIMS_MARKETPLACE, default https://marketplace.fuuz.com; empty = off): every approved
//            factory-sim-* listing is a simulator released from its own repo, at the version Fuuz approved
//            (market.mjs). It replaces the release catalog's entry of the same id, and its compose file comes from
//            its own release. So new simulators and new versions of one need no new suite release.
// dataDir    where the compose files of what this panel installed are kept (a volume)
// run        (args, onLine) -> exit code of `docker <args>`; replaceable in tests
import { composeViolations, sha256, SIM_ID } from './policy.mjs';
import { marketSims, mergeCatalog } from './market.mjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

export const NETWORK = { name: 'plant-floor', subnet: '172.30.0.0/24' };
export const project = id => `fuuz-sim-${id}`;
const BROKER = 'fuuz-sims-broker';
const SHARED = { gateway: 'fuuz-sims-gateway', broker: BROKER, panel: 'fuuz-sims-panel' };
const CATALOG_TTL_MS = 5 * 60 * 1000;

/* "ghcr.io/fuuz-deployment/plant-sim-enip-logix:0.3.0" (or ...:0.3.0@sha256:...) -> "0.3.0"; no version tag (latest, a digest alone) -> null */
export function imageVersion(ref = '') {
  const m = String(ref).replace(/@sha256:[a-f0-9]{64}$/i, '').match(/:(v?\d+\.\d+\.\d+(?:[-+][\w.]+)?)$/);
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

/* the host ports a `docker ps` Ports column publishes: "0.0.0.0:7010->8080/tcp, [::]:7010->8080/tcp,
   127.0.0.1:502-503->502-503/tcp" -> [7010, 502, 503]; exposed-only ports ("8080/tcp") publish nothing */
export function publishedPorts(ports = '') {
  const out = new Set();
  for (const m of String(ports).matchAll(/:(\d+)(?:-(\d+))?->/g)) {
    const a = +m[1], b = m[2] ? +m[2] : a;
    for (let x = a; x <= b && x - a < 1000; x++) { out.add(x); }
  }
  return [...out];
}

/* what a port clash looks like to the person: which container (and compose project) holds which port, and how to free it */
export function clashMessage(id, clashes) {
  const all = [...new Set(clashes.flatMap(c => c.ports))].sort((a, b) => a - b);
  const who = clashes.map(c => `${c.container}${c.project ? ` (compose project ${c.project})` : ''} holds ${c.ports.join(', ')}`).join('; ');
  const cmds = [...new Set(clashes.map(c => c.project ? `docker compose -p ${c.project} stop` : `docker stop ${c.container}`))];
  const fix = `Stop that first, then try again: ${cmds.join(' and ')}`;
  return `Port${all.length > 1 ? 's' : ''} ${all.join(', ')} of ${id} ${all.length > 1 ? 'are' : 'is'} already in use: ${who}. ${fix}`;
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

export function createManager({ base, dataDir = '/data', docker = 'docker', run, fetchImpl = globalThis.fetch, now = Date.now, log = console,
  registries = String(process.env.SIMS_IMAGE_REGISTRY || 'ghcr.io/fuuz-deployment').split(',').map(x => x.trim()).filter(Boolean),
  market = process.env.SIMS_MARKETPLACE ?? 'https://marketplace.fuuz.com', marketOwner = process.env.SIMS_MARKET_OWNER || 'Fuuz-Deployment' } = {}) {
  if (!base) { throw new Error('no release base URL (SIMS_RELEASE_BASE)'); }
  base = base.replace(/\/+$/, '');
  fs.mkdirSync(dataDir, { recursive: true });
  const jobs = [];
  let busy = false;
  let cat = null, catAt = 0, catError = null, suiteCat = null, market$ = null, marketError = null;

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
      /* ids become folder and project names: anything that is not a plain id is not a simulator of ours */
      c.sims = c.sims.filter(x => x && typeof x.id === 'string' && SIM_ID.test(x.id));
      suiteCat = c; catError = null;
      fs.writeFileSync(path.join(dataDir, 'catalog.json'), JSON.stringify(c));
    } catch (e) {
      catError = e.message;
      if (!suiteCat) { try { suiteCat = JSON.parse(fs.readFileSync(path.join(dataDir, 'catalog.json'), 'utf8')); } catch { /* none yet */ } }
    }
    /* the marketplace's approved simulators; the last good list (on disk too) when it can't be read */
    try {
      const m = await marketSims({ market, owner: marketOwner, fetchImpl, cacheDir: path.join(dataDir, 'market') });
      if (!market$) { try { market$ = JSON.parse(fs.readFileSync(path.join(dataDir, 'market.json'), 'utf8')); } catch { /* none yet */ } }
      /* a simulator that could not be read this time keeps its last good entry, so it can still be updated or removed */
      const got = new Set(m.sims.map(s => s.id));
      const kept = m.error ? (market$ || []).filter(s => !got.has(s.id)) : [];
      market$ = [...m.sims, ...kept].sort((a, b) => a.id.localeCompare(b.id)); marketError = m.error;
      fs.writeFileSync(path.join(dataDir, 'market.json'), JSON.stringify(market$));
    } catch (e) {
      marketError = e.message;
      if (!market$) { try { market$ = JSON.parse(fs.readFileSync(path.join(dataDir, 'market.json'), 'utf8')); } catch { /* none yet */ } }
    }
    catAt = now();
    cat = (suiteCat || market$?.length) ? mergeCatalog(suiteCat || { sims: [], bundles: [] }, market$ || []) : null;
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
      const latest = s.version || imageVersion(s.image) || k.version;
      return {
        id: s.id, source: s.source || 'suite', listing: s.listing || null, title: s.title, ui: s.ui, ports: s.ports, bundles: s.bundles || [], needs: s.needs || [], open: s.open || null,
        installed: !!list.length, state: st?.state || null, health: st?.health || null, status: st?.status || null,
        version: installed, latest, update: !!(list.length && installed && latest && compareVersions(installed, latest) < 0),
        managedHere: fs.existsSync(path.join(dataDir, s.id, 'docker-compose.yml'))
      };
    });
    /* installed simulators the list does not have (the marketplace unreachable on a first start, or a listing gone):
       still shown, so they can be stopped, started or removed */
    const listed = new Set(sims.map(s => project(s.id)));
    for (const [p, list] of Object.entries(projects)) {
      const id = p.startsWith('fuuz-sim-') ? p.slice('fuuz-sim-'.length) : null;
      if (!id || !SIM_ID.test(id) || listed.has(p)) { continue; }
      const st = simState(list);
      sims.push({ id, source: 'unlisted', listing: null, title: id, ui: null, ports: [], bundles: [], needs: [], open: null,
        installed: true, state: st?.state || null, health: st?.health || null, status: st?.status || null,
        version: [...new Set(list.map(x => imageVersion(x.image)).filter(Boolean))].sort(compareVersions)[0] || null, latest: null, update: false,
        managedHere: fs.existsSync(path.join(dataDir, id, 'docker-compose.yml')) });
    }
    const shared = Object.fromEntries(Object.entries(SHARED).map(([k2, p]) => [k2, simState(projects[p] || [])]));
    /* the panel can't recreate itself mid-request: a newer one in the release is offered through the installer */
    const panelNow = (projects[SHARED.panel] || []).map(x => imageVersion(x.image)).find(Boolean) || null;
    const panelLatest = imageVersion(k?.panel?.image || '');
    if (shared.panel) { Object.assign(shared.panel, { version: panelNow, latest: panelLatest, update: !!(panelNow && panelLatest && compareVersions(panelNow, panelLatest) < 0) }); }
    return {
      release: { base, version: k?.version || null, source: k?.source || null, checkedAt: catAt ? new Date(catAt).toISOString() : null, error: catError },
      marketplace: { url: market || null, sims: (k?.sims || []).filter(s => s.source === 'marketplace').length, error: marketError },
      docker: c.error ? { ok: false, error: c.error } : { ok: true },
      sims, bundles: k?.bundles || [], shared, updates: sims.filter(s => s.update).length,
      jobs: jobs.slice(-10).map(view)
    };
  }

  /* a compose file of the release, checked before it replaces the one in use: its SHA-256 against the catalog's (when
     the release lists them), then what it asks Docker for (policy.mjs). A file that fails either is never written to
     `dest`, so the simulator's current compose file and containers stay as they are. */
  async function download(file, dest, { job = null, k = null, p = 'fuuz-sim-check', from = base, sha = null } = {}) {
    const r = await fetchImpl(`${from}/${file}`, { signal: AbortSignal.timeout(30000) });
    if (!r.ok) { throw new Error(`${from}/${file}: HTTP ${r.status}`); }
    const text = await r.text();
    const want = sha || k?.files?.[file]?.sha256 || null;
    if (want && sha256(text) !== String(want).toLowerCase()) { throw new Error(`${file} does not match the release's checksum (expected ${want}, got ${sha256(text)}): not installed`); }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = dest + '.download';
    fs.writeFileSync(tmp, text);
    try {
      /* Docker's own reading of the file (variables, anchors and short forms resolved), written to a file so that
         warnings on the output do not mix into it */
      const view = dest + '.config.json';
      const c = await capture(['compose', '-p', p, '-f', tmp, 'config', '--format', 'json', '-o', view]);
      if (c.code !== 0) { fs.rmSync(view, { force: true }); throw new Error(`${file} is not a compose file Docker accepts: ${c.out.split('\n').slice(-2).join(' ')}`); }
      let config;
      try { config = JSON.parse(fs.readFileSync(view, 'utf8')); } catch { throw new Error(`${file}: could not read Docker's view of the compose file`); } finally { fs.rmSync(view, { force: true }); }
      const bad = composeViolations(config, { registries });
      if (bad.length) { throw new Error(`${file} asks for more than a simulator may have, not installed: ${bad.slice(0, 4).join('; ')}`); }
    } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
    fs.renameSync(tmp, dest);
    job?.log.push(`${file}: ${want ? 'checksum and ' : ''}contents checked`);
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

  /* compose down --volumes only deletes the volumes Compose labeled as its own; one with the project's name that was
     made another way (restored from a backup, an older Docker) stays, so delete those by name too */
  async function dropVolumes(job, p) {
    const r = await capture(['volume', 'ls', '-q']);
    if (r.code !== 0) { return; }
    for (const v of r.out.split('\n').map(l => l.trim()).filter(l => l.startsWith(`${p}_`))) {
      if ((await capture(['volume', 'rm', v])).code === 0) { job.log.push(`removed volume ${v}`); }
    }
  }

  async function compose(job, p, file, args) {
    const a = ['compose', '-p', p, ...(file ? ['-f', file] : []), ...args];
    job.log.push('$ docker ' + a.join(' '));
    const out = [];
    const code = await runDocker(a, l => { out.push(l); job.log.push(l); if (job.log.length > 400) { job.log.splice(0, job.log.length - 400); } });
    if (code !== 0) {
      /* Docker's own reason (a port already allocated, an image not found) is what the person needs, not the exit code */
      const why = out.slice().reverse().find(l => /error|failed|allocated|denied|not found|no such|conflict/i.test(l));
      throw new Error(`docker compose ${args[0]} failed (exit ${code})${why ? ': ' + why.trim().slice(0, 400) : ''}`);
    }
  }

  /* the installers' port check (install.sh check_ports, install.ps1), done the way a container can: the host ports the
     simulator publishes, against what every other running container publishes. A clash (most often the plant-sims stack
     started from the repo, on the same ports) fails the job with the container that holds the port, before Docker is
     asked to start anything. A port held by a program outside Docker is not seen here; Docker's own error names it. */
  async function checkPorts(job, id, k) {
    const ports = (k?.sims || []).find(s => s.id === id)?.ports || [];
    if (!ports.length) { return; }
    const r = await capture(['ps', '--format', '{{json .}}']);
    if (r.code !== 0) { return; }
    const own = project(id), clashes = [];
    for (const line of r.out.split('\n').filter(Boolean)) {
      let c; try { c = JSON.parse(line); } catch { continue; }
      if (c.State && c.State !== 'running') { continue; }
      const p = label(c.Labels, 'com.docker.compose.project') || null;
      if (p === own) { continue; }
      const held = publishedPorts(c.Ports).filter(x => ports.includes(x));
      if (held.length) { clashes.push({ container: c.Names, project: p, ports: held }); }
    }
    if (clashes.length) { throw new Error(clashMessage(id, clashes)); }
    job.log.push(`ports free: ${ports.join(', ')}`);
  }
  const PORT_CHECKED = new Set(['install', 'update', 'start', 'restart']);

  async function startBroker(job) {
    const list = (await containers()).projects?.[BROKER] || [];
    if (simState(list)?.state === 'running') { return; }
    const file = path.join(dataDir, 'broker', 'docker-compose.yml');
    await download('broker.compose.yml', file, { job, k: await catalog(), p: BROKER });
    await compose(job, BROKER, file, ['up', '-d', '--remove-orphans']);
  }

  /* install, or update to the release's current version: fresh compose, pull, recreate; volumes (settings) stay */
  async function install(job, id, k) {
    const s = k.sims.find(x => x.id === id);
    const file = path.join(dataDir, id, 'docker-compose.yml');
    /* a marketplace simulator's compose comes from its own release, checked against its sim.json */
    if (s.source === 'marketplace') { await download(s.compose.file, file, { job, k, p: project(id), from: s.base, sha: s.compose.sha256 }); }
    else { await download(`${id}.compose.yml`, file, { job, k, p: project(id) }); }
    await ensureNetwork(job);
    if ((s.needs || []).includes('broker')) { await startBroker(job); }
    const before = await projectImages(project(id));
    await compose(job, project(id), file, ['pull', '--quiet']);
    await compose(job, project(id), file, ['up', '-d', '--remove-orphans']);
    const after = await projectImages(project(id));
    await dropImages(job, before.filter(i => !after.includes(i)));
  }

  /* a project's containers with their anonymous volumes (an image's own VOLUME, like mosquitto's /mosquitto/log, which
     compose down leaves behind); named volumes, the data, are not touched */
  async function dropContainers(job, p) {
    const r = await capture(['ps', '-aq', '--filter', `label=com.docker.compose.project=${p}`]);
    const ids = r.code === 0 ? r.out.split('\n').map(x => x.trim()).filter(x => /^[0-9a-f]{12,64}$/.test(x)) : [];
    if (!ids.length) { return; }
    job.log.push(`$ docker rm -f -v ${ids.join(' ')}`);
    await runDocker(['rm', '-f', '-v', ...ids], l => job.log.push(l));
  }

  async function remove(job, id, { removeData = false } = {}) {
    const images = await projectImages(project(id));
    await dropContainers(job, project(id));
    await compose(job, project(id), null, ['down', '--remove-orphans', ...(removeData ? ['--volumes'] : [])]);
    if (removeData) { await dropVolumes(job, project(id)); }
    await dropImages(job, images);
    fs.rmSync(path.join(dataDir, id), { recursive: true, force: true });
    /* the broker goes with the last simulator that used it */
    const k = await catalog();
    const projects = (await containers()).projects || {};
    const stillNeeded = (k?.sims || []).some(s => (s.needs || []).includes('broker') && projects[project(s.id)]?.length);
    /* with remove-data, its data goes too, as install.sh and install.ps1 do */
    if (!stillNeeded && projects[BROKER]?.length) {
      await dropContainers(job, BROKER);
      await compose(job, BROKER, null, ['down', '--remove-orphans', ...(removeData ? ['--volumes'] : [])]);
      if (removeData) { await dropVolumes(job, BROKER); }
    }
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
      if (!k && ['install', 'update'].includes(job.op)) { throw new Error(`no catalog from ${base}`); }
      for (const id of job.sims) {
        job.current = id;
        job.log.push(`── ${job.op} ${id}`);
        if (PORT_CHECKED.has(job.op)) { await checkPorts(job, id, k); }
        await OPS[job.op](job, id, k, job.opts);
        job.done.push(id);
      }
      job.state = 'ok';
      log?.log?.(`job ${job.id} ${job.op} ${job.sims.join(', ')}: ok`);
    } catch (e) {
      job.state = 'failed'; job.error = e.message; job.log.push(`failed: ${e.message}`);
      /* on the server too (docker logs fuuz-sims-panel-panel-1), not only in the page's job history */
      log?.error?.(`job ${job.id} ${job.op} ${job.sims.join(', ')} FAILED${job.current ? ` at ${job.current}` : ''}: ${e.message}`);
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
    /* stop, start, restart and remove also take an installed simulator the list does not have (see status) */
    if (!['install', 'update'].includes(op)) {
      const projects = (await containers()).projects || {};
      for (const p of Object.keys(projects)) { const id = p.slice('fuuz-sim-'.length); if (p.startsWith('fuuz-sim-') && SIM_ID.test(id)) { known.add(id); } }
    }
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
