/*
 * cloud.mjs: the Kōjō cloud tunnel, phase 1 (the Kōjō side). A Fuuz cloud connector (an HTTP
 * connection with a Bearer token) reads HTTP simulators running here without a Fuuz gateway:
 *
 *   Fuuz ──https──▶ <random>.sims.fuuz.app ──tunnel (cloudflared)──▶ 127.0.0.1:<cloud port> ──▶ the simulator
 *
 * - Nothing is exposed until a simulator's "Expose to Fuuz cloud" switch is on; there is no "all".
 * - The tunnel listener is its own server on 127.0.0.1, never the Kōjō console: the console,
 *   settings, MCP, fault injection, run/stop, plant swap, upload and backfill are not on it.
 * - It forwards only the routes in cloud-routes.mjs, for exposed simulators, to 127.0.0.1.
 * - Every request: Authorization: Bearer <kojo key> (cloud-keys.mjs), the key allowed for that
 *   simulator (and read-write for a write of a named field); else 401 with no detail. Failed attempts
 *   are logged without the key and rate-limited per source. Bodies up to 64 KB, per-key and
 *   per-simulator rate limits, a response timeout.
 * - A simulator's own credentials (SAP's Basic user) go in X-Sim-Authorization, which the listener
 *   sends on as Authorization; the Kōjō key is never sent on.
 * - Exposure ends when the switch goes off. It is pinned (Keep after quit) by default: it survives a quit
 *   or a crash, and on the next start the tunnel comes back and Kōjō starts the simulator again, so the
 *   Fuuz connection keeps working. Switch Keep after quit off to end it on quit.
 * - The tunnel test (Cloud › Get started): Kōjō calls its own public URL with a key the page holds,
 *   for one allowed GET path of an exposed simulator, and says what the answer means. It calls only
 *   the configured hostname (never a URL from the page), does not follow redirects, gives up after
 *   10 s, and neither logs nor keeps the key.
 *
 * <home>/cloud/: cloud.json (exposures and settings), keys.json (key hashes, 0600), install.json
 * (install id and key pair, 0600), connector-token (0600), cloudflared.log.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream';
import crypto from 'node:crypto';
import { keyStore, installIdentity, secretFile, bearer, KEY_RE } from './cloud-keys.mjs';
import { readJson, writeJson } from './files.mjs';
import { allow, refusal, describeFaces, facesFor, examplePath } from './cloud-routes.mjs';
import { LocalProvider, CloudflaredProvider } from './cloud-tunnel.mjs';

export const DEFAULT_CLOUD_PORT = 4895;
export const LIMITS = { bodyBytes: 64 * 1024, perKeyPerMin: 300, perSimPerMin: 600, failsPerSourcePerMin: 10, timeoutMs: 15000, requestTimeoutMs: 10000, testTimeoutMs: 10000 };
const LOG_KEEP = 500;

const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

/*
 * what a tunnel test's answer means, in plain words: { ok, verdict, text }. status: the HTTP status
 * (none when error is set: 'timeout' or a network error code); body: the start of the answer;
 * local: the Local only provider (the test stayed on this computer). seen: what Kōjō's listener itself
 * answered this request ({ status, reason }), when it got there: Cloudflare replaces an origin 502 with
 * its own error page, so the body alone cannot tell a stopped simulator from a tunnel that is down.
 */
