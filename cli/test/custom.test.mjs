/* A user's own plants folder layered over the shipped catalogue (how the fuuz-sim binary runs). */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run, EXIT } from '../src/cli.mjs';
import { loadCatalog } from '../../contracts/lib/resolve.mjs';
import { plantProblems, plantTypes, loadPlant } from '../../sim/src/plant.mjs';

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
  assert.equal(cat.problems.length, 1);
  const v = await cli(['validate']);
  assert.equal(v.code, EXIT.INVALID);
  assert.ok(v.doc.data.errors.some(e => /already used/.test(e.message)));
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

/* one file of the user's that cannot be used: everything else still lists, checks and starts, and the user is told which file and why */
const BAD_FILES = {
  'broken JSON': ['profile', '{ "id": "bad", ', /not valid JSON/], 'an empty file': ['profile', '', /not valid JSON/], null: ['profile', 'null', /one JSON object/], 'a list': ['profile', '[]', /one JSON object/],
  'no id': ['profile', '{"name":"x"}', /"id" is missing/], 'only an id': ['profile', '{"id":"bad"}', /"sizes" is missing/], 'no tree': ['profile', '{"id":"bad","sizes":{"S":{"include":"*"}}}', /"tree" is missing/],
  'a null node': ['profile', '{"id":"bad","sizes":{"S":{"include":"*"}},"tree":[null]}', /every node/], 'a machine without a process': ['profile', '{"id":"bad","sizes":{"S":{"include":"*"}},"tree":[{"key":"A","machine":{"archetype":"chiller"}}]}', /node A: "machine" needs a "process"/],
  'an id that ships': ['profile', '{"id":"metal-fab"}', /already used by one that ships/],
  'an archetype with only an id': ['archetype', '{"id":"bad"}', /"kind" must be/], 'a broken archetype': ['archetype', '{', /not valid JSON/], 'an archetype with a null signal': ['archetype', '{"id":"bad","kind":"machine","signals":[null]}', /"signals" must be a list/], 'a broken binding': ['binding', '{', /not valid JSON/],
  'a binding without its parts': ['binding', '{"plantType":"bad"}', /need a "code"/], 'a name that is no text': ['profile', '{"id":"bad","name":{"a":1},"sizes":{"S":{"include":"*"}},"tree":[]}', /"name" must be a text/],
  'a sequence that is no list': ['profile', '{"id":"bad","sizes":{"S":{"include":"*"}},"tree":[{"key":"A","line":{"sequence":5}}]}', /node A: "sequence" and "buffers"/],
  'an unknown node in a size': ['profile', '{"id":"bad","sizes":{"S":{"include":["GONE"]}},"tree":[{"key":"A"}]}', /GONE/],
  'thousands of nested nodes': ['profile', '{"id":"bad","sizes":{"S":{"include":"*"}},"tree":[' + '{"key":"A","children":['.repeat(10000) + ']}'.repeat(10000) + ']}', /nested too deep/]
};
for (const [name, [kind, text, why]] of Object.entries(BAD_FILES)) {
  test('a malformed file hides nothing else and is reported: ' + name, async () => {
    const { dir, cli } = custom();
    assert.equal((await cli(['new', 'plant', 'good'])).code, EXIT.OK);
    const file = path.join(dir, ...{ profile: ['profiles', 'bad', 'profile.json'], archetype: ['profiles', '_archetypes', 'bad.json'], binding: ['hierarchy', 'bindings', 'bad.json'] }[kind]);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    const roots = [REPO, dir];

    const problems = plantProblems(roots);
    assert.equal(problems.length, 1, JSON.stringify(problems));
    assert.deepEqual([problems[0].kind, problems[0].id, problems[0].file], [kind, 'bad', file]);
    assert.match(problems[0].message, why);

    const ids = plantTypes(roots).types.map(t => t.id);
    assert.ok(ids.includes('good') && ids.includes('metal-fab'), ids.join());
    assert.ok(loadPlant(roots, 'good', 'S').plant.machines.length > 0);
    for (const args of [['types'], ['archetypes'], ['lint', '--profile', 'good']]) {
      const r = await cli(args);
      assert.equal(r.code, EXIT.OK, args + ' ' + JSON.stringify(r.doc.error || r.doc.data.errors));
      assert.match(r.doc.problems[0].message, why);
    }
    assert.equal((await cli(['validate'])).code, EXIT.INVALID);
    if (kind === 'profile') {
      assert.throws(() => loadPlant(roots, 'bad', 'S'), e => e.status === 400);
      assert.ok((await cli(['validate', '--profile', 'bad'])).doc.data.errors.length > 0);
      if (!text.includes('metal-fab')) { assert.equal((await cli(['new', 'plant', 'bad'])).doc.error.code, 'EXISTS', 'never overwritten by accident'); }
      assert.equal((await cli(['delete', 'plant', 'bad'])).code, EXIT.OK);
      assert.deepEqual(plantProblems(roots), []);
    }
  });
}

