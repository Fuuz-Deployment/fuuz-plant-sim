/*
 * The historian's own InfluxDB 3 Core: find or download the program for this computer, check it, start it as a child
 * process and stop it with the historian.
 *
 *   const srv = await startInfluxdb({ dataDir, port, bind, log });   // srv.url, srv.pid, srv.stop()
 *
 * The program: HISTORIAN_INFLUXDB (a path to influxdb3 / influxdb3.exe) when set; otherwise the release pinned in
 * influxdb-release.json, downloaded once into <dataDir>/influxdb3-core-<version>/. The archive's SHA-256 must match
 * the pinned one before anything is unpacked; a folder whose .verified file names that checksum is used as it is.
 * Unpacking uses the system tar (Windows 10 and later ship one in System32 that also reads .zip).
 *
 * The database files live in <dataDir>/influxdb-data. It runs without authentication (sim only) and with telemetry
 * upload off, on a loopback port of its own; the historian forwards bind:port to that port (forward() below), so what
 * the Fuuz gateway reaches is the historian's Node process, as with every other simulator. influxdb3 never listens
 * beyond loopback, so a firewall that lets Node in needs no rule for an influxdb3 program in each data folder (Windows'
 * blocks a program it was never asked about: every connection from a Docker engine in WSL). A guard process
 * (src/guard.mjs) stops it if the historian is killed without a chance to clean up, and a pid file lets the next start
 * stop one that was left behind.
 */
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const RELEASE = JSON.parse(fs.readFileSync(path.join(HERE, 'influxdb-release.json'), 'utf8'));
export const hostKey = (platform = process.platform, arch = process.arch) => `${platform}-${arch}`;
const EXE = process.platform === 'win32' ? 'influxdb3.exe' : 'influxdb3';

export const sha256File = file => new Promise((resolve, reject) => {
  const h = crypto.createHash('sha256');
  fs.createReadStream(file).on('error', reject).on('data', d => h.update(d)).on('end', () => resolve(h.digest('hex')));
});

function findExe(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isFile() && e.name === EXE) { return p; }
  }
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory() && e.name !== 'python') { const p = findExe(path.join(dir, e.name)); if (p) { return p; } }
  }
  return null;
}

function untar(archive, dir) {
  const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  execFileSync(tar, [archive.endsWith('.zip') ? '-xf' : '-xzf', archive, '-C', dir], { stdio: ['ignore', 'ignore', 'pipe'] });
}

/* the influxdb3 program: given, already verified, or downloaded, checked and unpacked now */
export async function locateInfluxdb({ dataDir, env = process.env, log = () => {}, release = RELEASE, key = hostKey() } = {}) {
  if (env.HISTORIAN_INFLUXDB) {
    if (!fs.existsSync(env.HISTORIAN_INFLUXDB)) { throw new Error(`HISTORIAN_INFLUXDB: no file ${env.HISTORIAN_INFLUXDB}`); }
    return env.HISTORIAN_INFLUXDB;
  }
  const build = release.builds[key];
  if (!build) {
    throw new Error(`${release.product} ${release.version} has no build for ${key} (InfluxData publishes ${Object.keys(release.builds).join(', ')}). ` +
      'Set HISTORIAN_INFLUXDB to an influxdb3 program, or HISTORIAN_URL to a running InfluxDB 3.');
  }
  const dir = path.join(dataDir, `influxdb3-core-${release.version}`);
  const marker = path.join(dir, '.verified');
  if (fs.existsSync(marker) && fs.readFileSync(marker, 'utf8').trim() === build.sha256) {
    const exe = findExe(dir);
    if (exe) { return exe; }
  }
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const archive = path.join(dataDir, path.basename(new URL(build.url).pathname));
  log(`downloading ${build.url}`);
  const r = await fetch(build.url);
  if (!r.ok) { throw new Error(`download ${build.url}: HTTP ${r.status}`); }
  const tmp = archive + '.part';
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(tmp);
    out.on('error', reject).on('finish', resolve);
    (async () => { for await (const chunk of r.body) { if (!out.write(chunk)) { await new Promise(res => out.once('drain', res)); } } out.end(); })().catch(reject);
  });
  const got = await sha256File(tmp);
  if (got !== build.sha256) { fs.rmSync(tmp, { force: true }); throw new Error(`${path.basename(archive)}: SHA-256 ${got}, expected ${build.sha256}; not used`); }
  fs.renameSync(tmp, archive);
  log(`SHA-256 ok (${got}); unpacking`);
  untar(archive, dir);
  fs.rmSync(archive, { force: true });
  const exe = findExe(dir);
  if (!exe) { throw new Error(`${path.basename(archive)}: no ${EXE} inside`); }
  if (process.platform !== 'win32') { fs.chmodSync(exe, 0o755); }
  fs.writeFileSync(marker, build.sha256 + '\n');
  return exe;
}

