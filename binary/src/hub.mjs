/*
 * hub.mjs: the dashboard's data. The plant engine (this process) and every Factory Simulation
 * Suite simulator installed on this computer, with start and stop for the ones fuuz-sim runs.
 *
 * A simulator is a folder with install/sim.json (factory-sim-sdk sdk/sim.schema.json, v2), its
 * package.json and its node_modules, as a release unpacks it. fuuz-sim looks in <home>/sims/<folder>
 * and in every --sims-dir (or FUUZ_SIM_SIMS_DIRS, separated like PATH); a dir that is itself a
 * simulator counts too. Starting one is what the suite's e2e test does (sims/tools/sims-e2e.mjs):
 * `node <start script>` in its folder with sim.json's env, UI_PORT=<ui>, STATE_FILE in
 * <home>/sim-data/<id>/, and the FUUZ_* variables from sim.json's fuuz block. The Node is this
 * executable itself (`fuuz-sim <script>` runs a script), so the computer needs no Node.
 *
 * Running = something listens on its ui port. One fuuz-sim did not start (the e2e test, a terminal)
 * shows as running elsewhere, without stop.
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { tenantHost, apiUrl, dashboardUrl, packageManagementUrl, installUrl, sourceRepo, packageState, keyStore, compareVersions, cleanKey, sameServer, DEFAULT_PACKAGE_BASE } from './fuuz.mjs';
import { localHost, fromTailscale, tailscaleName, IN_DOCKER } from './local.mjs';
import { gatewayPage, gatewayProbe } from './setup.mjs';
import { instancesOf, instancePort } from './scenarios.mjs';
import { trimLog, tailFile, readJson, writeJson } from './files.mjs';
import { leftover, writeRun } from './leftover.mjs';
import { isWorkFolder, installedRelease, missingLoopback, loopbackCommands, releaseSource, defaultReleaseSource, BROKER } from './release.mjs';

const WIN = process.platform === 'win32';

/* package.json scripts.start when it is `node <file> ...`, else node <main> (as sims-e2e.mjs) */
export function startCommand(pkgJson) {
  const s = pkgJson.scripts?.start;
  const m = typeof s === 'string' ? /^node\s+(.+)$/.exec(s.trim()) : null;
  if (m) { return m[1].split(/\s+/).map(a => a.replace(/^"(.*)"$/, '$1')); }
  if (pkgJson.main) { return [pkgJson.main]; }
  throw new Error('package.json has no start script of the form `node <file>` and no main');
}

/* the addresses its ports may listen on: 127.0.0.1 and fixed IPv4 addresses its env binds */
export function listenHosts(env = {}) {
  const ips = Object.entries(env).filter(([k]) => /BIND|ADVERTISE_IP/.test(k)).map(([, v]) => v).filter(v => /^\d+\.\d+\.\d+\.\d+$/.test(v) && v !== '0.0.0.0');
  return ['127.0.0.1', ...new Set(ips)];
}

/*
 * Node's memory settings for every simulator. V8's young generation defaults to 32 MB per process (16 MB semi-spaces);
 * a simulator allocates little per tick, so 1 MB semi-spaces cost a few more minor GCs and save tens of MB per process,
 * about 0.5 GB across 25. FUUZ_SIM_NODE_OPTIONS replaces them ('' = Node's defaults); NODE_OPTIONS already set in the
 * environment is kept, and sim.json env can set its own NODE_OPTIONS.
 */
export const SIM_NODE_OPTIONS = '--max-semi-space-size=1';
export function simNodeOptions(env = process.env) {
  if (env.FUUZ_SIM_NODE_OPTIONS !== undefined) { return env.FUUZ_SIM_NODE_OPTIONS.trim(); }
  const own = (env.NODE_OPTIONS || '').trim();
  return /--max-semi-space-size/.test(own) ? own : [own, SIM_NODE_OPTIONS].filter(Boolean).join(' ');
}

/* the shared MQTT broker: on this computer, or in kojo.compose.yml the container next to this one */
const brokerHost = (inDocker = IN_DOCKER) => (inDocker ? 'mqtt-broker' : '127.0.0.1');
export const brokerHelp = (inDocker = IN_DOCKER) => (inDocker ? { up: 'docker compose -p fuuz-kojo restart mqtt-broker', project: 'fuuz-kojo' } : { up: BROKER.up, project: BROKER.project, file: BROKER.file, rawUrl: BROKER.rawUrl });

/*
 * The environment fuuz-sim starts it with. Its own page and control API (UI_HOST) answer this computer only, as the
 * dashboard does; its protocol ports stay open, for the Fuuz gateway in Docker and other clients. The simulators in
 * PAGE_READ_BY_FUUZ stay open: their Fuuz package calls the page's port from the gateway. The list is here, not in
 * sim.json, so it also holds for a simulator installed from an earlier release. UI_HOST in sim.json env wins.
 * PAGE_READ_BY_COURSE stay open too: in Bootcamp 301's web API course the learner points a gateway device at the MES
 * simulator's REST API on its page's port. With Docker Engine on Linux the gateway cannot reach 127.0.0.1 here.
 */
export const PAGE_READ_BY_FUUZ = new Set(['weigh-scale']);
export const PAGE_READ_BY_COURSE = new Set(['opcua-mes']);
export function simEnv(sim, dataDir, base = process.env, inDocker = IN_DOCKER) {
  const f = sim.fuuz || {};
  const fuuz = Object.fromEntries(Object.entries({
    FUUZ_PACKAGE_NAME: f.package, FUUZ_PACKAGE_VERSION: f.packageVersion, FUUZ_DASHBOARD_ROUTE: f.dashboardRoute, FUUZ_ROLE: f.role, FUUZ_DEVICES: (f.devices || []).join(',') || undefined,
    /* the shared sims gateway (setup.mjs GATEWAY): the simulator's own Connect to Fuuz guide and GET /api/fuuz/status */
    ...(f.package ? { FUUZ_GATEWAY_NAME: 'sims-gateway', FUUZ_GATEWAY_URL: gatewayPage(inDocker), FUUZ_GATEWAY_PROBE: gatewayProbe(inDocker) } : {})
  }).filter(([, v]) => v));
  const nodeOptions = simNodeOptions(base);
  const env = inDocker && sim.env?.BROKER_URL ? { ...sim.env, BROKER_URL: sim.env.BROKER_URL.replace('//localhost:', '//' + brokerHost(true) + ':') } : sim.env || {};
  return { ...fuuz, ...(nodeOptions ? { NODE_OPTIONS: nodeOptions } : {}), UI_HOST: inDocker || PAGE_READ_BY_FUUZ.has(sim.id) || PAGE_READ_BY_COURSE.has(sim.id) ? '0.0.0.0' : '127.0.0.1', ...env, UI_PORT: String(sim.ui), STATE_FILE: path.join(dataDir, 'config.json') };
}

