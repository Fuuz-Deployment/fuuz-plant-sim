/*
 * netctl HTTP service (PORT 4860) — cut / restore the WAN of the gateway's network namespace.
 *
 *   GET  /wan                     → {state:'up'|'down', mode, since, rules:[…], ipv6, autoRestoreAt, lastError}
 *   POST /wan {state:'down', mode:'drop'|'reject', autoRestoreSec?}
 *   POST /wan {state:'up'}
 *   GET  /health, GET /          → {ok, service:'plant-sim-netctl', state}
 *   GET  /buffer                  → the gateway's store-and-forward backlog (see buffer.mjs)
 *   GET  /ui                      → the console page: WAN switch, backlog, Fuuz connection (proxy)
 *   GET  /proxy                   → where the gateway reaches Fuuz: {mode:'direct'|'proxy', pairHost, …, names, cloudHosts}
 *   PUT  /proxy {mode, pairHost?, upstreamApi?, upstreamApp?, internalHost?}  → the same, after writing the proxy config
 *
 * The executor is injected (createNetctl({exec})) so tests run the whole service against an
 * in-memory iptables model; production uses child_process.execFile on iptables / ip6tables.
 */
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { createBufferMonitor } from './buffer.mjs';
import { UI_HTML } from './ui.mjs';
import { createProxyStore } from './proxy.mjs';
import { CHAIN, planDown, planUp, planPlcs, parseChain, parseRequest, parseCloudHosts, isLiteral } from './rules.mjs';

/* Resolve CLOUD_HOSTS to addresses (all families). A host that does not resolve is reported, never fatal. */
export async function resolveCloud(tokens, resolve = h => lookup(h, { all: true })) {
  const cloud = []; const unresolved = [];
  for (const t of tokens) {
    if (isLiteral(t)) { cloud.push({ addr: t, host: t }); continue; }
    try { for (const a of await resolve(t)) { cloud.push({ addr: a.address, host: t }); } } catch (e) { unresolved.push({ host: t, error: e.code || e.message }); }
  }
  return { cloud, unresolved };
}

export function realExec(bin, args) {
  return new Promise(resolve => {
    execFile(bin, args, { timeout: 10000 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout), stderr: String(stderr || (err && err.message) || '') });
    });
  });
}

/*
 * who may use the console. token (CONSOLE_TOKEN): writes then need it in x-console-token. hosts (CONSOLE_ALLOWED_HOSTS):
 * extra names it answers to, comma separated, besides localhost, IP addresses and private names. open: compose publishes it
 * beyond this computer (CONSOLE_BIND); writes are then refused without a token. Through a published port the caller's
 * address can be Docker's own and the Host header is the caller's to choose, so the console cannot tell who is near.
 */
export function consoleAccess(env = process.env) {
  return { token: env.CONSOLE_TOKEN || null, hosts: String(env.CONSOLE_ALLOWED_HOSTS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean),
    open: !/^(|localhost|127(\.\d+){3}|\[?::1\]?)$/i.test(String(env.CONSOLE_BIND || '').trim()) };
}

