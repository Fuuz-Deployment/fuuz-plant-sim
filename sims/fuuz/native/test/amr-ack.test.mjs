/* The flows between Fuuz and the fleet manager (fuuz/dashboards/amr-flow.mjs), on messages as Fuuz delivers them. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import jsonata from 'jsonata';
import { ackFlow, requestFlow, ACK_SUBSCRIPTION } from '../../dashboards/amr-flow.mjs';

const node = id => ackFlow().nodes.find(n => n.id === id).data;
const TOPIC = 'acme/columbus-dc/fleet-steps';
const STEP = { missionId: 'M-1', requestId: 'r-1', seq: 2, phase: 'ASSIGNED', robot: 'CB-02', sentAt: '2026-12-24T01:00:46.187Z' };
const message = value => ({ topic: 'mfgx.tenant.x.deviceSubscription.mqtt.mqttClient.simsAmrFleetMqtt.sims-gateway.mqttTopics.' + ACK_SUBSCRIPTION, value });

async function run(msg) {
  const context = await jsonata(node('step').transform).evaluate(msg);
  const goesOn = await jsonata(node('is').transform).evaluate({}, { state: { context } });
  let sent = null;
  if (goesOn) {
    const ack = jsonata(node('ack').transform);
    ack.registerFunction('executeDeviceFunction', o => { sent = JSON.parse(JSON.stringify(o)); return { response: { ok: true } }; });
    await ack.evaluate({}, { state: { context } });
  }
  return sent;
}

const mqtt = body => ({ topic: TOPIC, message: Buffer.from(JSON.stringify(body)).toString('base64'), parsedValue: body });

test('a step is acknowledged with its mission and number', async () => {
  const sent = await run(message(mqtt(STEP)));
  assert.equal(sent.deviceId, 'simsAmrFleetRest');
  assert.equal(sent.request.path, '/api/v1/mission-acks');
  const { startedAt, answeredAt, ...rest } = sent.request.data;
  assert.deepEqual(rest, { missionId: 'M-1', seq: 2, ok: true });
  assert.ok(Date.parse(startedAt) <= Date.parse(answeredAt));
});

test('a message that is no step is not acknowledged', async () => {
  assert.equal(await run(message(mqtt({ robots: 10 }))), null);
  assert.equal(await run(message({ topic: TOPIC })), null);
});

test('a mission request carries the time it left Fuuz', async () => {
  let sent = null;
  const call = jsonata(requestFlow().nodes.find(n => n.id === 'call').data.transform);
  call.registerFunction('executeDeviceFunction', o => { sent = JSON.parse(JSON.stringify(o)); return { response: { body: { accepted: true } } }; });
  const before = Date.now();
  await call.evaluate({}, { state: { context: { action: 'request', request: { type: 'park', robot: 'TUG-01' } } } });
  const { sentAt, ...rest } = sent.request.data;
  assert.deepEqual(rest, { type: 'park', robot: 'TUG-01' });
  assert.ok(Date.parse(sentAt) >= before - 1 && Date.parse(sentAt) <= Date.now());
});
