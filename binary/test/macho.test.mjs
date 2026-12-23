/* the ad hoc signature of the macOS executables (macho.mjs); a Mac checks real ones with test/mac-check.sh */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeSignature, sign, verify } from '../macho.mjs';

/* the smallest file sign() takes: __TEXT with one section, then __LINKEDIT */
function machO({ room = 64 } = {}) {
  const cmds = 72 + 80 + 72, text = 32 + cmds + room, buf = Buffer.alloc(16384 + 100);
  [0xfeedfacf, 0x0100000c, 0, 2, 2, cmds].forEach((v, i) => buf.writeUInt32LE(v, i * 4));
  const segment = (off, name, fileoff, filesize, nsects) => {
    buf.writeUInt32LE(0x19, off); buf.writeUInt32LE(72 + nsects * 80, off + 4); buf.write(name, off + 8, 'latin1');
    buf.writeBigUInt64LE(BigInt(16384), off + 32); buf.writeBigUInt64LE(BigInt(fileoff), off + 40); buf.writeBigUInt64LE(BigInt(filesize), off + 48); buf.writeUInt32LE(nsects, off + 64);
  };
  segment(32, '__TEXT', 0, 16384, 1);
  buf.writeUInt32LE(text, 32 + 72 + 48);
  segment(32 + 72 + 80, '__LINKEDIT', 16384, 100, 0);
  buf.fill(7, text);
  return buf;
}

test('sign, verify, remove: the signature covers every byte and comes off again', () => {
  const plain = machO(), signed = sign(plain, 'fuuz-sim');
  verify(signed);
  assert.ok(sign(plain, 'fuuz-sim').equals(signed), 'the same file gives the same signature');
  for (const at of [200, 5000, 16384 + 50]) { const bad = Buffer.from(signed); bad[at] ^= 1; assert.throws(() => verify(bad), undefined, 'a changed byte at ' + at); }
  const off = removeSignature(signed);
  assert.throws(() => verify(off), /not signed/);
  assert.ok(off.subarray(256, plain.length).equals(plain.subarray(256)), 'everything after the load commands as it was');
  assert.ok(sign(off, 'fuuz-sim').equals(signed), 'signed again: the same file');
});

test('sign refuses what it cannot sign', () => {
  assert.throws(() => sign(Buffer.alloc(64), 'x'), /not a 64-bit Mach-O/);
  assert.throws(() => sign(sign(machO(), 'x'), 'x'), /already signed/);
  assert.throws(() => sign(machO({ room: 8 }), 'x'), /no room/);
});

/* not started here: a Homebrew Node does not run from another folder. mac-check.sh starts the real executables */
test('codesign accepts it: this Node, signed again', { skip: process.platform !== 'darwin' }, () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'macho-'));
  try {
    const f = path.join(d, 'node');
    fs.writeFileSync(f, sign(removeSignature(fs.readFileSync(process.execPath)), 'node'), { mode: 0o755 });
    execFileSync('codesign', ['--verify', '--strict', f]);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});
