/* The shipped presets are what tools/make-presets.mjs generates, and they validate. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateConfig } from '@plant-sim/sim-core';
import { validateAddress } from '../src/map.mjs';
import { validateSettings } from '../src/main.mjs';

const PRESETS = ['schneider-link150-pm5560', 'abb-acs880-fena21'];
const file = id => new URL(`../presets/${id}.json`, import.meta.url);

/* Line endings don't count (a Windows checkout may have CRLF). The generator writes to a temp folder, never over
   the committed preset, because other test files read it in parallel. */
const lf = s => s.replace(/\r\n/g, '\n');

test('presets are up to date with tools/make-presets.mjs', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'energy-presets-'));
  try {
    execFileSync(process.execPath, [fileURLToPath(new URL('../tools/make-presets.mjs', import.meta.url)), tmp]);
    assert.deepEqual(PRESETS.map(id => lf(fs.readFileSync(path.join(tmp, `${id}.json`), 'utf8'))),
      PRESETS.map(id => lf(fs.readFileSync(file(id), 'utf8'))), 'run `npm run make-presets` and commit the result');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

for (const id of PRESETS) {
  test(`${id} validates and every register tag sits on a configured unit`, () => {
    const cfg = JSON.parse(fs.readFileSync(file(id), 'utf8'));
    assert.deepEqual(validateConfig(cfg, { validateAddress, validateSettings }), []);
    const units = new Set(cfg.settings.units.map(u => u.unit));
    for (const t of cfg.tags) { assert.ok(units.has(t.address.unit), t.id); }
  });
}

test('settings validation catches bad units', () => {
  const errs = validateSettings({ mode: 'bus', units: [{ unit: 1 }, { unit: 1, wordOrder: 'middle' }, { unit: 300 }] });
  assert.ok(errs.some(e => /mode/.test(e)) && errs.some(e => /duplicate unit 1/.test(e)) && errs.some(e => /wordOrder/.test(e)) && errs.some(e => /1\.\.247/.test(e)), errs.join('\n'));
});
