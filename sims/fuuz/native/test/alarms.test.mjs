/*
 * The alarm notification flows (native/alarms.mjs): the decision when to notify, and the alarm decoding, run as Fuuz runs
 * them (JavaScript node over $state.context, JSONata with $state bound).
 *   node --test sims/fuuz/native/test/alarms.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { ALARMS, flow, records } from '../alarms.mjs';

const jsonata = createRequire(import.meta.url)('jsonata');
const nodeOf = (a, id) => flow(a).nodes.find(n => n.id === id);
const evalNode = (a, msg) => vm.runInContext('(function(){' + nodeOf(a, 'eval').data.transform + '\n})()', vm.createContext({ $state: { context: { msg } }, JSON, Math, Object, String, Number, isFinite, isNaN }));
/* last: the notification last sent (its state is what the flow remembers), or undefined for none yet */
async function decide(a, alarm, last) {
  const e = jsonata(nodeOf(a, 'lasts').data.transform);
  e.assign('state', { context: { a: alarm } });
  return e.evaluate({ plantSimAlarmEvent: { edges: last === undefined ? [] : [{ node: { active: last.state !== 'Cleared', message: last.message } }] } });
}
const cheese = ALARMS.find(a => a.device === 'simsCheeseLogix');
const topic = k => `mfgx.tenant.t.deviceSubscription.plc.ethernetIpPlc.simsCheeseLogix.plant-sim-gateway.tagValues.sims.simsCheeseLogix.${k}`;

test('alarm text: a real alarm is active; "No active alarms" is not', () => {
  const on = evalNode(cheese, { topic: topic('alarm_text'), value: 'Receiving pump fault' });
  assert.equal(on.active, true);
  assert.equal(on.subject, '[Warning] Cheese Plant: Receiving pump fault');
  assert.equal(evalNode(cheese, { topic: topic('alarm_text'), value: 'No active alarms' }).active, false);
  assert.equal(evalNode(cheese, { topic: topic('vat1_temp'), value: '38.5' }).skip, true);
});

test('alarm code with a map, and an S7 alarm word decoded into named bits', () => {
  const dist = ALARMS.find(a => a.device === 'simsDistilleryModbus');
  const r = evalNode(dist, { topic: 'x.modbusValues.sims.simsDistilleryModbus.PLANT', value: { values: [102, 0, 1] } });
  assert.equal(r.active, true);
  assert.equal(r.text, 'Hammer mill choked');
  const s7 = ALARMS.find(a => a.device === 'simsS7Opcua');
  const b = evalNode(s7, { topic: 'x.nodeValues.sims.simsS7Opcua.alarmWord0', value: { value: 6, nodeId: 'ns=3;s=x' } });
  assert.equal(b.text, 'E-stop, Guard door open');
});

test('notify on raise, change and clear; stay quiet on repeats and when nothing was ever raised', async () => {
  const raised = evalNode(cheese, { topic: topic('alarm_text'), value: 'Receiving pump fault' });
  const cleared = evalNode(cheese, { topic: topic('alarm_text'), value: 'No active alarms' });
  const first = await decide(cheese, raised, undefined);
  assert.equal(first.send, true);
  assert.equal(first.n.state, 'Raised');
  assert.equal((await decide(cheese, raised, first.n)).send, false);           /* the same alarm again (OPC UA scans) */
  const other = evalNode(cheese, { topic: topic('alarm_text'), value: 'HTST flow diverted' });
  const changed = await decide(cheese, other, first.n);
  assert.equal(changed.send, true);
  assert.equal(changed.n.state, 'Changed');
  const clear = await decide(cheese, cleared, changed.n);
  assert.equal(clear.send, true);
  assert.equal(clear.n.state, 'Cleared');
  assert.equal((await decide(cheese, cleared, clear.n)).send, false);
  assert.equal((await decide(cheese, cleared, undefined)).send, false);
});

test('one channel per alarm source, all with the Plant Simulators role as recipient', () => {
  const r = records();
  assert.equal(r.channels.length, ALARMS.length);
  assert.equal(r.recipient.roleId, 'plantSimulators');
  assert.equal(r.links.length, ALARMS.length);
});
