/*
 * The suite's simulator release (install/build-sims.mjs): every simulator builds, its archive matches the listing,
 * and a few of them, unpacked from their archives into a folder outside the repo, start with plain `node` (no
 * workspace, no TypeScript) and answer on their UI port, as the fuuz-sim app starts them.
 *
 *   node --test install/test/build-sims.test.mjs          (npm run test:release)
 *
 * SIMS_RELEASE_TEST_ONLY=a,b builds only those; SIMS_RELEASE_TEST_START=a,b (or all) picks the ones started.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { build, releasePackageJson, toDist } from '../build-sims.mjs';
import { tarGz, extractTarGz } from '../sims-archive.mjs';
import { startBuilt } from './lib.mjs';

const WIN = process.platform === 'win32';
/* one OPC UA, the EtherNet/IP pair (enip-cheese imports enip-logix's server), one SAP */
const START = ['opcua-food-plant', 'enip-logix', 'enip-cheese', 'sap-ecc'];

test('release package.json: start and main point at dist, deep imports resolve to dist', () => {
  assert.equal(toDist('src/main.ts'), 'dist/main.js');
  assert.equal(toDist('./src/server/index.ts'), './dist/server/index.js');
  const pj = releasePackageJson({
    name: '@fuuz-sims/x', version: '2.1.0', type: 'module', main: 'src/launch.ts', scripts: { start: 'node src/launch.ts', test: 'node --test' },
    dependencies: { '@fuuz-sims/sdk': '*', effect: '4.2.1' }, devDependencies: { typescript: '7' }
  }, { versions: { '@fuuz-sims/sdk': '1.1.1' } });
  assert.equal(pj.main, 'dist/launch.js');
  assert.deepEqual(pj.scripts, { start: 'node dist/launch.js' });
  assert.deepEqual(pj.dependencies, { '@fuuz-sims/sdk': '1.1.1', effect: '4.2.1' });
  assert.equal(pj.devDependencies, undefined);
  assert.equal(pj.exports['.'], './dist/launch.js');
  assert.equal(pj.exports['./src/*.ts'], './dist/*.js');
  const sdk = releasePackageJson({ name: '@fuuz-sims/sdk', version: '1.1.1', main: 'src/index.ts', exports: { '.': './src/index.ts', './package.json': './package.json' } });
  assert.deepEqual(sdk.exports, { '.': './dist/index.js', './package.json': './package.json', './src/*.ts': './dist/*.js' });
});

test('archives: long paths, files and folders round-trip', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sims-archive-'));
  try {
    const deep = path.join(tmp, 'in', 'node_modules', '@scope', 'a-package-with-a-long-name', 'node_modules', 'another-long-package-name', 'dist', 'esm');
    fs.mkdirSync(deep, { recursive: true });
    fs.writeFileSync(path.join(deep, 'index-with-a-long-file-name-too.js'), 'export default 1;\n');
    fs.writeFileSync(path.join(tmp, 'in', 'package.json'), '{}\n');
    const buf = tarGz(path.join(tmp, 'in'), 'sim', { mtime: 1 });
    assert.deepEqual(buf, tarGz(path.join(tmp, 'in'), 'sim', { mtime: 1 }), 'the same files give the same archive');
    const got = (await extractTarGz(buf, path.join(tmp, 'out'))).sort();
    assert.deepEqual(got, ['sim/node_modules/@scope/a-package-with-a-long-name/node_modules/another-long-package-name/dist/esm/index-with-a-long-file-name-too.js', 'sim/package.json']);
    assert.equal(fs.readFileSync(path.join(tmp, 'out', 'sim', path.relative(path.join(tmp, 'in'), deep), 'index-with-a-long-file-name-too.js'), 'utf8'), 'export default 1;\n');
    const tarExe = WIN ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
    fs.writeFileSync(path.join(tmp, 'a.tar.gz'), buf);
    fs.mkdirSync(path.join(tmp, 'sys'));
    const r = spawnSync(tarExe, ['-xzf', path.join(tmp, 'a.tar.gz'), '-C', path.join(tmp, 'sys')], { encoding: 'utf8' });
    if (!r.error) {
      assert.equal(r.status, 0, r.stderr);
      assert.ok(fs.existsSync(path.join(tmp, 'sys', 'sim', path.relative(path.join(tmp, 'in'), deep), 'index-with-a-long-file-name-too.js')), 'the system tar reads it too');
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('every simulator builds; the archives start with plain node outside the repo', { timeout: 60 * 60000 }, async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sims-release-'));
  try {
    const only = process.env.SIMS_RELEASE_TEST_ONLY ? process.env.SIMS_RELEASE_TEST_ONLY.split(',') : null;
    const listing = await build({ out: path.join(tmp, 'out'), only, suite: '0.0.0-rc.0' });
    const ids = listing.sims.map(s => s.id);
    if (!only) { assert.deepEqual(ids, Object.keys(JSON.parse(fs.readFileSync(new URL('../../sources.json', import.meta.url), 'utf8')).sims).sort()); }
    for (const s of listing.sims) {
      const buf = fs.readFileSync(path.join(tmp, 'out', s.archive));
      assert.equal(buf.length, s.size, s.id);
      assert.equal(crypto.createHash('sha256').update(buf).digest('hex'), s.sha256, s.id);
      assert.match(s.start[0], /^dist\/.+\.js$/, s.id);
    }
    const env = process.env.SIMS_RELEASE_TEST_START;
    const start = env === 'all' ? ids : (env ? env.split(',') : START).filter(id => ids.includes(id));
    const home = path.join(tmp, 'home', 'sims');
    /* nothing above the unpacked folders may hold a node_modules the simulators could fall back on */
    for (let d = home; path.dirname(d) !== d; d = path.dirname(d)) { assert.ok(!fs.existsSync(path.join(d, 'node_modules')) || d === home, `${d} has a node_modules`); }
    for (const id of start) {
      await t.test(`${id} starts from its archive`, async () => {
        const s = listing.sims.find(x => x.id === id);
        await extractTarGz(fs.readFileSync(path.join(tmp, 'out', s.archive)), home);
        const dir = path.join(home, s.folder);
        assert.ok(!fs.existsSync(path.join(dir, 'src')), 'no TypeScript sources');
        assert.match(fs.readFileSync(path.join(dir, 'LICENSE'), 'utf8'), /Apache License/);
        const notices = fs.readFileSync(path.join(dir, 'node_modules', '@fuuz-sims', 'ui', 'THIRD_PARTY_NOTICES.txt'), 'utf8');
        for (const p of ['react@', 'three@', '@mui/material@', 'scheduler@']) { assert.ok(notices.includes('\n' + p), 'the UI\'s notices have ' + p); }
        const r = await startBuilt(dir);
        console.log(`# ${id}: ${r.url} answered in ${r.ms} ms`);
      });
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
});
