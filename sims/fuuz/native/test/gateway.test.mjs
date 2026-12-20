/* One gateway for every sim: the Fuuz packages, the dashboards and the simulators' descriptors must all name the one the
   user pairs (DEFAULT_GATEWAY). A package bound to another gateway imports fine and then shows nothing. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_GATEWAY } from '../../gateway.mjs';
import { DEVICES } from '../../dashboards/devices.mjs';

const sims = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

test('packages, dashboards and simulators all use the shared gateway', () => {
  const pk = JSON.parse(fs.readFileSync(path.join(sims, 'fuuz', 'packages.json'), 'utf8')).packages;
  for (const p of pk) { assert.ok(!p.gateway || p.gateway === DEFAULT_GATEWAY, `packages.json ${p.name || p.id}: gateway ${p.gateway}`); }
  for (const d of DEVICES) { assert.equal(d.gateway, DEFAULT_GATEWAY, `dashboards/devices.mjs ${d.device}`); }
  /* the simulators' descriptors (sims/apps/<id>/install/sim.json env) */
  let descriptors = 0;
  for (const app of fs.readdirSync(path.join(sims, 'apps'))) {
    const sj = path.join(sims, 'apps', app, 'install', 'sim.json');
    if (!fs.existsSync(sj)) { continue; }
    descriptors++;
    const name = JSON.parse(fs.readFileSync(sj, 'utf8')).env?.FUUZ_GATEWAY_NAME;
    if (name) { assert.equal(name, DEFAULT_GATEWAY, `apps/${app}/install/sim.json`); }
  }
  assert.ok(descriptors >= 26, `only ${descriptors} simulators have apps/<id>/install/sim.json`);
  for (const app of fs.readdirSync(path.join(sims, 'apps'))) {
    const f = path.join(sims, 'apps', app, 'fuuz', 'config.json');
    if (!fs.existsSync(f)) { continue; }
    const t = fs.readFileSync(f, 'utf8');
    assert.ok(!/plant-sim-gateway|sims-logix-gateway/.test(t), `${app}/fuuz/config.json names an old gateway`);
  }
});