export function explainTest({ status = null, body = '', error = null, local = false, timeoutS = 10, seen = null } = {}) {
  const b = String(body || '');
  const say = (ok, verdict, text) => ({ ok, verdict, text });
  if (error === 'timeout') { return say(false, 'timeout', 'No answer within ' + timeoutS + ' s: the tunnel is down or the hostname does not lead to it. Check cloudflared on the Tunnel tab and its log (cloud/cloudflared.log).'); }
  if (error) { return say(false, 'unreachable', 'Could not reach the hostname (' + error + '). Check the hostname on the Tunnel tab' + (local ? ', and that a simulator is exposed (the listener runs only then).' : ', and that its DNS name points at your Cloudflare tunnel.')); }
  if (status >= 200 && status < 300) { return say(true, 'ok', local ? 'Kōjō answered on this computer with the simulator\'s data: the key and the exposure work. Local only is not reachable from Fuuz cloud; use cloudflared for that.' : 'Kōjō answered through the tunnel with the simulator\'s data. Fuuz can use the same base URL and key.'); }
  if (status >= 300 && status < 400) { return say(false, 'redirect', 'Something in front of Kōjō answered with a redirect (' + status + '), for example a Cloudflare Access login. Fuuz cannot follow it: let this hostname through without a login.'); }
  if (status === 401) { return say(false, 'key', 'Kōjō refused the key (401). It is wrong, revoked, expired, or not for this simulator: the Request log says which. Copy the key again, or issue a new one.'); }
  if (status === 403 && /just a moment|challenge-platform|cf[-_]chl|enable javascript and cookies/i.test(b)) { return say(false, 'bot', 'Cloudflare bot protection answered instead of Kōjō (403 "Just a moment..."). Fuuz cannot pass that challenge. In the Cloudflare dashboard for the tunnel\'s zone, turn off Bot Fight Mode (Security › Bots), or skip it for this hostname.'); }
  if (status === 403 && /you have been blocked|attention required|cloudflare ray id/i.test(b)) { return say(false, 'edge', 'A Cloudflare rule blocked the request at the edge (403 "you have been blocked"). Check the zone\'s WAF custom rules and Security › Events for this hostname.'); }
  if (status === 403) { return say(false, 'forbidden', 'Something in front of Kōjō refused the request (403). Kōjō itself answers 401 or 404, never 403: check the Cloudflare zone\'s security settings for this hostname.'); }
  if (status === 404 && /is not an allowed route/.test(b)) { return say(false, 'route', 'The tunnel and the key work, but Kōjō does not forward that path (404). Check the connection\'s base URL and the path against the list in the answer.'); }
  if (status === 404) { return say(false, 'notfound', 'Not found (404): the hostname leads to something other than Kōjō\'s cloud listener. Check the tunnel\'s public hostname route in Cloudflare (it should point at http://127.0.0.1:<listener port>).'); }
  if (status === 429) { return say(false, 'limited', 'Rate limited (429): too many requests or failed attempts in the last minute. Wait a minute and test again.'); }
  if (seen && seen.status >= 500 && /^upstream|^timeout/.test(seen.reason || '')) { return say(false, 'sim', 'The tunnel and the key work, but the simulator ' + (/ECONNREFUSED/.test(seen.reason) ? 'is not running' : 'did not answer') + ' (' + seen.status + '): start it (step 2, or its page).'); }
  if ((status === 502 || status === 504) && /the simulator/.test(b)) { return say(false, 'sim', 'The tunnel and the key work, but the simulator did not answer (' + status + '): start it on its page.'); }
  if (!seen && (status === 530 || status === 502 || /error 1033|error code: 10\d\d/i.test(b))) { return say(false, 'tunnel', 'Cloudflare could not reach the tunnel (' + status + '): cloudflared is not connected. Check it on the Tunnel tab.'); }
  return say(false, 'other', 'Unexpected answer (' + status + '): see the start of it below.');
}

/* fixed one-minute windows: hit(k) → true while under the limit */
export function rateLimiter(limit, windowMs = 60000, now = () => Date.now()) {
  const m = new Map();
  return {
    hit(k) {
      const t = now(), e = m.get(k);
      if (!e || t - e.at >= windowMs) { m.set(k, { at: t, n: 1 }); if (m.size > 10000) { for (const [x, v] of m) { if (t - v.at >= windowMs) { m.delete(x); } } } return true; }
      e.n++;
      return e.n <= limit;
    },
    retryAfter: k => { const e = m.get(k); return e ? Math.max(1, Math.ceil((windowMs - (now() - e.at)) / 1000)) : 1; }
  };
}

/* headers a caller may send on to the simulator; X-Sim-Authorization becomes Authorization */
const FORWARD = ['accept', 'accept-language', 'content-type', 'content-length', 'if-none-match', 'if-modified-since', 'sap-client', 'apikey', 'dataserviceversion', 'maxdataserviceversion', 'odata-version', 'odata-maxversion'];
const DROP_BACK = new Set(['set-cookie', 'connection', 'keep-alive', 'transfer-encoding', 'access-control-allow-origin', 'access-control-allow-credentials', 'www-authenticate']);

/*
 * the cloud manager. sims: () => the simulators (SimManager.sims()); readSimJson(sim) the raw sim.json
 * (for real-device flags). provider: forced in tests ('local' or a provider object).
 */
