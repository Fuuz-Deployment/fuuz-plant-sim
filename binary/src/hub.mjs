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

/* the environment fuuz-sim starts it with */
export function simEnv(sim, dataDir) {
  const f = sim.fuuz || {};
  const fuuz = Object.fromEntries(Object.entries({
    FUUZ_PACKAGE_NAME: f.package, FUUZ_PACKAGE_VERSION: f.packageVersion, FUUZ_DASHBOARD_ROUTE: f.dashboardRoute, FUUZ_ROLE: f.role, FUUZ_DEVICES: (f.devices || []).join(',') || undefined
  }).filter(([, v]) => v));
  return { ...fuuz, ...(sim.env || {}), UI_PORT: String(sim.ui), STATE_FILE: path.join(dataDir, 'config.json') };
}

function readSim(dir) {
  const file = path.join(dir, 'install', 'sim.json');
  if (!fs.existsSync(file)) { return null; }
  const base = { dir, mtime: fs.statSync(file).mtimeMs };
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!j.id || !j.ui) { return { ...base, id: path.basename(dir), title: path.basename(dir), error: 'install/sim.json has no id or ui' }; }
    const sim = { ...base, id: j.id, title: j.title || j.id, short: j.short || null, ui: j.ui, ports: j.ports || [j.ui], env: j.env || {}, needs: j.needs || [], bundles: j.bundles || [], fuuz: j.fuuz || null, open: j.open || null };
    try {
      sim.cmd = startCommand(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')));
      if (!fs.existsSync(path.join(dir, 'node_modules'))) { sim.error = 'not installed: no node_modules (run npm ci in ' + dir + ')'; }
    } catch (e) { sim.error = e.code === 'ENOENT' ? 'no package.json' : e.message; }
    return sim;
  } catch (e) { return { ...base, id: path.basename(dir), title: path.basename(dir), error: 'install/sim.json: ' + e.message }; }
}

/* a folder, or a link or junction to one */
const isDir = p => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

