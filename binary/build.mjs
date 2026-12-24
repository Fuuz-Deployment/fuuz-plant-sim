#!/usr/bin/env node
/*
 * build.mjs: fuuz-sim executables (README.md in this folder).
 *
 *   node build.mjs pack                      # bundle the app and pack the runtime (any OS)
 *   node build.mjs exe [--target <os-arch>]  # wrap the pack in a Node executable for one target
 *   node build.mjs                           # pack, then exe for this machine
 *   ... pack --version 1.0.0-rc.2            # the version the app reports (the release workflow); without it 0.0.0-dev
 *
 * Targets: win-x64, darwin-arm64, darwin-x64, linux-x64, linux-arm64. The executable is the official
 * Node binary of THIS Node version for the target (downloaded once into .cache/) with the app
 * injected as a single executable application. macOS targets are signed ad hoc by macho.mjs, so any OS builds them.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { removeSignature, sign, verify } from './macho.mjs';
import { packageDir, productionPackages, thirdPartyNotices } from './notices.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const args = process.argv.slice(2);
const flag = (name, dflt = null) => { const i = args.indexOf('--' + name); return i > -1 ? args[i + 1] : dflt; };
const OUT = path.resolve(flag('out', path.join(HERE, 'dist')));
const RUNTIME = path.join(OUT, 'runtime');
const VERSION = args.includes('--version') ? flag('version') : '0.0.0-dev';
if (!/^\d+\.\d+\.\d+(-[0-9a-z.]+)?$/.test(VERSION || '')) { throw new Error('--version needs x.y.z or x.y.z-rc.N, got ' + VERSION); }
const CACHE = path.join(HERE, '.cache');
const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';
const log = (...a) => console.log('[build]', ...a);
const slash = p => p.split(path.sep).join('/');

const hostTarget = () => (process.platform === 'win32' ? 'win' : process.platform) + '-' + process.arch;

/* ── pack ── */

/* a path inside the repo, as the runtime folder mirrors it. esbuild may report a module under another
   name for the same folder (a drive mounted at two places), so fall back to the repo's folder name. */
export function repoRel(file) {
  const r = path.relative(REPO, file);
  if (!r.startsWith('..') && !path.isAbsolute(r)) { return slash(r); }
  const s = slash(file);
  const key = '/' + path.basename(REPO) + '/';
  const i = s.lastIndexOf(key);
  if (i < 0) { throw new Error('not under the repo: ' + file); }
  return s.slice(i + key.length);
}

/* package.json files the runtime needs: packages that look themselves up at load time */
const packageJsons = new Set();
function notePackage(file) {
  let d = path.dirname(file);
  while (d !== path.dirname(d)) {
    if (path.basename(path.dirname(d)) === 'node_modules' || path.basename(path.dirname(path.dirname(d))) === 'node_modules' && path.basename(path.dirname(d)).startsWith('@')) {
      if (fs.existsSync(path.join(d, 'package.json'))) { packageJsons.add(path.join(d, 'package.json')); }
      return;
    }
    d = path.dirname(d);
  }
}

/*
 * Bundled code still asks where it lives: node-opcua finds its nodeset XML next to its own source,
 * the backfill worker and the DDL are found next to sim/src. Rewrite import.meta.* in every module to
 * the same path inside the runtime folder, rooted at __rtRoot, and ship those files at those paths.
 */
const importMetaPlugin = {
  name: 'runtime-import-meta',
  setup(b) {
    b.onLoad({ filter: /\.(m?js|cjs)$/ }, async a => {
      const src = await fs.promises.readFile(a.path, 'utf8');
      if (!src.includes('import.meta')) { return null; }
      const rel = repoRel(a.path);
      notePackage(a.path);
      const relDir = path.posix.dirname(rel);
      const at = r => `require("node:path").join(__rtRoot, ${JSON.stringify(r)})`;
      const out = src
        .replace(/import\.meta\.dirname/g, at(relDir))
        .replace(/import\.meta\.filename/g, at(rel))
        .replace(/import\.meta\.url/g, `require("node:url").pathToFileURL(${at(rel)}).href`);
      return { contents: out, loader: 'js' };
    });
  }
};

function copyDir(src, dst, filter = () => true) {
  if (!fs.existsSync(src)) { throw new Error('missing ' + src); }
  fs.cpSync(src, dst, { recursive: true, filter: s => !s.includes('node_modules' + path.sep + '.cache') && filter(s) });
}