function readSim(dir, suite = null) {
  const file = path.join(dir, 'install', 'sim.json');
  if (!fs.existsSync(file)) { return null; }
  /* a folder with a damaged sim.json is listed with its error, so it can be installed again */
  const base = { dir, mtime: fs.statSync(file).mtimeMs, ui: null, ports: [], env: {}, needs: [], bundles: [] };
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!j.id || !j.ui) { return { ...base, id: path.basename(dir), title: path.basename(dir), error: 'install/sim.json has no id or ui' }; }
    const sim = { ...base, id: j.id, title: j.title || j.id, short: j.short || null, ui: j.ui, ports: j.ports || [j.ui], env: j.env || {}, needs: j.needs || [], bundles: j.bundles || [], fuuz: j.fuuz || null, open: j.open || null };
    try {
      const pkgJson = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      sim.source = sourceRepo(pkgJson, dir);
      sim.cmd = startCommand(pkgJson);
      const rel = installedRelease(dir);
      sim.version = rel?.version || null;
      /* its package file as it was in the commit the release was built from: main keeps only each package's newest version */
      if (sim.source && !suite && /^[0-9a-f]{40}$/.test(rel?.commit || '')) { sim.source.ref = rel.commit; }
      if (suite) { sim.from = 'suite'; sim.suite = suiteState(suite); }
      else if (!fs.existsSync(path.join(dir, 'node_modules'))) { sim.error = 'not installed: no node_modules (run npm ci in ' + dir + ')'; }
    } catch (e) { sim.error = e.code === 'ENOENT' ? 'no package.json' : e.message; }
    return sim;
  } catch (e) { return { ...base, id: path.basename(dir), title: path.basename(dir), error: 'install/sim.json: ' + e.message }; }
}

/* a folder, or a link or junction to one */
const isDir = p => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

/*
 * The suite in a fuuz-plant-sim checkout: sims/ (or a folder that is it) with its npm workspaces,
 * apps/<id>/install/sim.json, the shared engine (core) and config UI (ui). Its simulators run from
 * there, the dependencies hoisted to sims/node_modules, the UI built to ui/dist.
 */
export function suiteRoot(dir) {
  if (!dir) { return null; }
  for (const d of [path.join(dir, 'sims'), dir]) {
    try {
      const pj = JSON.parse(fs.readFileSync(path.join(d, 'package.json'), 'utf8'));
      if (Array.isArray(pj.workspaces) && isDir(path.join(d, 'apps')) && isDir(path.join(d, 'core'))) { return d; }
    } catch { /* not this one */ }
  }
  return null;
}
/* what the suite still needs before its simulators start: npm ci, the UI build */
export function suiteState(root) {
  const mod = path.join(root, 'node_modules', '.package-lock.json');
  const mtime = f => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };
  const installed = mtime(mod) > 0 && mtime(mod) >= mtime(path.join(root, 'package-lock.json'));
  const ui = fs.existsSync(path.join(root, 'ui', 'dist', 'index.html'));
  return { root, needs: [...(installed ? [] : ['npm ci']), ...(ui ? [] : ['npm run build:ui'])] };
}
export function suiteApps(root) {
  const apps = path.join(root, 'apps');
  return fs.readdirSync(apps).filter(n => !n.startsWith('_') && !n.startsWith('.') && isDir(path.join(apps, n))).map(n => readSim(path.join(apps, n), root)).filter(Boolean);
}

/*
 * every simulator under these folders; one per id (the newest when a folder holds two copies). A
 * simulator in a suite checkout (suites) wins over an installed release of it, which it lists as
 * `release`.
 */
/* of two copies of one simulator: the one that works, then the release with the higher version (install/release.json), then the newer */
const better = (s, had) => {
  if (!!had.error !== !!s.error) { return !s.error; }
  if (!!s.version !== !!had.version) { return !!s.version; }
  if (s.version && had.version && compareVersions(s.version, had.version)) { return compareVersions(s.version, had.version) > 0; }
  return s.mtime > had.mtime;
};
export function findSims(roots, suites = []) {
  const byId = new Map();
  for (const root of roots) {
    if (!root || !fs.existsSync(root)) { continue; }
    const one = readSim(root);
    const found = one ? [one] : fs.readdirSync(root).filter(n => !isWorkFolder(n) && isDir(path.join(root, n))).map(n => readSim(path.join(root, n))).filter(Boolean);
    for (const s of found) { const had = byId.get(s.id); if (!had || better(s, had)) { byId.set(s.id, s); } }
  }
  for (const root of [...new Set(suites.map(suiteRoot).filter(Boolean))]) {
    for (const s of suiteApps(root)) {
      const had = byId.get(s.id);
      if (s.error && had && !had.error) { continue; }
      byId.set(s.id, { ...s, release: had && !had.suite ? had.dir : null });
    }
  }
  return [...byId.values()].sort((a, b) => a.title.localeCompare(b.title));
}

/* ports two of them (or a simulator and the engine) both want */
export function portClashes(sims, enginePorts = {}) {
  const claims = new Map();
  for (const [what, p] of Object.entries(enginePorts)) { claims.set(p, ['fuuz-sim ' + what]); }
  for (const s of sims) { for (const p of s.ports || []) { claims.set(p, [...(claims.get(p) || []), s.id]); } }
  const out = {};
  for (const s of sims) { const c = (s.ports || []).filter(p => claims.get(p).length > 1).map(p => ({ port: p, with: claims.get(p).filter(x => x !== s.id) })); if (c.length) { out[s.id] = c; } }
  return out;
}

/*
 * Ports below 1024 (the Siemens S7 simulator's S7comm on 102) need rights on Linux: a process without
 * CAP_NET_BIND_SERVICE gets EACCES (macOS has let anyone bind them since 10.14). Kōjō checks before a start
 * and after a failed one, says how to fix it, and can move such a port to another (Settings in hub.json
 * simPorts: { simId: { "102": 10102 } }): every *_PORT variable of the simulator's env with that value, and
 * its ports, take the new one. The simulator's install/sim.json and its Fuuz package stay as they are.
 */
