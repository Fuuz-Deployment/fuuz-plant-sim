#!/usr/bin/env node
// The launch panel's hands: starts and stops simulators of the root compose (sims/docker-compose.yml) on this
// Docker host. Runs on the host, next to Docker, not in a container: compose resolves the brokers' relative bind
// mounts and the build contexts against this checkout, which a container would see under another path.
//
//   node sims/portal/launcher.mjs          listens on 127.0.0.1:8098 (LAUNCHER_HOST, LAUNCHER_PORT); on Windows with
//                                          Docker Engine in WSL also on the WSL switch address (host.mjs)
//
// The portal's Caddy forwards /launcher/* here (gen.mjs). Writes need the token in the x-launcher-token header:
// LAUNCHER_TOKEN, or the one generated into portal/.launcher-token on first run (gitignored, printed at start).
// Only services named in the catalog (catalog.mjs) can be started or stopped, with execFile (no shell).
//
//   GET  /status                       { project, tokenRequired, containers: [{ service, state, status, health }], jobs }
//   POST /up | /stop | /restart        { services: [name] } -> 202 { job }   (one job runs at a time; the rest queue)
//   GET  /jobs/:id                     { id, op, services, state: queued|running|ok|failed, log, startedAt, endedAt }
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { catalog as readCatalog } from './catalog.mjs';
import { wslHostAddress } from './host.mjs';

const SIMS = fileURLToPath(new URL('..', import.meta.url));
const COMPOSE = fileURLToPath(new URL('../docker-compose.yml', import.meta.url));
const PROJECT = process.env.LAUNCHER_PROJECT || 'plant-sims';
const PORT = +(process.env.LAUNCHER_PORT || 8098);
const DOCKER = process.env.LAUNCHER_DOCKER || 'docker';
const TOKEN_FILE = fileURLToPath(new URL('.launcher-token', import.meta.url));

export function loadToken(env = process.env, file = TOKEN_FILE) {
  if (env.LAUNCHER_TOKEN) { return env.LAUNCHER_TOKEN; }
  try { return fs.readFileSync(file, 'utf8').trim(); } catch { /* first run */ }
  const t = crypto.randomBytes(12).toString('base64url');
  fs.writeFileSync(file, t + '\n', { mode: 0o600 });
  return t;
}

/* hashed first, so timingSafeEqual always gets equal-length inputs (a raw compare threw on a non-ASCII header) */
const digest = v => crypto.createHash('sha256').update(String(v)).digest();
const sameToken = (a, b) => typeof a === 'string' && typeof b === 'string' && crypto.timingSafeEqual(digest(a), digest(b));

/* docker ps -a, as { service: { state, status, health, project } } (the plant-sims project wins over others) */
function containers(docker = DOCKER) {
  return new Promise(resolve => {
    execFile(docker, ['ps', '-a', '--filter', 'label=com.docker.compose.service', '--format', '{{json .}}'], { timeout: 8000 }, (err, out) => {
      if (err) { resolve({ error: err.code === 'ENOENT' ? 'docker not found' : (err.message.split('\n')[0]) }); return; }
      const byService = {};
      for (const line of out.trim().split('\n').filter(Boolean)) {
        let c; try { c = JSON.parse(line); } catch { continue; }
        const label = k => (c.Labels.split(',').find(s => s.startsWith(k + '=')) || '').slice(k.length + 1);
        const service = label('com.docker.compose.service'), project = label('com.docker.compose.project');
        const health = (c.Status.match(/\((healthy|unhealthy|health: starting)\)/) || [])[1] || null;
        const prev = byService[service];
        if (prev && prev.project === PROJECT && project !== PROJECT) { continue; }
        byService[service] = { service, project, state: c.State, status: c.Status, health, name: c.Names };
      }
      resolve({ containers: byService });
    });
  });
}

