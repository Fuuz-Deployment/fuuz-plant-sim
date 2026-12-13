#!/usr/bin/env node
/*
 * build.mjs: the installer release assets, in dist/ (attach them to a GitHub release of the public repo the
 * installers download from). The release workflow (.github/workflows/sims-installer-release.yml) runs this.
 *
 *   install.ps1, install.sh                       the installers (one for every simulator)
 *   Install-<short>.cmd                           Windows: double-click to install that simulator (sources.json)
 *   Install-AllSimulators.cmd                     Windows: double-click to install every simulator
 *   Install-Simulators.cmd                        Windows: double-click to pick simulators or a bundle from a list
 *   Install-<Bundle>Bundle.cmd                    Windows: double-click to install one bundle (bundles.json)
 *   Install-<Bundle>Bundle-macOS.zip              macOS: unzip, then double-click the .command inside (zipped so it
 *                                                 keeps its run permission); also for AllSimulators and Simulators
 *   Install-<Bundle>Bundle-Linux.zip              Linux: unzip, then double-click (or Run as a Program) the .sh
 *                                                 inside; it opens a terminal window if it has none
 *   catalog.json                                  the bundles, the release version and the panel image. It lists no
 *                                                 simulators: each is released from its own repo, and the installers and
 *                                                 the launch panel take the approved ones from the Fuuz Marketplace
 *   panel.compose.yml                             the launch panel (portal/install), installed with the first simulator
 *   README.md, fuuz.marketplace.json              the public repo's front page and its Fuuz Marketplace manifest
                                                 (install/marketplace; the release workflow commits them there)
 *   gateway.compose.yml                           the shared gateway stack every simulator joins (gateway/install)
 *   broker.compose.yml                            the shared plant-floor MQTT broker (broker/install)
 *
 *   node install/build.mjs            (from sims/)
 *   node install/build.mjs --list     the simulator ids (sources.json), as JSON
 *   node install/build.mjs --images   the images the release builds, as JSON [{ name, dockerfile }] (paths from sims/)
 *
 * Where it is published, so moving to another account is three settings rather than an edit everywhere:
 *   SIMS_RELEASE_REPO     owner/name of the public repo the installers download from   (default: install.ps1's BaseUrl)
 *   SIMS_IMAGE_REGISTRY   where the panel and gateway console images are, e.g. ghcr.io/fuuz-deployment  (default: their compose's)
 *   SIMS_IMAGE_TAG        the image tag those composes pin, e.g. 0.3.11                 (default: their compose's)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, 'dist');

/* The simulators. Each is released from its own repo (sources.json: id -> repo, tag, title, short), and the installers
   and the launch panel take the ones the Fuuz Marketplace approved, at the approved version, from their own releases
   (sim.json / sim.txt, compose pinned by digest). This release ships none of them; sources.json only names the
   double-click launchers (Install-<short>.cmd) and the simulators the suite's README lists. install.ps1 ($Sims) and
   install.sh ($SIMS) keep an empty fallback table: without the marketplace there is nothing approved to install. */