/* every simulator under these folders; one per id (the newest when a folder holds two copies) */
export function findSims(roots) {
  const byId = new Map();
  for (const root of roots) {
    if (!root || !fs.existsSync(root)) { continue; }
    const one = readSim(root);
    const found = one ? [one] : fs.readdirSync(root).filter(n => isDir(path.join(root, n))).map(n => readSim(path.join(root, n))).filter(Boolean);
    for (const s of found) { const had = byId.get(s.id); if (!had || (had.error && !s.error) || (!!had.error === !!s.error && s.mtime > had.mtime)) { byId.set(s.id, s); } }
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

const canConnect = (host, port, ms = 500) => new Promise(res => {
  const s = net.connect({ host, port });
  const done = v => { clearTimeout(t); s.destroy(); res(v); };
  const t = setTimeout(() => done(false), ms);
  s.once('connect', () => done(true)); s.once('error', () => done(false));
});

/* a process fuuz-sim started that has not ended (a signal ends it without an exit code) */
const isAlive = rec => !!rec && !rec.exit && rec.child.exitCode === null && rec.child.signalCode === null;

export class SimManager {
  /* runtime = how to run a Node script: { command, args } (args come before the script) */
  constructor({ home, roots, runtime, enginePorts = {}, log = () => {} }) {
    Object.assign(this, { home, roots, runtime, enginePorts, log });
    this.procs = new Map();
  }

  sims() { return findSims(this.roots); }

  async list() {
    const sims = this.sims();
    const clashes = portClashes(sims, this.enginePorts);
    return Promise.all(sims.map(async s => {
      const p = this.procs.get(s.id);
      const up = await canConnect('127.0.0.1', s.ui);
      const alive = isAlive(p);
      const state = alive ? (up ? 'running' : 'starting') : up ? 'running-elsewhere' : p?.exit && p.exit.code && !p.stopping ? 'failed' : 'stopped';
      return {
        id: s.id, title: s.title, short: s.short, ui: s.ui, ports: s.ports, dir: s.dir, bundles: s.bundles, needs: s.needs,
        uiUrl: 'http://localhost:' + s.ui, dashboardRoute: s.fuuz?.dashboardRoute || null, fuuzPackage: s.fuuz?.package ? s.fuuz.package + '@' + s.fuuz.packageVersion : null,
        state, managed: !!alive, canStart: !s.error && !alive && !up, error: s.error || null, clashes: clashes[s.id] || [],
        log: p ? this.logFile(s.id) : null, lastExit: p?.exit || null, ...(state === 'failed' ? { logTail: this.tail(s.id) } : {})
      };
    }));
  }

  dataDir(id) { return path.join(this.home, 'sim-data', id); }
  logFile(id) { return path.join(this.dataDir(id), 'sim.log'); }
  tail(id, n = 2000) { try { const b = fs.readFileSync(this.logFile(id), 'utf8'); return b.slice(-n); } catch { return ''; } }

  async start(id) {
    const s = this.sims().find(x => x.id === id);
    if (!s) { throw Object.assign(new Error('no simulator ' + id), { status: 404 }); }
    if (s.error) { throw Object.assign(new Error(s.error), { status: 409 }); }
    const cur = this.procs.get(id);
    if (isAlive(cur)) { return { started: false, already: true }; }
    const hosts = listenHosts(s.env);
    for (const p of s.ports) { for (const h of hosts) { if (await canConnect(h, p)) { throw Object.assign(new Error('port ' + p + ' on ' + h + ' is in use' + (Object.values(this.enginePorts).includes(p) ? ' (by fuuz-sim itself)' : '')), { status: 409 }); } } }
    const data = this.dataDir(id);
    fs.mkdirSync(data, { recursive: true });
    const out = fs.openSync(this.logFile(id), 'a');
    fs.writeSync(out, '\n--- ' + new Date().toISOString() + ' fuuz-sim starts ' + id + '\n');
    const child = spawn(this.runtime.command, [...this.runtime.args, ...s.cmd], {
      cwd: s.dir, env: { ...process.env, ...simEnv(s, data) }, stdio: ['ignore', out, out], windowsHide: true, detached: !WIN
    });
    fs.closeSync(out);
    const rec = { child, exit: null, at: Date.now() };
    child.on('exit', (code, signal) => { rec.exit = { code, signal, at: new Date().toISOString() }; this.log('[hub] ' + id + ' exited ' + (signal || code)); });
    child.on('error', e => { rec.exit = { code: -1, error: e.message }; });
    this.procs.set(id, rec);
    this.log('[hub] started ' + id + ' (pid ' + child.pid + ') on http://localhost:' + s.ui);
    return { started: true, pid: child.pid };
  }

  /* the process and its children */
  async stop(id) {
    const rec = this.procs.get(id);
    if (!isAlive(rec)) { return { stopped: false }; }
    const pid = rec.child.pid;
    rec.stopping = true;
    if (WIN) { spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } else { try { process.kill(-pid, 'SIGTERM'); } catch { /* gone */ } }
    for (let i = 0; i < 50 && isAlive(rec); i++) { await new Promise(r => setTimeout(r, 100)); }
    if (isAlive(rec) && !WIN) { try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ } }
    return { stopped: true };
  }

  async stopAll() { await Promise.all([...this.procs.keys()].map(id => this.stop(id))); }
}

/* <home>/hub.json: the dashboard's settings (the Fuuz app URL its dashboard links use) */
export function hubSettings(home) {
  const f = path.join(home, 'hub.json');
  return {
    get() { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return {}; } },
    set(patch) {
      const next = { ...this.get() };
      if ('fuuzUrl' in patch) {
        const u = String(patch.fuuzUrl || '').trim().replace(/\/+$/, '');
        if (u && !/^https?:\/\/[^\s/]+/.test(u)) { throw Object.assign(new Error('the Fuuz app URL must start with https://'), { status: 400 }); }
        next.fuuzUrl = u || null;
      }
      fs.mkdirSync(home, { recursive: true });
      fs.writeFileSync(f, JSON.stringify(next, null, 2));
      return next;
    }
  };
}

const readBody = req => new Promise((resolve, reject) => { let b = ''; req.on('data', d => { b += d; if (b.length > 1e5) { reject(new Error('too big')); } }); req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(e); } }); });

/* /api/hub/*: info (the engine), sims, sims/<id>/start|stop, settings, quit */
export function hubApi({ manager, settings, engine, quit, version }) {
  const send = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
  return async (req, res, pathname) => {
    const parts = pathname.split('/').filter(Boolean).slice(2);
    /* the page and this API share an origin; refuse writes a page elsewhere could send */
    if (req.method !== 'GET') {
      const origin = req.headers.origin;
      if (origin && new URL(origin).host !== req.headers.host) { return send(res, 403, { error: 'cross-origin request' }); }
    }
    try {
      if (parts[0] === 'info' && req.method === 'GET') { return send(res, 200, { app: 'fuuz-sim', version, engine: engine(), settings: settings.get(), simsDirs: manager.roots }); }
      if (parts[0] === 'sims' && parts.length === 1 && req.method === 'GET') { return send(res, 200, { sims: await manager.list(), simsDirs: manager.roots }); }
      if (parts[0] === 'sims' && parts.length === 3 && req.method === 'POST' && (parts[2] === 'start' || parts[2] === 'stop')) {
        return send(res, 200, await manager[parts[2]](decodeURIComponent(parts[1])));
      }
      if (parts[0] === 'settings' && req.method === 'POST') { return send(res, 200, settings.set(await readBody(req))); }
      if (parts[0] === 'quit' && req.method === 'POST') { send(res, 200, { quitting: true }); setTimeout(quit, 100); return; }
      return send(res, 404, { error: 'no such hub call' });
    } catch (e) { return send(res, e.status || 500, { error: e.message }); }
  };
}
