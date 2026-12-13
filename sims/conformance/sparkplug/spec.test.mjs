/*
 * Sparkplug B 3.0 Edge Node / Device conformance of the MQTT simulators (apps/mqtt-factory and
 * apps/mqtt-auto-plant), checked against the normative [tck-id-…] statements of the vendored
 * Eclipse Sparkplug 3.0.0 specification (../specs/sparkplug).
 *
 * Each simulator runs in-process (its main()) against a recording broker: aedes for MQTT 3.1.1, a
 * small mqtt-packet server for MQTT 5.0 (aedes has no 5.0). A host-side mqtt.js client sends the
 * commands a Sparkplug Host Application would (NCMD Rebirth, STATE). lib.mjs walks the recorded
 * traffic per edge-node session; every assertion names its tck-id and fails with the statement text.
 *
 * Nothing optional is needed (aedes, mqtt, mqtt-packet and protobufjs are hoisted in sims/node_modules).
 * Run: node --test conformance/sparkplug/spec.test.mjs     (from sims/)
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import mqtt from 'mqtt';
import { loadSpec, Checker, aedesRecorder, fakeV5Broker, validateEdgeNodes, decode, encode, DT, SPEC_FILES } from './lib.mjs';

const spec = loadSpec();
const covered = new Set();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const APPS = new URL('../../.sims/', import.meta.url);

/* events is the live log; from = first index to look at (the log keeps growing while we wait) */
async function waitFor(events, pred, ms = 8000, what = 'condition', from = 0) {
  const t0 = Date.now();
  for (;;) {
    const hit = events.slice(from).find(pred);
    if (hit) { return hit; }
    if (Date.now() - t0 > ms) { throw new Error('timed out waiting for ' + what); }
    await sleep(25);
  }
}
const pubs = (events, re) => events.filter(e => e.kind === 'publish' && re.test(e.topic));
const dec = e => decode(e.payload);
const rebirthCmd = () => encode({ timestamp: Date.now(), metrics: [{ name: 'Node Control/Rebirth', timestamp: Date.now(), datatype: DT.Boolean, boolean_value: true }] });

/* Run the validator over everything recorded so far and fail with the statement text of every broken tck-id. */
function verify(events, group, hostClients) {
  const ck = new Checker(spec);
  const out = validateEdgeNodes(events, ck, { group, hostClients });
  for (const id of ck.ids()) { covered.add(id); }
  const f = ck.failures();
  assert.deepEqual(f, [], 'Sparkplug 3.0 violations:\n' + f.join('\n'));
  return { ...out, ck };
}
/* a scenario-level statement (one the walker cannot see on its own) */
function claim(id, ok, detail) {
  const s = spec.get(id);
  assert.ok(s, id + ' is not in the vendored spec');
  covered.add(id);
  assert.ok(ok, `[${id}] (${s.file}:${s.line}) ${s.text}\n    ${detail}`);
}

async function startApp(app, preset, url, patch) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spb-conf-'));
  const cfg = JSON.parse(fs.readFileSync(new URL(`${app}/presets/${preset}.json`, APPS), 'utf8'));
  patch(cfg);
  cfg.preset = preset;
  fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify(cfg));
  const { main } = await import(new URL(`${app}/src/main.mjs`, APPS));
  const ctx = await main({ env: { STATE_FILE: path.join(tmp, 'config.json'), UI_PORT: '0', UI_HOST: '127.0.0.1' }, handleSignals: false, brokerUrl: url });
  return { ctx, tmp, stop: async () => { await ctx.shutdown(); fs.rmSync(tmp, { recursive: true, force: true }); } };
}

async function hostClient(url, id) {
  const c = mqtt.connect(url, { clientId: id, reconnectPeriod: 0, protocolVersion: 4 });
  await new Promise((res, rej) => { c.once('connect', res); c.once('error', rej); });
  return c;
}

