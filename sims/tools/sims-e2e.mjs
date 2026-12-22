#!/usr/bin/env node
/*
 * sims-e2e.mjs: install, test and uninstall every Factory Simulation Suite simulator the way the fuuz-sim app runs it,
 * several times, and read every device its Fuuz package names from a container set up like the shared Fuuz gateway.
 *
 *   node tools/sims-e2e.mjs [--cycles 3] [--all-at-once] [--only <repo|id,...>] [--from git|github] [--root <dir>]
 *                           [--host-ip <ip>] [--work <dir>] [--out <file.json>] [--no-fetch] [--plan]
 *                           [--hold <minutes>] [--built <folders>] [--rounds <n>] [--every <seconds>] [--fail-on-growth]
 *                           [--new-client-cert]
 *
 * Sources (tools/sims-e2e.json): a simulator moved into this repo ({ app: <id> }) runs from sims/apps/<id> of this
 * checkout as it is, with the sims/ workspace's node_modules (`npm ci` in sims/ once if they are missing). One still in
 * its own repo ({ repo, ref }) runs at its branch, copied into <work>/src (git archive of origin/<ref> from <root>/<repo>,
 * or the branch's tarball from GitHub with --from github) and `npm ci`-ed once per commit; the repos' folders are only read.
 * --built <folders> runs each app from <folders>/<id> instead: the release folders install/build-sims.mjs makes
 * (--folders), compiled JavaScript with their own node_modules, started with plain node from outside the repo, as the
 * fuuz-sim app runs a simulator from the suite's release. The devices are read from the same Fuuz packages.
 * Each cycle, one simulator at a time:
 *   install    `node <start script>` with install/sim.json's env, UI_PORT=<ui> and STATE_FILE in a fresh data folder, as
 *              the fuuz-sim app starts it; health on the ui port (sim.json health, default /api/health) answers 200;
 *              every port in sim.json ports listens (on 127.0.0.1, or on the fixed address its env binds, e.g. the
 *              EtherNet/IP PLCs on 198.18.0.x)
 *   test       every device in its Fuuz package, reached from a container on plant-floor with the gateway's DNS and
 *              extra_hosts (sims/gateway/install/docker-compose.yml), as the gateway's driver reaches it: OPC UA (the
 *              device's security, endpoint checked, every subscribed node read twice), Modbus TCP (every subscribed
 *              block), EtherNet/IP (every subscribed tag with pycomm3 and pylogix), MQTT (a live message on every
 *              subscription at the device's broker), HTTP Client (the calls its flows make), Open Protocol (MID 0001 and
 *              0060), plus tools/sims-e2e.json's extras. Every read must be Good / non-error; a device that cannot be
 *              reached fails
 *   uninstall  the simulator's process stopped (its children must stop with it), its ports free, the data folder
 *              deleted, no test container left
 * --all-at-once adds one cycle with every simulator running together (all ports at once) and every device read.
 * --hold <minutes> keeps that all-at-once cycle running for so long after the reads before uninstalling, so the Fuuz
 * gateway's devices can be checked against live simulators (--cycles 0 --all-at-once --hold 30 runs only that).
 * --rounds <n> makes the all-at-once cycle a short soak: every device is read n times, one read round every
 * --every <seconds> (default 60). After each round the open files (macOS, Linux) or handles (Windows) of each
 * simulator's process tree are counted (tools/proc-stats.mjs); the results carry the series and its trend, and the
 * table shows base -> last for each simulator, marked GROWING when it rose more than max(10, rounds / 2), as a leak of
 * one per round does. --fail-on-growth fails such a simulator. (--cycles 0 --all-at-once --only omron-nx --rounds 60
 * --every 30: half an hour of read rounds.)
 * Each round also counts the certificate files in the simulator's pki/trusted folders (trustedCerts in the results).
 * The client keeps one OPC UA client certificate for the whole run (<work>/client-pki-<pid>, copied into each client
 * container and deleted at the end), as a gateway does: a new certificate per read round grew the simulators' trusted
 * certificate folders. --new-client-cert makes a new one for every client container instead (the old behaviour), to
 * check that a simulator stays flat even so.
 *
 * Writes the per-simulator results to --out (default <work>/sims-e2e-<time>.json) and prints a table. Exit 0 when all
 * passed. Docker output is read back with `docker logs` (an ssh session on Windows drops an attached container's output).
 * --plan prints what would be read for each simulator and exits.
 */
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openHandles, handleTrend } from './proc-stats.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SIMS = path.resolve(HERE, '..');
const REPO = path.resolve(SIMS, '..');
const WIN = process.platform === 'win32';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

/* ============================== pure parts (tested in tools/test/sims-e2e.test.mjs) ============================== */

/* the config file: { sims: [ { app, source?, calls?, extra?, startTimeoutSec? } | { repo, ref, calls?, … } ] }.
   app: the simulator's folder under sims/apps (it runs from this checkout); source: where its code came from (a note).
   A parsed entry always has repo (for an app: apps/<id>) and ref (for an app: HEAD). */
export function parseConfig(json) {
  const c = typeof json === 'string' ? JSON.parse(json) : json;
  if (!c || !Array.isArray(c.sims) || !c.sims.length) { throw new Error('sims-e2e config: sims must be a non-empty list'); }
  const seen = new Set();
  return c.sims.map((s, i) => {
    const where = `sims[${i}]`;
    if (s.app !== undefined) {
      if (typeof s.app !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/.test(s.app)) { throw new Error(`${where}: app must be a folder name under sims/apps`); }
      if (s.ref !== undefined) { throw new Error(`${where} (${s.app}): an app runs from this checkout; it has no ref`); }
      s = { ...s, repo: 'apps/' + s.app, ref: 'HEAD' };
    } else {
      if (typeof s.repo !== 'string' || !/^[A-Za-z0-9._-]+$/.test(s.repo)) { throw new Error(`${where}: repo must be a repository name`); }
      if (typeof s.ref !== 'string' || !/^[A-Za-z0-9._/-]+$/.test(s.ref)) { throw new Error(`${where} (${s.repo}): ref must be a branch name`); }
    }
    if (seen.has(s.repo)) { throw new Error(`${where}: ${s.repo} is listed twice`); }
    seen.add(s.repo);
    for (const [dev, calls] of Object.entries(s.calls || {})) {
      if (!Array.isArray(calls) || !calls.every(x => x && typeof x.method === 'string' && typeof x.path === 'string' && x.path.startsWith('/'))) { throw new Error(`${where} (${s.repo}): calls.${dev} must be a list of { method, path: "/..." }`); }
    }
    for (const x of s.extra || []) { if (!x || typeof x.id !== 'string' || typeof x.kind !== 'string') { throw new Error(`${where} (${s.repo}): every extra needs an id and a kind`); } }
    if (s.startTimeoutSec !== undefined && !(Number(s.startTimeoutSec) > 0)) { throw new Error(`${where} (${s.repo}): startTimeoutSec must be a positive number`); }
    return { repo: s.repo, ref: s.ref, ...(s.app ? { app: s.app, source: s.source || null } : {}), calls: s.calls || {}, extra: s.extra || [], startTimeoutSec: Number(s.startTimeoutSec) || 120 };
  });
}

