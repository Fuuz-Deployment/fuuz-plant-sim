/*
 * The NJ/NX built-in OPC UA server, driven by node-opcua's client (what the Fuuz gateway's opcuaClient
 * driver bundles), cross-checked with the Modbus face.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as opcua from 'node-opcua';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { main } from '../src/main.ts';
import { start, ua, until, sleep, settled, portOpen, f32, OPERATOR, OBSERVER, disposeClients, disposeClient, clientCertificateBase64 } from './lib.mjs';
import { openHandles } from '../../../tools/proc-stats.mjs';

const { StatusCodes, DataType, AttributeIds, TimestampsToReturn, MessageSecurityMode } = opcua;
let nx, nj;
before(async () => { [nx, nj] = await Promise.all([start('omron-nx102-9000'), start('omron-nj501-1500')]); });
after(async () => { await Promise.all([nx, nj].map(p => p?.stop())); await disposeClients(); });

const N = s => `ns=4;s=${s}`;

test('endpoints: opc.tcp://host:port/ with Basic256Sha256 and both Aes policies, Sign and SignAndEncrypt, no None; user name tokens only', async () => {
  const c = await ua(nx);
  try {
    const eps = await c.client.getEndpoints();
    assert.ok(eps.every(e => /^opc\.tcp:\/\/[^/]+:\d+\/$/.test(e.endpointUrl)), eps[0].endpointUrl);
    const combos = new Set(eps.map(e => `${e.securityPolicyUri.split('#')[1]}/${MessageSecurityMode[e.securityMode]}`));
    assert.deepEqual([...combos].sort(), ['Aes128_Sha256_RsaOaep/Sign', 'Aes128_Sha256_RsaOaep/SignAndEncrypt', 'Aes256_Sha256_RsaPss/Sign', 'Aes256_Sha256_RsaPss/SignAndEncrypt', 'Basic256Sha256/Sign', 'Basic256Sha256/SignAndEncrypt']);
    const tokens = new Set(eps.flatMap(e => e.userIdentityTokens.map(t => opcua.UserTokenType[t.tokenType])));
    assert.ok(tokens.has('UserName'));
    assert.ok(!tokens.has('Anonymous'), 'anonymous prohibited (default since unit 1.43)');
    assert.ok(!tokens.has('Certificate'), 'no X.509 user tokens');
  } finally { await c.close(); }
  await assert.rejects(ua(nx, { anonymous: true }), 'anonymous session refused');
  await assert.rejects(ua(nx, { user: { userName: 'fuuzgw', password: 'wrong-password' } }), 'bad password refused');
  await assert.rejects(ua(nx, { mode: 'None', policy: 'None' }), 'no None endpoint');
});

test('address space: Objects > DeviceSet > Configuration > Resources > <Controller> {DeviceStatus, GlobalVars, NumOfVars}, also under Objects; namespaces; BuildInfo', async () => {
  const c = await ua(nx, { mode: 'Sign', policy: 'Aes128_Sha256_RsaOaep' });
  try {
    const nsArr = await c.value('i=2255');
    assert.equal(nsArr[4], 'urn:OMRON:NxOpcUaServer:FactoryAutomation');
    assert.equal(nsArr[3], 'http://PLCopen.org/OpcUa/IEC61131-3/');
    const objs = (await c.session.browse('i=85')).references.map(r => r.browseName.name);
    assert.ok(objs.includes('DeviceSet') && objs.includes('FlowWrap1'), objs.join(','));
    const path = await c.session.translateBrowsePath(opcua.makeBrowsePath('i=85', '/4:DeviceSet/4:Configuration/4:Resources/4:FlowWrap1/4:GlobalVars/4:FW_PackRate'));
    assert.equal(path.statusCode, StatusCodes.Good);
    assert.equal(path.targets[0].targetId.toString(), N('FW_PackRate'));
    const ctrl = (await c.session.browse(N('FlowWrap1'))).references.map(r => r.browseName.name);
    for (const k of ['DeviceStatus', 'GlobalVars', 'NumOfValues', 'NumOfVars', 'Programs']) { assert.ok(ctrl.includes(k), k); }
    const gv = (await c.session.browse(N('FlowWrap1/GlobalVars'))).references;
    assert.equal(gv.length, 57);
    assert.equal(await c.value(N('FlowWrap1/NumOfVars')), 57);
    assert.equal(gv.find(r => r.browseName.name === 'FW_OEE').displayName.text, 'FW_OEE', 'DisplayName = BrowseName = variable name');
    assert.equal(await c.value(N('FlowWrap1/DeviceStatus/Mode')), 'RUN');
    assert.equal(await c.value(N('FlowWrap1/DeviceStatus/ErrorStatus')), 'NoError');
    assert.equal(await c.value('i=2263'), 'OMRON Corporation');
    assert.equal(await c.value('i=2261'), 'NX102-9000');
    assert.equal(await c.value('i=2264'), '1.68');
  } finally { await c.close(); }
});

test('data types follow the type map; values match the Modbus face', async () => {
  const c = await ua(nx);
  nx.sim.setDevice({ run: 'stop' }); nx.sim.setSettings({ whenStopped: 'serve' });
  try {
    await sleep(100);
    const want = { FW_State: 'Int16', FW_AlarmCode: 'UInt16', FW_PackRate: 'Float', FW_TotalCount: 'UInt32', FW_EnergyTotal: 'Double', FW_CycleTime: 'Double', FW_AlarmText: 'String', FW_ShiftStart: 'DateTime', Sts_Running: 'Boolean', FW_AlarmWords: 'UInt16', FW_HeaterOutput: 'Float' };
    for (const [v, type] of Object.entries(want)) { assert.equal(DataType[(await c.read(N(v))).value.dataType], type, v); }
    const hr = (await (await nx.mb()).readHoldingRegisters(0, 30)).data;
    assert.equal(await c.value(N('FW_PackRate')), f32(hr, 4));
    assert.equal(await c.value(N('FW_State')), hr[0]);
    assert.equal((await c.value(N('FW_HeaterOutput'))).length, 4);
    assert.equal(await c.value(N('FW_HeaterOutput[2]')), nx.sim.get('FW_HeaterOutput').value[2], 'expanded array element');
    assert.equal((await c.value(N('FW_ShiftStart'))).getTime(), nx.sim.get('FW_ShiftStart').value);
  } finally { nx.sim.setSettings({ whenStopped: 'silent' }); nx.sim.setDevice({ run: 'run' }); await c.close(); }
});

test('writes: Operator writes a setpoint (seen on Modbus); Observer gets BadUserAccessDenied; program outputs are overwritten; Constant is read only', async () => {
  const op = await ua(nx, { user: OPERATOR });
  const ob = await ua(nx, { user: OBSERVER });
  try {
    assert.equal(await op.write(N('SP_PackRate'), DataType.Float, 87.5), StatusCodes.Good);
    assert.equal(nx.sim.get('SP_PackRate').value, 87.5);
    const hr = (await (await nx.mb()).readHoldingRegisters(100, 2)).data;
    assert.equal(f32(hr, 0), 87.5);
    assert.equal(await op.write(N('FW_ProductName'), DataType.String, 'OAT-BAR 45G CHOC'), StatusCodes.Good);
    assert.equal(await ob.write(N('SP_PackRate'), DataType.Float, 50), StatusCodes.BadUserAccessDenied);
    assert.equal(nx.sim.get('SP_PackRate').value, 87.5);
    const before = nx.sim.get('FW_TotalCount').value;
    assert.equal(await op.write(N('FW_TotalCount'), DataType.UInt32, 0), StatusCodes.Good, 'non-constant globals are writable over OPC UA');
    assert.ok(nx.sim.get('FW_TotalCount').value >= before, 'the program keeps its counter');
    assert.equal(await op.write(N('FW_MachineId'), DataType.String, 'X'), StatusCodes.BadNotWritable);
    assert.equal(await op.write(N('SP_PackRate'), DataType.Float, 110), StatusCodes.Good);
  } finally { await op.close(); await ob.close(); }
});

test('anonymous permitted as Observer can read but not write; as Administrator (old units) can write', async () => {
  nx.sim.setSettings({ anonymous: true });
  await settled(nx);
  await until(async () => { try { const c = await ua(nx, { anonymous: true }); await c.close(); return true; } catch { return false; } }, 15000, 300);
  let c = await ua(nx, { anonymous: true });
  try {
    assert.equal(typeof await c.value(N('FW_PackRate')), 'number');
    assert.equal(await c.write(N('SP_PackRate'), DataType.Float, 99), StatusCodes.BadUserAccessDenied);
  } finally { await c.close(); }
  /* each settings change restarts the OPC UA server; a slow runner (Windows CI) takes well over a second, so wait
     for the new behavior itself rather than a fixed time */
  nx.sim.setSettings({ anonymousRole: 'Administrator' });
  const adminWrite = async () => { try { const a = await ua(nx, { anonymous: true }); try { return await a.write(N('SP_PackRate'), DataType.Float, 99); } finally { await a.close(); } } catch { return null; } };
  assert.equal(await until(async () => (await adminWrite()) === StatusCodes.Good, 15000, 300), true, 'anonymous as Administrator can write');
  nx.sim.write('SP_PackRate', 110, 'ui');
  nx.sim.setSettings({ anonymous: false, anonymousRole: 'Observer' });
  await settled(nx);
  /* back to the default: the operator connects again and anonymous is refused, so the next tests find it up */
  assert.ok(await until(async () => {
    try { const o = await ua(nx); await o.close(); } catch { return false; }
    try { const a = await ua(nx, { anonymous: true }); await a.close(); return false; } catch { return true; }
  }, 15000, 300), 'server back with anonymous prohibited');
});