const ps = fs.readFileSync(path.join(here, 'install.ps1'), 'utf8');
const sh = fs.readFileSync(path.join(here, 'install.sh'), 'utf8');
const sources = JSON.parse(fs.readFileSync(path.join(here, '..', 'sources.json'), 'utf8')).sims;
const sims = Object.entries(sources).map(([id, s]) => ({ id, ...s })).sort((a, b) => a.id.localeCompare(b.id));
for (const s of sims) {
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(s.id) || !/^factory-sim-[a-z0-9-]+$/.test(s.repo || '') || !/^v\d+\.\d+\.\d+$/.test(s.tag || '')) { throw new Error(`sources.json ${s.id}: id, repo factory-sim-<name> and a vX.Y.Z tag`); }
  if (typeof s.title !== 'string' || !s.title || /[|'"\\$`]/.test(s.title) || !/^[A-Za-z0-9]+$/.test(s.short || '')) { throw new Error(`sources.json ${s.id}: title (no | ' " \\ $ or \`) and short (letters and digits)`); }
}
for (const k of ['short', 'repo']) {
  const list = sims.map(s => s[k]), dup = list.filter((x, i) => list.indexOf(x) !== i);
  if (dup.length) { throw new Error(`sources.json: two simulators share ${k} ${[...new Set(dup)].join(', ')}`); }
}
if (/^\s+'[a-z0-9-]+' = @\{ Title = /m.test(ps)) { throw new Error('install.ps1 $Sims must stay empty: the simulators come from the Fuuz Marketplace'); }
if (process.argv.includes('--list')) { console.log(JSON.stringify(sims.map(s => s.id))); process.exit(0); }
if (process.argv.includes('--images')) {
  console.log(JSON.stringify([
    { name: 'gateway-console', dockerfile: 'gateway/console/Dockerfile' },
    { name: 'panel', dockerfile: 'portal/Dockerfile' }
  ]));
  process.exit(0);
}

const RELEASE_URL = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/releases\/latest\/download/;
const repo = process.env.SIMS_RELEASE_REPO || ps.match(RELEASE_URL)[1];
/* SIMS_BASE_URL: anywhere else that serves these files (an end-to-end test serves dist/ itself) */
const baseUrl = (process.env.SIMS_BASE_URL || `https://github.com/${repo}/releases/latest/download`).replace(/\/+$/, '');
const atRepo = text => text.replace(new RegExp(RELEASE_URL.source, 'g'), baseUrl);

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
/* the shell list is a double-quoted string; it stays empty (see above) */
if ([...sh.matchAll(/^SIMS="([^"]*)"/gm)][0]?.[1] !== '') { throw new Error('install.sh SIMS must stay empty: the simulators come from the Fuuz Marketplace'); }
for (const s of sims) {
  /* a double-click launcher: fetches the current install.ps1 and runs it for this simulator */
  const cmd = [
    '@echo off',
    `title Install the Fuuz ${s.title} simulator`,
    `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "& ([scriptblock]::Create((irm '${baseUrl}/install.ps1'))) -Sim ${s.id}; exit $LASTEXITCODE"`,
    'if errorlevel 1 pause',
    ''
  ].join('\r\n');
  fs.writeFileSync(path.join(out, `Install-${s.short}.cmd`), cmd);
  console.log(`${s.id}: ${s.title} (${s.repo}) -> Install-${s.short}.cmd`);
}
/* a double-click launcher for every simulator at once */
fs.writeFileSync(path.join(out, 'Install-AllSimulators.cmd'), [
  '@echo off',
  'title Install every Fuuz equipment simulator',
  `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "& ([scriptblock]::Create((irm '${baseUrl}/install.ps1'))) -Sim all; exit $LASTEXITCODE"`,
  'if errorlevel 1 pause',
  ''
].join('\r\n'));
/* a double-click launcher that asks which simulators (or which bundle) to install, and one per bundle */
const launcherCmd = (title, arg) => [
  '@echo off', `title ${title}`,
  `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "& ([scriptblock]::Create((irm '${baseUrl}/install.ps1')))${arg ? ' ' + arg : ''}; exit $LASTEXITCODE"`,
  'if errorlevel 1 pause', ''
].join('\r\n');
fs.writeFileSync(path.join(out, 'Install-Simulators.cmd'), launcherCmd('Install Fuuz equipment simulators', ''));
const bundles = JSON.parse(fs.readFileSync(path.join(here, 'bundles.json'), 'utf8')).bundles;
for (const b of bundles) {
  if (!/^[a-z0-9-]+$/.test(b.id) || ['all', 'gateway', 'broker', 'panel'].includes(b.id) || sims.some(s => s.id === b.id)) { throw new Error(`bundles.json: bundle id ${b.id} clashes or is not lowercase letters, digits and -`); }
  b.sims = [];   /* each simulator's own sim.json names its bundles: the installers and the panel fill them in */
  b.short = b.id.split('-').map(w => w[0].toUpperCase() + w.slice(1)).join('') + 'Bundle';   /* Install-Bootcamp301Bundle.cmd */
  fs.writeFileSync(path.join(out, `Install-${b.short}.cmd`), launcherCmd(`Install the Fuuz ${b.title} simulators`, `-Bundle ${b.id}`));
}
/* macOS and Linux double-click launchers, for the same three kinds of Windows .cmd: one per bundle, every simulator, and
   the picker. Each downloads the current install.sh to a temporary file and runs it in a terminal, so its questions
   (install Docker? which simulators?) can be answered, then waits for a key so the window stays readable. A browser
   drops a downloaded file's run permission, so each goes in a zip that keeps it (Archive Utility and unzip restore
   it). The files are not signed: the first time, macOS asks to confirm in System Settings, Privacy & Security
   (Open Anyway), and some Linux file managers ask to run it or need Run as a Program. */
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) { c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; } return c >>> 0; });
const crc32 = buf => { let c = 0xffffffff; for (const b of buf) { c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); } return (c ^ 0xffffffff) >>> 0; };
/* a zip of one executable file (mode 0755, made on Unix), with a fixed date so a rebuild gives the same bytes */
function zipExecutable(name, text) {
  const data = Buffer.from(text, 'utf8'), packed = zlib.deflateRawSync(data), fname = Buffer.from(name, 'utf8');
  const crc = crc32(data), time = 0, date = ((2026 - 1980) << 9) | (1 << 5) | 1;
  const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
  local.writeUInt16LE(8, 8); local.writeUInt16LE(time, 10); local.writeUInt16LE(date, 12); local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(fname.length, 26);
  const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE((3 << 8) | 20, 4); central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0x0800, 8); central.writeUInt16LE(8, 10); central.writeUInt16LE(time, 12); central.writeUInt16LE(date, 14);
  central.writeUInt32LE(crc, 16); central.writeUInt32LE(packed.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(fname.length, 28);
  central.writeUInt32LE((0o100755 << 16) >>> 0, 38);
  const offset = 30 + fname.length + packed.length, size = 46 + fname.length;
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
  end.writeUInt32LE(size, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([local, fname, packed, central, fname, end]);
}
const unixLauncher = (title, arg, linux) => [
  '#!/bin/bash',
  `# ${title}: downloads the current installer and runs it${arg ? ` with ${arg}` : ''}.`,
  ...(linux ? [
    '# Double-clicked with no terminal: open one and run this file in it.',
    'if [ ! -t 0 ] && [ -z "${FUUZ_SIMS_IN_TERMINAL:-}" ]; then',
    '  export FUUZ_SIMS_IN_TERMINAL=1; me="$(readlink -f "$0")"',
    '  for t in x-terminal-emulator gnome-terminal konsole xfce4-terminal mate-terminal tilix kitty alacritty xterm; do',
    '    command -v "$t" >/dev/null 2>&1 || continue',
    '    case "$t" in gnome-terminal|mate-terminal|tilix) exec "$t" -- bash "$me" ;; *) exec "$t" -e bash "$me" ;; esac',
    '  done',
    '  command -v notify-send >/dev/null 2>&1 && notify-send "Fuuz simulators" "No terminal app found: open a terminal and run $me"',
    '  exit 1',
    'fi'
  ] : []),
  `printf '\\n  ${title}\\n\\n'`,
  'tmp="$(mktemp "${TMPDIR:-/tmp}/fuuz-sims-install.XXXXXX")" || exit 1',
  `if curl -fsSL '${baseUrl}/install.sh' -o "$tmp"; then bash "$tmp"${arg ? ' ' + arg : ''}; status=$?; else status=1; echo '  Could not download the installer: check the internet connection and try again.'; fi`,
  'rm -f "$tmp"',
  `printf '\\n  Done. Press any key to close this window.'; { read -r -n 1 -s </dev/tty; } 2>/dev/null; echo`,
  'exit $status',
  ''
].join('\n');
const unixLaunchers = (short, title, arg) => {
  fs.writeFileSync(path.join(out, `Install-${short}-macOS.zip`), zipExecutable(`Install-${short}.command`, unixLauncher(title, arg, false)));
  fs.writeFileSync(path.join(out, `Install-${short}-Linux.zip`), zipExecutable(`Install-${short}.sh`, unixLauncher(title, arg, true)));
};
unixLaunchers('AllSimulators', 'Install every Fuuz equipment simulator', 'all');
unixLaunchers('Simulators', 'Install Fuuz equipment simulators', '');
for (const b of bundles) { unixLaunchers(b.short, `Install the Fuuz ${b.title} simulators`, `--bundle ${b.id}`); }

/* the launch panel: its compose, pinned like the simulators', and pointed at this release for its catalog and updates */
const PANEL = /(\$\{PANEL_IMAGE:-)([\w.-]+(?:\/[\w.-]+)*)\/plant-sim-panel:([\w.-]+)\}/;
let panel = fs.readFileSync(path.join(here, '..', 'portal', 'install', 'docker-compose.yml'), 'utf8');
const pi = panel.match(PANEL);
if (!pi) { throw new Error('portal/install/docker-compose.yml: the image must be ${PANEL_IMAGE:-<registry>/plant-sim-panel:<tag>}'); }
const panelImage = `${process.env.SIMS_IMAGE_REGISTRY || pi[2]}/plant-sim-panel:${process.env.SIMS_IMAGE_TAG || pi[3]}`;
panel = atRepo(panel.replace(PANEL, `$1${panelImage}}`));
/* the registry the panel accepts simulators' images from follows the registry they are published to */
const REG = /(\$\{SIMS_IMAGE_REGISTRY:-)[^}]+\}/;
if (!REG.test(panel)) { throw new Error('portal/install/docker-compose.yml: SIMS_IMAGE_REGISTRY must default to the images\' registry'); }
panel = panel.replace(REG, `$1${process.env.SIMS_IMAGE_REGISTRY || pi[2]}}`);
if (!panel.includes(`\${SIMS_RELEASE_BASE:-${baseUrl}}`)) { throw new Error('portal/install/docker-compose.yml: SIMS_RELEASE_BASE must default to the release download URL'); }
fs.writeFileSync(path.join(out, 'panel.compose.yml'), panel);
/* catalog.json: what the picker and the panel offer, and the version the panel compares installed images with */
const version = process.env.SIMS_IMAGE_TAG || pi[3];
fs.writeFileSync(path.join(out, 'catalog.json'), JSON.stringify({
  version, base: baseUrl, source: `https://github.com/${repo}`,
  panel: { image: panelImage, port: 7990 },
  sims: [],
  bundles: bundles.map(({ id, title, description, sims: ids }) => ({ id, title, description, sims: ids }))
}, null, 1) + '\n');
/* the bundles as plain lines for install.sh (no JSON parser on a stock Mac): bundles.txt as id|title|, filled from each
   marketplace simulator's sim.txt. No sims.txt: the simulators come from the marketplace, and an empty asset can't be
   uploaded to a release (HTTP 400 Bad Content-Length); installers before 0.3.12 keep their own table without it */