/* ${NAME} -> env.NAME, in every string of a value; a name the env does not have is an error */
export function subst(v, env) {
  if (typeof v === 'string') { return v.replace(/\$\{([A-Z][A-Z0-9_]*)\}/g, (_, k) => { if (env[k] === undefined) { throw new Error(`\${${k}}: not in the simulator's env`); } return env[k]; }); }
  if (Array.isArray(v)) { return v.map(x => subst(x, env)); }
  if (v && typeof v === 'object') { return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, subst(x, env)])); }
  return v;
}

/* the regular files of a tar archive (a .fuuz is a gzipped tar of definition.json, manifest.json, package-data.json) */
export function untar(buf) {
  const files = [];
  for (let off = 0; off + 512 <= buf.length;) {
    const h = buf.subarray(off, off + 512);
    if (h.every(b => b === 0)) { break; }
    const str = (a, b) => h.subarray(a, b).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(str(124, 136).trim() || '0', 8);
    const type = String.fromCharCode(h[156] || 48);
    const name = [str(345, 500), str(0, 100)].filter(Boolean).join('/').replace(/^\.\//, '');
    if (type === '0' || type === '\0') { files.push({ name, data: buf.subarray(off + 512, off + 512 + size) }); }
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}
export function readPackage(file) {
  const files = untar(zlib.gunzipSync(fs.readFileSync(file)));
  const pd = files.find(f => f.name.endsWith('package-data.json'));
  if (!pd) { throw new Error(`${path.basename(file)}: no package-data.json`); }
  return JSON.parse(pd.data.toString('utf8'));
}

/* the JSON array that starts at s[i] (balanced brackets, strings skipped) */
function arrayAt(s, i) {
  let depth = 0, inStr = false, esc = false;
  for (let j = i; j < s.length; j++) {
    const c = s[j];
    if (inStr) { if (esc) { esc = false; } else if (c === '\\') { esc = true; } else if (c === '"') { inStr = false; } continue; }
    if (c === '"') { inStr = true; } else if (c === '[') { depth++; } else if (c === ']' && --depth === 0) { return s.slice(i, j + 1); }
  }
  return null;
}
const literal = t => { if (typeof t !== 'string') { return undefined; } try { return JSON.parse(t); } catch { return undefined; } };

/* every device subscription the package creates: package records, or the list in its subscriptions flow's setContext
   ({ "want": [$filter([ ...records... ], ...)] }) */
export function packageSubscriptions(pd) {
  const subs = (pd.data || []).filter(d => d.modelName === 'DeviceSubscription').flatMap(d => d.payload);
  for (const fl of pd.dataFlows || []) {
    for (const n of fl.version?.flow?.nodes || []) {
      const t = n.data?.transform;
      if (n.type !== 'setContext' || typeof t !== 'string') { continue; }
      for (let i = t.indexOf('$filter(['); i >= 0; i = t.indexOf('$filter([', i + 1)) {
        const arr = literal(arrayAt(t, i + 8));
        if (Array.isArray(arr)) { subs.push(...arr.filter(s => s && s.deviceGatewayDeviceId && s.deviceSubscriptionTypeId)); }
      }
    }
  }
  return subs;
}

/* HTTP requests the flows make through a device with literal values (executeDeviceFunction nodes) */
export function literalCalls(pd, deviceId) {
  const calls = [];
  for (const fl of pd.dataFlows || []) {
    for (const n of fl.version?.flow?.nodes || []) {
      if (!/^executeDeviceFunction/.test(n.type) || literal(n.data?.deviceIdTransform) !== deviceId || literal(n.data?.functionIdTransform) !== 'HTTPRequest') { continue; }
      const q = n.data.requestTransform || {};
      const method = literal(q.type), p = literal(q.path), rt = literal(q.responseType);
      if (typeof method !== 'string' || typeof p !== 'string') { continue; }
      const body = q.data === undefined ? undefined : literal(q.data);
      if (q.data !== undefined && body === undefined) { continue; }
      calls.push({ method, path: p, ...(body === undefined ? {} : { body }), expect: rt === 'json' ? 'json' : 'ok', flow: fl.header?.name });
    }
  }
  const seen = new Set();
  return calls.filter(c => { const k = c.method + ' ' + c.path + ' ' + JSON.stringify(c.body); if (seen.has(k)) { return false; } seen.add(k); return true; });
}

const isLocalUrl = u => { try { return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(new URL(u).hostname); } catch { return false; } };
const basic = (env, name) => { const first = String(env[name] || '').split(',')[0].split(':'); if (first.length < 2) { throw new Error(`basicAuthFromEnv: ${name} has no USER:password`); } return 'Basic ' + Buffer.from(first[0] + ':' + first[1]).toString('base64'); };

/* what the e2e client reads for one simulator: { devices: [ { id, kind, target, ... } ], problems: [ ... ] } */
export function planFor({ cfg, simJson, pkg, env }) {
  const devices = [], problems = [];
  const subs = pkg ? packageSubscriptions(pkg) : [];
  const subsOf = id => subs.filter(s => s.deviceGatewayDeviceId.split('.').slice(1).join('.') === id || s.deviceGatewayDeviceId === id);
  const records = pkg ? (pkg.data || []).filter(d => d.modelName === 'Device').flatMap(d => d.payload) : [];
  for (const dev of records) {
    const c = dev.configuration || {}, s = subsOf(dev.id), base = { id: dev.id, driver: dev.deviceDriverId };
    const extraCalls = cfg.calls?.[dev.id] || [];
    switch (dev.deviceDriverId) {
      case 'opcuaClient': {
        const nodes = [...new Set(s.flatMap(x => x.configuration?.nodes || []))];
        if (!nodes.length) { problems.push(`${dev.id}: the package subscribes to no node`); }
        devices.push({ ...base, kind: 'opcua', target: c.endpoint, endpoint: c.endpoint, securityMode: c.securityMode, securityPolicy: c.securityPolicy, applicationName: c.applicationName, nodes });
        break;
      }
      case 'modbusTCP': {
        const blocks = s.map(x => x.configuration).filter(Boolean).map(b => ({ registerType: b.registerType, address: b.address, length: b.length }));
        if (!blocks.length) { problems.push(`${dev.id}: the package subscribes to no register block`); }
        devices.push({ ...base, kind: 'modbus', target: `${c.host}:${c.port}`, host: c.host, port: Number(c.port), unitId: c.unitId ?? c.unit ?? 1, blocks });
        break;
      }
      case 'ethernetIpPlc': {
        /* scope: a program-scoped tag (the driver reads Program:<scope>.<tag>) */
        const tags = s.map(x => x.configuration).filter(x => x && x.tag).map(x => ({ tag: x.scope ? `Program:${x.scope}.${x.tag}` : x.tag, type: x.type }));
        if (!tags.length) { problems.push(`${dev.id}: the package subscribes to no tag`); }
        devices.push({ ...base, kind: 'eip', target: `${c.ip}:44818 slot ${c.slot ?? 0}`, ip: c.ip, slot: c.slot ?? 0, tags });
        break;
      }
      case 'mqttClient': {
        const ms = s.map(x => ({ id: x.id, topics: x.configuration?.topics || [] })).filter(x => x.topics.length);
        if (!ms.length) { problems.push(`${dev.id}: the package subscribes to no topic`); }
        devices.push({ ...base, kind: 'mqtt', target: c.brokerUrl, brokerUrl: c.brokerUrl, subs: ms });
        break;
      }
      case 'HTTPClient': {
        if (isLocalUrl(c.baseUrl)) { devices.push({ ...base, kind: 'local', target: c.baseUrl, note: 'calls the gateway itself (its HTTP Server ingest), not the simulator' }); break; }
        const calls = [...(pkg ? literalCalls(pkg, dev.id) : []), ...extraCalls];
        if (!calls.length) { problems.push(`${dev.id}: no HTTP call known (none literal in the flows, none in sims-e2e.json calls)`); }
        devices.push({ ...base, kind: 'http', target: c.baseUrl, baseUrl: c.baseUrl, headers: c.headers || {}, calls });
        break;
      }
      case 'HTTPServer':
        devices.push({ ...base, kind: 'local', target: `gateway :${c.port}`, note: 'an HTTP Server on the gateway (the ingest of the flows), not the simulator' });
        break;
      case 'tcpSocket':
        devices.push({ ...base, kind: /openprotocol/i.test(c.dataFlowId || '') ? 'openprotocol' : 'tcp', target: `${c.host}:${c.port}`, host: c.host, port: Number(c.port) });
        break;
      default:
        problems.push(`${dev.id}: no client for driver ${dev.deviceDriverId}`);
    }
  }
  for (const id of Object.keys(cfg.calls || {})) { if (!records.some(r => r.id === id)) { problems.push(`sims-e2e.json calls.${id}: the package has no such device`); } }
  for (const x of cfg.extra || []) {
    const e = subst(x, env);
    if (e.basicAuthFromEnv) { e.headers = { ...(e.headers || {}), Authorization: basic(env, e.basicAuthFromEnv) }; delete e.basicAuthFromEnv; }
    if (e.port !== undefined) { e.port = Number(e.port); }
    e.target = e.target || e.baseUrl || e.endpoint || (e.host ? `${e.host}:${e.port}` : e.api);
    devices.push({ ...e, extra: true });
  }
  if (!devices.length) { problems.push('nothing to test: no package device and no extra'); }
  if (simJson.fuuz?.package && !pkg) { problems.push(`sim.json names the package ${simJson.fuuz.package}@${simJson.fuuz.packageVersion}, not found`); }
  return { devices, problems };
}

/* the command the app starts: package.json scripts.start when it is `node <file> ...`, else node <main> */
export function startCommand(pkgJson) {
  const s = pkgJson.scripts?.start;
  const m = typeof s === 'string' ? /^node\s+(.+)$/.exec(s.trim()) : null;
  if (m) { return m[1].split(/\s+/).map(a => a.replace(/^"(.*)"$/, '$1')); }
  if (pkgJson.main) { return [pkgJson.main]; }
  throw new Error('package.json has no start script of the form `node <file>` and no main');
}

/* the addresses a simulator's ports may listen on: 127.0.0.1 and the fixed IPv4 addresses its env binds */
export function listenHosts(env) {
  const ips = Object.entries(env).filter(([k]) => /BIND|ADVERTISE_IP/.test(k)).map(([, v]) => v).filter(v => /^\d+\.\d+\.\d+\.\d+$/.test(v) && v !== '0.0.0.0');
  return ['127.0.0.1', ...new Set(ips)];
}

/* ============================== host side ============================== */

function args() {
  const a = process.argv.slice(2);
  const opt = (f, d) => (a.includes(f) ? a[a.indexOf(f) + 1] : d);
  const defRoot = path.basename(path.dirname(REPO)) === '.wt' ? path.dirname(path.dirname(REPO)) : path.dirname(REPO);
  return {
    cycles: Number(opt('--cycles', 3)), allAtOnce: a.includes('--all-at-once'), only: opt('--only', ''), from: opt('--from', ''),
    root: opt('--root', defRoot), hostIp: opt('--host-ip', ''), work: opt('--work', path.join(os.tmpdir(), 'sims-e2e')),
    out: opt('--out', ''), fetch: !a.includes('--no-fetch'), plan: a.includes('--plan'), hold: Number(opt('--hold', 0)), built: opt('--built', ''), config: opt('--config', path.join(HERE, 'sims-e2e.json')),
    rounds: Math.max(1, Number(opt('--rounds', 1)) || 1), every: Math.max(1, Number(opt('--every', 60)) || 60), failOnGrowth: a.includes('--fail-on-growth'),
    newClientCert: a.includes('--new-client-cert')
  };
}

function sh(cmd, argv, opts = {}) {
  const r = spawnSync(cmd, argv, { encoding: 'utf8', maxBuffer: 1 << 28, windowsHide: true, ...opts });
  return { code: r.status ?? -1, out: (r.stdout || '') + (r.stderr || '') + (r.error ? r.error.message : '') };
}
const docker = (argv, opts) => sh('docker', argv, opts);
const TAR = WIN ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';

/* the simulator's source at its branch, unpacked and npm-ci'd once per commit */
async function prepare(sim, o) {
  if (sim.app) { return o.built ? prepareBuilt(sim, o) : prepareApp(sim); }
  let sha, tarFile;
  const dl = path.join(o.work, 'dl'); fs.mkdirSync(dl, { recursive: true });
  const repoDir = path.join(o.root, sim.repo);
  const from = o.from || (fs.existsSync(path.join(repoDir, '.git')) ? 'git' : 'github');
  if (from === 'git') {
    if (o.fetch) { const f = sh('git', ['-C', repoDir, 'fetch', '-q', 'origin', sim.ref]); if (f.code) { throw new Error(`git fetch ${sim.repo} ${sim.ref}: ${f.out.trim()}`); } }
    const r = sh('git', ['-C', repoDir, 'rev-parse', `origin/${sim.ref}`]);
    if (r.code) { throw new Error(`${sim.repo}: no origin/${sim.ref}: ${r.out.trim()}`); }
    sha = r.out.trim();
  } else {
    const r = await fetch(`https://api.github.com/repos/Fuuz-Deployment/${sim.repo}/commits/${encodeURIComponent(sim.ref)}`, { headers: { accept: 'application/vnd.github.sha' } });
    if (!r.ok) { throw new Error(`${sim.repo}@${sim.ref}: GitHub HTTP ${r.status}`); }
    sha = (await r.text()).trim();
  }
  const dir = path.join(o.work, 'src', `${sim.repo}@${sha.slice(0, 12)}`);
  if (fs.existsSync(path.join(dir, '.sims-e2e-ready'))) { return { dir, sha, from }; }
  fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
  tarFile = path.join(dl, `${sim.repo}-${sha.slice(0, 12)}.tar${from === 'github' ? '.gz' : ''}`);
  if (from === 'git') {
    const r = sh('git', ['-C', repoDir, 'archive', '--format=tar', '-o', tarFile, sha]);
    if (r.code) { throw new Error(`git archive ${sim.repo}: ${r.out}`); }
    const x = sh(TAR, ['-xf', tarFile, '-C', dir]);
    if (x.code) { throw new Error(`tar ${sim.repo}: ${x.out}`); }
  } else {
    const r = await fetch(`https://codeload.github.com/Fuuz-Deployment/${sim.repo}/tar.gz/${sha}`);
    if (!r.ok) { throw new Error(`${sim.repo}@${sha}: tarball HTTP ${r.status}`); }
    fs.writeFileSync(tarFile, Buffer.from(await r.arrayBuffer()));
    const x = sh(TAR, ['-xzf', tarFile, '-C', dir, '--strip-components=1']);
    if (x.code) { throw new Error(`tar ${sim.repo}: ${x.out}`); }
  }
  fs.rmSync(tarFile, { force: true });
  const ci = sh(WIN ? 'npm.cmd' : 'npm', ['ci', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: dir, shell: WIN });
  if (ci.code) { throw new Error(`npm ci ${sim.repo}: ${ci.out.slice(-1500)}`); }
  fs.writeFileSync(path.join(dir, '.sims-e2e-ready'), sha + '\n');
  return { dir, sha, from };
}

/* a simulator in this repo: sims/apps/<id> as checked out, on the sims/ workspace's node_modules */
let workspaceReady = false;
function prepareApp(sim) {
  const dir = path.join(SIMS, 'apps', sim.app);
  if (!fs.existsSync(path.join(dir, 'package.json'))) { throw new Error(`${sim.repo}: no package.json (is the simulator in this checkout?)`); }
  if (!workspaceReady && !fs.existsSync(path.join(SIMS, 'node_modules', '@fuuz-sims', 'sdk'))) {
    log('npm ci in sims/ (the workspace has no node_modules yet)');
    const ci = sh(WIN ? 'npm.cmd' : 'npm', ['ci', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: SIMS, shell: WIN });
    if (ci.code) { throw new Error(`npm ci in sims/: ${ci.out.slice(-1500)}`); }
  }
  workspaceReady = true;
  const head = sh('git', ['-C', REPO, 'rev-parse', 'HEAD']).out.trim();
  const dirty = sh('git', ['-C', REPO, 'status', '--porcelain', '--', path.relative(REPO, dir)]).out.trim() ? '+dirty' : '';
  return { dir, sha: head + dirty, from: 'checkout' };
}

/* a simulator from the suite's release: <built>/<id> as install/build-sims.mjs made it */
function prepareBuilt(sim, o) {
  const dir = path.resolve(o.built, sim.app);
  if (!fs.existsSync(path.join(dir, 'install', 'release.json'))) { throw new Error(`${sim.app}: ${dir} is not a release folder (no install/release.json; node install/build-sims.mjs --folders ${o.built})`); }
  if (!fs.existsSync(path.join(dir, 'node_modules'))) { throw new Error(`${sim.app}: ${dir} has no node_modules`); }
  const rel = JSON.parse(fs.readFileSync(path.join(dir, 'install', 'release.json'), 'utf8'));
  return { dir, sha: (rel.commit || 'unknown') + '+built', from: 'built' };
}

function loadSim(sim, src) {
  const simJson = JSON.parse(fs.readFileSync(path.join(src.dir, 'install', 'sim.json'), 'utf8'));
  const pkgJson = JSON.parse(fs.readFileSync(path.join(src.dir, 'package.json'), 'utf8'));
  let pkgFile = null;
  if (simJson.fuuz?.package) {
    const name = `${simJson.fuuz.package}@${simJson.fuuz.packageVersion}.fuuz`;
    /* the package's one home is its app folder (sims/apps/<id>/); a release folder carries no .fuuz, so a built one
       reads its app folder's, as from the checkout; a simulator still in its own repo has it at that repo's root */
    for (const p of [path.join(src.dir, name), ...(sim.app ? [path.join(SIMS, 'apps', sim.app, name)] : [])]) { if (fs.existsSync(p)) { pkgFile = p; break; } }
  }
  const pkg = pkgFile ? readPackage(pkgFile) : null;
  const env = { ...(simJson.env || {}), UI_PORT: String(simJson.ui) };
  const plan = planFor({ cfg: sim, simJson, pkg, env });
  return { simJson, pkgJson, pkgFile, pkgWhere: pkgFile ? (sim.app ? sim.repo : 'repo root') : 'none', env, plan, cmd: startCommand(pkgJson) };
}

const canConnect = (host, port, ms = 1500) => new Promise(res => {
  const s = net.connect({ host, port });
  const done = v => { clearTimeout(t); s.destroy(); res(v); };
  const t = setTimeout(() => done(false), ms);
  s.once('connect', () => done(true)); s.once('error', () => done(false));
});
async function listening(port, hosts) { for (const h of hosts) { if (await canConnect(h, port)) { return h; } } return null; }

/* pid -> { ppid, start, name }, every process on this computer. start (the creation time) tells a process from a later
   one that got its pid: Windows reuses pids within seconds */
function processTable() {
  const m = new Map();
  if (WIN) {
    const r = sh('powershell', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $(if ($_.CreationDate) { $_.CreationDate.ToString(\'yyyyMMddHHmmssfff\') } else { 0 }) $($_.Name)" }']);
    for (const l of r.out.split(/\r?\n/)) { const [p, pp, st, ...n] = l.trim().split(' '); if (+p) { m.set(+p, { ppid: +pp, start: Number(st), name: n.join(' ') }); } }
  } else {
    const r = sh('ps', ['-A', '-o', 'pid=,ppid=,lstart=,comm=']);
    for (const l of r.out.split('\n')) { const x = l.trim().split(/\s+/); if (+x[0]) { m.set(+x[0], { ppid: +x[1], start: Date.parse(x.slice(2, 7).join(' ')) || 0, name: x.slice(7).join(' ') }); } }
  }
  return m;
}
/* a process's tree. A child must be younger than its parent: Windows keeps a parent pid after that parent is gone, so
   an old process whose creator's pid was reused by the simulator would otherwise look like its child */
export function descendants(pid, table) {
  const out = [], q = [pid];
  while (q.length) {
    const p = q.shift(), born = table.get(p)?.start ?? 0;
    for (const [c, v] of table) { if (v.ppid === p && v.start >= born && !out.some(x => x.pid === c)) { out.push({ pid: c, name: v.name, start: v.start }); q.push(c); } }
  }
  return out;
}
/* the same process still running: same pid, creation time and name */
const stillRunning = (procs, table = processTable()) => procs.filter(k => { const t = table.get(k.pid); return t && t.start === k.start && t.name === k.name; });
const killHard = pid => { if (WIN) { sh('taskkill', ['/PID', String(pid), '/T', '/F']); } else { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } } };

async function waitHealth(url, ms, proc) {
  const t0 = Date.now(); let last = '';
  while (Date.now() - t0 < ms) {
    if (proc.exitCode !== null || proc.signalCode !== null) { throw new Error(`exited (${proc.exitCode ?? proc.signalCode}) before health answered`); }
    try { const r = await fetch(url, { signal: AbortSignal.timeout(3000) }); if (r.status === 200) { return Date.now() - t0; } last = 'HTTP ' + r.status; } catch (e) { last = e.cause?.code || e.message; }
    await sleep(500);
  }
  throw new Error(`${url} did not answer 200 in ${ms / 1000} s (last: ${last})`);
}

/* install: start it as the app would; returns the running instance */
async function install(s, o, tag) {
  const data = fs.mkdtempSync(path.join(o.work, `data-${s.simJson.id}-`));
  const logFile = path.join(o.work, 'logs', `${tag}-${s.simJson.id}.log`);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const busy = [];
  for (const p of s.simJson.ports) { const h = await listening(p, listenHosts(s.env)); if (h) { busy.push(`${h}:${p}`); } }
  if (busy.length) { fs.rmSync(data, { recursive: true, force: true }); throw new Error(`ports in use before install: ${busy.join(' ')}`); }
  const out = fs.openSync(logFile, 'w');
  const t0 = Date.now();
  const proc = spawn(process.execPath, s.cmd, {
    cwd: s.src.dir, stdio: ['ignore', out, out], windowsHide: true, detached: !WIN,
    env: { ...process.env, ...s.simJson.env, UI_PORT: String(s.simJson.ui), STATE_FILE: path.join(data, 'config.json') }
  });
  fs.closeSync(out);
  const inst = { s, proc, data, logFile, t0 };
  inst.healthMs = await waitHealth(`http://127.0.0.1:${s.simJson.ui}${s.simJson.health || '/api/health'}`, s.cfg.startTimeoutSec * 1000, proc);
  const missing = [];
  for (const p of s.simJson.ports) { if (!(await listening(p, listenHosts(s.env)))) { missing.push(p); } }
  if (missing.length) { await sleep(3000); for (const p of [...missing]) { if (await listening(p, listenHosts(s.env))) { missing.splice(missing.indexOf(p), 1); } } }
  inst.missing = missing;
  return inst;
}

/* uninstall: stop the process (its children must go with it), ports free, data folder deleted */
async function uninstall(inst) {
  const notes = [];
  const kids = inst.proc.pid ? descendants(inst.proc.pid, processTable()) : [];
  if (inst.proc.exitCode === null && inst.proc.signalCode === null) {
    if (WIN) { inst.proc.kill(); } else { try { process.kill(inst.proc.pid, 'SIGTERM'); } catch { /* gone */ } }
    for (let i = 0; i < 60 && inst.proc.exitCode === null && inst.proc.signalCode === null; i++) { await sleep(250); }
    if (inst.proc.exitCode === null && inst.proc.signalCode === null) { notes.push('did not stop in 15 s: killed'); killHard(inst.proc.pid); await sleep(500); }
  }
  /* children (InfluxDB for the historian) must stop with it: the guard or the exit handlers stop them */
  let left = stillRunning(kids);
  for (let i = 0; i < 20 && left.length; i++) { await sleep(1000); left = stillRunning(left); }
  if (left.length) {
    notes.push(`children still running 20 s after it stopped: ${left.map(k => `${k.name} ${k.pid}`).join(', ')} (killed)`);
    for (const k of stillRunning(left)) { killHard(k.pid); }
  }
  let busy = [];
  for (let i = 0; i < 30; i++) {
    busy = [];
    for (const p of inst.s.simJson.ports) { const h = await listening(p, listenHosts(inst.s.env), 800); if (h) { busy.push(`${h}:${p}`); } }
    if (!busy.length) { break; }
    await sleep(500);
  }
  if (busy.length) { notes.push(`ports still listening: ${busy.join(' ')}`); }
  try { fs.rmSync(inst.data, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 }); } catch (e) { notes.push('data folder: ' + e.message); }
  if (fs.existsSync(inst.data)) { notes.push('data folder left: ' + inst.data); }
  return { ok: !notes.length, children: kids.map(k => k.name), notes };
}

/* ------------------------------ the gateway-like client container ------------------------------ */
const IMAGE = 'sims-e2e-client:1';
const DOCKERFILE = `FROM node:22-slim
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-pip && rm -rf /var/lib/apt/lists/*
RUN pip3 install --no-cache-dir --break-system-packages pycomm3==1.2.16 pylogix==1.1.7 "python-snap7>=3,<4"
WORKDIR /opt/e2e
RUN npm init -y >/dev/null && npm install --no-audit --no-fund node-opcua@2.186.15 mqtt@5.16.1 && rm -rf /root/.npm
ENV NODE_PATH=/opt/e2e/node_modules
WORKDIR /e2e
`;
function ensureImage() {
  if (!docker(['image', 'inspect', IMAGE]).code) { return; }
  log(`building ${IMAGE} (node 22, node-opcua, mqtt, pycomm3, pylogix, python-snap7)`);
  const r = docker(['build', '-t', IMAGE, '-'], { input: DOCKERFILE });
  if (r.code) { throw new Error('docker build: ' + r.out.slice(-2000)); }
}

/* the gateway's network settings, read from its compose file so the test follows it */
function gatewayNet(o) {
  const compose = fs.readFileSync(path.join(SIMS, 'gateway', 'install', 'docker-compose.yml'), 'utf8');
  const dns = /dns:\s*\[([\d.]+)\]/.exec(compose)?.[1];
  let hostIp = o.hostIp;
  if (!hostIp && WIN && !/Docker Desktop/i.test(docker(['info', '--format', '{{.OperatingSystem}}']).out)) {
    /* a Docker engine inside WSL: host-gateway is the WSL VM, Windows is the WSL switch's address */
    hostIp = Object.entries(os.networkInterfaces()).find(([n]) => /WSL/i.test(n))?.[1]?.find(a => a.family === 'IPv4')?.address || '';
  }
  const hosts = [...(/extra_hosts:\s*\[([^\]]*)\]/.exec(compose)?.[1] || '').matchAll(/"([^"]+)"/g)].map(m => (hostIp ? m[1].replace(/host-gateway$/, hostIp) : m[1]));
  const ins = docker(['network', 'inspect', 'plant-floor']);
  if (ins.code) { throw new Error('no plant-floor network: install the shared gateway and broker first (sims/install/README.md)'); }
  const useDns = dns && ins.out.includes(`"${dns}/`) ? dns : null;
  return { dns: useDns, hosts, hostIp };
}

let runSeq = 0;
async function readDevices(planSims, o, gw) {
  const name = `sims-e2e-${process.pid}-${++runSeq}`;
  const dir = fs.mkdtempSync(path.join(o.work, 'client-'));
  for (const f of ['sims-e2e-client.cjs', 'sims-e2e-client.py']) { fs.copyFileSync(path.join(HERE, f), path.join(dir, f)); }
  /* the run's client certificates (sims-e2e-client.cjs clientPkiDir): in from the last run, out after the first */
  const keepPki = !!o.clientPki && !o.newClientCert, hadPki = keepPki && fs.existsSync(o.clientPki);
  if (hadPki) { fs.cpSync(o.clientPki, path.join(dir, 'pki'), { recursive: true }); }
  fs.writeFileSync(path.join(dir, 'plan.json'), JSON.stringify({ sims: planSims }));
  docker(['rm', '-f', name]);
  const c = docker(['create', '--name', name, '--network', 'plant-floor', ...(gw.dns ? ['--dns', gw.dns] : []), ...gw.hosts.flatMap(h => ['--add-host', h]), IMAGE, 'node', '/e2e/sims-e2e-client.cjs', '/e2e/plan.json']);
  if (c.code) { throw new Error('docker create: ' + c.out); }
  const cp = docker(['cp', dir + path.sep + '.', `${name}:/e2e`]);
  if (cp.code) { docker(['rm', '-f', name]); throw new Error('docker cp: ' + cp.out); }
  await new Promise(res => { const p = spawn('docker', ['start', '-a', name], { stdio: 'ignore', windowsHide: true }); p.on('close', res); p.on('error', res); });
  const logs = docker(['logs', name]).out;
  if (keepPki && !hadPki) { docker(['cp', `${name}:/e2e/pki`, o.clientPki]); }
  docker(['rm', '-f', name]);
  fs.rmSync(dir, { recursive: true, force: true });
  const m = /RESULT (.*)/.exec(logs);
  if (!m) { throw new Error('the client printed no result: ' + logs.slice(-1500)); }
  return JSON.parse(m[1]);
}
const leftContainers = () => docker(['ps', '-a', '--filter', `name=sims-e2e-${process.pid}-`, '--format', '{{.Names}}']).out.trim();

/* the certificate files in every pki/trusted/certs under a simulator's data folder (a device's PKI may sit in its own
   subfolder: omron-nx keeps <data>/<device>/pki) */
export function trustedCertCount(dir, depth = 4) {
  let n = 0;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    if (!e.isDirectory()) { continue; }
    const p = path.join(dir, e.name);
    if (e.name === 'trusted' && path.basename(dir) === 'pki') { try { n += fs.readdirSync(path.join(p, 'certs')).length; } catch { /* no certs folder */ } } else if (depth > 0) { n += trustedCertCount(p, depth - 1); }
  }
  return n;
}

