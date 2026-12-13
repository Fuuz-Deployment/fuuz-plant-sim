/* The ZPL printer simulator (factory-sim-zpl-printer, fetched into .sims/zpl-printer by tools/fetch-sims.mjs) ships a
 * copy of this app's renderer (lib/render.mjs) as src/render.mjs, so its Docker image needs nothing from here. Keep
 * them identical: when lib/render.mjs changes, copy it to that repo and pin its new release in sources.json. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const norm = f => fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
const OURS = new URL('../lib/render.mjs', import.meta.url);
const SIM = new URL('../../../.sims/zpl-printer/src/render.mjs', import.meta.url);

test('the ZPL printer simulator renders labels with this app\'s renderer', { skip: !fs.existsSync(SIM) && 'run node tools/fetch-sims.mjs zpl-printer first' }, () => {
  assert.equal(norm(SIM), norm(OURS), 'copy fuuz/labels/lib/render.mjs to factory-sim-zpl-printer src/render.mjs');
});
