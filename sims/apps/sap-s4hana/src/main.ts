/*
 * sap-s4hana as a plant simulator: the OData V2 system (src/server.ts) on PROTOCOL_PORT (8000, the ICM HTTP port),
 * inside the simulator framework so it gets the config UI on UI_PORT (8080) like every other sim: power, comm loss,
 * latency and protocol-error faults, scenarios, KPI tags, the client list and the protocol log, plus its own
 * object browser (/api/s4/*, src/routes.ts) and OData console, and the plant's own SAP users working in the
 * background (src/activity.ts) so the data keeps moving.
 *
 * `node src/server.ts` still runs the OData system alone, without the UI.
 *
 * Environment (besides the core's UI_PORT, PRESET, STATE_FILE, DEVICE_NAME):
 *   PROTOCOL_PORT   OData port (default 8000)
 *   S4_USERS        "USER:password:full|read,…" overrides the users in Protocol settings
 *   S4_PASSWORD     overrides every user's password
 *   S4_APIKEY, S4_APIKEY_ROLE, LOG_REQUESTS=1     as in server.ts
 *   SAP_CLIENT, SAP_SID                           override the settings (apply on restart)
 *   ADVERTISE_HOST / ADVERTISE_PORT               what the Device page shows clients
 * (checked once at start by schemas.ts decodeEnv; a bad value stops the simulator with its message)
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { startSim, varied } from '@fuuz-sims/sdk';
import type { ApiMeta, ClientHandle, SimContext, Simulator, StartSimOptions, Tag } from '@fuuz-sims/sdk';
import { start, parseUsers } from './server.ts';
import type { S4Server } from './server.ts';
import { ODATA_ROOT } from './odata.ts';
import type { User } from './odata.ts';
import { errorBody, ODataError } from './edm.ts';
import { s4Routes, kpis, Activity } from './routes.ts';
import { PlantActivity, ACTIVITY_DEFAULTS as AD } from './activity.ts';
import { addressErrors, decodeEnv, validateSettings } from './schemas.ts';

export { validateSettings };

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
const env = decodeEnv(process.env);
const ADVERTISE = env.ADVERTISE_HOST || 'localhost';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

export const meta: ApiMeta = {
  addressFields: [
    { key: 'path', label: 'KPI path', type: 'text', placeholder: 'Ewm/OpenTasks', hint: 'Informational: KPI tags are computed from the S/4HANA data' }
  ],
  identityFields: [
    { key: 'vendor', label: 'Vendor', type: 'text' },
    { key: 'product', label: 'Product', type: 'text' },
    { key: 'release', label: 'Release', type: 'text', mono: true },
    { key: 'database', label: 'Database', type: 'text' }
  ],
  settingsFields: [
    { key: 'sid', label: 'System ID (SID)', type: 'text', mono: true, hint: 'SAP_SID overrides; applies on restart' },
    { key: 'client', label: 'Client', type: 'text', mono: true, hint: '?sap-client= must match. SAP_CLIENT overrides; applies on restart' },
    { key: 'host', label: 'Host name', type: 'text', mono: true },
    { key: 'activity', label: 'Live activity', type: 'bool', hint: 'Planners, operators, warehouse and shipping users create, release and confirm orders, post goods movements, move bins and ship deliveries in the background' },
    { key: 'activityIntervalS', label: 'Seconds between activity steps', type: 'number', hint: `One piece of work per step. Default ${AD.activityIntervalS}` },
    { key: 'activityMaxOpenOrders', label: 'Open production orders (max)', type: 'number', hint: `New orders are created up to this many open ones. Default ${AD.activityMaxOpenOrders}` },
    { key: 'activityMaxOpenDeliveries', label: 'Open outbound deliveries (max)', type: 'number', hint: `Default ${AD.activityMaxOpenDeliveries}` },
    { key: 'activityKeepDone', label: 'Completed orders / deliveries kept', type: 'number', hint: `Older ones the activity made are archived (removed) with their documents. Seed data is never removed. Default ${AD.activityKeepDone}` }
  ],
  endpoints: sim => {
    const p = process.env['ADVERTISE_PORT'] || process.env['PROTOCOL_PORT'] || 8000;
    const base = `http://${ADVERTISE}:${p}`;
    const c = String(sim.cfg.settings?.['client'] || '100');
    return [
      { label: 'System info (JSON, no logon)', url: `${base}/` },
      { label: 'Production orders (OData V2)', url: `${base}${ODATA_ROOT}API_PRODUCTION_ORDER_2_SRV/?sap-client=${c}` },
      { label: 'Confirmations', url: `${base}${ODATA_ROOT}API_PROD_ORDER_CONFIRMATION_2_SRV/` },
      { label: 'Material documents (goods movements)', url: `${base}${ODATA_ROOT}API_MATERIAL_DOCUMENT_SRV/` },
      { label: 'EWM warehouse tasks', url: `${base}${ODATA_ROOT}API_WAREHOUSE_ORDER_TASK/` },
      { label: 'Any service $metadata', url: `${base}${ODATA_ROOT}<SERVICE>/$metadata` }
    ];
  },
  notes: 'SAP S/4HANA (on-premise style) with embedded EWM warehouse 1010 on plant 1000: the released OData V2 APIs under /sap/opu/odata/sap/. Basic auth (users on System & Users), x-csrf-token Fetch before any change, $batch with change sets. Data is in memory: Reset or a restart goes back to the seed.'
};

/* main({ env, protocolPort, protocolHost, activity: false, …startSim options }): tests run it in-process */
export interface MainOverrides extends Partial<Omit<StartSimOptions, 'env'>> {
  env?: Record<string, string | undefined>;
  protocolPort?: number;
  protocolHost?: string;
  activity?: boolean;
}
interface SettingsUser { user?: unknown; password?: string; role?: string }