test('PROGRAM mode and major fault: the server keeps answering, DeviceStatus shows it, values freeze', async () => {
  nx.sim.releaseState();
  const c = await ua(nx);
  try {
    nx.sim.setDevice({ run: 'stop' });
    assert.equal(await c.value(N('FlowWrap1/DeviceStatus/Mode')), 'PROGRAM');
    const frozen = await c.value(N('FW_TotalCount'));
    await sleep(1500);
    assert.equal(await c.value(N('FW_TotalCount')), frozen, 'no counting while the program is stopped');
    nx.sim.setDevice({ run: 'run' });
    assert.equal(await c.value(N('FlowWrap1/DeviceStatus/Mode')), 'RUN');
    nx.sim.raiseAlarm('CTRL_MAJOR');
    assert.equal(await c.value(N('FlowWrap1/DeviceStatus/ErrorStatus')), 'MajorFault');
    assert.equal(await c.value(N('FW_AlarmCode')), 900);
    assert.match(await c.value(N('FW_AlarmText')), /major fault/);
    nx.sim.clearAlarm('CTRL_MAJOR');
    nx.sim.raiseAlarm('CTRL_MINOR');
    assert.equal(await c.value(N('FlowWrap1/DeviceStatus/ErrorStatus')), 'ContinuousError');
    nx.sim.clearAlarm('CTRL_MINOR');
    assert.equal(await c.value(N('FlowWrap1/DeviceStatus/ErrorStatus')), 'NoError');
  } finally { nx.sim.setState('Running', true); await c.close(); }
});