export function createNetctl({
  exec = realExec,
  bins = { 4: process.env.IPTABLES || 'iptables', 6: process.env.IP6TABLES || 'ip6tables' },
  log = console, now = () => new Date(),
  cloudHosts = process.env.CLOUD_HOSTS || '', resolve = undefined,
  buffer = createBufferMonitor(),
  proxy = null,
  access = consoleAccess(),
  /* where a pending auto-restore is kept, so a console restart during a drill does not leave the WAN cut for good */
  restoreFile = process.env.PROXY_CONFIG_DIR ? path.join(process.env.PROXY_CONFIG_DIR, 'wan-restore.json') : null,
  fsx = fs
} = {}) {
  /* the fixed CLOUD_HOSTS plus whatever the proxy settings route to Fuuz right now */
  const cutList = () => [...new Set([...parseCloudHosts(cloudHosts), ...(proxy ? proxy.cloudHosts() : [])])];
  const st = { state: 'up', mode: null, since: now().toISOString(), ipv6: 'unknown', autoRestoreAt: null, lastError: null, changes: 0, cloud: [], cloudUnresolved: [] };
  let autoTimer = null;
  const saveRestore = at => {
    if (!restoreFile) { return; }
    try { if (at) { fsx.writeFileSync(restoreFile, JSON.stringify({ autoRestoreAt: at })); } else { fsx.rmSync(restoreFile, { force: true }); } }
    catch (e) { log.warn?.('[netctl] could not keep the auto-restore time: ' + e.message); }
  };
  function armRestore(at) {
    const ms = Math.max(0, new Date(at).getTime() - now().getTime());
    st.autoRestoreAt = at;
    autoTimer = setTimeout(() => { log.log?.('[netctl] auto-restore'); apply({ state: 'up' }); }, ms);
    autoTimer.unref?.();
  }
  let queue = Promise.resolve();
  const serial = fn => (queue = queue.then(fn, fn));        /* one change at a time */

  async function runPlan(family, plan) {
    const bin = bins[family];
    for (const s of plan) {
      if (s.unless) {
        const c = await exec(bin, s.unless);
        if (c.code === 0) { continue; }
      }
      if (s.whileOk) {
        for (let i = 0; i < (s.max || 32); i++) {
          const c = await exec(bin, s.whileOk);
          if (c.code !== 0) { break; }
          const r = await exec(bin, s.run);
          if (r.code !== 0) { throw new Error(`${bin} ${s.run.join(' ')}: ${r.stderr.trim()}`); }
        }
        continue;
      }
      const r = await exec(bin, s.run);
      if (r.code !== 0 && !s.tolerate) { throw new Error(`${bin} ${s.run.join(' ')}: ${r.stderr.trim()}`); }
    }
  }

  /* IPv6 may be disabled in the namespace (Docker default): then there is no v6 egress to cut. */
  async function v6Available() {
    if (st.ipv6 !== 'unknown') { return st.ipv6 === 'available'; }
    const r = await exec(bins[6], ['-w', '-S', 'OUTPUT']);
    st.ipv6 = r.code === 0 ? 'available' : 'unavailable';
    if (r.code !== 0) { log.warn?.(`[netctl] ip6tables unusable here (${r.stderr.trim().slice(0, 160)}); IPv4 only`); }
    return st.ipv6 === 'available';
  }

  async function liveRules() {
    const out = [];
    for (const fam of [4, 6]) {
      if (fam === 6 && !(await v6Available())) { continue; }
      const r = await exec(bins[fam], ['-w', '-S', CHAIN]);
      if (r.code === 0) { out.push(...parseChain(r.stdout).rules.map(x => (fam === 6 ? 'ip6: ' : 'ip4: ') + x)); }
    }
    return out;
  }

  /* On start, read what is really in the namespace (netctl may restart while the WAN is cut). */
  async function sync() {
    const j = await exec(bins[4], ['-w', '-C', 'OUTPUT', '-j', CHAIN]);
    if (j.code === 0) {
      const l = await exec(bins[4], ['-w', '-S', CHAIN]);
      st.state = 'down';
      st.mode = parseChain(l.stdout).mode;
      /* cut with an auto-restore before this console restarted: keep the promise */
      let at = null;
      try { at = restoreFile && JSON.parse(fsx.readFileSync(restoreFile, 'utf8')).autoRestoreAt; } catch { at = null; }
      if (at && !autoTimer && !Number.isNaN(new Date(at).getTime())) { armRestore(at); log.log?.('[netctl] WAN is cut; auto-restore at ' + at); }
    } else {
      st.state = 'up';
      st.mode = null;
    }
    await v6Available();
    return st;
  }

  function apply(req) {
    return serial(async () => {
      clearTimeout(autoTimer); autoTimer = null; st.autoRestoreAt = null; saveRestore(null);
      try {
        if (req.state === 'down') {
          /* resolve while the WAN is still up (DNS may itself be cut afterwards) */
          const { cloud, unresolved } = await resolveCloud(cutList(), resolve);
          st.cloud = cloud; st.cloudUnresolved = unresolved;
          if (unresolved.length) { log.warn?.('[netctl] CLOUD_HOSTS not resolved: ' + unresolved.map(u => u.host + ' (' + u.error + ')').join(', ')); }
          await runPlan(4, planDown(4, req.mode, cloud));
          if (await v6Available()) { await runPlan(6, planDown(6, req.mode, cloud)); }
          if (st.state !== 'down' || st.mode !== req.mode) { st.since = now().toISOString(); st.changes++; }
          st.state = 'down'; st.mode = req.mode;
          if (req.autoRestoreSec) {
            armRestore(new Date(now().getTime() + req.autoRestoreSec * 1000).toISOString());
            saveRestore(st.autoRestoreAt);
          }
          log.log?.(`[netctl] WAN DOWN (${req.mode})`);
        } else {
          await runPlan(4, planUp());
          if (await v6Available()) { await runPlan(6, planUp()); }
          if (st.state !== 'up') { st.since = now().toISOString(); st.changes++; }
          st.state = 'up'; st.mode = null;
          log.log?.('[netctl] WAN UP');
        }
        st.lastError = null;
      } catch (e) {
        st.lastError = { at: now().toISOString(), message: e.message };
        log.error?.('[netctl] ' + e.message);
        /* half done (IPv4 cut, IPv6 failed, say): report what is really in place, not what was asked */
        try { await sync(); } catch { /* keep the first error */ }
        throw e;
      }
      return status();
    });
  }

  /* the PLCs of simulators on another computer (rules.mjs). A failure is logged and does not stop the console */
  async function forwardPlcs(simsHost) {
    try {
      const plan = planPlcs(simsHost);
      if (!plan.length) { return; }
      await runPlan(4, plan);
      log.log?.(`[netctl] the PLC simulators' addresses (198.18.0.x) go to ${simsHost}`);
    } catch (e) { log.error?.('[netctl] the PLC simulators cannot be reached at SIMS_HOST: ' + e.message); }
  }

  async function status() {
    return {
      state: st.state, mode: st.mode, since: st.since, rules: st.state === 'down' ? await liveRules() : [],
      ipv6: st.ipv6, autoRestoreAt: st.autoRestoreAt, lastError: st.lastError,
      cloudHosts: cutList(), cloud: st.cloud, cloudUnresolved: st.cloudUnresolved
    };
  }

  function handler(req, res) {
    let url;   /* a malformed request line answers 400 and must not end the process */
    try { url = new URL(req.url, 'http://x'); } catch { res.writeHead(400, { 'content-type': 'text/plain' }); return res.end('bad request'); }
    const send = (code, obj) => {
      res.writeHead(code, {
        /* no CORS headers: only the console's own page (same origin) calls this API, and `*` would let any web page the
           user opens re-point the gateway's Fuuz traffic or cut its WAN */
        'content-type': 'application/json', 'cache-control': 'no-store'
      });
      res.end(code === 204 ? undefined : JSON.stringify(obj));
    };
    const health = req.method === 'GET' && (url.pathname === '/' || url.pathname === '/health');
    /* a public name pointed at this machine (DNS rebinding) reaches the console as its own origin: answer only to
       names that cannot be a public site */
    if (!health && !hostAllowed(req.headers?.host, access?.hosts)) { return send(403, { error: 'open the console by this computer\'s own name or address (CONSOLE_ALLOWED_HOSTS adds names)' }); }
    if (req.method === 'OPTIONS') { return send(204); }
    if (req.method !== 'GET' && access?.open && !access.token) { return send(403, { error: 'this console is open to the network (GATEWAY_BIND), so changes need a token: set CONSOLE_TOKEN and start it again' }); }
    if (req.method !== 'GET' && access?.token && !sameSecret(req.headers?.['x-console-token'], access.token)) { return send(401, { error: 'this console needs its token for changes (CONSOLE_TOKEN)', code: 'token' }); }
    /* a write from another site's page (a form or a text/plain fetch needs no preflight) carries its Origin: refuse it */
    if (req.method !== 'GET' && !sameOrigin(req)) { return send(403, { error: 'cross-site request refused: use the console page, or a client that sends no Origin' }); }
    let body = '';
    req.on('data', c => { body += c; if (body.length > 10000) { req.destroy(); } });
    req.on('end', async () => {
      try {
        if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/health')) {
          return send(200, { ok: true, service: 'plant-sim-netctl', state: st.state, mode: st.mode });
        }
        if (req.method === 'GET' && url.pathname === '/ui') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'content-security-policy': "frame-ancestors 'none'" });
          return res.end(UI_HTML);
        }
        if (req.method === 'GET' && url.pathname === '/buffer') {
          if (url.searchParams.has('fresh')) { await buffer.sample(); }
          return send(200, buffer.snapshot());
        }
        if (url.pathname === '/proxy' && req.method === 'GET') {
          return proxy ? send(200, proxy.get()) : send(404, { error: 'no proxy store' });
        }
        if (url.pathname === '/proxy' && req.method === 'PUT') {
          if (!proxy) { return send(404, { error: 'no proxy store' }); }
          let parsed;
          try { parsed = body ? JSON.parse(body) : null; } catch (e) { return send(400, { error: 'body is not JSON' }); }
          try { return send(200, proxy.set(parsed)); } catch (e) { return send(/required|must be|not a host|JSON object|is not set/.test(e.message) ? 400 : 500, { error: e.message }); }
        }
        if (url.pathname === '/wan' && req.method === 'GET') { return send(200, await status()); }
        if (url.pathname === '/wan' && req.method === 'POST') {
          let parsed;
          try { parsed = parseRequest(body ? JSON.parse(body) : null); } catch (e) { return send(400, { error: e.message }); }
          try { return send(200, await apply(parsed)); } catch (e) { return send(500, { error: e.message, ...(await status()) }); }
        }
        return send(404, { error: 'no route ' + req.method + ' ' + url.pathname });
      } catch (e) { return send(500, { error: e.message }); }
    });
  }

  return { sync, apply, forwardPlcs, status, handler, state: st, buffer, proxy };
}

