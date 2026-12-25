/*
 * release.mjs: install, update and remove simulators from the suite's release (one Fuuz Kōjō release carries every
 * simulator). The release has a listing, sims.json (sims/install/build-sims.mjs), and one archive per simulator:
 *
 *   https://github.com/<repo>/releases/latest/download/sims.json        (or .../releases/download/v<suite>/sims.json)
 *   { schemaVersion: 1, suite, commit, repo, base, built, node, sims: [{ id, title, short, version, ui, ports, needs,
 *     bundles, env, fuuz, start, folder, archive, url, size, sha256, … }] }
 *
 * Installing one: download its archive, check size and sha256, unpack into <home>/sims/<id>.tmp-<pid> (one top folder),
 * then move that folder to <home>/sims/<id>. An update stops the simulator, moves the old folder aside to
 * <id>.old-<pid>, moves the new one in and deletes the old one, so there is never a second copy for findSims to pick.
 * Other folders in <home>/sims with the same simulator (a release from before the suite, factory-sim-*) are replaced the
 * same way. Removing deletes <home>/sims/<id>; its data (<home>/sim-data/<id>) stays unless asked.
 *
 * Fuuz's own release signs its listing: sims.json.sig, next to it, an Ed25519 signature over sims.json's bytes. From
 * that repository a listing without a valid one is refused, so someone who can only change the release's files cannot
 * make a computer run theirs (the listing has every archive's sha256). Other sources are the user's own choice and are
 * shown as not signed by Fuuz.
 *
 * The source (Settings, SIMS_RELEASE_REPO): a GitHub repository owner/name (its latest release), owner/name@<suite>
 * (pinned), an https URL of a sims.json, or a sims.json on disk (archives next to it: a local build). Without one: the
 * latest release, or for a release candidate its own (defaultReleaseSource): "latest" is never a release candidate.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compareVersions } from './fuuz.mjs';
import { RELEASE_KEYS } from './release-keys.mjs';
import { pidAlive } from './leftover.mjs';
import { extractTarGz } from '../../sims/install/sims-archive.mjs';

export const DEFAULT_RELEASE_REPO = 'Fuuz-Deployment/factory-simulation-suite';
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
/* folders an install or update leaves for a moment: never a simulator */
export const isWorkFolder = name => WORK.test(name);
const WORK = /^(.+)\.(tmp|old)-(\d+)(-\d+)?$/;

/*
 * At start: what an install that was cut off (a crash, power) left in <home>/sims. The old copy goes back when the new
 * one never arrived; everything else is deleted. Folders of a Kōjō that still runs are left alone.
 */
export async function recoverInstalls({ home, log = () => {} }) {
  const dir = path.join(home, 'sims');
  let names;
  try { names = fs.readdirSync(dir); } catch { return; }
  const work = names.map(n => WORK.exec(n)).filter(m => m && !(+m[3] !== process.pid && pidAlive(+m[3])));
  const spare = [];
  for (const m of work.sort((a, b) => (a[4] || '').length - (b[4] || '').length)) {
    const from = path.join(dir, m[0]), to = path.join(dir, m[1]);
    if (m[2] === 'old' && !fs.existsSync(to) && fs.existsSync(path.join(from, 'install', 'sim.json'))) {
      try { fs.renameSync(from, to); log('[release] an update of ' + m[1] + ' was cut off: its old version is back'); continue; } catch (e) { log('[release] could not put ' + m[1] + ' back: ' + e.message); continue; }
    }
    spare.push(from);
  }
  for (const d of spare) { await rmrf(d).catch(e => log('[release] could not delete ' + d + ': ' + e.message)); }
}

/* where simulators come from when nothing is set */
export function defaultReleaseSource(version = '') {
  return process.env.SIMS_RELEASE_REPO || DEFAULT_RELEASE_REPO + (/^\d+\.\d+\.\d+-rc\.\d+$/.test(version) ? '@' + version : '');
}