/* ------------------------------ cycles ------------------------------ */
function devSummary(results) {
  return { devicesTested: results.length, devicesOk: results.filter(r => r.ok).length, reads: results.reduce((a, r) => a + r.reads, 0), failed: results.reduce((a, r) => a + r.failed, 0) };
}

async function oneSim(s, o, gw, tag) {
  const res = { sim: s.simJson.id, repo: s.cfg.repo, cycle: tag, ok: false, steps: {}, errors: [] };
  const fail = m => { res.errors.push(m); log(`  FAIL ${s.simJson.id}: ${m}`); };
  let inst = null;
  try {
    inst = await install(s, o, tag);
    res.startMs = inst.healthMs;
    res.steps.install = !inst.missing.length;
    if (inst.missing.length) { fail(`ports not listening: ${inst.missing.join(', ')}`); }
    for (const p of s.plan.problems) { fail('plan: ' + p); }
    const results = await readDevices([{ id: s.simJson.id, since: inst.t0, devices: s.plan.devices }], o, gw);
    res.devices = results;
    Object.assign(res, devSummary(results));
    res.steps.test = results.length > 0 && results.every(r => r.ok) && !s.plan.problems.length;
    for (const r of results.filter(x => !x.ok)) { fail(`${r.id} (${r.kind} ${r.target}): ${r.errors.slice(0, 4).join('; ')}${r.errors.length > 4 ? ` (+${r.errors.length - 4} more)` : ''}`); }
  } catch (e) {
    fail(e.message);
  } finally {
    if (inst) {
      const u = await uninstall(inst);
      res.steps.uninstall = u.ok; res.children = u.children;
      for (const n of u.notes) { fail('uninstall: ' + n); }
      if (!res.steps.test || !res.steps.install) { res.log = fs.readFileSync(inst.logFile, 'utf8').slice(-1500); }
    }
    const left = leftContainers();
    if (left) { fail('test containers left: ' + left); docker(['rm', '-f', ...left.split(/\s+/)]); }
  }
  res.ok = !res.errors.length && !!res.steps.install && !!res.steps.test && !!res.steps.uninstall;
  log(`  ${res.ok ? 'ok  ' : 'FAIL'} ${s.simJson.id.padEnd(24)} start ${((res.startMs || 0) / 1000).toFixed(1)} s, devices ${res.devicesOk ?? 0}/${res.devicesTested ?? 0}, reads ${res.reads ?? 0} ok ${res.failed ?? 0} failed`);
  return res;
}

