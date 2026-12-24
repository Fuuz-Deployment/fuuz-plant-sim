#!/usr/bin/env node
/*
 * build-sims.mjs: every simulator in sims/apps, built for the suite's release (the Fuuz Kōjō release) as compiled
 * JavaScript with its own production node_modules: one archive per simulator and a listing the fuuz-sim app installs
 * from. The release workflow (.github/workflows/sims-installer-release.yml) runs it after install/build.mjs.
 *
 *   node install/build-sims.mjs [--out <dir>] [--folders <dir>] [--only <id,...>] [--no-archive]
 *                               [--suite-version X.Y.Z] [--commit <sha>]
 *   node install/build-sims.mjs --list            the simulator ids, as JSON
 *
 * Writes to --out (default install/dist; other files there are kept):
 *   sim-<id>-<version>.tar.gz     one folder <id>/ (sims-archive.mjs: gzipped ustar, files and folders only):
 *     install/sim.json            the descriptor as in sims/apps/<id> (checked: core/tools/sim-descriptor.mjs)
 *     install/release.json        { id, version, suite, commit, built, content }: content = contentHash of the other
 *                                 files, so a changed simulator is an update even at the same version
 *     package.json                the app's, for the release: scripts.start / main -> dist/*.js, workspace
 *                                 dependencies at their versions, no devDependencies or test scripts
 *     dist/                       src/ compiled by tsc (tsconfig.build.json), same layout, plus src/'s other files
 *     presets/, data/, …          the app folder's runtime files (all but src, test, tools, scripts, docs, fuuz,
 *                                 marketplace, *.fuuz and the like)
 *     node_modules/               production dependencies, the exact versions sims/package-lock.json installed,
 *                                 @fuuz-sims/* (sdk, ui, and any app another app imports) as built JavaScript;
 *                                 the dependencies' TypeScript and source maps (*.ts, *.d.ts, *.map) are left out
 *   sims.json                     the listing: { schemaVersion, suite, commit, repo, base, built, node, sims: [{ id,
 *                                 title, short, version, ui, ports, needs, bundles, health, open, env, fuuz, start,
 *                                 folder, files, unpackedSize, archive, url, size, sha256, content }] }; base and url are
 *                                 https://github.com/<SIMS_RELEASE_REPO>/releases/download/v<suite>/… (null without
 *                                 --suite-version)
 *                                 (+ prebuilt: the packages with native prebuilds, below)
 * One archive serves every OS. Native code passes only as Node-API prebuilds for every target the app is built for
 * (TARGETS; today @serialport/bindings-cpp, which modbus-serial pulls in); anything else stops the build.
 * --no-archive writes only sims.json (no archive fields) and the folders. --folders keeps the unpacked release folders
 * there (default: a temporary folder, removed). Start one as the fuuz-sim app does: `node <scripts.start file>` in the
 * folder, with sim.json's env, UI_PORT and STATE_FILE (tools/sims-e2e.mjs --built <folders> does exactly that and
 * reads its devices).
 *
 * Needs `npm ci` in sims/ and the config UI built (ui/dist; built here when missing).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { readDescriptor, checkPackage } from '../core/tools/sim-descriptor.mjs';
import { tarGz } from './sims-archive.mjs';
import { thirdPartyNotices } from '../../binary/notices.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SIMS = fs.realpathSync(path.resolve(here, '..'));
const WIN = process.platform === 'win32';
const log = (...a) => console.log('[build-sims]', ...a);

const argv = process.argv.slice(2);
const opt = (f, d) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : d);

/* the simulators: sources.json (id -> title, short), each one a folder sims/apps/<id> with install/sim.json */
const sources = JSON.parse(fs.readFileSync(path.join(SIMS, 'sources.json'), 'utf8')).sims;
const ALL = Object.keys(sources).sort();
for (const d of fs.readdirSync(path.join(SIMS, 'apps'))) {
  if (!d.startsWith('_') && fs.existsSync(path.join(SIMS, 'apps', d, 'install', 'sim.json')) && !sources[d]) { throw new Error(`apps/${d} has install/sim.json but is not in sources.json`); }
}
for (const id of ALL) { if (!fs.existsSync(path.join(SIMS, 'apps', id, 'install', 'sim.json'))) { throw new Error(`sources.json ${id}: no apps/${id}/install/sim.json`); } }
if (argv.includes('--list')) { console.log(JSON.stringify(ALL)); process.exit(0); }

