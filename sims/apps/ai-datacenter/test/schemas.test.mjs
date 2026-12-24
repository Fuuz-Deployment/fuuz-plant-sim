/* The Effect Schemas at the edge: env, settings, tag addresses, Modbus request fields, Prometheus query parameters. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { decodeEnv, settingsErrors, addressErrors, readQuantityError, writeMultipleError, decodePromQuery } from '../src/schemas.ts';
import { validateAddress, validateSettings } from '../src/main.ts';

const presetsDir = new URL('../presets/', import.meta.url);
const presets = fs.readdirSync(presetsDir).filter(f => f.endsWith('.json')).map(f => [f, JSON.parse(fs.readFileSync(new URL(f, presetsDir), 'utf8'))]);
const DEFAULT_PORTS = { modbus: 502, dcgm: 9400, prom: 9090, redfish: 80, slurm: 6820 };

test('env: defaults, empty values mean the default, the shipped install env passes', () => {
  assert.deepEqual(decodeEnv({}), { ports: DEFAULT_PORTS, advertiseHost: 'localhost', advertise: { modbus: '502', dcgm: '9400', prom: '9090', redfish: '80', slurm: '6820' } });
  assert.deepEqual(decodeEnv({ PROTOCOL_PORT: '', DCGM_PORT: '', ADVERTISE_HOST: '', ADVERTISE_PROM_PORT: '' }), decodeEnv({}));
  const sim = JSON.parse(fs.readFileSync(new URL('../install/sim.json', import.meta.url), 'utf8'));
  assert.deepEqual(decodeEnv(sim.env), {
    ports: { modbus: 5581, dcgm: 9481, prom: 9491, redfish: 8481, slurm: 6881 }, advertiseHost: 'localhost',
    advertise: { modbus: '5581', dcgm: '9481', prom: '9491', redfish: '8481', slurm: '6881' }
  });
  /* an advertised port is shown as given; 0 = any free port */
  const e = decodeEnv({ PROTOCOL_PORT: '0', ADVERTISE_MODBUS_PORT: '1502', ADVERTISE_HOST: '10.0.0.5' });
  assert.equal(e.ports.modbus, 0);
  assert.equal(e.advertise.modbus, '1502');
  assert.equal(e.advertiseHost, '10.0.0.5');
  /* what Number() and server.listen() took before still works */
  assert.equal(decodeEnv({ SLURM_PORT: ' 6820 ' }).ports.slurm, 6820);
});

test('env: each bad value is named, all at once', () => {
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: 'abc' }), /PROTOCOL_PORT must be a TCP port 0-65535/);
  assert.throws(() => decodeEnv({ DCGM_PORT: '70000' }), /DCGM_PORT must be a TCP port/);
  assert.throws(() => decodeEnv({ REDFISH_PORT: '-1' }), /REDFISH_PORT must be a TCP port/);
  assert.throws(() => decodeEnv({ PROM_PORT: '80.5' }), /PROM_PORT must be a TCP port/);
  assert.throws(() => decodeEnv({ ADVERTISE_SLURM_PORT: 'x' }), /ADVERTISE_SLURM_PORT must be a TCP port/);
  assert.throws(() => decodeEnv({ ADVERTISE_HOST: 'a b' }), /ADVERTISE_HOST must be a host name or address/);
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: 'x', ADVERTISE_HOST: 'http://x' }), e => /PROTOCOL_PORT/.test(e.message) && /ADVERTISE_HOST/.test(e.message));
});

test("settings: every preset's settings pass", () => {
  assert.ok(presets.length > 0);
  for (const [f, cfg] of presets) {
    assert.deepEqual(settingsErrors(cfg.settings), [], f);
    assert.deepEqual(validateSettings(cfg.settings, cfg), [], f);
  }
});