test('subscription delivers changing values (how the gateway monitors nodes)', async () => {
  const c = await ua(nx);
  try {
    const sub = await c.session.createSubscription2({ requestedPublishingInterval: 200, requestedMaxKeepAliveCount: 10, publishingEnabled: true });
    const mi = await sub.monitor({ nodeId: N('FW_TotalCount'), attributeId: AttributeIds.Value }, { samplingInterval: 100, queueSize: 10, discardOldest: true }, TimestampsToReturn.Both);
    const seen = new Set();
    mi.on('changed', dv => seen.add(dv.value.value));
    assert.equal(await until(() => seen.size >= 2, 8000), true);
    await sub.terminate();
  } finally { await c.close(); }
});

test('max 5 sessions: the 6th CreateSession fails', async () => {
  const open = [];
  try {
    for (let i = 0; i < 5; i++) { open.push(await ua(nx)); }
    await assert.rejects(ua(nx), /TooManySessions|session/i);
  } finally { for (const c of open) { await c.close(); } }
});

/* the certificate files in pki/trusted/certs or pki/rejected */
const certDir = (p, folder) => path.join(p.opcua.pkiDir, folder, ...(folder === 'trusted' ? ['certs'] : []));    /* node-opcua-pki: trusted/certs, rejected */
const certFiles = (p, folder) => { const d = certDir(p, folder); return fs.existsSync(d) ? fs.readdirSync(d).filter(f => f.endsWith('.pem') || f.endsWith('.der')) : []; };

test('client certificates "auto": many clients, each with a new certificate, leave pki/trusted and pki/rejected as they were and the open files / handles flat', async () => {
  const connectOnce = async name => { const c = await ua(nx, { pki: name }); try { assert.equal(typeof await c.value(N('FlowWrap1/NumOfVars')), 'number'); } finally { await c.close(); await disposeClient(name); } };
  /* warm-up: the first secured connection sets up what every later one reuses */
  await connectOnce('leak-warmup');
  await sleep(500);
  const trusted0 = certFiles(nx, 'trusted'), rejected0 = certFiles(nx, 'rejected');
  const h0 = openHandles([process.pid]).get(process.pid);
  const N_CLIENTS = 20;
  for (let i = 0; i < N_CLIENTS; i++) { await connectOnce('leak-' + i); }
  await sleep(1500);                                     /* let a watcher on a newly written file be set up, as it was */
  const h1 = openHandles([process.pid]).get(process.pid);
  assert.deepEqual(certFiles(nx, 'trusted'), trusted0, 'auto mode must not write accepted client certificates to pki/trusted');
  assert.deepEqual(certFiles(nx, 'rejected'), rejected0, 'nor to pki/rejected');
  assert.ok(Number.isInteger(h0) && Number.isInteger(h1), `open files / handles: ${h0} -> ${h1}`);
  /* before the fix: one more per certificate on macOS (an open file) and Windows (a handle); some noise allowed */
  assert.ok(h1 - h0 < N_CLIENTS / 2, `open files / handles grew ${h0} -> ${h1} over ${N_CLIENTS} new client certificates`);
});