test('vendored spec: files match their SHA-256 and carry the cited statements', () => {
  /* loadSpec() already verified every hash; these are the statements this suite is built on */
  assert.equal(Object.keys(SPEC_FILES).length, 6);
  assert.ok(spec.size >= 250, 'tck-id statements parsed: ' + spec.size);
  for (const id of ['tck-id-topics-nbirth-mqtt', 'tck-id-payloads-sequence-num-incrementing', 'tck-id-operational-behavior-data-commands-rebirth-action-1', 'tck-id-principles-persistence-clean-session-311']) { assert.ok(spec.has(id), id); }
  assert.match(spec.get('tck-id-topics-nbirth-mqtt').text, /QoS equal to 0 and retain equal to false/);
});

/* ───────────────────────── mqtt-factory, MQTT 3.1.1 ───────────────────────── */
describe('mqtt-factory (factory-10, MQTT 3.1.1, aedes)', () => {
  const GROUP = 'ACME-Detroit';
  const HOSTS = new Set(['conf-host']);
  let rec, app, host, nodes;

  before(async () => {
    rec = await aedesRecorder();
    host = await hostClient(rec.url, 'conf-host');
    app = await startApp('mqtt-factory', 'factory-10', rec.url, cfg => {
      Object.assign(cfg.settings, { publishIntervalMs: 150, reconnectDelayMs: 200, bdSeq: {} });
    });
    nodes = app.ctx.server.nodes;
  });
  after(async () => { await host?.endAsync(); await rec?.close(); });

  test('session establishment: Will, subscriptions, NBIRTH then every DBIRTH, then DATA', async () => {
    for (const n of ['Molding-GW', 'Assembly-GW', 'Logistics-GW', 'Utilities-GW']) {
      await waitFor(rec.events, e => e.kind === 'publish' && e.topic === `spBv1.0/${GROUP}/DDATA/${n}/` + [...nodes.get(n).devices()][0].id, 8000, n + ' DDATA');
    }
    await sleep(600);
    const { sessions } = verify(rec.events, GROUP, HOSTS);
    assert.equal(sessions.length, 4, 'one session per edge node');
    for (const s of sessions) {
      const want = nodes.get(s.edge).devices().map(d => d.id).sort();
      claim('tck-id-operational-behavior-data-commands-rebirth-action-2', JSON.stringify([...s.nbirths[0].dbirths].sort()) === JSON.stringify(want), `${s.edge}: DBIRTHs ${s.nbirths[0].dbirths} before DATA, devices ${want}`);
      claim('tck-id-topic-structure-namespace-unique-device-id', new Set(want).size === want.length, s.edge);
    }
    const edges = sessions.map(s => s.edge);
    claim('tck-id-topic-structure-namespace-unique-edge-node-descriptor', new Set(edges).size === edges.length, edges.join(', '));
    claim('tck-id-payloads-nbirth-edge-node-descriptor', new Set(edges).size === edges.length, edges.join(', '));
  });

  test('NDATA when node-level metrics change (alarms)', async () => {
    const sim = app.ctx.sim;
    let id = [...sim.alarms.catalog.keys()][0];
    if (!id) { sim.setAlarmCatalog([{ id: 'CONF-1', code: 'CONF-1', text: 'conformance test alarm' }]); id = 'CONF-1'; }
    const from = rec.events.length;
    sim.raiseAlarm(id);
    await waitFor(rec.events, e => e.kind === 'publish' && /\/NDATA\//.test(e.topic), 4000, 'NDATA', from);
    sim.clearAlarm(id);
    await sleep(300);
    verify(rec.events, GROUP, HOSTS);
  });

  test('NCMD Node Control/Rebirth: DATA stops, NBIRTH (same bdSeq, seq 0) and every DBIRTH again', async () => {
    const before = pubs(rec.events, /\/NBIRTH\//).length;
    for (let k = 0; k < 4; k++) {
      for (const n of nodes.keys()) { host.publish(`spBv1.0/${GROUP}/NCMD/${n}`, rebirthCmd(), { qos: 0, retain: false }); }
      await sleep(170 + k * 37);   /* land the commands at different points of the 150 ms publish cycle */
    }
    await waitFor(rec.events, () => pubs(rec.events, /\/NBIRTH\//).length >= before + 16, 8000, '16 rebirth NBIRTHs');
    await sleep(500);
    const { sessions } = verify(rec.events, GROUP, HOSTS);
    for (const s of sessions) {
      claim('tck-id-operational-behavior-data-commands-ncmd-rebirth-verb', s.nbirths.length >= 5, `${s.edge}: ${s.nbirths.length} NBIRTHs after 4 rebirth requests`);
      const want = nodes.get(s.edge).devices().map(d => d.id).sort();
      for (const b of s.nbirths.slice(0, -1)) {
        claim('tck-id-operational-behavior-data-commands-rebirth-action-2', JSON.stringify([...b.dbirths].sort()) === JSON.stringify(want), `${s.edge}: rebirth DBIRTHs ${b.dbirths}, devices ${want}`);
      }
    }
  });

  test('DDEATH and DBIRTH again when a device goes offline and comes back', async () => {
    const sim = app.ctx.sim;
    const ctl = sim.tags().find(t => t.address?.control === 'Sim_DeviceOffline');
    const from = rec.events.length;
    sim.write(ctl.id, 'IMM-02', 'client');
    await waitFor(rec.events, e => e.kind === 'publish' && e.topic === `spBv1.0/${GROUP}/DDEATH/Molding-GW/IMM-02`, 4000, 'DDEATH', from);
    /* a store-and-forward burst while the device is dead must not resurrect it */
    sim.write(sim.tags().find(t => t.address?.control === 'Sim_HistoricalBurst').id, 3, 'client');
    await sleep(500);
    /* count from the DDEATH: a DDATA already in flight when the device was switched off is not after it */
    const died = rec.events.findIndex((e, i) => i >= from && e.kind === 'publish' && e.topic === `spBv1.0/${GROUP}/DDEATH/Molding-GW/IMM-02`);
    const dead = rec.events.slice(died + 1).filter(e => e.kind === 'publish' && e.topic === `spBv1.0/${GROUP}/DDATA/Molding-GW/IMM-02`);
    sim.write(ctl.id, '', 'client');
    await waitFor(rec.events, e => e.kind === 'publish' && e.topic === `spBv1.0/${GROUP}/DBIRTH/Molding-GW/IMM-02`, 4000, 'DBIRTH', from);
    await sleep(400);
    claim('tck-id-payloads-ddata-order', dead.length === 0, `${dead.length} DDATA for IMM-02 after its DDEATH`);
    verify(rec.events, GROUP, HOSTS);
  });

  test('seq is one counter per edge node and wraps 255 → 0', async () => {
    const sim = app.ctx.sim;
    const ctl = sim.tags().find(t => t.address?.control === 'Sim_HistoricalBurst');
    sim.write(ctl.id, 70, 'client');   /* 70 back-filled DDATA per device: > 256 messages on Molding-GW */
    /* decode each publish once: re-decoding the whole log every poll starves the sim on a slow CI runner */
    const re = /^spBv1\.0\/ACME-Detroit\/(DDATA|DBIRTH|NDATA|DDEATH)\/Molding-GW/;
    let seen = 0, prev = null, wrapped = false;
    await waitFor(rec.events, () => {
      for (; seen < rec.events.length; seen++) {
        const e = rec.events[seen];
        if (e.kind !== 'publish' || !re.test(e.topic)) { continue; }
        const v = dec(e).seq;
        if (v === 0 && prev === 255) { wrapped = true; }
        prev = v;
      }
      return wrapped;
    }, 30000, 'seq 255 → 0 on Molding-GW');
    await sleep(300);
    const { ck } = verify(rec.events, GROUP, HOSTS);
    claim('tck-id-payloads-sequence-num-incrementing', ck.results.get('tck-id-payloads-sequence-num-incrementing').pass > 256, 'seq checked across a wrap');
  });

  test('connection loss: the broker delivers the Will NDEATH; the reconnect uses bdSeq + 1 in Will and NBIRTH', async () => {
    const n = nodes.get('Assembly-GW');
    const nb = pubs(rec.events, /\/NBIRTH\/Assembly-GW$/).length;
    n.conn.drop('conformance: comm loss');
    await waitFor(rec.events, () => pubs(rec.events, /\/NBIRTH\/Assembly-GW$/).length > nb, 6000, 'NBIRTH after reconnect');
    await sleep(400);
    const { sessions } = verify(rec.events, GROUP, HOSTS);
    const asm = sessions.filter(s => s.edge === 'Assembly-GW');
    assert.equal(asm.length, 2);
    claim('tck-id-payloads-ndeath-will-message', !!asm[0].ndeath, 'the Will NDEATH of the dropped session was published');
    claim('tck-id-topics-nbirth-bdseq-increment', asm[1].bdSeq === (asm[0].bdSeq + 1) % 256, `bdSeq ${asm[0].bdSeq} → ${asm[1].bdSeq}`);
  });

  test('intentional disconnect: NDEATH published before the MQTT DISCONNECT (3.1.1)', async () => {
    const from = rec.events.length;
    await app.stop();
    await sleep(300);
    const { sessions } = verify(rec.events, GROUP, HOSTS);
    const tail = rec.events.slice(from);
    for (const n of ['Molding-GW', 'Assembly-GW', 'Logistics-GW', 'Utilities-GW']) {
      const s = sessions.filter(x => x.edge === n).at(-1);
      const nd = tail.filter(e => e.kind === 'publish' && e.clientId === s.clientId && e.topic.endsWith('/NDEATH/' + n));
      const gone = tail.findIndex(e => e.kind === 'gone' && e.clientId === s.clientId);
      /* exactly one NDEATH (the node's own) and it precedes the close: a Will would add a second one */
      const ok = nd.length === 1 && gone > tail.indexOf(nd[0]);
      claim('tck-id-operational-behavior-edge-node-intentional-disconnect-ndeath', ok, `${n}: ${nd.length} NDEATH, close at ${gone}`);
      claim('tck-id-payloads-ndeath-will-message-publisher-disconnect-mqtt311', ok, n);
      claim('tck-id-payloads-ndeath-will-message-publisher', ok, n);
    }
  });
});

/* ───────────────────────── mqtt-factory, primary host (STATE) ───────────────────────── */
describe('mqtt-factory with a primary host application (spBv1.0/STATE)', () => {
  const GROUP = 'ACME-Detroit';
  const HOST_ID = 'SCADA-1';
  const STATE = `spBv1.0/STATE/${HOST_ID}`;
  let rec, app, host;
  const state = (online, timestamp) => host.publishAsync(STATE, JSON.stringify({ online, timestamp }), { qos: 1, retain: true });
  const births = () => pubs(rec.events, /\/NBIRTH\//);

  before(async () => {
    rec = await aedesRecorder();
    host = await hostClient(rec.url, 'conf-scada');
    app = await startApp('mqtt-factory', 'factory-10', rec.url, cfg => {
      Object.assign(cfg.settings, { publishIntervalMs: 200, reconnectDelayMs: 200, bdSeq: {}, primaryHostId: HOST_ID });
    });
  });
  after(async () => { await app?.stop(); await host?.endAsync(); await rec?.close(); });

  test('no births until the configured host is online; STATE subscribed', async () => {
    await waitFor(rec.events, e => e.kind === 'subscribe' && e.subs.some(s => s.topic === STATE), 5000, 'STATE subscription');
    await host.publishAsync('spBv1.0/STATE/OTHER-HOST', JSON.stringify({ online: true, timestamp: Date.now() }), { qos: 1, retain: true });
    await sleep(800);
    claim('tck-id-message-flow-edge-node-birth-publish-phid-wait-id', births().length === 0, 'births after another host id came online');
    claim('tck-id-message-flow-edge-node-birth-publish-phid-wait', births().length === 0, births().length + ' NBIRTH before STATE online');
    claim('tck-id-operational-behavior-edge-node-birth-sequence-wait', births().length === 0, 'births before STATE');
    await state(false, Date.now());
    await sleep(500);
    claim('tck-id-message-flow-edge-node-birth-publish-phid-wait-online', births().length === 0, 'births with online=false');
    await state(true, Date.now());
    await waitFor(rec.events, () => births().length >= 4, 5000, '4 NBIRTH after STATE online');
    await sleep(400);
    verify(rec.events, GROUP, new Set(['conf-scada']));
  });

  test('an older offline STATE is ignored; a newer one gives NDEATH, disconnect, reconnect without births', async () => {
    const t1 = Date.now();
    await state(true, t1);
    await sleep(300);
    const nd0 = pubs(rec.events, /\/NDEATH\//).length;
    const c0 = rec.events.filter(e => e.kind === 'connect').length;
    await state(false, t1 - 60000);
    await sleep(800);
    claim('tck-id-operational-behavior-edge-node-termination-host-offline-timestamp', pubs(rec.events, /\/NDEATH\//).length === nd0 && rec.events.filter(e => e.kind === 'connect').length === c0, 'an offline STATE older than the online one disconnected the edge node');
    claim('tck-id-message-flow-edge-node-birth-publish-phid-wait-timestamp', pubs(rec.events, /\/NDEATH\//).length === nd0, 'older STATE acted upon');

    const from = rec.events.length;
    await state(false, t1 + 1);
    await waitFor(rec.events, e => e.kind === 'connect', 6000, 'reconnect after offline STATE', from);
    await sleep(800);
    const tail = rec.events.slice(from);
    const { sessions } = verify(rec.events, GROUP, new Set(['conf-scada']));
    for (const n of ['Molding-GW', 'Assembly-GW', 'Logistics-GW', 'Utilities-GW']) {
      const ss = sessions.filter(s => s.edge === n);
      const old = ss.at(-2), cur = ss.at(-1);
      const iNd = tail.findIndex(e => e.kind === 'publish' && e.clientId === old.clientId && e.topic.endsWith('/NDEATH/' + n));
      const iGone = tail.findIndex(e => e.kind === 'gone' && e.clientId === old.clientId);
      claim('tck-id-message-flow-edge-node-birth-publish-phid-offline', iNd >= 0 && iGone > iNd, `${n}: NDEATH at ${iNd}, disconnect at ${iGone}`);
      claim('tck-id-operational-behavior-edge-node-termination-host-offline', iGone >= 0, `${n} did not disconnect`);
      claim('tck-id-operational-behavior-edge-node-termination-host-offline-reconnect', cur !== old && cur.connect.at > old.connect.at, `${n}: no new connection`);
      claim('tck-id-operational-behavior-edge-node-birth-sequence-wait', cur.nbirths.length === 0, `${n}: NBIRTH while the host is offline`);
    }
    await state(true, Date.now());
    await waitFor(rec.events, e => e.kind === 'publish' && /\/NBIRTH\//.test(e.topic), 5000, 'births when the host is back', from);
    await sleep(400);
    verify(rec.events, GROUP, new Set(['conf-scada']));
  });
});

/* ───────────────────────── mqtt-factory, MQTT 5.0 ───────────────────────── */
describe('mqtt-factory over MQTT 5.0 with aliases off (mqtt-packet server)', () => {
  const GROUP = 'ACME-Detroit';
  let rec, app;
  before(async () => {
    rec = await fakeV5Broker();
    app = await startApp('mqtt-factory', 'factory-10', rec.url, cfg => {
      Object.assign(cfg.settings, { publishIntervalMs: 200, reconnectDelayMs: 200, bdSeq: {}, mqttVersion: 5, aliases: false });
    });
  });
  after(async () => { await rec?.close(); });

  test('Clean Start, Session Expiry 0, births and data as over 3.1.1', async () => {
    await waitFor(rec.events, () => pubs(rec.events, /\/DDATA\//).length >= 20, 8000, 'DDATA over 5.0');
    const { sessions } = verify(rec.events, GROUP, new Set());
    assert.equal(sessions.length, 4);
    assert.ok(sessions.every(s => s.connect.version === 5));
    /* aliases off: every DATA metric is named (tck-id-payloads-name-requirement, checked by the walker) */
    const dd = pubs(rec.events, /\/DDATA\//).map(dec);
    assert.ok(dd.every(p => p.metrics.every(m => m.name && m.alias === undefined)), 'names, no aliases');
  });

  test('intentional disconnect over 5.0: NDEATH, then DISCONNECT with reason 0x04 (Disconnect with Will Message)', async () => {
    await app.stop();
    await sleep(300);
    const { sessions } = verify(rec.events, GROUP, new Set());
    for (const s of sessions) {
      claim('tck-id-payloads-ndeath-will-message-publisher-disconnect-mqtt50', s.disconnect?.reasonCode === 4, `${s.edge}: DISCONNECT reason ${s.disconnect?.reasonCode}`);
      claim('tck-id-operational-behavior-edge-node-intentional-disconnect-ndeath', !!s.ndeath && s.ndeath.at <= s.disconnect.at, `${s.edge}: NDEATH ${s.ndeath?.at}, DISCONNECT ${s.disconnect?.at}`);
    }
  });
});

/* ───────────────────────── mqtt-auto-plant ───────────────────────── */
describe('mqtt-auto-plant (acme-spartanburg, MQTT 3.1.1, aedes)', () => {
  const GROUP = 'ACME-Spartanburg';
  const HOSTS = new Set(['conf-host-auto']);
  let rec, app, host;
  before(async () => {
    rec = await aedesRecorder();
    host = await hostClient(rec.url, 'conf-host-auto');
    app = await startApp('mqtt-auto-plant', 'acme-spartanburg', rec.url, cfg => {
      Object.assign(cfg.settings, { publishIntervalMs: 400, reconnectDelayMs: 200, bdSeq: {} });
      cfg.settings.plant = { startTime: '2026-11-30T13:30:00Z', andonMtbfS: 1e9 };
      cfg.randomFaults = [];
    });
  });
  after(async () => { await host?.endAsync(); await rec?.close(); });

  test('births, periodic and on-change DDATA', async () => {
    await sleep(3000);
    const { sessions } = verify(rec.events, GROUP, HOSTS);
    assert.ok(sessions.length >= 1, 'edge node sessions: ' + sessions.length);
    for (const s of sessions) {
      const want = app.ctx.server.nodes.get(s.edge).devices().map(d => d.id).sort();
      claim('tck-id-operational-behavior-data-commands-rebirth-action-2', JSON.stringify([...s.nbirths[0].dbirths].sort()) === JSON.stringify(want), `${s.edge}: DBIRTHs ${s.nbirths[0].dbirths}, devices ${want}`);
    }
    assert.ok(pubs(rec.events, /\/DDATA\//).length > 10);
  });

  test('NCMD Rebirth while on-change DDATA is flowing', async () => {
    const nodes = [...app.ctx.server.nodes.keys()];
    const before = pubs(rec.events, /\/NBIRTH\//).length;
    for (let k = 0; k < 3; k++) {
      for (const n of nodes) { host.publish(`spBv1.0/${GROUP}/NCMD/${n}`, rebirthCmd(), { qos: 0, retain: false }); }
      await sleep(230 + k * 41);
    }
    await waitFor(rec.events, () => pubs(rec.events, /\/NBIRTH\//).length >= before + 3 * nodes.length, 8000, 'rebirth NBIRTHs');
    await sleep(600);
    verify(rec.events, GROUP, HOSTS);
  });

  test('intentional disconnect: NDEATH before DISCONNECT', async () => {
    const from = rec.events.length;
    await app.stop();
    await sleep(300);
    const { sessions } = verify(rec.events, GROUP, HOSTS);
    const tail = rec.events.slice(from);
    for (const s of sessions) {
      const nd = tail.filter(e => e.kind === 'publish' && e.clientId === s.clientId && e.topic.endsWith('/NDEATH/' + s.edge));
      claim('tck-id-operational-behavior-edge-node-intentional-disconnect-ndeath', nd.length === 1, `${s.edge}: ${nd.length} NDEATH`);
    }
  });
});

after(() => {
  /* which Edge Node / Device statements this run exercised (diagnostic only) */
  process.stdout.write(`# Sparkplug 3.0 statements checked: ${covered.size}\n`);
});
