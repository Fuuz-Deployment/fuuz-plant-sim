#!/usr/bin/env node
/*
 * run.mjs: the conformance suite. Runs every <area>/*.test.mjs under sims/conformance with node --test.
 *
 *   node conformance/run.mjs                 every area
 *   node conformance/run.mjs sparkplug i3x   only these areas
 *
 * Checks that need something optional (Docker, the Python venv at sims/.venv-test, an area's own npm install)
 * skip with the reason instead of failing.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const areas = fs.readdirSync(HERE, { withFileTypes: true })
  .filter(e => e.isDirectory() && !['node_modules', 'specs', '.cache'].includes(e.name))
  .map(e => e.name);
const want = process.argv.slice(2);
const unknown = want.filter(a => !areas.includes(a));
if (unknown.length) { console.error(`unknown area: ${unknown.join(', ')} (areas: ${areas.join(', ')})`); process.exit(2); }

const files = [];
for (const a of want.length ? want : areas) {
  const dir = path.join(HERE, a);
  if (fs.existsSync(path.join(dir, 'package.json')) && !fs.existsSync(path.join(dir, 'node_modules'))) {
    console.log(`[${a}] installing its own test dependencies (npm ci)`);
    spawnSync('npm', ['ci', '--no-audit', '--no-fund'], { cwd: dir, stdio: 'inherit', shell: process.platform === 'win32' });
  }
  for (const f of fs.readdirSync(dir)) { if (f.endsWith('.test.mjs')) { files.push(path.join(dir, f)); } }
}
const r = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...files], { stdio: 'inherit' });
process.exit(r.status ?? 1);