async function pack() {
  const esbuild = await import('esbuild');
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(RUNTIME, { recursive: true });

  if (!fs.existsSync(path.join(REPO, 'ui', 'dist', 'index.html')) || args.includes('--ui')) {
    log('console: vite build');
    const r = spawnSync('npm', ['run', 'build'], { cwd: path.join(REPO, 'ui'), stdio: 'inherit', shell: process.platform === 'win32' });
    if (r.status !== 0) { throw new Error('ui build failed'); }
  }

  log('bundle app.cjs, version ' + VERSION);
  const common = { bundle: true, platform: 'node', target: 'node22', logLevel: 'warning', legalComments: 'none', metafile: true, absWorkingDir: REPO,
    /* optional providers node-opcua's deps import only when configured; not installed, not used */
    external: ['proper-lockfile'], plugins: [importMetaPlugin], loader: { '.html': 'text', '.svg': 'text', '.yml': 'text' }, nodePaths: [path.join(REPO, 'sim', 'node_modules'), path.join(REPO, 'contracts', 'node_modules')] };
  const app = await esbuild.build({ ...common, entryPoints: [path.join(HERE, 'src', 'app.mjs')], format: 'cjs', outfile: path.join(RUNTIME, 'app.cjs'), define: { 'process.env.FUUZ_SIM_BUILD_VERSION': JSON.stringify(VERSION) }, banner: { js: 'var __rtRoot = __dirname;' } });
  log('bundle the backfill worker');
  const worker = await esbuild.build({
    ...common, entryPoints: [path.join(REPO, 'sim', 'src', 'backfill-worker.mjs')], format: 'esm', outfile: path.join(RUNTIME, 'sim', 'src', 'backfill-worker.mjs'),
    banner: { js: 'import { createRequire as __cr } from "node:module"; import { fileURLToPath as __fu } from "node:url"; const require = __cr(import.meta.url); const __rtRoot = __fu(new URL("../../", import.meta.url));' }
  });

  log('data: plants, schemas, console, nodesets');
  copyDir(path.join(REPO, 'profiles'), path.join(RUNTIME, 'profiles'), s => !s.includes('node_modules') && !s.endsWith('package.json') && !s.endsWith('package-lock.json'));
  copyDir(path.join(REPO, 'hierarchy'), path.join(RUNTIME, 'hierarchy'));
  /* the MCP server's skills (cli/src/mcp.mjs reads <runtime>/.claude/skills) */
  copyDir(path.join(REPO, '.claude', 'skills'), path.join(RUNTIME, '.claude', 'skills'));
  for (const f of fs.readdirSync(path.join(REPO, 'contracts')).filter(f => f.endsWith('.schema.json') || ['questdb.sql', 'profile.md'].includes(f))) {
    fs.mkdirSync(path.join(RUNTIME, 'contracts'), { recursive: true });
    fs.copyFileSync(path.join(REPO, 'contracts', f), path.join(RUNTIME, 'contracts', f));
  }
  copyDir(path.join(REPO, 'contracts', 'fixtures', 'profiles', 'example'), path.join(RUNTIME, 'contracts', 'fixtures', 'profiles', 'example'));
  fs.mkdirSync(path.join(RUNTIME, 'sim'), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'sim', 'package.json'), path.join(RUNTIME, 'sim', 'package.json'));
  copyDir(path.join(REPO, 'ui', 'dist'), path.join(RUNTIME, 'ui'));
  copyDir(path.join(REPO, 'sim', 'node_modules', 'node-opcua-nodesets', 'nodesets'), path.join(RUNTIME, 'sim', 'node_modules', 'node-opcua-nodesets', 'nodesets'));
  for (const f of packageJsons) { const d = path.join(RUNTIME, repoRel(f)); fs.mkdirSync(path.dirname(d), { recursive: true }); fs.copyFileSync(f, d); }
  log(packageJsons.size + ' package.json files for packages that find themselves');

  const packages = new Set([app, worker].flatMap(r => Object.keys(r.metafile.inputs)).map(f => packageDir(path.resolve(REPO, f))).filter(Boolean));
  for (const d of [...productionPackages(path.join(REPO, 'ui')), path.join(REPO, 'sim', 'node_modules', 'node-opcua-nodesets')]) { packages.add(d); }
  fs.writeFileSync(path.join(RUNTIME, 'THIRD_PARTY_NOTICES.txt'), thirdPartyNotices(packages, { node: { version: process.version, text: await nodeLicence() } }));
  fs.writeFileSync(path.join(RUNTIME, 'LICENSE.txt'), ['NOTICE', 'LICENSE'].map(f => fs.readFileSync(path.join(REPO, f), 'utf8').trim()).join('\n\n\n') + '\n');
  log('third-party notices: ' + packages.size + ' packages and Node.js');

  /* the pack: gzip( uint32 headerLength | header | bytes ), read by launcher.cjs */
  const files = [];
  const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) { walk(f); } else { files.push(f); } } };
  walk(RUNTIME);
  files.sort();
  let off = 0;
  const entries = [], blobs = [];
  for (const f of files) { const b = fs.readFileSync(f); entries.push([slash(path.relative(RUNTIME, f)), off, b.length]); blobs.push(b); off += b.length; }
  const body = Buffer.concat(blobs);
  const id = crypto.createHash('sha256').update(JSON.stringify(entries)).update(body).digest('hex').slice(0, 12);
  const header = Buffer.from(JSON.stringify({ id, files: entries }));
  const len = Buffer.alloc(4); len.writeUInt32LE(header.length);
  const gz = zlib.gzipSync(Buffer.concat([len, header, body]), { level: 9 });
  fs.writeFileSync(path.join(OUT, 'runtime.pack'), gz);
  fs.writeFileSync(path.join(OUT, 'runtime.id'), id);
  fs.copyFileSync(path.join(HERE, 'src', 'launcher.cjs'), path.join(OUT, 'launcher.cjs'));
  log('runtime ' + id + ': ' + files.length + ' files, ' + (body.length / 1e6).toFixed(1) + ' MB, packed ' + (gz.length / 1e6).toFixed(1) + ' MB');
}