/* where the listing is: { kind: 'github' | 'url' | 'file', listing, label } */
export function releaseSource(src) {
  const s = String(src || '').trim() || defaultReleaseSource();
  const gh = /^([\w.-]+)\/([\w.-]+?)(?:@v?([\w.+-]+))?$/.exec(s);
  if (gh && !/^[a-z]:$/i.test(gh[1]) && !s.startsWith('.')) {
    const [, owner, repo, pin] = gh;
    return { kind: 'github', repo: owner + '/' + repo, pin: pin || null, label: owner + '/' + repo + (pin ? ' v' + pin : ' (latest)'),
      listing: 'https://github.com/' + owner + '/' + repo + '/releases/' + (pin ? 'download/v' + pin : 'latest/download') + '/sims.json' };
  }
  /* a GitHub release's listing by its URL is that repository's release */
  const byUrl = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/releases\/(?:latest\/download|download\/v([\w.+-]+))\/sims\.json$/i.exec(s);
  if (byUrl) { return releaseSource(byUrl[1] + (byUrl[2] ? '@' + byUrl[2] : '')); }
  if (/^https:\/\//i.test(s)) { return { kind: 'url', listing: s, label: s }; }
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//i.test(s)) { return { kind: 'url', listing: s, label: s }; }
  if (path.isAbsolute(s)) { const f = /\.json$/i.test(s) ? s : path.join(s, 'sims.json'); return { kind: 'file', listing: f, label: f }; }
  throw bad('the release source is a GitHub repository (owner/name, owner/name@1.2.3), an https URL of a sims.json, or a folder or sims.json on this computer');
}

/* the listing, checked: only the fields fuuz-sim uses, ids that are folder names, archives as https or local files */
export function checkListing(j) {
  if (!j || j.schemaVersion !== 1 || !Array.isArray(j.sims)) { throw new Error('not a simulator listing (sims.json schemaVersion 1)'); }
  for (const s of j.sims) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(s.id || '')) { throw new Error('sims.json: bad simulator id ' + JSON.stringify(s.id)); }
    if (s.archive && !/^[\w.@+-]+\.tar\.gz$/.test(s.archive)) { throw new Error('sims.json ' + s.id + ': bad archive name'); }
    if (s.sha256 && !/^[0-9a-f]{64}$/.test(s.sha256)) { throw new Error('sims.json ' + s.id + ': bad sha256'); }
  }
  return j;
}

/* must this source's listing be signed? Fuuz's own repository only, also when it is given as a URL */
export function mustBeSigned(source) {
  const own = DEFAULT_RELEASE_REPO.toLowerCase();
  if (source.kind === 'github') { return source.repo.toLowerCase() === own; }
  if (source.kind !== 'url') { return false; }
  const u = new URL(source.listing);
  let p = u.pathname;
  try { p = decodeURIComponent(p); } catch { /* as written */ }
  return /(^|\.)github(usercontent)?\.com\.?$/i.test(u.hostname) && ('/' + p.toLowerCase().split('/').filter(Boolean).join('/') + '/').includes('/' + own + '/');
}

/* does sig (the text of sims.json.sig: one base64 signature a line, one per signing key) sign bytes with one of keys? */
export function signedBy(bytes, sig, keys = RELEASE_KEYS) {
  const sigs = String(sig || '').split('\n').map(l => Buffer.from(l.trim(), 'base64')).filter(s => s.length === 64).slice(0, 8);
  return keys.some(k => { const key = crypto.createPublicKey({ key: Buffer.from(k, 'base64'), format: 'der', type: 'spki' }); return sigs.some(s => crypto.verify(null, bytes, key, s)); });
}

/* where an archive comes from: its url (a pinned release), else next to the listing */
export function archiveLocation(source, entry) {
  if (!entry.archive || !entry.sha256 || !entry.size) { return null; }
  if (source.kind === 'file') { return { file: path.join(path.dirname(source.listing), entry.archive) }; }
  if (entry.url && /^https:\/\//.test(entry.url)) { return { url: entry.url }; }
  return { url: new URL(entry.archive, source.listing).href };
}

/* the release folder a simulator was installed from: install/release.json { id, version, suite, commit, built } */
export function installedRelease(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'install', 'release.json'), 'utf8')); } catch { return null; }
}