export const ALT_PORT = p => 10000 + Number(p);
export function applyPortMap(sim, map) {
  const m = Object.fromEntries(Object.entries(map || {}).map(([a, b]) => [Number(a), Number(b)]).filter(([a, b]) => a && b && a !== b && (sim.ports || []).includes(a)));
  if (!Object.keys(m).length) { return sim; }
  const env = Object.fromEntries(Object.entries(sim.env || {}).map(([k, v]) => [k, /PORT$/.test(k) && /^\d+$/.test(String(v).trim()) && m[Number(v)] ? String(m[Number(v)]) : v]));
  return { ...sim, env, ui: m[sim.ui] || sim.ui, ports: sim.ports.map(p => m[p] || p), portsMoved: Object.entries(m).map(([from, to]) => ({ from: Number(from), to })) };
}
/* can this process listen on the port: ok | eacces (needs rights) | in-use | another error code */
export const bindCheck = (port, host = '0.0.0.0') => new Promise(res => {
  const s = net.createServer();
  s.once('error', e => res(e.code === 'EACCES' ? 'eacces' : e.code === 'EADDRINUSE' ? 'in-use' : String(e.code || 'error').toLowerCase()));
  s.listen({ port, host, exclusive: true }, () => s.close(() => res('ok')));
});
/* what to tell the user when a simulator cannot listen on a port below 1024 */
export function privilegedFix({ port, exe, platform = process.platform, sim = null }) {
  const alt = ALT_PORT(port);
  const base = { port, platform, alternate: alt, sim };
  if (platform === 'linux') {
    return { ...base, message: 'Port ' + port + ' is below 1024, which Linux lets only privileged programs use, so the simulator cannot listen on it. Give ' + APP_EXE(exe) + ' the right to (setcap), lower the limit for this computer (sysctl), or move the simulator to port ' + alt + ' and point its clients (the gateway connection) there.',
      setcap: "sudo setcap 'cap_net_bind_service=+ep' \"" + exe + '"',setcapNote: 'Run it again after every update of the program: a new file loses the right.',
      sysctl: 'sudo sysctl -w net.ipv4.ip_unprivileged_port_start=' + port, sysctlKeep: "echo 'net.ipv4.ip_unprivileged_port_start=" + port + "' | sudo tee /etc/sysctl.d/60-fuuz-kojo.conf" };
  }
  return { ...base, message: 'The simulator was refused port ' + port + ' (below 1024) on this computer. Move it to port ' + alt + ' and point its clients (the gateway connection) there' + (platform === 'darwin' ? '; macOS normally allows these ports, so check that no firewall or security tool blocks it.' : '.') };
}
const APP_EXE = exe => path.basename(String(exe || 'the program'));

export const canConnect = (host, port, ms = 500) => new Promise(res => {
  const s = net.connect({ host, port });
  const done = v => { clearTimeout(t); s.destroy(); res(v); };
  const t = setTimeout(() => done(false), ms);
  s.once('connect', () => done(true)); s.once('error', () => done(false));
});

/*
 * what a simulator needs on this computer before it works: the shared MQTT broker (needs: ["broker"]) and the
 * loopback addresses its env binds (198.18.0.x): [{ kind, ok, ... how to }]
 */
let brokerSeen = { at: 0, up: false };
async function setupNeeds(s) {
  const out = [];
  if ((s.needs || []).includes('broker')) {
    if (Date.now() - brokerSeen.at > 4000) { brokerSeen = { at: Date.now(), up: await canConnect(brokerHost(), BROKER.port) }; }
    out.push({ kind: 'broker', ok: brokerSeen.up, port: BROKER.port, ...brokerHelp() });
  }
  for (const ip of missingLoopback(s.env)) { out.push({ kind: 'loopback', ok: false, ip, ...loopbackCommands(ip) }); }
  return out;
}

/* a process fuuz-sim started that has not ended (a signal ends it without an exit code) */
/* (or one still preparing its suite: npm ci, the UI build) */
const isAlive = rec => !!rec && !rec.exit && (rec.preparing || (rec.child.exitCode === null && rec.child.signalCode === null));

/* it ended with an error: an exit code, or a signal (out of memory, a crash). How one taken back (leftover.mjs) ended is not known */
const crashed = rec => !!rec?.exit && !rec.stopping && !!(rec.exit.code || (rec.exit.signal && rec.exit.signal !== 'ended'));

const sleep = ms => new Promise(r => setTimeout(r, ms));
/* fn() is true within ms */
async function within(ms, fn) { for (const end = Date.now() + ms; !fn();) { if (Date.now() >= end) { return false; } await sleep(50); } return true; }

/*
 * What a simulator started and left behind when it ended (its process group; it is the leader): SIGTERM, then SIGKILL.
 * Not on Windows: there Node's child processes end with it.
 */
async function endGroup(pid, ms) {
  const signal = s => { try { process.kill(-pid, s); return true; } catch { return false; /* none left */ } };
  if (WIN || !signal('SIGTERM') || await within(ms, () => !signal(0))) { return; }
  signal('SIGKILL');
  await within(ms, () => !signal(0));
}

/* what the page shows of a simulator's Fuuz side in one tenant ({ id, name, host } or null) with its status */
export function fuuzFor(s, packageBase = null, tenant = null, status = null, urls = null) {
  const f = s.fuuz || {};
  if (!f.package && !f.dashboardRoute) { return null; }
  const out = {
    package: f.package || null, packageVersion: f.packageVersion || null, dashboardRoute: f.dashboardRoute || null,
    tenant: tenant ? tenant.id : null,
    dashboardUrl: dashboardUrl(tenant?.host, f.dashboardRoute), installUrl: installUrl(packageBase || DEFAULT_PACKAGE_BASE, s.source, f),
    packageManagementUrl: packageManagementUrl(tenant?.host), status: { state: 'unknown' }
  };
  /* checked in the background (HEAD, cached): ok | missing | checking | unknown */
  out.installUrlState = urls && out.installUrl ? urls.status(out.installUrl) : null;
  if (f.package && status?.connected) { out.status = packageState(status.packages[f.package] || null, f.packageVersion || null); }
  return out;
}

export class SimManager {
  /* runtime = how to run a Node script: { command, args } (args come before the script) */
  /* suites: () => suite checkouts (fuuz-plant-sim folders) whose sims/apps run in place of a release; npm: how to run npm */
  /* portMap: simId → { from: to } (ports moved, applyPortMap); platform and bind: for the port-below-1024 checks */
  /* remember: keep which simulators are on in <home>/running.json, for startRemembered() after a restart */
  /* stopMs: how long a simulator has to stop by itself before it is killed */
  constructor({ home, roots, runtime, enginePorts = {}, log = () => {}, suites = () => [], npm = null, portMap = () => ({}), platform = process.platform, bind = bindCheck, remember = false, stopMs = 5000 }) {
    Object.assign(this, { home, roots, runtime, enginePorts, log, suites, portMap, platform, bind, remember, stopMs, npm: npm || (WIN ? { command: 'npm.cmd', shell: true } : { command: 'npm' }) });
    this.procs = new Map();
    this.preparing = new Map();
    this.bound = new Map();
    this.starting = new Map();   /* id → the start in progress */
    this.closing = false;
  }

