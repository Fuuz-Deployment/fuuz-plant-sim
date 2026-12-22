/* Offline authoring commands against the real repo, and scaffolding into a throwaway root. */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run, EXIT } from '../src/cli.mjs';
import { OPCUA_MAX_SESSIONS } from '../src/author.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

async function cli(...argv) {
  const out = [];
  const code = await run([...argv, '--json'], { stdout: s => out.push(s), stderr: s => out.push(s), env: {} });
  return { code, doc: JSON.parse(out.join('\n')) };
}

/* a root with the shared archetypes and hierarchy but no plant types yet */
/* the scratch folders this file made, removed when its tests end (only these) */
const scratchDirs = [];
after(() => { for (const d of scratchDirs) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch { /* still in use (Windows): left for the OS */ } } });

function scratchRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plant-sim-cli-'));
  scratchDirs.push(dir);
  fs.cpSync(path.join(REPO, 'profiles', '_archetypes'), path.join(dir, 'profiles', '_archetypes'), { recursive: true });
  /* the app snapshot only: a binding without its profile is an error */
  fs.mkdirSync(path.join(dir, 'hierarchy', 'bindings'), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'hierarchy', 'mesIsa95.equipment.json'), path.join(dir, 'hierarchy', 'mesIsa95.equipment.json'));
  fs.cpSync(path.join(REPO, 'contracts'), path.join(dir, 'contracts'), { recursive: true, filter: s => !s.includes('node_modules') });
  return dir;
}

test('ref reads behaviours and process types from the schemas', async () => {
  const { code, doc } = await cli('ref');
  assert.equal(code, EXIT.OK);
  assert.deepEqual(doc.data.behaviors.map(b => b.type), ['constant', 'setpoint', 'expr', 'follow', 'thermal', 'counter', 'perCycle', 'integrate', 'walk']);
  assert.deepEqual(doc.data.processTypes.map(b => b.type), ['continuousStrip', 'cyclic', 'batch', 'continuousFlow']);
  assert.ok(doc.data.expression.functions.includes('gauss'));
  assert.ok(doc.data.expression.roots.includes('peer'));
  assert.ok(doc.data.enums.archetype['failureMode/effects/shape'] || Object.values(doc.data.enums.archetype).some(v => v.includes('exp')));
});

test('archetypes and archetype', async () => {
  const list = await cli('archetypes', '--kind', 'module');
  assert.equal(list.code, EXIT.OK);
  assert.ok(list.doc.data.length > 5);
  assert.ok(list.doc.data.every(a => a.kind === 'module'));
  const one = await cli('archetype', 'centrifugalPump');
  assert.equal(one.doc.data.id, 'centrifugalPump');
  assert.ok(one.doc.data.failureModes.some(f => f.id === 'pumpBearingWear'));
  const missing = await cli('archetype', 'nope');
  assert.equal(missing.code, EXIT.USAGE);
  assert.equal(missing.doc.ok, false);
  assert.equal(missing.doc.error.code, 'NOT_FOUND');
});

test('types and preview resolve every shipped plant type', async () => {
  const t = await cli('types');
  assert.equal(t.code, EXIT.OK);
  const ids = t.doc.data.map(x => x.id);
  for (const id of ['metal-fab', 'food-beverage', 'steel-processing']) { assert.ok(ids.includes(id), id); }
  for (const x of t.doc.data) { for (const c of Object.values(x.sizes)) { assert.equal(c.error, undefined, x.id); } }
  const p = await cli('preview', 'food-beverage', '--size', 'S');
  assert.equal(p.code, EXIT.OK);
  assert.ok(p.doc.data.machines.length > 0);
  assert.equal(p.doc.data.counts.machines, p.doc.data.machines.length);
  const bad = await cli('preview', 'food-beverage', '--size', 'X');
  assert.equal(bad.code, EXIT.USAGE);
});