/* ============================== the release package.json ============================== */

/* the workspace packages: name -> { dir, json } */
const workspace = new Map();
for (const w of JSON.parse(fs.readFileSync(path.join(SIMS, 'package.json'), 'utf8')).workspaces) {
  const dir = fs.realpathSync(path.join(SIMS, w));
  const json = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  workspace.set(json.name, { dir, json });
}
const wsByDir = new Map([...workspace].map(([name, w]) => [w.dir, name]));

/* src/x.ts -> dist/x.js (a path or a specifier target) */
export const toDist = p => (typeof p === 'string' ? p.replace(/^(\.\/)?src\/(.+)\.ts$/, (_, dot, r) => `${dot || ''}dist/${r}.js`) : p);
const mapExports = e => (typeof e === 'string' ? toDist(e) : Array.isArray(e) ? e.map(mapExports) : e && typeof e === 'object' ? Object.fromEntries(Object.entries(e).map(([k, v]) => [k, mapExports(v)])) : e);

/*
 * The package.json a built package ships with. Deep imports of another package's sources
 * ('@fuuz-sims/enip-logix/src/server/index.ts') stay as written in the JavaScript and resolve through
 * "./src/*.ts": "./dist/*.js"; the checkout's package.json files are not touched, so a checkout runs the .ts.
 */
export function releasePackageJson(json, { versions = {}, extraDeps = {} } = {}) {
  const out = {};
  for (const k of ['name', 'version', 'private', 'description', 'license', 'type', 'repository']) { if (json[k] !== undefined) { out[k] = json[k]; } }
  if (json.main) { out.main = toDist(json.main); }
  const start = json.scripts?.start;
  if (start) { out.scripts = { start: start.replace(/(^|\s)(\.\/)?src\/(\S+)\.ts(?=\s|$)/g, (_, sp, dot, r) => `${sp}${dot || ''}dist/${r}.js`) }; }
  const exp = json.exports ? mapExports(json.exports) : { '.': './' + (out.main || 'index.js').replace(/^\.\//, ''), './*': './*' };
  out.exports = { ...(typeof exp === 'string' ? { '.': exp } : exp), './src/*.ts': './dist/*.js' };
  if (!out.exports['./package.json'] && !out.exports['./*']) { out.exports['./package.json'] = './package.json'; }
  const deps = { ...(json.dependencies || {}), ...extraDeps };
  if (Object.keys(deps).length) { out.dependencies = Object.fromEntries(Object.entries(deps).sort(([a], [b]) => a.localeCompare(b)).map(([n, v]) => [n, versions[n] ?? v])); }
  if (json.optionalDependencies) { out.optionalDependencies = json.optionalDependencies; }
  out.engines = { node: '>=22' };
  return out;
}

/* ============================== build ============================== */

/* the app folder's files a running simulator may read: everything but its sources, tests, dev tools and listings */
const SKIP = new Set(['src', 'test', 'tools', 'scripts', 'docs', 'fuuz', 'node_modules', '.data', '.sims', 'dist',
  'package.json', 'package-lock.json', 'tsconfig.json', 'requirements.txt', 'ACCEPTANCE.md', '.gitignore', '.npmignore']);
const runtimeFile = n => !SKIP.has(n) && !n.endsWith('.fuuz');
/* files of a dependency Node never loads: TypeScript (Node does not strip types under node_modules) and source maps */
const DEAD = /\.(ts|mts|cts|map|tsbuildinfo)$/;

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 28, windowsHide: true, ...opts });
  if (r.status !== 0) { throw new Error(`${cmd} ${args.join(' ')}: ${(r.stdout || '') + (r.stderr || '') + (r.error?.message || '')}`.slice(-3000)); }
  return r.stdout;
}
const copy = (src, dst, filter) => fs.cpSync(src, dst, { recursive: true, dereference: true, ...(filter ? { filter } : {}) });