  /* take back the simulators a Kōjō that crashed left running (leftover.mjs) */
  adopt() {
    for (const s of this.sims()) {
      const rec = this.procs.has(s.id) ? null : leftover(this.runFile(s.id));
      if (rec) { this.procs.set(s.id, rec); this.log('[hub] ' + s.id + ' was still running (pid ' + rec.child.pid + '): it can be stopped here again'); }
    }
  }

  /* the simulators that are on: turned on here and not turned off since, whether they still run or not */
  remembered() { const { sims } = this.remember ? readJson(this.onFile(), this.log) : {}; return Array.isArray(sims) ? sims.filter(x => typeof x === 'string') : []; }
  setRemembered(id, on) {
    if (!this.remember) { return; }
    try {
      const was = this.remembered();
      if (was.includes(id) !== on) { writeJson(this.onFile(), { sims: on ? [...was, id] : was.filter(x => x !== id) }); }
    } catch (e) { this.log('[hub] could not save which simulators are on: ' + e.message); }
  }

  /* start them again, one after the other. One that cannot start stays on the list, for the next time */
  async startRemembered() {
    const installed = new Set(this.sims().map(s => s.id));
    for (const id of this.remembered().filter(x => installed.has(x))) {
      if (this.closing) { return; }
      try { if ((await this.start(id)).started) { this.log('[hub] ' + id + ' was on before the restart: started again'); } } catch (e) { this.log('[hub] ' + id + ' was on before the restart but did not start: ' + e.message); }
    }
  }

  /* the running simulators' logs, kept under LOG_MAX */
  trimLogs(max) { for (const id of this.procs.keys()) { trimLog(this.logFile(id), max); } }

  sims() { return findSims(this.roots, this.suites()).map(s => (s.error ? s : applyPortMap(s, this.portMap(s.id)))); }

  /* the ports below 1024 a simulator listens on, and (not on Windows, while it is stopped) whether this computer lets it: cached 30 s */
  async lowPorts(s, up) {
    const low = (s.ports || []).filter(p => p < 1024);
    return Promise.all(low.map(async port => {
      if (this.platform === 'win32' || up) { return { port, bind: null }; }
      const c = this.bound.get(port);
      if (c && Date.now() - c.at < 30000) { return { port, bind: c.v }; }
      const v = await this.bind(port);
      this.bound.set(port, { at: Date.now(), v });
      return { port, bind: v };
    }));
  }
  privilegedFix(port, simId) { return privilegedFix({ port, exe: this.runtime?.command, platform: this.platform, sim: simId }); }
  /* a second try for one that Kōjō runs: this computer can be out of ports for a moment, and a running one would count as off */
  async uiUp(s) {
    if (!s.ui) { return false; }
    return await canConnect('127.0.0.1', s.ui) || (isAlive(this.procs.get(s.id)) && (await sleep(250), canConnect('127.0.0.1', s.ui)));
  }

  /* npm ci and the UI build in the suite, once at a time, into the simulator's log */
  async prepareSuite(root, logFile) {
    if (this.preparing.has(root)) { return this.preparing.get(root); }
    const run = args => new Promise((resolve, reject) => {
      const out = fs.openSync(logFile, 'a');
      fs.writeSync(out, '\n--- ' + new Date().toISOString() + ' fuuz-sim runs npm ' + args.join(' ') + ' in ' + root + '\n');
      const child = spawn(this.npm.command, [...(this.npm.args || []), ...args], { cwd: root, stdio: ['ignore', out, out], windowsHide: true, shell: !!this.npm.shell, env: process.env });
      fs.closeSync(out);
      child.on('error', e => reject(new Error(e.code === 'ENOENT' ? 'the suite checkout needs Node.js and npm to prepare it (npm ci in ' + root + ')' : e.message)));
      child.on('exit', code => (code === 0 ? resolve() : reject(new Error('npm ' + args.join(' ') + ' failed (exit ' + code + ') in ' + root + ': see the log'))));
    });
    const p = (async () => {
      this.log('[hub] preparing the suite in ' + root);
      if (suiteState(root).needs.includes('npm ci')) { await run(['ci', '--no-audit', '--no-fund']); }
      if (suiteState(root).needs.includes('npm run build:ui')) { await run(['run', 'build:ui']); }
      this.log('[hub] the suite in ' + root + ' is ready');
    })().finally(() => this.preparing.delete(root));
    this.preparing.set(root, p);
    return p;
  }

  /*
   * hub = hubSettings: each simulator's tenant (its own, else the active one; `override` for all),
   * statuses = Map(tenant id → tenantStatus result). fuuz is the simulator's tenant, fuuzActive the
   * active tenant's view (the Packages page).
   */
  async list({ hub = null, statuses = new Map(), urls = null, override = null, pageBase = 'http://localhost' } = {}) {
    const base = hub?.get().packageBase || null, active = hub?.active() || null;
    const brief = t => t && { id: t.id, name: t.name, host: t.host, gateway: t.gateway || null };
    const sims = this.sims();
    const clashes = portClashes(sims, this.enginePorts);
    return Promise.all(sims.map(async s => {
      const p = this.procs.get(s.id);
      const up = await this.uiUp(s);
      const alive = isAlive(p);
      const state = alive ? (p.preparing ? 'preparing' : up ? 'running' : 'starting') : up ? 'running-elsewhere' : crashed(p) ? 'failed' : 'stopped';
      const low = await this.lowPorts(s, up || alive);
      /* refused now, or it stopped with EACCES in its log */
      const refused = low.find(l => l.bind === 'eacces') || (state === 'failed' && low.length && /EACCES/.test(this.tail(s.id)) ? low[0] : null);
      return {
        portsMoved: s.portsMoved || [], lowPorts: low, privileged: refused ? this.privilegedFix(refused.port, s.id) : null,
        id: s.id, title: s.title, short: s.short, ui: s.ui, ports: s.ports, dir: s.dir, bundles: s.bundles, needs: s.needs,
        /* for the MCP tools: each instance's page port, and the addresses its ports may listen on */
        instances: instancesOf(s).flatMap(i => { try { return [{ id: i, ui: instancePort(s, i) }]; } catch { return []; } }), hosts: listenHosts(s.env),
        from: s.from || 'release', suite: s.suite || null, release: s.release || null, version: s.version || null,
        setupNeeds: await setupNeeds(s),
        uiUrl: pageBase + ':' + s.ui, dashboardRoute: s.fuuz?.dashboardRoute || null,
        state, managed: !!alive, canStart: !s.error && !alive && !up, error: s.error || null, clashes: clashes[s.id] || [],
        log: p ? this.logFile(s.id) : null, lastExit: p?.exit || null,
        ...(() => {
          const t = override ? hub.tenant(override) : hub?.tenantFor(s.id) || null;
          const mine = fuuzFor(s, base, t, statuses.get(t?.id), urls);
          return { tenant: brief(t), tenantAssigned: hub?.assigned(s.id) || null, fuuz: mine,
            fuuzActive: active && active.id !== t?.id ? fuuzFor(s, base, active, statuses.get(active.id), urls) : mine };
        })()
      };
    }));
  }

