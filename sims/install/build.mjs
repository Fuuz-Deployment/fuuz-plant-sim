#!/usr/bin/env node
/*
 * build.mjs: the suite's release assets, in dist/ (attached to a GitHub release of the public repo,
 * Fuuz-Deployment/factory-simulation-suite). The release workflow (.github/workflows/sims-installer-release.yml) runs this
 * first; build-sims.mjs then adds every simulator (sim-<id>-<version>.tar.gz and the listing sims.json), the workflow
 * adds the fuuz-sim app (Fuuz Kōjō) for each OS, and `build.mjs --sums` writes SHA256SUMS over all of it.
 *
 *   gateway.compose.yml                           the shared Fuuz device gateway stack (gateway/install), in Docker
 *   broker.compose.yml                            the shared plant-floor MQTT broker (broker/install), in Docker
 *   kojo.compose.yml                              all of it in Docker: Fuuz Kōjō, the gateway and the broker (kojo-compose.mjs)
 *   README.md, fuuz.marketplace.json              the public repo's front page and its Fuuz Marketplace manifest
 *                                                 (install/marketplace; the release workflow commits them there)
 *   SHA256SUMS                                    every file above, for `sha256sum -c` / `shasum -a 256 -c`
 *   SHA256SUMS.sig                                Fuuz's signature over it (sign-listing.mjs, in the release workflow)
 *
 *   node install/build.mjs --sums     only SHA256SUMS, again, over every file now in dist/ (after the simulators and apps)
 *   node install/build.mjs            (from sims/)
 *   node install/build.mjs --list     the simulator ids (sources.json), as JSON
 *   node install/build.mjs --images   the images the release builds, as JSON [{ name, dockerfile, app }] (paths from sims/; app: it holds
 *                                    the Linux fuuz-sim executables, put in sims/ first)
 *
 * Where it is published:
 *   SIMS_RELEASE_REPO     owner/name of the public repo                       (default Fuuz-Deployment/factory-simulation-suite)
 *   SIMS_IMAGE_REGISTRY   where the gateway console and Kōjō images are, e.g. ghcr.io/fuuz-deployment  (default: the gateway compose's)
 *   SIMS_IMAGE_TAG        the image tag the compose files pin, e.g. 1.0.0  (default: the gateway compose's)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appPackage, packageProblems } from './fuuz-packages.mjs';
import { kojoCompose } from './kojo-compose.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, 'dist');

/* The simulators (sources.json: id -> title, short) are checked here and listed in the suite's README; build-sims.mjs
   builds each one from apps/<id> into this same release. */
const sources = JSON.parse(fs.readFileSync(path.join(here, '..', 'sources.json'), 'utf8')).sims;
const sims = Object.entries(sources).map(([id, s]) => ({ id, ...s })).sort((a, b) => a.id.localeCompare(b.id));
for (const s of sims) {
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(s.id)) { throw new Error(`sources.json ${s.id}: the id is lowercase letters, digits and -`); }
  if (s.repo !== undefined || s.tag !== undefined) { throw new Error(`sources.json ${s.id}: no repo or tag (the simulators are released with the suite, from apps/<id>)`); }
  if (typeof s.title !== 'string' || !s.title || /[|'"\\$`]/.test(s.title) || !/^[A-Za-z0-9]+$/.test(s.short || '')) { throw new Error(`sources.json ${s.id}: title (no | ' " \\ $ or \`) and short (letters and digits)`); }
}
for (const k of ['short']) {
  const list = sims.map(s => s[k]), dup = list.filter((x, i) => list.indexOf(x) !== i);
  if (dup.length) { throw new Error(`sources.json: two simulators share ${k} ${[...new Set(dup)].join(', ')}`); }
}
if (process.argv.includes('--list')) { console.log(JSON.stringify(sims.map(s => s.id))); process.exit(0); }
if (process.argv.includes('--images')) {
  console.log(JSON.stringify([{ name: 'gateway-console', dockerfile: 'gateway/console/Dockerfile' }, { name: 'kojo', dockerfile: 'kojo/Dockerfile', app: true }]));
  process.exit(0);
}

/* SHA256SUMS: every file of the release but itself and its signature, in the format `sha256sum -c` and `shasum -a 256 -c` read */
const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(path.join(out, file))).digest('hex');
const writeSums = () => fs.writeFileSync(path.join(out, 'SHA256SUMS'), fs.readdirSync(out).filter(n => !/^SHA256SUMS(\.sig)?$/.test(n) && fs.statSync(path.join(out, n)).isFile()).sort().map(n => `${sha256(n)}  ${n}`).join('\n') + '\n');
if (process.argv.includes('--sums')) {
  if (!fs.existsSync(path.join(out, 'README.md'))) { throw new Error(`${out}: run node install/build.mjs first`); }
  writeSums();
  console.log(`SHA256SUMS: ${fs.readdirSync(out).filter(n => n !== 'SHA256SUMS').length} files`);
  process.exit(0);
}

