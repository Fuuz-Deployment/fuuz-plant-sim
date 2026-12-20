#!/usr/bin/env node
/*
 * influx-package.mjs: turns the QuestDB version of the historian's Fuuz package (Plant Sim Historian 0.1.0,
 * Fuuz-Deployment/factory-pkg-historian) into the InfluxDB version, without touching anything else in it.
 *
 *   node fuuz/influx-package.mjs --in "Plant Sim Historian@0.1.0.fuuz" --out <dir> --sdk <factory-sim-sdk>/sdk/tools/package-retarget.mjs
 *
 * Changes (and prints) exactly these records of package-data.json, by id:
 *   - every DataFlow of fuuz/flows.mjs: its header description, and in its version the "call" node's transform and
 *     name (the request / try / fail / response nodes, ids and flow versions stay as they are)
 *   - Device simsHistorian: name, description and configuration.headers (no Authorization: the historian's InfluxDB
 *     has no logon). configuration.baseUrl is left to package-retarget.mjs (--map 172.30.0.124:9000=host.docker.internal:9124)
 *   - Module simsHistorian: description
 * and the device's label in definition.json's selections. The manifest and the package version stay: run
 * package-retarget.mjs on the result to move the address and bump the version. Writes <out>/<the input's file name>,
 * a gzipped tar packed the same way (untar / tar of package-retarget.mjs).
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { WORK, transformOf, DEVICE, DEVICE_NAME, DEVICE_DESCRIPTION, MODULE_DESCRIPTION, CALL_NODE_NAME } from './flows.mjs';

/* the changes, on the parsed package-data.json and definition.json; returns a list of what changed */
export function influxify(data, definition) {
  const changed = [];
  const flows = new Map(data.dataFlows.map(f => [f.header.id, f]));
  for (const id of Object.keys(WORK)) {
    const f = flows.get(id);
    if (!f) { throw new Error(`package has no DataFlow ${id}`); }
    const call = f.version?.flow?.nodes?.find(n => n.id === 'call');
    if (!call || call.type !== 'transform') { throw new Error(`DataFlow ${id}: no transform node "call"`); }
    f.header.description = WORK[id].text;
    call.data.transform = transformOf(id);
    call.name = CALL_NODE_NAME;
    changed.push(`DataFlow ${id} (version ${f.version.id}): header.description; node "call": name, data.transform`);
  }
  const models = name => data.data.filter(d => d.modelName === name).flatMap(d => d.payload);
  const dev = models('Device').find(d => d.id === DEVICE);
  if (!dev) { throw new Error(`package has no Device ${DEVICE}`); }
  dev.name = DEVICE_NAME;
  dev.description = DEVICE_DESCRIPTION;
  dev.configuration = { ...dev.configuration, headers: { Accept: 'application/json' } };
  changed.push(`Device ${DEVICE}: name, description, configuration.headers (Authorization removed)`);
  const mod = models('Module').find(m => m.id === DEVICE);
  if (mod) { mod.description = MODULE_DESCRIPTION; changed.push(`Module ${mod.id}: description`); }
  for (const s of definition.packageDefinitionSelections || []) {
    for (const x of s.selected || []) { if (s.modelName === 'Device' && x.id === DEVICE) { x.label = DEVICE_NAME; changed.push(`definition.json: Device selection label`); } }
  }
  return changed;
}

function arg(argv, name) { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; }

export async function main(argv = process.argv.slice(2)) {
  const inFile = arg(argv, 'in'), out = arg(argv, 'out'), sdk = arg(argv, 'sdk');
  if (!inFile || !out || !sdk) { throw new Error('usage: influx-package.mjs --in <package.fuuz> --out <dir> --sdk <path of package-retarget.mjs>'); }
  const { untar, tar } = await import(pathToFileURL(path.resolve(sdk)).href);
  const files = untar(zlib.gunzipSync(fs.readFileSync(inFile)));
  const get = name => { const f = files.find(x => x.name === name); if (!f) { throw new Error(`${inFile}: no ${name}`); } return f; };
  const dataF = get('package-data.json'), defF = get('definition.json');
  const data = JSON.parse(dataF.data.toString('utf8')), definition = JSON.parse(defF.data.toString('utf8'));
  const changed = influxify(data, definition);
  dataF.data = Buffer.from(JSON.stringify(data, null, 2), 'utf8');
  defF.data = Buffer.from(JSON.stringify(definition, null, 2), 'utf8');
  fs.mkdirSync(out, { recursive: true });
  const dest = path.join(out, path.basename(inFile));
  fs.writeFileSync(dest, zlib.gzipSync(tar(files)));
  for (const c of changed) { console.log(`changed: ${c}`); }
  console.log(`wrote ${dest}`);
  return { dest, changed };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch(e => { console.error(`influx-package: ${e.message}`); process.exit(1); });
}
