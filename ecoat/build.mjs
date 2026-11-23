// Bundles the Process Configuration planner (plan.ts, model.ts) into lib/. Those two files belong to the
// MES app (csFuuz/fuuz-isa95-mes), so they are read from a sibling checkout, never copied into this repo.
//   PROCESS_CONFIG_SRC = .../fuuz/accelerators/isa95-pure-mes/screens/processConfiguration/src
import { build } from 'esbuild';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = process.env.PROCESS_CONFIG_SRC
  || path.resolve(here, '..', '..', 'fuuz-isa95-mes', 'fuuz', 'accelerators', 'isa95-pure-mes', 'screens', 'processConfiguration', 'src');
if (!fs.existsSync(path.join(src, 'plan.ts'))) {
  console.error('Cannot find plan.ts in ' + src + '\nClone csFuuz/fuuz-isa95-mes next to this repo, or set PROCESS_CONFIG_SRC to the processConfiguration/src folder.');
  process.exit(1);
}
for (const f of ['plan', 'model']) {
  await build({ entryPoints: [path.join(src, f + '.ts')], format: 'esm', outfile: path.join(here, 'lib', f + '.mjs'), logLevel: 'error' });
}
console.log('built lib/plan.mjs and lib/model.mjs from ' + src);