async function allAtOnce(list, o, gw) {
  const tag = 'all';
  const out = list.map(s => ({ sim: s.simJson.id, repo: s.cfg.repo, cycle: tag, ok: false, steps: {}, errors: [] }));
  const insts = new Map();
  /* ports: two simulators may share a port number only on different fixed addresses */
  const claim = new Map();
  for (const s of list) { for (const p of s.simJson.ports) { const k = p + '@' + listenHosts(s.env).slice(1).join(','); if (claim.has(k)) { out[list.indexOf(s)].errors.push(`port ${p} also used by ${claim.get(k)}`); } claim.set(k, s.simJson.id); } }
  await Promise.all(list.map(async (s, i) => {
    try { const inst = await install(s, o, tag); insts.set(s, inst); out[i].startMs = inst.healthMs; out[i].steps.install = !inst.missing.length; if (inst.missing.length) { out[i].errors.push(`ports not listening: ${inst.missing.join(', ')}`); } } catch (e) { out[i].errors.push('install: ' + e.message); }
  }));
  log(`  ${insts.size}/${list.length} running; reading every device${o.rounds > 1 ? `, ${o.rounds} rounds every ${o.every} s` : ''}`);
  const running = list.filter(s => insts.has(s));
  const series = new Map(running.map(s => [s, []])), trusted = new Map(running.map(s => [s, []]));
  for (let round = 1; round <= o.rounds; round++) {
    const t0 = Date.now();
    try {
      const results = await readDevices(running.map(s => ({ id: s.simJson.id, since: insts.get(s).t0, devices: s.plan.devices })), o, gw);
      list.forEach((s, i) => {
        if (!insts.has(s)) { return; }
        const r = results.filter(x => x.sim === s.simJson.id);
        const sum = devSummary(r);
        if (round === 1) { out[i].devices = r; Object.assign(out[i], sum); out[i].steps.test = r.length > 0 && !s.plan.problems.length; for (const p of s.plan.problems) { out[i].errors.push('plan: ' + p); } } else { out[i].reads = (out[i].reads || 0) + sum.reads; out[i].failed = (out[i].failed || 0) + sum.failed; }
        out[i].steps.test = out[i].steps.test && r.length > 0 && r.every(x => x.ok);
        for (const x of r.filter(y => !y.ok)) { out[i].errors.push(`${o.rounds > 1 ? `round ${round}: ` : ''}${x.id} (${x.kind} ${x.target}): ${x.errors.slice(0, 4).join('; ')}`); }
      });
    } catch (e) { out.forEach(r => r.errors.push(`test${o.rounds > 1 ? ` round ${round}` : ''}: ` + e.message)); }
    if (o.rounds > 1) {
      /* one count per simulator: its whole process tree (the historian runs InfluxDB under it) */
      const table = processTable();
      const trees = running.map(s => { const pid = insts.get(s).proc.pid; return [s, [pid, ...descendants(pid, table).map(k => k.pid)]]; });
      const counts = openHandles(trees.flatMap(([, pids]) => pids));
      for (const [s, pids] of trees) { const n = pids.map(p => counts.get(p)); series.get(s).push(n.every(v => v === null) ? null : n.reduce((a, v) => a + (v || 0), 0)); trusted.get(s).push(trustedCertCount(insts.get(s).data)); }
      log(`  round ${round}/${o.rounds}: ${trees.map(([s]) => `${s.simJson.id} ${series.get(s).at(-1) ?? '?'} (trusted ${trusted.get(s).at(-1)})`).join(', ')}`);
      if (round < o.rounds) { await sleep(Math.max(0, o.every * 1000 - (Date.now() - t0))); }
    }
  }
  if (o.rounds > 1) {
    const what = process.platform === 'win32' ? 'handles' : 'open files';
    for (const s of running) {
      const i = list.indexOf(s), tr = handleTrend(series.get(s));
      out[i].rounds = o.rounds;
      out[i].handles = { what, series: series.get(s), trend: tr };
      out[i].trustedCerts = trusted.get(s);
      if (tr?.growing) { const m = `${what} grew ${tr.base} -> ${tr.last} over ${o.rounds} rounds (${tr.perRound} per round)`; log(`  GROWING ${s.simJson.id}: ${m}`); if (o.failOnGrowth) { out[i].errors.push(m); } }
    }
  }
  if (o.hold > 0) { log(`  holding ${o.hold} min with every simulator running`); await sleep(o.hold * 60000); }
  for (const [s, inst] of insts) {
    const i = list.indexOf(s);
    const u = await uninstall(inst);
    out[i].steps.uninstall = u.ok; out[i].children = u.children;
    for (const n of u.notes) { out[i].errors.push('uninstall: ' + n); }
    if (!out[i].steps.test) { out[i].log = fs.readFileSync(inst.logFile, 'utf8').slice(-1500); }
  }
  const left = leftContainers();
  if (left) { out.forEach(r => r.errors.push('test containers left: ' + left)); docker(['rm', '-f', ...left.split(/\s+/)]); }
  for (const r of out) {
    r.ok = !r.errors.length && !!r.steps.install && !!r.steps.test && !!r.steps.uninstall;
    log(`  ${r.ok ? 'ok  ' : 'FAIL'} ${r.sim.padEnd(24)} devices ${r.devicesOk ?? 0}/${r.devicesTested ?? 0}, reads ${r.reads ?? 0} ok ${r.failed ?? 0} failed${r.errors.length ? ': ' + r.errors.join(' | ').slice(0, 400) : ''}`);
  }
  return out;
}

