/*
 * mqtt-auto-plant: an automotive OEM vehicle assembly plant (ACME Motors, Spartanburg) publishing
 * UNS JSON and Sparkplug B 3.0 to an MQTT broker (the shared one under the fuuz-sim app). See ../README.md and PROTOCOL.md.
 *
 * Environment (plus the core's: PRESET, STATE_FILE, UI_PORT, DEVICE_NAME, SEED, TIME_FACTOR):
 *   BROKER_URL   default broker (the brokerUrl setting overrides it)   default mqtt://localhost:1883
 *   BDSEQ_FILE   the Sparkplug bdSeq store                              default bdseq.json next to the config file
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startSim } from '@fuuz-sims/sdk';
import type { ApiMeta, SimContext, Simulator, StartSimOptions } from '@fuuz-sims/sdk';
import { ENVELOPES } from '@fuuz-sims/mqtt-factory/src/server/index.ts';
import { startServer, validateAddress, validateSettings } from './server/index.ts';
import type { AutoFactory } from './server/index.ts';
import { decodeEnv } from './server/schemas.ts';
import { PlantRuntime } from './plant.ts';
import { PLANT_CONTROLS } from './layout.ts';

const pkg: { version: string } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const BROKER = decodeEnv(process.env).brokerUrl;

const str = (v: unknown): string => (typeof v === 'string' ? v : v ? String(v) : '');

export const meta: ApiMeta = {
  addressFields: [
    { key: 'device', label: 'Device', type: 'text', placeholder: 'GA-LINE', hint: 'Sparkplug device_id; its UNS path is settings.devices[<device>].unsPath' },
    { key: 'metric', label: 'Metric', type: 'text', placeholder: 'Station1/VIN', hint: 'Sparkplug metric name / UNS topic below the device; / makes folders' },
    { key: 'onChange', label: 'Also publish on change', type: 'bool', hint: 'Publish at once when the value changes, not only every interval' },
    { key: 'plantControl', label: 'Scenario control (instead of device)', type: 'select', options: [...PLANT_CONTROLS], mono: true, hint: 'Leave empty for a published metric' }
  ],
  identityFields: [
    { key: 'vendor', label: 'Hardware make (NBIRTH)', type: 'text' },
    { key: 'model', label: 'Hardware model (NBIRTH)', type: 'text' },
    { key: 'softwareVersion', label: 'Software version (NBIRTH)', type: 'text', mono: true }
  ],
  settingsFields: [
    { key: 'brokerUrl', label: 'Broker URL', type: 'text', mono: true, hint: 'Empty = BROKER_URL (' + BROKER + ')' },
    { key: 'username', label: 'Username', type: 'text' },
    { key: 'password', label: 'Password', type: 'text', hint: 'Test credentials only; saved in the config' },
    { key: 'mqttVersion', label: 'MQTT version', type: 'select', options: [{ value: 4, label: '3.1.1' }, { value: 5, label: '5.0' }] },
    { key: 'publishIntervalMs', label: 'Publish interval (ms)', type: 'number', hint: 'Every metric is published this often (default 5000); onChange metrics also on change' },
    { key: 'publishMode', label: 'Publish', type: 'select', options: [{ value: 'all', label: 'All metrics every interval' }, { value: 'changed', label: 'Only changed (report by exception)' }] },
    { key: 'groupId', label: 'Sparkplug group_id', type: 'text', mono: true, hint: 'ACME-Spartanburg' },
    { key: 'aliases', label: 'Sparkplug metric aliases', type: 'bool' },
    { key: 'primaryHostId', label: 'Primary host id', type: 'text', mono: true, hint: 'Wait for spBv1.0/STATE/<id> online before births; empty = off' },
    { key: 'unsPrefix', label: 'UNS topic prefix', type: 'text', mono: true, hint: 'Two segments: acme/spartanburg' },
    { key: 'unsEnvelope', label: 'UNS payload', type: 'select', options: ENVELOPES },
    { key: 'unsTimestamp', label: 'UNS timestamp', type: 'select', options: [{ value: 'ms', label: 'epoch ms' }, { value: 'iso', label: 'ISO 8601' }] },
    { key: 'reconnectDelayMs', label: 'Reconnect delay (ms)', type: 'number', hint: 'First retry; doubles per failed attempt (with jitter) up to reconnectMaxDelayMs (60 s)' }
  ],
  endpoints: (sim: Simulator) => {
    const s = sim.cfg.settings || {};
    return [
      { label: 'Broker', url: str(s['brokerUrl']) || BROKER },
      { label: 'Broker (host)', url: 'mqtt://localhost:1885' },
      { label: 'UNS', url: `${str(s['unsPrefix']) || 'acme/spartanburg'}/#` },
      { label: 'Sparkplug', url: `spBv1.0/${str(s['groupId']) || 'ACME-Spartanburg'}/#` }
    ];
  },
  notes: 'A publisher, not a server: subscribe to the broker above. The plant model (cycle times, buffers, MTBFs, shifts) is under settings.plant in the JSON editor; GA takt, press speed override and weld current setpoints are writable tags (UNS <topic>/cmd or Sparkplug DCMD).'
};

export type MainOverrides = Partial<StartSimOptions> & { brokerUrl?: string };
export type MainContext = SimContext & { plant: PlantRuntime; server: AutoFactory };

export async function main(overrides: MainOverrides = {}): Promise<MainContext> {
  const ctx = await startSim({
    app: { id: 'mqtt-auto-plant', title: 'MQTT automotive plant simulator', protocol: 'MQTT', version: pkg.version },
    appDir: new URL('..', import.meta.url),
    defaultPreset: 'acme-spartanburg',
    validateAddress,
    validateSettings,
    meta,
    ...overrides
  });
  const plant = new PlantRuntime(ctx.sim).start();
  /* the Sparkplug bdSeq store sits next to the config file, outside the settings (as in mqtt-factory) */
  const env = overrides.env || process.env;
  const bdSeqFile = env['BDSEQ_FILE'] || path.join(path.dirname(ctx.store.file), 'bdseq.json');
  const server = await startServer(ctx.sim, { brokerUrl: overrides.brokerUrl || BROKER, bdSeqFile });
  const shutdown = ctx.shutdown;
  return { ...ctx, plant, server, shutdown: async () => { plant.stop(); await server.stop(); await shutdown(); } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(ctx => {
    for (const s of ['SIGINT', 'SIGTERM'] as const) { process.prependListener(s, () => { ctx.plant.stop(); ctx.server.stop().catch(() => {}); }); }
  }).catch((e: unknown) => { console.error(e); process.exit(1); });
}
