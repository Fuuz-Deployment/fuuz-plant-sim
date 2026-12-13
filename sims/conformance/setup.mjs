#!/usr/bin/env node
/*
 * setup.mjs: everything the conformance suite needs that is not in git, each at the pinned revision in specs/SOURCES.md.
 *
 *   node setup.mjs
 *
 *   0. ../.sims           every simulator at the release ../sources.json pins (tools/fetch-sims.mjs all)
 *   1. npm ci here (ajv, ajv-formats) and in openprotocol/ (node-open-protocol, GPL-3.0, test tool only)
 *   2. sims/.venv-test with requirements.txt (python -m venv; uses `python` or SIMS_PYTHON_BOOTSTRAP)
 *   3. .cache/i3X           CESMII i3X repo at the pinned commit (CESMII's own conformance suite)
 *   4. .cache/mtconnect     MTConnect SysML model (node mtconnect/facts.mjs --fetch, SHA-256 checked)
 * The Sparkplug TCK and the HiveMQ / cppagent images are fetched and checked by their tests on first run (Docker).
 * Every step is skipped when already done; a failed step is reported and the rest still run.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SIMS = path.join(HERE, '..');
const win = process.platform === 'win32';
const failed = [];
function run(label, cmd, args, opts = {}) {
  console.log(`\n[setup] ${label}: ${cmd} ${args.join(' ')}`);
  const r = spawnSync(cmd, args, { stdio: 'inherit', shell: win && !path.isAbsolute(cmd), ...opts });
  if (r.status !== 0) { failed.push(label); }
  return r.status === 0;
}

run('simulators', process.execPath, [path.join(SIMS, 'tools', 'fetch-sims.mjs'), 'all']);

for (const dir of [HERE, path.join(HERE, 'openprotocol')]) {
  if (!fs.existsSync(path.join(dir, 'node_modules'))) {
    const lock = fs.existsSync(path.join(dir, 'package-lock.json'));
    run(`npm ${path.basename(dir)}`, 'npm', [lock ? 'ci' : 'install', '--no-audit', '--no-fund'], { cwd: dir });
  }
}

const venv = path.join(SIMS, '.venv-test');
const py = path.join(venv, win ? 'Scripts/python.exe' : 'bin/python');
if (!fs.existsSync(py)) { run('python venv', process.env.SIMS_PYTHON_BOOTSTRAP || (win ? 'python' : 'python3'), ['-m', 'venv', venv]); }
if (fs.existsSync(py)) { run('python packages', py, ['-m', 'pip', 'install', '-q', '-r', path.join(HERE, 'requirements.txt')]); }

const I3X = path.join(HERE, '.cache', 'i3X');
const I3X_PIN = '9ffc352470b9807a0143cd5c43f9680cb5779550';
if (!fs.existsSync(path.join(I3X, '.git'))) { run('i3X clone', 'git', ['clone', '-q', 'https://github.com/cesmii/i3X.git', I3X]); }
if (fs.existsSync(path.join(I3X, '.git'))) { run('i3X pin', 'git', ['-C', I3X, '-c', 'advice.detachedHead=false', 'checkout', '-q', I3X_PIN]); }

run('MTConnect model', process.execPath, [path.join(HERE, 'mtconnect', 'facts.mjs'), '--fetch']);

console.log(failed.length ? `\n[setup] failed: ${failed.join(', ')} (the tests that need them will skip)` : '\n[setup] done');
process.exit(failed.length ? 1 : 0);
