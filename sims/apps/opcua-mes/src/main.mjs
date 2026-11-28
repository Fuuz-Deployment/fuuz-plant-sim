/*
 * opcua-mes: an on-premise MES over OPC UA (ISA-95 Job Control, OPC 10031-4, in the Machinery Job
 * Management layout, plus plain variables and a variable dispatch path). See ../README.md.
 *
 * Environment (besides the core's UI_PORT, PRESET, STATE_FILE, DEVICE_NAME, SEED, TIME_FACTOR):
 *   OPCUA_PORT       OPC UA port (default 4840)
 *   ADVERTISE_HOST   host name shown in the UI's endpoint (default localhost)
 *   ADVERTISE_PORT   port shown with it (the published host port in Docker; default OPCUA_PORT)
 *   PLANT_FLOOR_HOST the name on the plant-floor network, shown as a second endpoint (opcua-mes)
 *   OPCUA_ALT_HOSTS  extra host names / IPs clients may use (comma list); always includes
 *                    opcua-mes, localhost, 127.0.0.1, host.docker.internal and ADVERTISE_HOST
 *   OPCUA_ADVERTISED_URLS  extra endpoint URLs (comma list); default opc.tcp://ADVERTISE_HOST:ADVERTISE_PORT
 *                    when that port differs from OPCUA_PORT (Docker port publishing)
 *   OPCUA_APPLICATION_URI  default urn:plant-sims:opcua-mes (namespace 1; keep it stable)
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { startSim } from '@plant-sim/sim-core';
import { MesApp } from './app.mjs';

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

export function validateAddress(tag) {
  const a = tag.address || {};
  if (typeof a.path !== 'string' || !a.path) { return ['path is required (e.g. MES/WorkCenters/WC-FILL01/QtyGood); the node id is ns=1;s=<path>']; }
  if (a.path.split('/').some(s => !s.trim())) { return ['path segments must not be empty']; }
  if (/^JobManagement(\/|$)/.test(a.path)) { return ['JobManagement/… is reserved for the ISA-95 Job Control objects']; }
  if (a.dbBacked !== undefined && typeof a.dbBacked !== 'boolean') { return ['dbBacked must be true or false']; }
  return [];
}

export function validateSettings(s) {
  const errs = [];
  if (s.resourcePath !== undefined && !/^\/[\w\-/.]*$/.test(String(s.resourcePath))) { errs.push('resourcePath must start with / (e.g. /UA/MES)'); }
  if (s.security !== undefined && !['none', 'all'].includes(s.security)) { errs.push('security must be "none" or "all"'); }
  if (s.maxJobOrders !== undefined && !(Number.isInteger(+s.maxJobOrders) && +s.maxJobOrders >= 1 && +s.maxJobOrders <= 1000)) { errs.push('maxJobOrders must be 1..1000'); }
  if (s.methodDelayMs !== undefined && !(+s.methodDelayMs >= 0 && +s.methodDelayMs <= 120000)) { errs.push('methodDelayMs must be 0..120000'); }
  if (s.workCenters !== undefined) {
    if (!Array.isArray(s.workCenters) || !s.workCenters.length) { errs.push('workCenters must be a non-empty array'); }
    else { s.workCenters.forEach((w, i) => { if (!w?.id || !/^WC-/.test(w.id)) { errs.push(`workCenters[${i}].id must start with WC-`); } if (!(+w?.idealRatePerMin > 0)) { errs.push(`workCenters[${i}].idealRatePerMin must be > 0`); } }); }
  }
  if (s.items !== undefined && (!Array.isArray(s.items) || !s.items.length || s.items.some(i => !i?.id))) { errs.push('items must be a non-empty array of { id, description, uom, workMaster }'); }
  return errs;
}

export function makeMeta(env = process.env) {
  const port = +(env.OPCUA_PORT || 4840);
  const host = env.ADVERTISE_HOST || 'localhost';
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
    endpoints: sim => {
      const rp = sim.cfg.settings?.resourcePath || '/UA/MES';
      const out = [{ label: 'OPC UA', url: `opc.tcp://${host}:${env.ADVERTISE_PORT || port}${rp}` }];
      if (env.PLANT_FLOOR_HOST) { out.push({ label: 'Plant floor', url: `opc.tcp://${env.PLANT_FLOOR_HOST}:${port}${rp}` }); }
      out.push({ label: 'Job control', url: 'ns=1;s=JobManagement-JobOrderControl' });
      return out;
    },
    notes: 'Methods on JobManagement › JobOrderControl return an ISA-95 UInt64 ReturnStatus (1 = OK). Clients that cannot call methods write JSON to MES/Dispatch/Request (see README). The UI creates, releases and cancels jobs the same way: Tags → Dispatch_Request → Write.'
  };
}

export async function main(overrides = {}) {
  const env = overrides.env || process.env;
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
  const stateFile = env.STATE_FILE || ctx.store.file;
  const host = env.ADVERTISE_HOST || 'localhost';
  const altHosts = [...new Set(['opcua-mes', 'localhost', '127.0.0.1', 'host.docker.internal', host, ...String(env.OPCUA_ALT_HOSTS || '').split(',').map(s => s.trim()).filter(Boolean)])];
  /* extra endpoint URLs for clients that reach the server through a published port (Docker) */
  const advertisedUrls = String(env.OPCUA_ADVERTISED_URLS || (env.ADVERTISE_PORT && +env.ADVERTISE_PORT !== meta.port ? `opc.tcp://${host}:${env.ADVERTISE_PORT}` : ''))
    .split(',').map(x => x.trim()).filter(Boolean);
  const app = new MesApp(ctx.sim, { port: overrides.opcuaPort ?? meta.port, altHosts, advertisedUrls, applicationUri: env.OPCUA_APPLICATION_URI || 'urn:plant-sims:opcua-mes', dataDir: path.dirname(stateFile) });
  await app.start();
  console.log(`[opcua-mes] OPC UA on ${app.server.endpointUrl || '(powered off)'}`);
  const shutdown = async () => { await app.stop(); await ctx.shutdown(); };
  if (overrides.handleSignals !== false) {
    for (const s of ['SIGINT', 'SIGTERM']) { process.removeAllListeners(s); process.once(s, () => { shutdown().finally(() => process.exit(0)); }); }
  }
  return { ...ctx, app, shutdown };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error(e); process.exit(1); });
}
export const appDir = fileURLToPath(new URL('..', import.meta.url));
