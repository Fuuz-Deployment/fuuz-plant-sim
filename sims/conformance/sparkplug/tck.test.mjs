/*
 * The official Eclipse Sparkplug 3.0.0 TCK, Edge Node profile, against apps/mqtt-factory — headless.
 *
 * The TCK is a HiveMQ extension: it watches every CONNECT/SUBSCRIBE/PUBLISH on the broker, plays the
 * Host Application itself (STATE, NCMD) and is driven over MQTT instead of its web console:
 *   SPARKPLUG_TCK/TEST_CONTROL  ←  "NEW_TEST edge <Test> <params…>" / "END_TEST"
 *   SPARKPLUG_TCK/RESULT        →  "… Summary Test Results for <name>\n<tck-id>: PASS|FAIL …;\nOVERALL: …;"
 * The broker is the official hivemq/hivemq-ce image (pinned by digest) with the TCK extension copied in;
 * the simulator runs in-process here and connects to the container's published port. No Java on the host.
 *
 * Needs Docker and the TCK zip (.cache/sparkplug, downloaded from download.eclipse.org on first run and
 * checked against its SHA-256). Skips with the reason when either is missing.
 * Run: node --test conformance/sparkplug/tck.test.mjs     (from sims/)
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import mqtt from 'mqtt';

const CACHE = fileURLToPath(new URL('../.cache/sparkplug/', import.meta.url));
const TCK_URL = 'https://download.eclipse.org/sparkplug/3.0.0/Eclipse-Sparkplug-TCK-3.0.0.zip';
const TCK_ZIP = path.join(CACHE, 'Eclipse-Sparkplug-TCK-3.0.0.zip');
const TCK_SHA256 = 'a70b2c2f00d67ac714eadd5ac50f6241e0efa26036d95ca8ec667d491021b86b';
const EXT_ZIP = 'SparkplugTCK/hivemq-extension/sparkplug-tck-3.0.0.zip';
const IMAGE = 'hivemq/hivemq-ce:2024.1@sha256:ffc3c9e162ce2f44512224d8c936679ef2b20c365c537555b90def5bf413468f';
const APPS = new URL('../../apps/', import.meta.url);
const HOST_ID = 'conf-host';
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ── a minimal zip reader (stored + deflate), enough for the two TCK archives ── */
function unzip(buf) {
  const files = new Map();
  let eocd = buf.length - 22;
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) { eocd--; }
  if (eocd < 0) { throw new Error('not a zip'); }
  const n = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < n; i++) {
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20);
    const nl = buf.readUInt16LE(p + 28), xl = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32), off = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nl);
    p += 46 + nl + xl + cl;
    if (name.endsWith('/')) { continue; }
    const data = buf.subarray(off + 30 + buf.readUInt16LE(off + 26) + buf.readUInt16LE(off + 28)).subarray(0, csize);
    files.set(name, method === 0 ? Buffer.from(data) : zlib.inflateRawSync(data));
  }
  return files;
}

function docker(args, opts = {}) { return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim(); }

async function prerequisites() {
  const v = spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], { encoding: 'utf8' });
  if (v.status !== 0) { return { skip: 'Docker is not available (docker version failed): ' + (v.stderr || v.error?.message || '').trim().split('\n')[0] }; }
  fs.mkdirSync(CACHE, { recursive: true });
  if (!fs.existsSync(TCK_ZIP)) {
    try {
      const r = await fetch(TCK_URL);
      if (!r.ok) { throw new Error('HTTP ' + r.status); }
      fs.writeFileSync(TCK_ZIP, Buffer.from(await r.arrayBuffer()));
    } catch (e) { return { skip: `TCK zip not cached and the download from ${TCK_URL} failed: ${e.message}` }; }
  }
  const zip = fs.readFileSync(TCK_ZIP);
  const sha = crypto.createHash('sha256').update(zip).digest('hex');
  if (sha !== TCK_SHA256) { return { skip: `${TCK_ZIP} has SHA-256 ${sha}, expected ${TCK_SHA256}: delete it to re-download` }; }
  const extDir = path.join(CACHE, 'ext');
  if (!fs.existsSync(path.join(extDir, 'sparkplug-tck', 'hivemq-extension.xml'))) {
    const inner = unzip(zip).get(EXT_ZIP);
    if (!inner) { return { skip: EXT_ZIP + ' not found in the TCK zip' }; }
    for (const [name, data] of unzip(inner)) {
      const out = path.join(extDir, name);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, data);
    }
  }
  const img = spawnSync('docker', ['image', 'inspect', IMAGE], { encoding: 'utf8' });
  if (img.status !== 0) {
    const pull = spawnSync('docker', ['pull', IMAGE], { encoding: 'utf8', timeout: 300000 });
    if (pull.status !== 0) { return { skip: `cannot pull ${IMAGE}: ${(pull.stderr || '').trim().split('\n').pop()}` }; }
  }
  return { extDir };
}

