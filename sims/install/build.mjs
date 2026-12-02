#!/usr/bin/env node
/*
 * build.mjs: the installer release assets, in dist/ (attach them to a GitHub release of the public repo the
 * installers download from). The release workflow (.github/workflows/sims-installer-release.yml) runs this.
 *
 *   install.ps1, install.sh                       the installers (one for every simulator)
 *   <sim>.compose.yml                             each simulator's compose (apps/<sim>/install/docker-compose.yml)
 *   Install-<short>.cmd                           Windows: double-click to install that simulator
 *
 *   node install/build.mjs            (from sims/)
 *   node install/build.mjs --list     the simulator ids, as JSON (the workflow builds one image per id)
 *
 * Where it is published, so moving to another account is three settings rather than an edit everywhere:
 *   SIMS_RELEASE_REPO     owner/name of the public repo the installers download from   (default: install.ps1's BaseUrl)
 *   SIMS_IMAGE_REGISTRY   where the simulator images are, e.g. ghcr.io/csfuuz           (default: the app compose's)
 *   SIMS_IMAGE_TAG        the image tag the composes pin, e.g. 0.2.0                    (default: the app compose's)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const apps = path.join(here, '..', 'apps');
const out = path.join(here, 'dist');

/* the simulator list lives in install.ps1 ($Sims); install.sh ($SIMS) must list the same ids */
const ps = fs.readFileSync(path.join(here, 'install.ps1'), 'utf8');
const sh = fs.readFileSync(path.join(here, 'install.sh'), 'utf8');
const sims = [...ps.matchAll(/^\s+'([a-z0-9-]+)' = @\{ Title = '([^']+)'; Ui = (\d+); Ports = @\(([^)]*)\); Short = '([A-Za-z0-9-]+)' \}/gm)]
  .map(m => ({ id: m[1], title: m[2], ui: +m[3], ports: m[4].split(',').map(x => +x), short: m[5] }));
if (!sims.length) { throw new Error('no simulators found in install.ps1 $Sims (each needs Title, Ui, Ports and Short)'); }
if (process.argv.includes('--list')) { console.log(JSON.stringify(sims.map(s => s.id))); process.exit(0); }

const RELEASE_URL = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/releases\/latest\/download/;
const IMAGE = /(\$\{SIM_IMAGE:-)([\w.-]+(?:\/[\w.-]+)*)\/plant-sim-([a-z0-9-]+):([\w.-]+)\}/;
const repo = process.env.SIMS_RELEASE_REPO || ps.match(RELEASE_URL)[1];
const baseUrl = `https://github.com/${repo}/releases/latest/download`;
const atRepo = text => text.replace(new RegExp(RELEASE_URL.source, 'g'), baseUrl);

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const shSims = [...sh.matchAll(/^SIMS="([^"]*)"/gm)][0][1].split('\n').map(l => l.split('|'));
for (const s of sims) {
  const line = shSims.find(l => l[0] === s.id);
  if (!line || line[1] !== s.title || +line[2] !== s.ui || line[3].split(' ').map(Number).join() !== s.ports.join()) { throw new Error(`install.sh SIMS does not match install.ps1 for ${s.id}`); }
  const compose = path.join(apps, s.id, 'install', 'docker-compose.yml');
  if (!fs.existsSync(compose)) { throw new Error(`missing ${compose}`); }
  let text = fs.readFileSync(compose, 'utf8');
  if (!text.includes(`"\${UI_PORT:-${s.ui}}:8080"`)) { throw new Error(`${s.id}: the compose UI port is not ${s.ui}`); }
  const img = text.match(IMAGE);
  if (!img || img[3] !== s.id) { throw new Error(`${s.id}: the compose image must be \${SIM_IMAGE:-<registry>/plant-sim-${s.id}:<tag>}`); }
  const image = `${process.env.SIMS_IMAGE_REGISTRY || img[2]}/plant-sim-${s.id}:${process.env.SIMS_IMAGE_TAG || img[4]}`;
  text = text.replace(IMAGE, `$1${image}}`);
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
  console.log(`${s.id}: ${s.title} (UI ${s.ui}) -> Install-${s.short}.cmd, ${image}`);
}
fs.writeFileSync(path.join(out, 'install.ps1'), atRepo(ps));
fs.writeFileSync(path.join(out, 'install.sh'), atRepo(sh).replace(/\r\n/g, '\n'));   /* LF, whatever the checkout */
console.log(`dist (${baseUrl}): ${fs.readdirSync(out).join(', ')}`);
