/*
 * sims-archive.mjs: the simulator archives of the suite's release (install/build-sims.mjs), with Node built-ins only.
 *
 * An archive is a gzipped POSIX tar (ustar, pax headers for long or non-ASCII paths) of one folder <id>/: regular
 * files and directories only (no links), sorted, every entry with the same mtime, mode 0644 / 0755. `tar -xzf` reads it
 * on Windows 10+ (tar.exe), macOS and Linux; extractTarGz below does the same in Node (Kōjō installs with it).
 *
 *   tarGz(dir, prefix, { mtime })   Buffer: every file under dir, as <prefix>/<relative path>
 *   await extractTarGz(buf, dest)   unpacks into dest (refuses absolute paths and ..), returns the paths written;
 *                                   asynchronous, so the program that calls it keeps answering meanwhile
 */
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

const BLOCK = 512;

function header({ name, size, mode, mtime, type }) {
  const h = Buffer.alloc(BLOCK);
  const put = (s, off, len) => { h.write(s, off, len, 'utf8'); };
  const oct = (n, len) => n.toString(8).padStart(len - 1, '0') + '\0';
  put(name, 0, 100);
  put(oct(mode, 8), 100, 8);
  put(oct(0, 8), 108, 8);
  put(oct(0, 8), 116, 8);
  put(oct(size, 12), 124, 12);
  put(oct(mtime, 12), 136, 12);
  put('        ', 148, 8);
  put(type, 156, 1);
  put('ustar\0', 257, 6);
  put('00', 263, 2);
  let sum = 0;
  for (const b of h) { sum += b; }
  put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  return h;
}

const pad = n => Buffer.alloc((BLOCK - (n % BLOCK)) % BLOCK);

/* one entry; a path that does not fit ustar's 100-byte name (or is not ASCII) gets a pax header first */
function entry(chunks, { name, data, mode, mtime, type }) {
  let short = name;
  if (Buffer.byteLength(name) > 100 || /[^\x20-\x7e]/.test(name)) {
    /* "<len> path=<name>\n", where len counts the whole record, its own digits included */
    const body = ` path=${name}\n`, b = Buffer.byteLength(body);
    let len = b + 1;
    while (b + String(len).length !== len) { len = b + String(len).length; }
    const pax = Buffer.from(`${len}${body}`, 'utf8');
    chunks.push(header({ name: 'PaxHeader/' + path.posix.basename(name).slice(0, 80), size: pax.length, mode: 0o644, mtime, type: 'x' }), pax, pad(pax.length));
    short = name.replace(/[^\x20-\x7e]/g, '_').slice(-100);
  }
  chunks.push(header({ name: short, size: data ? data.length : 0, mode, mtime, type }));
  if (data) { chunks.push(data, pad(data.length)); }
}

export function tarGz(dir, prefix, { mtime = Math.floor(Date.now() / 1000) } = {}) {
  const chunks = [];
  const walk = (abs, rel) => {
    entry(chunks, { name: rel + '/', mode: 0o755, mtime, type: '5' });
    for (const e of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const a = path.join(abs, e.name), r = rel + '/' + e.name;
      if (e.isDirectory()) { walk(a, r); } else if (e.isFile()) { entry(chunks, { name: r, data: fs.readFileSync(a), mode: 0o644, mtime, type: '0' }); } else { throw new Error(`${a}: not a file or a folder (links are not archived)`); }
    }
  };
  walk(dir, prefix);
  chunks.push(Buffer.alloc(BLOCK * 2));
  return zlib.gzipSync(Buffer.concat(chunks));
}

const gunzip = promisify(zlib.gunzip);
const WRITES = 32; /* files written at once */

export async function extractTarGz(buf, dest) {
  const tar = await gunzip(buf);
  const root = path.resolve(dest);
  const written = [], made = new Set();
  let writing = [];
  const mkdir = async d => { if (!made.has(d)) { await fs.promises.mkdir(d, { recursive: true }); made.add(d); } };
  /* every write has ended before a failure is reported: the caller may delete dest */
  const flush = async () => {
    const failed = (await Promise.allSettled(writing)).find(r => r.status === 'rejected');
    writing = [];
    if (failed) { throw failed.reason; }
  };
  try {
    for (const { name, type, data } of entries(tar)) {
      const target = path.resolve(root, name);
      if (path.isAbsolute(name) || (target !== root && !target.startsWith(root + path.sep))) { throw new Error(`archive entry outside the folder: ${name}`); }
      if (type === '5') { await mkdir(target); continue; }
      if (type !== '0' && type !== '\0') { throw new Error(`archive entry ${name}: type ${type} (only files and folders)`); }
      await mkdir(path.dirname(target));
      writing.push(fs.promises.writeFile(target, data));
      written.push(name);
      if (writing.length >= WRITES) { await flush(); }
    }
  } catch (e) { await Promise.allSettled(writing); throw e; }
  await flush();
  return written;
}

/* the archive's files and folders: { name, type, data } */
function* entries(tar) {
  let paxPath = null, longName = null;
  for (let off = 0; off + BLOCK <= tar.length;) {
    const h = tar.subarray(off, off + BLOCK);
    if (h.every(b => b === 0)) { break; }
    const str = (a, b) => h.subarray(a, b).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(str(124, 136).trim() || '0', 8);
    const type = String.fromCharCode(h[156] || 48);
    const data = tar.subarray(off + BLOCK, off + BLOCK + size);
    off += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
    if (type === 'x') {
      for (const m of data.toString('utf8').matchAll(/\d+ ([^=]+)=([^\n]*)\n/g)) { if (m[1] === 'path') { paxPath = m[2]; } }
      continue;
    }
    if (type === 'g') { continue; }
    if (type === 'L') { longName = data.toString('utf8').replace(/\0.*$/s, ''); continue; }
    const name = paxPath ?? longName ?? [str(345, 500), str(0, 100)].filter(Boolean).join('/');
    paxPath = null; longName = null;
    yield { name, type, data };
  }
}