test('a file where a folder belongs hides nothing else and is reported', () => {
  const { dir } = custom();
  fs.mkdirSync(path.join(dir, 'profiles'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'profiles', '_archetypes'), '');
  assert.deepEqual(plantProblems([REPO, dir]).map(p => [p.kind, p.file]), [['archetype', path.join(dir, 'profiles', '_archetypes')]]);
  assert.ok(plantTypes([REPO, dir]).types.length > 0);
});

test('a folder named after another plant: neither save nor delete touches the wrong one', async () => {
  const { dir, cli } = custom();
  await cli(['new', 'plant', 'beta']);
  const file = id => path.join(dir, 'profiles', id, 'profile.json');
  fs.renameSync(path.dirname(file('beta')), path.dirname(file('alpha')));   /* alpha/ holds beta */
  const kept = fs.readFileSync(file('alpha'), 'utf8');
  const { profile } = (await cli(['profile', 'beta'])).doc.data;
  for (const id of ['alpha', 'beta']) { assert.equal((await cli(['save', 'plant'], { ...profile, id })).doc.error.code, 'MISNAMED'); }
  assert.equal((await cli(['new', 'plant', 'alpha', '--force'])).doc.error.code, 'MISNAMED');
  fs.mkdirSync(path.dirname(file('beta')));
  fs.writeFileSync(file('beta'), '{');
  assert.equal((await cli(['delete', 'plant', 'beta'])).doc.error.code, 'AMBIGUOUS');
  assert.equal(fs.readFileSync(file('alpha'), 'utf8'), kept);
  assert.equal(fs.readFileSync(file('beta'), 'utf8'), '{');
});

test('delete never takes the whole plants folder: a profiles that cannot be read is not a plant', async () => {
  const { dir, cli } = custom();
  const kept = path.join(dir, 'notes.txt'), file = path.join(dir, 'profiles');
  fs.writeFileSync(kept, 'mine');
  fs.writeFileSync(file, 'a file where the folder belongs');
  assert.equal((await cli(['delete', 'plant', 'profiles'])).doc.error.code, 'NOT_FOUND');
  assert.ok(fs.existsSync(kept) && fs.existsSync(file));
});

test('delete removes the broken file of the user that has a shipped name, not the shipped one', async () => {
  const { dir, cli } = custom();
  const file = path.join(dir, 'profiles', '_archetypes', 'chiller.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{');
  assert.equal((await cli(['delete', 'archetype', 'chiller'])).code, EXIT.OK);
  assert.ok(!fs.existsSync(file));
  assert.equal((await cli(['archetype', 'chiller'])).code, EXIT.OK);
});

test('save wants the same ids as new', async () => {
  const { cli } = custom();
  await cli(['new', 'plant', 'line-3']);
  const { profile } = (await cli(['profile', 'line-3'])).doc.data;
  assert.match((await cli(['save', 'plant'], { ...profile, id: 'myPlant' })).doc.error.message, /lower-case letters, digits and -/);
});