fs.writeFileSync(path.join(out, 'bundles.txt'), bundles.map(b => [b.id, b.title, ''].join('|')).join('\n') + '\n');
/* the public repo's README and Fuuz Marketplace manifest (the release workflow commits them to its default branch) */
const market = path.join(here, 'marketplace');
const manifest = JSON.parse(fs.readFileSync(path.join(market, 'fuuz.marketplace.json'), 'utf8'));
if (manifest.schemaVersion !== 1 || !/^[a-z0-9-]{2,60}$/.test(manifest.id) || !manifest.hosting?.edge?.supported) { throw new Error('install/marketplace/fuuz.marketplace.json: schemaVersion 1, an id, and edge hosting'); }
const readme = fs.readFileSync(path.join(market, 'README.md'), 'utf8');
for (const s of sims) { if (!readme.includes(`\`${s.id}\``)) { throw new Error(`install/marketplace/README.md: ${s.id} is not in the simulator table`); } }
for (const b of bundles) { if (!readme.includes(`\`${b.id}\``)) { throw new Error(`install/marketplace/README.md: bundle ${b.id} is not in the bundle table`); } }
fs.writeFileSync(path.join(out, 'README.md'), atRepo(readme).split('https://github.com/Fuuz-Deployment/factory-simulation-suite/').join(`https://github.com/${repo}/`));
/* package.from names the simulator whose Fuuz package (Part 2, install/packages, the highest version) the listing's
   checks read: the marketplace finds only a .fuuz committed to the repo (package.path), so the release workflow commits
   that file next to the manifest */