  dataDir(id) { return path.join(this.home, 'sim-data', id); }
  logFile(id) { return path.join(this.dataDir(id), 'sim.log'); }
  runFile(id) { return path.join(this.dataDir(id), 'run.json'); }
  onFile() { return path.join(this.home, 'running.json'); }
  tail(id, n = 2000) { return tailFile(this.logFile(id), n); }

  /* one start at a time per simulator: a second call gets the first one's answer */
  start(id) {
    if (this.closing) { return Promise.reject(Object.assign(new Error('Fuuz Kōjō is stopping'), { status: 409 })); }
    if (!this.starting.has(id)) { this.starting.set(id, this.launch(id).finally(() => this.starting.delete(id))); }
    return this.starting.get(id);
  }

  async launch(id) {
    const s = this.sims().find(x => x.id === id);
    if (!s) { throw Object.assign(new Error('no simulator ' + id), { status: 404 }); }
    if (s.error) { throw Object.assign(new Error(s.error), { status: 409 }); }
    const cur = this.procs.get(id);
    if (isAlive(cur)) { return { started: false, already: true }; }
    await cur?.ended;
    const hosts = listenHosts(s.env);
    for (const p of s.ports) { for (const h of hosts) { if (await canConnect(h, p)) { throw Object.assign(new Error('port ' + p + ' on ' + h + ' is in use' + (Object.values(this.enginePorts).includes(p) ? ' (by fuuz-sim itself)' : '')), { status: 409 }); } } }
    if (this.platform !== 'win32') {
      for (const p of s.ports.filter(x => x < 1024)) {
        const v = await this.bind(p);
        this.bound.set(p, { at: Date.now(), v });
        if (v === 'eacces') { const fix = this.privilegedFix(p, id); throw Object.assign(new Error(s.title + ' cannot listen on port ' + p + ': ' + fix.message), { status: 409, code: 'EACCES', fix }); }
      }
    }
    if (this.closing) { throw Object.assign(new Error('Fuuz Kōjō is stopping'), { status: 409 }); }
    const data = this.dataDir(id);
    fs.mkdirSync(data, { recursive: true });
    trimLog(this.logFile(id));
    if (s.suite?.needs.length) {
      /* the first start from a checkout installs its dependencies and builds the UI: minutes, so in the background */
      const rec = { child: null, preparing: true, exit: null, at: Date.now() };
      this.procs.set(id, rec);
      this.setRemembered(id, true);
      this.prepareSuite(s.suite.root, this.logFile(id)).then(() => { if (rec.cancelled) { return null; } this.procs.delete(id); return this.start(id); }).catch(e => {
        rec.preparing = false; rec.exit = { code: -1, error: e.message, at: new Date().toISOString() };
        try { fs.appendFileSync(this.logFile(id), '[fuuz-sim] ' + e.message + '\n'); } catch { /* no log */ }
        this.log('[hub] ' + id + ': ' + e.message);
      });
      return { started: false, preparing: true, needs: s.suite.needs };
    }
    const out = fs.openSync(this.logFile(id), 'a');
    fs.writeSync(out, '\n--- ' + new Date().toISOString() + ' fuuz-sim starts ' + id + '\n');
    const rec = { child: null, exit: null, at: Date.now() };
    try {
      const child = rec.child = spawn(this.runtime.command, [...this.runtime.args, ...s.cmd], {
        cwd: s.dir, env: { ...process.env, ...(this.enginePorts.dashboard ? { SIM_PORTAL_URL: 'http://localhost:' + this.enginePorts.dashboard + '/' } : {}), ...simEnv(s, data) }, stdio: ['ignore', out, out], windowsHide: true, detached: !WIN
      });
      child.on('exit', (code, signal) => {
        rec.exit = { code, signal, at: new Date().toISOString() };
        rec.ended = endGroup(child.pid, this.stopMs);
        fs.rmSync(this.runFile(id), { force: true });
        this.log('[hub] ' + id + ' exited ' + (signal || code));
      });
      this.procs.set(id, rec);
      if (child.pid) { writeRun(this.runFile(id), child.pid); }
      await once(child, 'spawn'); /* or its error */
    } catch (e) {
      if (!rec.child?.pid) { rec.exit = { code: -1, error: e.message, at: new Date().toISOString() }; }
      this.procs.set(id, rec);
      fs.writeSync(out, '[fuuz-sim] ' + e.message + '\n');
      throw Object.assign(new Error(s.title + ' could not be started: ' + e.message), { status: 500 });
    } finally { fs.closeSync(out); }
    this.setRemembered(id, true);
    this.log('[hub] started ' + id + ' (pid ' + rec.child.pid + ') on http://localhost:' + s.ui);
    return { started: true, pid: rec.child.pid };
  }

  /* the process and its children; it answers when they are gone. forget: it stays off after a restart (not when Kōjō quits, or stops it for an update) */
  async stop(id, { forget = !this.closing } = {}) {
    await this.starting.get(id)?.catch(() => {}); /* a start in progress first, so nothing is left behind */
    if (forget) { this.setRemembered(id, false); }
    const rec = this.procs.get(id);
    if (!isAlive(rec)) { await rec?.ended; return { stopped: false }; }
    /* still preparing: it will not start; npm finishes the suite for the next start */
    if (rec.preparing) { rec.cancelled = true; rec.preparing = false; rec.stopping = true; rec.exit = { code: null, signal: 'cancelled', at: new Date().toISOString() }; return { stopped: true }; }
    const pid = rec.child.pid;
    rec.stopping = true;
    if (WIN) { spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } else { try { process.kill(-pid, 'SIGTERM'); } catch { /* gone */ } }
    const ended = () => !isAlive(rec);
    if (!await within(this.stopMs, ended)) {
      if (!WIN) { try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ } }
      if (!await within(2000, ended)) { rec.stopping = false; throw Object.assign(new Error(id + ' did not stop (pid ' + pid + ')'), { status: 500 }); }
    }
    if (rec.leftover) { rec.ended = endGroup(pid, this.stopMs); fs.rmSync(this.runFile(id), { force: true }); }
    await rec.ended;
    return { stopped: true };
  }

  /* for quitting: no start after this */
  async stopAll() {
    this.closing = true;
    await Promise.all([...new Set([...this.starting.keys(), ...this.procs.keys()])].map(id => this.stop(id).catch(e => this.log('[hub] ' + e.message))));
  }
}