async function main() {
  const o = args();
  const cfg = parseConfig(fs.readFileSync(o.config, 'utf8'));
  const wanted = o.only ? o.only.split(',') : null;
  fs.mkdirSync(o.work, { recursive: true });
  const list = [];
  for (const c of cfg) {
    if (wanted && !wanted.some(w => c.repo === w || c.repo === 'factory-sim-' + w || c.app === w || c.source?.startsWith(w + '@') || c.source?.startsWith('factory-sim-' + w + '@'))) { continue; }   /* a repo, its name without factory-sim-, or an app id */
    log(`prepare ${c.repo}@${c.ref}`);
    const src = await prepare(c, o);
    const s = { cfg: c, src, ...loadSim(c, src) };
    list.push(s);
  }
  if (o.plan) {
    for (const s of list) {
      console.log(`\n## ${s.simJson.id} (${s.cfg.repo}@${s.cfg.ref} ${s.src.sha.slice(0, 8)}), node ${s.cmd.join(' ')}, ui ${s.simJson.ui}, ports ${s.simJson.ports.join(' ')}, package ${s.pkgFile ? path.basename(s.pkgFile) + ' (' + s.pkgWhere + ')' : 'none'}`);
      for (const d of s.plan.devices) { console.log(`   ${d.id.padEnd(22)} ${d.kind.padEnd(12)} ${d.target}  ${d.nodes ? d.nodes.length + ' nodes' : d.blocks ? d.blocks.length + ' blocks' : d.tags ? d.tags.length + ' tags' : d.subs ? d.subs.length + ' subscriptions' : d.calls ? d.calls.map(c => c.method + ' ' + c.path.slice(0, 50)).join(', ') : d.note || ''}`); }
      for (const p of s.plan.problems) { console.log('   PROBLEM ' + p); }
    }
    return;
  }
  ensureImage();
  const gw = gatewayNet(o);
  o.clientPki = path.join(o.work, `client-pki-${process.pid}`);
  fs.rmSync(o.clientPki, { recursive: true, force: true });
  try { await runAll(list, o, gw); } finally { fs.rmSync(o.clientPki, { recursive: true, force: true }); }
}

