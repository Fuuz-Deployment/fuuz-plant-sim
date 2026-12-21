#!/usr/bin/env node
/*
 * test-apps.mjs: every simulator's own tests, one app at a time, each from its own folder with its own `npm test`
 * script. One `node --test "apps/*\/test/*.test.mjs"` run ignored each app's --test-concurrency and --test-timeout
 * (coil-line needs one file at a time and 300 s, omron-nx 180 s) and ran every app's servers at once, so slow
 * OPC UA tests were cancelled.
 *
 *   node tools/test-apps.mjs [--only <id,...>] [--skip <id,...>] [--timeout <minutes per app, default 20>]
 *
 * Prints each app's tests / pass / fail / skipped / cancelled / todo (from its TAP summary) and exits 1 when any app
 * fails, is cancelled or does not finish.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SIMS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const opt = (f, d) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : d);
const list = v => (v ? v.split(',').map(s => s.trim()).filter(Boolean) : null);
const only = list(opt('--only', '')), skip = list(opt('--skip', '')) || [];
const timeoutMs = Number(opt('--timeout', 20)) * 60_000;

const apps = fs.readdirSync(path.join(SIMS, 'apps')).filter(id => {
  const p = path.join(SIMS, 'apps', id, 'package.json');
  if (!fs.existsSync(p)) { return false; }
  return Boolean(JSON.parse(fs.readFileSync(p, 'utf8')).scripts?.test);
}).filter(id => (!only || only.includes(id)) && !skip.includes(id)).sort();

/* the app's own test script; its summary is read from the spec (ℹ) or TAP (#) lines, whichever the script prints */
function run(id) {
  return new Promise(resolve => {
    const t0 = Date.now();
    const child = spawn(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['test'], {
      cwd: path.join(SIMS, 'apps', id), shell: process.platform === 'win32', env: { ...process.env, FORCE_COLOR: '0' }
    });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });
    const timer = setTimeout(() => { child.kill(); }, timeoutMs);
    child.on('close', code => {
      clearTimeout(timer);
      const n = k => { const m = new RegExp('^(?:#|\u2139) ' + k + ' (\\d+)\\s*$', 'gm'); let v = null, r; while ((r = m.exec(out))) { v = Number(r[1]); } return v; };
      resolve({ id, code, secs: Math.round((Date.now() - t0) / 1000), out,
        tests: n('tests'), pass: n('pass'), fail: n('fail'), skipped: n('skipped'), cancelled: n('cancelled'), todo: n('todo') });
    });
  });
}

const results = [];
for (const id of apps) {
  const r = await run(id);
  const ok = r.code === 0 && r.tests !== null && !r.fail && !r.cancelled;
  results.push({ ...r, ok });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${id.padEnd(22)} tests ${r.tests ?? '?'}  pass ${r.pass ?? '?'}  fail ${r.fail ?? '?'}  skipped ${r.skipped ?? 0}  cancelled ${r.cancelled ?? 0}  (${r.secs} s)`);
  if (!ok) { console.log(r.out.split(/\r?\n/).filter(l => /^not ok|^\s*\u2716|Error|error:/.test(l)).slice(0, 12).map(l => '       ' + l).join('\n')); }
}
const sum = k => results.reduce((a, r) => a + (r[k] || 0), 0);
const bad = results.filter(r => !r.ok);
console.log(`\n${results.length} apps: tests ${sum('tests')}, pass ${sum('pass')}, fail ${sum('fail')}, skipped ${sum('skipped')}, cancelled ${sum('cancelled')}, todo ${sum('todo')}`);
if (bad.length) { console.log('failed: ' + bad.map(r => r.id).join(', ')); process.exit(1); }
