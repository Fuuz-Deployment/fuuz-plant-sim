/*
 * Runs several CNC machines in one process (the fuuz-sim app starts one process per simulator).
 *
 *   INSTANCES   comma list of machine ids, e.g. fanuc-lathe,haas-vf2 (empty: one machine from the plain environment)
 *   <ID>_<NAME> sets <NAME> for that machine only, e.g. FANUC_LATHE_PROTOCOL_PORT=5021, HAAS_VF2_PRESET=haas-vf2-ngc,
 *               HAAS_VF2_UI_PORT=7022. The first machine's UI_PORT defaults to UI_PORT.
 *
 * Each machine keeps its own config in <folder of STATE_FILE>/<id>/config.json (and cppagent files in <id>/agent).
 * Every other variable (main.mjs and the core's) applies to all of them unless <ID>_ overrides it.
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
    if (i > 0 && !own.UI_PORT) { throw new Error(`INSTANCES: ${prefix}UI_PORT is not set (only the first machine takes UI_PORT)`); }
    if (!own.STATE_FILE) { e.STATE_FILE = path.join(dataDir, id, 'config.json'); }
    if (!own.AGENT_DIR) { e.AGENT_DIR = path.join(dataDir, id, 'agent'); }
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
