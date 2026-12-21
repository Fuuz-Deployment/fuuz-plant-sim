#!/usr/bin/env node
/*
 * Prints the README's point-map tables from presets/acme-columbus-b1.json (markdown on stdout).
 *   node scripts/point-map.mjs > /tmp/points.md      then paste between the README's "## Point map" markers.
 * Repeated equipment (AHU-2, zones Z102..Z204, lights LT102..LTEXT) is shown once with its stride.
 */
import fs from 'node:fs';

const p = JSON.parse(fs.readFileSync(new URL('../presets/acme-columbus-b1.json', import.meta.url), 'utf8'));
const type = t => (t.dataType === 'string' ? `string[${t.address.length}]` : t.dataType);
const zone = t => /^Z\d{3}_/.test(t.id);
const lt = t => /^LT(\d{3}|EXT)_/.test(t.id);
const isIR = (t, lo, hi) => t.address.table === 'input' && t.address.address >= lo && t.address.address < hi;
const groups = [
  ['Building and weather (input registers 0-45)', t => isIR(t, 0, 100)],
  ['Air handlers: AHU-1 at input register 100, AHU-2 at 150 (base + offset)', t => isIR(t, 100, 150)],
  ['Zones and VAV boxes: input register 200 + 20·i (i = 0 Z101, 1 Z102, 2 Z103, 3 Z104, 4 Z201, 5 Z202, 6 Z203, 7 Z204)', t => isIR(t, 200, 220)],
  ['Central plant (input registers 400-459)', t => isIR(t, 400, 500)],
  ['Lighting: input register 500 + 4·k (k = 0..7 as the zones, 8 LTEXT)', t => isIR(t, 500, 504)],
  ['Metering (input registers 600-635)', t => isIR(t, 600, 700)],
  ['Setpoints and schedule (holding registers, writable)', t => t.address.table === 'holding' && !(zone(t) && t.address.address > 0)],
  ['Status (discrete inputs)', t => t.address.table === 'discrete' && !(zone(t) && t.address.address > 20) && !(lt(t) && t.address.address > 30)],
  ['Commands and overrides (coils, writable)', t => t.address.table === 'coil' && !(zone(t) && t.address.address > 10) && !(lt(t) && t.address.address > 20)]
];

let out = '';
for (const [h, f] of groups) {
  out += `\n### ${h}\n\n| Address | Point | Type | Unit | OPC UA path | Notes |\n|---|---|---|---|---|---|\n`;
  for (const t of p.tags.filter(f)) {
    let id = t.id, addr = String(t.address.address), path = t.address.path;
    const a = t.address.address;
    if (isIR(t, 100, 150)) { id = id.replace('AHU1_', 'AHU<n>_'); addr = '+' + (a - 100); path = path.replace('AHU-1', 'AHU-<n>'); }
    else if (zone(t)) {
      id = id.replace('Z101_', 'Z<n>_'); path = path.replace('Z101-OfficeNorth', '<zone>');
      addr = t.address.table === 'input' ? '+' + (a - 200) : { holding: '2·i', discrete: '20 + i', coil: '10 + i' }[t.address.table];
    } else if (lt(t)) {
      id = id.replace('LT101_', 'LT<n>_'); path = path.replace('LT101-OfficeNorth', '<light>');
      addr = t.address.table === 'input' ? '+' + (a - 500) : { discrete: '30 + k', coil: '20 + k' }[t.address.table];
    }
    const notes = [t.description || '', t.writable && t.range ? `range ${t.range.min}..${t.range.max}` : '', t.writable ? `default ${t.generator?.value}` : '']
      .filter(Boolean).join('; ').replace(/\|/g, '/');
    out += `| ${addr} | \`${id}\` | ${type(t)} | ${t.unit || ''} | ${path} | ${notes} |\n`;
  }
}
process.stdout.write(out);
