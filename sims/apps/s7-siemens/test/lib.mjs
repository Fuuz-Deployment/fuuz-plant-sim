/* Test helpers: start the app on random ports, call the control API, run python-snap7 from the test venv. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { main } from '../src/main.mjs';

export async function start(preset, { settings } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 's7-'));
  const ctx = await main({ env: { STATE_FILE: path.join(tmp, 'c.json'), UI_PORT: '0', UI_HOST: '127.0.0.1', PRESET: preset }, handleSignals: false, protocolPort: 0, protocolHost: '127.0.0.1', opcuaPort: 0 });
  if (settings) { ctx.sim.setSettings(settings); }
  const base = `http://127.0.0.1:${ctx.port}`;
  const api = (m, p, b) => fetch(base + p, { method: m, headers: { 'content-type': 'application/json' }, body: b === undefined ? undefined : JSON.stringify(b) }).then(r => r.json());
  return {
    ...ctx, base, api, port: ctx.server.port,
    stop: async () => { ctx.line.close(); await ctx.server.close(); await ctx.shutdown(); fs.rmSync(tmp, { recursive: true, force: true }); }
  };
}

export const wait = ms => new Promise(r => setTimeout(r, ms));

/* The python-snap7 venv (sims/.venv-test) or SIMS_PYTHON; null when absent (python tests skip). */
export function python() {
  if (process.env.SIMS_PYTHON) { return process.env.SIMS_PYTHON; }
  const root = fileURLToPath(new URL('../../../.venv-test/', import.meta.url));
  for (const p of [path.join(root, 'Scripts', 'python.exe'), path.join(root, 'bin', 'python')]) { if (fs.existsSync(p)) { return p; } }
  return null;
}

export function hasSnap7(py) {
  if (!py) { return false; }
  const r = spawnSync(py, ['-c', 'import snap7; print(snap7.__version__ if hasattr(snap7, "__version__") else "ok")'], { encoding: 'utf8' });
  return r.status === 0;
}

/*
 * Run a python snippet; `A` holds the JSON args, the snippet sets `R` (a dict), printed as JSON.
 * Runs synchronously, so the server must not need this event loop: call it from a worker (runPy).
 */
const HEADER = `
import json, sys, time, snap7
from snap7.type import Area
A = json.loads(sys.argv[1])
R = {}
def err(f):
    try:
        f(); return None
    except Exception as e:
        return str(e)
`;

export function runPy(py, code, args) {
  /* spawnSync would block the server's event loop, so use the async spawn */
  return new Promise((resolve, reject) => {
    import('node:child_process').then(({ spawn }) => {
      const p = spawn(py, ['-c', HEADER + code + '\nprint(json.dumps(R, default=str))', JSON.stringify(args)], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '', errOut = '';
      p.stdout.on('data', d => { out += d; });
      p.stderr.on('data', d => { errOut += d; });
      const t = setTimeout(() => { p.kill(); reject(new Error('python timed out: ' + errOut)); }, 30000);
      p.on('close', code => {
        clearTimeout(t);
        const line = out.trim().split(/\r?\n/).pop();
        try { resolve(JSON.parse(line)); } catch { reject(new Error(`python exit ${code}: ${errOut || out}`)); }
      });
    });
  });
}