/* every file under dir, relative, with '/' */
/* one hash over every file's path and bytes, except install/release.json (which differs in every release) */
export function contentHash(dir) {
  const h = crypto.createHash('sha256');
  for (const f of files(dir).filter(f => f !== 'install/release.json').sort()) {
    h.update(f + '\0' + crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, f))).digest('hex') + '\n');
  }
  return h.digest('hex');
}
function files(dir, rel = '') {
  const out = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? rel + '/' + e.name : e.name;
    if (e.isDirectory()) { out.push(...files(dir, r)); } else { out.push(r); }
  }
  return out;
}

/* a relative './x.ts' left in emitted JavaScript would not load: import specifiers, Worker / spawn targets */
function checkEmitted(distDir, what) {
  for (const f of files(distDir).filter(f => f.endsWith('.js'))) {
    /* comment lines may quote a .ts import */
    const js = fs.readFileSync(path.join(distDir, f), 'utf8').split('\n').filter(l => !/^\s*(\*|\/\/|\/\*)/.test(l)).join('\n');
    const m = js.match(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"](\.{1,2}\/[^'"]+\.ts)['"]|new URL\(\s*['"](\.{1,2}\/[^'"]+\.ts)['"]/);
    if (m) { throw new Error(`${what} dist/${f}: '${m[1] || m[2]}' still names a .ts file (make it follow the file's own extension)`); }
  }
}

/* a staged (built) workspace package: package.json for the release, dist/ from the emit, its runtime files */
function stagePackage(name, ctx) {
  if (ctx.staged.has(name)) { return ctx.staged.get(name); }
  const { dir, json } = workspace.get(name);
  const out = path.join(ctx.work, 'pkgs', name.replace('/', '__'));
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  if (name === '@fuuz-sims/ui') {
    /* the config UI the SDK serves from ../../ui/dist (core/src/api.ts): only its build */
    if (!fs.existsSync(path.join(dir, 'dist', 'index.html'))) { throw new Error('ui/dist is missing: npm run build:ui'); }
    copy(path.join(dir, 'dist'), path.join(out, 'dist'));
    fs.writeFileSync(path.join(out, 'THIRD_PARTY_NOTICES.txt'), thirdPartyNotices(uiPackages(dir, json)));
    fs.writeFileSync(path.join(out, 'package.json'), JSON.stringify({ name, version: json.version, private: true, description: 'The config UI every simulator serves (its build only).', type: 'module' }, null, 2) + '\n');
  } else {
    for (const n of fs.readdirSync(dir)) { if (runtimeFile(n)) { copy(path.join(dir, n), path.join(out, n)); } }
    const rel = path.relative(SIMS, dir).split(path.sep).join('/');
    const emitted = path.join(ctx.emit, rel, 'src');
    if (fs.existsSync(path.join(dir, 'src'))) {
      if (!fs.existsSync(emitted)) { throw new Error(`${rel}/src was not compiled (is it in tsconfig.build.json's include?)`); }
      copy(emitted, path.join(out, 'dist'));
      /* src/'s other files (JSON, …) next to the JavaScript, where import.meta.url finds them */
      copy(path.join(dir, 'src'), path.join(out, 'dist'), s => fs.statSync(s).isDirectory() || !s.endsWith('.ts'));
      checkEmitted(path.join(out, 'dist'), name);
    }
    const versions = Object.fromEntries([...workspace].map(([n, w]) => [n, w.json.version]));
    /* the SDK serves the UI from its sibling @fuuz-sims/ui */
    const extraDeps = name === '@fuuz-sims/sdk' ? { '@fuuz-sims/ui': workspace.get('@fuuz-sims/ui').json.version } : {};
    const pj = releasePackageJson(json, { versions, extraDeps });
    for (const f of [pj.main, pj.scripts?.start?.replace(/^node\s+/, '').split(/\s+/)[0]].filter(Boolean)) {
      if (!fs.existsSync(path.join(out, f))) { throw new Error(`${name}: ${f} (package.json main / start) is not in the build`); }
    }
    fs.writeFileSync(path.join(out, 'package.json'), JSON.stringify(pj, null, 2) + '\n');
  }
  const s = { name, dir, out, json: JSON.parse(fs.readFileSync(path.join(out, 'package.json'), 'utf8')) };
  ctx.staged.set(name, s);
  return s;
}

