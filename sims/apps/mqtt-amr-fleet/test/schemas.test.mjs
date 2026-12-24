/* The Effect Schemas at the edge: env, settings (every preset, settings.fleet), addresses, VDA 5050 order /
   instantActions payloads and mission requests. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { decodeEnv, fleetErrors, json, vdaOrder, vdaInstantActions, missionRequest } from '../src/server/schemas.ts';
import { validateAddress, validateSettings, DEFAULT_SETTINGS } from '../src/server/index.ts';
import { DEFAULT_FLEET, CONTROLS } from '../src/fleet.ts';

const PRESETS = fs.readdirSync(new URL('../presets/', import.meta.url)).filter(f => f.endsWith('.json'));

test('env: BROKER_URL, REST_PORT and REST_HOST defaults; bad values refused at start', () => {
  assert.deepEqual(decodeEnv({}), { brokerUrl: 'mqtt://localhost:1883', restPort: undefined, restHost: '0.0.0.0' });
  assert.deepEqual(decodeEnv({ BROKER_URL: '', REST_PORT: '', REST_HOST: '' }), { brokerUrl: 'mqtt://localhost:1883', restPort: undefined, restHost: '0.0.0.0' });
  assert.deepEqual(decodeEnv({ BROKER_URL: 'mqtts://b.example:8883', REST_PORT: '8053', REST_HOST: '127.0.0.1' }), { brokerUrl: 'mqtts://b.example:8883', restPort: 8053, restHost: '127.0.0.1' });
  assert.equal(decodeEnv({ REST_PORT: '0' }).restPort, 0);
  for (const u of ['mqtt://broker:1883', 'tcp://10.0.0.5:1883', 'ws://b:9001/mqtt', 'wss://b/mqtt']) { assert.equal(decodeEnv({ BROKER_URL: u }).brokerUrl, u); }
  assert.throws(() => decodeEnv({ BROKER_URL: 'localhost:1883' }), /BROKER_URL must be an MQTT URL/);
  assert.throws(() => decodeEnv({ REST_PORT: 'http' }), /REST_PORT must be a port number/);
  assert.throws(() => decodeEnv({ REST_PORT: '70000' }), /REST_PORT/);
  assert.throws(() => decodeEnv({ REST_PORT: '80.5' }), /REST_PORT/);
});

test('settings: every preset passes, and the defaults', () => {
  assert.ok(PRESETS.length >= 1);
  for (const f of PRESETS) {
    const cfg = JSON.parse(fs.readFileSync(new URL('../presets/' + f, import.meta.url), 'utf8'));
    assert.deepEqual(validateSettings(cfg.settings || {}), [], f);
  }
  assert.deepEqual(validateSettings({}), []);
  assert.deepEqual(validateSettings(DEFAULT_SETTINGS), []);
  const { utcOffsetH, ...fleet } = DEFAULT_FLEET;
  assert.deepEqual(validateSettings({ fleet }), []);
  /* kept from 2.0.0: every numeric fleet key must be >= 0, so the default utcOffsetH (-5) cannot be set explicitly */
  assert.equal(utcOffsetH, -5);
  assert.deepEqual(validateSettings({ fleet: { utcOffsetH: -5 } }), ['fleet.utcOffsetH must be a number >= 0']);
});

