/*
 * Industrial weigh scale simulator (MT-SICS compatible): a 60 kg platform scale on a weigh terminal, with MT-SICS,
 * a continuous weight output and a shared-data server on TCP, a REST API, target / tolerance checking with an
 * "in tolerance, produce" latch, and a fill sequence. See src/scale.ts (the scale), src/sics.ts, src/continuous.ts,
 * src/shared-data.ts (the protocols), src/server/index.ts (the ports) and src/routes.ts (REST).
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { startSim } from '@fuuz-sims/sdk';
import type { SimContext, StartSimOptions, Tag } from '@fuuz-sims/sdk';
import { createScale, SETTINGS_DEFAULTS as D, STEP_MS } from './scale.ts';
import type { Scale, ScaleSettings } from './scale.ts';
import { startServer } from './server/index.ts';
import type { Ports, ScaleServer } from './server/index.ts';
import { scaleRoutes } from './routes.ts';
import { addressErrors, decodeEnv, normalizeSettings, settingsErrors } from './schemas.ts';
import { UNITS } from './units.ts';

const pkg: { version: string } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const ENV = decodeEnv(process.env);

export const meta = {
  addressFields: [
    { key: 'sdf', label: 'Shared-data field', type: 'text', mono: true, placeholder: 'wt0101', hint: 'The shared-data field the tag mirrors (wt0101 gross, wt0102 net, st0102 latched …)' }
  ],
  identityFields: [
    { key: 'vendor', label: 'Vendor', type: 'text' },
    { key: 'model', label: 'Model (I2)', type: 'text', mono: true },
    { key: 'serial', label: 'Serial number (I4)', type: 'text', mono: true },
    { key: 'firmware', label: 'Software (I3)', type: 'text', mono: true }
  ],
  settingsFields: [
    { key: 'capacityKg', label: 'Capacity (kg)', type: 'number', hint: `Default ${D.capacityKg}` },
    { key: 'incrementKg', label: 'Increment d (kg)', type: 'number', hint: `Display increment. Default ${D.incrementKg}` },
    { key: 'unit', label: 'Display unit', type: 'select', options: [...UNITS], hint: 'Shown, in the continuous output, SU / SIU and the shared data' },
    { key: 'hostUnit', label: 'Host unit (MT-SICS)', type: 'select', options: [...UNITS], hint: 'S, SI, SIR, T, TA answer in it (M21 0)' },
    { key: 'customName', label: 'Custom unit name', type: 'text', hint: `Default ${D.customName}` },
    { key: 'customMode', label: 'Custom unit', type: 'select', options: ['pieces', 'factor'], hint: 'pieces: weight ÷ piece weight; factor: weight × factor' },
    { key: 'customPieceWeightKg', label: 'Piece weight (kg)', type: 'number', hint: `Default ${D.customPieceWeightKg}` },
    { key: 'customFactor', label: 'Custom factor (per kg)', type: 'number', hint: `Default ${D.customFactor}` },
    { key: 'targetKg', label: 'Target (kg, net)', type: 'number', hint: `sp0105. Default ${D.targetKg}` },
    { key: 'fineFeedKg', label: 'Fine feed (kg)', type: 'number', hint: `sp0110: fine feed starts this far before the target. Default ${D.fineFeedKg}` },
    { key: 'spillKg', label: 'Spill (kg)', type: 'number', hint: `sp0109: feeding stops this far before the target. Default ${D.spillKg}` },
    { key: 'tolPlus', label: 'Tolerance +', type: 'number', hint: `sp0111 (kg, or % in percent mode). Default ${D.tolPlus}` },
    { key: 'tolMinus', label: 'Tolerance -', type: 'number', hint: `sp0112. Default ${D.tolMinus}` },
    { key: 'tolMode', label: 'Tolerance mode', type: 'select', options: ['weight', 'percent'], hint: 'sp0113' },
    { key: 'latchMode', label: 'Latch until reset', type: 'bool', hint: 'sp0106: off = the output follows in tolerance' },
    { key: 'motionBandD', label: 'Motion band (d)', type: 'number', hint: `ce0126. Default ${D.motionBandD}` },
    { key: 'motionPeriodS', label: 'Motion period (s)', type: 'number', hint: `ce0127. Default ${D.motionPeriodS}` },
    { key: 'settleTimeS', label: 'Settle time (s)', type: 'number', hint: `How long the platform swings after a load change. Default ${D.settleTimeS}` },
    { key: 'zeroRangePct', label: 'Zero range (% of capacity)', type: 'number', hint: `Default ${D.zeroRangePct}` },
    { key: 'powerUpZero', label: 'Power-up zero', type: 'bool', hint: 'Capture zero after a power cycle (until then: zero not captured)' },
    { key: 'noiseD', label: 'Noise (d)', type: 'number', hint: `Default ${D.noiseD}` },
    { key: 'fastRateKgS', label: 'Fast feed (kg/s)', type: 'number', hint: `Default ${D.fastRateKgS}` },
    { key: 'fineRateKgS', label: 'Fine feed (kg/s)', type: 'number', hint: `Default ${D.fineRateKgS}` },
    { key: 'containerKg', label: 'Container (kg)', type: 'number', hint: `Placed and tared at the start of each fill. Default ${D.containerKg}` },
    { key: 'holdS', label: 'Hold after a fill (s)', type: 'number', hint: `Default ${D.holdS}` },
    { key: 'continuousHz', label: 'Continuous output (Hz)', type: 'number', hint: `Default ${D.continuousHz}` },
    { key: 'continuousChecksum', label: 'Continuous checksum', type: 'bool', hint: 'Append the checksum byte' },
    { key: 'sirHz', label: 'SIR rate (Hz)', type: 'number', hint: `Default ${D.sirHz}` },
    { key: 'sharedUser', label: 'Shared-data user', type: 'text', hint: 'Empty: no login' },
    { key: 'sharedPass', label: 'Shared-data password', type: 'text' }
  ],
  endpoints: () => [
    { label: 'MT-SICS', url: `tcp://${ENV.advertiseHost}:${ENV.sicsPort}` },
    { label: 'Continuous output', url: `tcp://${ENV.advertiseHost}:${ENV.continuousPort}` },
    { label: 'Shared data', url: `tcp://${ENV.advertiseHost}:${ENV.sharedDataPort}` }
  ],
  notes: 'MT-SICS on TCP (S, SI, SIR, Z, ZI, T, TI, TA, TAC, D, DY, M21, SU, SIU, I0-I4, @), a continuous weight output stream, and a shared-data server (read / write / callback of wt*, sp*, st*, ce* fields). REST: /api/scale (status), /api/scale/load, /tare, /zero, /fill, PUT /api/scale/settings (writes read back).'
};

export function validateAddress(tag: Tag): string[] { return addressErrors(tag.address); }
export function validateSettings(s: Record<string, unknown>): string[] { return settingsErrors(s); }

/* tags mirrored from the scale, for the Tags page, the Live View and the core's alarms */
const MIRROR: Array<[string, (st: ReturnType<Scale['status']>) => unknown]> = [
  ['Gross', st => st.gross], ['Net', st => st.net], ['Tare', st => st.tare], ['Unit', st => st.unitLabel],
  ['Stable', st => st.stable], ['Overload', st => st.overload], ['Underload', st => st.underload],
  ['Target', st => st.target], ['InTolerance', st => st.inTolerance], ['Produce', st => st.latched],
  ['Feeding', st => st.feeding], ['FastFeed', st => st.fastFeed], ['FillCount', st => st.fillCount], ['Phase', st => st.phase]
];

