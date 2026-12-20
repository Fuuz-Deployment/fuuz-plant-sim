/*
 * sim-descriptor.mjs: the checks a simulator's install/sim.json and its Fuuz package must pass before the suite's
 * release ships it. Copied from Fuuz-Deployment/factory-sim-sdk sdk/tools/sim-build.mjs (fuuz-sim-build v2), which
 * each factory-sim-* repo ran on its own release; the suite's release (install/build-sims.mjs) runs them for every
 * simulator in sims/apps. Keep the rules in step with sim.schema.json and with what the fuuz-sim app (Kojo) reads.
 *
 *   readDescriptor(file)                  the descriptor, checked; throws with the file and the rule broken
 *   checkPackage(file, name, version)     a <Package Name>@<version>.fuuz: the version inside, built for sims-gateway,
 *                                         no plant-floor (172.30.0.x) device addresses; returns { file, size, sha256 }
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const KEYS = new Set(['$schema', 'id', 'title', 'ui', 'ports', 'short', 'needs', 'bundles', 'health', 'open', 'env', 'fuuz']);
const FUUZ_KEYS = new Set(['package', 'packageVersion', 'dashboardRoute', 'role', 'devices']);

export function readDescriptor(file) {
  const d = JSON.parse(fs.readFileSync(file, 'utf8'));
  const bad = m => { throw new Error(`${file}: ${m} (sim.schema.json)`); };
  for (const k of Object.keys(d)) { if (!KEYS.has(k)) { bad(`unknown field ${k}`); } }
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(d.id || '')) { bad('id: lowercase letters, digits and -'); }
  if (typeof d.title !== 'string' || !d.title || d.title.length > 80 || /[|'"\\$`]/.test(d.title)) { bad("title: up to 80 characters, no | ' \" \\ $ or `"); }
  const port = x => Number.isInteger(x) && x > 0 && x < 65536;
  if (!port(d.ui) || !Array.isArray(d.ports) || !d.ports.length || !d.ports.every(port) || !d.ports.includes(d.ui)) { bad('ui and ports: host ports, ports including ui'); }
  if (!/^[A-Za-z0-9]+$/.test(d.short || '')) { bad('short: letters and digits'); }
  if (d.needs && (!Array.isArray(d.needs) || d.needs.some(n => n !== 'broker'))) { bad('needs: only "broker"'); }
  if (d.bundles && (!Array.isArray(d.bundles) || d.bundles.some(b => !/^[a-z0-9-]+$/.test(b)))) { bad('bundles: a list of bundle ids'); }
  if ((d.health === undefined) !== (d.open === undefined)) { bad('health and open go together'); }
  for (const k of ['health', 'open']) { if (d[k] !== undefined && (typeof d[k] !== 'string' || !d[k].startsWith('/') || /[|'"\\`\s]/.test(d[k]))) { bad(`${k}: a path`); } }
  const env = d.env ?? {};
  if (typeof env !== 'object' || Array.isArray(env) || Object.entries(env).some(([k, v]) => !/^[A-Z][A-Z0-9_]*$/.test(k) || typeof v !== 'string')) { bad('env: { "NAME": "value" } with upper-case names and string values'); }
  for (const k of ['UI_PORT', 'STATE_FILE']) { if (k in env) { bad(`env: ${k} is set by the app (ui port, data folder)`); } }
  const fz = d.fuuz ?? null;
  if (fz !== null) {
    if (typeof fz !== 'object' || Array.isArray(fz)) { bad('fuuz: an object'); }
    for (const k of Object.keys(fz)) { if (!FUUZ_KEYS.has(k)) { bad(`fuuz: unknown field ${k}`); } }
    if ((fz.package === undefined) !== (fz.packageVersion === undefined)) { bad('fuuz.package and fuuz.packageVersion go together'); }
    if (fz.package !== undefined && (typeof fz.package !== 'string' || !fz.package || /[\\/:*?"<>|@]/.test(fz.package))) { bad('fuuz.package: the package name, as in its .fuuz file name'); }
    if (fz.packageVersion !== undefined && !/^\d+\.\d+\.\d+$/.test(fz.packageVersion)) { bad('fuuz.packageVersion: X.Y.Z'); }
    for (const k of ['dashboardRoute', 'role']) { if (fz[k] !== undefined && (typeof fz[k] !== 'string' || !fz[k])) { bad(`fuuz.${k}: a string`); } }
    if (fz.dashboardRoute !== undefined && !fz.dashboardRoute.startsWith('/')) { bad('fuuz.dashboardRoute: a path'); }
    if (fz.devices !== undefined && (!Array.isArray(fz.devices) || fz.devices.some(x => typeof x !== 'string' || !/^[A-Za-z0-9_-]+(=[^,\s]+)?$/.test(x)))) { bad('fuuz.devices: device ids, each optionally id=address'); }
  }
  return {
    id: d.id, title: d.title, ui: d.ui, ports: d.ports, short: d.short, needs: d.needs || [], bundles: d.bundles || [],
    health: d.health || null, open: d.open || null, env: { ...env },
    fuuz: fz ? { gateway: 'sims-gateway', role: 'Plant Simulators', devices: [], ...fz } : null
  };
}

/* gateway ids of other setups: a package bound to one of them would not reach the suite's simulators */
const GATEWAY_IDS_ELSEWHERE = ['plant-sim-gateway', 'sims-logix-gateway', 'bootcamp-gw'];

export function checkPackage(file, packageVersion) {
  const raw = fs.readFileSync(file);
  const body = zlib.gunzipSync(raw).toString('utf8');   /* a gzipped tar of JSON files */
  const inside = body.match(/"packageDefinitionVersion":\s*\{[^}]*?"version":\s*"([^"]+)"/)?.[1];
  if (inside !== packageVersion) { throw new Error(`${file}: the package inside is version ${inside}, not ${packageVersion}`); }
  const bindings = body.replace(/"description":\s*"(?:[^"\\]|\\.)*"/g, '');
  const elsewhere = GATEWAY_IDS_ELSEWHERE.filter(g => bindings.includes(g));
  if (elsewhere.length || !body.includes('sims-gateway')) { throw new Error(`${file}: built for ${elsewhere.join(', ') || 'no gateway'}, not sims-gateway`); }
  const floor = body.match(/172\.30\.0\.\d+/);
  if (floor) { throw new Error(`${file}: a device names the plant-floor address ${floor[0]}; the simulator runs on the host`); }
  return { file: path.basename(file), size: raw.length, sha256: crypto.createHash('sha256').update(raw).digest('hex') };
}
