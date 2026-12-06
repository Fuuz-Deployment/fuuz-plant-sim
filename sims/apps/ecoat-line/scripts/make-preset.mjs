/*
 * Writes presets/ecoat-line.json from the signal list (src/engine/line.mjs): one core tag per published
 * signal, in the original module's order, with its OPC UA path, data type, unit, range and signal type,
 * the line's initial values, a few limit alarms and scenarios. The tests check the preset is up to date.
 *   npm run make-preset -w @plant-sim/ecoat-line
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { SIGNALS, UA_TO_CORE, createLine, CLOCK_EPOCH } from '../src/engine/line.mjs';

const ALARMS = {
  T7_SolidsPct: [{ type: 'lo', limit: 18.5, deadband: 0.1, delayS: 30, severity: 600, code: 'ECOAT-SOLIDS-LO', text: 'E-coat bath solids low (check paint feed / drum)' }],
  T7_pH: [
    { type: 'hi', limit: 6.1, deadband: 0.02, delayS: 30, severity: 500, code: 'ECOAT-PH-HI', text: 'E-coat bath pH high' },
    { type: 'lo', limit: 5.6, deadband: 0.02, delayS: 30, severity: 500, code: 'ECOAT-PH-LO', text: 'E-coat bath pH low' }
  ],
  T3_FreeAcidPoints: [{ type: 'hi', limit: 1.2, deadband: 0.05, delayS: 60, severity: 400, code: 'PHOS-FA-HI', text: 'Phosphate free acid high' }],
  OVEN_BAKE1_Temperature: [{ type: 'lo', limit: 165, deadband: 1, delayS: 120, severity: 700, code: 'OVEN-BAKE1-LO', text: 'Bake zone 1 under temperature (cure at risk)' }],
  OVEN_BAKE2_Temperature: [{ type: 'lo', limit: 165, deadband: 1, delayS: 120, severity: 700, code: 'OVEN-BAKE2-LO', text: 'Bake zone 2 under temperature (cure at risk)' }]
};

export function buildPreset() {
  const line = createLine();
  const init = line.values(0);
  const initial = s => (s.name === 'SimSpeed' ? 1 : s.name === 'ScenarioFilmLow' ? false : s.name === 'SimClock' ? new Date(CLOCK_EPOCH).toISOString() : init.get(s.path));
  const tags = SIGNALS.map(s => {
    const t = {
      id: s.tagId,
      name: s.label + ' ' + s.name,
      description: (s.equipmentCode || 'Simulation control') + ' ' + s.name + ' (' + s.signalType + ')',
      dataType: UA_TO_CORE[s.dataType],
      unit: s.unitText,
      writable: s.writable,
      generator: { type: 'manual', value: initial(s) },
      address: { path: s.path, signalType: s.signalType }
    };
    if (s.min !== null || s.max !== null) { t.range = { min: s.min, max: s.max }; }
    if (ALARMS[s.tagId]) { t.alarms = ALARMS[s.tagId]; }
    return t;
  });
  return {
    title: 'E-coat line (truck frames)',
    description: 'Nine-tank pretreatment and electrocoat dip line with two hoists and a four-zone cure oven. Fourteen frames (F-150, Super Duty, Ranger) released ten minutes apart on the hoist plan of the MES Process Configuration screen, repeated every cycle. OPC UA string node ids ENT-ACME/SITE-DETROIT/AREA-COATING/MOCK-LN-ECOAT/<unit>/<module>/<Signal>, as the MES device ecoatSimOpcua reads them.',
    device: {
      name: 'MOCK-LN-ECOAT',
      description: 'E-coat line OPC UA server (plant sim)',
      identity: {
        productName: 'EcoatPlantSim',
        manufacturerName: 'plant-sims',
        softwareVersion: '0.1.0',
        buildNumber: '0.1.0',
        productUri: 'urn:plant-sims:ecoat-line',
        applicationUri: 'urn:plant-sims:ecoat-line'
      },
      updateMs: 500,
      timeFactor: 1,
      seed: '20261111',
      run: 'run'
    },
    model: { initial: 'Running', states: { Running: {} } },
    groups: [],
    tags,
    alarms: [],
    scenarios: [
      {
        id: 'paint-drum-b',
        name: 'Paint drum B (low film)',
        description: 'A low-solids paint drum goes on the e-coat tank for two simulated hours: bath solids fall about 1.4 points (solids-low alarm) and film build tops out near 17 um instead of 21 um, so frames coated in that window come out under spec.',
        steps: [
          { atS: 0, action: 'write', tag: 'ScenarioFilmLow', value: true },
          { atS: 7200, action: 'write', tag: 'ScenarioFilmLow', value: false }
        ]
      },
      {
        id: 'gateway-comm-loss',
        name: 'Communication loss (5 min)',
        description: 'The OPC UA endpoint stops answering for five minutes: client connections drop and reconnect attempts fail, then it recovers. For store-and-forward and stale-data drills.',
        steps: [{ atS: 0, action: 'fault', fault: { target: 'device', type: 'commLoss', durationS: 300 } }]
      },
      {
        id: 'oven-bake1-sensor-stuck',
        name: 'Bake 1 thermocouple stuck',
        description: 'The bake zone 1 temperature freezes for 30 simulated minutes while the oven keeps running.',
        steps: [{ atS: 0, action: 'fault', fault: { target: 'OVEN_BAKE1_Temperature', type: 'stuck', durationS: 1800 } }]
      }
    ],
    randomFaults: [],
    settings: { security: 'none', allowAnonymous: true, username: '', password: '', alternateHostnames: '' }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = new URL('../presets/ecoat-line.json', import.meta.url);
  const p = buildPreset();
  fs.writeFileSync(file, JSON.stringify(p, null, 2) + '\n');
  console.log(`wrote presets/ecoat-line.json: ${p.tags.length} tags`);
}