/* suite versions x.y.z and x.y.z-rc.N, in release order: 1.0.0-rc.2 < 1.0.0-rc.10 < 1.0.0 */
function compareSuites(a, b) {
  const rc = v => { const m = /-rc\.(\d+)$/.exec(v); return m ? +m[1] : Infinity; };
  return compareVersions(a, b) || Math.sign(rc(a) - rc(b)) || 0;
}

/*
 * what the listing offers an installed simulator (rel = its install/release.json): 'version' (a higher version, or no
 * release.json), 'build' (the same version with other files: a release that changed it without raising its version) or
 * null. Releases up to 1.0.0-rc.2 have no content hash: there a later suite counts as another build.
 */
export function updateKind(entry, suite, rel) {
  if (!rel) { return 'version'; }
  const c = compareVersions(entry.version, rel.version);
  if (c) { return c > 0 ? 'version' : null; }
  const newer = suite && rel.suite ? compareSuites(suite, rel.suite) : 0;
  if (newer < 0) { return null; }
  if (entry.content && rel.content) { return entry.content === rel.content ? null : 'build'; }
  return newer > 0 ? 'build' : null;
}

/* Windows keeps a folder busy for a moment after its process ends (antivirus, the indexer): a few tries */
async function retry(fn, tries = 20) {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e) { if (i >= tries || !['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY'].includes(e.code)) { throw e; } await new Promise(r => setTimeout(r, 250)); }
  }
}
const rmrf = p => retry(() => fs.promises.rm(p, { recursive: true, force: true, maxRetries: 3 }));

/* the loopback addresses a simulator binds (198.18.0.x and the like in its env) that this computer does not have */
export function missingLoopback(env = {}, ifaces = os.networkInterfaces()) {
  const have = new Set(Object.values(ifaces).flat().filter(Boolean).map(a => a.address));
  const ips = [...new Set(Object.entries(env).filter(([k]) => /BIND|ADVERTISE_IP/.test(k)).map(([, v]) => v).filter(v => /^\d+\.\d+\.\d+\.\d+$/.test(v) && v !== '0.0.0.0' && !v.startsWith('127.')))];
  return ips.filter(ip => !have.has(ip));
}
/* how to add one (as sims/install/README.md): administrator / sudo */
export function loopbackCommands(ip, platform = process.platform) {
  if (platform === 'win32') { return { add: "New-NetIPAddress -InterfaceAlias 'Loopback Pseudo-Interface 1' -IPAddress " + ip + ' -PrefixLength 32 -SkipAsSource $true', remove: 'Remove-NetIPAddress -IPAddress ' + ip + ' -Confirm:$false', shell: 'PowerShell as administrator', keeps: true }; }
  if (platform === 'darwin') { return { add: 'sudo ifconfig lo0 alias ' + ip + '/32', remove: 'sudo ifconfig lo0 -alias ' + ip, shell: 'Terminal', keeps: false }; }
  return { add: 'sudo ip addr add ' + ip + '/32 dev lo', remove: 'sudo ip addr del ' + ip + '/32 dev lo', shell: 'a terminal', keeps: false };
}
export const BROKER = { project: 'fuuz-sims-broker', port: 1883, file: 'broker.compose.yml', up: 'docker network create --subnet 172.30.0.0/24 plant-floor\ndocker compose -p fuuz-sims-broker -f broker.compose.yml up -d', rawUrl: 'https://raw.githubusercontent.com/Fuuz-Deployment/fuuz-plant-sim/main/sims/broker/install/docker-compose.yml' };

/*
 * The installer: listing() reads (and remembers for ttlMs) the release's sims.json; install(id) and remove(id) work in
 * the background or at once, jobs() says how far each one is. manager = the SimManager (sims(), stop(), procs).
 */
