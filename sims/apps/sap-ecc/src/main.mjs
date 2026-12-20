/*
 * sap-ecc — an SAP ECC 6.0 system for integration testing: persistent PP / MM / SD data behind the
 * real BAPI and RFC function module interfaces, reached over classic RFC (the gateway port, what
 * node-rfc / open-rfc clients use), RFC over SOAP and a JSON endpoint shaped like the Fuuz gateway's
 * sapRfc driver (node-rfc). README.md lists the objects and calls.
 *
 * Environment (besides the core's UI_PORT, PRESET, STATE_FILE, DEVICE_NAME):
 *   PROTOCOL_PORT        HTTP endpoint port (default: settings.httpPort, 8000 = the ICM HTTP port of instance 00)
 *   RFC_PORT             classic RFC gateway port (default: settings.rfcPort, else 33<sysnr>, 3300 for 00)
 *   ECC_DB               SQLite database (default ecc.sqlite next to STATE_FILE, else /data/ecc.sqlite, else <app>/.data/ecc.sqlite)
 *   ECC_RESEED=1         wipe and reseed the database on start
 *   ECC_RFC_PASSWORD     overrides the password of every configured RFC user
 *   ADVERTISE_HOST / ADVERTISE_PORT / ADVERTISE_GATEWAY_PORT   what the Device page shows clients
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { startSim } from '@fuuz-sims/sdk';
import { Store } from './ecc/store.mjs';
import { seed } from './ecc/seed.mjs';
import { EccSystem } from './ecc/system.mjs';
import { startServer } from './server/index.mjs';
import { startRfcServer } from './rfc/server.mjs';
import { eccRoutes, kpis } from './routes.mjs';

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const env = process.env;
const ADVERTISE = env.ADVERTISE_HOST || 'localhost';

export const meta = {
  addressFields: [
    { key: 'path', label: 'KPI path', type: 'text', placeholder: 'Orders/Released', hint: 'Informational: KPI tags are computed from the ECC database' }
  ],
  identityFields: [
    { key: 'vendor', label: 'Vendor', type: 'text' },
    { key: 'product', label: 'Product', type: 'text' },
    { key: 'release', label: 'Release', type: 'text', mono: true },
    { key: 'database', label: 'Database', type: 'text' }
  ],
  settingsFields: [
    { key: 'sid', label: 'System ID (SID)', type: 'text', mono: true },
    { key: 'client', label: 'Client', type: 'text', mono: true, hint: 'The logon client (driver config "client")' },
    { key: 'sysnr', label: 'System number', type: 'text', mono: true },
    { key: 'host', label: 'Application server host', type: 'text', mono: true },
    { key: 'httpPort', label: 'RFC endpoint port', type: 'number', hint: 'PROTOCOL_PORT overrides' },
    { key: 'rfcPort', label: 'Classic RFC gateway port', type: 'number', hint: 'Default 33<sysnr>; RFC_PORT overrides; applies on restart' },
    { key: 'sessionIdleS', label: 'Session idle timeout (s)', type: 'number', hint: 'Idle sessions close and roll back' },
    { key: 'failedLogonLimit', label: 'Failed logons before the user locks', type: 'number' },
    { key: 'updateFailureRate', label: 'Update task failure rate (0-1)', type: 'number', hint: 'Fraction of commits whose update terminates' },
    { key: 'abapMessageRate', label: 'ABAP message error rate (0-1)', type: 'number', hint: 'Fraction of posting BAPI calls that end in MESSAGE type E/A/X (RFC_ABAP_MESSAGE): session ended, LUW rolled back' },
    { key: 'abapMessageType', label: 'ABAP message type', type: 'text', mono: true, hint: 'E, A or X' }
  ],
  endpoints: sim => {
    const s = sim.cfg.settings || {};
    const p = env.ADVERTISE_PORT || env.PROTOCOL_PORT || s.httpPort || 8000;
    const base = `http://${ADVERTISE}:${p}`;
    const gw = env.ADVERTISE_GATEWAY_PORT || env.RFC_PORT || s.rfcPort || 3300 + (+s.sysnr || 0);
    return [
      { label: 'Classic RFC (ashost : gateway port)', url: `${ADVERTISE}:${gw}  sysnr ${s.sysnr || '00'}, client ${s.client || '100'}` },
      { label: 'RFC over SOAP (POST, ICF)', url: `${base}/sap/bc/soap/rfc?sap-client=${s.client || '100'}` },
      { label: 'WSDL (example)', url: `${base}/sap/bc/soap/wsdl11?services=BAPI_PRODORD_GET_DETAIL` },
      { label: 'RFC call, JSON (POST)', url: `${base}/rfc/v1/call` },
      { label: 'RFC batch / one LUW (POST)', url: `${base}/rfc/v1/batch` },
      { label: 'Function modules', url: `${base}/rfc/v1/functions` },
      { label: 'Ping', url: `${base}/sap/public/ping` }
    ];
  },
  notes: 'SAP ECC 6.0 (EHP4-style) plant 1000. Classic RFC clients (node-rfc, open-rfc) log on at the gateway port; calls are real BAPI / RFC function module names with their IMPORT, EXPORT and TABLES parameters; results come back as node-rfc returns them. Users, client and failure knobs are in Protocol settings.'
};

export function validateSettings(s) {
  const errs = [];
  if (s.client !== undefined && !/^\d{3}$/.test(String(s.client))) { errs.push('client must be 3 digits'); }
  if (s.sysnr !== undefined && !/^\d{2}$/.test(String(s.sysnr))) { errs.push('sysnr must be 2 digits'); }
  if (s.sid !== undefined && !/^[A-Z][A-Z0-9]{2}$/.test(String(s.sid))) { errs.push('sid must be 3 characters, letter first'); }
  if (s.httpPort !== undefined && !(Number.isInteger(+s.httpPort) && +s.httpPort > 0 && +s.httpPort < 65536)) { errs.push('httpPort must be 1..65535'); }
  if (s.rfcPort !== undefined && !(Number.isInteger(+s.rfcPort) && +s.rfcPort > 0 && +s.rfcPort < 65536)) { errs.push('rfcPort must be 1..65535'); }
  if (s.updateFailureRate !== undefined && !(+s.updateFailureRate >= 0 && +s.updateFailureRate <= 1)) { errs.push('updateFailureRate must be 0..1'); }
  if (s.abapMessageRate !== undefined && !(+s.abapMessageRate >= 0 && +s.abapMessageRate <= 1)) { errs.push('abapMessageRate must be 0..1'); }
  if (s.abapMessageType !== undefined && s.abapMessageType !== '' && !['E', 'A', 'X'].includes(String(s.abapMessageType).toUpperCase())) { errs.push('abapMessageType must be E, A or X'); }
  if (s.sessionIdleS !== undefined && !(+s.sessionIdleS > 0)) { errs.push('sessionIdleS must be > 0'); }
  if (s.users !== undefined) {
    if (!Array.isArray(s.users)) { errs.push('users must be a list'); } else {
      s.users.forEach((u, i) => {
        if (!u || !/^[A-Za-z0-9_.-]{1,12}$/.test(String(u.user || ''))) { errs.push(`users[${i}].user must be 1-12 characters`); }
        if (u && u.role && !['full', 'display'].includes(u.role)) { errs.push(`users[${i}].role must be full or display`); }
      });
    }
  }
  return errs;
}

const appDir = path.dirname(fileURLToPath(new URL('../package.json', import.meta.url)));
/* next to the saved config (the fuuz-sim app's data folder for this simulator), else <app>/.data */
const defaultDb = e => (e.STATE_FILE ? path.join(path.dirname(e.STATE_FILE), 'ecc.sqlite') : fs.existsSync('/data') ? '/data/ecc.sqlite' : path.join(appDir, '.data', 'ecc.sqlite'));

