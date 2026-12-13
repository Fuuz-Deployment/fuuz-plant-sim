/*
 * Shared harness for the Modbus conformance tests: start each Modbus sim in-process on a random port, and run
 * probe.py (pymodbus 3.x + a raw MBAP socket) against it. Tests skip when no Python with pymodbus is found:
 * set SIMS_PYTHON, or create sims/.venv-test (pip install pymodbus).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SIMS = path.resolve(HERE, '../..');

export const PY = [process.env.SIMS_PYTHON, ...['Scripts/python.exe', 'bin/python'].map(p => path.join(SIMS, '.venv-test', p)).filter(p => fs.existsSync(p)), 'python3', 'python']
  .filter(Boolean).find(p => spawnSync(p, ['-I', '-c', 'import pymodbus'], { encoding: 'utf8' }).status === 0);
export const SKIP = PY ? false : 'no Python with pymodbus (set SIMS_PYTHON or create sims/.venv-test with pymodbus)';

export const sleep = ms => new Promise(r => setTimeout(r, ms));

/* run a probe plan against a port; returns one result per probe */
export async function probe(port, probes, { timeout = 5 } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mbprobe-'));
  const plan = path.join(tmp, 'plan.json');
  fs.writeFileSync(plan, JSON.stringify({ timeout, probes }));
  try {
    const { stdout } = await run(PY, ['-I', path.join(HERE, 'probe.py'), String(port), plan], { timeout: 120000 });
    return JSON.parse(stdout.trim().split('\n').pop());
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

const mod = rel => import(new URL('../../.sims/' + rel, import.meta.url).href);
const tmpState = prefix => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); return { dir: d, file: path.join(d, 'c.json') }; };

/*
 * start('energy-link150' | 'energy-fena21' | 'ai-datacenter' | 'fanuc' | 'distillery', settings?)
 * → { sim, port, stop }
 */
export async function start(name, settings = {}) {
  const st = tmpState('mbconf-');
  const env = { STATE_FILE: st.file, UI_PORT: '0', UI_HOST: '127.0.0.1' };
  let ctx, port, stop;
  if (name.startsWith('energy-')) {
    const { main } = await mod('modbus-energy/src/main.mjs');
    ctx = await main({ env: { ...env, PRESET: name === 'energy-link150' ? 'schneider-link150-pm5560' : 'abb-acs880-fena21' }, handleSignals: false, protocolPort: 0, protocolHost: '127.0.0.1' });
    stop = async () => { await ctx.server.close(); await ctx.shutdown(); };
  } else if (name === 'ai-datacenter') {
    const { main } = await mod('ai-datacenter/src/main.mjs');
    ctx = await main({ env, handleSignals: false, ports: { modbus: 0, dcgm: 0, prom: 0, redfish: 0, slurm: 0 } });
    stop = async () => { await ctx.close(); await ctx.shutdown(); };
  } else {
    const { main } = await mod(name === 'fanuc' ? 'modbus-fanuc-robot/src/main.mjs' : 'modbus-distillery/src/main.mjs');
    ctx = await main({ env, handleSignals: false, protocolPort: 0, protocolHost: '127.0.0.1' });
    stop = async () => { await ctx.server.close(); await ctx.shutdown(); };
  }
  if (Object.keys(settings).length) { ctx.sim.setSettings(settings); }
  port = ctx.server.port;
  return { sim: ctx.sim, ctx, port, stop: async () => { await stop(); fs.rmSync(st.dir, { recursive: true, force: true }); } };
}

/* word helpers, independent of every app's codec */
export const f32be = ([hi, lo]) => { const b = Buffer.alloc(4); b.writeUInt16BE(hi, 0); b.writeUInt16BE(lo, 2); return b.readFloatBE(0); };
export const i64be = w => { const b = Buffer.alloc(8); w.forEach((x, i) => b.writeUInt16BE(x, i * 2)); return b.readBigInt64BE(0); };
export const u32be = ([hi, lo]) => hi * 65536 + lo;
export const s16 = w => (w > 0x7FFF ? w - 0x10000 : w);
export const utf8 = words => Buffer.from(words.flatMap(w => [w >> 8, w & 0xFF])).toString('utf8').replace(/\0+$/, '');
export const hex = (...bytes) => Buffer.from(bytes.flat()).toString('hex');
export const u16 = n => [(n >> 8) & 0xFF, n & 0xFF];