const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/* stop an influxdb3 a killed historian left behind (its pid file names it and it still runs from our folder) */
function stopLeftover(pidFile, exe, log) {
  let pid;
  try { pid = Number(fs.readFileSync(pidFile, 'utf8').trim()); } catch { return; }
  if (!pid || !alive(pid)) { return; }
  let same = true;
  if (process.platform === 'win32') {
    try { same = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8' }).toLowerCase().includes('influxdb3'); } catch { same = false; }
  } else {
    try { same = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(path.basename(exe)); } catch { same = true; }
  }
  if (same) { log(`stopping the InfluxDB left from the last run (pid ${pid})`); try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
}

/* binDir: where the program is kept (default dataDir; the tests share one between runs) */
export async function startInfluxdb({ dataDir, binDir = dataDir, port = 9124, bind = '0.0.0.0', env = process.env, log = () => {} } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  const exe = await locateInfluxdb({ dataDir: binDir, env, log });
  const pidFile = path.join(dataDir, 'influxdb3.pid');
  stopLeftover(pidFile, exe, log);
  const inner = await freeLoopbackPort();
  const args = ['serve', '--node-id', 'historian', '--object-store', 'file', '--data-dir', path.join(dataDir, 'influxdb-data'),
    '--http-bind', `127.0.0.1:${inner}`, '--without-auth', '--disable-telemetry-upload',
    /* a write answers once it is in the WAL: 100 ms (InfluxData's advice for local disks) instead of 1 s per POST */
    '--wal-flush-interval', '100ms',
    /* the default (432 files, about 72 hours) is too few for HISTORY_TTL_HOURS 0 with 28 days of backfill */
    '--query-file-limit', String(Number(env.HISTORIAN_QUERY_FILE_LIMIT) || 20000),
    '--log-filter', env.HISTORIAN_INFLUXDB_LOG || 'warn'];
  const child = spawn(exe, args, { cwd: path.dirname(exe), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const tail = [];
  const keep = d => { for (const l of String(d).split(/\r?\n/)) { if (l.trim()) { tail.push(l); if (tail.length > 50) { tail.shift(); } } } };
  child.stdout.on('data', keep); child.stderr.on('data', keep);
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  fs.writeFileSync(pidFile, String(child.pid));
  /* the guard stops influxdb3 if this process dies without running its exit handlers (killed) */
  const guard = spawn(process.execPath, [path.join(HERE, 'guard.mjs'), String(process.pid), String(child.pid)], { stdio: 'ignore', detached: true, windowsHide: true });
  guard.unref();
  let exited = null;
  child.once('exit', (code, signal) => { exited = { code, signal }; });
  let fwd;
  try { fwd = await forward({ port, bind, to: inner }); } catch (e) { try { child.kill('SIGKILL'); } catch { /* gone */ } try { process.kill(guard.pid); } catch { /* gone */ } throw e; }
  const stop = () => {
    fwd.close();
    if (exited === null) { try { child.kill('SIGKILL'); } catch { /* gone */ } }
    try { process.kill(guard.pid); } catch { /* gone */ }
    try { fs.rmSync(pidFile, { force: true }); } catch { /* ignore */ }
  };
  return { url: `http://127.0.0.1:${inner}`, pid: child.pid, port, innerPort: inner, exe, version: RELEASE.version, child, tail, stop, exited: () => exited };
}

/* a free TCP port on loopback, for influxdb3's own listener */
export function freeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer().once('error', reject).listen({ port: 0, host: '127.0.0.1', exclusive: true }, () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

/* bind:port -> 127.0.0.1:to, byte for byte (HTTP keep-alive and streaming answers included); close() ends every connection */
export function forward({ port, bind = '0.0.0.0', to }) {
  const conns = new Set();
  const server = net.createServer(client => {
    const up = net.connect({ host: '127.0.0.1', port: to });
    conns.add(client); conns.add(up);
    const end = () => { client.destroy(); up.destroy(); conns.delete(client); conns.delete(up); };
    client.on('error', end); up.on('error', end); client.on('close', end); up.on('close', end);
    client.pipe(up); up.pipe(client);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ port, host: bind, exclusive: true }, () => {
      server.off('error', reject);
      resolve({ port: server.address().port, close: () => { server.close(); for (const c of conns) { c.destroy(); } conns.clear(); } });
    });
  });
}
