/*
 * Refreshes src/engine/vendor/{plan,model}.mjs from the MES app's Process Configuration screen.
 *
 * The hoist planner (plan.ts) and the line definition (model.ts, PRESETS 'MOCK-ECOAT-DIP') belong to
 * csFuuz/fuuz-isa95-mes. The original e-coat module bundled them at build time from a sibling checkout;
 * this app carries a generated copy so it builds without that repo. Run only when the MES source changes:
 *
 *   PROCESS_CONFIG_SRC=<fuuz-isa95-mes>/fuuz/accelerators/isa95-pure-mes/screens/processConfiguration/src \
 *     npm run vendor-planner -w @plant-sim/ecoat-line
 *
 * Without PROCESS_CONFIG_SRC it looks for ../fuuz-isa95-mes next to the plant-sim checkout. esbuild comes
 * from the workspace (the UI's Vite brings it); it is not a runtime dependency. Afterwards run the tests:
 * the process test pins the cycle length and carrier count, so a changed plan shows up there.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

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

for (const f of ['plan', 'model']) {
  const r = await build({ entryPoints: [path.join(src, f + '.ts')], format: 'esm', write: false, logLevel: 'error' });
  const header = [
    '/*',
    ` * VENDORED: generated from ${f}.ts of the MES app's Process Configuration screen`,
    ` * (csFuuz/fuuz-isa95-mes, fuuz/accelerators/isa95-pure-mes/screens/processConfiguration/src/${f}.ts, commit ${commit})`,
    ' * by scripts/vendor-planner.mjs (esbuild, types stripped, otherwise unchanged). Do not edit by hand:',
    ' * change the source there and re-run   PROCESS_CONFIG_SRC=<that src folder> npm run vendor-planner -w @plant-sim/ecoat-line',
    ' */',
    ''
  ].join('\n');
  fs.writeFileSync(path.join(out, f + '.mjs'), header + r.outputFiles[0].text);
}
console.log(`vendored plan.mjs and model.mjs from ${src} (commit ${commit}) into ${out}`);