/*
 * <home>/hub.json: the home page's settings. Fuuz tenants are profiles
 *   { tenants: [{ id, name, host, apiUrl, gateway }], activeTenant, simTenants: { simId: tenantId }, packageBase }
 * with each API key in its own user-only file (fuuz.mjs keyStore), never here.
 */
const slug = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'tenant';
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
const httpsUrl = (u, what) => {
  const v = String(u || '').trim().replace(/\/+$/, '');
  if (v && !(/^https:\/\/[^\s/]+/.test(v) && URL.canParse(v))) { throw bad(what + ' must be an address that starts with https://'); }
  return v || null;
};
export function hubSettings(home, { log } = {}) {
  const f = path.join(home, 'hub.json');
  const read = () => readJson(f, log);
  const write = v => writeJson(f, v);
  return {
    get: read,
    tenants() { return this.get().tenants || []; },
    tenant(id) { return this.tenants().find(t => t.id === id) || null; },
    active() { const v = this.get(), ts = v.tenants || []; return ts.find(t => t.id === v.activeTenant) || ts[0] || null; },
    /* a simulator's own tenant, if it has one that still exists */
    assigned(simId) { const a = this.get().simTenants?.[simId]; return a && this.tenant(a) ? a : null; },
    tenantFor(simId) { const a = this.assigned(simId); return a ? this.tenant(a) : this.active(); },
    /* with p.apiKey (or removeApiKey) its key too. All of it is checked before anything is written */
    saveTenant(p) {
      const v = this.get(), ts = [...(v.tenants || [])];
      const host = tenantHost(p.host);
      if (!host) { throw bad('the tenant needs its host, like acme.fuuz.app'); }
      const name = String(p.name || '').trim().slice(0, 80) || host;
      const gateway = String(p.gateway || '').trim().slice(0, 120) || null;
      const apiUrlV = httpsUrl(p.apiUrl, 'the API URL'), key = cleanKey(p.apiKey);
      if (!URL.canParse(apiUrl({ host, apiUrl: apiUrlV }))) { throw bad('the tenant host is a name like acme.fuuz.app'); }
      let t = p.id ? ts.find(x => x.id === p.id) : null;
      if (p.id && !t) { throw bad('no tenant ' + p.id, 404); }
      const was = t && { ...t };
      if (t) { Object.assign(t, { name, host, apiUrl: apiUrlV, gateway }); }
      else {
        let id = slug(name), n = 2;
        while (ts.some(x => x.id === id)) { id = slug(name) + '-' + n++; }
        t = { id, name, host, apiUrl: apiUrlV, gateway };
        ts.push(t);
      }
      /* a key is for the server it was entered for: gone before the tenant gets another address (or a new one its id) */
      const keys = keyStore(home, t.id);
      if (p.removeApiKey || !sameServer(was, t)) { keys.set(''); }
      write({ ...v, tenants: ts, activeTenant: v.activeTenant && ts.some(x => x.id === v.activeTenant) ? v.activeTenant : t.id });
      if (key) { keys.set(key); }
      return t;
    },
    removeTenant(id) {
      const v = this.get(), ts = (v.tenants || []).filter(t => t.id !== id);
      if (ts.length === (v.tenants || []).length) { throw bad('no tenant ' + id, 404); }
      keyStore(home, id).set('');
      const simTenants = Object.fromEntries(Object.entries(v.simTenants || {}).filter(([, t]) => t !== id));
      write({ ...v, tenants: ts, simTenants, activeTenant: v.activeTenant === id ? ts[0]?.id || null : v.activeTenant });
    },
    setActive(id) {
      if (!this.tenant(id)) { throw bad('no tenant ' + id, 404); }
      write({ ...this.get(), activeTenant: id });
    },
    /* ports moved for a simulator ({ "102": 10102 }, applyPortMap); null or {} puts them back */
    simPorts(simId) { return this.get().simPorts?.[simId] || {}; },
    setSimPorts(simId, map) {
      const v = this.get(), all = { ...(v.simPorts || {}) };
      const m = {};
      for (const [a, b] of Object.entries(map || {})) {
        const from = Number(a), to = Number(b);
        if (!Number.isInteger(from) || from < 1 || from > 65535) { throw bad('not a port: ' + a); }
        if (b === null || b === '' || to === from) { continue; }
        if (!Number.isInteger(to) || to < 1 || to > 65535) { throw bad('not a port: ' + b); }
        m[from] = to;
      }
      if (Object.keys(m).length) { all[simId] = m; } else { delete all[simId]; }
      write({ ...v, simPorts: all });
      return m;
    },
    /* tenantId null: the simulator follows the active tenant */
    assignSim(simId, tenantId) {
      if (tenantId && !this.tenant(tenantId)) { throw bad('no tenant ' + tenantId, 404); }
      const v = this.get(), simTenants = { ...(v.simTenants || {}) };
      if (tenantId) { simTenants[simId] = tenantId; } else { delete simTenants[simId]; }
      write({ ...v, simTenants });
    },
    /* the setup wizard's progress: { step, sim, tenant, done: { stepId: ISO time } } */
    setup(patch = null) {
      const v = this.get(), cur = v.setup || { step: 0, sim: null, done: {} };
      if (!patch) { return cur; }
      const next = { ...cur, done: { ...cur.done } };
      if ('step' in patch) { next.step = Math.max(0, Math.min(20, Number(patch.step) || 0)); }
      if ('sim' in patch) { next.sim = patch.sim ? String(patch.sim).slice(0, 100) : null; }
      for (const [k, on] of Object.entries(patch.done || {})) {
        if (!/^[a-z]{2,20}$/.test(k)) { throw bad('no such step ' + k); }
        if (on) { next.done[k] = next.done[k] || new Date().toISOString(); } else { delete next.done[k]; }
      }
      if (patch.reset) { Object.assign(next, { step: 0, done: {} }); }
      write({ ...v, setup: next });
      return next;
    },
    set(patch) {
      const v = this.get();
      if ('packageBase' in patch) {
        const u = String(patch.packageBase || '').trim();
        if (u && !/^https:\/\/[^\s]+$/.test(u)) { throw bad('the package URL base must start with https://'); }
        v.packageBase = u || null;
      }
      if ('releaseSource' in patch) {
        const v2 = String(patch.releaseSource || '').trim();
        if (v2) { releaseSource(v2); }
        v.releaseSource = v2 || null;
      }
      if ('tailscaleName' in patch) {
        const name = tailscaleName(patch.tailscaleName);
        if (name === null) { throw bad('the Tailscale name must be this computer\'s full one, like my-computer.tail1234.ts.net'); }
        v.tailscaleName = name || null;
      }
      if ('suiteDir' in patch) {
        const d = String(patch.suiteDir || '').trim();
        if (d && !suiteRoot(d)) { throw bad('no Factory Simulation Suite in ' + d + ': give a fuuz-plant-sim checkout (with sims/apps) or its sims folder'); }
        v.suiteDir = d || null;
      }
      return write(v);
    }
  };
}

