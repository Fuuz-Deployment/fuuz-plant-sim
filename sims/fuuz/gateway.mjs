/*
 * gateway.mjs: the id of the device gateway the packages bind their devices to.
 *
 * The packages are written for `plant-sim-gateway`. A tenant whose gateway was paired under another id builds them
 * with SIMS_GATEWAY=<id> (for example `SIMS_GATEWAY=bootcamp-gw node build.mjs`): every config.json and course text
 * read through here then names that gateway instead. For packages that are already exported, use
 * retarget-gateway.mjs on the .fuuz file.
 */
import fs from 'node:fs';

export const DEFAULT_GATEWAY = 'plant-sim-gateway';
export const GATEWAY = process.env.SIMS_GATEWAY || DEFAULT_GATEWAY;
if (!/^[A-Za-z0-9_-]+$/.test(GATEWAY)) { throw new Error(`SIMS_GATEWAY ${GATEWAY}: letters, digits, - and _ only`); }

/* text with every `plant-sim-gateway` replaced by GATEWAY */
export const retarget = text => (GATEWAY === DEFAULT_GATEWAY ? text : String(text).split(DEFAULT_GATEWAY).join(GATEWAY));

/* a config.json, retargeted */
export const readConfig = file => JSON.parse(retarget(fs.readFileSync(file, 'utf8')));
