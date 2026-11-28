/*
 * opcua-food-plant: a dairy and packaging plant on OPC UA (PackML for the packaging machines).
 *
 * Environment (plus the core's: PRESET, STATE_FILE, UI_PORT, DEVICE_NAME, SEED, TIME_FACTOR):
 *   PROTOCOL_PORT     OPC UA port                        (default 4840)
 *   OPCUA_PATH        endpoint resource path             (default /UA/FoodPlant)
 *   OPCUA_ALT_HOSTS   extra host names / IPs clients may use, comma list (added to the defaults)
 *   OPCUA_ADVERTISED_ENDPOINTS  extra endpoint URLs to advertise (Docker port mapping), comma list
 *   ADVERTISE_HOST    the host name shown on the Device page endpoint  (default localhost)
 *   PKI_DIR           certificate store                  (default <dir of STATE_FILE>/pki)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startSim } from '@plant-sim/sim-core';
import { startServer } from './server/index.mjs';
import { PackMLRuntime } from './packml.mjs';

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

export const meta = {
  addressFields: [
    { key: 'path', label: 'Browse path', type: 'text', placeholder: 'AREA-PROCESS/LINE-HTST/HTST01/HoldTubeTemp', hint: 'Under Objects/<enterprise>/<site>; also the string node id' },
    { key: 'nodeId', label: 'Node id override', type: 'text', placeholder: 's=…  or  i=1234', hint: 'Optional; namespace 1' }
  ],
  identityFields: [
    { key: 'manufacturerName', label: 'Manufacturer (BuildInfo)', type: 'text' },
    { key: 'softwareVersion', label: 'Software version', type: 'text', mono: true },
    { key: 'buildNumber', label: 'Build number', type: 'text', mono: true },
    { key: 'productUri', label: 'Product URI', type: 'text', mono: true },
    { key: 'applicationUri', label: 'Application URI (namespace 1)', type: 'text', mono: true, hint: 'Changing it changes the namespace URI clients map' }
  ],
  settingsFields: [
    { key: 'enterprise', label: 'Enterprise folder', type: 'text', hint: 'First browse path segment, e.g. ENT-ACME' },
    { key: 'site', label: 'Site folder', type: 'text', hint: 'Second segment, e.g. SITE-DETROIT' },
    { key: 'security', label: 'Security', type: 'select', options: [{ value: 'none', label: 'None only' }, { value: 'all', label: 'None + Basic256Sha256 Sign / SignAndEncrypt' }] },
    { key: 'allowAnonymous', label: 'Allow anonymous', type: 'bool' },
    { key: 'username', label: 'User name (optional)', type: 'text' },
    { key: 'password', label: 'Password', type: 'text' },
    { key: 'alternateHostnames', label: 'Extra host names', type: 'text', hint: 'Comma list advertised in the endpoints (e.g. PC name, Tailscale name)' },
    { key: 'alarmsAndConditions', label: 'Alarms & Conditions events', type: 'bool', hint: 'Mirror variables are always on' }
  ],
  endpoints: () => [{ label: 'OPC UA', url: `opc.tcp://${process.env.ADVERTISE_HOST || 'localhost'}:${process.env.ADVERTISE_PORT || process.env.PROTOCOL_PORT || 4840}${process.env.OPCUA_PATH || '/UA/FoodPlant'}` }],
  notes: 'Security None + anonymous by default. Tags are under Objects/<enterprise>/<site>/…, alarms under …/Alarms, PackML machines under Objects/PackMLObjects. Renaming the device or changing settings restarts the OPC UA server (sessions reconnect).'
};

const PATH_RE = /^[^/\s][^/]*(\/[^/]+)*$/;
export function validateAddress(tag) {
  const a = tag.address || {};
  const errs = [];
  if (a.path !== undefined && a.path !== '' && (typeof a.path !== 'string' || !PATH_RE.test(a.path))) { errs.push('path must be segments separated by / (no empty segments)'); }
  if (a.nodeId !== undefined && a.nodeId !== '' && !/^(s=.+|i=\d+|g=[0-9a-fA-F-]{36}|b=.+)$/.test(String(a.nodeId))) { errs.push('nodeId must look like s=…, i=…, g=… or b=…'); }
  return errs;
}

export function validateSettings(s) {
  const errs = [];
  for (const k of ['enterprise', 'site']) { if (s[k] !== undefined && (typeof s[k] !== 'string' || s[k].includes('/'))) { errs.push(k + ' must be a name without /'); } }
  if (s.security !== undefined && !['none', 'all'].includes(s.security)) { errs.push('security must be "none" or "all"'); }
  if (s.allowAnonymous === false && !s.username) { errs.push('set a username when anonymous access is off'); }
  if (s.packml !== undefined) {
    const m = s.packml.machines;
    if (!Array.isArray(m)) { errs.push('packml.machines must be an array'); }
    else {
      const keys = new Set();
      m.forEach((x, i) => {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(x.key || '')) { errs.push(`packml.machines[${i}].key must be an identifier (the mirror tag prefix)`); }
        if (keys.has(x.key)) { errs.push(`packml.machines[${i}]: duplicate key ${x.key}`); }
        keys.add(x.key);
        if (!x.name) { errs.push(`packml.machines[${i}].name is required`); }
        if (!(+x.designSpeed > 0)) { errs.push(`packml.machines[${i}].designSpeed must be > 0`); }
      });
    }
  }
  return errs;
}

export async function main(overrides = {}) {
  const env = overrides.env || process.env;
  const ctx = await startSim({
    app: { id: 'opcua-food-plant', title: 'OPC UA food plant simulator', protocol: 'OPC UA', version: pkg.version },
    appDir: new URL('..', import.meta.url),
    defaultPreset: 'dairy-plant',
    validateAddress,
    validateSettings,
    meta,
    ...overrides
  });
  const runtime = new PackMLRuntime(ctx.sim).start();
  const port = overrides.protocolPort ?? +(env.PROTOCOL_PORT || 4840);
  const altHosts = ['opcua-food-plant', 'localhost', '127.0.0.1', 'host.docker.internal', os.hostname(), ...String(env.OPCUA_ALT_HOSTS || '').split(',').map(x => x.trim()).filter(Boolean)];
  const server = await startServer(ctx.sim, runtime, {
    port, resourcePath: env.OPCUA_PATH || '/UA/FoodPlant', altHosts, version: pkg.version,
    advertised: [...new Set(String(env.OPCUA_ADVERTISED_ENDPOINTS || '').split(',').map(x => x.trim()).filter(Boolean))],
    pkiDir: env.PKI_DIR || path.join(path.dirname(ctx.store.file), 'pki')
  });
  console.log(`[opcua-food-plant] ${server.endpointUrl}`);
  const shutdown = async () => { await server.close(); runtime.stop(); await ctx.shutdown(); };
  return { ...ctx, runtime, server, shutdown };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error(e); process.exit(1); });
}