/* where Node finds <name> from a folder of the workspace: <dir>/node_modules/<name>, then each parent's, up to sims/ */
function wsResolve(fromDir, name) {
  for (let d = fromDir; ; d = path.dirname(d)) {
    const c = path.join(d, 'node_modules', name);
    if (fs.existsSync(path.join(c, 'package.json'))) { return fs.realpathSync(c); }
    if (d === SIMS || path.dirname(d) === d || !d.startsWith(SIMS)) { return null; }
  }
}

/* the folders of the packages the UI's build can contain: all it depends on but the build tools */
function uiPackages(dir, json) {
  const found = new Set();
  const add = (from, deps) => {
    for (const name of Object.keys(deps || {})) {
      const d = wsResolve(from, name);
      if (!d || found.has(d)) { continue; }
      found.add(d);
      add(d, JSON.parse(fs.readFileSync(path.join(d, 'package.json'), 'utf8')).dependencies);
    }
  };
  const { vite, '@vitejs/plugin-react': plugin, ...shipped } = json.devDependencies;
  add(dir, shipped);
  return found;
}

/* the folder holding the node_modules a release path is in: 'node_modules/a/node_modules/@s/b' -> 'node_modules/a' */
const parentOf = rel => { const i = rel.lastIndexOf('node_modules/'); return i <= 0 ? '' : rel.slice(0, i - 1); };
/* where Node finds <name> from a release path, given what is placed so far */
function relResolve(placed, rel, name) {
  for (let d = rel; ; d = parentOf(d)) {
    const c = (d ? d + '/' : '') + 'node_modules/' + name;
    if (placed.has(c)) { return c; }
    if (!d) { return null; }
  }
}

/* package.json `os` or `cpu` names only some platforms */
function platformOnly(dir) {
  const j = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  return (Array.isArray(j.os) && j.os.length > 0) || (Array.isArray(j.cpu) && j.cpu.length > 0);
}

/* the dependencies Node will load: dependencies, the optional and peer ones that are installed */
function depsOf(json, fromDir) {
  const want = [];
  for (const n of Object.keys(json.dependencies || {})) { want.push([n, 'required']); }
  for (const n of Object.keys(json.optionalDependencies || {})) { want.push([n, 'optional']); }
  for (const n of Object.keys(json.peerDependencies || {})) { want.push([n, json.peerDependenciesMeta?.[n]?.optional ? 'optional' : 'peer']); }
  const out = [];
  for (const [n, kind] of want) {
    if (out.some(o => o.name === n)) { continue; }
    const target = wsResolve(fromDir, n);
    if (!target) { if (kind === 'required') { throw new Error(`${json.name}: dependency ${n} is not installed (npm ci in sims/)`); } continue; }
    /* an optional package limited to some OSes or CPUs (fsevents: macOS only, under chokidar) is installed only where
       the build runs, and its parent works without it: leave it out, so every build OS writes the same archive */
    if (kind !== 'required' && platformOnly(target)) { continue; }
    out.push({ name: n, target });
  }
  return out;
}

/*
 * The app's production node_modules: the packages the workspace resolves for it (same instances, same versions),
 * each placed at the top when nothing there is in the way, else under the package that needs it, so that Node's
 * lookup from every package finds the instance the workspace gave it. Workspace packages are their staged builds.
 */
function nodeModules(appName, ctx) {
  const placed = new Map();   /* release path -> real source folder */
  const queue = [{ rel: '', target: workspace.get(appName).dir }];
  const jsonOf = t => (wsByDir.has(t) ? stagePackage(wsByDir.get(t), ctx).json : JSON.parse(fs.readFileSync(path.join(t, 'package.json'), 'utf8')));
  while (queue.length) {
    const { rel, target } = queue.shift();
    for (const d of depsOf(jsonOf(target), target)) {
      const found = relResolve(placed, rel, d.name);
      if (found && placed.get(found) === d.target) { continue; }
      const at = found ? (rel ? rel + '/' : '') + 'node_modules/' + d.name : 'node_modules/' + d.name;
      if (placed.has(at)) { throw new Error(`${appName}: ${at} is wanted as two different packages`); }
      placed.set(at, d.target);
      queue.push({ rel: at, target: d.target });
    }
  }
  /* every placed package finds the instance the workspace gives it */
  for (const [rel, target] of [['', workspace.get(appName).dir], ...placed]) {
    for (const d of depsOf(jsonOf(target), target)) {
      const found = relResolve(placed, rel, d.name);
      if (!found || placed.get(found) !== d.target) { throw new Error(`${appName}: from ${rel || 'the app'}, ${d.name} would load ${found ? placed.get(found) : 'nothing'}, not ${d.target}`); }
    }
  }
  return placed;
}

