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
 * (src/guard.ts) stops it if the historian is killed without a chance to clean up, and a pid file lets the next start
 * stop one that was left behind.
 */
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeRelease, decodeServerEnv, type Env, type Release } from './schemas.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/* this file's own extension: .ts from a checkout, .js in a release build (install/build-sims.mjs) */
const EXT = path.extname(fileURLToPath(import.meta.url));
const RELEASE_FILE = path.join(HERE, 'influxdb-release.json');
export const RELEASE: Release = decodeRelease(JSON.parse(fs.readFileSync(RELEASE_FILE, 'utf8')), RELEASE_FILE);
export const hostKey = (platform: string = process.platform, arch: string = process.arch): string => `${platform}-${arch}`;
const EXE = process.platform === 'win32' ? 'influxdb3.exe' : 'influxdb3';
type Log = (m: string) => void;

export const sha256File = (file: string): Promise<string> => new Promise((resolve, reject) => {
  const h = crypto.createHash('sha256');
  fs.createReadStream(file).on('error', reject).on('data', d => h.update(d)).on('end', () => resolve(h.digest('hex')));
});

function findExe(dir: string): string | null {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isFile() && e.name === EXE) { return p; }
  }
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory() && e.name !== 'python') { const p = findExe(path.join(dir, e.name)); if (p) { return p; } }
  }
  return null;
}

function untar(archive: string, dir: string): void {
  const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  execFileSync(tar, [archive.endsWith('.zip') ? '-xf' : '-xzf', archive, '-C', dir], { stdio: ['ignore', 'ignore', 'pipe'] });
}

