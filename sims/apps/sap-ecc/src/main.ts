/*
 * sap-ecc — an SAP ECC 6.0 system for integration testing: persistent PP / MM / SD data behind the
 * real BAPI and RFC function module interfaces, reached over classic RFC (the gateway port, what
 * node-rfc / open-rfc clients use), RFC over SOAP and a JSON endpoint shaped like the Fuuz gateway's
 * sapRfc driver (node-rfc). README.md lists the objects and calls.
 *
 * Environment (besides the core's UI_PORT, PRESET, STATE_FILE, DEVICE_NAME), decoded in schemas.ts:
 *   PROTOCOL_PORT        HTTP endpoint port (default: settings.httpPort, 8000 = the ICM HTTP port of instance 00)
 *   RFC_PORT             classic RFC gateway port (default: settings.rfcPort, else 33<sysnr>, 3300 for 00)
 *   ECC_DB               SQLite database (default ecc.sqlite next to STATE_FILE, else /data/ecc.sqlite, else <app>/.data/ecc.sqlite)
 *   ECC_RESEED=1         wipe and reseed the database on start
 *   ECC_AGE=0            do not age the database's dates to today on start (src/ecc/aging.ts; on by default)
 *   ECC_RFC_PASSWORD     overrides the password of every configured RFC user
 *   ADVERTISE_HOST / ADVERTISE_PORT / ADVERTISE_GATEWAY_PORT   what the Device page shows clients
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { startSim } from '@fuuz-sims/sdk';
import type { ApiMeta, Settings, Sim, SimContext, StartSimOptions, Tag } from '@fuuz-sims/sdk';
import { Store } from './ecc/store.ts';
import { seed } from './ecc/seed.ts';
import { ageStore, keepCurrent } from './ecc/aging.ts';
import { EccSystem, usersOf } from './ecc/system.ts';
import { startServer } from './server/index.ts';
import type { RfcHttpServer } from './server/index.ts';
import { startRfcServer } from './rfc/server.ts';
import type { RfcServer } from './rfc/server.ts';
import { eccRoutes, kpis } from './routes.ts';
import { addressErrors, decodeEnv, settingsErrors } from './schemas.ts';
import type { EccEnv } from './schemas.ts';

const pkg: { version: string } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const ENV = decodeEnv(process.env);
const ADVERTISE = ENV.advertiseHost;

export const meta: ApiMeta = {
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
  endpoints: (sim: Sim) => {
    const s = sim.cfg.settings || {};
    const p = ENV.advertisePort || s['httpPort'] || 8000;
    const base = `http://${ADVERTISE}:${String(p)}`;
    const gw = ENV.advertiseGatewayPort || s['rfcPort'] || 3300 + (+(s['sysnr'] as number) || 0);
    return [
      { label: 'Classic RFC (ashost : gateway port)', url: `${ADVERTISE}:${String(gw)}  sysnr ${String(s['sysnr'] || '00')}, client ${String(s['client'] || '100')}` },
      { label: 'RFC over SOAP (POST, ICF)', url: `${base}/sap/bc/soap/rfc?sap-client=${String(s['client'] || '100')}` },
      { label: 'WSDL (example)', url: `${base}/sap/bc/soap/wsdl11?services=BAPI_PRODORD_GET_DETAIL` },
      { label: 'RFC call, JSON (POST)', url: `${base}/rfc/v1/call` },
      { label: 'RFC batch / one LUW (POST)', url: `${base}/rfc/v1/batch` },
      { label: 'Function modules', url: `${base}/rfc/v1/functions` },
      { label: 'Ping', url: `${base}/sap/public/ping` }
    ];
  },
  notes: 'SAP ECC 6.0 (EHP4-style) plant 1000. Classic RFC clients (node-rfc, open-rfc) log on at the gateway port; calls are real BAPI / RFC function module names with their IMPORT, EXPORT and TABLES parameters; results come back as node-rfc returns them. Users, client and failure knobs are in Protocol settings.'
};

/* the settings' rules (schemas.ts), with their messages: client, sysnr, sid, ports, rates, the session timeout, users */
export function validateSettings(s: Settings): string[] { return settingsErrors(s); }
/* the KPI path is informational (KPI tags are computed from the ECC database); it only has to be text */
export function validateAddress(tag: Tag): string[] { return addressErrors(tag.address); }

