/*
 * files.mjs: logs that stay small, and settings that survive a crash or a full disk.
 */
import fs from 'node:fs';
import path from 'node:path';

export const LOG_MAX = 5 * 1024 * 1024;
/*
 * A log over max bytes is copied to <file>.1 (replacing the last copy) and emptied in place: the program writing it has
 * it open for appending, so it carries on at the start. Lines written between the copy and the emptying are lost.
 */
export function trimLog(file, max = LOG_MAX) {
  try {
    if (fs.statSync(file).size <= max) { return false; }
    fs.copyFileSync(file, file + '.1');
    fs.truncateSync(file, 0);
    return true;
  } catch { return false; /* no log yet, or busy: the next round */ }
}

/* the last n bytes of a file as text ('' when there is none), without reading the rest */
export function tailFile(file, n) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size, buf = Buffer.alloc(Math.min(n, size));
    return buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, size - buf.length)).toString('utf8');
  } catch { return ''; } finally { if (fd !== undefined) { fs.closeSync(fd); } }
}

/* write a file only this user can read, atomically */
export function writePrivate(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch { /* Windows: the user's own profile folder */ }
}

/* a JSON file: {} when there is none. One that is not JSON is kept as <file>.bad, so nothing overwrites it */
export function readJson(file, log = () => {}) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') { return {}; } throw e; }
  try {
    const v = JSON.parse(text);
    if (v && typeof v === 'object' && !Array.isArray(v)) { return v; }
    throw new Error('not an object');
  } catch (e) {
    fs.renameSync(file, file + '.bad');
    log('[fuuz-sim] ' + file + ' cannot be read (' + e.message + '): starting with empty settings, the old file is ' + file + '.bad');
    return {};
  }
}
/* written whole or not at all (a new file, then renamed). Windows: a virus scanner may hold the file for a moment */
export function writeJson(file, v) {
  for (let i = 0; ; i++) {
    try { writePrivate(file, JSON.stringify(v, null, 2)); return v; } catch (e) {
      if (i >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) { throw e; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}