export async function main(overrides: MainOverrides = {}): Promise<SimContext & { server: S4Server; activity: Activity; plant: PlantActivity }> {
  const e = overrides.env ? decodeEnv(overrides.env) : env;
  let simRef: Simulator | null = null;
  const users = (): Map<string, User> => {
    if (e.S4_USERS) { return parseUsers(e.S4_USERS, e.S4_PASSWORD); }
    const list = (simRef?.cfg.settings?.['users'] || []) as SettingsUser[];
    return new Map(list.map((u): [string, User] => [String(u.user).toUpperCase(), { user: String(u.user).toUpperCase(), password: e.S4_PASSWORD || u.password, role: u.role || 'full' }]));
  };
  const activity = new Activity();
  let srv: S4Server | null = null;
  /* kind is not part of the SDK's AppInfo; the config UI shows it */
  const app = { id: 'sap-s4hana', kind: 'enterprise', title: 'SAP S/4HANA simulator', protocol: 'SAP OData V2 (S/4HANA, EWM)', version: pkg.version };
  const ctx = await startSim({
    app,
    appDir: new URL('..', import.meta.url),
    defaultPreset: 's4-plant-1000',
    validateAddress: (tag: Tag) => addressErrors(tag.address),
    validateSettings,
    meta,
    routes: (route, sim) => s4Routes(route, sim, () => srv, activity, users),
    ...overrides
  });
  const sim = ctx.sim;
  simRef = sim;
  const s = sim.cfg.settings || {};

  /* one entry in the client list per caller address */
  const remotes = new Map<string | undefined, { client: ClientHandle; lastAt: number }>();
  const clientOf = (ip: string | undefined) => {
    let r = remotes.get(ip);
    if (!r) { r = { client: sim.clients.add({ protocol: 'odata', remote: ip as string, kick: () => {} }), lastAt: 0 }; remotes.set(ip, r); }
    r.lastAt = Date.now();
    return r.client;
  };
  const sweep = setInterval(() => { const now = Date.now(); for (const [ip, r] of remotes) { if (now - r.lastAt > 60000) { r.client.close(); remotes.delete(ip); } } }, 5000);
  sweep.unref?.();

  const server = await start({
    port: overrides.protocolPort ?? +(e.PROTOCOL_PORT || 8000),
    host: overrides.protocolHost || e.HOST || '0.0.0.0',
    client: String(e.SAP_CLIENT || s['client'] || '100'),
    sid: String(e.SAP_SID || s['sid'] || 'S4H'),
    users,
    apiKey: e.S4_APIKEY || '', apiKeyRole: e.S4_APIKEY_ROLE || 'read',
    logRequests: e.LOG_REQUESTS === '1',
    accept: () => sim.link().accept,
    gate: async req => {
      const l = sim.link();
      if (l.latencyMs) { await sleep(l.latencyMs); }
      if (!l.powered || !sim.link().up) { return 'drop'; }
      if (!l.running) { return { status: 503, body: 'Service unavailable: no server is available to handle this request (ICM)', headers: { 'content-type': 'text/plain' } }; }
      if (l.error) { return { status: 500, body: errorBody(new ODataError(500, '/IWFND/CM_BEC/026', 'Error while processing the request in the backend system (simulated protocol error)')) }; }
      clientOf(req.socket.remoteAddress).request();
      return null;
    },
    onRequest: r => {
      activity.add(r);
      const c = remotes.get(r.remote)?.client;
      if (r.status >= 400) { c?.error?.(`${r.status} ${r.error || ''}`.trim()); }
      if (sim.log.on) { sim.log.add({ dir: r.status >= 400 ? 'error' : 'in', client: c?.id, summary: `${r.user || '-'} ${r.method} ${r.service ? r.service + ' ' : ''}${r.path} -> ${r.status}${r.error ? ' ' + r.error : ''} (${r.ms} ms)` }); }
    }
  });
  srv = server;
  console.log(`[sap-s4hana] ${server.engine.services().length} OData V2 services under ${ODATA_ROOT} on :${server.port}`);
  const stopKpis = kpis(sim, () => srv, activity);

  /* the plant's own SAP users: one step every activityIntervalS / time acceleration, while the system runs */
  const plant = new PlantActivity({
    world: () => server.world.S,
    settings: () => sim.cfg.settings,
    rng: () => sim.rng.next(),
    note: n => {
      activity.background(n);
      if (sim.log.on) { sim.log.add({ dir: n.ok ? 'info' : 'error', summary: `${n.user}: ${n.text}` }); }
    }
  });
  let timer: NodeJS.Timeout | undefined, stopped = false;
  /* people post when they get to it: the pauses differ widely (sigma 0.45) around the setting */
  const pauses = sim.rng.fork('activity-pauses');
  const loop = () => {
    if (stopped) { return; }
    const c = plant.cfg();
    const l = sim.link();
    if (c.activity && l.powered && l.running && overrides.activity !== false) { try { plant.step(); } catch (err) { console.error('[sap-s4hana] activity', err); } }
    const tf = Math.max(0.01, Number(sim.cfg.device?.timeFactor) || 1);
    timer = setTimeout(loop, Math.max(250, varied(pauses, Number(c.activityIntervalS) || AD.activityIntervalS, sim.irregularity(), 0.45) * 1000 / tf));
    timer.unref?.();
  };
  timer = setTimeout(loop, 2000);
  timer.unref?.();
  activity.plant = plant;

  const shutdown = async () => { stopped = true; clearTimeout(timer); stopKpis(); clearInterval(sweep); for (const r of remotes.values()) { r.client.close(); } await server.stop(); await ctx.shutdown(); };
  return { ...ctx, server, activity, plant, shutdown };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => { console.error(err); process.exit(1); });
}
