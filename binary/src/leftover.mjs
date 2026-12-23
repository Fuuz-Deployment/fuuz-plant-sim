/*
 * leftover.mjs: simulators that kept running after Fuuz Kōjō ended without stopping them (a crash, a killed process).
 * Each start leaves <data>/sim-data/<id>/run.json { pid, at, owner }. The next Kōjō takes such a simulator back, so it
 * can be stopped again, when the process still runs, started at that time (a process id is used again), and the Kōjō
 * that started it is gone.
 */
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

export function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; }
}

/* when a process started, in ms (null: no such process). To the second: ps gives its age as [[dd-]hh:]mm:ss */
export function processStart(pid) {
  if (process.platform === 'win32') {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "(Get-Process -Id " + Number(pid) + ").StartTime.ToUniversalTime().ToString('o')"], { encoding: 'utf8', windowsHide: true });
    return Date.parse((r.stdout || '').trim()) || null;
  }
  const m = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec((spawnSync('ps', ['-o', 'etime=', '-p', String(Number(pid))], { encoding: 'utf8' }).stdout || '').trim());
  return m ? Date.now() - (((+m[1] || 0) * 24 + (+m[2] || 0)) * 3600 + +m[3] * 60 + +m[4]) * 1000 : null;
}

export function writeRun(file, pid) { fs.writeFileSync(file, JSON.stringify({ pid, at: Date.now(), owner: process.pid })); }

/* the simulator's still running process as a SimManager record, or null */
export function leftover(file) {
  let r;
  try { r = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  if (!Number.isInteger(r?.pid) || r.pid <= 1) { return null; }
  if (r.owner !== process.pid && pidAlive(r.owner)) { return null; }
  const started = pidAlive(r.pid) ? processStart(r.pid) : null;
  if (started === null || Math.abs(started - r.at) > 5000) { fs.rmSync(file, { force: true }); return null; }
  let exit = null;
  return { child: { pid: r.pid, exitCode: null, signalCode: null }, at: r.at, leftover: true,
    get exit() { return exit ??= pidAlive(r.pid) ? null : { code: null, signal: 'ended', at: new Date().toISOString() }; } };
}
