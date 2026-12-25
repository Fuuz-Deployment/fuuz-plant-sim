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

/*
 * Several versions can share one data folder and run at the same time (an installed one and a test
 * copy, or `fuuz-sim mcp` left open across an upgrade), and each reads its runtime folder for as long
 * as it runs. So every process leaves a mark, <home>/runtime/in-use/<id>/<pid>, and only a version
 * whose marks all belong to ended processes is removed. A version that never left a mark comes from a
 * build older than the marks: it cannot be told whether it is running, so it is kept.
 */
const marksDir = (home, id) => path.join(home, 'runtime', 'in-use', id);

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; }
}

function markInUse(home, id) {
  const f = path.join(marksDir(home, id), String(process.pid));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, '');
  liveMarks(home, id);
  process.on('exit', () => { try { fs.unlinkSync(f); } catch { /* an ended process's mark does not count */ } });
}

/* the marks of running processes; those of ended ones are deleted */
function liveMarks(home, id) {
  const dir = marksDir(home, id);
  return fs.readdirSync(dir).filter(m => { if (alive(Number(m))) { return true; } fs.rmSync(path.join(dir, m), { force: true }); return false; });
}

function inUse(home, id) {
  try { return liveMarks(home, id).length > 0; } catch (e) { if (e.code === 'ENOENT') { return true; } throw e; }
}

/* remove the versions no process uses, and what an interrupted start left. Never stops the start. */
function removeUnused(home, id) {
  const root = path.join(home, 'runtime');
  for (const d of fs.readdirSync(root)) {
    try {
      const temp = /^[0-9a-f]+\.(?:tmp|old)-(\d+)$/.exec(d);
      if (temp) {
        if (!alive(Number(temp[1]))) { fs.rmSync(path.join(root, d), { recursive: true, force: true }); }
        continue;
      }
      if (d === id || !/^[0-9a-f]+$/.test(d) || inUse(home, d)) { continue; }
      /* move it away in one step, then look again: that version may have been starting meanwhile */
      const old = path.join(root, d + '.old-' + process.pid);
      fs.renameSync(path.join(root, d), old);
      if (inUse(home, d) && !fs.existsSync(path.join(root, d))) { fs.renameSync(old, path.join(root, d)); continue; }
      fs.rmSync(old, { recursive: true, force: true });
    } catch { /* another start is removing it too, or Windows has a file of it open: next start */ }
  }
}

function runtimeDir(home, id, pack) {
  const dir = path.join(home, 'runtime', id);
  const complete = () => fs.existsSync(path.join(dir, '.complete'));
  markInUse(home, id);
  if (!complete()) {
    const tmp = dir + '.tmp-' + process.pid;
    fs.rmSync(tmp, { recursive: true, force: true });
    const t0 = Date.now();
    unpack(pack(), tmp);
    fs.writeFileSync(path.join(tmp, '.complete'), new Date().toISOString());
    /* the same version may have been started twice at once: whichever folder is there first is in use,
       so it is replaced only when it is incomplete. Windows keeps a new folder busy for a moment
       (antivirus, the indexer): a few tries, about 5 s */
    for (let i = 0; !complete(); i++) {
      try {
        if (i) { fs.rmSync(dir, { recursive: true, force: true }); }
        fs.renameSync(tmp, dir);
      } catch (e) {
        if (complete()) { break; }
        if (i >= 20 || !['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY', 'EEXIST'].includes(e.code)) { throw e; }
        if (i) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250); }
      }
    }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    console.error('[fuuz-sim] unpacked runtime ' + id + ' in ' + (Date.now() - t0) + ' ms');
  }
  removeUnused(home, id);
  return dir;
}

async function start() {
  const sea = require('node:sea');
  const home = homeDir();
  fs.mkdirSync(home, { recursive: true });
  const dir = runtimeDir(home, Buffer.from(sea.getAsset('runtime.id')).toString('utf8').trim(), () => Buffer.from(sea.getAsset('runtime.pack')));
  const app = createRequire(path.join(dir, 'app.cjs'))(path.join(dir, 'app.cjs'));
  process.exitCode = await app.main({ home, runtimeDir: dir, argv: process.argv.slice(2), exe: process.execPath });
}

if (require('node:sea').isSea()) {
  start().catch(e => { console.error('[fuuz-sim] ' + (e.stack || e.message)); process.exit(1); });
} else {
  module.exports = { runtimeDir }; /* test/launcher.test.mjs */
}