/* the OS / CPU pairs the fuuz-sim app is built for (binary/build.mjs targets) */
export const TARGETS = ['win32-x64', 'darwin-x64', 'darwin-arm64', 'linux-x64', 'linux-arm64'];

/* the package folder a file of node_modules belongs to: '.../node_modules/@s/p/lib/x' -> '.../node_modules/@s/p' */
function packageRoot(rel) {
  const i = rel.lastIndexOf('node_modules/');
  const rest = rel.slice(i + 'node_modules/'.length).split('/');
  return rel.slice(0, i) + 'node_modules/' + rest.slice(0, rest[0].startsWith('@') ? 2 : 1).join('/');
}

/*
 * Native code would tie an archive to the OS it was built on: binding.gyp, *.node, install scripts, os/cpu-specific
 * packages. A package is fine when it carries Node-API prebuilds (prebuilds/<platform>-<arch>[+<arch>]/*.node, no
 * ABI-specific build, glibc or untagged for Linux) for every target, as node-gyp-build loads them at run time with no
 * install step; anything else stops the build. Returns { ok: [packages with prebuilds], bad: [what is wrong] }.
 */
export function nativeIn(dir) {
  const flagged = new Map();   /* package root (relative) -> reasons */
  const flag = (root, why) => { if (!flagged.has(root)) { flagged.set(root, []); } flagged.get(root).push(why); };
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name), r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) { walk(f, r); continue; }
      if (!r.includes('node_modules/')) { continue; }
      if (e.name === 'binding.gyp' || e.name.endsWith('.node')) { flag(packageRoot(r), r.slice(packageRoot(r).length + 1)); }
      if (e.name === 'package.json' && packageRoot(r) + '/package.json' === r) {
        try {
          const j = JSON.parse(fs.readFileSync(f, 'utf8'));
          const s = j.scripts || {};
          for (const k of ['os', 'cpu', 'gypfile']) { if (j[k]) { flag(packageRoot(r), `package.json ${k}`); } }
          for (const k of ['preinstall', 'install', 'postinstall']) { if (s[k]) { flag(packageRoot(r), `scripts.${k}: ${s[k]}`); } }
        } catch { /* not a package manifest */ }
      }
    }
  };
  if (fs.existsSync(dir)) { walk(dir, ''); }
  const ok = [], bad = [];
  for (const [root, why] of flagged) {
    const pre = path.join(dir, ...root.split('/'), 'prebuilds');
    const dirs = fs.existsSync(pre) ? fs.readdirSync(pre) : [];
    const has = t => dirs.some(n => {
      const [plat, archs = ''] = n.split('-');
      if (plat !== t.split('-')[0] || !archs.split('+').includes(t.split('-')[1])) { return false; }
      return fs.readdirSync(path.join(pre, n)).some(x => x.endsWith('.node') && !/\.abi\d+/.test(x) && !(plat === 'linux' && /musl/.test(x)));
    });
    const stray = why.filter(w => w.endsWith('.node') && !w.startsWith('prebuilds/'));
    const missing = TARGETS.filter(t => !has(t));
    if (!dirs.length || missing.length || stray.length) { bad.push(`${root}: ${why.slice(0, 4).join('; ')}${missing.length ? `; no Node-API prebuild for ${missing.join(', ')}` : ''}${stray.length ? `; built in place: ${stray.join(', ')}` : ''}`); } else { ok.push(root); }
  }
  return { ok, bad };
}

