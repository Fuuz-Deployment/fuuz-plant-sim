#!/usr/bin/env node
/* Every simulator package installs the same shared flows (module simsShared: simsDeviceDashboard, simsNativeSeed,
 * simsIngestHealth). Fuuz refuses a package whose flow version is older than one the tenant already deployed, and stops
 * that package before its devices and dashboard go in. So one package built with an older copy of a shared flow breaks
 * every package installed after it (MESDeveloperSandbox, 2026-12-20).
 *
 * This check reads each simulator's package, sims/apps/<id>/<package>@<version>.fuuz (the one its install/sim.json
 * names: install/fuuz-packages.mjs), and fails
 *   - unless every package that carries a shared flow carries the same version number of it, with the same content;
 *   - unless each app with a package has exactly that one .fuuz, at the version sim.json names, and no .fuuz lives
 *     outside apps/<id>/ (so a stale second copy, like the retired install/packages, can't come back).
 *
 *   node install/check-shared-flows.mjs [dir]     dir: check every <package>@<version>.fuuz in that folder instead
 *                                                 (the newest of each), e.g. a folder of fresh exports
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { appPackages, packageProblems } from './fuuz-packages.mjs';

const SHARED = ['simsDeviceDashboard', 'simsNativeSeed', 'simsIngestHealth'];

/* package-data.json from a .fuuz (a gzipped tar) */
function packageData(file) {
  const tar = zlib.gunzipSync(fs.readFileSync(file));
  for (let o = 0; o + 512 <= tar.length;) {
    const name = tar.toString('utf8', o, o + 100).replace(/\0.*$/s, '');
    const size = parseInt(tar.toString('utf8', o + 124, o + 136).replace(/\0.*$/s, '').trim() || '0', 8);
    if (!name) { break; }
    if (name.replace(/^\.\//, '') === 'package-data.json') { return JSON.parse(tar.toString('utf8', o + 512, o + 512 + size)); }
    o += 512 + Math.ceil(size / 512) * 512;
  }
  throw new Error(`${file}: no package-data.json`);
}

const semver = v => v.split('.').map(Number);
const newer = (a, b) => { const x = semver(a), y = semver(b); for (let i = 0; i < 3; i++) { if (x[i] !== y[i]) { return x[i] > y[i]; } } return false; };

let bad = 0;
const latest = new Map();
if (process.argv[2]) {
  const dir = path.resolve(process.argv[2]);
  for (const f of fs.readdirSync(dir)) {
    const m = f.match(/^(.+)@(\d+\.\d+\.\d+)\.fuuz$/);
    if (m && (!latest.has(m[1]) || newer(m[2], latest.get(m[1]).version))) { latest.set(m[1], { file: path.join(dir, f), version: m[2] }); }
  }
} else {
  for (const problem of packageProblems()) { bad++; console.error(problem); }
  for (const p of appPackages()) { if (fs.existsSync(p.file)) { latest.set(p.package, { file: p.file, version: p.version }); } }
  if (!bad) { console.log(`one package per app: ${latest.size} apps/<id>/<package>@<version>.fuuz, each at its sim.json version`); }
}

/* the flow's content without the fields that change with its version: its version number and version id */
const content = f => JSON.stringify({ ...f, version: { ...f.version, id: undefined, number: undefined, flow: f.version?.flow && { ...f.version.flow, id: undefined, version: undefined } } });

const seen = {};
for (const [name, { file, version }] of [...latest].sort()) {
  for (const f of packageData(file).dataFlows || []) {
    if (!SHARED.includes(f.header?.id)) { continue; }
    (seen[f.header.id] ||= []).push({ pkg: `${name}@${version}`, number: f.version.number, content: content(f) });
  }
}

for (const id of SHARED) {
  const rows = seen[id] || [];
  const numbers = [...new Set(rows.map(r => r.number))];
  const contents = [...new Set(rows.map(r => r.content))];
  if (numbers.length > 1) {
    bad++;
    console.error(`${id}: ${numbers.length} versions across the packages; every package must carry the same one`);
    for (const n of numbers) { console.error(`  ${n}: ${rows.filter(r => r.number === n).map(r => r.pkg).join(', ')}`); }
  } else if (contents.length > 1) {
    bad++;
    console.error(`${id} ${numbers[0]}: the same version number with different content; bump the version in every package`);
  } else if (rows.length) {
    console.log(`${id} ${numbers[0]} in ${rows.length} packages`);
  }
}
if (bad) { process.exit(1); }
