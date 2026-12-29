/* tools/sims-e2e.mjs: its config and how it turns a simulator's sim.json and Fuuz package into what the client reads */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { parseConfig, subst, packageSubscriptions, literalCalls, planFor, startCommand, listenHosts, descendants, trustedCertCount } from '../sims-e2e.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

test('the shipped config parses: every simulator in sims/apps, each once, from this checkout, with no old repo refs', () => {
  const text = fs.readFileSync(path.join(HERE, '..', 'sims-e2e.json'), 'utf8');
  const c = parseConfig(text);
  const apps = fs.readdirSync(path.join(HERE, '..', '..', 'apps')).filter(d => !d.startsWith('_') && fs.existsSync(path.join(HERE, '..', '..', 'apps', d, 'install', 'sim.json')));
  assert.deepEqual(c.map(s => s.app).sort(), apps.sort());
  assert.ok(c.every(s => s.repo === 'apps/' + s.app && s.ref === 'HEAD' && s.startTimeoutSec > 0));
  assert.equal(c.find(s => s.app === 'historian').startTimeoutSec, 900);
  /* no per-simulator repos, tags or commits from before the move into sims/apps */
  assert.doesNotMatch(text, /factory-sim-|"source"|"repo"|"ref"|@[0-9a-f]{7}/);
});

test('config errors name the entry', () => {
  assert.throws(() => parseConfig({ sims: [] }), /non-empty/);
  assert.throws(() => parseConfig({ sims: [{ app: 'x' }, { app: 'x' }] }), /listed twice/);
  assert.throws(() => parseConfig({ sims: [{ app: 'x', calls: { d: [{ method: 'GET', path: 'no-slash' }] } }] }), /calls\.d/);
  assert.throws(() => parseConfig({ sims: [{ app: 'x', extra: [{ kind: 'http' }] }] }), /id and a kind/);
  assert.throws(() => parseConfig({ sims: [{ app: 'x', startTimeoutSec: -1 }] }), /startTimeoutSec/);
});

test('an entry runs from sims/apps/<id> of this checkout; the old per-repo fields are refused', () => {
  const [a] = parseConfig({ sims: [{ app: 'openprotocol-torque' }] });
  assert.deepEqual(a, { repo: 'apps/openprotocol-torque', ref: 'HEAD', app: 'openprotocol-torque', calls: {}, extra: [], startTimeoutSec: 120 });
  assert.throws(() => parseConfig({ sims: [{ app: 'Bad/Id' }] }), /sims\[0\]: app must be a folder name/);
  assert.throws(() => parseConfig({ sims: [{ repo: 'factory-sim-x', ref: 'main' }] }), /sims\[0\]: repo is from the per-simulator repos/);
  assert.throws(() => parseConfig({ sims: [{ app: 'x', ref: 'main' }] }), /ref is from the per-simulator repos/);
  assert.throws(() => parseConfig({ sims: [{ app: 'x', source: 'factory-sim-x@abc1234' }] }), /source is from the per-simulator repos/);
});

test('${NAME} comes from the simulator env, and a missing one is an error', () => {
  assert.deepEqual(subst({ a: 'h:${P}', b: ['${P}'], n: 3 }, { P: '9126' }), { a: 'h:9126', b: ['9126'], n: 3 });
  assert.throws(() => subst('${NOPE}', {}), /NOPE/);
});

