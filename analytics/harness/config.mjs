/*
 * config.mjs — the plant config the harness runs with, and the clock.
 *
 * Plant: PLANT_TYPE / PLANT_SIZE, or (when SIM_URL is set and they are not) the sim's active plant
 * (GET /plant). Built with tools/build-config.mjs from contracts/ + profiles/; when the catalogue is
 * not available the pre-generated config/plants/<type>-<size>.json is used. detectors.json is merged in.
 *
 * Clock (sim time — the data's own time base): CLOCK=sim → GET SIM_URL/health simTime; CLOCK=data →
 * the newest signal_raw timestamp; CLOCK=wall → Date.now(). Default: sim when SIM_URL is set, else data.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONF = path.join(HERE, '..', 'config');

export async function activePlant(env = process.env) {
  if (env.PLANT_TYPE) { return { type: env.PLANT_TYPE, size: env.PLANT_SIZE || 'M' }; }
  if (env.SIM_URL) {
    try {
      const r = await fetch(env.SIM_URL.replace(/\/$/, '') + '/plant');
      const p = await r.json();
      if (p && p.type) { return { type: p.type, size: p.size || 'M' }; }
    } catch { /* sim not up yet */ }
  }
  return null;
}

export async function loadPlantConfig({ type, size = 'M' }) {
  const detectors = JSON.parse(fs.readFileSync(path.join(CONF, 'detectors.json'), 'utf8'));
  try {
    const { buildPlantConfig } = await import('../tools/build-config.mjs');
    return buildPlantConfig({ type, size, det: detectors });
  } catch (e) {
    const file = path.join(CONF, 'plants', type + '-' + size + '.json');
    if (!fs.existsSync(file)) { throw new Error('no plant config for ' + type + '/' + size + ' (' + e.message + ')'); }
    return { ...JSON.parse(fs.readFileSync(file, 'utf8')), detectors };
  }
}

export function makeClock({ qdb, env = process.env }) {
  const mode = env.CLOCK || (env.SIM_URL ? 'sim' : 'data');
  if (mode === 'wall') { return async () => Date.now(); }
  if (mode === 'sim') {
    return async () => {
      try {
        const r = await fetch(env.SIM_URL.replace(/\/$/, '') + '/health');
        const j = await r.json();
        const t = Date.parse(j.simTime);
        if (Number.isFinite(t)) { return t; }
      } catch { /* fall through */ }
      return Date.now();
    };
  }
  return async () => {
    const r = await qdb.query({ query: 'SELECT max(ts) ts FROM signal_raw', parameters: [] });
    const t = r[0]?.ts ? Date.parse(r[0].ts) : NaN;
    return Number.isFinite(t) ? t : Date.now();
  };
}