export function releaseInstaller({ home, manager, source = () => null, fetch = globalThis.fetch, keys = RELEASE_KEYS, version = '', ttlMs = 10 * 60000, errorTtlMs = 30000, log = () => {} }) {
  const simsDir = path.join(home, 'sims');
  let cache = null;
  const jobs = new Map();
  let unpacking = Promise.resolve(); /* one archive at a time: each is in memory, unpacked */

  async function listing({ refresh = false } = {}) {
    const src = releaseSource(source());
    if (!refresh && cache && cache.key === src.listing && Date.now() - cache.at < (cache.value.error ? errorTtlMs : ttlMs)) { return cache.value; }
    let value;
    try {
      const get = url => fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(20000) });
      const bytes = src.kind === 'file' ? fs.readFileSync(src.listing) : await get(src.listing).then(async r => {
        if (!r.ok) { throw new Error(r.status === 404 ? 'no release listing at ' + src.listing + ' (404): no release with simulators yet?' : 'the release listing answered ' + r.status); }
        return Buffer.from(await r.arrayBuffer());
      });
      const signed = mustBeSigned(src);
      if (signed) {
        const r = await get(src.listing + '.sig');
        if (!r.ok && r.status !== 404) { throw new Error('the release listing\'s signature answered ' + r.status); }
        if (!r.ok) { throw new Error('the list of simulators in ' + src.label + ' is not signed, so nothing is installed from it (releases before 1.0.0-rc.5 have no signature)'); }
        if (!signedBy(bytes, await r.text(), keys)) { throw new Error('the list of simulators in ' + src.label + ' does not have a valid Fuuz signature, so nothing is installed from it. Check again in a few minutes; if it stays, tell Fuuz'); }
      }
      const list = checkListing(JSON.parse(bytes.toString('utf8')));
      /* a signed listing of another release put in this one's place */
      if (signed && src.pin && list.suite !== src.pin) { throw new Error('the list of simulators in ' + src.label + ' is the one of ' + list.suite + ', so nothing is installed from it'); }
      /* an old signed listing put in the latest release's place: "latest" is never older than a full release of this app */
      if (signed && !src.pin && /^\d+\.\d+\.\d+$/.test(version) && version !== '0.0.0' && !(list.suite && compareSuites(list.suite, version) >= 0)) { throw new Error('the list of simulators in ' + src.label + ' is the one of ' + (list.suite || 'an unknown release') + ', older than this app (' + version + '), so nothing is installed from it'); }
      value = { source: src, listing: list, signed, error: null, at: new Date().toISOString() };
    } catch (e) {
      value = { source: src, listing: null, error: e.code === 'ENOENT' ? 'no ' + src.listing : e.name === 'TimeoutError' ? 'the release listing did not answer: ' + src.listing : e.message, at: new Date().toISOString() };
    }
    cache = { key: src.listing, at: Date.now(), value };
    return value;
  }

  /* each listed simulator with what is installed: { entry, installed: { dir, version, suite, from } | null, update: updateKind } */
  async function available(opts) {
    const l = await listing(opts);
    const have = new Map(manager.sims().map(s => [s.id, s]));
    const sims = (l.listing?.sims || []).map(e => {
      const s = have.get(e.id), rel = s ? installedRelease(s.dir) : null;
      const installed = s ? { dir: s.dir, version: rel?.version || null, suite: rel?.suite || null, from: s.from || 'release', managed: isMine(s.dir) } : null;
      return { ...e, installed, update: installed && installed.from !== 'suite' ? updateKind(e, l.listing.suite, rel) : null, job: jobs.get(e.id) || null };
    });
    return { source: l.source, signed: !!l.signed, error: l.error, suite: l.listing?.suite || null, built: l.listing?.built || null, node: l.listing?.node || null, at: l.at, sims };
  }

  const isMine = dir => path.dirname(path.resolve(dir)) === path.resolve(simsDir);
  const running = id => { const rec = manager.procs.get(id); return !!rec && !rec.exit; };

  /* how the program that was there ended says nothing about the one there now */
  const forgetExit = id => { if (manager.procs.get(id)?.exit) { manager.procs.delete(id); } };

  async function download(src, entry, job) {
    const at = archiveLocation(src, entry);
    if (!at) { throw bad('the listing has no archive for ' + entry.id); }
    let buf;
    if (at.file) { buf = fs.readFileSync(at.file); job.received = buf.length; } else {
      const r = await fetch(at.url, { redirect: 'follow', signal: AbortSignal.timeout(15 * 60000) });
      if (!r.ok) { throw new Error('downloading ' + entry.archive + ': ' + r.status); }
      const parts = [];
      job.received = 0;
      for await (const c of r.body) { parts.push(c); job.received += c.length; if (job.received > entry.size) { throw new Error(entry.archive + ' is bigger than the listing says (' + entry.size + ' bytes)'); } }
      buf = Buffer.concat(parts);
    }
    job.stage = 'verifying';
    if (buf.length !== entry.size) { throw new Error(entry.archive + ': ' + buf.length + ' bytes, the listing says ' + entry.size); }
    const sum = crypto.createHash('sha256').update(buf).digest('hex');
    if (sum !== entry.sha256) { throw new Error(entry.archive + ': sha256 ' + sum + ' does not match the listing (' + entry.sha256 + ')'); }
    return buf;
  }

  /* unpack and check, next to the installed copy: { tmp, unpacked } */
  function unpack(entry, buf, job) {
    job.stage = 'unpacking';
    const mine = unpacking.then(() => unpackNow(entry, buf));
    unpacking = mine.catch(() => {});
    return mine;
  }
  async function unpackNow(entry, buf) {
    fs.mkdirSync(simsDir, { recursive: true });
    const tmp = path.join(simsDir, entry.id + '.tmp-' + process.pid);
    await rmrf(tmp);
    try {
      await extractTarGz(buf, tmp);
      const tops = fs.readdirSync(tmp);
      if (tops.length !== 1) { throw new Error(entry.archive + ' has ' + tops.length + ' top folders, not one'); }
      const unpacked = path.join(tmp, tops[0]);
      const sim = JSON.parse(fs.readFileSync(path.join(unpacked, 'install', 'sim.json'), 'utf8'));
      if (sim.id !== entry.id) { throw new Error(entry.archive + ' holds ' + sim.id + ', not ' + entry.id); }
      return { tmp, unpacked };
    } catch (e) { await rmrf(tmp).catch(() => {}); throw e; }
  }

  /* swap it in; the old copies (same id in <home>/sims) go aside and are deleted, or come back when it fails */
  async function swap(entry, unpacked) {
    const dest = path.join(simsDir, entry.id);
    const old = manager.sims().filter(s => s.id === entry.id && isMine(s.dir)).map(s => s.dir);
    if (fs.existsSync(dest) && !old.includes(dest)) { old.push(dest); }
    const aside = [];
    try {
      for (const [i, d] of old.entries()) { const a = path.join(simsDir, entry.id + '.old-' + process.pid + (i ? '-' + i : '')); await retry(() => fs.renameSync(d, a)); aside.push([a, d]); }
      await retry(() => fs.renameSync(unpacked, dest));
    } catch (e) {
      for (const [a, d] of aside) { await retry(() => fs.renameSync(a, d)).catch(x => log('[release] could not put ' + d + ' back: ' + x.message)); }
      throw e;
    }
    for (const [a] of aside) { await rmrf(a).catch(e => log('[release] could not delete ' + a + ': ' + e.message)); }
    return { dir: dest, replaced: old };
  }

  function install(id) {
    if (jobs.get(id)?.active) { return jobs.get(id); }
    const job = { id, action: 'install', active: true, stage: 'listing', received: 0, size: null, error: null, started: new Date().toISOString() };
    const run = (async () => {
      const l = await listing();
      if (!l.listing) { throw bad(l.error || 'no release listing'); }
      const entry = l.listing.sims.find(s => s.id === id);
      if (!entry) { throw bad('the release has no simulator ' + id, 404); }
      const s = manager.sims().find(x => x.id === id);
      if (s?.from === 'suite') { throw bad(id + ' runs from the suite checkout (' + s.dir + '): the release is not used while the checkout has it', 409); }
      if (s && !isMine(s.dir)) { throw bad(id + ' is installed in ' + s.dir + ', a folder fuuz-sim does not manage', 409); }
      Object.assign(job, { action: s ? 'update' : 'install', version: entry.version, from: s ? installedRelease(s.dir)?.version || null : null, size: entry.size, stage: 'downloading' });
      const buf = await download(l.source, entry, job);
      const work = await unpack(entry, buf, job);
      let done, restartError = null;
      try {
        if (s) {
          /* listening, but not ours: someone else runs it from this folder */
          if (!running(id) && await manager.uiUp(s)) { throw bad(id + ' is running, started outside fuuz-sim: stop it, then update', 409); }
          job.restart = running(id);
          job.stage = 'stopping'; await manager.stop(id, { forget: false });
        }
        job.stage = 'installing';
        done = await swap(entry, work.unpacked);
        forgetExit(id);
      } finally {
        await rmrf(work.tmp).catch(() => {});
        /* it ran before: it runs again, the new version or, when the swap failed, the old one */
        if (job.restart) { await manager.start(id).catch(e => { restartError = e.message; log('[release] ' + id + ' did not start again: ' + e.message); }); }
      }
      if (restartError) { job.error = 'installed, but did not start again: ' + restartError; }
      Object.assign(job, { stage: 'done', active: false, dir: done.dir, replaced: done.replaced, finished: new Date().toISOString() });
      log('[release] ' + job.action + ' ' + id + ' ' + entry.version + ' -> ' + done.dir);
    })().catch(e => { Object.assign(job, { stage: 'failed', active: false, error: e.message, status: e.status || 500 }); log('[release] ' + id + ': ' + e.message); });
    job.done = run;
    jobs.set(id, job);
    return job;
  }

  /* stop it and delete its folder in <home>/sims; its data only when asked */
  async function remove(id, { data = false } = {}) {
    if (jobs.get(id)?.active) { throw bad(id + ' is being installed', 409); }
    const s = manager.sims().find(x => x.id === id);
    if (!s) { throw bad('no simulator ' + id, 404); }
    if (s.from === 'suite') { throw bad(id + ' runs from the suite checkout: remove the checkout in Settings instead', 409); }
    if (!isMine(s.dir)) { throw bad(id + ' is in ' + s.dir + ', a folder fuuz-sim did not install it to: delete it yourself', 409); }
    const rec = manager.procs.get(id);
    if ((!rec || rec.exit) && await manager.uiUp(s)) { throw bad(id + ' is running, started outside fuuz-sim: stop it first', 409); }
    await manager.stop(id);
    const dirs = manager.sims().filter(x => x.id === id && isMine(x.dir)).map(x => x.dir);
    /* moved aside first, so nothing finds or starts a half-deleted simulator; a .tmp- folder left by a crash is deleted at the next start */
    for (const [i, d] of dirs.entries()) {
      const aside = path.join(simsDir, id + '.tmp-' + process.pid + '-' + (i + 1));
      await rmrf(aside);
      await retry(() => fs.renameSync(d, aside));
      await rmrf(aside);
    }
    if (data) { await rmrf(manager.dataDir(id)); }
    jobs.delete(id);
    forgetExit(id);
    log('[release] removed ' + id + (data ? ' and its data' : ''));
    return { removed: dirs, data: data ? manager.dataDir(id) : null };
  }

  return { listing, available, install, remove, jobs: () => Object.fromEntries([...jobs].map(([k, j]) => [k, { ...j, done: undefined }])), invalidate: () => { cache = null; } };
}
