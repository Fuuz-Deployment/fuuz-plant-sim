/*
 * Runs both energy devices in one process (the fuuz-sim app starts one process per simulator).
 *
 *   INSTANCES   comma list of device ids, e.g. msb1,drive (empty: one device from the plain environment)
 *   <ID>_<NAME> sets <NAME> for that device only, e.g. MSB1_PROTOCOL_PORT=5565, DRIVE_PRESET=abb-acs880-fena21,
 *               DRIVE_UI_PORT=7066. The first device's UI_PORT defaults to UI_PORT.
 *
 * Each device keeps its own config in <folder of STATE_FILE>/<id>/config.json.
 * Every other variable (main.ts and the core's) applies to all of them unless <ID>_ overrides it.
 * (The same convention as the other multi-device simulators, e.g. factory-sim-omron-flow-wrapper.)
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { EnvInput } from '@fuuz-sims/sdk';
import { main } from './main.ts';
import type { MainContext, MainOverrides } from './main.ts';

export interface Instance { id: string; env: EnvInput }

export function instanceEnvs(env: EnvInput = process.env): Instance[] {
  const ids = String(env['INSTANCES'] || '').split(',').map(x => x.trim()).filter(Boolean);
  if (!ids.length) { return [{ id: '', env }]; }
  const stateFile = env['STATE_FILE'];
  const dataDir = stateFile ? path.dirname(stateFile) : path.resolve('.data');
  return ids.map((id, i) => {
    const prefix = id.toUpperCase().replace(/[^A-Z0-9]/g, '_') + '_';
    const own: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(env)) {
      if (k.startsWith(prefix) && k.length > prefix.length) { own[k.slice(prefix.length)] = v; }
    }
    const e: Record<string, string | undefined> = { ...env, ...own };
    if (i > 0 && !own['UI_PORT']) { throw new Error(`INSTANCES: ${prefix}UI_PORT is not set (only the first device takes UI_PORT)`); }
    if (!own['STATE_FILE']) { e['STATE_FILE'] = path.join(dataDir, id, 'config.json'); }
    return { id, env: e };
  });
}

export async function launch(env: EnvInput = process.env, opts: MainOverrides = {}): Promise<MainContext[]> {
  const started: MainContext[] = [];
  for (const { env: e } of instanceEnvs(env)) { started.push(await main({ ...opts, env: e })); }
  return started;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  launch().catch((e: unknown) => { console.error(e); process.exit(1); });
}
