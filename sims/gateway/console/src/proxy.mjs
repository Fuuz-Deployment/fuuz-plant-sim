/*
 * proxy.mjs: where the shared sims gateway reaches Fuuz, as PURE functions plus a small file store.
 *
 * A Fuuz device gateway reaches the API at "api." + the host it is paired to. That works for the
 * standard Fuuz cloud (pair to acme.fuuz.app, the gateway calls api.acme.fuuz.app). A self-hosted or
 * developer Fuuz often serves its API at another name (api-<host>…), and after sign-in the tenant can
 * hand out an internal host the gateway then calls too. Those names never resolve on a customer PC.
 *
 * In "proxy" mode the console writes:
 *   Caddyfile   a Caddy site per name the gateway builds, forwarding to the real API / app hosts
 *               (websockets included), with certificates from Caddy's own local CA (`tls internal`);
 *               the gateway trusts that CA through NODE_EXTRA_CA_CERTS.
 *   hosts       those names → the proxy's plant-floor address, read by the stack's DNS (CoreDNS
 *               `hosts` plugin, reloaded every few seconds); the gateway uses that DNS.
 * Caddy runs with --watch, so a saved change is live in seconds, with no restart.
 * In "direct" mode both files are emptied (one placeholder site keeps the local CA in place).
 *
 * netctl's WAN cut blocks the same names (cloudHosts), so "cut the uplink" also cuts a proxied Fuuz.
 */
import fs from 'node:fs';
import path from 'node:path';

export const MODES = ['direct', 'proxy'];
/* The placeholder site that makes Caddy create its local CA even in direct mode, so the gateway's
   NODE_EXTRA_CA_CERTS file exists from the first start (Node reads it only when it starts). */
export const PLACEHOLDER = 'sims-proxy.internal';

