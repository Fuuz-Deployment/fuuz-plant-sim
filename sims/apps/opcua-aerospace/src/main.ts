/*
 * opcua-aerospace: an AS9100 aerostructures plant (composite layup, autoclave cure, 5-axis machining,
 * ultrasonic NDT, CMM, assembly jigs, serialized traceability) on OPC UA.
 *
 * Environment (plus the core's: PRESET, STATE_FILE, UI_PORT, DEVICE_NAME, SEED, TIME_FACTOR):
 *   PROTOCOL_PORT     OPC UA port                        (default 4840)
 *   OPCUA_PATH        endpoint resource path             (default /UA/Aerospace)
 *   OPCUA_ALT_HOSTS   extra host names / IPs clients may use, comma list (added to the defaults)
 *   OPCUA_ADVERTISED_ENDPOINTS  extra endpoint URLs to advertise (Docker port mapping), comma list
 *   ADVERTISE_HOST / ADVERTISE_PORT  the endpoint shown on the Device page (default localhost:4840)
 *   PKI_DIR           certificate store                  (default <dir of STATE_FILE>/pki)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startSim } from '@fuuz-sims/sdk';
import type { SimContext, StartSimOptions, Tag } from '@fuuz-sims/sdk';
import { startServer } from './server/index.ts';
import type { AerospaceServer } from './server/index.ts';
import { PlantRuntime } from './plant.ts';
import { addressErrors, decodeEnv, settingsErrors } from './schemas.ts';
import { equipment } from './equipment.ts';

const pkg: { version: string } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

export const meta = {
  addressFields: [
    { key: 'path', label: 'Browse path', type: 'text', placeholder: 'AREA-COMPOSITES/LINE-CURE/AC01/LagTC', hint: 'Under Objects/<enterprise>/<site>; also the string node id' },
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
    { key: 'site', label: 'Site folder', type: 'text', hint: 'Second segment, e.g. SITE-WICHITA' },
    { key: 'security', label: 'Security', type: 'select', options: [{ value: 'none', label: 'None only' }, { value: 'all', label: 'None + Basic256Sha256 Sign / SignAndEncrypt' }] },
    { key: 'allowAnonymous', label: 'Allow anonymous', type: 'bool' },
    { key: 'username', label: 'User name (optional)', type: 'text' },
    { key: 'password', label: 'Password', type: 'text' },
    { key: 'alternateHostnames', label: 'Extra host names', type: 'text', hint: 'Comma list advertised in the endpoints (e.g. PC name, Tailscale name)' },
    { key: 'alarmsAndConditions', label: 'Alarms & Conditions events', type: 'bool', hint: 'Mirror variables are always on' }
  ],
  /* read when the Device page asks, from the process environment (as before) */
  endpoints: () => { const e = decodeEnv(process.env); return [{ label: 'OPC UA', url: `opc.tcp://${e.advertiseHost}:${e.advertisePort}${e.resourcePath}` }]; },
  notes: 'Security None + anonymous by default. Tags are under Objects/<enterprise>/<site>/… with string node ids ns=1;s=<browse path>; alarms under …/Alarms. settings.plant tunes the plant runtime (breakdowns, MTBF scale, queue sizes, work-order size, MRB hold time). Renaming the device or changing OPC UA settings restarts the server (sessions reconnect).'
};

export function validateAddress(tag: Tag): string[] { return addressErrors(tag.address); }
export function validateSettings(s: Record<string, unknown>): string[] { return settingsErrors(s); }

export type MainOverrides = Partial<StartSimOptions> & { protocolPort?: number };
export type MainContext = SimContext & { runtime: PlantRuntime; server: AerospaceServer };

export async function main(overrides: MainOverrides = {}): Promise<MainContext> {
  const env = decodeEnv(overrides.env || process.env);
  const ctx = await startSim({
    app: { id: 'opcua-aerospace', title: 'OPC UA aerostructures plant simulator', protocol: 'OPC UA', version: pkg.version },
    appDir: new URL('..', import.meta.url),
    defaultPreset: 'aerostructures-plant',
    validateAddress,
    validateSettings,
    meta,
    equipment,
    ...overrides
  });
  const runtime = new PlantRuntime(ctx.sim).start();
  const port = overrides.protocolPort ?? env.port;
  const altHosts = ['opcua-aerospace', 'localhost', '127.0.0.1', 'host.docker.internal', os.hostname(), ...env.altHosts];
  const server = await startServer(ctx.sim, runtime, {
    port, resourcePath: env.resourcePath, altHosts, version: pkg.version,
    advertised: env.advertised,
    pkiDir: env.pkiDir || path.join(path.dirname(ctx.store.file), 'pki')
  });
  console.log(`[opcua-aerospace] ${server.endpointUrl}`);
  const shutdown = async () => { await server.close(); runtime.stop(); await ctx.shutdown(); };
  return { ...ctx, runtime, server, shutdown };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e: unknown) => { console.error(e); process.exit(1); });
}