const appDir = path.dirname(fileURLToPath(new URL('../package.json', import.meta.url)));
/* next to the saved config (the fuuz-sim app's data folder for this simulator), else <app>/.data */
const defaultDb = (e: EccEnv): string => (e.stateFile ? path.join(path.dirname(e.stateFile), 'ecc.sqlite') : fs.existsSync('/data') ? '/data/ecc.sqlite' : path.join(appDir, '.data', 'ecc.sqlite'));

export type MainOverrides = Partial<StartSimOptions> & { dbFile?: string; now?: () => Date; protocolPort?: number; rfcPort?: number; protocolHost?: string };
export type MainContext = Omit<SimContext, 'store'> & { sys: EccSystem; store: Store; server: RfcHttpServer; rfc: RfcServer };

export async function main(overrides: MainOverrides = {}): Promise<MainContext> {
  /* the env of this run (a test passes its own); a bad value throws before anything starts */
  const e = overrides.env ? decodeEnv(overrides.env) : ENV;
  const store = new Store(overrides.dbFile || e.db || defaultDb(e));
  if (store.isEmpty() || e.reseed) {
    const r = seed(store, { now: overrides.now?.() || new Date() });
    console.log(`[sap-ecc] seeded plant 1000: ${r.orders} production orders, ${r.salesOrders} sales orders (${store.file})`);
  }
  /* a store that lives on keeps its dates current: moved by the days the simulator was off, then kept current */
  const now = (): Date => overrides.now?.() || new Date();
  let aging: ReturnType<typeof setInterval> | null = null;
  if (e.age) {
    const a = ageStore(store, now());
    if (a.days) { console.log(`[sap-ecc] aged the data ${a.days} day(s), ${a.from} -> ${a.to}: ${a.rows} rows`); }
    aging = setInterval(() => keepCurrent(store, now()), 15 * 60e3);
    aging.unref?.();
  }
  let simRef: Sim | null = null;
  const settings = (): Settings => {
    const s = simRef?.cfg.settings || {};
    return e.rfcPassword ? { ...s, users: usersOf(s).map(u => ({ ...u, password: e.rfcPassword })) } : s;
  };
  const sys = new EccSystem({ store, settings });
  /* kind: the suite's app list groups the enterprise systems */
  const app = { id: 'sap-ecc', kind: 'enterprise', title: 'SAP ECC 6.0 simulator', protocol: 'SAP BAPI: classic RFC, RFC over SOAP (HTTP)', version: pkg.version };
  const ctx = await startSim({
    app,
    appDir: new URL('..', import.meta.url),
    defaultPreset: 'ecc-plant-1000',
    validateAddress,
    validateSettings,
    meta,
    routes: (route, sim) => eccRoutes(route, sim, sys, store),
    ...overrides
  });
  const sim = ctx.sim;
  simRef = sim;
  const stopKpis = kpis(sim, sys, store);
  const s = sim.cfg.settings || {};
  const idleS = (): number => +((sim.cfg.settings?.['sessionIdleS'] as number | undefined) || 600);
  const server = await startServer(sim, sys, {
    port: overrides.protocolPort ?? (e.protocolPort !== undefined ? e.protocolPort : ((s['httpPort'] as number | undefined) || 8000)),
    host: overrides.protocolHost,
    idleS
  });
  const rfc = await startRfcServer(sim, sys, {
    port: overrides.rfcPort ?? (e.rfcPort !== undefined ? e.rfcPort : ((s['rfcPort'] as number | undefined) || 3300 + (+(s['sysnr'] as number) || 0))),
    host: overrides.protocolHost,
    idleS
  });
  const shutdown = async (): Promise<void> => { if (aging) { clearInterval(aging); keepCurrent(store, now()); } stopKpis(); await rfc.close(); await server.close(); await ctx.shutdown(); store.close(); };
  return { ...ctx, sys, store, server, rfc, shutdown };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err: unknown) => { console.error(err); process.exit(1); });
}
