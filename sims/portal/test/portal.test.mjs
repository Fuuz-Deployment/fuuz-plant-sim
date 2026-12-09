// node --test sims/portal/test/   (npm run test:portal from sims/)
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { catalog, parseCompose, familyOf } from '../catalog.mjs';
import { createLauncher, listenHosts } from '../launcher.mjs';
import { wslHostAddress } from '../host.mjs';
import { brokers, caddyRoutes, caddyMqttx, MQTTX_PORT } from '../mqtt.mjs';
import fs from 'node:fs';

const SIMS = fileURLToPath(new URL('../..', import.meta.url));

test('catalog: every included app, UI ports from the compose defaults, brokers as support services', () => {
  const c = catalog(SIMS);
  const by = Object.fromEntries(c.map(s => [s.service, s]));
  assert.ok(c.length >= 30, `only ${c.length} services`);
  assert.equal(by['omron-nx102'].uiPort, 7045);
  assert.deepEqual(by['omron-nx102'].ports, [7045, 5545, 4945]);
  assert.equal(by['mqtt-broker'].support, true);
  assert.equal(by['mqtt-factory'].support, false);
  assert.equal(by['opcua-food-plant'].family, 'OPC UA');
  assert.equal(by['logix-l83e'].family, 'EtherNet/IP');
  assert.equal(by['historian'].title, 'Plant historian');
  const ui = c.filter(s => s.uiPort).map(s => s.uiPort);
  assert.equal(new Set(ui).size, ui.length, 'two services publish the same UI port');
  // the template (opt-in profile) is left out: its 7091 overlaps opcua-aerospace's UI
  const host = c.filter(s => s.service !== 'template').flatMap(s => s.ports);
  assert.equal(new Set(host).size, host.length, 'two services publish the same host port');
});

test('catalog: the image-only process lines and the OData mock', () => {
  const by = Object.fromEntries(catalog(SIMS).map(s => [s.service, s]));
  assert.equal(by['coil-line'].uiPort, 7131);
  assert.deepEqual(by['coil-line'].ports, [7131, 4850, 4851]);
  assert.equal(by['coil-line'].family, 'OPC UA');
  assert.equal(by['coil-line'].title, 'Steel coil processing line');
  assert.equal(by['ecoat-line'].uiPort, 7132);
  assert.equal(by['ecoat-line'].family, 'OPC UA');
  assert.equal(by['sap-odata-mock'].support, true);
  assert.deepEqual(by['sap-odata-mock'].ports, [8122]);
  assert.equal(by['sap-odata-mock'].family, 'Business systems');
});

test('wslHostAddress: only on Windows with a Docker engine that is not Docker Desktop', () => {
  const interfaces = { 'Wi-Fi': [{ family: 'IPv4', address: '192.168.1.5', internal: false }], 'vEthernet (WSL (Hyper-V firewall))': [{ family: 'IPv6', address: 'fe80::1', internal: false }, { family: 'IPv4', address: '172.19.112.1', internal: false }] };
  assert.equal(wslHostAddress({ platform: 'win32', interfaces, os: 'Ubuntu 26.04.1 LTS' }), '172.19.112.1');
  assert.equal(wslHostAddress({ platform: 'win32', interfaces, os: 'Docker Desktop' }), null);
  assert.equal(wslHostAddress({ platform: 'win32', interfaces, os: null }), null);
  assert.equal(wslHostAddress({ platform: 'linux', interfaces, os: 'Ubuntu 26.04.1 LTS' }), null);
  assert.equal(wslHostAddress({ platform: 'win32', interfaces: { 'Wi-Fi': interfaces['Wi-Fi'] }, os: 'Ubuntu' }), null);
});

test('launcher listenHosts: LAUNCHER_HOST wins, else loopback plus the WSL address when there is one', () => {
  assert.deepEqual(listenHosts({ LAUNCHER_HOST: '0.0.0.0' }, () => '172.19.112.1'), ['0.0.0.0']);
  assert.deepEqual(listenHosts({}, () => '172.19.112.1'), ['127.0.0.1', '172.19.112.1']);
  assert.deepEqual(listenHosts({}, () => null), ['127.0.0.1']);
});

test('parseCompose: fixed and variable ports, the first 8080 mapping is the UI', () => {
  const yml = ['# Thing. Runs alone: docker compose ...', 'services:', '  a:', '    image: x', '    ports:', '      - "${A_UI:-7001}:8080"   # ui', '      - "1883:1883"', '    volumes: []', '  b:', '    ports: ["9000:9000"]', 'volumes:', '  a-data:'].join('\n');
  const [a, b] = parseCompose(yml, 'thing', 'apps/thing/docker-compose.yml');
  assert.equal(a.title, 'Thing');
  assert.equal(a.uiPort, 7001);
  assert.deepEqual(a.ports, [7001, 1883]);
  assert.equal(b.service, 'b');
  assert.equal(b.support, true);
});

test('parseCompose: ports bound by SIMS_BIND, and the plant-floor address the portal reaches them at', () => {
  const yml = ['# Thing', 'services:', '  a:', '    ports:', '      - "${SIMS_BIND:-127.0.0.1}:${A_UI:-7001}:8080"   # ui', '      - "${SIMS_BIND:-127.0.0.1}:${A_MB:-5501}:502"', '      - "127.0.0.1:1883:1883"',
    '    networks:', '      plant-floor: { ipv4_address: 172.30.0.7 }', '  b:', '    networks:', '      plant-floor:', '        ipv4_address: 172.30.0.8'].join('\n');
  const [a, b] = parseCompose(yml, 'thing', 'apps/thing/docker-compose.yml');
  assert.equal(a.uiPort, 7001);
  assert.deepEqual(a.ports, [7001, 5501, 1883]);
  assert.deepEqual(a.targets, { 7001: 8080, 5501: 502, 1883: 1883 });
  assert.equal(a.ip, '172.30.0.7');
  assert.equal(b.ip, '172.30.0.8');
});

