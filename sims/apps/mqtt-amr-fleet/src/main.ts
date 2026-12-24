/*
 * mqtt-amr-fleet: a fleet of 10 autonomous mobile robots (pallet movers, cart robots, tuggers) in a distribution
 * center, with its fleet manager. Each robot speaks VDA 5050 2.0 over MQTT; the fleet manager publishes KPIs,
 * the mission queue and events, and serves a small REST API. See ../README.md and PROTOCOL.md.
 *
 * Environment (plus the core's: PRESET, STATE_FILE, UI_PORT, DEVICE_NAME, SEED, TIME_FACTOR):
 *   BROKER_URL   default broker (the brokerUrl setting overrides it)   default mqtt://localhost:1883
 *   REST_PORT    fleet REST API port (overrides settings.restPort)
 *   REST_HOST    fleet REST API bind address                          default 0.0.0.0
 * (decoded by server/schemas.ts: a value the simulator cannot use stops it at start)
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { startSim } from '@fuuz-sims/sdk';
import type { ApiMeta, SimContext, Simulator, StartSimOptions } from '@fuuz-sims/sdk';
import { startServer, validateAddress, validateSettings } from './server/index.ts';
import type { FleetPublisher } from './server/index.ts';
import { decodeEnv } from './server/schemas.ts';
import { FleetRuntime, CONTROLS } from './fleet.ts';
import { ROBOTS } from './site.ts';

const pkg: { version: string } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const BROKER = decodeEnv(process.env).brokerUrl;

const str = (v: unknown): string => (typeof v === 'string' ? v : v ? String(v) : '');

export const meta: ApiMeta = {
  addressFields: [
    { key: 'robot', label: 'Robot', type: 'select', options: ROBOTS.map(r => r.serial), mono: true, hint: 'A robot value written by the fleet model' },
    { key: 'field', label: 'Field', type: 'text', placeholder: 'Battery', hint: 'State, Battery, X, Y, Speed, Mission, Charging, Errors' },
    { key: 'kpi', label: 'Fleet KPI (instead of robot)', type: 'text', mono: true, hint: 'A field of <fleetTopic>/kpi, e.g. utilizationPct' },
    { key: 'fleetControl', label: 'Scenario control (instead of robot)', type: 'select', options: [...CONTROLS], mono: true, hint: 'Write a robot (PM-02 or 2), an aisle (S040-S050), a charger (CHG-2) or a mission type' }
  ],
  identityFields: [
    { key: 'vendor', label: 'Fleet manager vendor', type: 'text' },
    { key: 'model', label: 'Fleet manager', type: 'text' },
    { key: 'softwareVersion', label: 'Software version', type: 'text', mono: true }
  ],
  settingsFields: [
    { key: 'brokerUrl', label: 'Broker URL', type: 'text', mono: true, hint: 'Empty = BROKER_URL (' + BROKER + ')' },
    { key: 'username', label: 'Username', type: 'text' },
    { key: 'password', label: 'Password', type: 'text', hint: 'Test credentials only; saved in the config' },
    { key: 'mqttVersion', label: 'MQTT version', type: 'select', options: [{ value: 4, label: '3.1.1' }, { value: 5, label: '5.0' }] },
    { key: 'interfaceName', label: 'VDA 5050 interfaceName', type: 'text', mono: true, hint: 'First topic segment (uagv)' },
    { key: 'majorVersion', label: 'VDA 5050 major version', type: 'text', mono: true, hint: 'v2' },
    { key: 'stateIntervalMs', label: 'State interval (ms)', type: 'number', hint: 'state is also sent on every event; VDA 5050 max 30 s' },
    { key: 'visualizationIntervalMs', label: 'Visualization interval (ms)', type: 'number' },
    { key: 'fleetIntervalMs', label: 'Fleet KPI interval (ms)', type: 'number' },
    { key: 'fleetTopic', label: 'Fleet manager topic', type: 'text', mono: true, hint: 'acme/columbus-dc/fleet' },
    { key: 'missionSource', label: 'Missions come from', type: 'select', options: [{ value: 'simulator', label: 'The simulator' }, { value: 'fuuz', label: 'Fuuz: free robots ask' }, { value: 'manual', label: 'Fuuz: only when you ask' }], hint: 'With The simulator, robots still take missions that wait in Fuuz' },
    { key: 'restPort', label: 'Fleet REST port', type: 'number', hint: '0 = off; restart to apply (REST_PORT overrides it)' }
  ],
  endpoints: (sim: Simulator) => {
    const s = sim.cfg.settings || {};
    return [
      { label: 'Broker', url: str(s['brokerUrl']) || BROKER },
      { label: 'Broker (host)', url: 'mqtt://localhost:1883' },
      { label: 'VDA 5050', url: `${str(s['interfaceName']) || 'uagv'}/${str(s['majorVersion']) || 'v2'}/+/+/#` },
      { label: 'Fleet manager', url: `${str(s['fleetTopic']) || 'acme/columbus-dc/fleet'}/#` },
      { label: 'Fleet REST (host)', url: 'http://localhost:8053/api/v1/robots' }
    ];
  },
  notes: 'A publisher, not a server: subscribe to the broker above. The fleet model (MTBFs, battery thresholds, demand) is under settings.fleet in the JSON editor. Scenario controls (Sim_*) take a robot serial or number.'
};

export type MainOverrides = Partial<StartSimOptions> & { brokerUrl?: string; restPort?: number };
export type MainContext = SimContext & { fleet: FleetRuntime; server: FleetPublisher };

export async function main(overrides: MainOverrides = {}): Promise<MainContext> {
  let server: FleetPublisher | null = null;
  const ctx = await startSim({
    app: { id: 'mqtt-amr-fleet', title: 'AMR fleet simulator (VDA 5050)', protocol: 'MQTT', version: pkg.version },
    appDir: new URL('..', import.meta.url),
    defaultPreset: 'acme-columbus-dc',
    validateAddress,
    validateSettings,
    meta,
    /* read when asked: the server starts after the simulator */
    routes: route => { route('GET', '/api/amr/transactions', () => server?.transactions.view() ?? []);
      route('GET', '/api/amr/fuuz-missions', () => server?.fuuz.view() ?? null);
      route('POST', '/api/amr/fuuz-missions', ({ body }) => server?.fuuz.ask((body as { robot?: unknown } | null)?.robot) ?? { ok: false, reason: 'The simulator is starting' });
    },
    ...overrides
  });
  const fleet = new FleetRuntime(ctx.sim).start();
  const restPort = overrides.restPort ?? decodeEnv(process.env).restPort;
  const publisher = server = await startServer(ctx.sim, fleet, { brokerUrl: overrides.brokerUrl, restPort });
  const shutdown = ctx.shutdown;
  return { ...ctx, fleet, server: publisher, shutdown: async () => { fleet.stop(); await publisher.stop(); await shutdown(); } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(ctx => {
    for (const s of ['SIGINT', 'SIGTERM'] as const) { process.prependListener(s, () => { ctx.fleet.stop(); ctx.server.stop().catch(() => {}); }); }
  }).catch((e: unknown) => { console.error(e); process.exit(1); });
}