test('settings: numbers or numeric strings; each bad value named, in the old order', () => {
  assert.deepEqual(validateSettings({ mqttVersion: '5', stateIntervalMs: '30000', restPort: 0, brokerUrl: 'tcp://b:1883' }), []);
  assert.deepEqual(validateSettings({
    mqttVersion: 3, brokerUrl: 'http://b', interfaceName: 'a/b', majorVersion: '2', stateIntervalMs: 60000,
    visualizationIntervalMs: 50, fleetIntervalMs: 100, fleetTopic: 'a/#', restPort: 70000, fleet: { nope: 1 }
  }), [
    'mqttVersion must be 4 (3.1.1) or 5',
    'brokerUrl must start with mqtt://, mqtts://, ws:// or wss://, then a host and an optional port (1 to 65535)',
    'interfaceName: one topic segment (letters, digits, _ - .)',
    'majorVersion must look like v2',
    'stateIntervalMs must be 250..30000 (VDA 5050: at least every 30 s)',
    'visualizationIntervalMs must be >= 100',
    'fleetIntervalMs must be >= 250',
    'fleetTopic: a topic without + # or leading / trailing /',
    'restPort must be 0..65535 (0 = off)',
    'fleet: unknown setting nope'
  ]);
  assert.deepEqual(validateSettings({ majorVersion: 'v 2' }), ['majorVersion: one topic segment (letters, digits, _ - .)', 'majorVersion must look like v2']);
  assert.deepEqual(validateSettings({ fleetTopic: '' }), ['fleetTopic: a topic without + # or leading / trailing /']);
  assert.deepEqual(validateSettings({ fleetTopic: '/acme' }), ['fleetTopic: a topic without + # or leading / trailing /']);
  assert.deepEqual(validateSettings({ restPort: 1.5 }), ['restPort must be 0..65535 (0 = off)']);
  assert.deepEqual(validateSettings({ mqttVersion: null }), ['mqttVersion must be 4 (3.1.1) or 5']);
  assert.deepEqual(validateSettings({ mqttVersion: { v: 5 } }), ['mqttVersion must be 4 (3.1.1) or 5']);
});

test('settings.fleet: numbers >= 0, { min, max } ranges, startTime, % limits; errors in key order', () => {
  assert.deepEqual(fleetErrors(undefined), []);
  assert.deepEqual(fleetErrors({}), []);
  assert.deepEqual(fleetErrors({ lowBatteryPct: '20', estopResetS: { min: '10', max: 20 }, startTime: '2026-11-30T14:00:00Z', demandPct: null }), []);
  for (const bad of [null, 5, 'x', [1]]) { assert.deepEqual(fleetErrors(bad), ['fleet must be an object']); }
  assert.deepEqual(validateSettings({ mqttVersion: 3, fleet: [] }), ['mqttVersion must be 4 (3.1.1) or 5', 'fleet must be an object']);
  assert.deepEqual(fleetErrors({ repairS: { min: 5, max: 1 }, demandPct: -1, other: 1, batteryStart: 7, horizon: 'x', startTime: 'yesterday', chargeTargetPct: 120, lowBatteryPct: 101 }), [
    'fleet.repairS must be { min, max } with 0 <= min <= max',
    'fleet.demandPct must be a number >= 0',
    'fleet: unknown setting other',
    'fleet.batteryStart must be { min, max } with 0 <= min <= max',
    'fleet.horizon must be a number >= 0',
    'fleet.startTime must be an ISO date-time or empty',
    'fleet.lowBatteryPct must be <= 100',
    'fleet.chargeTargetPct must be <= 100'
  ]);
  assert.deepEqual(fleetErrors({ obstacleClearS: { min: -1, max: 3 } }), ['fleet.obstacleClearS must be { min, max } with 0 <= min <= max']);
  assert.deepEqual(fleetErrors({ obstacleClearS: { max: 3 } }), ['fleet.obstacleClearS must be { min, max } with 0 <= min <= max']);
  assert.deepEqual(fleetErrors({ maxQueue: 'Infinity' }), ['fleet.maxQueue must be a number >= 0']);
});

