/*
 * aging.ts: the committed data (data/*.json, tools/make-mockdata.mjs) was made on one day, with dates relative to
 * that day (orders due this week). service/mockdata.json records that day ("madeOn", YYYY-MM-DD). On start the
 * server copies data/ into a temporary folder with every /Date(ms)/ moved by the whole days (UTC) from madeOn to
 * now, and gives the mock server that folder, so the orders stay due this week however old the commit is.
 * The record lives in service/, not in data/, so the mock server never takes it for an entity set.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DAY = 864e5;
const DATE = /\/Date\((-?\d+)([+-]\d{4})?\)\//g;

/* the day the data was made, from service/mockdata.json ('' when there is no such record) */
export function madeOn(file: string): string {
  try {
    const j: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    const d = j && typeof j === 'object' ? (j as { madeOn?: unknown }).madeOn : undefined;
    return typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : '';
  } catch { return ''; }
}

/* whole UTC days from the day the data was made (YYYY-MM-DD) to now's day (0 when the day is unknown) */
export function ageDays(made: string, now: number): number {
  const at = Date.parse(made + 'T00:00:00Z');
  return Number.isFinite(at) ? Math.floor(now / DAY) - Math.floor(at / DAY) : 0;
}

/* a JSON text with every /Date(ms)/ moved by `days` */
export const shiftDates = (text: string, days: number): string => (days ? text.replace(DATE, (_m, ms: string, off: string | undefined) => `/Date(${+ms + days * DAY}${off || ''})/`) : text);

/* the aged copies: <tmp>/sap-odata-mock-data-XXXXXX/ holding owner.json (the pid of the process that made it) and data/
   (the copy the mock server reads). Only such folders are ever removed: the data folder a user configured (dataPath)
   is only read. */
export const COPY_PREFIX = 'sap-odata-mock-data-';
const OWNER = 'owner.json';

/* is a process with this pid running (EPERM: running, as another user) */
export function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/* a temporary copy of the data folder, aged by `days`; remove() takes it away again */
export function agedCopy(dataPath: string, days: number, tmp: string = os.tmpdir()): { root: string; dir: string; remove: () => void } {
  const root = fs.mkdtempSync(path.join(tmp, COPY_PREFIX));
  fs.writeFileSync(path.join(root, OWNER), JSON.stringify({ pid: process.pid, created: new Date().toISOString() }) + '\n');
  const dir = path.join(root, 'data');
  fs.mkdirSync(dir);
  for (const f of fs.readdirSync(dataPath)) {
    const src = path.join(dataPath, f);
    if (!fs.statSync(src).isFile()) { continue; }
    if (f.endsWith('.json')) { fs.writeFileSync(path.join(dir, f), shiftDates(fs.readFileSync(src, 'utf8'), days)); } else { fs.copyFileSync(src, path.join(dir, f)); }
  }
  return { root, dir, remove: () => { try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* gone already */ } } };
}

/* aged copies left by runs that ended without removing theirs: on Windows a stop is often a hard kill
   (TerminateProcess), which runs no exit or signal handler. A folder is removed only when it is one of ours (the
   prefix and an owner.json naming a pid) and that pid is not running; folders without owner.json (made by an older
   version, which another running simulator may still use) and folders of live processes are left alone. A pid reused
   by another process keeps its folder until a later start: the safe way round. Returns the folders removed. */
export function sweepStaleCopies(tmp: string = os.tmpdir(), alive: (pid: number) => boolean = pidAlive): string[] {
  const removed: string[] = [];
  let names: string[] = [];
  try { names = fs.readdirSync(tmp).filter(n => n.startsWith(COPY_PREFIX)); } catch { return removed; }
  for (const n of names) {
    const root = path.join(tmp, n);
    let pid = 0;
    try { const j: unknown = JSON.parse(fs.readFileSync(path.join(root, OWNER), 'utf8')); pid = Number((j as { pid?: unknown }).pid); } catch { continue; }
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || alive(pid)) { continue; }
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); removed.push(root); } catch { /* in use: next start */ }
  }
  return removed;
}
