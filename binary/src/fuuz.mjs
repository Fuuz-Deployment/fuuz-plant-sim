/*
 * fuuz.mjs: the user's Fuuz tenant, as the home page shows it per simulator.
 *
 *   dashboard link   https://<tenant host><sim.json fuuz.dashboardRoute>
 *   install URL      the simulator's .fuuz package as a raw file URL, for Fuuz > Package Management >
 *                    Fuuz Packages > Manual Installation > Install From URL
 *   package state    InstalledPackage and its PackageInstallations, read with the tenant's API key
 *                    from the application GraphQL API (https://api.<tenant host>/application)
 *
 * The API key lives in <home>/fuuz-api-key, readable by this user only. It is sent only to the
 * tenant's API, never logged and never returned to the page.
 */
import fs from 'node:fs';
import path from 'node:path';

/* {dir}: the simulator's folder in its repository (package.json repository.directory, e.g. sims/apps/opcua-mes), where its .fuuz file is */
export const DEFAULT_PACKAGE_BASE = 'https://raw.githubusercontent.com/{owner}/{repo}/{ref}/{dir}';

/* a host the user typed, without scheme or path: "https://acme.fuuz.app/x" → "acme.fuuz.app" */
export function tenantHost(s) {
  const h = String(s || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase();
  if (!h) { return null; }
  if (!/^[a-z0-9.-]+(:\d+)?$/.test(h) || !URL.canParse('https://' + h)) { throw Object.assign(new Error('the tenant host is a name like acme.fuuz.app'), { status: 400 }); }
  return h;
}

/* a tenant { host, apiUrl? }: its GraphQL API */
export const apiUrl = t => { const host = t?.host; return (t?.apiUrl || (host ? 'https://api.' + host : null))?.replace(/\/+$/, '') || null; };
/* is it the same API server? Not when either address cannot be read */
export function sameServer(a, b) { try { return new URL(apiUrl(a)).origin === new URL(apiUrl(b)).origin; } catch { return false; } }
export const dashboardUrl = (host, route) => (host && route ? 'https://' + host + (route.startsWith('/') ? route : '/' + route) : null);
export const packageManagementUrl = host => (host ? 'https://' + host + '/system/configuration/installedPackages?component=ManualInstallation' : null);

/* "Plant Sim OPC UA Food Plant@1.3.4.fuuz" with every character a URL path needs escaped (space, ( ) + @ …) */
export function packageFileName(name, version) {
  return encodeURIComponent(name + '@' + version + '.fuuz').replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

/* the package URL from the base: {owner} {repo} {ref} are the simulator's source repository */
export function installUrl(base, src, pkg) {
  if (!pkg?.package || !pkg.packageVersion) { return null; }
  let b = (base || DEFAULT_PACKAGE_BASE).trim();
  if (src) { b = b.replace(/\{owner\}/g, src.owner).replace(/\{repo\}/g, src.repo).replace(/\{ref\}/g, src.ref || 'main').replace(/\{dir\}/g, src.dir ? src.dir.split('/').map(encodeURIComponent).join('/') + '/' : ''); }
  if (/\{(owner|repo|ref|dir)\}/.test(b)) { return null; }
  return b.replace(/\/*$/, '/') + packageFileName(pkg.package, pkg.packageVersion);
}

/* the simulator's GitHub repository from package.json, else Fuuz-Deployment/<folder> */
export function sourceRepo(pkgJson, dir) {
  const r = typeof pkgJson?.repository === 'string' ? pkgJson.repository : pkgJson?.repository?.url;
  const m = /github\.com[/:]([^/\s]+)\/([^/\s#]+?)(?:\.git)?(?:#.*)?$/i.exec(r || '');
  const sub = typeof pkgJson?.repository === 'object' && pkgJson.repository.directory ? String(pkgJson.repository.directory).replace(/^\/+|\/+$/g, '') : null;
  if (m) { return { owner: m[1], repo: m[2], ref: 'main', ...(sub ? { dir: sub } : {}) }; }
  const folder = path.basename(dir || '').replace(/@.*$/, '');
  return /^factory-sim-/.test(folder) ? { owner: 'Fuuz-Deployment', repo: folder, ref: 'main' } : null;
}

/*
 * does the package file exist at its install URL? A HEAD request in the background, remembered for
 * ttlMs, so the page never waits on GitHub: 'ok' | 'missing' | 'checking' | 'unknown' (not reachable, asked again
 * after retryMs: a busy moment, such as installing every simulator, must not hide it for ttlMs)
 */
export function urlChecker({ fetch = globalThis.fetch, ttlMs = 10 * 60000, retryMs = 30000, timeoutMs = 10000 } = {}) {
  const seen = new Map();
  return {
    status(url) {
      if (!url) { return null; }
      const c = seen.get(url);
      if (c && (c.state === 'checking' || Date.now() - c.at < (c.state === 'unknown' ? retryMs : ttlMs))) { return c.state; }
      seen.set(url, { state: c?.state && c.state !== 'checking' ? c.state : 'checking', at: Date.now() });
      fetch(url, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) })
        .then(r => (r.ok ? 'ok' : r.status === 404 ? 'missing' : 'unknown'), () => 'unknown')
        .then(state => seen.set(url, { state, at: Date.now() }));
      return seen.get(url).state;
    },
    clear() { seen.clear(); }
  };
}

/* -1, 0, 1 for x.y.z versions (missing parts are 0; anything after - or + is ignored) */
export function compareVersions(a, b) {
  const p = v => String(v || '').split(/[-+]/)[0].split('.').map(n => parseInt(n, 10) || 0);
  const x = p(a), y = p(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { if ((x[i] || 0) !== (y[i] || 0)) { return (x[i] || 0) < (y[i] || 0) ? -1 : 1; } }
  return 0;
}

export const PACKAGES_QUERY = `query KojoPackages($names: [String!]) {
  installedPackage(first: 500, where: { name: { _in: $names } }) {
    edges { node {
      name version
      currentInstallation { version packageInstallationStageId }
      packageInstallations(first: 1, orderBy: [{ field: createdAt, direction: desc }]) {
        edges { node { version createdAt packageInstallationStageId
          logs(first: 3, where: { packageInstallationLogTypeId: { _in: ["error", "fatal"] } }, orderBy: [{ field: createdAt, direction: desc }]) { edges { node { message } } }
        } }
      }
    } }
  }
}`;

const DONE = new Set(['completed', 'errored', 'uninstalled']);

/*
 * One package's state from its InstalledPackage node (or none), against the version the simulator
 * ships. The latest installation decides: a package can be "installed" while its last install
 * errored part way, which is failed.
 *   { state: 'not-installed' | 'installed' | 'installing' | 'failed', installed, expected, updateAvailable, error }
 */
export function packageState(node, expected) {
  if (!node) { return { state: 'not-installed', installed: null, expected, updateAvailable: false }; }
  const last = node.packageInstallations?.edges?.[0]?.node || null;
  const stage = last?.packageInstallationStageId || node.currentInstallation?.packageInstallationStageId || 'completed';
  /* InstalledPackage.version stays at the first install's version; the current installation has the live one */
  const installed = node.currentInstallation?.version || node.version || null;
  const base = { installed, expected, updateAvailable: !!(installed && expected && compareVersions(installed, expected) < 0) };
  if (stage === 'errored') {
    const msgs = (last?.logs?.edges || []).map(e => e.node.message).filter(Boolean);
    return { ...base, state: 'failed', failedVersion: last?.version || null, error: msgs[0] || 'the last installation errored (see Package Management in Fuuz)' };
  }
  if (stage === 'uninstalled') { return { ...base, state: 'not-installed', installed: null, updateAvailable: false }; }
  if (!DONE.has(stage)) { return { ...base, state: 'installing', stage }; }
  return { ...base, state: 'installed' };
}

/* an API key as the user pasted it, checked ('' for none) */
export function cleanKey(key) {
  const k = String(key || '').trim().replace(/^Bearer\s+/i, '');
  if (/\s/.test(k) || k.length > 4096) { throw Object.assign(new Error('that does not look like an API key'), { status: 400 }); }
  return k;
}

/* a tenant's API key file, this user only: <home>/fuuz-api-keys/<id> */
export const safeId = id => String(id).replace(/[^A-Za-z0-9_-]/g, '_');
export function keyStore(home, id) {
  const f = path.join(home, 'fuuz-api-keys', safeId(id));
  return {
    has: () => { try { return fs.statSync(f).size > 0; } catch { return false; } },
    get: () => { try { return fs.readFileSync(f, 'utf8').trim() || null; } catch { return null; } },
    set(key) {
      const k = cleanKey(key);
      if (!k) { fs.rmSync(f, { force: true }); return; }
      fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
      fs.writeFileSync(f, k, { mode: 0o600 });
      fs.chmodSync(f, 0o600);
    }
  };
}

/* a name no package has: with no package to ask about, the same request still tries the key */
const NO_PACKAGE = 'kojo:none';

/* the tenant's installed packages by name; throws a message that never contains the key */
export async function fetchPackages({ api, key, names, fetch = globalThis.fetch, timeoutMs = 15000 }) {
  let r;
  try {
    r = await fetch(api + '/application', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key }, body: JSON.stringify({ query: PACKAGES_QUERY, variables: { names: names.length ? names : [NO_PACKAGE] } }), signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) { throw new Error('could not reach ' + api + ': ' + (e.cause?.code || e.name || e.message)); }
  const text = await r.text();
  if (r.status === 401 || r.status === 403) { throw new Error('the tenant refused the API key (HTTP ' + r.status + ')'); }
  let j;
  try { j = JSON.parse(text); } catch { throw new Error(api + ' answered HTTP ' + r.status + ', not JSON'); }
  if (j.errors?.length) { throw new Error('Fuuz: ' + j.errors.map(e => e.message).join('; ').slice(0, 300)); }
  const out = {};
  for (const e of j.data?.installedPackage?.edges || []) { out[e.node.name] = e.node; }
  return out;
}

/*
 * package state per tenant, cached: the page asks every few seconds, each tenant is asked at most once
 * a minute. get(tenant, packageNames) → { connected, reason?, error?, at?, api?, packages: { name: node } }
 */
export function tenantStatus({ home, fetch = globalThis.fetch, ttlMs = 60000, waitMs = 2500 }) {
  const cache = new Map(), inflight = new Map();
  return {
    keys: id => keyStore(home, id),
    invalidate(id) { if (id == null) { cache.clear(); inflight.clear(); } else { cache.delete(id); inflight.delete(id); } },
    async get(t, pkgs, { refresh = false } = {}) {
      if (!t) { return { connected: false, reason: 'no tenant', packages: {} }; }
      const api = apiUrl(t), key = keyStore(home, t.id).get();
      if (!api || !key) { return { connected: false, reason: !t.host ? 'no tenant' : 'no API key', packages: {} }; }
      const names = [...new Set(pkgs.filter(Boolean))].sort();
      const sig = api + '|' + names.join('|');
      const c = cache.get(t.id);
      if (!refresh && c && c.sig === sig && Date.now() - c.at < ttlMs) { return c.value; }
      if (!inflight.has(t.id)) {
        const read = (async () => {
          try { return { connected: true, api, at: new Date().toISOString(), packages: await fetchPackages({ api, key, names, fetch }) }; }
          catch (e) { return { connected: false, reason: 'error', error: e.message, api, packages: {} }; }
        })().then(value => {
          /* the key or address changed meanwhile (invalidate): not this answer */
          if (inflight.get(t.id) === read) { inflight.delete(t.id); cache.set(t.id, { sig, at: Date.now(), value }); }
          return value;
        });
        inflight.set(t.id, read);
      }
      /* a slow or unreachable tenant does not hold up the page: the last answer, or "reading", until this one is in */
      if (refresh) { return inflight.get(t.id); }
      if (c && c.sig === sig) { return c.value; }
      let timer;
      const wait = new Promise(r => { timer = setTimeout(() => r({ connected: false, reason: 'reading…', packages: {} }), waitMs); });
      return Promise.race([inflight.get(t.id), wait]).finally(() => clearTimeout(timer));
    }
  };
}
