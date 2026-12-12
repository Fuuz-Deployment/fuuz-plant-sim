#!/usr/bin/env node
/*
 * build.mjs: the installer release assets, in dist/ (attach them to a GitHub release of the public repo the
 * installers download from). The release workflow (.github/workflows/sims-installer-release.yml) runs this.
 *
 *   install.ps1, install.sh                       the installers (one for every simulator)
 *   <sim>.compose.yml                             each simulator's compose (apps/<sim>/install/docker-compose.yml)
 *   Install-<short>.cmd                           Windows: double-click to install that simulator
 *   Install-AllSimulators.cmd                     Windows: double-click to install every simulator
 *   Install-Simulators.cmd                        Windows: double-click to pick simulators or a bundle from a list
 *   Install-<Bundle>Bundle.cmd                    Windows: double-click to install one bundle (bundles.json)
 *   Install-<Bundle>Bundle-macOS.zip              macOS: unzip, then double-click the .command inside (zipped so it
 *                                                 keeps its run permission); also for AllSimulators and Simulators
 *   Install-<Bundle>Bundle-Linux.zip              Linux: unzip, then double-click (or Run as a Program) the .sh
 *                                                 inside; it opens a terminal window if it has none
 *   catalog.json                                  every simulator and bundle, the release version and the images: the
 *                                                 installers' picker and the launch panel read it (the panel also
 *                                                 compares it with what is installed to offer updates)
 *   panel.compose.yml                             the launch panel (portal/install), installed with the first simulator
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
 *   SIMS_IMAGE_REGISTRY   where the simulator images are, e.g. ghcr.io/fuuz-deployment           (default: the app compose's)
 *   SIMS_IMAGE_TAG        the image tag the composes pin, e.g. 0.2.0                    (default: the app compose's)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const apps = path.join(here, '..', 'apps');
const out = path.join(here, 'dist');

/* The simulators: one descriptor each, apps/<sim>/install/sim.json (sim.schema.json), next to its install compose. The
   release's catalog.json and sims.txt are made from them, and the installers and the launch panel read those at run
   time, so a simulator added here installs with the installers and the panel that are already out there.
   install.ps1 ($Sims) and install.sh ($SIMS) also carry a table, used only when the release can't be read: where they
   list a simulator they must agree with its descriptor. */