test('addresses: robot + field, kpi, fleetControl (the old messages)', () => {
  assert.deepEqual(validateAddress({ address: { robot: 'PM-01', field: 'Battery' } }), []);
  assert.deepEqual(validateAddress({ address: { kpi: 'utilizationPct' } }), []);
  for (const c of CONTROLS) { assert.deepEqual(validateAddress({ address: { fleetControl: c } }), []); }
  assert.deepEqual(validateAddress({ address: { robot: 'XX-9' } }), [
    'robot must be one of PM-01, PM-02, PM-03, PM-04, CB-01, CB-02, CB-03, TUG-01, TUG-02, TUG-03',
    'field must be one of State, Battery, X, Y, Speed, Mission, Charging, Errors'
  ]);
  assert.deepEqual(validateAddress({ address: { robot: 'TUG-02', field: 'battery' } }), ['field must be one of State, Battery, X, Y, Speed, Mission, Charging, Errors']);
  assert.deepEqual(validateAddress({ address: { fleetControl: 'Nope', robot: 'PM-01' } }), ['fleetControl must be one of ' + CONTROLS.join(', ')]);
  assert.deepEqual(validateAddress({ address: { kpi: '' } }), ['kpi must name a fleet KPI']);
  assert.deepEqual(validateAddress({ address: { kpi: 5 } }), ['kpi must name a fleet KPI']);
  assert.deepEqual(validateAddress({ address: {} }), ['address needs robot + field, kpi, or fleetControl']);
  assert.deepEqual(validateAddress({}), ['address needs robot + field, kpi, or fleetControl']);
});

test('payloads: JSON, VDA 5050 order and instantActions, mission requests', () => {
  assert.deepEqual(json('{"a":1}'), { ok: true, value: { a: 1 } });
  assert.deepEqual(json('5'), { ok: true, value: 5 });
  assert.deepEqual(json('{bad'), { ok: false, error: 'invalid JSON' });
  assert.deepEqual(json(''), { ok: false, error: 'invalid JSON' });

  const order = { headerId: 1, orderId: 'o-1', orderUpdateId: 0, nodes: [{ nodeId: 'M020', sequenceId: 0, released: true, actions: [] }, { nodeId: 'RK-01', sequenceId: 2, actions: [{ actionId: 'a1', actionType: 'pick', blockingType: 'HARD' }] }], edges: [] };
  const o = vdaOrder(order);
  assert.equal(o.ok, true);
  assert.equal(o.value.orderId, 'o-1');
  assert.equal(o.value.nodes.length, 2);
  assert.equal(o.value.nodes[1].actions[0].actionType, 'pick');
  /* not an object, or no list of nodes: an order without orderId / nodes (the fleet rejects it as before) */
  for (const x of [null, 5, 'x', [1], {}]) { assert.deepEqual(vdaOrder(x), { ok: true, value: { nodes: [] } }); }
  assert.deepEqual(vdaOrder({ orderId: 'o', nodes: 'x' }), { ok: true, value: { orderId: 'o', nodes: [] } });
  /* not VDA 5050: refused with a reason */
  assert.equal(vdaOrder({ orderId: 'o', nodes: [null] }).ok, false);
  assert.equal(vdaOrder({ orderId: 'o', nodes: [{ nodeId: 'M020', actions: 'pick' }] }).ok, false);
  assert.equal(vdaOrder({ orderId: { id: 1 }, nodes: [] }).ok, false);

  assert.deepEqual(vdaInstantActions({ actions: [{ actionId: 'ia-1', actionType: 'startPause' }] }), { ok: true, value: [{ actionId: 'ia-1', actionType: 'startPause' }] });
  assert.deepEqual(vdaInstantActions({ instantActions: [{ actionType: 'stateRequest' }] }), { ok: true, value: [{ actionType: 'stateRequest' }] });
  assert.deepEqual(vdaInstantActions({}), { ok: true, value: [] });
  assert.deepEqual(vdaInstantActions(5), { ok: true, value: [] });
  assert.equal(vdaInstantActions({ actions: 'x' }).ok, false);
  assert.equal(vdaInstantActions({ actions: [null] }).ok, false);

  const req = { type: 'transport', from: 'RK-02', to: 'PACK-2', robot: 'any', priority: '1', load: 'P-31005 Seat frame', requestId: 7, other: { x: 1 } };
  const r = missionRequest(req);
  assert.equal(r.ok, true);
  assert.deepEqual(r.value, { type: 'transport', from: 'RK-02', to: 'PACK-2', robot: 'any', priority: '1', load: 'P-31005 Seat frame', requestId: 7 });
  assert.deepEqual(missionRequest([1]), { ok: true, value: {} });
  assert.deepEqual(missionRequest({ type: 'park', robot: ['PM-01'] }), { ok: false, error: 'robot must be text or a number' });
});
