/*
 * lib.mjs: start an unpacked simulator release folder the way the fuuz-sim app does (`node <scripts.start file>` in
 * the folder, sim.json's env, UI_PORT, STATE_FILE in a fresh data folder) and wait for its health to answer 200.
 *
 *   node install/test/lib.mjs <folder>...     starts each in turn and prints how long health took (exit 1 on a failure)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const WIN = process.platform === 'win32';
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* the addresses on this computer: the EtherNet/IP PLCs bind 198.18.0.x, which a CI runner does not have */
const localIps = new Set(Object.values(os.networkInterfaces()).flat().map(a => a?.address).filter(Boolean));
/* each missing address becomes a loopback address of its own (127.0.0.2, .3, …: Linux and Windows answer on all of
   127/8), so two PLCs on the same port still both start */
function runEnv(simJson, stateFile) {
  const env = { ...(simJson.env || {}) };
  const alias = new Map();
  for (const [k, v] of Object.entries(env)) {
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(v) || v === '0.0.0.0' || localIps.has(v)) { continue; }
    if (!alias.has(v)) { alias.set(v, process.platform === 'darwin' ? '127.0.0.1' : `127.0.0.${alias.size + 2}`); }
    env[k] = alias.get(v);
  }
  return { ...env, UI_PORT: String(simJson.ui), STATE_FILE: stateFile };
}
function stopTree(proc) {
  if (proc.exitCode !== null || proc.signalCode !== null) { return; }
  if (WIN) { spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } else { try { process.kill(-proc.pid, 'SIGTERM'); } catch { /* gone */ } }
}
async function waitClosed(proc) { for (let i = 0; i < 100 && proc.exitCode === null && proc.signalCode === null; i++) { await sleep(100); } }

/* start an unpacked release folder as the fuuz-sim app does; resolves with the ms until health answered 200 */
export async function startBuilt(dir, { timeoutMs = 120000, log } = {}) {
  const simJson = JSON.parse(fs.readFileSync(path.join(dir, 'install', 'sim.json'), 'utf8'));
  const pj = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const cmd = pj.scripts.start.replace(/^node\s+/, '').split(/\s+/);
  const data = fs.mkdtempSync(path.join(os.tmpdir(), `sim-data-${simJson.id}-`));
  const logFile = log || path.join(data, 'sim.log');
  const out = fs.openSync(logFile, 'w');
  const proc = spawn(process.execPath, cmd, { cwd: dir, env: { ...process.env, ...runEnv(simJson, path.join(data, 'config.json')) }, stdio: ['ignore', out, out], windowsHide: true, detached: !WIN });
  fs.closeSync(out);
  const t0 = Date.now();
  const url = `http://127.0.0.1:${simJson.ui}${simJson.health || '/api/health'}`;
  let last = '';
  try {
    while (Date.now() - t0 < timeoutMs) {
      if (proc.exitCode !== null || proc.signalCode !== null) { throw new Error(`exited (${proc.exitCode ?? proc.signalCode}) before ${url} answered:\n${fs.readFileSync(logFile, 'utf8').slice(-2000)}`); }
      try { const r = await fetch(url, { signal: AbortSignal.timeout(3000) }); if (r.status === 200) { return { ms: Date.now() - t0, url }; } last = 'HTTP ' + r.status; } catch (e) { last = e.cause?.code || e.message; }
      await sleep(500);
    }
    throw new Error(`${url} did not answer 200 in ${timeoutMs / 1000} s (last: ${last}):\n${fs.readFileSync(logFile, 'utf8').slice(-2000)}`);
  } finally {
    stopTree(proc);
    await waitClosed(proc);
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let bad = 0;
  for (const dir of process.argv.slice(2)) {
    try { const r = await startBuilt(path.resolve(dir)); console.log(`ok    ${path.basename(dir).padEnd(22)} ${r.url} answered 200 in ${r.ms} ms`); } catch (e) { bad++; console.log(`FAIL  ${path.basename(dir).padEnd(22)} ${e.message.split('\n')[0]}`); console.log(e.message.split('\n').slice(1).join('\n')); }
  }
  process.exitCode = bad ? 1 : 0;
}
