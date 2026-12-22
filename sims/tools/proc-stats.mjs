/*
 * proc-stats.mjs: how many open files (macOS, Linux) or handles (Windows) a process holds, and whether a series of such
 * counts is growing. Used by sims-e2e.mjs (--rounds: one sample per simulator per read round) and by the simulators'
 * leak tests. Plain Node, no dependencies.
 *
 *   openHandles([pid, ...])  -> Map pid -> count (null when it cannot be read: the process is gone)
 *       macOS    numbered file descriptors in `lsof -n -P -F f -p <pids>` (cwd, txt and mapped files left out)
 *       Linux    entries of /proc/<pid>/fd
 *       Windows  Get-Process HandleCount (files, sockets, events, registry keys, threads ...: a handle per object)
 *   handleTrend([n0, n1, ...]) -> { first, base, last, min, max, growth, perRound, growing }
 *       the first sample is the warm-up (lazy setup on the first read); base is the second one. growth: the median of
 *       the last quarter of the rounds minus that of the first quarter. growing: growth above max(10, half the rounds),
 *       which a one-per-round leak gives and a level reached early (caches, pools, a history window filling) does not
 */
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

const WIN = process.platform === 'win32';

function run(cmd, argv) {
  const r = spawnSync(cmd, argv, { encoding: 'utf8', maxBuffer: 1 << 26, windowsHide: true });
  return r.error ? '' : r.stdout || '';
}

/* `lsof -F f` output: a 'p<pid>' line, then an 'f<fd>' line per open file; numbered descriptors only */
export function parseLsof(out) {
  const m = new Map();
  let pid = 0;
  for (const l of out.split('\n')) {
    if (l[0] === 'p') { pid = Number(l.slice(1)); if (!m.has(pid)) { m.set(pid, 0); } } else if (l[0] === 'f' && pid && /^f\d+$/.test(l)) { m.set(pid, m.get(pid) + 1); }
  }
  return m;
}

/* `<pid> <handles>` lines (the PowerShell below) */
export function parsePairs(out) {
  const m = new Map();
  for (const l of out.split(/\r?\n/)) { const [p, n] = l.trim().split(/\s+/); if (/^\d+$/.test(p || '') && /^\d+$/.test(n || '')) { m.set(Number(p), Number(n)); } }
  return m;
}

export function openHandles(pids) {
  const list = [...new Set(pids.filter(p => Number.isInteger(p) && p > 0))];
  const out = new Map(list.map(p => [p, null]));
  if (!list.length) { return out; }
  let got;
  if (WIN) {
    got = parsePairs(run('powershell', ['-NoProfile', '-NonInteractive', '-Command', `Get-Process -Id ${list.join(',')} -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Id) $($_.HandleCount)" }`]));
  } else if (process.platform === 'linux') {
    got = new Map();
    for (const p of list) { try { got.set(p, fs.readdirSync(`/proc/${p}/fd`).length); } catch { /* gone */ } }
  } else {
    got = parseLsof(run('lsof', ['-n', '-P', '-F', 'f', '-p', list.join(',')]));
  }
  for (const [p, n] of got) { if (out.has(p)) { out.set(p, n); } }
  return out;
}

export function handleTrend(samples) {
  const s = samples.filter(n => typeof n === 'number' && Number.isFinite(n));
  if (!s.length) { return null; }
  const body = s.length > 1 ? s.slice(1) : s;                  /* the first sample is the warm-up */
  const q = Math.max(1, Math.ceil(body.length / 4));
  const median = a => [...a].sort((x, y) => x - y)[Math.floor((a.length - 1) / 2)];
  const first = s[0], base = body[0], last = s[s.length - 1], rounds = body.length - 1;
  const growth = median(body.slice(-q)) - median(body.slice(0, q));
  return {
    samples: s.length, first, base, last, min: Math.min(...s), max: Math.max(...s), growth,
    perRound: rounds ? Math.round(((last - base) / rounds) * 100) / 100 : 0,
    growing: s.length >= 4 && growth > Math.max(10, rounds / 2)
  };
}
