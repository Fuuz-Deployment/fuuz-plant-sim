/*
 * opcua-mes: an on-premise MES over OPC UA (ISA-95 Job Control, OPC 10031-4, in the Machinery Job
 * Management layout, plus plain variables and a variable dispatch path). See ../README.md.
 *
 * Environment (besides the core's UI_PORT, PRESET, STATE_FILE, DEVICE_NAME, SEED, TIME_FACTOR;
 * decoded by src/schemas.ts, a bad value stops the start with a message):
 *   OPCUA_PORT       OPC UA port (default 4840)
 *   ADVERTISE_HOST   host name shown in the UI's endpoint (default localhost)
 *   ADVERTISE_PORT   port shown with it (default OPCUA_PORT)
 *   PLANT_FLOOR_HOST another name clients reach it by, shown as a second endpoint (unset by default)
 *   OPCUA_ALT_HOSTS  extra host names / IPs clients may use (comma list); always includes
 *                    opcua-mes, localhost, 127.0.0.1, host.docker.internal and ADVERTISE_HOST
 *   OPCUA_ADVERTISED_URLS  extra endpoint URLs (comma list); default opc.tcp://ADVERTISE_HOST:ADVERTISE_PORT
 *                    when that port differs from OPCUA_PORT (a forwarded port)
 *   OPCUA_APPLICATION_URI  default urn:plant-sims:opcua-mes (namespace 1; keep it stable)
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { startSim } from '@fuuz-sims/sdk';
import type { SimContext, Simulator, StartSimOptions, Tag } from '@fuuz-sims/sdk';
import { MesApp } from './app.ts';
import { addressErrors, decodeEnv, settingsErrors } from './schemas.ts';

const pkg: { version: string } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

export function validateAddress(tag: Tag): string[] { return addressErrors(tag.address); }

export function validateSettings(s: Record<string, unknown>): string[] { return settingsErrors(s); }

export function makeMeta(env: Record<string, string | undefined> = process.env) {
  const e = decodeEnv(env);
  const port = e.opcuaPort;
  const host = e.advertiseHost;
  return {
    port,
    addressFields: [
      { key: 'path', label: 'Path (ns=1;s=…)', type: 'text', placeholder: 'MES/WorkCenters/WC-FILL01/QtyGood', hint: 'Browse path under Objects; the node id is ns=1;s=<path>' },
      { key: 'dbBacked', label: 'Database-backed', type: 'select', options: [{ value: '', label: 'yes (default)' }, { value: 'false', label: 'no' }], hint: 'No = stays readable while the database is offline' }
    ],
    identityFields: [
      { key: 'manufacturer', label: 'Manufacturer (BuildInfo)', type: 'text' },
      { key: 'productName', label: 'Product name (BuildInfo)', type: 'text' },
      { key: 'productUri', label: 'Product URI', type: 'text', mono: true },
      { key: 'softwareVersion', label: 'Software version', type: 'text', mono: true },
      { key: 'buildNumber', label: 'Build number', type: 'text', mono: true }
    ],
    settingsFields: [
      { key: 'resourcePath', label: 'Endpoint path', type: 'text', mono: true, hint: 'Restarts the OPC UA server' },
      { key: 'security', label: 'Security', type: 'select', options: [{ value: 'none', label: 'None only' }, { value: 'all', label: 'None + Basic256Sha256 Sign / SignAndEncrypt' }], hint: 'Restarts the OPC UA server' },
      { key: 'allowAnonymous', label: 'Allow anonymous', type: 'bool' },
      { key: 'username', label: 'User name (optional)', type: 'text' },
      { key: 'password', label: 'Password', type: 'text' },
      { key: 'maxJobOrders', label: 'MaxDownloadableJobOrders', type: 'number', hint: 'Store refuses beyond this ("Unable to accept")' },
      { key: 'autoStart', label: 'Auto-start released jobs', type: 'bool', hint: 'The server moves AllowedToStart → Running when the work center is free' },
      { key: 'autoSchedule', label: 'Rolling schedule', type: 'bool', hint: 'The MES creates and releases its own jobs and archives closed ones' },
      { key: 'methodDelayMs', label: 'Method delay (ms)', type: 'number', hint: 'Slow method responses' }
    ],
    endpoints: (sim: Simulator) => {
      const rp = sim.cfg.settings?.['resourcePath'] || '/UA/MES';
      const out = [{ label: 'OPC UA', url: `opc.tcp://${host}:${e.advertisePort || port}${String(rp)}` }];
      if (e.plantFloorHost) { out.push({ label: 'Plant floor', url: `opc.tcp://${e.plantFloorHost}:${port}${String(rp)}` }); }
      out.push({ label: 'Job control', url: 'ns=1;s=JobManagement-JobOrderControl' });
      return out;
    },
    notes: 'Methods on JobManagement › JobOrderControl return an ISA-95 UInt64 ReturnStatus (1 = OK). Clients that cannot call methods write JSON to MES/Dispatch/Request (see README). The UI creates, releases and cancels jobs the same way: Tags → Dispatch_Request → Write.'
  };
}

export type MainOverrides = Partial<StartSimOptions> & { opcuaPort?: number };
export type MainContext = SimContext & { app: MesApp; shutdown(): Promise<void> };

export async function main(overrides: MainOverrides = {}): Promise<MainContext> {
  const env = overrides.env || process.env;
  const e = decodeEnv(env);
  const meta = makeMeta(env);
  const ctx = await startSim({
    app: { id: 'opcua-mes', title: 'OPC UA MES simulator', protocol: 'OPC UA', version: pkg.version },
    appDir: new URL('..', import.meta.url),
    defaultPreset: 'mes-plant',
    validateAddress,
    validateSettings,
    meta,
    ...overrides
  });
  const stateFile = e.stateFile || ctx.store.file;
  const host = e.advertiseHost;
  const altHosts = [...new Set(['opcua-mes', 'localhost', '127.0.0.1', 'host.docker.internal', host, ...e.altHosts.split(',').map(s => s.trim()).filter(Boolean)])];
  /* extra endpoint URLs for clients that reach the server through a forwarded port */
  const advertisedUrls = (e.advertisedUrls || (e.advertisePort && +e.advertisePort !== meta.port ? `opc.tcp://${host}:${e.advertisePort}` : ''))
    .split(',').map(x => x.trim()).filter(Boolean);
  const app = new MesApp(ctx.sim, { port: overrides.opcuaPort ?? meta.port, altHosts, advertisedUrls, applicationUri: e.applicationUri, dataDir: path.dirname(stateFile) });
  await app.start();
  console.log(`[opcua-mes] OPC UA on ${app.server.endpointUrl || '(powered off)'}`);
  const shutdown = async () => { await app.stop(); await ctx.shutdown(); };
  if (overrides.handleSignals !== false) {
    for (const s of ['SIGINT', 'SIGTERM'] as const) { process.removeAllListeners(s); process.once(s, () => { shutdown().finally(() => process.exit(0)); }); }
  }
  return { ...ctx, app, shutdown };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err: unknown) => { console.error(err); process.exit(1); });
}
export const appDir = fileURLToPath(new URL('..', import.meta.url));