/* the influxdb3 program: given, already verified, or downloaded, checked and unpacked now */
export async function locateInfluxdb({ dataDir, env = process.env, log = () => {}, release = RELEASE, key = hostKey() }:
  { dataDir: string; env?: Env; log?: Log; release?: Release; key?: string }): Promise<string> {
  const { exe: given } = decodeServerEnv(env);
  if (given) {
    if (!fs.existsSync(given)) { throw new Error(`HISTORIAN_INFLUXDB: no file ${given}`); }
    return given;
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
  const body = r.body;
  if (!body) { throw new Error(`download ${build.url}: no body`); }
  await new Promise<void>((resolve, reject) => {
    const out = fs.createWriteStream(tmp);
    out.on('error', reject).on('finish', resolve);
    (async () => { for await (const chunk of body) { if (!out.write(chunk)) { await new Promise<void>(res => out.once('drain', () => res())); } } out.end(); })().catch(reject);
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

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } };

/* the pid is an influxdb3, not a program that got the number later; false when that cannot be told */
function isInfluxdb(pid: number, exe: string): boolean {
  try {
    const text = process.platform === 'win32' ? execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8' })
      : process.platform === 'linux' ? fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8')
      : execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
    return text.toLowerCase().includes(path.basename(exe).toLowerCase());
  } catch { return false; }
}

/* stop an influxdb3 a killed historian left behind (its pid file names it) */
export function stopLeftover(pidFile: string, exe: string, log: Log): void {
  let pid: number;
  try { pid = Number(fs.readFileSync(pidFile, 'utf8').trim()); } catch { return; }
  if (pid && alive(pid) && isInfluxdb(pid, exe)) { log(`stopping the InfluxDB left from the last run (pid ${pid})`); try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
}

/* binDir: where the program is kept (default dataDir; the tests share one between runs) */
export interface InfluxdbServer {
  url: string; pid: number | undefined; port: number; innerPort: number; exe: string; version: string; child: ChildProcess; tail: string[];
  stop: () => void; exited: () => { code: number | null; signal: NodeJS.Signals | null } | null;
}

export async function startInfluxdb({ dataDir, binDir = dataDir, port = 9124, bind = '0.0.0.0', env = process.env, log = () => {} }:
  { dataDir: string; binDir?: string; port?: number; bind?: string; env?: Env; log?: Log }): Promise<InfluxdbServer> {
  const scfg = decodeServerEnv(env);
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
    '--query-file-limit', String(scfg.queryFileLimit),
    '--log-filter', scfg.logFilter,
    ...(scfg.memoryCaps ? MEMORY_ARGS : [])];
  const child = spawn(exe, args, { cwd: path.dirname(exe), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const tail: string[] = [];
  const keep = (d: unknown): void => { for (const l of String(d).split(/\r?\n/)) { if (l.trim()) { tail.push(l); if (tail.length > 50) { tail.shift(); } } } };
  child.stdout.on('data', keep); child.stderr.on('data', keep);
  await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  fs.writeFileSync(pidFile, String(child.pid));
  /* the guard stops influxdb3 if this process dies without running its exit handlers (killed) */
  const guard = spawn(process.execPath, [path.join(HERE, 'guard' + EXT), String(process.pid), String(child.pid)], { stdio: 'ignore', detached: true, windowsHide: true });
  guard.unref();
  let exited: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  child.once('exit', (code, signal) => { exited = { code, signal }; });
  let fwd: { port: number; close: () => void };
  try { fwd = await forward({ port, bind, to: inner }); } catch (e) { try { child.kill('SIGKILL'); } catch { /* gone */ } try { process.kill(guard.pid as number); } catch { /* gone */ } throw e; }
  const stop = () => {
    fwd.close();
    if (exited === null) { try { child.kill('SIGKILL'); } catch { /* gone */ } }
    try { process.kill(guard.pid as number); } catch { /* gone */ }
    try { fs.rmSync(pidFile, { force: true }); } catch { /* ignore */ }
  };
  return { url: `http://127.0.0.1:${inner}`, pid: child.pid, port, innerPort: inner, exe, version: RELEASE.version, child, tail, stop, exited: () => exited };
}

/*
 * InfluxDB 3 sizes its caches from the computer's RAM: a file cache of 20 %, a write buffer that snapshots at 50 %,
 * a query pool of 20 % and a thread per core. The historian keeps a few days of a few hundred tags, so on a 128 GB
 * PC that grew to about 0.9 GB for data that fits in tens of MB. These caps keep it small; a query that needs more
 * than the pool fails with "resources exhausted" instead of growing. HISTORIAN_INFLUXDB_MEMORY=default turns them off.
 */
export const MEMORY_ARGS: readonly string[] = [
  '--exec-mem-pool-size', '512mb',
  '--file-cache-size', '64mb',
  '--force-snapshot-mem-size', '128mb',
  '--num-datafusion-threads', '2',
  '--snapshot-concurrency-limit', '2',
  '--wal-replay-concurrency-limit', '4'
];

/* a free TCP port on loopback, for influxdb3's own listener */
export function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer().once('error', reject).listen({ port: 0, host: '127.0.0.1', exclusive: true }, () => { const { port } = s.address() as AddressInfo; s.close(() => resolve(port)); });
  });
}

/* InfluxDB has no page at / (it answers 404), and that is what the Fuuz gateway asks an HTTP Client device for to tell
 * whether it is up: a connection that opens with GET / gets InfluxDB's /health instead */
const ROOT = 'GET / HTTP/';
const rootIsHealth = (d: Buffer): Buffer => (d.toString('latin1', 0, ROOT.length) === ROOT ? Buffer.concat([Buffer.from('GET /health HTTP/'), d.subarray(ROOT.length)]) : d);

/* bind:port -> 127.0.0.1:to, byte for byte but for that (HTTP keep-alive and streaming answers included); close() ends every connection */
export function forward({ port, bind = '0.0.0.0', to }: { port: number; bind?: string; to: number }): Promise<{ port: number; close: () => void }> {
  const conns = new Set<net.Socket>();
  const server = net.createServer(client => {
    const up = net.connect({ host: '127.0.0.1', port: to });
    conns.add(client); conns.add(up);
    client.setKeepAlive(true, 30000);   /* a client that lost its power sends no FIN */
    const end = () => { client.destroy(); up.destroy(); conns.delete(client); conns.delete(up); };
    client.on('error', end); up.on('error', end); client.on('close', end); up.on('close', end);
    client.once('data', (d: Buffer) => { up.write(rootIsHealth(d)); client.pipe(up); });
    up.pipe(client);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ port, host: bind, exclusive: true }, () => {
      server.off('error', reject);
      resolve({ port: (server.address() as AddressInfo).port, close: () => { server.close(); for (const c of conns) { c.destroy(); } conns.clear(); } });
    });
  });
}
