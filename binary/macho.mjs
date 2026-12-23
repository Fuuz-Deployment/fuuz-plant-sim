/*
 * macho.mjs: the ad hoc code signature of a macOS executable, made without a Mac (what `codesign --sign -` does).
 * An Apple silicon Mac does not start an unsigned program. Ad hoc means signed by nobody: it proves the file is whole,
 * not who made it.
 *
 *   removeSignature(buf)      Buffer: buf without its signature (as `codesign --remove-signature`)
 *   sign(buf, identifier)     Buffer: buf with a new ad hoc signature
 *   verify(buf)               throws unless buf has an ad hoc signature that matches every page
 *
 * 64-bit little-endian Mach-O with one architecture only, which is what nodejs.org ships. The signature is the last
 * thing in __LINKEDIT, the file's last segment: a SuperBlob holding one CodeDirectory, the SHA-256 of each 4 KB page.
 */
import crypto from 'node:crypto';

const LC_SEGMENT_64 = 0x19, LC_CODE_SIGNATURE = 0x1d, HEADER = 32, PAGE = 4096;
const SUPERBLOB = 0xfade0cc0, CODEDIRECTORY = 0xfade0c02, CD_SIZE = 88, SHA256 = 32;
const align = (n, to) => Math.ceil(n / to) * to;

function parse(buf) {
  if (buf.length < HEADER || buf.readUInt32LE(0) !== 0xfeedfacf) { throw new Error('not a 64-bit Mach-O file'); }
  const ncmds = buf.readUInt32LE(16), end = HEADER + buf.readUInt32LE(20);
  const m = { arm64: buf.readUInt32LE(4) === 0x0100000c, ncmds, end, segments: [], signature: null };
  for (let i = 0, off = HEADER; i < ncmds; i++) {
    const cmd = buf.readUInt32LE(off), size = buf.readUInt32LE(off + 4);
    if (size < 8 || off + size > end) { throw new Error('bad Mach-O load command'); }
    if (cmd === LC_SEGMENT_64) {
      m.segments.push({ off, name: buf.toString('latin1', off + 8, off + 24).replace(/\0.*$/s, ''), fileoff: Number(buf.readBigUInt64LE(off + 40)), filesize: Number(buf.readBigUInt64LE(off + 48)), nsects: buf.readUInt32LE(off + 64) });
    }
    if (cmd === LC_CODE_SIGNATURE) { m.signature = { off, size, last: i === ncmds - 1, dataoff: buf.readUInt32LE(off + 8), datasize: buf.readUInt32LE(off + 12) }; }
    off += size;
  }
  m.text = m.segments.find(s => s.name === '__TEXT');
  m.linkedit = m.segments.find(s => s.name === '__LINKEDIT');
  if (!m.text || !m.linkedit) { throw new Error('a Mach-O file without __TEXT or __LINKEDIT'); }
  return m;
}

/* __LINKEDIT ends where the file ends */
function resizeLinkedit(buf, m, fileEnd) {
  const size = fileEnd - m.linkedit.fileoff;
  buf.writeBigUInt64LE(BigInt(align(size, m.arm64 ? 16384 : PAGE)), m.linkedit.off + 32);
  buf.writeBigUInt64LE(BigInt(size), m.linkedit.off + 48);
}

export function removeSignature(input) {
  const m = parse(input), s = m.signature;
  if (!s) { return Buffer.from(input); }
  if (!s.last || s.dataoff + s.datasize !== input.length) { throw new Error('the signature is not the last part of the Mach-O file'); }
  const buf = Buffer.from(input.subarray(0, s.dataoff));
  buf.fill(0, s.off, s.off + s.size);
  buf.writeUInt32LE(m.ncmds - 1, 16);
  buf.writeUInt32LE(m.end - HEADER - s.size, 20);
  resizeLinkedit(buf, m, buf.length);
  return buf;
}

const pageHashes = (buf, limit) => {
  const out = [];
  for (let at = 0; at < limit; at += PAGE) { out.push(crypto.createHash('sha256').update(buf.subarray(at, Math.min(at + PAGE, limit))).digest()); }
  return Buffer.concat(out);
};

export function sign(input, identifier) {
  const m = parse(input);
  if (m.signature) { throw new Error('already signed: removeSignature first'); }
  if (m.linkedit.fileoff + m.linkedit.filesize !== input.length) { throw new Error('__LINKEDIT is not the last part of the Mach-O file'); }
  /* room for one more load command before the first section's bytes */
  const first = Math.min(...m.segments.flatMap(s => Array.from({ length: s.nsects }, (_, i) => input.readUInt32LE(s.off + 72 + i * 80 + 48))).filter(o => o > 0));
  if (m.end + 16 > first || input.subarray(m.end, m.end + 16).some(b => b)) { throw new Error('no room for the signature\'s load command'); }

  const limit = align(input.length, 16), pages = Math.ceil(limit / PAGE), id = Buffer.from(identifier + '\0');
  const cdSize = CD_SIZE + id.length + pages * SHA256, blobSize = 20 + cdSize, room = align(blobSize, 16);
  if (limit + room > 0xffffffff) { throw new Error('too big to sign'); }
  const buf = Buffer.alloc(limit + room);
  input.copy(buf);
  buf.writeUInt32LE(LC_CODE_SIGNATURE, m.end); buf.writeUInt32LE(16, m.end + 4); buf.writeUInt32LE(limit, m.end + 8); buf.writeUInt32LE(room, m.end + 12);
  buf.writeUInt32LE(m.ncmds + 1, 16);
  buf.writeUInt32LE(m.end - HEADER + 16, 20);
  resizeLinkedit(buf, m, buf.length);

  /* the SuperBlob: its header, one index entry, the CodeDirectory (big-endian) */
  [SUPERBLOB, blobSize, 1, 0, 20].forEach((v, i) => buf.writeUInt32BE(v, limit + i * 4));
  const cd = buf.subarray(limit + 20, limit + 20 + cdSize);
  /* magic, length, version, flags (ad hoc), hashes, identifier, special slots, code slots, code limit */
  [CODEDIRECTORY, cdSize, 0x20400, 0x2, CD_SIZE + id.length, CD_SIZE, 0, pages, limit].forEach((v, i) => cd.writeUInt32BE(v, i * 4));
  cd[36] = SHA256; cd[37] = 2 /* SHA-256 */; cd[39] = 12 /* 2^12-byte pages */;
  cd.writeBigUInt64BE(BigInt(m.text.fileoff), 64); cd.writeBigUInt64BE(BigInt(m.text.filesize), 72); cd.writeBigUInt64BE(1n /* the main program */, 80);
  id.copy(cd, CD_SIZE);
  pageHashes(buf, limit).copy(cd, CD_SIZE + id.length);
  return buf;
}

export function verify(buf) {
  const m = parse(buf), s = m.signature;
  if (!s) { throw new Error('not signed'); }
  if (s.dataoff + s.datasize !== buf.length || m.linkedit.fileoff + m.linkedit.filesize !== buf.length) { throw new Error('the signature is not the last part of the file'); }
  const cd = buf.subarray(s.dataoff + 20);
  if (buf.readUInt32BE(s.dataoff) !== SUPERBLOB || cd.readUInt32BE(0) !== CODEDIRECTORY) { throw new Error('not a signature made by sign()'); }
  const at = cd.readUInt32BE(16), pages = cd.readUInt32BE(28), limit = cd.readUInt32BE(32);
  if (limit !== s.dataoff || pages !== Math.ceil(limit / PAGE) || !cd.subarray(at, at + pages * SHA256).equals(pageHashes(buf, limit))) { throw new Error('the signature does not match the file'); }
}
