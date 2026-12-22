/* tools/proc-stats.mjs: open files / handles of a process, and when a series of them is a leak */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseLsof, parsePairs, openHandles, handleTrend } from '../proc-stats.mjs';

test('lsof -F f: numbered descriptors per pid; cwd, txt and mapped files are not counted', () => {
  const m = parseLsof('p101\nfcwd\nftxt\nfmem\nf0\nf1\nf2\nf27\np202\nfcwd\nf0\n');
  assert.deepEqual([...m], [[101, 4], [202, 1]]);
});

test('PowerShell "<pid> <handles>" lines', () => {
  assert.deepEqual([...parsePairs('  4242 377\r\n4243 12\r\nnoise\n\n')], [[4242, 377], [4243, 12]]);
});

test('openHandles counts this process, sees one more after opening a file, and gives null for a pid that is gone', () => {
  const before = openHandles([process.pid]).get(process.pid);
  assert.ok(Number.isInteger(before) && before > 0, `count ${before}`);
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'proc-stats-')), 'x');
  fs.writeFileSync(f, 'x');
  const fds = Array.from({ length: 20 }, () => fs.openSync(f, 'r'));
  try {
    const during = openHandles([process.pid]).get(process.pid);
    assert.ok(during >= before + 20, `${before} -> ${during} with 20 more open`);
  } finally { for (const fd of fds) { fs.closeSync(fd); } fs.rmSync(path.dirname(f), { recursive: true, force: true }); }
  assert.equal(openHandles([2 ** 22 + 7]).get(2 ** 22 + 7), null);
});

test('handleTrend: one more per round is growing; a level reached early, or noise, is not', () => {
  const leak = Array.from({ length: 30 }, (_, i) => 30 + i);                       /* omron-nx on macOS before the fix */
  assert.equal(handleTrend(leak).growing, true);
  assert.equal(handleTrend(leak).perRound, 1);
  const plateau = [300, 340, 352, 360, 361, 361, 362, 360, 361, 361, 361, 362, 361, 361];
  assert.equal(handleTrend(plateau).growing, false, 'warm-up and a level are not a leak');
  const noise = Array.from({ length: 60 }, (_, i) => 377 + (i % 3));
  assert.equal(handleTrend(noise).growing, false);
  const slow = Array.from({ length: 101 }, (_, i) => 835 + Math.floor(i / 3));      /* +1 every 3 rounds: under half a round */
  assert.equal(handleTrend(slow).growing, false);
  assert.equal(handleTrend([1, 2, 30]).growing, false, 'too few samples to call it');
  assert.equal(handleTrend([null, null]), null);
  assert.deepEqual(handleTrend([5, 7, 9, 9]), { samples: 4, first: 5, base: 7, last: 9, min: 5, max: 9, growth: 2, perRound: 1, growing: false });
});
