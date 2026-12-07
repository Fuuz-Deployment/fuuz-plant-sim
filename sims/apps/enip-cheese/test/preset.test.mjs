/* The shipped preset is what scripts/make-preset.mjs writes, and it validates. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateConfig, normalizeConfig } from '@plant-sim/sim-core';
import { validateAddress, validateSettings } from '../src/main.mjs';

const file = new URL('../presets/ab-1756-l85e-cheese.json', import.meta.url);

/* Line endings don't count (a Windows checkout may have CRLF). The generator writes to a temp folder, never over
   the committed preset, because other test files read it in parallel. */
const lf = s => s.replace(/\r\n/g, '\n');

test('preset is up to date with scripts/make-preset.mjs', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cheese-preset-'));
  try {
    execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/make-preset.mjs', import.meta.url)), tmp]);
    assert.equal(lf(fs.readFileSync(path.join(tmp, 'ab-1756-l85e-cheese.json'), 'utf8')), lf(fs.readFileSync(file, 'utf8')),
      'run `node scripts/make-preset.mjs` and commit the result');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('preset validates; 120-250 tags; 4-9 scenarios; every catalog alarm has a bit and a numCode', () => {
  const p = JSON.parse(fs.readFileSync(file, 'utf8'));
  const errs = validateConfig(normalizeConfig(p), { validateAddress, validateSettings });
  assert.deepEqual(errs, []);
  assert.ok(p.tags.length >= 120 && p.tags.length <= 250, `${p.tags.length} tags`);
  assert.ok(p.scenarios.length >= 4 && p.scenarios.length <= 9);
  const bits = new Set();
  for (const a of p.alarms) { assert.ok(Number.isInteger(a.bit) && Number.isInteger(a.numCode), a.id); assert.ok(!bits.has(a.bit), `bit ${a.bit} reused`); bits.add(a.bit); }
});

test('validateSettings rejects a bad plant program', () => {
  assert.ok(validateSettings({ cheese: { vatRecipes: ['NOPE'] } }).length);
  assert.ok(validateSettings({ cheese: { recipes: { X: { fillL: 50 } } } }).length);
  assert.deepEqual(validateSettings({ cheese: { tankerIntervalMin: 30 } }), []);
});