export function cloudManager({ home, sims, log = () => {}, runtime = { command: process.execPath, args: [] }, port = null, provider = null, limits = {}, now = () => Date.now(), readSimJson = null, fetch: fetchImpl = globalThis.fetch }) {
  const dir = path.join(home, 'cloud');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const L = { ...LIMITS, ...limits };
  const ident = installIdentity(dir, { log });
  const keys = keyStore(dir, { installId: ident.installId, now, log });
  const token = secretFile(path.join(dir, 'connector-token'));
  const stateFile = path.join(dir, 'cloud.json');
  let state = { exposed: {}, settings: {}, ...readJson(stateFile, log) };
  const save = () => writeJson(stateFile, state);
  const settings = () => ({ provider: 'local', cloudflaredPath: null, hostname: null, port: port ?? DEFAULT_CLOUD_PORT, ...state.settings, ...(port != null ? { port } : {}) });

  const providers = {
    local: new LocalProvider(),
    cloudflared: new CloudflaredProvider({ binary: () => settings().cloudflaredPath, token: () => token.get(), hostname: () => settings().hostname, runtime, logFile: path.join(dir, 'cloudflared.log'), log })
  };
  const prov = () => (provider && typeof provider === 'object' ? provider : providers[provider || settings().provider] || providers.local);

  const ring = [];
  const totals = { requests: 0, ok: 0, refused: 0, since: new Date(now()).toISOString() };
  const perKey = rateLimiter(L.perKeyPerMin, 60000, now), perSim = rateLimiter(L.perSimPerMin, 60000, now), fails = rateLimiter(L.failsPerSourcePerMin, 60000, now);
  const record = e => { ring.push(e); if (ring.length > LOG_KEEP) { ring.shift(); } };
  /* marks Kōjō's own tunnel test in the request log, so the page can tell a request from Fuuz */
  const selfTest = crypto.randomBytes(16).toString('hex');

  const simById = id => sims().find(s => s.id === id) || null;
  const simJson = s => { if (readSimJson) { return readSimJson(s) || {}; } try { return JSON.parse(fs.readFileSync(path.join(s.dir, 'install', 'sim.json'), 'utf8')); } catch { return {}; } };
  const whyNot = s => refusal(s, simJson(s));

  /* ── the listener ── */
  let server = null, listening = null;
  const handler = (req, res) => {
    const t0 = Date.now();
    const src = (prov().name === 'cloudflared' && String(req.headers['cf-connecting-ip'] || '').slice(0, 64)) || req.socket.remoteAddress || '?';
    const u = (() => { try { return new URL(req.url, 'http://x'); } catch { return null; } })();
    const entry = { at: new Date(now()).toISOString(), source: src, method: req.method, path: (u ? u.pathname : '?').slice(0, 200) + (u?.search ? '?…' : ''), sim: null, face: null, status: 0, ms: 0, key: null, keyId: null, reason: null,
      selfTest: req.headers['x-kojo-selftest'] === selfTest };
    /* the test's own id, so test() can find what Kōjō saw, whatever answer Cloudflare passed back */
    if (entry.selfTest) { entry.testId = String(req.headers['x-kojo-test-id'] || '').slice(0, 40) || null; }
    totals.requests++;
    const done = (status, body, reason = null, headers = {}) => {
      entry.status = status; entry.reason = reason; entry.ms = Date.now() - t0;
      if (status >= 400) { totals.refused++; } else { totals.ok++; }
      record(entry);
      if (!res.headersSent) { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers }); }
      res.end(body == null ? '' : JSON.stringify(body));
    };
    /* 401 says nothing more: the reason is in the request log on this computer only */
    const deny = reason => {
      if (!fails.hit(src)) { return done(429, { error: 'too many requests' }, 'rate limited (failed attempts): ' + reason, { 'retry-after': String(fails.retryAfter(src)) }); }
      log('[cloud] refused ' + src + ' ' + req.method + ' ' + entry.path + ' (' + reason + ')');
      return done(401, { error: 'unauthorized' }, reason, { 'www-authenticate': 'Bearer' });
    };
    /* the key first: requests without a good one count against their source only, never against a key's own limit. With a
       tunnel of your own every request comes from 127.0.0.1 */
    const v = keys.validate(bearer(req.headers.authorization));
    entry.key = v.key ? v.key.id + ' (' + v.key.label + ')' : null;
    entry.keyId = v.key?.id || null;
    if (!v.ok) { req.resume(); return deny('key: ' + v.reason); }
    if (!perKey.hit(v.key.id)) { req.resume(); return done(429, { error: 'too many requests' }, 'rate limited (key)', { 'retry-after': String(perKey.retryAfter(v.key.id)) }); }
    if (!u) { req.resume(); return deny('bad url'); }
    const len = Number(req.headers['content-length'] || 0);
    if (len > L.bodyBytes) { req.resume(); return done(413, { error: 'too large' }, 'body over ' + L.bodyBytes + ' bytes'); }

    const m = /^\/s\/([a-z0-9][a-z0-9._-]{0,80})\/(.+)$/.exec(u.pathname);
    if (!m) { req.resume(); return deny('not a simulator path'); }
    const simId = m[1];
    entry.sim = simId;
    const exp = state.exposed[simId];
    if (!exp) { req.resume(); return deny('simulator not exposed'); }
    if (!v.key.sims.includes(simId)) { req.resume(); return deny('key not scoped to ' + simId); }
    const sim = simById(simId);
    if (!sim) { req.resume(); return deny('simulator not installed'); }
    /* asked again on every request: its settings can change after it was exposed */
    const why = whyNot(sim);
    if (why) { req.resume(); return deny('not exposed: ' + why); }
    const a = allow({ sim, method: req.method, rest: m[2], search: u.search, writeFields: exp.writes || [] });
    entry.face = a.face?.name || m[2].split('/')[0];
    /* the key is good and scoped to this simulator: say what is wrong with the route (404), and which work */
    if (!a.ok) {
      req.resume();
      log('[cloud] refused ' + src + ' ' + req.method + ' ' + entry.path + ' (' + a.reason + ')');
      return done(404, { error: req.method + ' ' + m[2].split('?')[0].slice(0, 120) + ' is not an allowed route on ' + simId + ' (' + a.reason + ')',
        baseUrls: describeFaces(sim).map(f => ({ face: f.name, base: '/s/' + simId + '/' + f.name + '/', example: f.example || null })) }, a.reason);
    }
    if (a.write && v.key.access !== 'read-write') { req.resume(); return deny('key is read-only'); }
    if (!perSim.hit(simId)) { req.resume(); return done(429, { error: 'too many requests' }, 'rate limited (simulator)', { 'retry-after': String(perSim.retryAfter(simId)) }); }
    keys.touch(v.key.id);

    /* the body, at most 64 KB, then on to the simulator on 127.0.0.1 */
    const chunks = [];
    let size = 0, over = false;
    req.on('data', d => {
      if (over) { return; }
      size += d.length;
      if (size > L.bodyBytes) { over = true; chunks.length = 0; done(413, { error: 'too large' }, 'body over ' + L.bodyBytes + ' bytes', { connection: 'close' }); } else { chunks.push(d); }
    });
    req.on('error', () => {});
    req.on('end', () => {
      if (over) { return; }
      const body = Buffer.concat(chunks);
      const headers = { host: '127.0.0.1:' + a.face.port };
      for (const h of FORWARD) { if (req.headers[h] != null) { headers[h] = req.headers[h]; } }
      if (req.headers['x-sim-authorization']) { headers.authorization = req.headers['x-sim-authorization']; }
      if (body.length) { headers['content-length'] = String(body.length); } else { delete headers['content-length']; }
      const up = http.request({ host: '127.0.0.1', port: a.face.port, method: req.method, path: a.upstreamPath + (u.search || ''), headers, timeout: L.timeoutMs }, r => {
        const out = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
        for (const [k, val] of Object.entries(r.headers)) { if (!DROP_BACK.has(k)) { out[k] = val; } }
        entry.status = r.statusCode;
        res.writeHead(r.statusCode, out);
        pipeline(r, res, e => {
          entry.ms = Date.now() - t0;
          if (e) { entry.reason = 'cut off: ' + e.message; totals.refused++; } else { totals.ok++; }
          record(entry);
        });
      });
      const total = setTimeout(() => { up.destroy(new Error('timeout')); }, L.timeoutMs);
      total.unref?.();
      up.on('timeout', () => up.destroy(new Error('timeout')));
      up.on('close', () => clearTimeout(total));
      up.on('error', e => {
        if (res.headersSent) { return; } /* the pipeline above ends and records it */
        if (e.message === 'timeout') { return done(504, { error: 'the simulator did not answer in time' }, 'timeout'); }
        done(502, { error: e.code === 'ECONNREFUSED' ? 'the simulator is not running' : 'the simulator did not answer' }, 'upstream: ' + (e.code || e.message));
      });
      up.end(body);
    });
  };

  async function startListener() {
    if (server) { return listening; }
    server = http.createServer(handler);
    server.requestTimeout = L.requestTimeoutMs;
    server.headersTimeout = Math.min(L.requestTimeoutMs, 10000);
    server.maxHeadersCount = 50;
    const p = settings().port;
    listening = new Promise((resolve, reject) => {
      server.once('error', e => { server = null; listening = null; reject(bad(e.code === 'EADDRINUSE' ? 'the cloud tunnel port ' + p + ' is in use: pick another in Cloud › Tunnel' : e.message, 409)); });
      server.listen(p, '127.0.0.1', () => resolve(server.address().port));
    });
    const got = await listening;
    log('[cloud] tunnel listener on http://127.0.0.1:' + got);
    return got;
  }
  async function stopListener() {
    if (!server) { return; }
    const s = server; server = null; listening = null;
    await new Promise(r => { s.close(() => r()); s.closeAllConnections?.(); });
    log('[cloud] tunnel listener stopped');
  }
  const listenPort = () => (server?.address()?.port) || null;
  /* where Fuuz calls: https://<hostname> with cloudflared, the listener with Local only; from settings only */
  const publicBase = () => {
    const p = prov();
    if (p.name === 'cloudflared') { return settings().hostname ? 'https://' + settings().hostname : null; }
    if (p.name === 'local') { const n = listenPort() || settings().port; return n ? 'http://127.0.0.1:' + n : null; }
    return p.status().url || null;
  };

  /* the listener and the tunnel run while anything is exposed */
  async function reconcile() {
    if (Object.keys(state.exposed).length) {
      const p = await startListener();
      await prov().start({ port: p });
    } else {
      await Promise.all(Object.values(providers).map(x => x.stop()));
      if (provider && typeof provider === 'object') { await provider.stop(); }
      await stopListener();
    }
  }

  function publicSim(s) {
    const why = whyNot(s), exp = state.exposed[s.id] || null;
    return { id: s.id, title: s.title, exposable: !why, why, exposed: !!exp, since: exp?.since || null, pinned: !!exp?.pinned, writes: exp?.writes || [],
      faces: why && why.startsWith('no cloud allowlist') ? [] : describeFaces(s), paths: facesFor(s).map(f => '/s/' + s.id + '/' + f.name + '/'),
      keys: keys.list().filter(k => k.sims.includes(s.id) && !k.revoked).length };
  }

  const api = {
    dir, logFile: path.join(dir, 'cloudflared.log'), keys, token, identity: { installId: ident.installId, publicKey: ident.publicKey },
    port: listenPort, settings, log: () => ring.slice(),
    provider: prov,
    status() {
      const exposed = Object.entries(state.exposed).map(([id, e]) => ({ id, title: simById(id)?.title || id, ...e }));
      const p = prov().status();
      return { exposed, anyExposed: exposed.length > 0, listener: { running: !!server, port: listenPort(), configuredPort: settings().port, url: listenPort() ? 'http://127.0.0.1:' + listenPort() : null },
        provider: p, hostname: p.url, base: publicBase(), totals: { ...totals }, limits: { ...L } };
    },
    /*
     * the tunnel test: GET <base>/s/<sim>/<face>/<path> with the key, from this process.
     * → { url, status, ms, contentType, snippet, ok, verdict, text, local }. The key is not logged or kept.
     */
    async test({ key, sim: simId, face: faceName, path: p = null } = {}) {
      const k = typeof key === 'string' ? key.trim() : '';
      if (!KEY_RE.test(k)) { throw bad('paste the whole key: it starts kojo_ and has no spaces'); }
      const sim = simById(String(simId || ''));
      if (!sim) { throw bad('no simulator ' + simId, 404); }
      if (!state.exposed[sim.id]) { throw bad(sim.id + ' is not exposed: switch it on first', 409); }
      const faces = facesFor(sim);
      const face = faceName ? faces.find(f => f.name === faceName) : faces[0];
      if (!face) { throw bad('no face ' + faceName + ' on ' + sim.id); }
      const rest = String(p ?? examplePath(face)).replace(/^\/+/, '');
      if (/[?#\s]/.test(rest) || rest.length > 300) { throw bad('the test path is a plain path, with no query'); }
      const a = allow({ sim, method: 'GET', rest: face.name + '/' + rest });
      if (!a.ok || a.write) { throw bad('the allowlist does not let GET ' + face.name + '/' + rest + ' through (' + (a.reason || 'a write') + ')'); }
      const base = publicBase();
      if (!base) { throw bad('the tunnel has no hostname yet: set it on the Tunnel tab', 409); }
      const url = base + '/s/' + sim.id + '/' + face.name + '/' + rest;
      const local = prov().name !== 'cloudflared';
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), L.testTimeoutMs);
      const t0 = Date.now(), testId = crypto.randomBytes(8).toString('hex');
      const seenBy = () => { const e = ring.find(x => x.testId === testId); return e ? { status: e.status, reason: e.reason } : null; };
      const out = (r, extra) => ({ url, ms: Date.now() - t0, local, ...extra, ...explainTest({ ...r, seen: seenBy(), local, timeoutS: Math.round(L.testTimeoutMs / 1000) }) });
      try {
        const r = await fetchImpl(url, { method: 'GET', redirect: 'manual', signal: ac.signal,
          headers: { authorization: 'Bearer ' + k, accept: '*/*', 'user-agent': 'Kojo-tunnel-test', 'x-kojo-selftest': selfTest, 'x-kojo-test-id': testId } });
        const text = await r.text();
        return out({ status: r.status, body: text.slice(0, 2000) }, { status: r.status, contentType: r.headers.get('content-type') || null, snippet: text.slice(0, 300) });
      } catch (e) {
        const error = ac.signal.aborted || e.name === 'AbortError' || e.name === 'TimeoutError' ? 'timeout' : String(e.cause?.code || e.code || e.message || 'network error').slice(0, 120);
        return out({ error }, { status: null, contentType: null, snippet: '' });
      } finally { clearTimeout(timer); }
    },
    async expose(simId, on = true, { pinned = true, writes = [] } = {}) {
      if (!on) {
        if (state.exposed[simId]) { delete state.exposed[simId]; save(); log('[cloud] ' + simId + ' is no longer exposed'); }
        await reconcile();
        return api.status();
      }
      const s = simById(simId);
      if (!s) { throw bad('no simulator ' + simId, 404); }
      const why = whyNot(s);
      if (why) { throw bad('not exposed: ' + why, 409); }
      const w = [...new Set((Array.isArray(writes) ? writes : []).map(String).filter(f => /^[A-Za-z0-9_.:-]{1,120}$/.test(f)))];
      state.exposed[simId] = { since: state.exposed[simId]?.since || new Date(now()).toISOString(), pinned: !!pinned, writes: w };
      save();
      log('[cloud] ' + simId + ' exposed to Fuuz cloud' + (pinned ? ' (pinned)' : '') + (w.length ? ', writes: ' + w.join(', ') : ''));
      try { await reconcile(); } catch (e) { delete state.exposed[simId]; save(); await reconcile().catch(() => {}); throw e; }
      return api.status();
    },
    issue(opts) {
      const r = keys.issue(opts);
      log('[cloud] issued key ' + r.record.id + ' (' + r.record.label + ') for ' + r.record.sims.join(', ') + ', ' + r.record.access + ', until ' + r.record.expires);
      return r;
    },
    revoke(id) { const r = keys.revoke(id); log('[cloud] revoked key ' + id + ' (' + r.label + ')'); return r; },
    rotate(id, opts) { const r = keys.rotate(id, opts); log('[cloud] rotated key ' + id + ' → ' + r.record.id + '; the old one works until ' + r.old.retireAt); return r; },
    async setSettings(patch) {
      const cur = { ...state.settings };
      if ('provider' in patch) { if (!['local', 'cloudflared'].includes(patch.provider)) { throw bad('the provider is local or cloudflared'); } cur.provider = patch.provider; }
      if ('cloudflaredPath' in patch) {
        const p = String(patch.cloudflaredPath || '').trim();
        if (p && !path.isAbsolute(p)) { throw bad('give the full path to the cloudflared binary'); }
        cur.cloudflaredPath = p || null;
      }
      if ('hostname' in patch) {
        const h = String(patch.hostname || '').trim().replace(/^https?:\/\//, '').replace(/\/+$/, '');
        if (h && !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(h)) { throw bad('the hostname looks like abc123.sims.fuuz.app'); }
        cur.hostname = h || null;
      }
      if ('port' in patch) {
        const n = Number(patch.port);
        if (!(Number.isInteger(n) && n >= 1024 && n <= 65535)) { throw bad('the tunnel port is 1024 to 65535'); }
        cur.port = n;
      }
      if (patch.token) { token.set(patch.token); } else if (patch.removeToken) { token.set(''); }
      /* with something exposed but no listener (its port was in use), every save tries again */
      const restart = Object.keys(state.exposed).length && (!server || cur.port !== state.settings.port || cur.provider !== state.settings.provider || 'token' in patch || 'cloudflaredPath' in patch);
      state.settings = cur; save();
      if (restart) { await Promise.all(Object.values(providers).map(x => x.stop())); await stopListener(); await reconcile(); }
      return api.status();
    },
    /* on start: exposures left from a crash end unless pinned; pinned ones come back. → the ids kept,
       for the app to start those simulators again */
    async init() {
      const before = Object.keys(state.exposed);
      state.exposed = Object.fromEntries(Object.entries(state.exposed).filter(([id, e]) => {
        const sim = simById(id), why = sim && whyNot(sim);
        if (e.pinned && why) { log('[cloud] ' + id + ' is no longer exposed: ' + why); }
        return e.pinned && !why;
      }));
      if (Object.keys(state.exposed).length !== before.length) { save(); }
      if (Object.keys(state.exposed).length) { try { await reconcile(); } catch (e) { log('[cloud] ' + e.message); } }
      return Object.keys(state.exposed);
    },
    /* on quit: everything stops; exposures end unless pinned */
    async shutdown() {
      const kept = Object.fromEntries(Object.entries(state.exposed).filter(([, e]) => e.pinned));
      if (Object.keys(kept).length !== Object.keys(state.exposed).length) { state.exposed = kept; save(); }
      keys.close();
      await Promise.all(Object.values(providers).map(x => x.stop()));
      if (provider && typeof provider === 'object') { await provider.stop(); }
      await stopListener();
    },

    /* /api/hub/cloud/*: parts after 'cloud'; the hub has already refused changes from elsewhere */
    async hub(req, parts, url, readBody) {
      const m = req.method;
      if (!parts.length && m === 'GET') {
        return { ...api.status(), install: api.identity, settings: { ...settings(), hasToken: token.has() },
          sims: sims().map(publicSim), keys: keys.list(), log: ring.slice(-Number(url.searchParams.get('log') || 100)).reverse() };
      }
      if (parts[0] === 'log' && m === 'GET') { return { log: ring.slice().reverse() }; }
      if (m !== 'POST') { throw bad('no such cloud call', 404); }
      const body = await readBody(req);
      if (parts[0] === 'expose') { return api.expose(String(body.sim || ''), body.on !== false, { pinned: body.pinned !== false, writes: body.writes || [] }); }
      if (parts[0] === 'keys' && parts.length === 1) { return api.issue({ label: body.label, sims: body.sims, access: body.access || 'read', days: body.days ?? 90 }); }
      if (parts[0] === 'keys' && parts[2] === 'revoke') { return { key: api.revoke(decodeURIComponent(parts[1])) }; }
      if (parts[0] === 'keys' && parts[2] === 'rotate') { return api.rotate(decodeURIComponent(parts[1]), { overlapHours: body.overlapHours ?? 24, days: body.days ?? 90 }); }
      if (parts[0] === 'settings') { await api.setSettings(body); return { ...api.status(), settings: { ...settings(), hasToken: token.has() } }; }
      if (parts[0] === 'test') { return api.test({ key: body.key, sim: body.sim, face: body.face, path: body.path ?? null }); }
      throw bad('no such cloud call', 404);
    }
  };
  return api;
}
