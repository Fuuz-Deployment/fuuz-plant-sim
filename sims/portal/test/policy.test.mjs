// What a downloaded compose file may ask Docker for (policy.mjs): the launch panel checks Docker's normalised view of
// each simulator's compose file against it before anything is pulled or started.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { composeViolations, imageAllowed, SIM_ID } from '../policy.mjs';

const ok = { image: 'ghcr.io/fuuz-deployment/plant-sim-a:0.3.1', volumes: [{ type: 'volume', source: 'a-data', target: '/data' }], sysctls: { 'net.ipv4.ip_unprivileged_port_start': '0' } };
const check = s => composeViolations({ services: { a: { ...ok, ...s } } });

test('a simulator is release images, named volumes and ports', () => {
  assert.deepEqual(check({}), []);
  assert.deepEqual(composeViolations({ services: {} }), ['no services']);
  assert.deepEqual(composeViolations(null), ['no services']);
  assert.equal(imageAllowed('ghcr.io/acme/plant-sim-a:1', ['ghcr.io/acme']), true, 'the registry is a setting (SIMS_IMAGE_REGISTRY)');
  assert.equal(imageAllowed('eclipse-mosquitto:2.1.4-alpine'), true);
  assert.equal(imageAllowed('questdb/questdb:10.0.1'), true);
});

test('nothing of the host is allowed', () => {
  const refused = {
    'another registry': { image: 'ghcr.io/someone-else/plant-sim-a:0.3.1' },
    'a look-alike owner': { image: 'ghcr.io/fuuz-deployment-evil/plant-sim-a:1' },
    'a look-alike path': { image: 'ghcr.io/fuuz-deployment/other/plant-sim-a:1' },
    'no image': { image: undefined },
    'a bind mount': { volumes: [{ type: 'bind', source: '/', target: '/host' }] },
    'the Docker socket': { volumes: [{ type: 'bind', source: '/var/run/docker.sock', target: '/var/run/docker.sock' }] },
    'a path as a volume source': { volumes: [{ type: 'volume', source: '/etc', target: '/x' }] },
    'a short-form volume': { volumes: ['/:/host'] },
    privileged: { privileged: true },
    'the host network': { network_mode: 'host' },
    'another container\'s network': { network_mode: 'container:abc' },
    'the host process list': { pid: 'host' },
    capabilities: { cap_add: ['SYS_ADMIN'] },
    devices: { devices: ['/dev/sda'] },
    'a build': { build: { context: '.' } },
    'a kernel sysctl': { sysctls: { 'kernel.core_pattern': '|/x' } },
    'security options': { security_opt: ['seccomp=unconfined'] },
    'volumes of another container': { volumes_from: ['x'] }
  };
  for (const [what, s] of Object.entries(refused)) { assert.ok(check(s).length, what + ' must be refused'); }
  assert.ok(composeViolations({ services: { a: ok }, volumes: { 'a-data': { driver_opts: { type: 'none', o: 'bind', device: '/' } } } }).length, 'a named volume that is a host path');
  assert.ok(composeViolations({ services: { a: ok }, secrets: { s: { file: '/etc/shadow' } } }).length, 'a secret read from a host file');
});

test('the historian\'s one privileged helper is allowed exactly as shipped', () => {
  const helper = { image: 'busybox:1.37', privileged: true, command: ['sh', '-c', '[ $$(cat /proc/sys/vm/max_map_count) -ge 1048576 ] || sysctl -w vm.max_map_count=1048576 || true'] };
  assert.deepEqual(composeViolations({ services: { h: helper } }), []);
  assert.ok(composeViolations({ services: { h: { ...helper, command: ['sh', '-c', 'cat /proc/1/environ'] } } }).length, 'another command');
  assert.ok(composeViolations({ services: { h: { ...helper, volumes: [{ type: 'volume', source: 'x', target: '/x' }] } } }).length, 'with a volume');
  assert.ok(composeViolations({ services: { h: { ...helper, image: 'ghcr.io/fuuz-deployment/plant-sim-a:1' } } }).length, 'another image');
});

test('simulator ids are plain names', () => {
  for (const id of ['enip-logix', 's7-siemens', 'a']) { assert.equal(SIM_ID.test(id), true, id); }
  for (const id of ['../x', 'A', 'a b', '-a', '', 'a/b', 'a.b']) { assert.equal(SIM_ID.test(id), false, id); }
});

test('every simulator and broker compose file of this repository passes (needs docker compose)', t => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  try { execFileSync('docker', ['compose', 'version'], { stdio: 'ignore' }); } catch { return t.skip('no docker compose here'); }
  const fetched = fs.existsSync(path.join(root, '.sims')) ? fs.readdirSync(path.join(root, '.sims')) : [];
  const files = [...fetched.map(a => path.join(root, '.sims', a, 'install', 'docker-compose.yml')).filter(f => fs.existsSync(f)), path.join(root, 'broker', 'install', 'docker-compose.yml')];
  for (const f of files) {
    const config = JSON.parse(execFileSync('docker', ['compose', '-p', 'check', '-f', f, 'config', '--format', 'json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
    assert.deepEqual(composeViolations(config), [], path.relative(root, f));
  }
});
