#!/usr/bin/env node
/*
 * build.mjs: the installer release assets, in dist/ (attach them to a GitHub release of the public repo the
 * installers download from; BASE_URL in install.ps1 / install.sh is that release's download URL).
 *
 *   install.ps1, install.sh                       the installers (one for every simulator)
 *   <sim>.compose.yml                             each simulator's compose (apps/<sim>/install/docker-compose.yml)
 *   Install <title>.cmd                           Windows: double-click to install that simulator
 *
 *   node install/build.mjs            (from sims/)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const apps = path.join(here, '..', 'apps');
const out = path.join(here, 'dist');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });

/* the simulator list lives in install.ps1 ($Sims); install.sh ($SIMS) must list the same ids */
const ps = fs.readFileSync(path.join(here, 'install.ps1'), 'utf8');
const sh = fs.readFileSync(path.join(here, 'install.sh'), 'utf8');
const sims = [...ps.matchAll(/^\s+'([a-z0-9-]+)' = @\{ Title = '([^']+)'; Ui = (\d+); Ports = @\(([^)]*)\)/gm)].map(m => ({ id: m[1], title: m[2], ui: +m[3], ports: m[4].split(',').map(x => +x) }));
const shSims = [...sh.matchAll(/^SIMS="([^"]*)"/gm)][0][1].split('\n').map(l => l.split('|'));
for (const s of sims) {
  const line = shSims.find(l => l[0] === s.id);
  if (!line || line[1] !== s.title || +line[2] !== s.ui || line[3].split(' ').map(Number).join() !== s.ports.join()) { throw new Error(`install.sh SIMS does not match install.ps1 for ${s.id}`); }
  const compose = path.join(apps, s.id, 'install', 'docker-compose.yml');
  if (!fs.existsSync(compose)) { throw new Error(`missing ${compose}`); }
  const text = fs.readFileSync(compose, 'utf8');
  if (!text.includes(`"\${UI_PORT:-${s.ui}}:8080"`)) { throw new Error(`${s.id}: the compose UI port is not ${s.ui}`); }
  fs.copyFileSync(compose, path.join(out, `${s.id}.compose.yml`));
  /* a double-click launcher: fetches the current install.ps1 and runs it for this simulator */
  const cmd = [
    '@echo off',
    `title Install the Fuuz ${s.title} simulator`,
    `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "& ([scriptblock]::Create((irm 'https://github.com/Fuuz-Marketplace/fuuz-simulators/releases/latest/download/install.ps1'))) -Sim ${s.id}"`,
    'if errorlevel 1 pause',
    ''
  ].join('\r\n');
  fs.writeFileSync(path.join(out, `Install ${s.title.replace(/[\/:*?"<>|]/g, '-')}.cmd`), cmd);
  console.log(`${s.id}: ${s.title} (UI ${s.ui})`);
}
fs.copyFileSync(path.join(here, 'install.ps1'), path.join(out, 'install.ps1'));
fs.writeFileSync(path.join(out, 'install.sh'), sh.replace(/\r\n/g, '\n'));   /* LF, whatever the checkout */
console.log(`dist: ${fs.readdirSync(out).join(', ')}`);