function gitCommit() {
  if (process.env.GITHUB_SHA) { return process.env.GITHUB_SHA; }
  const r = spawnSync('git', ['-C', SIMS, 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true });
  return r.status === 0 ? r.stdout.trim() : null;
}
function buildTime() {
  if (process.env.SOURCE_DATE_EPOCH) { return Number(process.env.SOURCE_DATE_EPOCH); }
  const r = spawnSync('git', ['-C', SIMS, 'log', '-1', '--format=%ct'], { encoding: 'utf8', windowsHide: true });
  return r.status === 0 && /^\d+$/.test(r.stdout.trim()) ? Number(r.stdout.trim()) : Math.floor(Date.now() / 1000);
}

/* the simulator's Fuuz package, as fuuz-sim-build checked it (the file is not shipped: its URLs stay as they are) */
function packageOf(id, d) {
  if (!d.fuuz?.package) { return null; }
  const name = `${d.fuuz.package}@${d.fuuz.packageVersion}.fuuz`;
  const file = path.join(SIMS, 'apps', id, name);            // its one home (install/fuuz-packages.mjs)
  if (!fs.existsSync(file)) { log(`warning: ${id}: no "${name}" in apps/${id}`); return null; }
  checkPackage(file, d.fuuz.packageVersion);
  return file;
}

