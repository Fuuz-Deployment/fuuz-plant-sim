/*
 * fuuz-packages.mjs: where each simulator's Fuuz package lives. One place: sims/apps/<id>/<package>@<version>.fuuz,
 * the package and version its install/sim.json names (fuuz.package, fuuz.packageVersion). There is no second copy
 * (install/packages was retired on 2026-12-20): the release, the marketplace listings, the fuuz-sim app (from the
 * release package.json's repository.directory) and the tests all read the app folder's file.
 *
 * The .fuuz files are exports from Fuuz (Package Builder, Download as .fuuz File); no script in this repo builds them.
 * A new package version replaces the old file in its app folder (git mv) and bumps fuuz.packageVersion in sim.json.
 *
 *   appPackages()        [{ id, package, version, name, file }] for every app whose sim.json names a package
 *   packageProblems()    what is wrong: a missing file, a second .fuuz in an app folder, a .fuuz whose version or name
 *                        is not the one sim.json names, a .fuuz outside apps/<id>/ (install/packages coming back)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SIMS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APPS = path.join(SIMS, 'apps');

/* every app folder with an install/sim.json, the template left out */
function apps() {
  return fs.readdirSync(APPS, { withFileTypes: true })
    .filter(d => d.isDirectory() && !d.name.startsWith('_') && fs.existsSync(path.join(APPS, d.name, 'install', 'sim.json')))
    .map(d => d.name).sort();
}
const simJson = id => JSON.parse(fs.readFileSync(path.join(APPS, id, 'install', 'sim.json'), 'utf8'));

export function appPackages() {
  const out = [];
  for (const id of apps()) {
    const f = simJson(id).fuuz;
    if (!f?.package) { continue; }
    const name = `${f.package}@${f.packageVersion}.fuuz`;
    out.push({ id, package: f.package, version: f.packageVersion, name, file: path.join(APPS, id, name) });
  }
  return out;
}

/* the app's package, or null when its sim.json names none */
export function appPackage(id) { return appPackages().find(p => p.id === id) || null; }

export function packageProblems() {
  const problems = [];
  const byId = new Map(appPackages().map(p => [p.id, p]));
  for (const id of apps()) {
    const p = byId.get(id);
    const here = fs.readdirSync(path.join(APPS, id)).filter(f => f.endsWith('.fuuz'));
    if (!p) {
      for (const f of here) { problems.push(`apps/${id}/${f}: sim.json names no Fuuz package (fuuz.package)`); }
      continue;
    }
    if (!/^\d+\.\d+\.\d+$/.test(p.version || '')) { problems.push(`apps/${id}/install/sim.json: fuuz.packageVersion ${p.version} is not x.y.z`); }
    if (!here.includes(p.name)) { problems.push(`apps/${id}: no "${p.name}" (the package and version sim.json names)`); }
    for (const f of here.filter(f => f !== p.name)) { problems.push(`apps/${id}/${f}: a second package file; sim.json names "${p.name}" (one .fuuz per app: git rm the old one)`); }
  }
  /* a .fuuz anywhere else in sims/: only apps/<id>/<file>.fuuz is a home (install/listings and dist are generated and
     git-ignored; hidden folders and node_modules are not ours) */
  const skip = new Set(['node_modules', 'listings', 'dist']);
  const walk = (dir, depth) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skip.has(e.name) || e.name.startsWith('.')) { continue; }
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (depth < 8) { walk(full, depth + 1); } continue; }
      const rel = path.relative(SIMS, full).split(path.sep).join('/');
      if (e.name.endsWith('.fuuz') && !/^apps\/[^/]+\/[^/]+\.fuuz$/.test(rel)) { problems.push(`${rel}: a Fuuz package outside apps/<id>/ (each package has one home, its app folder)`); }
    }
  };
  walk(SIMS, 0);
  return problems;
}