const ps = fs.readFileSync(path.join(here, 'install.ps1'), 'utf8');
const sh = fs.readFileSync(path.join(here, 'install.sh'), 'utf8');
const KEYS = new Set(['$schema', 'id', 'title', 'ui', 'ports', 'short', 'needs', 'bundles', 'health', 'open']);
export function readDescriptor(file) {
  const d = JSON.parse(fs.readFileSync(file, 'utf8'));
  const bad = m => { throw new Error(`${file}: ${m} (sim.schema.json)`); };
  for (const k of Object.keys(d)) { if (!KEYS.has(k)) { bad(`unknown field ${k}`); } }
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(d.id || '') || d.id !== path.basename(path.dirname(path.dirname(file)))) { bad('id must be the app folder name'); }
  if (typeof d.title !== 'string' || !d.title || d.title.length > 80 || /[|'"\\$`]/.test(d.title)) { bad("title: up to 80 characters, no | ' \" \\ $ or `"); }
  const port = x => Number.isInteger(x) && x > 0 && x < 65536;
  if (!port(d.ui) || !Array.isArray(d.ports) || !d.ports.length || !d.ports.every(port) || !d.ports.includes(d.ui)) { bad('ui and ports: host ports, ports including ui'); }
  if (!/^[A-Za-z0-9]+$/.test(d.short || '')) { bad('short: letters and digits'); }
  if (d.needs && (!Array.isArray(d.needs) || d.needs.some(n => n !== 'broker'))) { bad('needs: only "broker"'); }
  if (d.bundles && !Array.isArray(d.bundles)) { bad('bundles: a list of bundle ids'); }
  if ((d.health === undefined) !== (d.open === undefined)) { bad('health and open go together'); }
  for (const k of ['health', 'open']) { if (d[k] !== undefined && (typeof d[k] !== 'string' || !d[k].startsWith('/') || /[|'"\\`\s]/.test(d[k]))) { bad(`${k}: a path`); } }
  return { id: d.id, title: d.title, ui: d.ui, ports: d.ports, short: d.short, needs: d.needs || [], bundles: d.bundles || [], health: d.health || '', open: d.open || '' };
}
/* Where the launch panel reaches a simulator's UI from its own container: the UI service's plant-floor address and the
   container port behind the published UI port ("172.30.0.93:8080"). The panel proxies the page there over the Docker
   network, so it works while the published ports are bound to this computer's loopback only. */
export function uiUpstream(text, ui) {
  for (const block of text.split(/^(?=  [a-z0-9-]+:\n)/m)) {
    const m = block.match(new RegExp(`^\\s+- "\\$\\{SIMS_BIND:-127\\.0\\.0\\.1\\}:\\$\\{[A-Z0-9_]+:-${ui}\\}:(\\d+)(?:/tcp)?"`, 'm'));
    const ip = block.match(/ipv4_address: (172\.30\.0\.\d+)/)?.[1];
    if (m && ip) { return `${ip}:${m[1]}`; }
  }
  return null;
}
const sims = fs.readdirSync(apps).filter(a => fs.existsSync(path.join(apps, a, 'install', 'sim.json'))).sort()
  .map(a => readDescriptor(path.join(apps, a, 'install', 'sim.json')));
if (!sims.length) { throw new Error('no simulator descriptors (apps/<sim>/install/sim.json)'); }
for (const [k, list] of [['short', sims.map(s => s.short)], ['ui', sims.map(s => s.ui)], ['port', sims.flatMap(s => s.ports)]]) {
  const dup = list.filter((x, i) => list.indexOf(x) !== i);
  if (dup.length) { throw new Error(`two simulators share ${k} ${[...new Set(dup)].join(', ')}: they could not be installed together`); }
}
/* the installers' fallback tables */
const psSims = [...ps.matchAll(/^\s+'([a-z0-9-]+)' = @\{ Title = '([^']+)'; Ui = (\d+); Ports = @\(([^)]*)\); Short = '([A-Za-z0-9-]+)'(?:; Needs = @\(([^)]*)\))?(?:; Health = '([^']*)'; Open = '([^']*)')? \}/gm)]
  .map(m => ({ id: m[1], title: m[2], ui: +m[3], ports: m[4].split(',').map(x => +x), short: m[5],
    needs: (m[6] || '').split(',').map(x => x.trim().replace(/'/g, '')).filter(Boolean), health: m[7] || '', open: m[8] || '' }));
for (const t of psSims) {
  const s = sims.find(x => x.id === t.id);
  if (!s) { throw new Error(`install.ps1 $Sims lists ${t.id}, which has no apps/${t.id}/install/sim.json`); }
  if (s.title !== t.title || s.ui !== t.ui || s.ports.join() !== t.ports.join() || s.short !== t.short || s.needs.join() !== t.needs.join() || s.health !== t.health || s.open !== t.open) {
    throw new Error(`install.ps1 $Sims does not match apps/${t.id}/install/sim.json for ${t.id}`);
  }
}
if (process.argv.includes('--list')) { console.log(JSON.stringify(sims.map(s => s.id))); process.exit(0); }
if (process.argv.includes('--list')) { console.log(JSON.stringify(sims.map(s => s.id))); process.exit(0); }
if (process.argv.includes('--images')) {
  console.log(JSON.stringify([
    { name: 'gateway-console', dockerfile: 'gateway/console/Dockerfile' },
    { name: 'panel', dockerfile: 'portal/Dockerfile' },
    ...sims.map(s => ({ name: s.id, dockerfile: `apps/${s.id}/Dockerfile` }))
  ]));
  process.exit(0);
}

const RELEASE_URL = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/releases\/latest\/download/;
const IMAGE = /(\$\{SIM_IMAGE:-)([\w.-]+(?:\/[\w.-]+)*)\/plant-sim-([a-z0-9-]+):([\w.-]+)\}/;
const repo = process.env.SIMS_RELEASE_REPO || ps.match(RELEASE_URL)[1];
/* SIMS_BASE_URL: anywhere else that serves these files (an end-to-end test serves dist/ itself) */
const baseUrl = (process.env.SIMS_BASE_URL || `https://github.com/${repo}/releases/latest/download`).replace(/\/+$/, '');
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
  /* descriptions are prose (version history such as "Devices moved from plant-sim-gateway to sims-gateway"), not
     bindings, so they don't count; ids, deviceGatewayId and topic names do */
  const bindings = body.replace(/"description":\s*"(?:[^"\\]|\\.)*"/g, '');
  const elsewhere = GATEWAY_IDS_ELSEWHERE.filter(g => bindings.includes(g));
  if (elsewhere.length || !body.includes('sims-gateway')) { throw new Error(`${src}: built for ${elsewhere.join(', ') || 'no gateway'}, not sims-gateway (fuuz/retarget-gateway.mjs)`); }
  const asset = `${name}-${version}`.toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-+|-+$/g, '') + '.fuuz';
  fs.copyFileSync(src, path.join(out, asset));
  return asset;
}

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
/* the shell list is a double-quoted string, so a literal $ in it is written \$ */
const shSims = [...sh.matchAll(/^SIMS="([^"]*)"/gm)][0][1].replace(/\\\$/g, '$').split('\n').map(l => l.split('|'));
for (const l of shSims) { if (!sims.some(s => s.id === l[0])) { throw new Error(`install.sh SIMS lists ${l[0]}, which has no apps/${l[0]}/install/sim.json`); } }
if (/(^|[^\\])\$/m.test([...sh.matchAll(/^SIMS="([^"]*)"/gm)][0][1])) { throw new Error('install.sh SIMS: write a literal $ as \\$ (the list is a double-quoted string)'); }
for (const s of sims) {
  const line = shSims.find(l => l[0] === s.id);
  if (line && (line[1] !== s.title || +line[2] !== s.ui || line[3].split(' ').map(Number).join() !== s.ports.join()
    || (line[4] || '') !== s.needs.join(' ') || (line[5] || '') !== s.health || (line[6] || '') !== s.open)) { throw new Error(`install.sh SIMS does not match apps/${s.id}/install/sim.json for ${s.id}`); }
  const compose = path.join(apps, s.id, 'install', 'docker-compose.yml');
  if (!fs.existsSync(compose)) { throw new Error(`missing ${compose}`); }
  let text = fs.readFileSync(compose, 'utf8');
  /* every published port is on this computer only unless SIMS_BIND opens it (the installers' remote access option) */
  const open = text.match(/^\s+- "?\$\{[A-Z0-9_]+:-\d+\}:\d+[^\n]*/m);
  if (open) { throw new Error(`${s.id}: publishes a port without the bind address: ${open[0].trim()} (write "\${SIMS_BIND:-127.0.0.1}:\${…}:…")`); }
  s.upstream = uiUpstream(text, s.ui);
  if (!s.upstream) { throw new Error(`${s.id}: the compose publishes no port ${s.ui} (as "\${SIMS_BIND:-127.0.0.1}:\${X:-${s.ui}}:<port>", on a service with a plant-floor ipv4_address)`); }
  if (s.needs.includes('broker') && /^\s+mqtt-broker:/m.test(text)) { throw new Error(`${s.id}: uses the shared broker, so it must not run its own mqtt-broker`); }
  const img = text.match(IMAGE);
  if (!img || img[3] !== s.id) { throw new Error(`${s.id}: the compose image must be \${SIM_IMAGE:-<registry>/plant-sim-${s.id}:<tag>}`); }
  const image = `${process.env.SIMS_IMAGE_REGISTRY || img[2]}/plant-sim-${s.id}:${process.env.SIMS_IMAGE_TAG || img[4]}`;
  text = text.replace(new RegExp(IMAGE.source, 'g'), `$1${image}}`);
  const pkg = shipPackage(s.id, text);
  s.image = image; s.package = pkg ? `${baseUrl}/${pkg}` : null;
  s.packageName = text.match(/FUUZ_PACKAGE_NAME: "?([^"\r\n]*?)"?\s*$/m)?.[1] || null;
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
/* a double-click launcher that asks which simulators (or which bundle) to install, and one per bundle */
const launcherCmd = (title, arg) => [
  '@echo off', `title ${title}`,
  `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "& ([scriptblock]::Create((irm '${baseUrl}/install.ps1')))${arg ? ' ' + arg : ''}"`,
  'if errorlevel 1 pause', ''
].join('\r\n');
fs.writeFileSync(path.join(out, 'Install-Simulators.cmd'), launcherCmd('Install Fuuz equipment simulators', ''));
const bundles = JSON.parse(fs.readFileSync(path.join(here, 'bundles.json'), 'utf8')).bundles;
for (const s of sims) { for (const b of s.bundles) { if (!bundles.some(x => x.id === b)) { throw new Error(`apps/${s.id}/install/sim.json: bundle ${b} is not in install/bundles.json`); } } }
for (const b of bundles) {
  if (!/^[a-z0-9-]+$/.test(b.id) || ['all', 'gateway', 'broker', 'panel'].includes(b.id) || sims.some(s => s.id === b.id)) { throw new Error(`bundles.json: bundle id ${b.id} clashes or is not lowercase letters, digits and -`); }
  b.sims = sims.filter(s => s.bundles.includes(b.id)).map(s => s.id);
  if (!b.sims.length) { throw new Error(`bundles.json: no simulator's descriptor puts it in bundle ${b.id}`); }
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
  sims: sims.map(s => ({ id: s.id, title: s.title, ui: s.ui, upstream: s.upstream, ports: s.ports, short: s.short, needs: s.needs, health: s.health || null, open: s.open || null,
    image: s.image, package: s.package, packageName: s.packageName, bundles: s.bundles })),
  bundles: bundles.map(({ id, title, description, sims: ids }) => ({ id, title, description, sims: ids }))
}, null, 1) + '\n');
/* the same, as plain lines for install.sh (no JSON parser on a stock Mac): sims.txt in the format of its SIMS table,
   bundles.txt as id|title|sim sim ... */
fs.writeFileSync(path.join(out, 'sims.txt'), sims.map(s => [s.id, s.title, s.ui, s.ports.join(' '), s.needs.join(' '), s.health, s.open].join('|')).join('\n') + '\n');
fs.writeFileSync(path.join(out, 'bundles.txt'), bundles.map(b => [b.id, b.title, b.sims.join(' ')].join('|')).join('\n') + '\n');
/* the public repo's README and Fuuz Marketplace manifest (the release workflow commits them to its default branch) */
const market = path.join(here, 'marketplace');
const manifest = JSON.parse(fs.readFileSync(path.join(market, 'fuuz.marketplace.json'), 'utf8'));
if (manifest.schemaVersion !== 1 || !/^[a-z0-9-]{2,60}$/.test(manifest.id) || !manifest.hosting?.edge?.supported) { throw new Error('install/marketplace/fuuz.marketplace.json: schemaVersion 1, an id, and edge hosting'); }
const readme = fs.readFileSync(path.join(market, 'README.md'), 'utf8');
for (const s of sims) { if (!readme.includes(`\`${s.id}\``)) { throw new Error(`install/marketplace/README.md: ${s.id} is not in the simulator table`); } }
for (const b of bundles) { if (!readme.includes(`\`${b.id}\``)) { throw new Error(`install/marketplace/README.md: bundle ${b.id} is not in the bundle table`); } }
fs.writeFileSync(path.join(out, 'README.md'), atRepo(readme).split('https://github.com/Fuuz-Deployment/factory-simulation-suite/').join(`https://github.com/${repo}/`));
/* package.from names the simulator whose Fuuz package the listing's checks read: the marketplace finds only a .fuuz
   committed to the repo (package.path), so the release workflow commits that file next to the manifest */
if (manifest.package?.from) {
  const s = sims.find(x => x.id === manifest.package.from);
  const version = s?.package?.match(/-(\d+\.\d+\.\d+)\.fuuz$/)?.[1];
  if (!version || !s.packageName) { throw new Error(`install/marketplace/fuuz.marketplace.json: package.from ${manifest.package.from} has no Fuuz package`); }
  manifest.package = { path: `${s.packageName}@${version}.fuuz` };
}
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
if (missingPackages.length) { console.log(`no package file yet (install/packages), so no download link: ${missingPackages.join(', ')}`); }
