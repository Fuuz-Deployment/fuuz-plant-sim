/*
 * launcher.cjs: the code inside the fuuz-sim executable (Node single executable application).
 *
 * The executable carries one asset, runtime.pack: the bundled app (app.cjs), the plant catalogue,
 * the schemas, the console build and the OPC UA nodesets. On the first start of a version it unpacks
 * them to <home>/runtime/<id>/, then loads app.cjs from there. Loading from disk keeps every file
 * path the bundled code computes (nodesets, the backfill worker, the DDL) true, which a single
 * in-memory script cannot.
 *
 * Only Node built-ins can be required here.
 */
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { createRequire } = require('node:module');

function homeDir() {
  if (process.env.FUUZ_SIM_HOME) { return path.resolve(process.env.FUUZ_SIM_HOME); }
  if (process.platform === 'win32') { return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'FuuzSim'); }
  if (process.platform === 'darwin') { return path.join(os.homedir(), 'Library', 'Application Support', 'FuuzSim'); }
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'fuuz-sim');
}

/* pack = gzip( uint32 headerLength | header JSON {id, files:[[path, offset, length]]} | file bytes ) */
function unpack(buf, dir) {
  const raw = zlib.gunzipSync(buf);
  const n = raw.readUInt32LE(0);
  const header = JSON.parse(raw.subarray(4, 4 + n).toString('utf8'));
  const base = 4 + n;
  for (const [rel, off, len] of header.files) {
    const f = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, raw.subarray(base + off, base + off + len));
  }
  return header;
}

function runtimeDir(home) {
  const sea = require('node:sea');
  const id = Buffer.from(sea.getAsset('runtime.id')).toString('utf8').trim();
  const dir = path.join(home, 'runtime', id);
  if (fs.existsSync(path.join(dir, '.complete'))) { return dir; }
  const tmp = dir + '.tmp-' + process.pid;
  fs.rmSync(tmp, { recursive: true, force: true });
  const t0 = Date.now();
  unpack(Buffer.from(sea.getAsset('runtime.pack')), tmp);
  fs.writeFileSync(path.join(tmp, '.complete'), new Date().toISOString());
  fs.rmSync(dir, { recursive: true, force: true });
  fs.renameSync(tmp, dir);
  /* keep only this version's runtime */
  for (const d of fs.readdirSync(path.join(home, 'runtime'))) { if (d !== id) { fs.rmSync(path.join(home, 'runtime', d), { recursive: true, force: true }); } }
  console.error('[fuuz-sim] unpacked runtime ' + id + ' in ' + (Date.now() - t0) + ' ms');
  return dir;
}

(async () => {
  const home = homeDir();
  fs.mkdirSync(home, { recursive: true });
  const dir = runtimeDir(home);
  const app = createRequire(path.join(dir, 'app.cjs'))(path.join(dir, 'app.cjs'));
  process.exitCode = await app.main({ home, runtimeDir: dir, argv: process.argv.slice(2), exe: process.execPath });
})().catch(e => { console.error('[fuuz-sim] ' + (e.stack || e.message)); process.exit(1); });
