/* The Effect Schemas at the edge: env, settings (every preset's), tag addresses, the dispatch request and the saved jobs file. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { addressErrors, decodeDispatchRequest, decodeEnv, decodeSavedJobs, settingsErrors } from '../src/schemas.ts';

const presetsDir = new URL('../presets/', import.meta.url);
const presets = fs.readdirSync(presetsDir).filter(f => f.endsWith('.json')).map(f => [f, JSON.parse(fs.readFileSync(new URL(f, presetsDir), 'utf8'))]);

test('env: defaults, values, and a bad value refused at start', () => {
  assert.deepEqual(decodeEnv({}), {
    opcuaPort: 4840, advertiseHost: 'localhost', advertisePort: '', plantFloorHost: '', altHosts: '', advertisedUrls: '',
    applicationUri: 'urn:plant-sims:opcua-mes', stateFile: ''
  });
  const e = decodeEnv({ OPCUA_PORT: '4842', ADVERTISE_HOST: 'host.docker.internal', ADVERTISE_PORT: '4843', PLANT_FLOOR_HOST: '198.18.0.12', OPCUA_ALT_HOSTS: 'a, b', OPCUA_ADVERTISED_URLS: 'opc.tcp://x:1,opc.tcp://y:2/', OPCUA_APPLICATION_URI: 'urn:x', STATE_FILE: '/tmp/c.json', OTHER: 'ignored' });
  assert.deepEqual(e, { opcuaPort: 4842, advertiseHost: 'host.docker.internal', advertisePort: '4843', plantFloorHost: '198.18.0.12', altHosts: 'a, b', advertisedUrls: 'opc.tcp://x:1,opc.tcp://y:2/', applicationUri: 'urn:x', stateFile: '/tmp/c.json' });
  assert.equal(decodeEnv({ OPCUA_PORT: '' }).opcuaPort, 4840);
  assert.throws(() => decodeEnv({ OPCUA_PORT: 'abc' }), /OPCUA_PORT must be a TCP port/);
  assert.throws(() => decodeEnv({ OPCUA_PORT: '70000' }), /OPCUA_PORT/);
  assert.throws(() => decodeEnv({ ADVERTISE_PORT: '-1' }), /ADVERTISE_PORT/);
  assert.throws(() => decodeEnv({ ADVERTISE_HOST: 'a b' }), /ADVERTISE_HOST/);
  assert.throws(() => decodeEnv({ OPCUA_ADVERTISED_URLS: 'http://x:1' }), /OPCUA_ADVERTISED_URLS/);
});

test('settings: every preset passes', () => {
  assert.ok(presets.length >= 1);
  for (const [f, p] of presets) { assert.deepEqual(settingsErrors(p.settings || {}), [], f); }
  assert.deepEqual(settingsErrors({}), []);
});

test('settings: each bad value named, in order, with the old wording', () => {
  assert.deepEqual(settingsErrors({ resourcePath: 'UA', security: 'some', maxJobOrders: 0, methodDelayMs: 200000, workCenters: [], items: [] }), [
    'resourcePath must start with / (e.g. /UA/MES)',
    'security must be "none" or "all"',
    'maxJobOrders must be 1..1000',
    'methodDelayMs must be 0..120000',
    'workCenters must be a non-empty array',
    'items must be a non-empty array of { id, description, uom, workMaster }'
  ]);
  assert.deepEqual(settingsErrors({ maxJobOrders: '20', methodDelayMs: '0', security: 'all', resourcePath: '/UA/MES2' }), []);
  assert.deepEqual(settingsErrors({ maxJobOrders: 2.5 }), ['maxJobOrders must be 1..1000']);
  assert.deepEqual(settingsErrors({ workCenters: 'x' }), ['workCenters must be a non-empty array']);
  assert.deepEqual(settingsErrors({ workCenters: [{ id: 'WC-A', idealRatePerMin: 10 }, { id: 'X', idealRatePerMin: 0 }, null] }), [
    'workCenters[1].id must start with WC-',
    'workCenters[1].idealRatePerMin must be > 0',
    'workCenters[2].id must start with WC-',
    'workCenters[2].idealRatePerMin must be > 0'
  ]);
  assert.deepEqual(settingsErrors({ workCenters: [{ id: 'WC-A', idealRatePerMin: '12' }] }), []);
  assert.deepEqual(settingsErrors({ items: [{ id: 'A' }, { description: 'no id' }] }), ['items must be a non-empty array of { id, description, uom, workMaster }']);
});

test('addresses: path rules and dbBacked, one message at a time', () => {
  const v = a => addressErrors(a);
  for (const [f, p] of presets) { for (const t of p.tags) { assert.deepEqual(addressErrors(t.address), [], `${f} ${t.id}`); } }
  assert.deepEqual(v({ path: 'MES/Info/X' }), []);
  assert.deepEqual(v({ path: 'MES/Info/X', dbBacked: false }), []);
  const req = 'path is required (e.g. MES/WorkCenters/WC-FILL01/QtyGood); the node id is ns=1;s=<path>';
  assert.deepEqual(v({}), [req]);
  assert.deepEqual(v(undefined), [req]);
  assert.deepEqual(v({ path: '' }), [req]);
  assert.deepEqual(v({ path: 7 }), [req]);
  assert.deepEqual(v({ path: 'MES//X' }), ['path segments must not be empty']);
  assert.deepEqual(v({ path: 'MES/ /X' }), ['path segments must not be empty']);
  assert.deepEqual(v({ path: 'JobManagement' }), ['JobManagement/… is reserved for the ISA-95 Job Control objects']);
  assert.deepEqual(v({ path: 'JobManagement/X' }), ['JobManagement/… is reserved for the ISA-95 Job Control objects']);
  assert.deepEqual(v({ path: 'JobManagementX/Y' }), []);
  assert.deepEqual(v({ path: 'MES/X', dbBacked: 'no' }), ['dbBacked must be true or false']);
  assert.deepEqual(addressErrors({ path: '', dbBacked: 'no' }), [req]);
});

test('dispatch request: JSON object, or not JSON / not an object', () => {
  assert.deepEqual(decodeDispatchRequest('{"command":"Start","jobOrderID":"J1"}'), { ok: true, value: { command: 'Start', jobOrderID: 'J1' } });
  assert.deepEqual(decodeDispatchRequest({ command: 'Stop' }), { ok: true, value: { command: 'Stop' } });
  assert.deepEqual(decodeDispatchRequest('{oops'), { ok: false, error: 'json' });
  assert.deepEqual(decodeDispatchRequest('42'), { ok: false, error: 'object' });
  assert.deepEqual(decodeDispatchRequest('null'), { ok: false, error: 'object' });
});

test('saved jobs file', () => {
  const data = { seq: 3, lotSeq: 1, jobs: [{ id: 'J1', state: 'Running', qtyGood: 5 }], wc: [{ id: 'WC-A', jobId: 'J1', state: 'Running' }] };
  assert.equal(decodeSavedJobs(data), data);
  assert.equal(decodeSavedJobs({ jobs: [] }) !== null, true);
  assert.equal(decodeSavedJobs({ jobs: [], wc: null }) !== null, true);
  assert.equal(decodeSavedJobs(null), null);
  assert.equal(decodeSavedJobs({}), null);
  assert.equal(decodeSavedJobs({ jobs: 'x' }), null);
  assert.equal(decodeSavedJobs({ jobs: [{ state: 'Running' }] }), null);
});