/* a package as package-data.json holds it: device records, and subscriptions in a flow's setContext */
const subsList = [
  { id: 'sims.dev1.A', configuration: { address: 0, length: 4, registerType: 'Input Register' }, deviceGatewayDeviceId: 'sims-gateway.dev1', deviceSubscriptionTypeId: 'modbusValues' },
  { id: 'sims.ua.N', configuration: { nodes: ['ns=1;s=A', 'ns=1;s=B'] }, deviceGatewayDeviceId: 'sims-gateway.ua', deviceSubscriptionTypeId: 'nodeValues' },
  { id: 'sims.plc.T', configuration: { tag: 'Line.Speed', type: 'REAL' }, deviceGatewayDeviceId: 'sims-gateway.plc', deviceSubscriptionTypeId: 'tagValues' },
  { id: 'sims.mq.S', configuration: { topics: ['spBv1.0/#'] }, deviceGatewayDeviceId: 'sims-gateway.mq', deviceSubscriptionTypeId: 'mqttTopics' }
];
const pkg = {
  data: [{ modelName: 'Device', payload: [
    { id: 'dev1', deviceDriverId: 'modbusTCP', configuration: { host: 'host.docker.internal', port: 5593 } },
    { id: 'ua', deviceDriverId: 'opcuaClient', configuration: { endpoint: 'opc.tcp://host.docker.internal:4841/UA/X', securityMode: 'None', securityPolicy: 'None' } },
    { id: 'plc', deviceDriverId: 'ethernetIpPlc', configuration: { ip: '198.18.0.31', slot: 0 } },
    { id: 'mq', deviceDriverId: 'mqttClient', configuration: { brokerUrl: 'mqtt://mqtt-broker:1883' } },
    { id: 'web', deviceDriverId: 'HTTPClient', configuration: { baseUrl: 'http://host.docker.internal:8071', headers: { Accept: 'application/json' } } },
    { id: 'ingest', deviceDriverId: 'HTTPClient', configuration: { baseUrl: 'http://127.0.0.1:5743' } },
    { id: 'srv', deviceDriverId: 'HTTPServer', configuration: { port: 5743 } },
    { id: 'tq', deviceDriverId: 'tcpSocket', configuration: { host: 'host.docker.internal', port: 4545, dataFlowId: 'simsTorqueOpenProtocol' } }
  ] }],
  dataFlows: [
    { header: { name: 'subs' }, version: { flow: { nodes: [{ type: 'setContext', data: { transform: `{ "want": [$filter(${JSON.stringify(subsList)}, function($s){ true })] }` } }] } } },
    { header: { name: 'poll' }, version: { flow: { nodes: [
      { type: 'executeDeviceFunction V2', data: { deviceIdTransform: '"web"', functionIdTransform: '"HTTPRequest"', requestTransform: { type: '"POST"', path: '"/v1/objects/value"', data: '{"elementIds":["a"]}', responseType: '"json"' } } },
      { type: 'executeDeviceFunction V2', data: { deviceIdTransform: '"web"', functionIdTransform: '"HTTPRequest"', requestTransform: { type: '"POST"', path: '"/x/" & machine', responseType: '"text"' } } },
      { type: 'executeDeviceFunction V2', data: { deviceIdTransform: '"web"', functionIdTransform: '"HTTPRequest"', requestTransform: { type: '"POST"', path: '"/v1/objects/value"', data: '{"elementIds":["a"]}', responseType: '"json"' } } }
    ] } } }
  ]
};

test('subscriptions come from the subscriptions flow (and from package records)', () => {
  assert.deepEqual(packageSubscriptions(pkg).map(s => s.id), subsList.map(s => s.id));
  const recs = { data: [{ modelName: 'DeviceSubscription', payload: [subsList[0]] }], dataFlows: [] };
  assert.deepEqual(packageSubscriptions(recs).map(s => s.id), ['sims.dev1.A']);
});

test('literal HTTP calls of a device: JSONata-built paths are left out, repeats once', () => {
  assert.deepEqual(literalCalls(pkg, 'web'), [{ method: 'POST', path: '/v1/objects/value', body: { elementIds: ['a'] }, expect: 'json', flow: 'poll' }]);
  assert.deepEqual(literalCalls(pkg, 'nope'), []);
});

test('a plan reads every package device the way its driver reaches it', () => {
  const { devices, problems } = planFor({ cfg: { calls: { mq: [{ method: 'POST', port: '${UI_PORT}', path: '/api/ask' }] }, extra: [] }, simJson: { fuuz: { package: 'P', packageVersion: '1.0.0' } }, pkg, env: { UI_PORT: '7053' } });
  assert.deepEqual(problems, []);
  const by = Object.fromEntries(devices.map(d => [d.id, d]));
  assert.deepEqual(by.dev1.blocks, [{ registerType: 'Input Register', address: 0, length: 4 }]);
  assert.equal(by.dev1.kind, 'modbus'); assert.equal(by.dev1.target, 'host.docker.internal:5593'); assert.equal(by.dev1.unitId, 1);
  assert.deepEqual(by.ua.nodes, ['ns=1;s=A', 'ns=1;s=B']);
  assert.deepEqual(by.plc.tags, [{ tag: 'Line.Speed', type: 'REAL' }]); assert.equal(by.plc.ip, '198.18.0.31');
  assert.deepEqual(by.mq.subs, [{ id: 'sims.mq.S', topics: ['spBv1.0/#'] }]);
  assert.deepEqual(by.mq.calls, [{ method: 'POST', port: '7053', path: '/api/ask' }]);
  assert.equal(by.web.kind, 'http'); assert.equal(by.web.calls.length, 1);
  assert.equal(by.ingest.kind, 'local'); assert.equal(by.srv.kind, 'local');
  assert.equal(by.tq.kind, 'openprotocol');
});

