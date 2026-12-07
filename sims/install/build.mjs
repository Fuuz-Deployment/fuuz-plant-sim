#!/usr/bin/env node
/*
 * build.mjs: the installer release assets, in dist/ (attach them to a GitHub release of the public repo the
 * installers download from). The release workflow (.github/workflows/sims-installer-release.yml) runs this.
 *
 *   install.ps1, install.sh                       the installers (one for every simulator)
 *   <sim>.compose.yml                             each simulator's compose (apps/<sim>/install/docker-compose.yml)
 *   Install-<short>.cmd                           Windows: double-click to install that simulator
 *   Install-AllSimulators.cmd                     Windows: double-click to install every simulator
 *   README.md, fuuz.marketplace.json              the public repo's front page and its Fuuz Marketplace manifest
                                                 (install/marketplace; the release workflow commits them there)
 *   gateway.compose.yml                           the shared gateway stack every simulator joins (gateway/install)
 *   broker.compose.yml                            the shared plant-floor MQTT broker (broker/install)
 *   <package>-<version>.fuuz                      each simulator's Fuuz package, from install/packages (its Connect
 *                                                 page links to it through FUUZ_PACKAGE_URL)
 *
 *   node install/build.mjs            (from sims/)
 *   node install/build.mjs --list     the simulator ids, as JSON
 *   node install/build.mjs --images   the images the release builds, as JSON [{ name, dockerfile }] (paths from sims/)
 *
 * Where it is published, so moving to another account is three settings rather than an edit everywhere:
 *   SIMS_RELEASE_REPO     owner/name of the public repo the installers download from   (default: install.ps1's BaseUrl)
 *   SIMS_IMAGE_REGISTRY   where the simulator images are, e.g. ghcr.io/csfuuz           (default: the app compose's)
 *   SIMS_IMAGE_TAG        the image tag the composes pin, e.g. 0.2.0                    (default: the app compose's)
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const apps = path.join(here, '..', 'apps');
const out = path.join(here, 'dist');

/* the simulator list lives in install.ps1 ($Sims); install.sh ($SIMS) must list the same ids */
const ps = fs.readFileSync(path.join(here, 'install.ps1'), 'utf8');
const sh = fs.readFileSync(path.join(here, 'install.sh'), 'utf8');
const sims = [...ps.matchAll(/^\s+'([a-z0-9-]+)' = @\{ Title = '([^']+)'; Ui = (\d+); Ports = @\(([^)]*)\); Short = '([A-Za-z0-9-]+)'(?:; Needs = @\(([^)]*)\))?(?:; Health = '([^']*)'; Open = '([^']*)')? \}/gm)]
  .map(m => ({ id: m[1], title: m[2], ui: +m[3], ports: m[4].split(',').map(x => +x), short: m[5],
    needs: (m[6] || '').split(',').map(x => x.trim().replace(/'/g, '')).filter(Boolean), health: m[7] || '', open: m[8] || '' }));
if (!sims.length) { throw new Error('no simulators found in install.ps1 $Sims (each needs Title, Ui, Ports and Short)'); }
if (process.argv.includes('--list')) { console.log(JSON.stringify(sims.map(s => s.id))); process.exit(0); }
if (process.argv.includes('--images')) {
  console.log(JSON.stringify([
    { name: 'gateway-console', dockerfile: 'gateway/console/Dockerfile' },
    ...sims.map(s => ({ name: s.id, dockerfile: `apps/${s.id}/Dockerfile` }))
  ]));
  process.exit(0);
}

const RELEASE_URL = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/releases\/latest\/download/;
const IMAGE = /(\$\{SIM_IMAGE:-)([\w.-]+(?:\/[\w.-]+)*)\/plant-sim-([a-z0-9-]+):([\w.-]+)\}/;
const repo = process.env.SIMS_RELEASE_REPO || ps.match(RELEASE_URL)[1];
const baseUrl = `https://github.com/${repo}/releases/latest/download`;
const atRepo = text => text.replace(new RegExp(RELEASE_URL.source, 'g'), baseUrl);

/* The Fuuz package a simulator's Connect page offers: install/packages/<FUUZ_PACKAGE_NAME>@<FUUZ_PACKAGE_VERSION>.fuuz,
   exported for sims-gateway. It ships as a release asset with a URL-safe name, and the compose's FUUZ_PACKAGE_URL
   points at it. A simulator whose package file isn't there yet still installs, without the download link. */
const GATEWAY_IDS_ELSEWHERE = ['plant-sim-gateway', 'sims-logix-gateway', 'bootcamp-gw'];
const missingPackages = [];
function shipPackage(id, text) {
  const name = text.match(/FUUZ_PACKAGE_NAME: "?([^"\r\n]*?)"?\s*$/m)?.[1];   /* quoted (generated) or not (bms-building) */
  const version = text.match(/FUUZ_PACKAGE_VERSION: \$\{FUUZ_PACKAGE_VERSION:-([^}]*)\}/)?.[1];
  if (!name || !version) { return null; }
  const src = path.join(here, 'packages', `${name}@${version}.fuuz`);
  if (!fs.existsSync(src)) { missingPackages.push(`${id} (${name}@${version})`); return null; }
  const body = zlib.gunzipSync(fs.readFileSync(src)).toString('utf8');   /* a gzipped tar of JSON files */
  const inside = body.match(/"packageDefinitionVersion":\s*\{[^}]*?"version":\s*"([^"]+)"/)?.[1];
  if (inside !== version) { throw new Error(`${src}: the package inside is version ${inside}, not ${version}`); }
  const elsewhere = GATEWAY_IDS_ELSEWHERE.filter(g => body.includes(g));
  if (elsewhere.length || !body.includes('sims-gateway')) { throw new Error(`${src}: built for ${elsewhere.join(', ') || 'no gateway'}, not sims-gateway (fuuz/retarget-gateway.mjs)`); }
  const asset = `${name}-${version}`.toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-+|-+$/g, '') + '.fuuz';
  fs.copyFileSync(src, path.join(out, asset));
  return asset;
}

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
/* the shell list is a double-quoted string, so a literal $ in it is written \$ */
const shSims = [...sh.matchAll(/^SIMS="([^"]*)"/gm)][0][1].replace(/\\\$/g, '$').split('\n').map(l => l.split('|'));
if (/(^|[^\\])\$/m.test([...sh.matchAll(/^SIMS="([^"]*)"/gm)][0][1])) { throw new Error('install.sh SIMS: write a literal $ as \\$ (the list is a double-quoted string)'); }
for (const s of sims) {
  const line = shSims.find(l => l[0] === s.id);
  if (!line || line[1] !== s.title || +line[2] !== s.ui || line[3].split(' ').map(Number).join() !== s.ports.join()
    || (line[4] || '') !== s.needs.join(' ') || (line[5] || '') !== s.health || (line[6] || '') !== s.open) { throw new Error(`install.sh SIMS does not match install.ps1 for ${s.id}`); }
  const compose = path.join(apps, s.id, 'install', 'docker-compose.yml');
  if (!fs.existsSync(compose)) { throw new Error(`missing ${compose}`); }
  let text = fs.readFileSync(compose, 'utf8');
  if (!new RegExp(`"\\$\\{[A-Z0-9_]+:-${s.ui}\\}:\\d+"`).test(text)) { throw new Error(`${s.id}: the compose publishes no port ${s.ui}`); }
  if (s.needs.includes('broker') && /^\s+mqtt-broker:/m.test(text)) { throw new Error(`${s.id}: uses the shared broker, so it must not run its own mqtt-broker`); }
  const img = text.match(IMAGE);
  if (!img || img[3] !== s.id) { throw new Error(`${s.id}: the compose image must be \${SIM_IMAGE:-<registry>/plant-sim-${s.id}:<tag>}`); }
  const image = `${process.env.SIMS_IMAGE_REGISTRY || img[2]}/plant-sim-${s.id}:${process.env.SIMS_IMAGE_TAG || img[4]}`;
  text = text.replace(new RegExp(IMAGE.source, 'g'), `$1${image}}`);
  const pkg = shipPackage(s.id, text);
  if (pkg) { text = text.replace('FUUZ_PACKAGE_URL: ${FUUZ_PACKAGE_URL:-}', `FUUZ_PACKAGE_URL: \${FUUZ_PACKAGE_URL:-${baseUrl}/${pkg}}`); }
  fs.writeFileSync(path.join(out, `${s.id}.compose.yml`), text);
  /* a double-click launcher: fetches the current install.ps1 and runs it for this simulator */
  const cmd = [
    '@echo off',
    `title Install the Fuuz ${s.title} simulator`,
    `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "& ([scriptblock]::Create((irm '${baseUrl}/install.ps1'))) -Sim ${s.id}"`,
    'if errorlevel 1 pause',
    ''
  ].join('\r\n');
  fs.writeFileSync(path.join(out, `Install-${s.short}.cmd`), cmd);
  console.log(`${s.id}: ${s.title} (UI ${s.ui}) -> Install-${s.short}.cmd, ${image}${pkg ? `, ${pkg}` : ''}`);
}
/* a double-click launcher for every simulator at once */
fs.writeFileSync(path.join(out, 'Install-AllSimulators.cmd'), [
  '@echo off',
  'title Install every Fuuz equipment simulator',
  `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "& ([scriptblock]::Create((irm '${baseUrl}/install.ps1'))) -Sim all"`,
  'if errorlevel 1 pause',
  ''
].join('\r\n'));
/* the public repo's README and Fuuz Marketplace manifest (the release workflow commits them to its default branch) */
const market = path.join(here, 'marketplace');
const manifest = JSON.parse(fs.readFileSync(path.join(market, 'fuuz.marketplace.json'), 'utf8'));
if (manifest.schemaVersion !== 1 || !/^[a-z0-9-]{2,60}$/.test(manifest.id) || !manifest.hosting?.edge?.supported) { throw new Error('install/marketplace/fuuz.marketplace.json: schemaVersion 1, an id, and edge hosting'); }
const readme = fs.readFileSync(path.join(market, 'README.md'), 'utf8');
for (const s of sims) { if (!readme.includes(`\`${s.id}\``)) { throw new Error(`install/marketplace/README.md: ${s.id} is not in the simulator table`); } }
fs.writeFileSync(path.join(out, 'README.md'), atRepo(readme).split('https://github.com/csFuuz/fuuz-simulators/').join(`https://github.com/${repo}/`));
fs.writeFileSync(path.join(out, 'fuuz.marketplace.json'), JSON.stringify(manifest, null, 2) + '\n');
/* the shared gateway stack: the console image follows the same registry and tag as the simulators */
const CONSOLE = /(\$\{CONSOLE_IMAGE:-)([\w.-]+(?:\/[\w.-]+)*)\/plant-sim-gateway-console:([\w.-]+)\}/;
let gw = fs.readFileSync(path.join(here, '..', 'gateway', 'install', 'docker-compose.yml'), 'utf8');
const ci = gw.match(CONSOLE);
if (!ci) { throw new Error('gateway compose: the console image must be ${CONSOLE_IMAGE:-<registry>/plant-sim-gateway-console:<tag>}'); }
if (/device-gateway-server:(?!latest\})/.test(gw)) { throw new Error('gateway compose: the Fuuz gateway image must stay :latest (never pin a gateway version)'); }
gw = gw.replace(CONSOLE, `$1${process.env.SIMS_IMAGE_REGISTRY || ci[2]}/plant-sim-gateway-console:${process.env.SIMS_IMAGE_TAG || ci[3]}}`);
for (const s of sims) {
  const t = fs.readFileSync(path.join(out, `${s.id}.compose.yml`), 'utf8');
  /* a sim without a Connect page (Open set) has no FUUZ_* settings, but still no gateway of its own */
  if (/^\s+gateway:/m.test(t) || (!s.open && !t.includes('FUUZ_GATEWAY_NAME: sims-gateway'))) { throw new Error(`${s.id}: the compose must join the shared gateway (FUUZ_GATEWAY_NAME: sims-gateway, no gateway service)`); }
}
fs.writeFileSync(path.join(out, 'gateway.compose.yml'), gw);
/* the shared MQTT broker, for the simulators with Needs = 'broker' */
fs.copyFileSync(path.join(here, '..', 'broker', 'install', 'docker-compose.yml'), path.join(out, 'broker.compose.yml'));
fs.writeFileSync(path.join(out, 'install.ps1'), atRepo(ps));
fs.writeFileSync(path.join(out, 'install.sh'), atRepo(sh).replace(/\r\n/g, '\n'));   /* LF, whatever the checkout */
console.log(`dist (${baseUrl}): ${fs.readdirSync(out).join(', ')}`);
if (missingPackages.length) { console.log(`no package file yet (install/packages), so no download link: ${missingPackages.join(', ')}`); }
