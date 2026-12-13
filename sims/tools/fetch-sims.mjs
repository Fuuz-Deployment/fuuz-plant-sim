#!/usr/bin/env node
/*
 * fetch-sims.mjs: the simulators' source, from their own repos, for what this repo still runs against it: the Fuuz
 * package builders and their tests (fuuz/, apps/<sim>/fuuz) and the conformance suite. Each simulator lives in
 * Fuuz-Deployment/<repo> (sources.json); this checks out the tag sources.json pins into .sims/<id> (not in git) and
 * installs its npm dependencies there, so `.sims/<id>/src/...` is the simulator as released.
 *
 *   node tools/fetch-sims.mjs                 the simulators this repo imports (NEEDED below)
 *   node tools/fetch-sims.mjs <id> [<id> …]   those
 *   node tools/fetch-sims.mjs all             every simulator in sources.json
 *   node tools/fetch-sims.mjs --check         compare sources.json with the Fuuz Marketplace's approved versions
 *
 * A simulator already at its pinned tag is skipped. The repos are public: no token is needed or sent.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SIMS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(SIMS, '.sims');
const { sims } = JSON.parse(fs.readFileSync(path.join(SIMS, 'sources.json'), 'utf8'));
const OWNER = process.env.SIMS_MARKET_OWNER || 'Fuuz-Deployment';
const MARKET = (process.env.SIMS_MARKETPLACE ?? 'https://marketplace.fuuz.com').replace(/\/+$/, '');
/* what fuuz/ and conformance/ import or run */
export const NEEDED = ['ai-datacenter', 'historian', 'i3x-packaging', 'modbus-distillery', 'modbus-energy', 'modbus-fanuc-robot',
  'mqtt-amr-fleet', 'mqtt-auto-plant', 'mqtt-factory', 'mtconnect-cnc', 'openprotocol-torque', 'sap-ecc', 'sap-s4hana', 'zpl-printer'];

async function check() {
  const r = await fetch(`${MARKET}/api/listings`, { headers: { accept: 'application/json' } });
  if (!r.ok) { throw new Error(`${MARKET}/api/listings: HTTP ${r.status}`); }
  const body = await r.json();
  const listings = new Map((body.listings || body).map(l => [l.id, l.latest?.tag || null]));
  let differ = 0;
  for (const [id, s] of Object.entries(sims)) {
    const tag = listings.get(s.repo);
    const note = tag === undefined ? 'not listed' : tag === s.tag ? 'ok' : `marketplace approves ${tag}`;
    if (note !== 'ok') { differ++; }
    console.log(`${id.padEnd(22)} ${s.repo.padEnd(42)} ${s.tag.padEnd(8)} ${note}`);
  }
  if (differ) { console.log(`\n${differ} differ: update sources.json (the tag and, if it changed, title and short) after checking the new release`); }
}

async function fetchOne(id) {
  const s = sims[id];
  if (!s) { throw new Error(`${id} is not in sources.json`); }
  const dir = path.join(OUT, id), stamp = path.join(dir, '.source');
  const want = `${OWNER}/${s.repo}@${s.tag}`;
  if (fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8').trim() === want && fs.existsSync(path.join(dir, 'node_modules'))) {
    console.log(`${id}: ${want} (already there)`); return;
  }
  const r = await fetch(`https://codeload.github.com/${OWNER}/${s.repo}/tar.gz/refs/tags/${s.tag}`);
  if (!r.ok) { throw new Error(`${id}: ${want}: HTTP ${r.status}`); }
  fs.mkdirSync(OUT, { recursive: true });
  const tgz = path.join(OUT, `${id}.tgz`);
  fs.writeFileSync(tgz, Buffer.from(await r.arrayBuffer()));
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  /* tar ships with Windows 10 and later, macOS and Linux. Names relative to .sims: GNU tar (Git for Windows) reads a
   * path like D:\\a\\x.tgz as a remote host */
  const x = spawnSync('tar', ['-xzf', `${id}.tgz`, '-C', id, '--strip-components=1'], { cwd: OUT, stdio: 'inherit' });
  fs.rmSync(tgz, { force: true });
  if (x.status !== 0) { throw new Error(`${id}: could not unpack ${want}`); }
  const lock = fs.existsSync(path.join(dir, 'package-lock.json'));
  const npm = spawnSync('npm', [lock ? 'ci' : 'install', '--no-audit', '--no-fund'], { cwd: dir, stdio: 'inherit', shell: process.platform === 'win32' });
  if (npm.status !== 0) { throw new Error(`${id}: npm ${lock ? 'ci' : 'install'} failed`); }
  fs.writeFileSync(stamp, want + '\n');
  console.log(`${id}: ${want}`);
}

const args = process.argv.slice(2);
if (args.includes('--check')) { await check(); }
else {
  const ids = !args.length ? NEEDED : args.includes('all') ? Object.keys(sims) : args;
  for (const id of ids) { await fetchOne(id); }
}