async function readBody(req) {
  const chunks = [];
  let n = 0;
  for await (const c of req) { n += c.length; if (n > 1e5) { throw bad('the request is too large', 413); } chunks.push(Buffer.from(c)); }
  let body;
  try { body = n ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; } catch { throw bad('the request is not JSON'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) { throw bad('the request must be a JSON object'); }
  return body;
}

/* local.mjs lets only this computer in; changes here must also come from the dashboard's own page, not another local one */
function ownPage(req) {
  if (!localHost(req)) { return false; }
  const origin = req.headers.origin;
  try { return !origin || new URL(origin).host === req.headers.host; } catch { return false; }
}

/* what a page opened over Tailscale may change: start and stop simulators and scenarios. Not the settings, tenants, cloud keys or
   what is installed: those decide which code runs here and where data goes. */
const REMOTE_POST = [/^sims\/[^/]+\/(start|stop)$/, /^scenarios\/[^/]+\/(run|stop)$/, /^scenario-runs\/[^/]+\/stop$/];

/*
 * /api/hub/*: info (the engine and settings), sims (with Fuuz links), fuuz (package state from the
 * tenant, ?refresh=1), sims/<id>/start|stop, settings (POST; apiKey is stored, never returned),
 * mcp (how to connect an AI assistant), quit
 */
export function hubApi({ manager, settings, release = null, cloud = null, tenant, urls = null, setup = null, scenarios = null, engine, quit, version, appName, mcp = () => null, about = () => ({}), logs = () => [] }) {
  const send = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
  const keys = id => (tenant ? tenant.keys(id) : keyStore('', id));
  const publicTenant = (t, active) => ({ id: t.id, name: t.name, host: t.host, gateway: t.gateway || null, apiUrl: t.apiUrl || null, apiUrlInUse: apiUrl(t),
    hasApiKey: tenant ? keys(t.id).has() : false, packageManagementUrl: packageManagementUrl(t.host), active: t.id === active?.id });
  const publicSettings = () => {
    const v = settings.get(), active = settings.active();
    return { packageBase: v.packageBase || null, packageBaseDefault: DEFAULT_PACKAGE_BASE, suiteDir: v.suiteDir || null, suiteRoot: v.suiteDir ? suiteRoot(v.suiteDir) : null,
      tailscaleName: v.tailscaleName || null, releaseSource: v.releaseSource || null, releaseSourceDefault: defaultReleaseSource(version), activeTenant: active?.id || null, tenants: settings.tenants().map(t => publicTenant(t, active)) };
  };
  const summary = st => st && { connected: st.connected, reason: st.reason || null, error: st.error || null, at: st.at || null };
  const packageNames = () => manager.sims().map(s => s.fuuz?.package).filter(Boolean);
  /* the tenants in play, read (cached) */
  const statusesFor = async (ids, refresh = false) => {
    const names = packageNames();
    return new Map(await Promise.all([...new Set(ids.filter(Boolean))].map(async id => [id, tenant ? await tenant.get(settings.tenant(id), names, { refresh }) : { connected: false, reason: 'off', packages: {} }])));
  };
  return async (req, res, pathname) => {
    const url = new URL(req.url, 'http://x');
    const parts = pathname.split('/').filter(Boolean).slice(2);
    const remote = fromTailscale(req, settings.get().tailscaleName) ? settings.get().tailscaleName : null;
    const pageBase = remote ? 'https://' + remote : 'http://localhost';
    if (remote && req.method !== 'GET' && !REMOTE_POST.some(rx => rx.test(parts.join('/')))) { return send(res, 403, { error: 'over Tailscale you can open, start and stop simulators; do this on the computer ' + appName + ' runs on' }); }
    if (!remote && (!localHost(req) || (req.method !== 'GET' && !ownPage(req)))) { return send(res, 403, { error: 'changes are only accepted from this computer\'s own page (http://localhost)' }); }
    try {
      if (parts[0] === 'info' && req.method === 'GET') { return send(res, 200, { app: 'fuuz-sim', name: appName, version, engine: engine(), settings: publicSettings(), setup: settings.setup(), simsDirs: manager.roots, about: about() }); }
      if (parts[0] === 'log' && req.method === 'GET') { return send(res, 200, { lines: logs() }); }
      if (parts[0] === 'sims' && parts.length === 3 && parts[2] === 'log' && req.method === 'GET') {
        const id = decodeURIComponent(parts[1]);
        if (!manager.sims().some(s => s.id === id)) { return send(res, 404, { error: 'no simulator ' + id }); }
        return send(res, 200, { file: manager.logFile(id), text: manager.tail(id, 30000) });
      }
      if (parts[0] === 'sims' && parts.length === 1 && req.method === 'GET') {
        const override = url.searchParams.get('tenant');
        if (override && !settings.tenant(override)) { return send(res, 404, { error: 'no tenant ' + override }); }
        const ids = [override, settings.active()?.id, ...manager.sims().map(s => settings.tenantFor(s.id)?.id)];
        const statuses = await statusesFor(ids, url.searchParams.has('refresh'));
        return send(res, 200, { sims: await manager.list({ hub: settings, statuses, urls, override, pageBase }), simsDirs: manager.roots, activeTenant: settings.active()?.id || null,
          tenants: Object.fromEntries([...statuses].map(([id, st]) => [id, summary(st)])) });
      }
      if (parts[0] === 'tenants' && parts.length === 1 && req.method === 'GET') {
        if (url.searchParams.has('refresh')) { urls?.clear(); }
        const statuses = await statusesFor(settings.tenants().map(t => t.id), url.searchParams.has('refresh'));
        const active = settings.active();
        return send(res, 200, { activeTenant: active?.id || null, tenants: settings.tenants().map(t => ({ ...publicTenant(t, active), status: summary(statuses.get(t.id)),
          simulators: manager.sims().filter(s => settings.tenantFor(s.id)?.id === t.id).map(s => s.id) })) });
      }
      if (parts[0] === 'fuuz' && req.method === 'GET') {
        if (url.searchParams.has('refresh')) { urls?.clear(); }
        const id = url.searchParams.get('tenant') || settings.active()?.id;
        const st = (await statusesFor([id], url.searchParams.has('refresh'))).get(id) || { connected: false, reason: 'no tenant' };
        return send(res, 200, { tenant: id || null, ...summary(st), api: st.api || null, packages: Object.keys(st.packages || {}).length });
      }
      if (parts[0] === 'mcp' && req.method === 'GET') { return send(res, 200, mcp()); }
      /* the Scenarios page (scenarios.mjs scenarioApi) */
      if (scenarios && (parts[0] === 'scenarios' || parts[0] === 'scenario-runs')) { const done = await scenarios(req, res, parts, url, send, readBody); if (done !== undefined || res.writableEnded) { return done; } }
      /* the cloud tunnel (cloud.mjs): exposures, keys, the tunnel, the request log */
      if (parts[0] === 'cloud') { return cloud ? send(res, 200, await cloud.hub(req, parts.slice(1), url, readBody)) : send(res, 404, { error: 'off' }); }
      /* the setup wizard: its progress, this computer's gateway checks, the compose file, a simulator's Fuuz status */
      if (parts[0] === 'setup' && parts.length === 1 && req.method === 'GET') {
        return send(res, 200, { state: settings.setup(), gateway: setup ? await setup.check({ refresh: url.searchParams.has('refresh') }) : null, ...(setup?.info || {}) });
      }
      if (parts[0] === 'setup' && parts.length === 1 && req.method === 'POST') { return send(res, 200, { state: settings.setup(await readBody(req)) }); }
      if (parts[0] === 'gateway' && parts[1] === 'docker-compose.yml' && req.method === 'GET') {
        if (!setup?.compose) { return send(res, 404, { error: 'not bundled' }); }
        res.writeHead(200, { 'content-type': 'text/yaml; charset=utf-8', 'content-disposition': 'attachment; filename="docker-compose.yml"', 'cache-control': 'no-store' });
        return res.end(setup.compose);
      }
      if (parts[0] === 'broker' && parts[1] === BROKER.file && req.method === 'GET') {
        if (!setup?.brokerCompose) { return send(res, 404, { error: 'not bundled' }); }
        res.writeHead(200, { 'content-type': 'text/yaml; charset=utf-8', 'content-disposition': 'attachment; filename="' + BROKER.file + '"', 'cache-control': 'no-store' });
        return res.end(setup.brokerCompose);
      }
      if (parts[0] === 'sims' && parts.length === 3 && parts[2] === 'fuuz-status' && req.method === 'GET') {
        const sim = manager.sims().find(x => x.id === decodeURIComponent(parts[1]));
        if (!sim) { return send(res, 404, { error: 'no simulator ' + decodeURIComponent(parts[1]) }); }
        return send(res, 200, setup ? await setup.simStatus(sim) : { answered: false, error: 'off' });
      }
      if (parts[0] === 'sims' && parts.length === 3 && req.method === 'POST' && (parts[2] === 'start' || parts[2] === 'stop')) {
        return send(res, 200, await manager[parts[2]](decodeURIComponent(parts[1])));
      }
      /* the release: release (the listing with what is installed, ?refresh=1), release/<id>/install (install or update), sims/<id>/remove */
      if (parts[0] === 'release' && parts.length === 1 && req.method === 'GET') {
        if (!release) { return send(res, 404, { error: 'off' }); }
        return send(res, 200, await release.available({ refresh: url.searchParams.has('refresh') }));
      }
      if (parts[0] === 'release' && parts.length === 3 && parts[2] === 'install' && req.method === 'POST') {
        const job = release.install(decodeURIComponent(parts[1]));
        return send(res, 202, { ...job, done: undefined });
      }
      if (parts[0] === 'sims' && parts.length === 3 && parts[2] === 'remove' && req.method === 'POST') {
        const body = await readBody(req);
        return send(res, 200, await release.remove(decodeURIComponent(parts[1]), { data: body.data === true }));
      }
      /* move a simulator's ports: { map: { "102": 10102 } }, { map: null } puts them back */
      if (parts[0] === 'sims' && parts.length === 3 && req.method === 'POST' && parts[2] === 'ports') {
        const id = decodeURIComponent(parts[1]), body = await readBody(req);
        const raw = findSims(manager.roots, manager.suites()).find(s => s.id === id);
        if (!raw) { return send(res, 404, { error: 'no simulator ' + id }); }
        if (manager.procs.has(id) && isAlive(manager.procs.get(id))) { return send(res, 409, { error: 'stop ' + raw.title + ' first: its ports change on the next start' }); }
        const bad2 = Object.keys(body.map || {}).filter(p => !(raw.ports || []).includes(Number(p)));
        if (bad2.length) { return send(res, 400, { error: raw.title + ' does not use port ' + bad2.join(', ') }); }
        const map = settings.setSimPorts(id, body.map || null);
        const moved = applyPortMap(raw, map);
        return send(res, 200, { simulator: id, map, ports: moved.ports, env: Object.fromEntries(Object.entries(moved.env || {}).filter(([k]) => /PORT$/.test(k))) });
      }
      if (parts[0] === 'sims' && parts.length === 3 && req.method === 'POST' && parts[2] === 'tenant') {
        const id = decodeURIComponent(parts[1]), body = await readBody(req);
        if (!manager.sims().some(s => s.id === id)) { return send(res, 404, { error: 'no simulator ' + id }); }
        settings.assignSim(id, body.tenant || null);
        return send(res, 200, { simulator: id, tenant: settings.tenantFor(id)?.id || null, assigned: settings.assigned(id) });
      }
      /* tenants: POST (add, or edit with id; apiKey stored, never returned), tenants/<id>/activate, tenants/<id>/delete */
      if (parts[0] === 'tenants' && req.method === 'POST') {
        if (parts.length === 1) {
          const body = await readBody(req);
          const had = !!body.id && keys(body.id).has();
          const t = settings.saveTenant(body);
          tenant?.invalidate(t.id); urls?.clear();
          return send(res, 200, { ...publicSettings(), saved: t.id, keyRemoved: had && !keys(t.id).has() });
        }
        const id = decodeURIComponent(parts[1]);
        if (parts[2] === 'activate') { settings.setActive(id); return send(res, 200, publicSettings()); }
        if (parts[2] === 'delete') { settings.removeTenant(id); tenant?.invalidate(id); return send(res, 200, publicSettings()); }
      }
      if (parts[0] === 'settings' && req.method === 'POST') {
        settings.set(await readBody(req));
        urls?.clear(); release?.invalidate();
        return send(res, 200, publicSettings());
      }
      if (parts[0] === 'quit' && req.method === 'POST') { send(res, 200, { quitting: true }); setTimeout(quit, 100); return; }
      return send(res, 404, { error: 'no such hub call' });
    } catch (e) { return send(res, e.status || 500, { error: e.message, ...(e.details ? { details: e.details } : {}), ...(e.needs ? { needs: e.needs } : {}), ...(e.fix ? { fix: e.fix } : {}) }); }
  };
}
