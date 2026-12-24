/* THIRD_PARTY_NOTICES.txt (notices.mjs): every package's licence text, or the build stops */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { packageDir, productionPackages, thirdPartyNotices } from '../notices.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kojo-notices-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const node = { version: 'v22.0.0', text: 'Node.js is licensed ...' };
function pkg(name, files) {
  const dir = path.join(root, 'node_modules', ...name.split('/'));
  fs.mkdirSync(dir, { recursive: true });
  for (const [f, text] of Object.entries({ 'package.json': JSON.stringify({ name, version: '1.0.0', license: 'MIT' }), ...files })) { fs.writeFileSync(path.join(dir, f), text); }
  return dir;
}

test('packageDir: the innermost package, scoped or not; our own code has none', () => {
  const at = (...p) => path.join(root, ...p);
  assert.equal(packageDir(at('node_modules', 'a', 'node_modules', '@s', 'b', 'lib', 'x.js')), at('node_modules', 'a', 'node_modules', '@s', 'b'));
  assert.equal(packageDir(at('node_modules', 'a', 'x.js')), at('node_modules', 'a'));
  assert.equal(packageDir(at('src', 'x.js')), null);
});

test('thirdPartyNotices: LICENSE and NOTICE, a full text in the README, Node.js; a package without one is an error that names it', () => {
  const a = pkg('@s/a', { 'LICENSE.md': 'licence of a', NOTICE: 'notice of a' });
  const b = pkg('b', { 'README.md': '# b\n\n## License\n\nPermission is hereby granted ... WITHOUT WARRANTY\n\n## Bugs\n\nnone' });
  const text = thirdPartyNotices([a, b, a], { node });
  for (const s of ['@s/a@1.0.0', 'licence of a', 'notice of a', 'b@1.0.0', 'Permission is hereby granted', 'Node.js v22.0.0', node.text]) { assert.ok(text.includes(s), s); }
  assert.ok(!text.includes('none'), 'only the licence section of a README');
  assert.equal(text.split('@s/a@1.0.0').length, 2, 'once');
  const c = pkg('c', { 'README.md': '## License\n\nMIT' });
  assert.throws(() => thirdPartyNotices([a, c], { node }), /no licence text in the package: c@1\.0\.0 \(MIT\)/);
  assert.throws(() => thirdPartyNotices([a], { node: { version: 'x', text: '' } }), /Node/);
});

test('productionPackages: what the lock file installs without the dev dependencies', () => {
  const a = pkg('a', {});
  fs.writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify({ packages: { '': {}, 'node_modules/a': {}, 'node_modules/b': { dev: true } } }));
  assert.deepEqual(productionPackages(root), [a]);
});
