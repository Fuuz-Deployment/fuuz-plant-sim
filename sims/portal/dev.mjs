#!/usr/bin/env node
// The launch panel without Docker or Caddy, for working on site/index.html or running natively started sims.
//
//   node sims/portal/dev.mjs            http://localhost:8097  (DEV_PORT)
//
// Does what the portal's Caddy does: serves site/, forwards /probe/<port>/* to localhost:<port>, and /launcher/*
// to LAUNCHER_URL (a running launcher.mjs). services.json is built on each request from the catalog, by probing
// each UI port on localhost, so a sim started with `UI_PORT=7045 node .sims/omron-nx/src/main.mjs` shows up.
// Without LAUNCHER_URL a mock launcher answers: it reports what answers as running and accepts any job.
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { catalog as readCatalog } from './catalog.mjs';
import { brokers, MQTTX_PORT } from './mqtt.mjs';

const SITE = fileURLToPath(new URL('site/', import.meta.url));
const SIMS = fileURLToPath(new URL('..', import.meta.url));
const PORT = +(process.env.DEV_PORT || 8097);
const LAUNCHER = process.env.LAUNCHER_URL || null;
const MIME = { '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png' };

const up = async port => { try { const r = await fetch(`http://127.0.0.1:${port}/api/meta`, { signal: AbortSignal.timeout(800) }); return r.ok ? (await r.json()).app : null; } catch { return null; } };

async function servicesJson() {
  const catalog = readCatalog(SIMS);
  const services = [];
  await Promise.all(catalog.filter(c => c.uiPort).map(async c => {
    const app = await up(c.uiPort);
    if (!app) { return; }
    services.push({ id: 'dev-' + c.service, service: c.service, project: 'dev', group: app.protocol || 'Other', family: c.family, catalog: c.service,
      title: (app.title || c.title).replace(/ simulator$/i, ''), protocol: app.protocol, version: app.version, metaPort: c.uiPort,
      links: [{ port: c.uiPort, role: 'Simulator UI', primary: true }] });
  }));
  return { generated: new Date().toISOString(), services, catalog, mqtt: { port: MQTTX_PORT, brokers: brokers() } };
}

/* the mock launcher: running = answering on its UI port; jobs succeed after a moment and change nothing */
const mock = { jobs: [], stopped: new Set() };
async function mockLauncher(req, res, p) {
  const json = (code, o) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (p === '/status') {
    const catalog = readCatalog(SIMS);
    const containers = {};
    await Promise.all(catalog.map(async c => {
      const ok = c.uiPort ? await up(c.uiPort) : null;
      if (ok) { containers[c.service] = { service: c.service, project: 'dev', state: 'running', status: 'Up (native)', health: null }; }
    }));
    return json(200, { project: 'dev', tokenRequired: true, mock: true, docker: { ok: true }, containers, jobs: mock.jobs.slice(-10) });
  }
  const m = p.match(/^\/(up|stop|restart)$/);
  if (req.method === 'POST' && m) {
    let body = ''; for await (const c of req) { body += c; }
    if (!req.headers['x-launcher-token']) { return json(401, { error: 'launcher token missing or wrong' }); }
    const { services = [] } = JSON.parse(body || '{}');
    const job = { id: Math.random().toString(36).slice(2, 10), op: m[1], services, state: 'running', log: [`(mock) docker compose -p plant-sims ${m[1]} ${services.join(' ')}`], startedAt: new Date().toISOString() };
    mock.jobs.push(job);
    setTimeout(() => { job.state = 'ok'; job.exitCode = 0; job.endedAt = new Date().toISOString(); job.log.push('(mock) done'); }, 1500);
    return json(202, { job });
  }
  const jm = p.match(/^\/jobs\/(\w+)$/);
  if (jm) { const j = mock.jobs.find(x => x.id === jm[1]); return j ? json(200, j) : json(404, { error: 'no job' }); }
  return json(404, { error: 'not found' });
}

/* the Host header is passed through, as Caddy does, so the sims see the panel's page as their own host (api.mjs) */
function proxy(req, res, target) {
  const u = new URL(target);
  const p = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method: req.method, headers: req.headers }, r => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
  p.on('error', () => { if (!res.headersSent) { res.writeHead(502, { 'content-type': 'application/json' }); } res.end('{"error":"upstream not answering"}'); });
  req.pipe(p);
}

http.createServer(async (req, res) => {
  let url; try { url = new URL(req.url, 'http://x'); } catch { res.writeHead(400); return res.end(); }
  const pr = url.pathname.match(/^\/probe\/(\d+)(\/.*)$/);
  if (pr) { return proxy(req, res, `http://127.0.0.1:${pr[1]}${pr[2]}${url.search}`); }
  if (url.pathname.startsWith('/launcher/')) {
    const p = url.pathname.slice('/launcher'.length);
    return LAUNCHER ? proxy(req, res, LAUNCHER.replace(/\/$/, '') + p + url.search) : mockLauncher(req, res, p);
  }
  if (url.pathname === '/services.json') { res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); return res.end(JSON.stringify(await servicesJson())); }
  let rel; try { rel = decodeURIComponent(url.pathname); } catch { res.writeHead(400); return res.end(); }
  if (rel === '/') { rel = '/index.html'; }
  const file = path.normalize(path.join(SITE, rel));
  if (!file.startsWith(SITE)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(buf);
  });
}).on('upgrade', (req, sock, head) => {
  /* the panel's live feed: /probe/<port>/ws -> ws://localhost:<port>/ws */
  const m = (req.url || '').match(/^\/probe\/(\d+)(\/ws.*)$/);
  if (!m) { sock.destroy(); return; }
  const up = net.connect(+m[1], '127.0.0.1', () => {
    up.write(`GET ${m[2]} HTTP/1.1\r\n` + Object.entries(req.headers).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n\r\n');
    if (head?.length) { up.write(head); }
    up.pipe(sock); sock.pipe(up);
  });
  up.on('error', () => sock.destroy()); sock.on('error', () => up.destroy());
}).listen(PORT, () => console.log(`launch panel (dev) on http://localhost:${PORT}  launcher: ${LAUNCHER || 'mock'}`));
