/* The acknowledgment of a mission step (fuuz/dashboards/amr-flow.mjs), on messages as Fuuz delivers them. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import jsonata from 'jsonata';
import { ackFlow, ACK_SUBSCRIPTION } from '../../dashboards/amr-flow.mjs';

const node = id => ackFlow().nodes.find(n => n.id === id).data;
const TOPIC = 'acme/columbus-dc/fleet-steps';
const STEP = { missionId: 'M-1', requestId: 'r-1', seq: 2, phase: 'ASSIGNED', robot: 'CB-02', sentAt: '2026-12-24T01:00:46.187Z' };
const message = value => ({ topic: 'mfgx.tenant.x.deviceSubscription.mqtt.mqttClient.simsAmrFleetMqtt.sims-gateway.mqttTopics.' + ACK_SUBSCRIPTION, value });

async function run(msg) {
  const context = await jsonata(node('step').transform).evaluate(msg), ev = t => jsonata(t).evaluate({}, { state: { context } });
  let branch = null;
  for (const b of node('what').branches) { if (await ev(b.transform)) { branch = b; break; } }
  if (branch?.nextNodes[0] !== 'ack') { return null; }
  const { deviceIdTransform, functionIdTransform, requestTransform } = node('ack'), [m] = await ev(requestTransform);
  return { deviceId: await ev(deviceIdTransform), functionId: await ev(functionIdTransform), topic: m.topic, body: JSON.parse(m.payload) };
}

const mqtt = body => ({ topic: TOPIC, message: Buffer.from(JSON.stringify(body)).toString('base64'), parsedValue: body });

test('a step is acknowledged with its mission and number', async () => {
  const sent = await run(message(mqtt(STEP)));
  assert.deepEqual([sent.deviceId, sent.functionId], ['simsAmrFleetMqtt', 'mqttPublish']);
  assert.equal(sent.topic, 'acme/columbus-dc/fleet-acks');
  const { startedAt, answeredAt, ...rest } = sent.body;
  assert.deepEqual(rest, { missionId: 'M-1', seq: 2, ok: true });
  assert.ok(Date.parse(startedAt) <= Date.parse(answeredAt));
});

test('a message that is no step is not acknowledged', async () => {
  assert.equal(await run(message(mqtt({ robots: 10 }))), null);
  assert.equal(await run(message({ topic: TOPIC })), null);
});
