#!/usr/bin/env node
// The launch panel on a customer's computer (the installer starts it as compose project fuuz-sims-panel, see
// install/docker-compose.yml): the same page as the development portal (site/index.html), served with what the
// development setup gets from gen.mjs, Caddy and launcher.mjs, but for the simulators of a release:
//
//   GET  /                         the page;  /services.json  the release's simulators as the page's catalog
//   ANY  /probe/<port>/...         a simulator's UI, control API and live feed (WebSocket): the simulator whose UI is
//                                  published on <port> (only the release's simulators), reached over the plant-floor
//                                  network at its catalog `upstream` (address:container port). The sims' own ports are
//                                  bound to this computer's loopback, which a container can't reach on a Linux engine,
//                                  and this way every simulator's page is reachable through the panel's one port.
//                                  A catalog without `upstream` (older releases): <port> on the Docker host.
//   GET  /launcher/status          installed mode: { mode, release, sims [installed, version, latest, update...],
//                                  bundles, containers, jobs }   (manager.mjs; ?refresh=1 checks the release again)
//   POST /launcher/<op>            { sims: [id], removeData? }; op = install | update | remove | start | stop | restart
//   GET  /launcher/jobs/<id>
//   GET  /health
//
// It drives Docker, so it answers only requests addressed to this computer (Host localhost / 127.0.0.1, or
// PANEL_ALLOWED_HOSTS), and writes only with a JSON body and no foreign Origin: another web page can't drive it.
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createManager } from './manager.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TYPES = { '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.ico': 'image/x-icon' };

/* the page groups simulators by protocol family: from the title, as catalog.mjs does for the development catalog */
export function familyOf(title = '', id = '') {
  const p = `${title} ${id}`.toLowerCase();
  if (/sap|odata|bapi/.test(p)) { return 'Business systems'; }
  if (/historian|questdb/.test(p)) { return 'Historian'; }
  if (/opc ua|opcua/.test(p) && /modbus/.test(p)) { return 'OPC UA + Modbus'; }
  if (/opc ua|opcua/.test(p)) { return 'OPC UA'; }
  if (/modbus/.test(p)) { return 'Modbus TCP'; }
  if (/ethernet\/ip|enip/.test(p)) { return 'EtherNet/IP'; }
  if (/s7comm|s7-/.test(p)) { return 'Siemens S7'; }
  if (/mqtt|vda 5050|sparkplug/.test(p)) { return 'MQTT'; }
  if (/mtconnect/.test(p)) { return 'MTConnect'; }
  if (/i3x/.test(p)) { return 'i3X'; }
  if (/open protocol|torque/.test(p)) { return 'Open Protocol'; }
  if (/zpl|label/.test(p)) { return 'Labels'; }
  return 'Other';
}

/* the page's catalog entries (services.json shape of gen.mjs), one per simulator of the release */
export function pageCatalog(cat) {
  return (cat?.sims || []).map(s => ({
    app: s.id, service: s.id, file: `${s.id}.compose.yml`, title: s.title, protocol: (s.title.match(/\(([^)]+)\)\s*$/) || [])[1] || null,
    family: familyOf(s.title, s.id), uiPort: s.open ? null : s.ui, openPort: s.ui, ports: s.ports, support: false, bundles: s.bundles || []
  }));
}

export function hostAllowed(hostHeader, allowed) {
  const h = String(hostHeader || '').toLowerCase().replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  return allowed.includes(h);
}

/* the Host a simulator sees: the name the panel was opened by (already checked), on the simulator's UI port, so the
   simulator's own Origin check (same private host name) accepts the page the panel serves */
const simHost = (req, port) => { const h = String(req.headers.host || 'localhost').replace(/:\d+$/, ''); return `${h || 'localhost'}:${port}`; };

const digest = v => crypto.createHash('sha256').update(String(v)).digest();
const sameToken = (a, b) => typeof a === 'string' && typeof b === 'string' && crypto.timingSafeEqual(digest(a), digest(b));

/* the addresses a catalog `upstream` may name: the plant-floor network's */
export const PLANT_FLOOR_UPSTREAM = /^(172\.30\.0\.\d{1,3}):(\d{1,5})$/;