/* Node's licence: next to the Node that runs this, else (a packaged Node without it) from its release */
async function nodeLicence() {
  const bin = path.dirname(process.execPath);
  const file = [path.join(bin, 'LICENSE'), path.join(bin, '..', 'LICENSE')].find(f => fs.existsSync(f) && fs.readFileSync(f, 'utf8').startsWith('Node.js is licensed'));
  if (file) { return fs.readFileSync(file, 'utf8'); }
  const url = `https://raw.githubusercontent.com/nodejs/node/${process.version}/LICENSE`;
  const res = await fetch(url);
  if (!res.ok) { throw new Error('no Node.js licence: ' + res.status + ' ' + url); }
  return res.text();
}

/* ── exe ── */

async function nodeBinary(target) {
  if (target === hostTarget() && !args.includes('--download')) { return process.execPath; }
  const [os, arch] = target.split('-');
  const v = process.version;
  const name = `node-${v}-${os}-${arch}`;
  const dir = path.join(CACHE, name);
  const bin = os === 'win' ? path.join(dir, 'node.exe') : path.join(dir, 'bin', 'node');
  if (fs.existsSync(bin)) { return bin; }
  fs.mkdirSync(CACHE, { recursive: true });
  const archive = path.join(CACHE, name + (os === 'win' ? '.zip' : '.tar.gz'));
  const url = `https://nodejs.org/dist/${v}/${path.basename(archive)}`;
  log('download ' + url);
  const res = await fetch(url);
  if (!res.ok) { throw new Error('download failed: ' + res.status + ' ' + url); }
  fs.writeFileSync(archive, Buffer.from(await res.arrayBuffer()));
  /* check it against the release's SHASUMS256.txt */
  const sums = await (await fetch(`https://nodejs.org/dist/${v}/SHASUMS256.txt`)).text();
  const want = sums.split('\n').find(l => l.endsWith('  ' + path.basename(archive)))?.split(' ')[0];
  const got = crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
  if (!want || want !== got) { throw new Error('checksum mismatch for ' + archive); }
  execFileSync('tar', ['-xf', archive, '-C', CACHE], { stdio: 'inherit' });
  return bin;
}

async function exe(target) {
  if (!fs.existsSync(path.join(OUT, 'runtime.pack'))) { throw new Error('no ' + path.join(OUT, 'runtime.pack') + ': run `node build.mjs pack` first'); }
  const [os] = target.split('-');
  const node = await nodeBinary(target);
  const exeName = 'fuuz-sim-' + target + (os === 'win' ? '.exe' : '');
  const exeFile = path.join(OUT, exeName);
  const blob = path.join(OUT, 'sea-prep-' + target + '.blob');
  const cfg = path.join(OUT, 'sea-config-' + target + '.json');
  fs.writeFileSync(cfg, JSON.stringify({
    main: path.join(OUT, 'launcher.cjs'), output: blob, disableExperimentalSEAWarning: true, useSnapshot: false, useCodeCache: false,
    assets: { 'runtime.pack': path.join(OUT, 'runtime.pack'), 'runtime.id': path.join(OUT, 'runtime.id') }
  }, null, 2));
  /* the blob is made by the Node that runs this script; it must be the same version as the target binary */
  execFileSync(process.execPath, ['--experimental-sea-config', cfg], { stdio: 'inherit' });
  fs.copyFileSync(node, exeFile);
  fs.chmodSync(exeFile, 0o755);
  if (os === 'darwin') { fs.writeFileSync(exeFile, removeSignature(fs.readFileSync(exeFile))); }
  const postject = path.join(HERE, 'node_modules', 'postject', 'dist', 'cli.js');
  execFileSync(process.execPath, [postject, exeFile, 'NODE_SEA_BLOB', blob, '--sentinel-fuse', FUSE, ...(os === 'darwin' ? ['--macho-segment-name', 'NODE_SEA'] : [])], { stdio: 'inherit' });
  if (os === 'darwin') { fs.writeFileSync(exeFile, sign(fs.readFileSync(exeFile), exeName)); verify(fs.readFileSync(exeFile)); }
  fs.rmSync(blob); fs.rmSync(cfg);
  log(exeName + ': ' + (fs.statSync(exeFile).size / 1e6).toFixed(1) + ' MB');
  return exeFile;
}

const cmd = args[0] && !args[0].startsWith('--') ? args[0] : 'all';
if (!process.version.startsWith('v22.')) { console.warn('[build] warning: built and tested with Node 22; this is ' + process.version); }
if (cmd === 'pack' || cmd === 'all') { await pack(); }
if (cmd === 'exe' || cmd === 'all') { await exe(flag('target', hostTarget())); }