async function runAll(list, o, gw) {
  log(`sims-e2e: ${list.length} simulators, ${o.cycles} cycles${o.allAtOnce ? ' + all at once' : ''}; client on plant-floor (dns ${gw.dns || 'docker'}, extra_hosts ${gw.hosts.join(' ') || 'none'})`);
  const results = [];
  const outFile = o.out || path.join(o.work, `sims-e2e-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  const save = () => fs.writeFileSync(outFile, JSON.stringify({ when: new Date().toISOString(), host: `${os.hostname()} ${process.platform}-${process.arch}`, sources: list.map(s => ({ repo: s.cfg.repo, ref: s.cfg.ref, sha: s.src.sha, package: s.pkgFile ? path.basename(s.pkgFile) : null, packageFrom: s.pkgWhere })), results }, null, 1));
  for (let n = 1; n <= o.cycles; n++) {
    log(`cycle ${n}`);
    const order = list.map((_, i) => list[(i + n - 1) % list.length]);
    for (const s of order) { results.push(await oneSim(s, o, gw, String(n))); save(); }
  }
  if (o.allAtOnce) { log('cycle all-at-once'); results.push(...await allAtOnce(list, o, gw)); save(); }
  /* the table */
  const cycles = [...new Set(results.map(r => r.cycle))];
  console.log('\n' + ['simulator'.padEnd(26), ...cycles.map(c => (c === 'all' ? 'all' : 'c' + c).padEnd(16))].join(''));
  for (const s of list) {
    const row = cycles.map(c => { const r = results.find(x => x.sim === s.simJson.id && x.cycle === c); return r ? `${r.ok ? 'PASS' : 'FAIL'} ${r.reads ?? 0}/${r.failed ?? 0}`.padEnd(16) : '-'.padEnd(16); });
    const tr = results.find(x => x.sim === s.simJson.id && x.handles)?.handles;
    console.log(s.simJson.id.padEnd(26) + row.join('') + (tr?.trend ? `${tr.what} ${tr.trend.base} -> ${tr.trend.last}${tr.trend.growing ? ' GROWING' : ''}, trusted certs ${results.find(x => x.sim === s.simJson.id && x.trustedCerts)?.trustedCerts.at(-1) ?? '?'}` : ''));
  }
  const bad = results.filter(r => !r.ok);
  console.log(`\n${results.length - bad.length}/${results.length} passed; results in ${outFile}`);
  process.exitCode = bad.length ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(e => { console.error(e.stack || e.message); process.exit(1); });
}