test('validate passes on the repo; errors come back structured', async () => {
  const ok = await cli('validate');
  assert.equal(ok.code, EXIT.OK, JSON.stringify(ok.doc.data?.errors));
  assert.equal(ok.doc.data.valid, true);

  const root = scratchRoot();
  await cli('new', 'plant', 'broken', '--root', root);
  const f = path.join(root, 'profiles', 'broken', 'profile.json');
  const prof = JSON.parse(fs.readFileSync(f, 'utf8'));
  prof.tree[0].children[0].machine.archetype = 'noSuchArchetype';
  prof.tree[0].children[1].machine.params.supplySetC = 'sig.NotThere + 1';
  fs.writeFileSync(f, JSON.stringify(prof));
  const bad = await cli('validate', '--profile', 'broken', '--root', root);
  assert.equal(bad.code, EXIT.INVALID);
  assert.equal(bad.doc.ok, false);
  assert.equal(bad.doc.error.code, 'INVALID');
  assert.ok(bad.doc.data.errors.length >= 1);
  assert.ok(bad.doc.data.errors.every(e => typeof e.where === 'string' && typeof e.message === 'string'));
  assert.ok(bad.doc.data.errors.some(e => /noSuchArchetype/.test(e.message)), JSON.stringify(bad.doc.data.errors));
});

test('new plant scaffolds a starter that validates, and never overwrites without --force', async () => {
  const root = scratchRoot();
  const made = await cli('new', 'plant', 'my-plant', '--name', 'My plant', '--root', root);
  assert.equal(made.code, EXIT.OK);
  assert.deepEqual(made.doc.data.created, ['profiles/my-plant/profile.json']);
  const v = await cli('validate', '--profile', 'my-plant', '--root', root);
  assert.equal(v.code, EXIT.OK, JSON.stringify(v.doc.data.errors));
  const p = await cli('preview', 'my-plant', '--size', 'S', '--root', root);
  assert.equal(p.doc.data.machines.length, 1);
  const again = await cli('new', 'plant', 'my-plant', '--root', root);
  assert.equal(again.code, EXIT.IO);
  assert.equal(again.doc.error.code, 'EXISTS');
  const forced = await cli('new', 'plant', 'my-plant', '--force', '--root', root);
  assert.equal(forced.code, EXIT.OK);
});

test('new plant --from copies a shipped plant; new archetype --from copies an archetype', async () => {
  const root = scratchRoot();
  fs.cpSync(path.join(REPO, 'profiles', 'food-beverage'), path.join(root, 'profiles', 'food-beverage'), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'hierarchy', 'bindings', 'food-beverage.json'), path.join(root, 'hierarchy', 'bindings', 'food-beverage.json'));
  const made = await cli('new', 'plant', 'dairy-2', '--from', 'food-beverage', '--root', root);
  assert.equal(made.code, EXIT.OK);
  const v = await cli('validate', '--profile', 'dairy-2', '--root', root);
  assert.equal(v.code, EXIT.OK, JSON.stringify(v.doc.data.errors));
  const a = await cli('new', 'archetype', 'slurryPump', '--from', 'centrifugalPump', '--root', root);
  assert.equal(a.code, EXIT.OK);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'profiles', '_archetypes', 'slurryPump.json'), 'utf8')).id, 'slurryPump');
  const noFrom = await cli('new', 'archetype', 'x', '--root', root);
  assert.equal(noFrom.code, EXIT.USAGE);
  const badId = await cli('new', 'plant', 'Bad Id', '--root', root);
  assert.equal(badId.code, EXIT.USAGE);
});

test('lint adds advice; --strict fails on warnings', async () => {
  const root = scratchRoot();
  await cli('new', 'plant', 'lint-me', '--root', root);
  const soft = await cli('lint', '--profile', 'lint-me', '--root', root);
  assert.equal(soft.code, EXIT.OK);
  assert.ok(soft.doc.data.warnings.length > 0, 'an unbound starter plant should warn');
  const strict = await cli('lint', '--profile', 'lint-me', '--strict', '--root', root);
  assert.equal(strict.code, EXIT.INVALID);
  assert.equal(strict.doc.ok, false);
});

test('usage errors: unknown command and unknown flag exit 2 with a JSON error', async () => {
  const a = await cli('frobnicate');
  assert.equal(a.code, EXIT.USAGE);
  assert.equal(a.doc.error.code, 'USAGE');
  const b = await cli('types', '--nope');
  assert.equal(b.code, EXIT.USAGE);
});

test('constants match the sim they describe', () => {
  const src = fs.readFileSync(path.join(REPO, 'sim', 'src', 'opcua.mjs'), 'utf8');
  assert.equal(Number(/maxSessions:\s*(\d+)/.exec(src)[1]), OPCUA_MAX_SESSIONS);
});