export function createLauncher({ token, simsDir = SIMS, compose = COMPOSE, docker = DOCKER, project = PROJECT, run } = {}) {
  const known = () => new Set(readCatalog(simsDir).map(c => c.service));
  const jobs = [];
  let busy = false;

  /* run(args, onLine) -> exit code; replaceable in tests */
  const runDocker = run || ((args, onLine) => new Promise(resolve => {
    const p = spawn(docker, args, { cwd: simsDir });
    const feed = b => String(b).split(/\r?\n/).filter(Boolean).forEach(onLine);
    p.stdout.on('data', feed); p.stderr.on('data', feed);
    p.on('error', e => { onLine(String(e.message)); resolve(127); });
    p.on('close', code => resolve(code ?? 1));
  }));

  const pump = async () => {
    if (busy) { return; }
    const job = jobs.find(j => j.state === 'queued');
    if (!job) { return; }
    busy = true;
    job.state = 'running'; job.startedAt = new Date().toISOString();
    const args = ['compose', '-p', project, '-f', compose];
    if (job.services.includes('template')) { args.push('--profile', 'template'); }
    if (job.op === 'up') { args.push('up', '-d', ...job.services); } else { args.push(job.op, ...job.services); }
    job.command = 'docker ' + args.join(' ');
    const code = await runDocker(args, line => { job.log.push(line); if (job.log.length > 300) { job.log.shift(); } });
    job.state = code === 0 ? 'ok' : 'failed'; job.exitCode = code; job.endedAt = new Date().toISOString();
    busy = false;
    while (jobs.length > 50) { jobs.shift(); }
    pump();
  };

  const send = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
  const view = j => ({ id: j.id, op: j.op, services: j.services, state: j.state, exitCode: j.exitCode, command: j.command, log: j.log.slice(-40), queuedAt: j.queuedAt, startedAt: j.startedAt, endedAt: j.endedAt });

  const handle = async (req, res) => {
    let url;
    try { url = new URL(req.url, 'http://x'); } catch { return send(res, 400, { error: 'bad request' }); }
    const p = url.pathname.replace(/^\/launcher/, '') || '/';
    if (req.method === 'GET' && p === '/status') {
      const c = await containers(docker);
      return send(res, 200, { project, tokenRequired: true, docker: c.error ? { ok: false, error: c.error } : { ok: true }, containers: c.containers || {}, jobs: jobs.slice(-10).map(view) });
    }
    const jm = p.match(/^\/jobs\/([\w-]+)$/);
    if (req.method === 'GET' && jm) { const j = jobs.find(x => x.id === jm[1]); return j ? send(res, 200, view(j)) : send(res, 404, { error: 'no job' }); }
    const om = p.match(/^\/(up|stop|restart)$/);
    if (req.method === 'POST' && om) {
      /* JSON only: a cross-site page can post text/plain without a preflight, but not application/json */
      if (!(req.headers['content-type'] || '').startsWith('application/json')) { return send(res, 415, { error: 'JSON only' }); }
      if (!sameToken(req.headers['x-launcher-token'], token)) { return send(res, 401, { error: 'launcher token missing or wrong' }); }
      let body = '';
      for await (const c of req) { body += c; if (body.length > 1e5) { return send(res, 413, { error: 'too large' }); } }
      let services;
      try { services = JSON.parse(body || '{}').services; } catch { return send(res, 400, { error: 'bad JSON' }); }
      const allowed = known();
      if (!Array.isArray(services) || !services.length || services.some(s => typeof s !== 'string' || !allowed.has(s))) {
        return send(res, 400, { error: 'services must name catalog services', unknown: (Array.isArray(services) ? services : []).filter(s => !allowed.has(s)) });
      }
      const job = { id: crypto.randomUUID().slice(0, 8), op: om[1], services: [...new Set(services)], state: 'queued', log: [], queuedAt: new Date().toISOString() };
      jobs.push(job);
      pump();
      return send(res, 202, { job: view(job) });
    }
    return send(res, 404, { error: 'not found' });
  };
  /* no request may end the launcher: an unexpected error answers 500 */
  const server = http.createServer((req, res) => {
    handle(req, res).catch(e => { try { if (!res.headersSent) { send(res, 500, { error: e?.message || 'internal error' }); } else { res.destroy(); } } catch { res.destroy(); } });
  });
  return { server, jobs };
}

/* LAUNCHER_HOST, or 127.0.0.1 plus, on Windows with Docker Engine in WSL, the Windows end of the WSL switch: that is where
   the portal's container reaches this host (host.mjs), and it is not reachable from the LAN */
export function listenHosts(env = process.env, wsl = wslHostAddress) {
  if (env.LAUNCHER_HOST) { return [env.LAUNCHER_HOST]; }
  const w = wsl();
  return w ? ['127.0.0.1', w] : ['127.0.0.1'];
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  const token = loadToken();
  const { server } = createLauncher({ token });
  const [first, ...more] = listenHosts();
  server.listen(PORT, first, () => {
    for (const h of more) { http.createServer(server.listeners('request')[0]).listen(PORT, h); }
    console.log(`launcher on ${[first, ...more].map(h => `http://${h}:${PORT}`).join(', ')} for compose project ${PROJECT} (${COMPOSE})`);
    console.log(`token: ${token}   (paste it into the panel once; ${process.env.LAUNCHER_TOKEN ? 'from LAUNCHER_TOKEN' : 'saved in portal/.launcher-token'})`);
  });
}
