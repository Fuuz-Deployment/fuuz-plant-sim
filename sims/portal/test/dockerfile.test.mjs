// The panel image copies its modules one by one. Every module panel.mjs reaches
// through relative imports must be in that COPY list, or the image crash-loops
// at start (v0.3.9 shipped without market.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const portal = join(dirname(fileURLToPath(import.meta.url)), '..');

function reach(file, seen = new Set()) {
  if (seen.has(file)) { return seen; }
  seen.add(file);
  const src = readFileSync(join(portal, file), 'utf8');
  for (const m of src.matchAll(/(?:import|export)\s[^'"]*?from\s+['"]\.\/([^'"]+)['"]|import\(\s*['"]\.\/([^'"]+)['"]\s*\)/g)) {
    reach(m[1] || m[2], seen);
  }
  return seen;
}

test('panel image copies every module panel.mjs imports', () => {
  const docker = readFileSync(join(portal, 'Dockerfile'), 'utf8');
  const copied = new Set();
  for (const line of docker.split('\n')) {
    if (!/^COPY\s/.test(line)) { continue; }
    for (const p of line.trim().split(/\s+/).slice(1, -1)) { copied.add(p.replace(/^portal\//, '')); }
  }
  const missing = [...reach('panel.mjs')].filter((f) => !copied.has(f));
  assert.deepEqual(missing, [], `Dockerfile COPY is missing: ${missing.join(', ')}`);
});
