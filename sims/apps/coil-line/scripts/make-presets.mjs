/*
 * make-presets.mjs — writes presets/steel-processing-{S,M,L}.json from the plant catalogue (plant/):
 * the resolved plant's tags as core tags (src/tags.mjs), settings.plant, device identity.
 *
 *   node scripts/make-presets.mjs            (from apps/coil-line; npm run make-presets)
 *
 * Re-run after changing plant/profiles or plant/hierarchy. The app also builds these tags at run
 * time for any plant chosen with POST /plant, so a preset is only the first-boot / reset state.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPlant } from '../src/engine/plant.mjs';
import { coreTagsFor } from '../src/tags.mjs';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = path.join(APP, 'plant');
const SEED = '20261004';

const SIZES = {
  S: 'Roll forming lines RF01 / RF02 (RF01 with the roofing HMI interface), cut-to-length line CTL01, slitter SL01. The plant the Fuuz MES (mesIsa95) is wired to.',
  M: 'Size S plus the blanking press BL01, two air compressors and the main power meter.',
  L: 'Size M plus the dust collector DC-01: every machine of the steel-processing profile.'
};

for (const [size, what] of Object.entries(SIZES)) {
  const { plant } = loadPlant(ROOT, 'steel-processing', size);
  const cfg = {
    title: `Steel service center, size ${size} (plant-sim)`,
    description: `ACME Detroit coil processing (steel-processing ${size}): ${what} ${plant.counts.machines} machines, ${plant.tags.length} OPC UA signals.`,
    device: {
      name: 'plant-sim',
      description: `plant-sim steel-processing ${size}: coil processing lines on OPC UA (opc.tcp://plant-sim:4850/UA/PlantSim)`,
      identity: { manufacturerName: 'plant-sim', softwareVersion: '1.0.0', buildNumber: '1', productUri: 'plant-sim', applicationUri: 'urn:plant-sim' },
      updateMs: 1000,
      timeFactor: 1,
      seed: SEED,
      run: 'run'
    },
    model: { initial: 'Running', states: { Running: {} } },
    settings: { plant: { type: 'steel-processing', size } },
    tags: coreTagsFor(plant)
  };
  const f = path.join(APP, 'presets', `steel-processing-${size}.json`);
  fs.writeFileSync(f, JSON.stringify(cfg, null, 2) + '\n');
  console.log(`${path.relative(APP, f)}: ${cfg.tags.length} tags`);
}
