/* A user's own plants folder layered over the shipped catalogue (how the fuuz-sim binary runs). */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run, EXIT } from '../src/cli.mjs';
import { loadCatalog } from '../../contracts/lib/resolve.mjs';
import { plantTypes } from '../../sim/src/plant.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/* the scratch folders this file made, removed when its tests end (only these) */
const scratchDirs = [];
after(() => { for (const d of scratchDirs) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* still in use (Windows): left for the OS */ } } });

function custom() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plant-sim-custom-'));
  scratchDirs.push(dir);
  const io = { roots: [REPO, dir], writeRoot: dir, prog: 'fuuz-sim' };
  const cli = async (argv, input) => {
    const out = [];
    const code = await run([...argv, '--json'], { ...io, input, stdout: s => out.push(s), stderr: s => out.push(s), env: {} });
    return { code, doc: JSON.parse(out.join('\n')) };
  };
  return { dir, cli };
}

test('new plant lands in the custom folder and is listed as custom next to the shipped ones', async () => {
  const { dir, cli } = custom();
  const made = await cli(['new', 'plant', 'my-dairy', '--name', 'My dairy']);
  assert.equal(made.code, EXIT.OK, JSON.stringify(made.doc));
  assert.deepEqual(made.doc.data.created, ['custom:profiles/my-dairy/profile.json']);
  assert.ok(made.doc.data.next[0].startsWith('fuuz-sim '));
  assert.ok(fs.existsSync(path.join(dir, 'profiles', 'my-dairy', 'profile.json')));
  assert.ok(!fs.existsSync(path.join(REPO, 'profiles', 'my-dairy')));
  const t = await cli(['types']);
  const mine = t.doc.data.find(x => x.id === 'my-dairy');
  assert.equal(mine.custom, true);
  assert.equal(t.doc.data.find(x => x.id === 'food-beverage').custom, false);
  const v = await cli(['validate', 'my-dairy']);
  assert.equal(v.code, EXIT.OK, JSON.stringify(v.doc.data.errors));
  /* the sim's own catalogue sees it too */
  const types = plantTypes([REPO, dir]);
  assert.equal(types.types.find(x => x.id === 'my-dairy').custom, true);
  assert.ok(types.types.find(x => x.id === 'my-dairy').sizes.S.machines >= 1);
});

test('shipped plants and archetypes are read-only from the custom side', async () => {
  const { cli } = custom();
  const prof = (await cli(['profile', 'food-beverage'])).doc.data.profile;
  const save = await cli(['save', 'plant'], prof);
  assert.equal(save.code, EXIT.USAGE);
  assert.equal(save.doc.error.code, 'READ_ONLY');
  const force = await cli(['new', 'plant', 'food-beverage', '--force']);
  assert.equal(force.doc.error.code, 'READ_ONLY');
  const del = await cli(['delete', 'plant', 'food-beverage']);
  assert.equal(del.doc.error.code, 'READ_ONLY');
  const arch = await cli(['new', 'archetype', 'centrifugalPump', '--from', 'chiller', '--force']);
  assert.equal(arch.doc.error.code, 'READ_ONLY');
});

test('a file in the custom folder that reuses a shipped id is ignored and reported', async () => {
  const { dir, cli } = custom();
  fs.mkdirSync(path.join(dir, 'profiles', 'sneaky'), { recursive: true });
  const shipped = JSON.parse(fs.readFileSync(path.join(REPO, 'profiles', 'metal-fab', 'profile.json'), 'utf8'));
  fs.writeFileSync(path.join(dir, 'profiles', 'sneaky', 'profile.json'), JSON.stringify({ ...shipped, name: 'changed' }));
  const cat = loadCatalog([REPO, dir]);
  assert.equal(cat.profiles.get('metal-fab').name, shipped.name);
  assert.equal(cat.conflicts.length, 1);
  const v = await cli(['validate']);
  assert.equal(v.code, EXIT.INVALID);
  assert.ok(v.doc.data.errors.some(e => /already has/.test(e.message)));
});

test('save writes whole documents, keeps invalid ones and says why; delete removes them', async () => {
  const { dir, cli } = custom();
  await cli(['new', 'plant', 'line-2']);
  const doc = (await cli(['profile', 'line-2'])).doc.data.profile;
  doc.name = 'Line 2';
  doc.tree[0].children[0].machine.archetype = 'noSuchArchetype';
  const bad = await cli(['save', 'plant'], doc);
  assert.equal(bad.code, EXIT.INVALID);
  assert.equal(bad.doc.data.valid, false);
  assert.ok(bad.doc.data.errors.some(e => /noSuchArchetype/.test(e.message)));
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'profiles', 'line-2', 'profile.json'), 'utf8')).name, 'Line 2');
  doc.tree[0].children[0].machine.archetype = 'airCompressor';
  const good = await cli(['save', 'plant'], doc);
  assert.equal(good.code, EXIT.OK, JSON.stringify(good.doc.data.errors));
  assert.equal(good.doc.data.replaced, true);

  const arch = await cli(['new', 'archetype', 'bigCompressor', '--from', 'airCompressor']);
  assert.equal(arch.code, EXIT.OK);
  const a = (await cli(['archetype', 'bigCompressor'])).doc.data;
  assert.equal(a.custom, true);
  doc.tree[0].children[0].machine.archetype = 'bigCompressor';
  assert.equal((await cli(['save', 'plant'], doc)).code, EXIT.OK);
  const inUse = await cli(['delete', 'archetype', 'bigCompressor']);
  assert.equal(inUse.doc.error.code, 'IN_USE');
  const gone = await cli(['delete', 'plant', 'line-2']);
  assert.equal(gone.code, EXIT.OK);
  assert.ok(!fs.existsSync(path.join(dir, 'profiles', 'line-2')));
  assert.equal((await cli(['delete', 'archetype', 'bigCompressor'])).code, EXIT.OK);
});
