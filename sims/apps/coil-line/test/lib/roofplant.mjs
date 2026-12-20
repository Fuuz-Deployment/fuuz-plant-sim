/*
 * roofplant.mjs: the real steel-processing plant with RF01 as a roofing line, for the roofing tests and a quick
 * headless check (`node test/lib/roofplant.mjs [hours]`).
 */
import { loadPlant } from '../../src/engine/plant.mjs';
import { Engine } from '../../src/engine/engine.mjs';
import { PLANT_ROOT } from './profile-run.mjs';

export const T0 = Date.UTC(2026, 9, 7, 12, 0, 0);   /* 08:00 Detroit, a weekday */

export function roofEngine({ autoMes = false, mode = 'mesDriven', seed = 7, faultRate = 0, startMs = T0 } = {}) {
  const { plant, profile } = loadPlant(PLANT_ROOT, 'steel-processing', 'M');
  const engine = new Engine(plant, { seed, startMs, profile, faultRate, randomSensorFaults: false, autoMes, modes: { RF01: mode } });
  const rf = engine.machineByCode.get('RF01');
  return { engine, plant, profile, rf };
}

/* value of an RF01 tag by its relative path (e.g. 'Status/PackState') */
export const rv = (engine, rel) => {
  const i = engine.tagIndex.get('ENT-ACME/SITE-DETROIT/AREA-ROLLFORM/LINE-RF/WC-RF01/RF01/' + rel);
  if (i === undefined) { throw new Error('no RF01 tag ' + rel); }
  return engine.val[i];
};

if (import.meta.url === `file://${process.argv[1]}`) {
  const hours = Number(process.argv[2] || 4);
  const { engine, rf } = roofEngine({ autoMes: true });
  const facts = {};
  const nacks = [];
  engine.on('fact', (m, f) => { if (m !== rf) { return; } facts[f.type] = (facts[f.type] || 0) + 1; if (f.type === 'CommandFailed') { nacks.push(f.payload.reasonCode + ' ' + f.payload.message); } });
  const states = {};
  const end = engine.startMs + hours * 3600000;
  while (engine.now < end) { engine.step(); states[rf.stateName + '/' + rf.reason] = (states[rf.stateName + '/' + rf.reason] || 0) + engine.stepMs; }
  console.log(JSON.stringify({ hours, good: rf.goodCount, scrap: rf.scrapCount, facts, nacks: nacks.slice(0, 10), roof: rf.roof.summary() }, null, 1));
  console.log('state minutes:', Object.fromEntries(Object.entries(states).sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, Math.round(v / 60000)])));
  console.log('warnings:', engine.warnings.slice(0, 5));
}