const repo = process.env.SIMS_RELEASE_REPO || 'Fuuz-Deployment/factory-simulation-suite';
const RELEASE_URL = /https:\/\/github\.com\/Fuuz-Deployment\/factory-simulation-suite\/releases\/latest\/download/g;
const baseUrl = `https://github.com/${repo}/releases/latest/download`;

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
/* bundles.json: the bundles the fuuz-sim setup wizard offers (each simulator's sim.json names its own); the README lists them */
const bundles = JSON.parse(fs.readFileSync(path.join(here, 'bundles.json'), 'utf8')).bundles;
for (const b of bundles) {
  if (!/^[a-z0-9-]+$/.test(b.id) || ['all', 'gateway', 'broker'].includes(b.id) || sims.some(s => s.id === b.id)) { throw new Error(`bundles.json: bundle id ${b.id} clashes or is not lowercase letters, digits and -`); }
}
/* the public repo's README and Fuuz Marketplace manifest (the release workflow commits them to its default branch) */
const market = path.join(here, 'marketplace');
const manifest = JSON.parse(fs.readFileSync(path.join(market, 'fuuz.marketplace.json'), 'utf8'));
if (manifest.schemaVersion !== 1 || !/^[a-z0-9-]{2,60}$/.test(manifest.id) || !manifest.hosting?.edge?.supported) { throw new Error('install/marketplace/fuuz.marketplace.json: schemaVersion 1, an id, and edge hosting'); }
const readme = fs.readFileSync(path.join(market, 'README.md'), 'utf8');
for (const s of sims) { if (!readme.includes(`\`${s.id}\``)) { throw new Error(`install/marketplace/README.md: ${s.id} is not in the simulator table`); } }
for (const b of bundles) { if (!readme.includes(`\`${b.id}\``)) { throw new Error(`install/marketplace/README.md: bundle ${b.id} is not in the bundle table`); } }
fs.writeFileSync(path.join(out, 'README.md'), readme.replace(RELEASE_URL, baseUrl).split('https://github.com/Fuuz-Deployment/factory-simulation-suite/').join(`https://github.com/${repo}/`));
/* package.from names the simulator whose Fuuz package (apps/<from>/<package>@<version>.fuuz, the version its
   sim.json names) the listing's checks read: the marketplace finds only a .fuuz committed to the repo (package.path), so
   the release workflow commits apps/<from>/<package.path> next to the manifest, under the same name */
{ const problems = packageProblems(); if (problems.length) { throw new Error(`Fuuz packages (one per app, apps/<id>/<package>@<version>.fuuz):\n  ${problems.join('\n  ')}`); } }
if (manifest.package?.from) {
  const entry = appPackage(manifest.package.from);
  if (!entry || !fs.existsSync(entry.file)) { throw new Error(`install/marketplace/fuuz.marketplace.json: package.from ${manifest.package.from} has no Fuuz package in apps/${manifest.package.from}`); }
  manifest.package = { path: entry.name };
}
fs.writeFileSync(path.join(out, 'fuuz.marketplace.json'), JSON.stringify(manifest, null, 2) + '\n');
/* the shared gateway stack: its console image follows SIMS_IMAGE_REGISTRY and SIMS_IMAGE_TAG */
const CONSOLE = /(\$\{CONSOLE_IMAGE:-)([\w.-]+(?:\/[\w.-]+)*)\/plant-sim-gateway-console:([\w.-]+)\}/;
let gw = fs.readFileSync(path.join(here, '..', 'gateway', 'install', 'docker-compose.yml'), 'utf8');
const ci = gw.match(CONSOLE);
if (!ci) { throw new Error('gateway compose: the console image must be ${CONSOLE_IMAGE:-<registry>/plant-sim-gateway-console:<tag>}'); }
if (/device-gateway-server:(?!latest\})/.test(gw)) { throw new Error('gateway compose: the Fuuz gateway image must stay :latest (never pin a gateway version)'); }
const registry = process.env.SIMS_IMAGE_REGISTRY || ci[2], tag = process.env.SIMS_IMAGE_TAG || ci[3];
gw = gw.replace(CONSOLE, `$1${registry}/plant-sim-gateway-console:${tag}}`);
fs.writeFileSync(path.join(out, 'gateway.compose.yml'), gw);
/* the shared MQTT broker, for the simulators with Needs = 'broker' */
fs.copyFileSync(path.join(here, '..', 'broker', 'install', 'docker-compose.yml'), path.join(out, 'broker.compose.yml'));
fs.writeFileSync(path.join(out, 'kojo.compose.yml'), kojoCompose({ gateway: gw.replaceAll('\r\n', '\n'), image: `${registry}/plant-sim-kojo`, tag }));
writeSums();
console.log(`dist (${baseUrl}): ${fs.readdirSync(out).join(', ')}`);
