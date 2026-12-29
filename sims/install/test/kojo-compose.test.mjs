/* kojo.compose.yml (install/kojo-compose.mjs) */
import assert from 'node:assert/strict';
import fs from 'node:fs';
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

const compose = (input, env = {}) => { const r = spawnSync('docker', ['compose', '-f', '-', 'config', '--format', 'json'], { input, encoding: 'utf8', env: { ...process.env, ...env } }); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
const source = f => fs.readFileSync(new URL('../../' + f, import.meta.url), 'utf8');
const hasCompose = spawnSync('docker', ['compose', 'version']).status === 0;
test('kojo.compose.yml: one valid file with Kōjō, the gateway stack and the broker', { skip: !hasCompose && 'docker compose is not installed' }, () => {
  const r = spawnSync('docker', ['compose', '-f', '-', 'config', '--format', 'json'], { input: kojoCompose({ tag: '1.2.3' }), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const c = JSON.parse(r.stdout), s = c.services;
  assert.deepEqual(Object.keys(s).sort(), ['console', 'dns', 'gateway', 'init', 'kojo', 'mqtt-broker', 'proxy']);
  assert.equal(s.kojo.image, 'ghcr.io/fuuz-deployment/plant-sim-kojo:1.2.3');
  assert.ok(s.kojo.ports.every(p => p.host_ip === '127.0.0.1'), 'published on this computer only');
  const other = JSON.parse(spawnSync('docker', ['compose', '-f', '-', 'config', '--format', 'json'], { input: kojoCompose(), encoding: 'utf8', env: { ...process.env, SIMS_BIND: '0.0.0.0', GATEWAY_PORT: '15990' } }).stdout).services;
  assert.deepEqual(other.kojo.ports.filter(p => p.host_ip === '127.0.0.1').map(p => p.target), [4851, 4880], 'SIMS_BIND never opens the dashboard or the control API');
  assert.deepEqual([other.gateway.ports[0].published, other.gateway.ports[0].target, other.init.environment.GATEWAY_PORT, other.kojo.environment.GATEWAY_PORT], ['15990', 5990, '5990', '15990'], 'GATEWAY_PORT changes where the page opens, not where Kōjō finds it');
  assert.deepEqual(s['mqtt-broker'].ports.map(p => [p.host_ip, p.target]), [['127.0.0.1', 1883], ['127.0.0.1', 9001]]);
  assert.match(JSON.stringify(s.gateway.extra_hosts), new RegExp('host\\.docker\\.internal[=:]' + KOJO_IP.replaceAll('.', '\\.')));
  assert.ok(s.gateway.networks.plcs && s.kojo.networks.plcs);
  assert.ok(Object.values(c.networks).every(n => !n.external), 'it creates its own networks');
  assert.doesNotMatch(r.stdout, /172\.30\.0\./, 'not the shared plant-floor network\'s addresses: Docker refuses a second network on them');
});

const FILES = { kojo: () => kojoCompose(), gateway: () => source('gateway/install/docker-compose.yml'), broker: () => source('broker/install/docker-compose.yml') };
test('compose files: every service that keeps running has a limit on its log', { skip: !hasCompose && 'docker compose is not installed' }, () => {
  for (const [name, text] of Object.entries(FILES)) {
    for (const [id, s] of Object.entries(compose(text()).services).filter(([, x]) => x.restart !== 'no')) {
      assert.deepEqual(s.logging, { driver: 'json-file', options: { 'max-file': '3', 'max-size': '10m' } }, name + ' ' + id);
    }
  }
});

test('compose files: SIMS_BIND opens the simulators and the broker; the gateway and its console need GATEWAY_BIND', { skip: !hasCompose && 'docker compose is not installed' }, () => {
  const ips = (c, id) => [...new Set(c.services[id].ports.map(p => p.host_ip))];
  for (const f of ['kojo', 'gateway']) {
    const sims = compose(FILES[f](), { SIMS_BIND: '0.0.0.0' }), gw = compose(FILES[f](), { GATEWAY_BIND: '0.0.0.0' });
    assert.deepEqual([ips(sims, 'gateway'), sims.services.console.environment.CONSOLE_BIND], [['127.0.0.1'], '127.0.0.1'], f);
    assert.deepEqual([ips(gw, 'gateway'), gw.services.console.environment.CONSOLE_BIND], [['0.0.0.0'], '0.0.0.0'], f + ': the console knows it is open');
  }
  const k = compose(FILES.kojo(), { SIMS_BIND: '0.0.0.0' });
  assert.deepEqual(ips(k, 'mqtt-broker'), ['0.0.0.0']);
  assert.deepEqual(ips(compose(FILES.kojo(), { GATEWAY_BIND: '0.0.0.0' }), 'kojo'), ['127.0.0.1']);
});

test('compose files: SIMS_HOST reaches the gateway and its console; not in kojo.compose.yml, where the PLCs are on its own network', { skip: !hasCompose && 'docker compose is not installed' }, () => {
  const s = compose(FILES.gateway(), { SIMS_HOST: '192.168.1.50' }).services;
  assert.match(JSON.stringify(s.gateway.extra_hosts), /host\.docker\.internal[=:]192\.168\.1\.50/);
  assert.equal(s.console.environment.SIMS_HOST, '192.168.1.50');
  assert.equal(compose(FILES.gateway()).services.console.environment.SIMS_HOST, '');
  assert.doesNotMatch(FILES.kojo(), /SIMS_HOST/);
});

test('compose files: the gateway has a memory limit that can be changed', { skip: !hasCompose && 'docker compose is not installed' }, () => {
  for (const f of ['kojo', 'gateway']) {
    const limit = env => { const g = compose(FILES[f](), env).services.gateway; return [g.mem_limit, g.memswap_limit].map(Number); };
    assert.deepEqual(limit(), [2 * 1024 ** 3, 2 * 1024 ** 3], f);
    assert.deepEqual(limit({ GATEWAY_MEM_LIMIT: '4g' }), [4 * 1024 ** 3, 4 * 1024 ** 3], f);
  }
});

/* 1.0.5: `down`, the new file in the old one's place, `up -d` must find the same volumes (the pairing) and make the same networks */
test('kojo.compose.yml: an update from 1.0.5 keeps its data', { skip: !hasCompose && 'docker compose is not installed' }, () => {
  const c = compose(FILES.kojo());
  assert.equal(c.name, 'fuuz-kojo');
  assert.deepEqual(Object.keys(c.volumes).sort(), ['broker-data', 'gateway-data', 'gateway-drivers', 'kojo-data', 'proxy-config', 'proxy-data']);
  const mounts = id => c.services[id].volumes.map(v => v.source + ':' + v.target).sort();
  assert.deepEqual(mounts('kojo'), ['kojo-data:/data']);
  assert.deepEqual(mounts('gateway'), ['gateway-data:/root/.fuuzdevicegateway', 'gateway-drivers:/fuuzdevicegateway/drivers', 'proxy-data:/proxy-data'].sort());
  assert.deepEqual(mounts('mqtt-broker'), ['broker-data:/mosquitto/data']);
  assert.equal(c.services.gateway.hostname, 'sims-gateway');
  assert.deepEqual(Object.values(c.networks).flatMap(n => n.ipam?.config?.map(x => x.subnet) || []).sort(), ['172.30.1.0/24', '198.18.0.0/24']);
});
