/*
 * Runs both Logix controllers in one process (the fuuz-sim app starts one process per simulator).
 *
 *   INSTANCES   comma list of controller ids, e.g. l83e,l330er (empty: one controller from the plain environment)
 *   <ID>_<NAME> sets <NAME> for that controller only, e.g. L330ER_BIND_HOST=198.18.0.32, L330ER_PRESET=ab-5069-l330er,
 *               L330ER_UI_PORT=7032. The first controller's UI_PORT defaults to UI_PORT.
 *
 * Each controller keeps its own config in <folder of STATE_FILE>/<id>/config.json.
 * Every other variable (main.mjs and the core's) applies to all of them unless <ID>_ overrides it.
 * (The same convention as the other multi-device simulators, e.g. factory-sim-omron-flow-wrapper.)
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { main } from './main.mjs';

export function instanceEnvs(env = process.env) {
  const ids = String(env.INSTANCES || '').split(',').map(x => x.trim()).filter(Boolean);
  if (!ids.length) { return [{ id: '', env }]; }
  const dataDir = env.STATE_FILE ? path.dirname(env.STATE_FILE) : path.resolve('.data');
  return ids.map((id, i) => {
    const prefix = id.toUpperCase().replace(/[^A-Z0-9]/g, '_') + '_';
    const own = {};
    for (const [k, v] of Object.entries(env)) {
      if (k.startsWith(prefix) && k.length > prefix.length) { own[k.slice(prefix.length)] = v; }
    }
    const e = { ...env, ...own };
    if (i > 0 && !own.UI_PORT) { throw new Error(`INSTANCES: ${prefix}UI_PORT is not set (only the first controller takes UI_PORT)`); }
    if (!own.STATE_FILE) { e.STATE_FILE = path.join(dataDir, id, 'config.json'); }
    return { id, env: e };
  });
}

export async function launch(env = process.env, opts = {}) {
  const started = [];
  for (const { env: e } of instanceEnvs(env)) { started.push(await main({ ...opts, env: e })); }
  return started;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  launch().catch(e => { console.error(e); process.exit(1); });
}