test('every published port of the sims, the broker and the portal is bound by SIMS_BIND (this computer only by default)', () => {
  const root = new URL('../../', import.meta.url);
  const files = [...fs.readdirSync(new URL('apps/', root)).flatMap(a => [`apps/${a}/docker-compose.yml`, `apps/${a}/install/docker-compose.yml`]),
    'broker/install/docker-compose.yml', 'gateway/install/docker-compose.yml', 'portal/docker-compose.yml', 'portal/install/docker-compose.yml'].filter(f => fs.existsSync(new URL(f, root)));
  assert.ok(files.length > 40);
  for (const f of files) {
    for (const line of fs.readFileSync(new URL(f, root), 'utf8').split('\n')) {
      if (/^\s+- "?(\$\{[A-Z0-9_]+:-\d+\}|\d+):\d+/.test(line)) { assert.fail(`${f}: ${line.trim()} publishes on every interface; prefix it with \${SIMS_BIND:-127.0.0.1}:`); }
    }
  }
});

test('familyOf', () => {
  assert.equal(familyOf('OPC UA + Modbus TCP'), 'OPC UA + Modbus');
  assert.equal(familyOf('SAP OData V2 (S/4HANA, EWM)'), 'Business systems');
  assert.equal(familyOf('S7comm'), 'Siemens S7');
});

async function launcher() {
  const calls = [];
  const l = createLauncher({ token: 'tok-123', simsDir: SIMS, docker: 'definitely-not-docker', run: async (args, onLine) => { calls.push(args); onLine('done'); return 0; } });
  await new Promise(r => l.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${l.server.address().port}`;
  const post = (p, body, headers = {}) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-launcher-token': 'tok-123', ...headers }, body: JSON.stringify(body) });
  return { l, base, post, calls };
}

test('launcher: token, JSON-only and catalog checks before anything runs', async () => {
  const { l, base, post, calls } = await launcher();
  try {
    assert.equal((await post('/up', { services: ['omron-nx102'] }, { 'x-launcher-token': 'nope' })).status, 401);
    assert.equal((await post('/up', { services: ['omron-nx102'] }, { 'x-launcher-token': 'tok-12\u00e9' })).status, 401, 'same length, other byte length: refused, not a crash');
    assert.equal((await fetch(base + '/up', { method: 'POST', headers: { 'content-type': 'text/plain', 'x-launcher-token': 'tok-123' }, body: '{"services":["omron-nx102"]}' })).status, 415);
    assert.equal((await post('/up', { services: ['omron-nx102; rm -rf /'] })).status, 400);
    assert.equal((await post('/up', { services: [] })).status, 400);
    assert.equal(calls.length, 0);
    const r = await post('/launcher/up', { services: ['omron-nx102', 'omron-cp2e'] });
    assert.equal(r.status, 202);
    const { job } = await r.json();
    let j;
    for (let i = 0; i < 50; i++) { j = await (await fetch(`${base}/jobs/${job.id}`)).json(); if (j.state === 'ok') { break; } await new Promise(res => setTimeout(res, 10)); }
    assert.equal(j.state, 'ok');
    assert.deepEqual(calls[0].slice(-4), ['up', '-d', 'omron-nx102', 'omron-cp2e']);
    assert.ok(calls[0].includes('plant-sims'));
    await post('/stop', { services: ['template'] });
    await new Promise(res => setTimeout(res, 30));
    assert.deepEqual(calls[1].slice(-4), ['--profile', 'template', 'stop', 'template']);
    const s = await (await fetch(base + '/status')).json();
    assert.equal(s.docker.ok, false);
    assert.equal(s.jobs.length, 2);
  } finally { l.server.close(); }
});

test('mqtt: one websocket route per broker, on published ports the catalog knows, and the explorer port is free', () => {
  const list = brokers({});
  assert.deepEqual(list.map(b => [b.id, b.path, b.wsPort]), [['factory', '/mqtt/factory', 9001], ['auto', '/mqtt/auto', 9002]]);
  const by = Object.fromEntries(catalog(SIMS).map(s => [s.service, s]));
  for (const b of list) { assert.ok(by[b.service].ports.includes(b.wsPort), `${b.service} does not publish ${b.wsPort}`); assert.ok(by[b.service].ports.includes(b.tcpPort)); }
  assert.ok(!catalog(SIMS).some(s => s.ports.includes(MQTTX_PORT)), `a simulator publishes ${MQTTX_PORT}`);
  assert.equal(brokers({ AUTO_BROKER_WS_PORT: '9102' })[1].wsPort, 9102);
  assert.deepEqual(caddyRoutes('up', list), ['\thandle_path /mqtt/factory* {\n\t\treverse_proxy up:9001\n\t}', '\thandle_path /mqtt/auto* {\n\t\treverse_proxy up:9002\n\t}']);
  const site = caddyMqttx('up', list).join('\n');
  assert.match(site, /^:8096 \{/);
  assert.match(site, /root \* \/mqttx/);
  assert.ok(site.indexOf('/mqtt/auto') < site.indexOf('file_server'), 'broker routes come before the app');
});

test('brokers: websocket listeners in the baked configs', () => {
  for (const f of ['apps/mqtt-factory/mosquitto/config/mosquitto.conf', 'apps/mqtt-auto-plant/mosquitto/config/mosquitto.conf']) {
    assert.match(fs.readFileSync(new URL('../../' + f, import.meta.url), 'utf8'), /^listener 9001\s*\nprotocol websockets/m, f);
  }
});