export async function build({ out, folders, only = null, archive = true, suite = null, commit = gitCommit(), repo = process.env.SIMS_RELEASE_REPO || 'Fuuz-Deployment/factory-simulation-suite' } = {}) {
  /* where the release's files are downloaded from (known once the suite has a version) */
  const base = suite ? `https://github.com/${repo}/releases/download/v${suite}/` : null;
  const ids = only ? ALL.filter(id => only.includes(id)) : ALL;
  if (only) { for (const id of only) { if (!ALL.includes(id)) { throw new Error(`--only ${id}: not a simulator (sources.json)`); } } }
  const mtime = buildTime();
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'build-sims-'));
  const ctx = { work, emit: path.join(work, 'emit'), staged: new Map() };
  const keepFolders = !!folders;
  folders = path.resolve(folders || path.join(work, 'folders'));
  try {
    /* the descriptors first: a broken one stops the build before anything is compiled */
    const desc = new Map(ids.map(id => {
      const d = readDescriptor(path.join(SIMS, 'apps', id, 'install', 'sim.json'));
      if (d.id !== id) { throw new Error(`apps/${id}/install/sim.json: id is ${d.id}`); }
      packageOf(id, d);
      return [id, d];
    }));
    if (!fs.existsSync(path.join(SIMS, 'ui', 'dist', 'index.html'))) {
      log('config UI: vite build');
      sh(WIN ? 'npm.cmd' : 'npm', ['run', 'build', '-w', '@fuuz-sims/ui'], { cwd: SIMS, shell: WIN });
    }
    log('tsc -p tsconfig.build.json');
    const req = createRequire(path.join(SIMS, 'package.json'));
    const tsPkg = req.resolve('typescript/package.json');
    const tsBin = path.join(path.dirname(tsPkg), JSON.parse(fs.readFileSync(tsPkg, 'utf8')).bin.tsc);
    sh(process.execPath, [tsBin, '-p', path.join(SIMS, 'tsconfig.build.json'), '--outDir', ctx.emit], { cwd: SIMS });

    fs.mkdirSync(folders, { recursive: true });
    fs.mkdirSync(out, { recursive: true });
    { for (const f of fs.readdirSync(out)) { if (/^sim-.+\.tar\.gz$/.test(f) || f === 'sims.json') { fs.rmSync(path.join(out, f)); } } }
    const list = [];
    const native = {};
    for (const id of ids) {
      const t0 = Date.now();
      const d = desc.get(id);
      const appName = [...workspace].find(([, w]) => w.dir === fs.realpathSync(path.join(SIMS, 'apps', id)))?.[0];
      if (!appName) { throw new Error(`apps/${id} is not a workspace of sims/package.json`); }
      const app = stagePackage(appName, ctx);
      const dir = path.join(folders, id);
      fs.rmSync(dir, { recursive: true, force: true });
      copy(app.out, dir);
      fs.mkdirSync(path.join(dir, 'install'), { recursive: true });
      copy(path.join(SIMS, 'apps', id, 'install', 'sim.json'), path.join(dir, 'install', 'sim.json'));
      copy(path.join(SIMS, '..', 'LICENSE'), path.join(dir, 'LICENSE'));
      const version = app.json.version;
      const placed = nodeModules(appName, ctx);
      for (const [rel, target] of [...placed].sort(([a], [b]) => a.length - b.length)) {
        const dst = path.join(dir, ...rel.split('/'));
        if (wsByDir.has(target)) { copy(stagePackage(wsByDir.get(target), ctx).out, dst); } else {
          const skip = path.join(target, 'node_modules');
          copy(target, dst, s => s !== skip && !DEAD.test(s));
        }
      }
      const nat = nativeIn(dir);
      if (nat.bad.length) { native[id] = nat.bad; }
      const start = app.json.scripts?.start ? app.json.scripts.start.replace(/^node\s+/, '').split(/\s+/) : [app.json.main];
      const ts = files(dir).filter(f => /\.(c|m)?ts$/.test(f) && !f.endsWith('.d.ts') && !f.endsWith('.d.mts') && !f.endsWith('.d.cts'));
      const ownTs = ts.filter(f => !f.startsWith('node_modules/') || f.startsWith('node_modules/@fuuz-sims/'));
      if (ownTs.length) { throw new Error(`${id}: TypeScript left in the release: ${ownTs.slice(0, 5).join(', ')}`); }
      const content = contentHash(dir);
      fs.writeFileSync(path.join(dir, 'install', 'release.json'), JSON.stringify({ id, version, suite, commit, built: new Date(mtime * 1000).toISOString(), content }, null, 2) + '\n');
      const all = files(dir);
      const entry = {
        id, title: d.title, short: d.short, version, ui: d.ui, ports: d.ports, needs: d.needs, bundles: d.bundles, health: d.health, open: d.open, env: d.env,
        /* the fuuz block as install/sim.json has it (the app adds the defaults: gateway sims-gateway, role Plant Simulators) */
        fuuz: JSON.parse(fs.readFileSync(path.join(dir, 'install', 'sim.json'), 'utf8')).fuuz ?? null,
        start, folder: id, content, prebuilt: nat.ok, files: all.length, unpackedSize: all.reduce((n, f) => n + fs.statSync(path.join(dir, f)).size, 0)
      };
      if (archive) {
        const name = `sim-${id}-${version}.tar.gz`;
        const buf = tarGz(dir, id, { mtime });
        fs.writeFileSync(path.join(out, name), buf);
        Object.assign(entry, { archive: name, url: base ? base + name : null, size: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') });
      }
      list.push(entry);
      log(`${id} ${version}: ${placed.size} packages, ${entry.files} files, ${(entry.unpackedSize / 1e6).toFixed(1)} MB${entry.size ? `, archive ${(entry.size / 1e6).toFixed(1)} MB` : ''} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
    }
    if (Object.keys(native).length) {
      throw new Error('native code without prebuilds for every target in the production node_modules (an archive would only run on the OS it was built on):\n' + Object.entries(native).map(([id, h]) => `  ${id}: ${h.join(' | ')}`).join('\n'));
    }
    const listing = { schemaVersion: 1, suite, commit, repo: `https://github.com/${repo}`, base, built: new Date(mtime * 1000).toISOString(), node: '>=22', sims: list };
    fs.writeFileSync(path.join(out, 'sims.json'), JSON.stringify(listing, null, 1) + '\n');
    log(`${list.length} simulators -> ${out}${keepFolders ? `, folders in ${folders}` : ''}`);
    return listing;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = path.resolve(opt('--out', path.join(here, 'dist')));
  const suite = opt('--suite-version', process.env.SIMS_VERSION || null);
  if (suite !== null && !/^\d+\.\d+\.\d+(-rc\.\d+)?$/.test(suite)) { throw new Error(`--suite-version ${suite}: x.y.z or x.y.z-rc.N`); }
  await build({
    out, folders: opt('--folders', null), only: opt('--only', null)?.split(',') ?? null,
    archive: !argv.includes('--no-archive'), suite, commit: opt('--commit', gitCommit())
  });
}