if (manifest.package?.from) {
  const entry = JSON.parse(fs.readFileSync(path.join(market, 'packages.json'), 'utf8')).packages.find(p => p.sim === manifest.package.from);
  const cmp = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; };
  const versions = entry ? fs.readdirSync(path.join(here, 'packages')).map(f => f.startsWith(`${entry.package}@`) && f.endsWith('.fuuz') ? f.slice(entry.package.length + 1, -5) : null)
    .filter(v => /^\d+\.\d+\.\d+$/.test(v || '')).sort(cmp) : [];
  if (!versions.length) { throw new Error(`install/marketplace/fuuz.marketplace.json: package.from ${manifest.package.from} has no Fuuz package in install/packages`); }
  manifest.package = { path: `${entry.package}@${versions.at(-1)}.fuuz` };
}
fs.writeFileSync(path.join(out, 'fuuz.marketplace.json'), JSON.stringify(manifest, null, 2) + '\n');
/* the shared gateway stack: the console image follows the same registry and tag as the simulators */
const CONSOLE = /(\$\{CONSOLE_IMAGE:-)([\w.-]+(?:\/[\w.-]+)*)\/plant-sim-gateway-console:([\w.-]+)\}/;
let gw = fs.readFileSync(path.join(here, '..', 'gateway', 'install', 'docker-compose.yml'), 'utf8');
const ci = gw.match(CONSOLE);
if (!ci) { throw new Error('gateway compose: the console image must be ${CONSOLE_IMAGE:-<registry>/plant-sim-gateway-console:<tag>}'); }
if (/device-gateway-server:(?!latest\})/.test(gw)) { throw new Error('gateway compose: the Fuuz gateway image must stay :latest (never pin a gateway version)'); }
gw = gw.replace(CONSOLE, `$1${process.env.SIMS_IMAGE_REGISTRY || ci[2]}/plant-sim-gateway-console:${process.env.SIMS_IMAGE_TAG || ci[3]}}`);
fs.writeFileSync(path.join(out, 'gateway.compose.yml'), gw);
/* the shared MQTT broker, for the simulators with Needs = 'broker' */
fs.copyFileSync(path.join(here, '..', 'broker', 'install', 'docker-compose.yml'), path.join(out, 'broker.compose.yml'));
fs.writeFileSync(path.join(out, 'install.ps1'), atRepo(ps));
fs.writeFileSync(path.join(out, 'install.sh'), atRepo(sh).replace(/\r\n/g, '\n'));   /* LF, whatever the checkout */
/* Checksums. catalog.json lists the SHA-256 of every compose file (the launch panel checks a download against it before
   it uses the file), and SHA256SUMS lists every file of the release, in the format `sha256sum -c` and `shasum -a 256 -c`
   read (the installers check the compose files they download; anyone can check the rest by hand). */
const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(path.join(out, file))).digest('hex');
const catalogFile = path.join(out, 'catalog.json');
const cat = JSON.parse(fs.readFileSync(catalogFile, 'utf8'));
cat.files = Object.fromEntries(fs.readdirSync(out).filter(n => n.endsWith('.compose.yml')).sort().map(n => [n, { sha256: sha256(n) }]));
fs.writeFileSync(catalogFile, JSON.stringify(cat, null, 1) + '\n');
fs.writeFileSync(path.join(out, 'SHA256SUMS'), fs.readdirSync(out).filter(n => n !== 'SHA256SUMS').sort().map(n => `${sha256(n)}  ${n}`).join('\n') + '\n');
console.log(`dist (${baseUrl}): ${fs.readdirSync(out).join(', ')}`);