test('a plan names what it cannot test instead of skipping it', () => {
  const bare = { data: [{ modelName: 'Device', payload: [{ id: 'h', deviceDriverId: 'HTTPClient', configuration: { baseUrl: 'http://host.docker.internal:9' } }, { id: 'z', deviceDriverId: 'zigbee', configuration: {} }] }], dataFlows: [] };
  const { problems } = planFor({ cfg: { calls: { ghost: [{ method: 'GET', path: '/' }] }, extra: [] }, simJson: {}, pkg: bare, env: {} });
  assert.ok(problems.some(p => /h: no HTTP call known/.test(p)));
  assert.ok(problems.some(p => /no client for driver zigbee/.test(p)));
  assert.ok(problems.some(p => /calls\.ghost/.test(p)));
  assert.match(planFor({ cfg: { calls: {}, extra: [] }, simJson: { fuuz: { package: 'X', packageVersion: '1.0.0' } }, pkg: null, env: {} }).problems.join(), /X@1\.0\.0, not found/);
});

test('extras take the simulator env, and basic auth from a USER:password list', () => {
  const { devices } = planFor({
    cfg: { calls: {}, extra: [{ id: 'o', kind: 'http', baseUrl: 'http://host.docker.internal:${PORT}', basicAuthFromEnv: 'USERS', calls: [] }, { id: 'z', kind: 'zpl', host: 'host.docker.internal', port: '${PROTOCOL_PORT}' }] },
    simJson: {}, pkg: null, env: { PORT: '8122', USERS: 'U1:pw:full,U2:pw:read', PROTOCOL_PORT: '9126' }
  });
  assert.equal(devices[0].baseUrl, 'http://host.docker.internal:8122');
  assert.equal(devices[0].headers.Authorization, 'Basic ' + Buffer.from('U1:pw').toString('base64'));
  assert.equal(devices[1].port, 9126); assert.equal(devices[1].target, 'host.docker.internal:9126');
});

test('the start command is the app\'s: node <file> from scripts.start, else main', () => {
  assert.deepEqual(startCommand({ scripts: { start: 'node src/main.ts' } }), ['src/main.ts']);
  assert.deepEqual(startCommand({ scripts: { start: 'vite' }, main: 'src/x.mjs' }), ['src/x.mjs']);
  assert.throws(() => startCommand({}), /no start script/);
});

test('ports listen on 127.0.0.1 or on the fixed address the env binds', () => {
  assert.deepEqual(listenHosts({ L83E_BIND_HOST: '198.18.0.31', L83E_ADVERTISE_IP: '198.18.0.31', L330ER_BIND_HOST: '198.18.0.32', PORT: '1' }), ['127.0.0.1', '198.18.0.31', '198.18.0.32']);
  assert.deepEqual(listenHosts({ HISTORIAN_BIND: '0.0.0.0' }), ['127.0.0.1']);
});

test('a simulator\'s children are its whole tree, younger than their parent (Windows keeps a dead parent\'s pid)', () => {
  const t = new Map([[10, { ppid: 1, start: 100, name: 'node.exe' }], [11, { ppid: 10, start: 101, name: 'influxdb3.exe' }], [12, { ppid: 10, start: 102, name: 'node.exe' }],
    [13, { ppid: 12, start: 103, name: 'x.exe' }], [20, { ppid: 10, start: 50, name: 'git.exe' }]]);
  assert.deepEqual(descendants(10, t), [{ pid: 11, name: 'influxdb3.exe', start: 101 }, { pid: 12, name: 'node.exe', start: 102 }, { pid: 13, name: 'x.exe', start: 103 }]);
  assert.deepEqual(descendants(99, t), []);
});

test('trustedCertCount: the files of every pki/trusted/certs in a data folder, a device subfolder included', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sims-e2e-pki-'));
  try {
    const put = (dir, n) => { fs.mkdirSync(path.join(d, dir), { recursive: true }); for (let i = 0; i < n; i++) { fs.writeFileSync(path.join(d, dir, `c${i}.pem`), 'x'); } };
    put('pki/trusted/certs', 2);
    put('nx102/pki/trusted/certs', 3);
    put('nx102/pki/rejected/certs', 4);
    put('other/trusted/certs', 5);
    assert.equal(trustedCertCount(d), 5);
    assert.equal(trustedCertCount(path.join(d, 'missing')), 0);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});
