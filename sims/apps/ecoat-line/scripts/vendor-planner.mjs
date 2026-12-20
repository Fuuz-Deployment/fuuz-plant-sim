/*
 * Checks src/engine/vendor/{plan,model}.ts against the MES app's Process Configuration screen.
 *
 * The hoist planner (plan.ts) and the line definition (model.ts, PRESETS 'MOCK-ECOAT-DIP') belong to
 * csFuuz/fuuz-isa95-mes. The original e-coat module bundled them at build time from a sibling checkout;
 * this app carries a copy so it builds without that repo. The copy is the upstream TypeScript with strict
 * types added by hand (types only), so this script compiles both with esbuild (types stripped) and compares
 * the JavaScript. Run it when the MES source changes:
 *
 *   PROCESS_CONFIG_SRC=<fuuz-isa95-mes>/fuuz/accelerators/isa95-pure-mes/screens/processConfiguration/src \
 *     npm run vendor-planner
 *
 * Same JavaScript: nothing to do. Different: it writes the new upstream JavaScript to
 * src/engine/vendor/<f>.upstream.js.txt (not loaded by anything) and exits 1; port the change into <f>.ts,
 * keep the types, run it again, then delete the .txt. The plan's unused `at` helper is left out of the copy
 * (strict TypeScript refuses unused locals), so the comparison drops it from the upstream side.
 *
 * Without PROCESS_CONFIG_SRC it looks for ../fuuz-isa95-mes next to the plant-sim checkout. esbuild comes
 * from the workspace (the UI's Vite brings it); it is not a runtime dependency. Afterwards run the tests:
 * the process test pins the cycle length and carrier count, so a changed plan shows up there.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, '..', 'src', 'engine', 'vendor');
const candidates = [
  process.env.PROCESS_CONFIG_SRC,
  path.resolve(here, '..', '..', '..', '..', '..', 'fuuz-isa95-mes', 'fuuz', 'accelerators', 'isa95-pure-mes', 'screens', 'processConfiguration', 'src')
].filter(Boolean);
const src = candidates.find(d => fs.existsSync(path.join(d, 'plan.ts')));
if (!src) {
  console.error('plan.ts not found in ' + candidates.join(' or ') + '\nSet PROCESS_CONFIG_SRC to the processConfiguration/src folder of fuuz-isa95-mes.');
  process.exit(1);
}
let commit = 'unknown';
try { commit = execSync('git log -1 --format=%h -- plan.ts model.ts', { cwd: src, encoding: 'utf8' }).trim() || 'uncommitted'; } catch { /* not a git checkout */ }

/* the JavaScript of a TypeScript file, comments and blank lines dropped */
const js = async file => (await transform(fs.readFileSync(file, 'utf8'), { loader: 'ts', format: 'esm', legalComments: 'none' })).code
  .split('\n').filter(l => l.trim() && !/^\s*\/\//.test(l)).join('\n');
const DROPPED = /^const at = \(arr, i\) => arr\[i\];$/;

let stale = 0;
for (const f of ['plan', 'model']) {
  const upstream = (await js(path.join(src, f + '.ts'))).split('\n').filter(l => !DROPPED.test(l)).join('\n');
  const ours = await js(path.join(out, f + '.ts'));
  const txt = path.join(out, f + '.upstream.js.txt');
  if (upstream === ours) {
    if (fs.existsSync(txt)) { fs.rmSync(txt); }
    console.log(`${f}.ts: same JavaScript as upstream (commit ${commit})`);
    continue;
  }
  stale++;
  fs.writeFileSync(txt, `// upstream ${f}.ts (commit ${commit}) as esbuild compiles it; port the change into ${f}.ts\n` + upstream + '\n');
  console.error(`${f}.ts: upstream changed (commit ${commit}): its JavaScript is in ${path.relative(process.cwd(), txt)}`);
}
process.exit(stale ? 1 : 0);
