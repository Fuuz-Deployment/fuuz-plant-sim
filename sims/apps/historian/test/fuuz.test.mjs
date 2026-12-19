/*
 * The Fuuz package (fuuz/build.mjs): its records, and every flow run against the QuestDB stand-in (test/stub.mjs).
 * The same flow checks run against a real QuestDB in questdb.e2e.test.mjs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build, WORK } from '../fuuz/build.mjs';
import { packageDefinition } from '../fuuz/package.mjs';
import { flowSuite } from './flows.mjs';
import { stubBackend } from '../../../.sims/historian/test/lib.mjs';

test('the package: one HTTP Client device on the gateway and six System flows', () => {
  const p = build({ passwd: 'quest' });
  assert.deepEqual(p.devices.map(d => [d.id, d.deviceDriverId]), [['simsHistorian', 'HTTPClient']]);
  assert.equal(p.devices[0].configuration.baseUrl, 'http://host.docker.internal:9124');
  assert.equal(p.devices[0].configuration.headers.Authorization, 'Basic ' + Buffer.from('admin:quest').toString('base64'));
  assert.deepEqual(p.links, [{ id: 'sims-gateway.simsHistorian', deviceGatewayId: 'sims-gateway', deviceId: 'simsHistorian' }]);
  assert.deepEqual(p.flows.map(f => f.id), Object.keys(WORK));
  assert.equal(p.flows.length, 6);
  for (const f of p.flows) {
    assert.equal(f.header.dataFlowTypeId, 'System');
    assert.match(f.id, /^simsHistorian[A-Z]/);
    assert.doesNotMatch(f.id, /\d[a-z]/, 'a capital after digits, so Fuuz keeps the id');
    assert.deepEqual(f.nodes.map(n => n.type), ['request', 'tryCatch', 'transform', 'transform', 'response']);
  }
  assert.match(build({ passwd: '<HISTORIAN_PASSWORD>' }).devices[0].configuration.headers.Authorization, /^Basic <base64 of admin:HISTORIAN_PASSWORD>$/);
  const d = packageDefinition();
  assert.equal(d.definition.id, 'simsHistorian');
  assert.deepEqual(d.selections.map(s => s.modelName), ['ModuleGroup', 'Module', 'Device', 'DeviceGatewayDevice', 'DataFlow']);
});

flowSuite('stub', stubBackend);
