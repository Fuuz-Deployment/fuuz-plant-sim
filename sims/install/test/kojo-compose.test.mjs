/* kojo.compose.yml (install/kojo-compose.mjs) */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { kojoCompose, kojoPorts, KOJO_IP } from '../kojo-compose.mjs';

test('kojoPorts: the app and every simulator, each once, none below 1024 and not the PLCs\' 44818', () => {
  const p = kojoPorts();
  for (const x of [4850, 4851, 4880, 7011, 4841, 7141, 9124]) { assert.ok(p.includes(x), String(x)); }
  for (const x of [102, 44818, 1883, 5990, 4860]) { assert.ok(!p.includes(x), String(x)); }
  assert.equal(new Set(p).size, p.length);
});

test('kojo.compose.yml: a source file that changed under it stops the build', () => {
  assert.throws(() => kojoCompose({ broker: 'services:\n' }), /kojo\.compose\.yml/);
});

const hasCompose = spawnSync('docker', ['compose', 'version']).status === 0;
test('kojo.compose.yml: one valid file with Kōjō, the gateway stack and the broker', { skip: !hasCompose && 'docker compose is not installed' }, () => {
  const r = spawnSync('docker', ['compose', '-f', '-', 'config', '--format', 'json'], { input: kojoCompose({ tag: '1.2.3' }), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const c = JSON.parse(r.stdout), s = c.services;
  assert.deepEqual(Object.keys(s).sort(), ['console', 'dns', 'gateway', 'init', 'kojo', 'mqtt-broker', 'proxy']);
  assert.equal(s.kojo.image, 'ghcr.io/fuuz-deployment/plant-sim-kojo:1.2.3');
  assert.ok(s.kojo.ports.every(p => p.host_ip === '127.0.0.1'), 'published on this computer only');
  const open = JSON.parse(spawnSync('docker', ['compose', '-f', '-', 'config', '--format', 'json'], { input: kojoCompose(), encoding: 'utf8', env: { ...process.env, SIMS_BIND: '0.0.0.0' } }).stdout).services.kojo.ports;
  assert.deepEqual(open.filter(p => p.host_ip === '127.0.0.1').map(p => p.target), [4851, 4880], 'SIMS_BIND never opens the dashboard or the control API');
  assert.deepEqual(s['mqtt-broker'].ports.map(p => [p.host_ip, p.target]), [['127.0.0.1', 1883], ['127.0.0.1', 9001]]);
  assert.match(JSON.stringify(s.gateway.extra_hosts), new RegExp('host\\.docker\\.internal[=:]' + KOJO_IP.replaceAll('.', '\\.')));
  assert.ok(s.gateway.networks.plcs && s.kojo.networks.plcs);
  assert.ok(Object.values(c.networks).every(n => !n.external), 'it creates its own networks');
  assert.doesNotMatch(r.stdout, /172\.30\.0\./, 'not the shared plant-floor network\'s addresses: Docker refuses a second network on them');
});
