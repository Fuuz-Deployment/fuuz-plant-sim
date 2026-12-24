/* The Effect Schemas at the edge (src/schemas.ts): env, settings.plant (every preset's included), tag addresses,
   the control API bodies, the PLC/Cmd/Request envelope and the plant state file. main.ts's validateSettings /
   validateAddress / controlPort hand straight to them. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { addressErrors, controlPortOf, decodeBody, decodeEnv, decodePlantState, decodeRequest } from '../src/schemas.ts';
import { controlPort, makeValidateSettings, PLANT_ROOT_DEFAULT, validateAddress } from '../src/main.ts';

const presetsDir = new URL('../presets/', import.meta.url);
const presets = fs.readdirSync(presetsDir).filter(f => f.endsWith('.json')).map(f => ({ f, p: JSON.parse(fs.readFileSync(new URL(f, presetsDir), 'utf8')) }));
const settingsErrors = makeValidateSettings(PLANT_ROOT_DEFAULT);

test('env: defaults, values, and a bad value refused at start', () => {
  const d = decodeEnv({});
  assert.deepEqual(d, {
    port: 4862, resourcePath: '/UA/PlantSim', altHosts: [], advertised: [], advertiseHost: 'localhost', advertisePort: 4862, advertiseControlPort: 4863,
    pkiDir: null, controlPort: 4863, uiHost: '0.0.0.0', plantRoot: null, plantStateFile: null, qdbHttp: null, autoMes: false,
    defaultPlant: null, defaultSize: null, seed: null
  });
  assert.deepEqual(decodeEnv({ PROTOCOL_PORT: '', OPCUA_PATH: '', ADVERTISE_PORT: '', PKI_DIR: '', QDB_HTTP: '', UI_HOST: '' }), d);
  const e = decodeEnv({
    OPCUA_PORT: '4870', OPCUA_PATH: '/UA/Coil', OPCUA_ALT_HOSTS: ' pc1, pc1.tail.ts.net ,,', ADVERTISE_HOST: '198.18.0.41',
    OPCUA_ADVERTISED_ENDPOINTS: 'opc.tcp://localhost:4871/UA/Coil, opc.tcp://localhost:4871/UA/Coil,opc.tcp://[::1]:4872', PKI_DIR: 'C:\\sims\\pki',
    CONTROL_PORT: '4999', UI_HOST: '127.0.0.1', QDB_HTTP: 'http://questdb:9000', AUTO_MES: '1', DEFAULT_PLANT: 'steel-processing', DEFAULT_SIZE: 'M', SEED: '7',
    PLANT_ROOT: '/plant', PLANT_STATE_FILE: '/data/plant.json'
  });
  assert.equal(e.port, 4870);
  assert.equal(e.resourcePath, '/UA/Coil');
  assert.deepEqual(e.altHosts, ['pc1', 'pc1.tail.ts.net']);
  assert.deepEqual(e.advertised, ['opc.tcp://localhost:4871/UA/Coil', 'opc.tcp://[::1]:4872']);
  assert.equal(e.advertisePort, 4870);
  assert.equal(e.controlPort, 4999);
  assert.equal(e.advertiseControlPort, 4999);
  assert.equal(e.uiHost, '127.0.0.1');
  assert.equal(e.qdbHttp, 'http://questdb:9000');
  assert.equal(e.autoMes, true);
  assert.deepEqual([e.defaultPlant, e.defaultSize, e.seed, e.plantRoot, e.plantStateFile, e.pkiDir], ['steel-processing', 'M', '7', '/plant', '/data/plant.json', 'C:\\sims\\pki']);
  assert.equal(decodeEnv({ PROTOCOL_PORT: '4862', OPCUA_PORT: '4870' }).port, 4862);
  assert.equal(decodeEnv({ PROTOCOL_PORT: '4891', ADVERTISE_PORT: '4999' }).advertisePort, 4999);
  assert.equal(decodeEnv({ AUTO_MES: 'true' }).autoMes, false);
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: 'abc' }), /PROTOCOL_PORT must be a TCP port/);
  assert.throws(() => decodeEnv({ OPCUA_PORT: '70000' }), /OPCUA_PORT/);
  assert.throws(() => decodeEnv({ ADVERTISE_PORT: '-1' }), /ADVERTISE_PORT/);
  assert.throws(() => decodeEnv({ ADVERTISE_CONTROL_PORT: 'x' }), /ADVERTISE_CONTROL_PORT/);
  assert.throws(() => decodeEnv({ ADVERTISE_HOST: 'a b' }), /ADVERTISE_HOST/);
  assert.throws(() => decodeEnv({ OPCUA_PATH: 'UA/PlantSim' }), /OPCUA_PATH must be a resource path starting with \//);
  assert.throws(() => decodeEnv({ OPCUA_ALT_HOSTS: 'pc1,bad host' }), /OPCUA_ALT_HOSTS/);
  assert.throws(() => decodeEnv({ OPCUA_ADVERTISED_ENDPOINTS: 'opc.tcp://localhost:4863/UA,not a url' }), /OPCUA_ADVERTISED_ENDPOINTS/);
  assert.throws(() => decodeEnv({ CONTROL_PORT: 'maybe' }), /CONTROL_PORT must be a TCP port 0-65535, or off/);
  assert.throws(() => decodeEnv({ QDB_HTTP: 'questdb:9000' }), /QDB_HTTP must be an http/);
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: 'x', OPCUA_PATH: 'y' }), /PROTOCOL_PORT.*; OPCUA_PATH/);
});

test('env: CONTROL_PORT off spellings (controlPort() as before)', () => {
  for (const v of ['', '0', 'off', 'OFF', ' false ', 'False']) {
    assert.equal(controlPortOf(v), 0, JSON.stringify(v));
    assert.equal(controlPort({ CONTROL_PORT: v }), 0);
    assert.equal(decodeEnv({ CONTROL_PORT: v }).controlPort, 0);
  }
  assert.equal(controlPort({}), 4863);
  assert.equal(controlPort({ CONTROL_PORT: ' 4900 ' }), 4900);
  assert.equal(decodeEnv({ CONTROL_PORT: '0' }).advertiseControlPort, 0);
});

test('settings: every preset passes, and the address of every preset tag', () => {
  assert.ok(presets.length >= 3);
  for (const { f, p } of presets) {
    assert.ok(p.settings?.plant, f + ' selects a plant');
    assert.deepEqual(settingsErrors(p.settings), [], f);
    for (const t of p.tags) { assert.deepEqual(validateAddress(t), [], `${f} ${t.id}`); }
  }
  assert.deepEqual(settingsErrors({}), []);
  assert.deepEqual(settingsErrors({ plant: undefined, other: 1 }), []);
});

test('settings.plant: each bad value named (messages and order as before)', () => {
  const plantObject = ['plant must be an object { type, size, seed? }'];
  assert.deepEqual(settingsErrors({ plant: null }), plantObject);
  assert.deepEqual(settingsErrors({ plant: [] }), plantObject);
  assert.deepEqual(settingsErrors({ plant: 'steel-processing' }), plantObject);
  assert.deepEqual(settingsErrors({ plant: { type: 'steel-processing', size: 'S', seed: 3 } }), []);
  assert.deepEqual(settingsErrors({ plant: { type: 'steel-processing', size: 'M', seed: 'abc' } }), []);
  assert.deepEqual(settingsErrors({ plant: { type: 'steel-processing', size: 'XL' } }), ['plant.size must be S, M or L', 'plant type steel-processing has no size XL']);
  assert.deepEqual(settingsErrors({ plant: { type: 'steel-processing' } }), ['plant.size must be S, M or L']);
  const bad = settingsErrors({ plant: { type: 'nope', size: 'S', colour: 'red', seed: '' } });
  assert.equal(bad.length, 3);
  assert.equal(bad[0], 'plant.colour is not a plant setting (type, size, seed)');
  assert.match(bad[1], /^plant\.type must be one of .*steel-processing/);
  assert.equal(bad[2], 'plant.seed must be a number or a string');
  assert.deepEqual(settingsErrors({ plant: { type: 'steel-processing', size: 'S', seed: true } }), ['plant.seed must be a number or a string']);
});

test('addresses: path segments separated by /', () => {
  const msg = ['path must be segments separated by / (no empty segments)'];
  for (const a of [undefined, null, {}, { path: '' }, { path: 'ENT-ACME' }, { path: 'ENT-ACME/SITE-DETROIT/RF01/PLC/Heartbeat' }, { path: 'A/B C/D' }, { path: undefined }]) {
    assert.deepEqual(addressErrors(a), [], JSON.stringify(a));
  }
  for (const a of [{ path: '/A' }, { path: 'A/' }, { path: 'A//B' }, { path: ' A' }, { path: 3 }, { path: null }, { path: ['A'] }]) {
    assert.deepEqual(addressErrors(a), msg, JSON.stringify(a));
    assert.deepEqual(validateAddress({ address: a }), msg);
  }
  assert.deepEqual(validateAddress({}), []);
});

test('command mailbox: the {seq, code, type, payload} envelope', () => {
  assert.deepEqual(decodeRequest({ seq: 4, code: 'C1', type: 'Start', payload: { a: 1 } }), { seq: 4, code: 'C1', type: 'Start', payload: { a: 1 } });
  assert.deepEqual(decodeRequest({ seq: '12' }), { seq: 12, code: null, type: '', payload: {} });
  assert.deepEqual(decodeRequest({ seq: 1, payload: 'x', type: 7 }), { seq: 1, code: null, type: '7', payload: {} });
  assert.deepEqual(decodeRequest({ seq: 1, payload: [1] }).payload, [1]);
  for (const r of [null, 5, 'x', {}, { seq: 'a' }, { seq: Infinity }, { seq: undefined }, { seq: {} }, { seq: null }, { seq: '' }, { seq: [3] }, { seq: 0 }, { seq: -1 }, { seq: 1.5 }, { seq: 4294967296 }]) { assert.equal(decodeRequest(r), null, JSON.stringify(r)); }
  assert.equal(decodeRequest({ seq: 4294967295 }).seq, 4294967295);
});

test('control API bodies: required fields (messages as before), a non-object refused', () => {
  const err = (kind, body) => { try { decodeBody(kind, body); return null; } catch (e) { return [e.status, e.message]; } };
  assert.deepEqual(err('inject', { machine: 'RF01', failureMode: 'BEARING', startP: 0.5 }), null);
  assert.deepEqual(decodeBody('inject', { machine: 'RF01', failureMode: 'BEARING', extra: 1 }), { machine: 'RF01', failureMode: 'BEARING' });
  assert.deepEqual(err('inject', { machine: 'RF01' }), [400, 'machine and failureMode are required']);
  assert.deepEqual(err('inject', { machine: '', failureMode: 'X' }), [400, 'machine and failureMode are required']);
  assert.deepEqual(err('inject', { machine: 3, failureMode: 'X' }), [400, 'machine and failureMode are required']);
  assert.deepEqual(err('clear', {}), [400, 'machine is required']);
  assert.deepEqual(err('clear', { machine: 'RF01', failureMode: null }), null);
  assert.deepEqual(err('command', { payload: {} }), [400, 'type is required']);
  assert.deepEqual(decodeBody('command', { type: 'Start', payload: { a: 1 }, code: 'C' }), { type: 'Start', payload: { a: 1 }, code: 'C' });
  assert.deepEqual(err('roof', { value: 1 }), [400, 'action is required']);
  assert.deepEqual(err('roof', { action: 'estop', value: true }), null);
  for (const kind of ['plant', 'params', 'sensorFault', 'mode', 'backfill']) { assert.deepEqual(err(kind, {}), null, kind); }
  for (const b of [null, [], 5, 'x']) { assert.deepEqual(err('inject', b), [400, 'body must be a JSON object'], JSON.stringify(b)); }
});

test('plant state file: what LiveSim.persist() writes, else ignored', () => {
  const st = { type: 'steel-processing', size: 'S', seed: 20261004, appliedAt: '2026-12-01T00:00:00.000Z', faultRate: 1, noise: 1, simTime: 1764547200000, modes: { RF01: 'mesDriven' }, seqs: { RF01: { facts: 3, events: 9, cmdLastSeq: 2, clean: true } } };
  assert.deepEqual(decodePlantState(st), st);
  assert.deepEqual(decodePlantState({}), {});
  for (const bad of [null, 'x', 3, { type: 3 }, { simTime: 'soon' }, { modes: { RF01: 1 } }, { seqs: { RF01: { facts: 'a' } } }]) { assert.equal(decodePlantState(bad), null, JSON.stringify(bad)); }
});