const pre = await prerequisites();

/*
 * The edge node under test, from the shipped factory-10 preset: Molding-GW (4 IMMs, templates, a DataSet,
 * properties). The TCK expects the edge node under test to be the only client connecting while a test runs
 * (any other CONNECT with a different Will fails will-message-topic, and the TCK Monitor's maps are not
 * thread-safe across concurrent publishers), so every other device has no styles (no connection) and the
 * IMMs publish Sparkplug only — no UNS clients. publishMode 'changed' = report by exception
 * (tck-id-principles-rbe-recommended, a SHOULD the default 'all' mode does not follow).
 */
const preset = JSON.parse(fs.readFileSync(new URL('mqtt-factory/presets/factory-10.json', APPS), 'utf8'));
const GROUP = String(preset.settings.groupId || preset.device.name).replace(/[^A-Za-z0-9_-]+/g, '-');
const EDGE = 'Molding-GW';
const edgeOf = d => preset.settings.devices?.[d]?.edgeNode || preset.settings.defaultEdgeNode;
const ALL_DEVICES = [...new Set(preset.tags.filter(t => t.address?.device).map(t => t.address.device))];
const DEVICES = ALL_DEVICES.filter(d => edgeOf(d) === EDGE);

describe('Eclipse Sparkplug TCK 3.0.0 — Edge Node profile (HiveMQ CE in Docker)', { skip: pre.skip || false }, () => {
  let container, url, ctl;
  const results = [];
  const all = new Map();   /* tck-id → [result, test] across every TCK test */

  before(async () => {
    container = docker(['create', '-p', '127.0.0.1::1883', IMAGE]);
    docker(['cp', path.join(pre.extDir, 'sparkplug-tck'), `${container}:/opt/hivemq/extensions/`]);
    docker(['start', container]);
    const t0 = Date.now();
    for (;;) {
      const logs = spawnSync('docker', ['logs', container], { encoding: 'utf8' });
      const text = (logs.stdout || '') + (logs.stderr || '');
      if (/Sparkplug.*TCK.*started successfully/i.test(text) && /Started TCP Listener/i.test(text)) { break; }
      if (Date.now() - t0 > 90000) { throw new Error('HiveMQ + TCK did not start:\n' + text.slice(-2000)); }
      await sleep(500);
    }
    const port = docker(['port', container, '1883/tcp']).split('\n')[0].split(':').pop();
    url = `mqtt://127.0.0.1:${port}`;
    ctl = mqtt.connect(url, { clientId: 'tck-driver', reconnectPeriod: 0 });
    await new Promise((res, rej) => { ctl.once('connect', res); ctl.once('error', rej); });
    ctl.on('message', (t, p) => { if (t === 'SPARKPLUG_TCK/RESULT') { results.push(p.toString('utf8')); } });
    await ctl.subscribeAsync('SPARKPLUG_TCK/RESULT', { qos: 1 });
  });

  after(async () => {
    await ctl?.endAsync().catch(() => {});
    if (container) {
      if (process.env.TCK_KEEP_LOG) { fs.writeFileSync(path.join(CACHE, 'hivemq-tck.log'), spawnSync('docker', ['logs', container], { encoding: 'utf8' }).stdout || ''); }
      spawnSync('docker', ['rm', '-f', container]);
    }
    if (all.size) {
      const pass = [...all.values()].filter(([r]) => r.startsWith('PASS')).length;
      process.stdout.write(`# TCK edge profile: ${all.size} assertions reported, ${pass} PASS, ${[...all.values()].filter(([r]) => r.startsWith('FAIL')).length} FAIL, ${[...all.values()].filter(([r]) => r.startsWith('NOT EXECUTED')).length} NOT EXECUTED\n`);
    }
  });

  /* one config file for the whole run: bdSeq is persisted in it, and the TCK Monitor follows bdSeq across tests */
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spb-tck-'));
  const cfgFile = path.join(tmp, 'config.json');
  /* the settings for a run where only these devices publish */
  const only = ids => Object.fromEntries(ALL_DEVICES.map(d => [d, { ...(preset.settings.devices?.[d] || {}), styles: ids.includes(d) ? ['sparkplug'] : [] }]));
  const devices = only(DEVICES);
  {
    const cfg = JSON.parse(JSON.stringify(preset));
    Object.assign(cfg.settings, { publishIntervalMs: 500, reconnectDelayMs: 300, bdSeq: {}, defaultStyles: ['sparkplug'], publishMode: 'changed', devices });
    cfg.preset = 'factory-10';
    fs.writeFileSync(cfgFile, JSON.stringify(cfg));
  }
  after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  async function startSim(patch = {}) {
    const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    Object.assign(cfg.settings, { primaryHostId: '', devices }, patch);
    fs.writeFileSync(cfgFile, JSON.stringify(cfg));
    const { main } = await import(new URL('mqtt-factory/src/main.ts', APPS));
    const ctx = await main({ env: { STATE_FILE: cfgFile, UI_PORT: '0', UI_HOST: '127.0.0.1' }, handleSignals: false, brokerUrl: url });
    let stopped = false;
    return { ctx, stop: async () => { if (stopped) { return; } stopped = true; await ctx.shutdown(); } };
  }

  /* run one TCK test: NEW_TEST, the scenario, wait for its summary (END_TEST after `ms`), parse */
  async function runTck(name, params, scenario, { ms = 20000 } = {}) {
    const from = results.length;
    await ctl.publishAsync('SPARKPLUG_TCK/TEST_CONTROL', `NEW_TEST edge ${name} ${params.join(' ')}`, { qos: 1 });
    await sleep(500);
    const ctx = await scenario();
    const summary = async wait => {
      const t0 = Date.now();
      for (;;) {
        const r = results.slice(from).find(x => /OVERALL:/.test(x));   /* a summary, or "OVERALL: NOT EXECUTED" when the test could not start */
        if (r) { return r; }
        if (Date.now() - t0 > wait) { return null; }
        await sleep(200);
      }
    };
    let text = await summary(ms);
    if (!text) { await ctl.publishAsync('SPARKPLUG_TCK/TEST_CONTROL', 'END_TEST', { qos: 1 }); text = await summary(10000); }
    await ctx?.stop?.();
    await sleep(500);
    assert.ok(text, `${name}: no summary on SPARKPLUG_TCK/RESULT`);
    const rows = new Map();
    for (const line of text.split(/\r?\n/)) {
      const m = /^([\w:-]+): (.*);$/.exec(line.trim());
      if (m) { rows.set(m[1], m[2]); }
    }
    for (const [id, r] of rows) { if (id !== 'OVERALL' && !id.startsWith('Monitor:')) { all.set(id + ' @' + name, [r, name]); } }
    return { text, rows, overall: rows.get('OVERALL') };
  }

  /*
   * Where TCK 3.0.0 and the 3.0.0 specification text disagree. Each entry is a TCK check that contradicts the
   * spec; spec.test.mjs asserts the same statement against the spec text instead. Nothing else may FAIL.
   * Utils.hasValue() requires long_value for UInt32, but spec § 6.4.16 Basic Types (Sparkplug_6_Payloads.adoc)
   * maps UInt32 to the protobuf uint32 field, i.e. int_value — which is what the simulator sends.
   */
  const UINT32 = 'TCK Utils.hasValue wants long_value for UInt32; the spec (§ 6.4.16 Basic Types) says uint32 = int_value';
  const TCK_VS_SPEC = {
    'operational-behavior-data-publish-dbirth-values': UINT32,
    'topics-dbirth-metrics': UINT32,
    'operational-behavior-data-publish-nbirth-values': UINT32,
    'topics-nbirth-metrics': UINT32
  };
  const known = id => TCK_VS_SPEC[id.replace(/^tck-id-/, '')];
  const fails = rows => [...rows].filter(([id, r]) => id !== 'OVERALL' && r.startsWith('FAIL') && !known(id));
  const waived = rows => [...rows].filter(([id, r]) => r.startsWith('FAIL') && known(id));
  const report = (name, r) => `${name}: OVERALL ${r.overall}\n` + fails(r.rows).map(([id, v]) => `  ${id}: ${v}`).join('\n')
    + waived(r.rows).map(([id]) => `\n  waived (TCK vs spec) ${id}: ${known(id)}`).join('');

  test('SessionEstablishmentTest', async t => {
    /* the TCK checks the edge node subscribed to the host's STATE before its NBIRTH (phid-wait): configure the primary host */
    const r = await runTck('SessionEstablishmentTest', [HOST_ID, GROUP, EDGE, ...DEVICES], () => startSim({ primaryHostId: HOST_ID }));
    t.diagnostic(report('SessionEstablishmentTest', r));
    assert.deepEqual(fails(r.rows), []);
  });

  test('SendDataTest', async t => {
    /* one device: the TCK checks the topic of the last DDATA before the test ends (NDATA and DDATA both seen)
       against the device it was given, so a DDATA from another device fails topics-ddata-topic */
    const r = await runTck('SendDataTest', [HOST_ID, GROUP, EDGE, DEVICES[0]], async () => {
      const app = await startSim({ devices: only([DEVICES[0]]) });
      /* node-level data (NDATA) comes from the factory's alarms */
      setTimeout(() => {
        try {
          const sim = app.ctx.sim;
          let id = [...sim.alarms.catalog.keys()][0];
          if (!id) { sim.setAlarmCatalog([{ id: 'TCK-1', code: 'TCK-1', text: 'TCK alarm' }]); id = 'TCK-1'; }
          sim.raiseAlarm(id);
        } catch { /* stopped */ }
      }, 2000);
      return app;
    });
    t.diagnostic(report('SendDataTest', r));
    assert.deepEqual(fails(r.rows), []);
  });

  test('SendComplexDataTest', async t => {
    const r = await runTck('SendComplexDataTest', [HOST_ID, GROUP, EDGE, DEVICES[0]], () => startSim(), { ms: 8000 });
    t.diagnostic(report('SendComplexDataTest', r));
    assert.deepEqual(fails(r.rows), []);
  });

  test('ReceiveCommandTest', async t => {
    const r = await runTck('ReceiveCommandTest', [HOST_ID, GROUP, EDGE, DEVICES[0]], () => startSim());
    t.diagnostic(report('ReceiveCommandTest', r));
    assert.deepEqual(fails(r.rows), []);
  });

  test('SessionTerminationTest', async t => {
    const r = await runTck('SessionTerminationTest', [HOST_ID, GROUP, EDGE, DEVICES[0]], async () => {
      const app = await startSim();
      await sleep(2500);
      const ctl2 = app.ctx.sim.tags().find(x => x.address?.control === 'Sim_DeviceOffline');
      app.ctx.sim.write(ctl2.id, DEVICES[0], 'client');   /* DDEATH */
      await sleep(1000);
      await app.stop();                                   /* NDEATH, then DISCONNECT */
      return app;
    });
    t.diagnostic(report('SessionTerminationTest', r));
    assert.deepEqual(fails(r.rows), []);
  });

  test('PrimaryHostTest', async t => {
    /* the edge node waits for STATE from HOST_ID; the TCK plays that host (wrong host, offline, old timestamp, online) */
    const app = await startSim({ primaryHostId: HOST_ID });
    await sleep(1500);
    const r = await runTck('PrimaryHostTest', [HOST_ID, GROUP, EDGE, DEVICES[0]], async () => app, { ms: 45000 });
    t.diagnostic(report('PrimaryHostTest', r));
    assert.deepEqual(fails(r.rows), []);
  });
});

if (pre.skip) { test('Eclipse Sparkplug TCK (Edge Node profile)', { skip: pre.skip }, () => {}); }
