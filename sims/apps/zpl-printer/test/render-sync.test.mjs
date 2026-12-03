/* src/render.mjs is a copy of the label app's renderer (fuuz/labels/lib/render.mjs), so the Docker image needs
 * nothing outside this app. Keep them identical: copy the file again when the label app's renderer changes. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const norm = f => fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
const SRC = new URL('../../../fuuz/labels/lib/render.mjs', import.meta.url);

test('src/render.mjs is identical to fuuz/labels/lib/render.mjs', { skip: !fs.existsSync(SRC) && 'label app not in this checkout' }, () => {
  assert.equal(norm(new URL('../src/render.mjs', import.meta.url)), norm(SRC), 'copy fuuz/labels/lib/render.mjs to apps/zpl-printer/src/render.mjs');
});