const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
const clean = v => String(v ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');

export const DEFAULTS = Object.freeze({ mode: 'direct', pairHost: '', upstreamApi: '', upstreamApp: '', internalHost: '' });

/* Validate a settings body. Returns normalised settings or throws (400 message). */
export function parseSettings(body) {
  if (!body || typeof body !== 'object') { throw new Error('body must be a JSON object'); }
  const mode = body.mode ?? 'direct';
  if (!MODES.includes(mode)) { throw new Error("mode must be 'direct' or 'proxy'"); }
  if (mode === 'direct') { return { ...DEFAULTS }; }
  const s = {
    mode,
    pairHost: clean(body.pairHost),
    upstreamApi: clean(body.upstreamApi),
    upstreamApp: clean(body.upstreamApp),
    internalHost: clean(body.internalHost)
  };
  if (!s.pairHost) { throw new Error('pairHost is required: the Fuuz address you sign in to on the gateway'); }
  if (!s.upstreamApi) { throw new Error('upstreamApi is required: the host that really serves the Fuuz API'); }
  if (!s.upstreamApp) { s.upstreamApp = s.pairHost; }
  for (const k of ['pairHost', 'upstreamApi', 'upstreamApp', 'internalHost']) {
    if (s[k] && !HOST.test(s[k])) { throw new Error(k + ' is not a host name: ' + s[k]); }
  }
  return s;
}

/* The names the gateway builds and the proxy answers to. */
export function proxiedNames(s) {
  if (s.mode !== 'proxy') { return { api: [], app: [] }; }
  const api = [...new Set(['api.' + s.pairHost, 'api.' + s.upstreamApi, s.internalHost && 'api.' + s.internalHost].filter(Boolean))];
  const app = s.internalHost ? [s.internalHost] : [];
  return { api, app };
}

/* Every host netctl should block first when the WAN is cut. */
export function cloudHosts(s) {
  if (s.mode !== 'proxy') { return []; }
  const { api, app } = proxiedNames(s);
  return [...new Set([...api, ...app, s.upstreamApi, s.upstreamApp])];
}

/* Caddy hands every *.ts.net name to Tailscale's certificate manager, even with `tls internal`, and that fails here
   (no tailscaled in the container), so a Tailscale-hosted dev Fuuz got a TLS alert. An explicit manager replaces that
   default: NO_CERT answers 204 (no certificate), and Caddy then issues from its local CA as for any other name. */
export const NO_CERT = 'http://127.0.0.1:2021/no-cert';
const site = (names, body) => `${names.join(', ')} {\n\ttls internal {\n\t\tget_certificate http ${NO_CERT}\n\t}\n${body}}\n`;
const noCertSite = 'http://127.0.0.1:2021 {\n\trespond 204\n}\n';
/* Timeouts, so a dead upstream connection fails instead of hanging the gateway. Restarting the gateway mid-request left
   Caddy holding a pooled connection that never answered: the gateway's next sync waited on it forever, at "Beginning
   gateway configuration synchronization", until the proxy was restarted. Idle connections are dropped after 30 s, a
   request that gets no response headers in 120 s fails (the gateway retries; generous, so a slow but working sync or
   upload is never cut), and a connect gives up after 10 s.
   Socket.IO's websocket is not affected: its upgrade answers at once, and the timeout covers only the headers. */
export const UPSTREAM_TIMEOUTS = Object.freeze({ dial: '10s', responseHeader: '120s', keepalive: '30s' });
const upstream = host => `\treverse_proxy https://${host} {\n\t\theader_up Host ${host}\n\t\ttransport http {\n\t\t\ttls_server_name ${host}\n`
  + `\t\t\tdial_timeout ${UPSTREAM_TIMEOUTS.dial}\n\t\t\tresponse_header_timeout ${UPSTREAM_TIMEOUTS.responseHeader}\n`
  + `\t\t\tkeepalive ${UPSTREAM_TIMEOUTS.keepalive}\n\t\t}\n\t}\n`;

export function caddyfile(s) {
  const head = `# Written by the sims gateway console (${s.mode} mode). Edit on its Fuuz connection page, not here.\n{\n\tlocal_certs\n\tskip_install_trust\n}\n\n`;
  const placeholder = site([PLACEHOLDER], '\trespond "sims gateway proxy" 200\n');
  if (s.mode !== 'proxy') { return head + noCertSite + '\n' + placeholder; }
  const { api, app } = proxiedNames(s);
  let out = head + noCertSite + '\n' + placeholder + '\n' + site(api, upstream(s.upstreamApi));
  /* Only the API host serves the Socket.IO bus: on the app host /subscription returns the web app. */
  if (app.length) { out += '\n' + site(app, `\thandle /subscription* {\n${upstream(s.upstreamApi).replace(/^\t/gm, '\t\t')}\t}\n\thandle {\n${upstream(s.upstreamApp).replace(/^\t/gm, '\t\t')}\t}\n`); }
  return out;
}

export function hostsFile(s, proxyIp) {
  const head = '# Written by the sims gateway console: names the gateway resolves to the proxy.\n';
  const { api, app } = proxiedNames(s);
  return head + [...api, ...app].map(n => `${proxyIp} ${n}`).join('\n') + '\n';
}

/* The store: settings.json + the two generated files in CONFIG_DIR (a volume shared with Caddy and CoreDNS). */
export function createProxyStore({ dir = process.env.PROXY_CONFIG_DIR || '', proxyIp = process.env.PROXY_IP || '172.30.0.241', fsx = fs } = {}) {
  const file = dir && path.join(dir, 'settings.json');
  let settings = { ...DEFAULTS };
  if (file) {
    try { settings = parseSettings(JSON.parse(fsx.readFileSync(file, 'utf8'))); } catch { settings = { ...DEFAULTS }; }
  }
  function write(s) {
    if (!dir) { throw new Error('PROXY_CONFIG_DIR is not set: the console cannot change the proxy here'); }
    fsx.mkdirSync(dir, { recursive: true });
    /* a proxy site without its DNS name is harmless, a DNS name without a site is not (TLS alert): so the sites go live
       first when names are added (proxy mode), and last when they are removed (direct). Each file is swapped in whole,
       so Caddy and CoreDNS never read half of one. */
    const put = (name, text) => { const f = path.join(dir, name); fsx.writeFileSync(f + '.next', text); fsx.renameSync(f + '.next', f); };
    const sites = () => put('Caddyfile', caddyfile(s));
    const names = () => put('hosts', hostsFile(s, proxyIp));
    if (s.mode === 'proxy') { sites(); names(); } else { names(); sites(); }
    put('settings.json', JSON.stringify(s, null, 2) + '\n');
  }
  return {
    get: () => ({ ...settings, names: proxiedNames(settings), cloudHosts: cloudHosts(settings), proxyIp, writable: Boolean(dir) }),
    set(body) { const s = parseSettings(body); write(s); settings = s; return this.get(); },
    /* make sure the files exist on first start (Caddy and CoreDNS read them) */
    init() { if (dir) { try { write(settings); } catch (e) { return e; } } return null; },
    cloudHosts: () => cloudHosts(settings)
  };
}