export async function main() {
  const port = parseInt(process.env.PORT || '4860', 10);
  const proxy = createProxyStore();
  const initErr = proxy.init();
  if (initErr) { console.error('[netctl] proxy config: ' + initErr.message); }
  const n = createNetctl({ proxy });
  try { await n.sync(); } catch (e) { console.error('[netctl] initial sync failed: ' + e.message); }
  console.log(`[netctl] WAN is ${n.state.state}${n.state.mode ? ' (' + n.state.mode + ')' : ''}; ipv6 ${n.state.ipv6}`);
  if (process.env.WAN_RESTORE_ON_START === '1' && n.state.state === 'down') { await n.apply({ state: 'up' }).catch(() => {}); }
  await n.forwardPlcs(process.env.SIMS_HOST);
  n.buffer.start();
  console.log(n.buffer.file ? '[netctl] store-and-forward queue: ' + n.buffer.file : '[netctl] GATEWAY_DATA_DIR not set: /buffer reports unavailable');
  http.createServer(n.handler).listen(port, '0.0.0.0', () => console.log('[netctl] listening on :' + port + ' (page: /ui)'));
  for (const sig of ['SIGTERM', 'SIGINT']) { process.on(sig, () => process.exit(0)); }
  watchNamespace();
}

/* localhost, an IP address, a single-label name or a private suffix: a name no public site can have */
export const privateHost = h => h === 'localhost' || /^[\d.]+$/.test(h) || h.includes(':') || !h.includes('.') || /\.(local|lan|internal|home\.arpa|ts\.net|localhost)$/.test(h);
export const hostAllowed = (host, extra = []) => {
  const h = String(host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  return privateHost(h) || (extra || []).includes(h);
};
const digest = v => crypto.createHash('sha256').update(String(v)).digest();
export const sameSecret = (a, b) => typeof a === 'string' && typeof b === 'string' && crypto.timingSafeEqual(digest(a), digest(b));

/* a request with no Origin (curl, the gateway, scripts) or with the console's own host as its Origin */
export const sameOrigin = req => {
  const o = req.headers?.origin;
  if (!o) { return true; }
  try { return new URL(o).host === req.headers?.host; } catch { return false; }
};
export const hasNetwork = ifaces => Object.entries(ifaces || {}).some(([, addrs]) => (addrs || []).some(a => !a.internal));
/* The console lives in the gateway's network namespace (network_mode service:gateway). A plain `docker restart` of the
   gateway gives the gateway a new namespace and leaves this process in the old one, with only loopback: port 4860 is
   gone and the WAN cut acts on nothing. Compose restarts the console itself (depends_on restart: true), Docker does not.
   So: when every interface but loopback has gone for two checks in a row, exit, and the restart policy starts the
   console again inside the gateway's current namespace. Not while the gateway is stopped: Docker cannot start the console
   then and does not try again, so wait for a beat of the running gateway (watchdog.sh leaves one at every check, 30 s; a
   gateway without it: exit at once). Off when the console started without a network (tests, a laptop) or with
   NETNS_WATCH=0. */
const gatewayBeat = () => { try { return fs.statSync(path.join(process.env.GATEWAY_DATA_DIR || '', '.sims-gateway-beat')).mtimeMs; } catch { return null; } };
export function watchNamespace({ ifaces = () => os.networkInterfaces(), everyMs = 10000, exit = () => process.exit(1), log = console.error, beat = gatewayBeat } = {}) {
  if (process.env.NETNS_WATCH === '0' || !hasNetwork(ifaces())) { return null; }
  let misses = 0, lostAt = 0;
  const t = setInterval(() => {
    misses = hasNetwork(ifaces()) ? 0 : misses + 1;
    if (misses === 1) { lostAt = Date.now(); }
    if (misses === 2) { log('[netctl] lost the gateway\'s network (the gateway stopped or restarted?): once it runs, exiting so Docker starts the console again in its namespace'); }
    if (misses >= 2 && (beat() ?? Infinity) >= lostAt) { clearInterval(t); exit(); }
  }, everyMs);
  t.unref();
  return t;
}
