/*
 * The auto plant end to end on an in-process aedes broker, read by an independent mqtt.js client:
 * UNS JSON topics (the shape the Fuuz dashboard parser needs, retained, every message JSON),
 * Sparkplug B births and data decoded with protobufjs and the Eclipse Tahu proto, publish on change,
 * writes (UNS /cmd and Sparkplug DCMD), and the Wills on a comm loss.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import mqtt from 'mqtt';
import protobuf from 'protobufjs';
import { Aedes } from 'aedes';
import { main } from '../src/main.ts';

const INTERVAL = 1500;
const PROTO = new URL('proto/sparkplug_b.proto', import.meta.resolve('@fuuz-sims/mqtt-factory/package.json')); // the workspace app sims/apps/mqtt-factory
const Payload = protobuf.parse(fs.readFileSync(PROTO, 'utf8'), { keepCase: true }).root.lookupType('org.eclipse.tahu.protobuf.Payload');
const dec = buf => Payload.toObject(Payload.decode(buf), { longs: Number, defaults: false });
const enc = obj => Buffer.from(Payload.encode(Payload.fromObject(obj)).finish());

/* The Fuuz face (README § Fuuz subscriptions): topic → type */
export const FACE = {
  'acme/spartanburg/assembly/ga-line/TaktTime': 'number',
  'acme/spartanburg/assembly/ga-line/JPH': 'number',
  'acme/spartanburg/assembly/ga-line/State': 'number',
  'acme/spartanburg/assembly/ga-line/StateText': 'string',
  'acme/spartanburg/assembly/ga-line/Station1/VIN': 'string',
  'acme/spartanburg/assembly/andon/ActiveCount': 'number',
  'acme/spartanburg/assembly/andon/Latest/Station': 'string',
  'acme/spartanburg/assembly/andon/Latest/Reason': 'string',
  'acme/spartanburg/press/press-line-1/SPM': 'number',
  'acme/spartanburg/press/press-line-1/Die/Id': 'string',
  'acme/spartanburg/body/biw-line/WeldsPerHour': 'number',
  'acme/spartanburg/paint/booth-base/Temperature': 'number',
  'acme/spartanburg/paint/booth-base/Humidity': 'number',
  'acme/spartanburg/paint/ecoat-oven/Temperature': 'number',
  'acme/spartanburg/eol/summary/FTT': 'number',
  'acme/spartanburg/plant/oee/Plant/OEE': 'number',
  'acme/spartanburg/plant/shift/Actual': 'number',
  'acme/spartanburg/plant/alarms/Latest/Text': 'string'
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-mqtt-'));
let broker, server, url, host, ctx, sim, base;
const msgs = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(pred, ms = 6000, from = 0) {
  const t0 = Date.now();
  for (;;) {
    for (let i = from; i < msgs.length; i++) { if (pred(msgs[i])) { return { m: msgs[i], i }; } }
    if (Date.now() - t0 > ms) { throw new Error('timed out waiting'); }
    await sleep(25);
  }
}
const parts = m => m.topic.split('/');
const api = (m, p, b) => fetch(base + p, { method: m, headers: { 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }).then(r => r.json());

before(async () => {
  broker = await Aedes.createBroker();
  server = net.createServer(broker.handle);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  url = `mqtt://127.0.0.1:${server.address().port}`;
  host = mqtt.connect(url, { clientId: 'fuuz-like-consumer', reconnectPeriod: 0 });
  await new Promise(r => host.on('connect', r));
  host.on('message', (topic, payload, packet) => msgs.push({ topic, payload, retain: packet.retain, at: Date.now() }));
  await host.subscribeAsync(['acme/spartanburg/#', 'spBv1.0/ACME-Spartanburg/#'], { qos: 1 });
  const cfg = JSON.parse(fs.readFileSync(new URL('../presets/acme-spartanburg.json', import.meta.url), 'utf8'));
  Object.assign(cfg.settings, { publishIntervalMs: INTERVAL, reconnectDelayMs: 200 });
  cfg.settings.plant = { startTime: '2026-11-30T13:30:00Z', andonMtbfS: 1e9 };
  cfg.randomFaults = [];
  fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify(cfg));
  ctx = await main({ env: { STATE_FILE: path.join(tmp, 'config.json'), UI_PORT: '0', UI_HOST: '127.0.0.1' }, handleSignals: false, brokerUrl: url });
  sim = ctx.sim;
  base = `http://127.0.0.1:${ctx.port}`;
});

after(async () => {
  await ctx.shutdown();
  await host.endAsync();
  await new Promise(r => broker.close(r));
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('Sparkplug: an NBIRTH per shop edge node (seq 0, bdSeq), then a DBIRTH per device with every metric', async () => {
  const nodes = { 'Press-GW': ['PL1', 'PL2'], 'Body-GW': ['BIW-UB', 'BIW-FR', 'BIW-RS', 'BIW-LINE'], 'Paint-GW': ['PT', 'ED', 'ED-OVEN', 'BOOTH-BC', 'BOOTH-CC', 'TC-OVEN', 'PAINT-LINE'],
    'Assembly-GW': ['GA-LINE', 'ANDON'], 'EOL-GW': ['EOL-ALIGN', 'EOL-ROLL', 'EOL-BRAKE', 'EOL-WATER', 'EOL'], 'Plant-GW': ['OEE', 'SHIFT', 'ALARMS'] };
  for (const [node, devs] of Object.entries(nodes)) {
    const { m, i } = await waitFor(x => x.topic === `spBv1.0/ACME-Spartanburg/NBIRTH/${node}`);
    const p = dec(m.payload);
    assert.equal(p.seq ?? 0, 0);
    assert.equal(p.metrics.find(x => x.name === 'bdSeq').long_value ?? 0, 0);
    assert.ok(p.metrics.some(x => x.name === 'Node Control/Rebirth'));
    for (const d of devs) {
      const { m: b } = await waitFor(x => x.topic === `spBv1.0/ACME-Spartanburg/DBIRTH/${node}/${d}`, 6000, i);
      const pb = dec(b.payload);
      const n = sim.tags().filter(t => t.address.device === d).length;
      assert.equal(pb.metrics.length, n, `${d}: ${n} metrics`);
      assert.ok(pb.metrics.every(x => x.name && x.datatype && x.alias !== undefined));
    }
  }
  const ga = dec((await waitFor(x => x.topic === 'spBv1.0/ACME-Spartanburg/DBIRTH/Assembly-GW/GA-LINE')).m.payload);
  const vin = ga.metrics.find(x => x.name === 'Station1/VIN');
  assert.equal(vin.datatype, 12, 'String');
  assert.match(vin.string_value, /^5AC[A-Z0-9]{14}$/);
  const takt = ga.metrics.find(x => x.name === 'TaktTime');
  assert.equal(takt.double_value, 60);
  assert.equal(takt.properties.keys.includes('engUnit'), true);
});

test('Sparkplug DDATA: aliases only, the birth alias maps back to the metric and its value', async () => {
  const birth = dec((await waitFor(x => x.topic === 'spBv1.0/ACME-Spartanburg/DBIRTH/Plant-GW/OEE')).m.payload);
  const alias = birth.metrics.find(x => x.name === 'Plant/OEE').alias;
  const from = msgs.length;
  const { m } = await waitFor(x => x.topic === 'spBv1.0/ACME-Spartanburg/DDATA/Plant-GW/OEE', INTERVAL * 3, from);
  const p = dec(m.payload);
  assert.ok(p.metrics.every(x => x.name === undefined && x.alias !== undefined));
  const oee = p.metrics.find(x => Number(x.alias) === Number(alias)).double_value;
  assert.ok(oee > 30 && oee <= 100, 'plant OEE ' + oee);
});

test('UNS: every message under acme/spartanburg/# is JSON {value, timestamp, quality} with 5+ topic segments', async () => {
  await sleep(INTERVAL * 1.5);
  const uns = msgs.filter(m => m.topic.startsWith('acme/spartanburg/'));
  assert.ok(uns.length > 230);
  for (const m of uns) {
    const j = JSON.parse(m.payload.toString());
    assert.ok('value' in j && typeof j.timestamp === 'number' && j.quality, m.topic);
    assert.ok(parts(m).length >= 5, m.topic);
  }
  const topics = new Set(uns.map(m => m.topic));
  assert.ok(topics.has('acme/spartanburg/press/press-line-1/_status'));
  assert.equal([...topics].filter(t => !t.endsWith('/_status')).length, sim.tags().filter(t => t.address.device).length, 'one topic per published tag');
});

test('Fuuz face: a late subscriber gets every key topic retained, with the right type', async () => {
  const late = mqtt.connect(url, { clientId: 'late', reconnectPeriod: 0 });
  await new Promise(r => late.on('connect', r));
  const got = new Map();
  late.on('message', (t, p, pk) => { if (pk.retain) { got.set(t, JSON.parse(p.toString())); } });
  await late.subscribeAsync('acme/spartanburg/#');
  await sleep(300);
  await late.endAsync();
  for (const [t, type] of Object.entries(FACE)) {
    assert.ok(got.has(t), 'retained ' + t);
    assert.equal(typeof got.get(t).value, type, t);
  }
  assert.equal(got.get('acme/spartanburg/assembly/ga-line/TaktTime').unit, 's');
  assert.equal(got.get('acme/spartanburg/paint/booth-base/Humidity').unit, '%RH');
  assert.match(got.get('acme/spartanburg/assembly/ga-line/Station1/VIN').value, /^5AC/);
});

test('publish on change: an andon pull reaches UNS and Sparkplug at once, not at the next interval', async () => {
  await waitFor(x => x.topic === 'spBv1.0/ACME-Spartanburg/DDATA/Assembly-GW/ANDON', INTERVAL * 3, msgs.length);   /* just after an interval */
  const from = msgs.length;
  const t0 = Date.now();
  await api('POST', '/api/tags/Sim_AndonReason/write', { value: 'Quality concern' });
  await api('POST', '/api/tags/Sim_AndonHoldS/write', { value: 120 });
  await api('POST', '/api/tags/Sim_AndonPull/write', { value: 7 });
  const { m } = await waitFor(x => x.topic === 'acme/spartanburg/assembly/andon/Latest/Station' && JSON.parse(x.payload).value === 'T1-07', 2000, from);
  assert.ok(m.at - t0 < INTERVAL * 0.6, `on change after ${m.at - t0} ms`);
  /* wait for our reason: the sim's own random andons publish theirs too ("Help needed" got here first on CI) */
  const reason = await waitFor(x => x.topic === 'acme/spartanburg/assembly/andon/Latest/Reason' && JSON.parse(x.payload).value === 'Quality concern', 2000, from);
  assert.equal(JSON.parse(reason.m.payload).value, 'Quality concern');
  const { m: dd } = await waitFor(x => x.topic === 'spBv1.0/ACME-Spartanburg/DDATA/Assembly-GW/ANDON' && x.at - t0 < INTERVAL * 0.6, 2000, from);
  assert.ok(dec(dd.payload).metrics.some(x => x.string_value === 'T1-07'));
  assert.equal(sim.get('ANDON_ActiveCount').value, 1);
});

test('writes: UNS <topic>/cmd and Sparkplug DCMD change writable tags; read-only metrics refuse', async () => {
  await host.publishAsync('acme/spartanburg/assembly/ga-line/TaktTime/cmd', '58');
  await sleep(300);
  assert.equal(sim.get('GA_LINE_TaktTime').value, 58);
  await host.publishAsync('spBv1.0/ACME-Spartanburg/DCMD/Press-GW/PL1', enc({ timestamp: Date.now(), metrics: [{ name: 'SpeedOverride', timestamp: Date.now(), datatype: 10, double_value: 75 }] }));
  await sleep(300);
  assert.equal(sim.get('PL1_SpeedOverride').value, 75);
  await host.publishAsync('acme/spartanburg/assembly/ga-line/JPH/cmd', '1');
  await sleep(300);
  assert.notEqual(sim.get('GA_LINE_JPH').value, 1, 'read-only');
});

test('a value a numeric tag cannot take is refused and changes nothing; an empty group or prefix means the one of this plant', async () => {
  const id = 'GA_LINE_TaktTime', before = sim.get(id).value, seq0 = sim.log.seq;
  for (const p of ['abc', '{"value":{}}', 'null']) { await host.publishAsync('acme/spartanburg/assembly/ga-line/TaktTime/cmd', p); }
  const refused = () => sim.log.entries.filter(e => e.seq > seq0 && /TaktTime refused/.test(e.summary)).length;
  await waitFor(() => refused() === 3, 3000);
  assert.equal(sim.get(id).value, before);
  const empty = Object.create(ctx.server, { sim: { value: { cfg: { ...sim.cfg, settings: { ...sim.cfg.settings, groupId: '', unsPrefix: '' } } } } });
  assert.equal(empty.settings().groupId, 'ACME-Spartanburg');
  assert.equal(empty.settings().unsPrefix, 'acme/spartanburg');
});

test('comm loss: Wills fire (NDEATH, UNS _status offline as JSON), sessions return with bdSeq + 1', async () => {
  const from = msgs.length;
  await api('POST', '/api/faults', { target: 'device', type: 'commLoss', durationS: 2 });
  const { m } = await waitFor(x => x.topic === 'spBv1.0/ACME-Spartanburg/NDEATH/Assembly-GW', 6000, from);
  assert.equal(dec(m.payload).metrics[0].name, 'bdSeq');
  const st = await waitFor(x => x.topic === 'acme/spartanburg/assembly/ga-line/_status' && JSON.parse(x.payload).value === 'offline', 6000, from);
  const nb = await waitFor(x => x.topic === 'spBv1.0/ACME-Spartanburg/NBIRTH/Assembly-GW', 10000, from);
  assert.equal(dec(nb.m.payload).metrics.find(x => x.name === 'bdSeq').long_value, 1);
  await waitFor(x => x.topic === 'acme/spartanburg/assembly/ga-line/_status' && JSON.parse(x.payload).value === 'online', 10000, st.i);
});
