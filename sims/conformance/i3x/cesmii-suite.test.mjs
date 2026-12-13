/*
 * CESMII's own i3X 1.0 conformance suite (github.com/cesmii/i3X, conformance-tests/, branch 1.0) run against the
 * packaging-line simulator started in-process. Zero-dependency Node CLI; nothing is installed.
 *
 * Needs the repository checked out at sims/conformance/.cache/i3X (skips otherwise):
 *   git clone https://github.com/cesmii/i3X.git sims/conformance/.cache/i3X
 *   git -C sims/conformance/.cache/i3X checkout 9ffc352470b9807a0143cd5c43f9680cb5779550
 * The revision the suite was verified with is PINNED below; another checkout still runs, with a diagnostic.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startApp, sleep } from '../../.sims/i3x-packaging/test/lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(HERE, '..', '.cache', 'i3X');
const CLI = path.join(REPO, 'conformance-tests', 'bin', 'i3x-test.js');
const PINNED = '9ffc352470b9807a0143cd5c43f9680cb5779550';
const skip = fs.existsSync(CLI) ? false : `CESMII i3X repo not checked out at ${REPO} (git clone https://github.com/cesmii/i3X.git there, checkout ${PINNED})`;

let app, tmp;
before(async () => {
  if (skip) { return; }
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'i3x-cesmii-'));
  app = await startApp();
  await sleep(1500);
});
after(async () => { if (app) { await app.stop(); } if (tmp) { fs.rmSync(tmp, { recursive: true, force: true }); } });

/* run the CLI as a child (async, so the in-process server keeps answering); resolve the JSON report */
function runSuite(t, name, extra = []) {
  const out = path.join(tmp, name + '.json');
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [CLI, 'run', app.base(), '--quiet', '--timeout', '15000', '--json', out, ...extra], { cwd: tmp });
    let log = '';
    p.stdout.on('data', d => { log += d; });
    p.stderr.on('data', d => { log += d; });
    p.on('error', reject);
    p.on('close', code => {
      if (!fs.existsSync(out)) { return reject(new Error(`no report (exit ${code}):\n${log}`)); }
      const report = JSON.parse(fs.readFileSync(out, 'utf8'));
      t.diagnostic(log.trim().split('\n').slice(-6).join(' | '));
      resolve({ code, report, log });
    });
  });
}
const failures = report => (report.results || []).filter(r => r.status === 'fail').map(r => `${r.id}: ${r.message || r.title || ''}`);

test('the checkout is the pinned 1.0 revision', { skip }, t => {
  const head = spawnSync('git', ['-C', REPO, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  t.diagnostic(`cesmii/i3X HEAD ${head}`);
  if (head !== PINNED) { t.diagnostic(`not the pinned ${PINNED}: results may differ from the recorded ones`); }
});

test('CESMII conformance suite, no auth: Full 1.0 Compliance, no failures', { skip, timeout: 600000 }, async t => {
  const { code, report } = await runSuite(t, 'noauth');
  const s = report.summary;
  t.diagnostic(`verdict ${s.verdict}; ${JSON.stringify(s.counts)}`);
  assert.deepEqual(failures(report), []);
  assert.equal(s.verdict, 'Full 1.0 Compliance');
  assert.equal(code, 0);
});

test('CESMII conformance suite, bearer token required: Full 1.0 Compliance, no failures', { skip, timeout: 600000 }, async t => {
  app.sim.setSettings({ authToken: 'cesmii-suite-token' });
  try {
    const { code, report } = await runSuite(t, 'token', ['--token', 'cesmii-suite-token']);
    const s = report.summary;
    t.diagnostic(`verdict ${s.verdict}; ${JSON.stringify(s.counts)}`);
    assert.deepEqual(failures(report), []);
    assert.equal(s.verdict, 'Full 1.0 Compliance');
    assert.equal(code, 0);
  } finally { app.sim.setSettings({ authToken: '' }); }
});
