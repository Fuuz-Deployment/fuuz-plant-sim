#!/usr/bin/env node
/*
 * e2e.mjs: start the weigh-scale simulator the way the fuuz-sim app does (node src/main.ts with install/sim.json's env,
 * UI_PORT and a fresh STATE_FILE), run fill cycles and read it over every protocol with real TCP clients, then stop it.
 *
 *   node tools/e2e.mjs [--cycles 3] [--base-port <n>]
 *
 * Each cycle: a fill sequence to the target (REST POST /api/scale/fill), while
 *   MT-SICS        I4, SI, then S after the fill settles (must equal the REST net weight)
 *   continuous     a second of frames: count, checksums, the fixed bits, and the weight against REST
 *   shared data    read wt0101 / st0108, write sp0105 and read it back, and a callback on st0102 that must report the
 *                  produce latch (st0102=1) during the fill
 *   REST           the fill count goes up by one, the produce event is in /api/scale/events
 * Every read counts; the run fails on any failed read, and when the process or a port is still there after the stop.
 * --base-port moves every port (UI base, SICS base+1, continuous base+2, shared data base+3) for a second copy.
 */
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { decodeFrame } from '../src/continuous.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP = path.join(HERE, '..');
const argv = process.argv.slice(2);
const opt = (f, d) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : d);
const CYCLES = Number(opt('--cycles', 3));
const simJson = JSON.parse(fs.readFileSync(path.join(APP, 'install', 'sim.json'), 'utf8'));
const base = opt('--base-port', null);
const env = { ...simJson.env, UI_PORT: String(simJson.ui) };
if (base) { Object.assign(env, { UI_PORT: String(+base), SICS_PORT: String(+base + 1), CONTINUOUS_PORT: String(+base + 2), SHARED_DATA_PORT: String(+base + 3) }); }
const PORTS = { ui: +env.UI_PORT, sics: +env.SICS_PORT, continuous: +env.CONTINUOUS_PORT, shared: +env.SHARED_DATA_PORT };
const URL0 = `http://127.0.0.1:${PORTS.ui}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const t0 = Date.now();
const log = (...a) => console.log(`${((Date.now() - t0) / 1000).toFixed(1).padStart(6)} s`, ...a);
const tally = { reads: 0, failed: 0, errors: [] };
const ok = (what, cond, detail) => { if (cond) { tally.reads++; } else { tally.failed++; tally.errors.push(`${what}: ${detail}`); log('FAIL', what, detail); } return cond; };

const api = async (m, p, b) => { const r = await fetch(URL0 + p, { method: m, headers: { 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined, signal: AbortSignal.timeout(10000) }); return r.json(); };
const listening = port => new Promise(res => { const s = net.connect(port, '127.0.0.1'); s.once('connect', () => { s.destroy(); res(true); }); s.once('error', () => res(false)); });
function lineClient(port) {
  const s = net.connect(port, '127.0.0.1');
  s.setEncoding('latin1');
  let buf = '';
  const lines = [], waiters = [];
  s.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\r\n')) >= 0) { lines.push(buf.slice(0, i)); buf = buf.slice(i + 2); } while (waiters.length && lines.length) { const w = waiters.shift(); clearTimeout(w.t); w.r(lines.shift()); } });
  s.on('error', () => {});
  const ready = new Promise((res, rej) => { s.once('connect', res); s.once('error', rej); });
  const next = (ms = 5000) => new Promise(r => { if (lines.length) { r(lines.shift()); return; } const w = { r, t: setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); r(null); }, ms) }; waiters.push(w); });
  return { ready, next, ask: (l, ms) => { s.write(l + '\r\n'); return next(ms); }, close: () => s.destroy() };
}
function frames(ms) {
  return new Promise(resolve => {
    const s = net.connect(PORTS.continuous, '127.0.0.1');
    let buf = Buffer.alloc(0);
    s.on('data', d => { buf = Buffer.concat([buf, d]); });
    s.on('error', () => {});
    setTimeout(() => { s.destroy(); const out = []; for (let i = buf.indexOf(2); i >= 0 && i + 18 <= buf.length; i = buf.indexOf(2, i + 18)) { out.push(buf.subarray(i, i + 18)); } resolve(out); }, ms);
  });
}

async function main() {
  for (const [k, p] of Object.entries(PORTS)) { if (await listening(p)) { throw new Error(`port ${p} (${k}) is already in use: stop what uses it, or run with --base-port`); } }
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'weigh-scale-e2e-'));
  const proc = spawn(process.execPath, ['src/main.ts'], { cwd: APP, env: { ...process.env, ...env, STATE_FILE: path.join(data, 'config.json') }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let out = '';
  proc.stdout.on('data', d => { out += d; }); proc.stderr.on('data', d => { out += d; });
  const exited = new Promise(r => proc.once('exit', r));
  log(`started pid ${proc.pid}: ui ${PORTS.ui}, MT-SICS ${PORTS.sics}, continuous ${PORTS.continuous}, shared data ${PORTS.shared}`);
  try {
    const up = Date.now();
    for (;;) { try { if ((await fetch(URL0 + '/api/health', { signal: AbortSignal.timeout(2000) })).ok) { break; } } catch { /* not yet */ } if (Date.now() - up > 60000) { throw new Error('no health in 60 s:\n' + out); } await sleep(200); }
    for (const [k, p] of Object.entries(PORTS)) { ok(`listen ${k}`, await listening(p), `port ${p} not listening`); }
    log('healthy; every port listens');
    await api('PUT', '/api/scale/settings', { target: 10, fineFeed: 1, spill: 0.1 });
    for (let c = 1; c <= CYCLES; c++) {
      log(`cycle ${c}/${CYCLES}`);
      const before = await api('GET', '/api/scale');
      const sics = lineClient(PORTS.sics), sd = lineClient(PORTS.shared);
      await Promise.all([sics.ready, sd.ready]);
      const id = await sics.ask('I4');
      ok('MT-SICS I4', /^I4 A "WS60-/.test(id || ''), id);
      const si = await sics.ask('SI');
      ok('MT-SICS SI', /^S [SD] +-?\d+\.\d\d kg$/.test(si || ''), si);
      const w = await sd.ask('read wt0101 st0108');
      ok('shared data read', new RegExp(`^00R\\d{3}~-?\\d+\\.\\d\\d~kg~${before.fillCount}~~$`).test(w || ''), w);
      const target = (10 + c / 10).toFixed(2);
      const wr = await sd.ask(`write sp0105=${target}`);
      ok('shared data write', /^00R\d{3}~OK~$/.test(wr || ''), wr);
      const rb = await sd.ask('read sp0105');
      ok('shared data read-back', (rb || '').split('~')[1] === target, rb);
      const cbOk = await sd.ask('callback st0102');
      ok('shared data callback', /^00R\d{3}~OK~$/.test(cbOk || ''), cbOk);
      const first = await sd.next(3000);
      ok('callback first values', /^00C\d{3}~st0102=0$/.test(first || ''), first);
      const fill = await api('POST', '/api/scale/fill', { cycles: 1, holdS: 2, fastRate: 4, fineRate: 0.5 });
      ok('REST fill', fill && fill.phase && fill.phase !== 'idle', JSON.stringify(fill).slice(0, 200));
      /* while it fills: the continuous output */
      const f = await frames(1000);
      const dec = f.map(decodeFrame);
      ok('continuous frames', f.length >= 8 && f.length <= 13, `${f.length} frames in 1 s`);
      ok('continuous checksums', dec.length > 0 && dec.every(d => d.checksumOk && d.fixedBits), JSON.stringify(dec.filter(d => !d.checksumOk || !d.fixedBits).slice(0, 2)));
      /* the produce latch, pushed by the callback */
      let cb = null;
      for (let i = 0; i < 40 && !cb; i++) { const l = await sd.next(1000); if (l && /st0102=1/.test(l)) { cb = l; } }
      ok('callback produce', !!cb, 'no st0102=1 callback in 40 s');
      if (!cb) { for (const e of (await api('GET', '/api/scale/events?limit=40')).events) { log('  event', e.type, e.text); } }
      const s = await api('GET', '/api/scale');
      const sline = await sics.ask('S', 8000);
      const m = /^S S +(-?\d+\.\d\d) kg$/.exec(sline || '');
      const now = await api('GET', '/api/scale');
      ok('MT-SICS S', !!m && Math.abs(+m[1] - now.net) <= 0.011, `${sline} vs REST net ${now.net}`);
      ok('in tolerance at produce', s.latched && Math.abs(s.netKg - +target) <= 0.05 + 1e-9, `net ${s.netKg} target ${target}`);
      const g = await frames(400);
      const last = g.length ? decodeFrame(g[g.length - 1]) : null;
      const rest = await api('GET', '/api/scale');
      ok('continuous weight', !!last && Math.abs(last.weight - (rest.tareActive ? rest.net : rest.gross)) <= 0.011, `${last && last.weight} vs ${rest.net}`);
      for (let i = 0; i < 60; i++) { if ((await api('GET', '/api/scale')).phase === 'idle') { break; } await sleep(500); }
      const after = await api('GET', '/api/scale');
      ok('fill count', after.fillCount === before.fillCount + 1, `${before.fillCount} -> ${after.fillCount}`);
      const ev = (await api('GET', '/api/scale/events?limit=100')).events.filter(e => e.type === 'produce');
      ok('produce event', ev.length === after.fillCount, `${ev.length} produce events, fill count ${after.fillCount}`);
      ok('back to idle', after.phase === 'idle', after.phase);
      await sd.ask('xcallback');
      sics.close(); sd.close();
      log(`cycle ${c}: net at produce ${s.net} kg (target ${target}), fill count ${after.fillCount}, ${tally.reads} reads, ${tally.failed} failed`);
    }
  } finally {
    proc.kill();
    await Promise.race([exited, sleep(10000)]);
    await sleep(500);
    for (const [k, p] of Object.entries(PORTS)) { ok(`stopped ${k}`, !(await listening(p)), `port ${p} still listening after the stop`); }
    ok('process exited', proc.exitCode !== null || proc.signalCode !== null, 'still running');
    fs.rmSync(data, { recursive: true, force: true });
  }
  log(`done: ${CYCLES} cycles, ${tally.reads} reads, ${tally.failed} failed`);
  console.log('RESULT ' + JSON.stringify({ cycles: CYCLES, ...tally }));
  process.exit(tally.failed ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