test('settings: absent keys are their default; numeric strings pass; each bad value keeps its message, in order', () => {
  assert.deepEqual(settingsErrors({}), []);
  assert.deepEqual(settingsErrors(null), []);
  assert.deepEqual(settingsErrors({ trainingRacks: '2', checkpointS: '60', blockedTray: '', xidGpu: '', unmapped: 'exception' }), []);
  assert.deepEqual(settingsErrors({
    trainingRacks: 5, checkpointEveryMin: 0, checkpointS: -1, restartS: 'x', iterationS: null,
    cduALeak: 'yes', slurmRequireToken: 1, blockedTray: 'r05-ct01', xidGpu: 'r03-ct11', unmapped: 'ffff'
  }), [
    'trainingRacks must be 0..4', 'checkpointEveryMin must be > 0', 'checkpointS must be > 0', 'restartS must be > 0', 'iterationS must be > 0',
    'cduALeak must be true or false', 'slurmRequireToken must be true or false',
    'blockedTray must look like r02-ct07', 'xidGpu must look like r03-ct11:2', 'unmapped must be zero or exception'
  ]);
  assert.deepEqual(settingsErrors({ trainingRacks: 2.5 }), ['trainingRacks must be 0..4']);
  assert.deepEqual(settingsErrors({ gpuShutdownC: 1e6 }), ['gpuShutdownC must be 30..150']);
  assert.deepEqual(settingsErrors({ gpuSlowdownC: 100, gpuShutdownC: 95 }), ['gpuShutdownC must be above gpuSlowdownC']);
  assert.deepEqual(settingsErrors({ outdoorMeanC: 500 }), ['outdoorMeanC must be -60..60']);
  assert.equal(settingsErrors({ checkpointS: Infinity }).length, 1);
  /* an explicit null / undefined replaces the default and is judged as such */
  assert.deepEqual(settingsErrors({ trainingRacks: null }), []);
  assert.deepEqual(settingsErrors({ trainingRacks: undefined, leakAutoIsolate: undefined }), ['trainingRacks must be 0..4', 'leakAutoIsolate must be true or false']);
});

test('addresses: internal / empty table is not checked; every field keeps its message, in order', () => {
  const [, cfg] = presets[0];
  for (const t of cfg.tags) { assert.deepEqual(validateAddress(t), [], t.id); }
  assert.deepEqual(validateAddress({ id: 'X', address: { table: 'internal', address: 'x' } }), []);
  assert.deepEqual(validateAddress({ id: 'X', address: {} }), []);
  assert.deepEqual(validateAddress({ id: 'X' }), []);
  assert.deepEqual(addressErrors({ table: 'inputRegister', address: '12', format: 'uint32', scale: '10' }), []);
  assert.deepEqual(addressErrors({ table: 'holdingRegister', address: 0, format: '' }), []);
  assert.deepEqual(addressErrors({ table: 'coil', address: 65535, format: 'float', scale: 0 }), [
    'table must be inputRegister, holdingRegister or internal', 'address must be 0..65534', 'format must be int16, uint16, uint32', 'scale must be > 0'
  ]);
  assert.deepEqual(addressErrors({ table: 'inputRegister' }), ['address must be 0..65534']);
  assert.deepEqual(addressErrors({ table: 'inputRegister', address: 1.5, scale: null }), ['address must be 0..65534', 'scale must be > 0']);
  assert.deepEqual(validateAddress({ id: 'X', arrayLength: 4, address: { table: 'inputRegister', address: 3 } }), ['array tags are not mapped to Modbus']);
});

test('Modbus requests: FC 3/4 quantity, FC 16 quantity / byte count', () => {
  assert.equal(readQuantityError(1), null);
  assert.equal(readQuantityError(125), null);
  assert.equal(readQuantityError(0), 'quantity 0');
  assert.equal(readQuantityError(126), 'quantity 126');
  assert.equal(writeMultipleError({ qty: 2, byteCount: 4, pduLength: 10 }), null);
  assert.equal(writeMultipleError({ qty: 123, byteCount: 246, pduLength: 252 }), null);
  for (const w of [{ qty: 0, byteCount: 0, pduLength: 6 }, { qty: 124, byteCount: 248, pduLength: 254 }, { qty: 2, byteCount: 3, pduLength: 9 }, { qty: 2, byteCount: 4, pduLength: 9 }]) {
    assert.equal(writeMultipleError(w), 'bad quantity / byte count', JSON.stringify(w));
  }
});

test('Prometheus /api/v1/query: query required and non-empty, time optional (first value of each)', () => {
  assert.deepEqual(decodePromQuery(new URLSearchParams('query=up&time=1700000000')), { ok: true, value: { query: 'up', time: '1700000000' } });
  assert.deepEqual(decodePromQuery(new URLSearchParams('query=a&query=b')), { ok: true, value: { query: 'a', time: null } });
  assert.equal(decodePromQuery(new URLSearchParams('query=a&time=2026-01-15T08:00:00Z')).ok, true);
  assert.deepEqual(decodePromQuery(new URLSearchParams('query=a&time=soon')), { ok: false, error: 'invalid parameter "time": cannot parse "soon" to a valid timestamp' });
  const empty = { ok: false, error: 'invalid parameter "query": empty query' };
  assert.deepEqual(decodePromQuery(new URLSearchParams('')), empty);
  assert.deepEqual(decodePromQuery(new URLSearchParams('query=')), empty);
});
