/* publishing: which image tags follow a release (release-state.mjs), the signature over SHA256SUMS (sign-listing.mjs) */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { RELEASE_KEYS } from '../../../binary/src/release-keys.mjs';
import { isLatest, movingTags } from '../release-state.mjs';
import { sign } from '../sign-listing.mjs';

const read = f => fs.readFileSync(new URL('../../../' + f, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const rel = (v, more = {}) => ({ tag_name: 'v' + v, draft: false, prerelease: v.includes('-'), ...more });

test('the moving tags follow published releases only, and never go back', () => {
  const published = ['1.0.5', '1.0.4', '1.0.10', '1.1.0', '2.0.0-rc.1'].map(v => rel(v));
  assert.throws(() => movingTags('1.0.6', published), /v1\.0\.6 is not published/);
  assert.throws(() => movingTags('1.0.6', [...published, rel('1.0.6', { draft: true })]), /not published/, 'a draft');
  assert.deepEqual(movingTags('1.1.0', published), ['1.1', 'latest']);
  assert.deepEqual(movingTags('1.0.10', published), ['1.0'], 'a fix for an older line');
  assert.deepEqual(movingTags('1.0.5', published), [], '1.0.10 is above 1.0.5');
  assert.deepEqual(movingTags('2.0.0-rc.1', published), []);
  assert.deepEqual(['1.0.11', '1.1.1', '2.0.0-rc.2'].map(v => isLatest(v, published)), [false, true, false]);
});

test('the release workflow pushes the version\'s own image tag and nothing else', () => {
  const w = read('.github/workflows/sims-installer-release.yml');
  const pushed = [...w.matchAll(/^ +tags: (.+)$/gm)].map(m => m[1]).filter(t => !t.startsWith('['));
  assert.deepEqual(pushed, ['ghcr.io/${{ steps.owner.outputs.lower }}/plant-sim-${{ matrix.name }}:${{ needs.plan.outputs.version }}']);
  assert.ok(w.indexOf('release-state.mjs unpublished', w.indexOf('\n  image:')) < w.indexOf('docker/build-push-action'), 'checked right before the push');
  /* a job that reads the signing key or the release token names the environment that holds it */
  for (const job of w.split(/\n(?=  [a-z-]+:\n)/).filter(j => /secrets\.SIMS_SIGNING_KEY/.test(j))) { assert.match(job, /^    environment: release\b/m, job.split('\n')[0]); }
});

/* the block of the README, as a user and the release workflow run it */
const block = /^# is the list from Fuuz[\s\S]*?(?=^```$)/m.exec(read('sims/install/marketplace/README.md'))?.[0] || '';
const openssl = /^OpenSSL [3-9]/.test(spawnSync('openssl', ['version'], { encoding: 'utf8' }).stdout || '');
test('SHA256SUMS.sig: the README\'s key is Fuuz\'s, and its commands accept the release\'s files only', { skip: (process.platform === 'win32' || !openssl) && 'needs sh and OpenSSL 3' }, () => {
  const key = /MCowBQYDK2VwAyEA[\w+/=]+/.exec(block)?.[0];
  assert.ok(RELEASE_KEYS.includes(key), 'the README has the public key: ' + key);
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kojo-sums-'));
  try {
    const app = Buffer.from('the app'), sums = Buffer.from(crypto.createHash('sha256').update(app).digest('hex') + '  app\n' + '0'.repeat(64) + '  not-downloaded\n');
    const check = files => {
      for (const [n, b] of Object.entries({ app, SHA256SUMS: sums, 'SHA256SUMS.sig': sign(sums, pem, [pub]) + '\n', ...files })) { fs.writeFileSync(path.join(dir, n), b); }
      return spawnSync('bash', ['-euo', 'pipefail', '-c', block.replace(key, pub)], { cwd: dir, encoding: 'utf8' });
    };
    const ok = check({});
    assert.equal(ok.status, 0, ok.stderr); assert.match(ok.stdout, /Signature Verified Successfully[\s\S]*app: OK/);
    assert.notEqual(check({ app: 'another app' }).status, 0, 'a changed file');
    assert.notEqual(check({ SHA256SUMS: sums.toString().replace('app', 'apq') }).status, 0, 'a changed list');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