test('client certificates "trusted": an unknown client certificate is rejected into pki/rejected; moved to pki/trusted, it connects', async () => {
  nx.sim.setSettings({ clientCertificates: 'trusted' });
  await settled(nx);
  try {
    await assert.rejects(ua(nx, { pki: 'unknown-client' }), 'a certificate the server has not seen');
    /* auto mode accepted the shared certificate in memory only, so 'trusted' rejects it too, as a real CPU would */
    await assert.rejects(ua(nx), 'the shared certificate was not written to pki/trusted in auto mode');
    const mine = clientCertificateBase64('shared');
    const dir = certDir(nx, 'rejected');
    const file = await until(() => fs.existsSync(dir) && fs.readdirSync(dir).find(f => fs.readFileSync(path.join(dir, f), 'utf8').replace(/-----[^-]+-----|\s+/g, '').includes(mine)), 5000);
    assert.ok(file, 'the rejected certificate is in pki/rejected');
    fs.renameSync(path.join(dir, file), path.join(certDir(nx, 'trusted'), file));
    const ok = await until(async () => { try { const c = await ua(nx); await c.close(); return true; } catch { return false; } }, 15000, 500);
    assert.ok(ok, 'moved to pki/trusted, the certificate is accepted');
  } finally { nx.sim.setSettings({ clientCertificates: 'auto' }); await settled(nx); }
  const c = await ua(nx);
  await c.close();
});

test('NJ501-1500 persona: same address space, its own controller name and build info', async () => {
  const c = await ua(nj);
  try {
    assert.equal(await c.value('i=2261'), 'NJ501-1500');
    assert.equal(await c.value('i=2264'), '1.67');
    assert.equal(await c.value(N('FlowWrap2/DeviceStatus/Mode')), 'RUN');
    assert.equal(typeof await c.value(N('FW_OEE')), 'number');
  } finally { await c.close(); }
});

test('power off closes 4840 with 502; settings opcua:false closes it; NX1P2 cannot enable OPC UA', async () => {
  const port = nx.opcua.port;
  const f = nx.sim.injectFault({ target: 'device', type: 'powerOff' });
  assert.equal(await until(async () => !(await portOpen(port))), true);
  nx.sim.clearFault(f.id);
  assert.equal(await until(() => portOpen(port), 10000), true);
  nx.sim.setSettings({ opcua: false });
  assert.equal(await until(async () => !(await portOpen(port))), true);
  assert.ok(!JSON.stringify((await nx.api('GET', '/api/meta')).endpoints).includes('opc.tcp'), 'no OPC UA endpoint line');
  nx.sim.setSettings({ opcua: true });
  assert.equal(await until(() => portOpen(port)), true);
  const p = await start('omron-nx1p2-9024dt');
  try {
    assert.equal(p.opcua.running, false);
    assert.throws(() => p.sim.setSettings({ opcua: true }), /no OPC UA server/);
  } finally { await p.stop(); }
});

test('NaN written to a REAL → BadTypeMismatch, the value stays', async () => {
  const op = await ua(nx, { user: OPERATOR });
  try {
    const before = nx.sim.get('SP_PackRate').value;
    assert.equal(await op.write(N('SP_PackRate'), DataType.Float, NaN), StatusCodes.BadTypeMismatch);
    assert.equal(nx.sim.get('SP_PackRate').value, before);
  } finally { await op.close(); }
});

test('start on an OPC UA or Modbus port in use fails', async () => {
  const again = ports => main({ env: { STATE_FILE: path.join(nx.tmp, 'second.json'), UI_PORT: '0', UI_HOST: '127.0.0.1', PRESET: 'omron-nx102-9000' }, handleSignals: false, protocolHost: '127.0.0.1', modbusPort: 0, opcuaPort: 0, ...ports });
  await assert.rejects(again({ opcuaPort: nx.opcua.port }), /EADDRINUSE|in use|listen/i);
  await assert.rejects(again({ modbusPort: nx.modbus.port }), /EADDRINUSE/);
});

test('OPC UA port taken while the power is off: tried again until it is free', async () => {
  const sim = nj.sim, server = nj.opcua, port = nj.opcua.port, squatter = net.createServer();
  const f = sim.injectFault({ target: 'device', type: 'powerOff' });
  try {
    assert.ok(await until(() => !server.running));
    assert.ok(await until(() => new Promise(r => { squatter.once('error', () => r(false)); squatter.listen(port, () => r(true)); })));
    sim.clearFault(f.id);
    assert.ok(await until(() => sim.log.since(0).some(e => /OPC UA server:.*EADDRINUSE/.test(e.summary))), 'logged');
    assert.equal(server.running, false);
    await new Promise(r => squatter.close(r));
    assert.ok(await until(() => server.running), 'listening again');
  } finally { squatter.close(); }
});