export async function main(overrides = {}) {
  const e = overrides.env || env;
  const store = new Store(overrides.dbFile || e.ECC_DB || defaultDb(e));
  if (store.isEmpty() || e.ECC_RESEED === '1') {
    const r = seed(store, { now: overrides.now?.() || new Date() });
    console.log(`[sap-ecc] seeded plant 1000: ${r.orders} production orders, ${r.salesOrders} sales orders (${store.file})`);
  }
  let simRef = null;
  const settings = () => {
    const s = simRef?.cfg.settings || {};
    return e.ECC_RFC_PASSWORD ? { ...s, users: (s.users || []).map(u => ({ ...u, password: e.ECC_RFC_PASSWORD })) } : s;
  };
  const sys = new EccSystem({ store, settings });
  const ctx = await startSim({
    app: { id: 'sap-ecc', kind: 'enterprise', title: 'SAP ECC 6.0 simulator', protocol: 'SAP BAPI: classic RFC, RFC over SOAP (HTTP)', version: pkg.version },
    appDir: new URL('..', import.meta.url),
    defaultPreset: 'ecc-plant-1000',
    validateAddress: () => [],
    validateSettings,
    meta,
    routes: (route, sim) => eccRoutes(route, sim, sys, store),
    ...overrides
  });
  simRef = ctx.sim;
  const stopKpis = kpis(ctx.sim, sys, store);
  const s = ctx.sim.cfg.settings || {};
  const server = await startServer(ctx.sim, sys, {
    port: overrides.protocolPort ?? (e.PROTOCOL_PORT ? +e.PROTOCOL_PORT : (s.httpPort || 8000)),
    host: overrides.protocolHost,
    idleS: () => +(ctx.sim.cfg.settings?.sessionIdleS || 600)
  });
  const rfc = await startRfcServer(ctx.sim, sys, {
    port: overrides.rfcPort ?? (e.RFC_PORT ? +e.RFC_PORT : (s.rfcPort || 3300 + (+s.sysnr || 0))),
    host: overrides.protocolHost,
    idleS: () => +(ctx.sim.cfg.settings?.sessionIdleS || 600)
  });
  const shutdown = async () => { stopKpis(); await rfc.close(); await server.close(); await ctx.shutdown(); store.close(); };
  return { ...ctx, sys, store, server, rfc, shutdown };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => { console.error(err); process.exit(1); });
}