export type MainOverrides = Partial<StartSimOptions> & { ports?: Partial<Ports>; rng?: () => number };
export type MainContext = SimContext & { scale: Scale; server: ScaleServer };

export async function main(overrides: MainOverrides = {}): Promise<MainContext> {
  let ready: { scale: Scale; ports: Ports; apply(p: Partial<ScaleSettings>): void } | null = null;
  const ctx = await startSim({
    app: { id: 'weigh-scale', title: 'Industrial weigh scale (MT-SICS compatible)', protocol: 'MT-SICS, continuous output, shared data (TCP)', version: pkg.version },
    appDir: new URL('..', import.meta.url),
    defaultPreset: 'platform-scale-60kg',
    validateAddress,
    validateSettings,
    meta,
    routes: route => scaleRoutes(route, () => ready),
    ...overrides
  });
  const { sim } = ctx;
  const settings = (): ScaleSettings => normalizeSettings((sim.cfg.settings || {}) as Record<string, unknown>, D);
  const apply = (patch: Partial<ScaleSettings>) => { sim.setSettings(patch); };
  const random = sim.rng.fork('scale');
  const scale = createScale({ settings, rng: overrides.rng ?? (() => random.next()), irregular: () => sim.irregularity() });
  scale.step(0);

  /* tags and the device state follow the scale */
  const set = (id: string, v: unknown) => { const cur = sim.get(id); if (!cur || cur.value === v) { return; } try { sim.write(id, v, 'device'); } catch { /* the user removed the tag */ } };
  let lastState = '';
  const mirror = () => {
    const st = scale.status();
    for (const [id, f] of MIRROR) { set(id, f(st)); }
    const state = !st.powered ? 'Off' : st.overload ? 'Overload' : st.underload ? 'Underload' : st.feeding || st.phase !== 'idle' ? 'Filling' : st.latched ? 'InTolerance' : 'Ready';
    if (state !== lastState && sim.model.states().includes(state)) { lastState = state; try { sim.setState(state, false); } catch { /* not in the model */ } }
  };
  scale.on(e => { if (sim.log.on && e.type !== 'load') { sim.log.add({ dir: e.type === 'produce' ? 'out' : 'info', summary: `${e.type}: ${e.text}` }); } });
  /* the scale's own time: it stands still while the device is stopped and runs at the device's time factor */
  let last = Date.now(), clock = 0;
  const ticker = setInterval(() => {
    const now = Date.now();
    if (sim.isRunning()) { clock += (now - last) * (Number(sim.cfg.device.timeFactor) || 1); }
    last = now;
    scale.step(clock);
  }, STEP_MS);
  const mirrorer = setInterval(mirror, 200);

  const ident = () => {
    const id = sim.cfg.device.identity || {};
    return { serial: String(id['serial'] || 'WS60-0001'), model: String(id['model'] || 'WS-60'), software: String(id['firmware'] || pkg.version), type: String(id['model'] || 'WS-60') };
  };
  const p = overrides.ports || {};
  const server = await startServer(sim, scale, {
    ports: { sics: p.sics ?? ENV.sicsPort, continuous: p.continuous ?? ENV.continuousPort, sharedData: p.sharedData ?? ENV.sharedDataPort },
    ident, apply
  });
  ready = { scale, get ports() { return server.ports; }, apply };
  const shutdown = ctx.shutdown;
  return { ...ctx, scale, server, shutdown: async () => { clearInterval(ticker); clearInterval(mirrorer); await server.close(); await shutdown(); } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e: unknown) => { console.error(e); process.exit(1); });
}