export function createPanel({ manager, siteDir = path.join(HERE, 'site'), upstream = 'host.docker.internal', allowedHosts = ['localhost', '127.0.0.1', '::1'], token = null, upstreams = PLANT_FLOOR_UPSTREAM } = {}) {
  const send = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
  /* UI port -> { host, port } the panel connects to */
  const probeTargets = async () => new Map(((await manager.catalog())?.sims || []).map(s => {
    /* only plant-floor addresses (upstreams): the catalog can't point the panel anywhere else */
    const m = String(s.upstream || '').match(upstreams);
    return [s.ui, m ? { host: m[1], port: +m[2] } : { host: upstream, port: s.ui }];
  }));

  function serveFile(res, rel) {
    const file = path.join(siteDir, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
    if (!file.startsWith(siteDir)) { return send(res, 404, { error: 'not found' }); }
    fs.readFile(file, (err, buf) => {
      if (err) { return send(res, 404, { error: 'not found' }); }
      res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
      res.end(buf);
    });
  }

  function proxy(req, res, port, target, rest) {
    const up = http.request({ host: target.host, port: target.port, method: req.method, path: rest || '/', headers: { ...req.headers, host: simHost(req, port) }, timeout: 15000 }, r => {
      /* a redirect to one of the simulator's own paths (the historian's QuestDB sends / to /index.html) stays under its
         /probe/<port>/, or the browser lands on the panel's page */
      const headers = { ...r.headers };
      if (typeof headers.location === 'string' && /^\/(?!\/)/.test(headers.location)) { headers.location = `/probe/${port}${headers.location}`; }
      res.writeHead(r.statusCode || 502, headers); r.pipe(res);
    });
    up.on('timeout', () => up.destroy(new Error('timeout')));
    up.on('error', () => { if (!res.headersSent) { send(res, 502, { error: `nothing answers on port ${port}` }); } else { res.destroy(); } });
    req.pipe(up);
  }

  const server = http.createServer(async (req, res) => {
    let url;
    try { url = new URL(req.url, 'http://x'); } catch { return send(res, 400, { error: 'bad request' }); }
    const p = url.pathname;
    if (p === '/health') { return send(res, 200, { ok: true }); }
    if (!hostAllowed(req.headers.host, allowedHosts)) { return send(res, 403, { error: 'open the panel at http://localhost:<port>/' }); }
    try {
      const pm = p.match(/^\/probe\/(\d+)(\/.*)?$/);
      if (pm) {
        const target = (await probeTargets()).get(+pm[1]);
        if (!target) { return send(res, 404, { error: 'not a simulator port' }); }
        /* the simulator's page loads its assets relative to its own path: /probe/<port> needs the trailing slash */
        if (!pm[2] && (req.method === 'GET' || req.method === 'HEAD')) { res.writeHead(301, { location: `/probe/${pm[1]}/${url.search}` }); return res.end(); }
        if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers.origin && !hostAllowed(new URL(req.headers.origin).host, allowedHosts)) { return send(res, 403, { error: 'foreign origin' }); }
        return proxy(req, res, +pm[1], target, (pm[2] || '/') + url.search);
      }
      if (req.method === 'GET' && p === '/services.json') {
        const cat = await manager.catalog();
        return send(res, 200, { generated: new Date().toISOString(), mode: 'installed', services: [], catalog: pageCatalog(cat), mqtt: { port: 0, brokers: [] } });
      }
      if (req.method === 'GET' && (p === '/launcher/status' || p === '/launcher/installed')) {
        const st = await manager.status({ refresh: url.searchParams.has('refresh') });
        const containers = Object.fromEntries(st.sims.filter(s => s.installed).map(s => [s.id, { service: s.id, state: s.state === 'partial' ? 'running' : s.state, status: s.status, health: s.health }]));
        return send(res, 200, { mode: 'installed', tokenRequired: !!token, project: 'fuuz-sim-*', ...st, containers });
      }
      const jm = p.match(/^\/launcher\/jobs\/([\w-]+)$/);
      if (req.method === 'GET' && jm) { const j = manager.jobs.find(x => x.id === jm[1]); return j ? send(res, 200, manager.view(j)) : send(res, 404, { error: 'no job' }); }
      const om = p.match(/^\/launcher\/(install|update|remove|start|stop|restart|up)$/);
      if (req.method === 'POST' && om) {
        /* JSON only (a cross-site form can't send it without a preflight, which this server never answers), same origin */
        if (!(req.headers['content-type'] || '').startsWith('application/json')) { return send(res, 415, { error: 'JSON only' }); }
        let oh = null;
        if (req.headers.origin) { try { oh = new URL(req.headers.origin).host; } catch { return send(res, 403, { error: 'foreign origin' }); } }
        if (oh !== null && !hostAllowed(oh, allowedHosts)) { return send(res, 403, { error: 'foreign origin' }); }
        /* PANEL_TOKEN (optional): installs, removals and updates then need it, for a panel opened to the network */
        if (token && !sameToken(req.headers['x-launcher-token'], token)) { return send(res, 401, { error: 'panel token missing or wrong (PANEL_TOKEN)', code: 'token' }); }
        let body = '';
        for await (const c of req) { body += c; if (body.length > 1e5) { return send(res, 413, { error: 'too large' }); } }
        let j;
        try { j = JSON.parse(body || '{}'); } catch { return send(res, 400, { error: 'bad JSON' }); }
        const op = om[1] === 'up' ? 'start' : om[1];
        try { return send(res, 202, { job: await manager.enqueue(op, j.sims || j.services, { removeData: j.removeData }) }); }
        catch (e) { return send(res, e.code === 400 ? 400 : 500, { error: e.message }); }
      }
      if (req.method === 'GET' && !p.startsWith('/launcher/') && !p.startsWith('/probe/')) { return serveFile(res, p === '/' ? 'index.html' : p.slice(1)); }
      return send(res, 404, { error: 'not found' });
    } catch (e) { return send(res, 500, { error: e.message }); }
  });

  /* WebSocket upgrades (each simulator's live feed): a raw pipe to the simulator once the port checks out */
  server.on('upgrade', async (req, sock, head) => {
    const m = (req.url || '').match(/^\/probe\/(\d+)(\/[^\s]*)?$/);
    const bad = () => { sock.end('HTTP/1.1 403 Forbidden\r\n\r\n'); };
    if (!m || !hostAllowed(req.headers.host, allowedHosts)) { return bad(); }
    if (req.headers.origin) { try { if (!hostAllowed(new URL(req.headers.origin).host, allowedHosts)) { return bad(); } } catch { return bad(); } }
    const target = (await probeTargets()).get(+m[1]);
    if (!target) { return bad(); }
    const port = +m[1];
    const up = net.connect(target.port, target.host, () => {
      const headers = { ...req.headers, host: simHost(req, port) };
      delete headers.origin;    /* the simulator checks Origin against its own host; the panel already checked it */
      up.write(`${req.method} ${m[2] || '/'} HTTP/1.1\r\n` + Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n\r\n');
      if (head?.length) { up.write(head); }
      up.pipe(sock); sock.pipe(up);
    });
    const close = () => { up.destroy(); sock.destroy(); };
    up.on('error', close); sock.on('error', close);
  });
  return server;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  const manager = createManager({ base: process.env.SIMS_RELEASE_BASE, dataDir: process.env.PANEL_DATA || '/data' });
  const allowed = ['localhost', '127.0.0.1', '::1', ...String(process.env.PANEL_ALLOWED_HOSTS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean)];
  const server = createPanel({ manager, upstream: process.env.PANEL_UPSTREAM || 'host.docker.internal', allowedHosts: allowed, token: process.env.PANEL_TOKEN || null });
  const port = +(process.env.PANEL_LISTEN_PORT || 7990);
  server.listen(port, '0.0.0.0', () => console.log(`panel on :${port}, release ${process.env.SIMS_RELEASE_BASE}, simulators at ${process.env.PANEL_UPSTREAM || 'host.docker.internal'}`));
  // node as PID 1 ignores SIGTERM unless it listens for it: `docker stop` then waits 10 s and kills the panel (exit 137).
  // A job that is running (a compose pull/up) is a child process of its own; Docker's next start shows its result.
  for (const s of ['SIGINT', 'SIGTERM']) { process.once(s, () => { server.close(); process.exit(0); }); }
  manager.catalog().then(c => console.log(c ? `catalog ${c.version}: ${c.sims.length} simulators, ${c.bundles?.length || 0} bundles` : 'no catalog yet'));
}
