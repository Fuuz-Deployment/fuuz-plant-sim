/* The shipped preset is what tools/make-presets.mjs generates, and it validates against the core and the i3X rules. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateConfig } from '@plant-sim/sim-core';
import { validateAddress, validateModel, buildSpace } from '../src/i3x/space.mjs';
import { validateSettings } from '../src/main.mjs';

const file = new URL('../presets/packaging-line-3.json', import.meta.url);

/* Line endings don't count (a Windows checkout may have CRLF), and the file is put back afterwards, so running
   the tests never leaves the working tree modified. */
const lf = s => s.replace(/\r\n/g, '\n');

test('presets/packaging-line-3.json is up to date with tools/make-presets.mjs', () => {
  const before = fs.readFileSync(file, 'utf8');
  try {
    execFileSync(process.execPath, [fileURLToPath(new URL('../tools/make-presets.mjs', import.meta.url))]);
    assert.equal(lf(fs.readFileSync(file, 'utf8')), lf(before), 'run `npm run make-presets` and commit the result');
  } finally {
    fs.writeFileSync(file, before);
  }
});

test('the preset validates (core + i3X model + every leaf address)', () => {
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  const r = validateConfig(cfg, { validateAddress, validateSettings });
  assert.deepEqual(r, []);
  assert.deepEqual(validateModel(cfg.settings, cfg), []);
  const space = buildSpace(cfg);
  assert.equal(space.roots.length, 1);
  assert.equal(space.objects.size, cfg.settings.objects.length + cfg.tags.length);
  for (const o of space.objects.values()) { if (o.tagId) { assert.ok(space.objects.get(o.parentId)?.isComposition, `${o.elementId} sits in a composition`); } }
});

test('model validation catches broken references', () => {
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  const s = structuredClone(cfg.settings);
  s.objects.push({ elementId: 'x', typeElementId: 'nope-type', parentId: 'missing', relationships: { Feeds: ['y'] } });
  const errs = validateModel(s, cfg).join('\n');
  assert.match(errs, /unknown typeElementId nope-type/);
  assert.match(errs, /parentId missing not found/);
  assert.match(errs, /relationship type Feeds is not registered/);
  assert.match(errs, /target y not found/);
});
