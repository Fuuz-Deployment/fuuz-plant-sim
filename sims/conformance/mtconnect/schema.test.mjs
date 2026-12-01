/*
 * MTConnect XSD conformance: every response document the simulator serves, validated against the official schemas
 * for the version it declares (sims/conformance/specs/mtconnect, github.com/mtconnect/schema @ 4a151f8).
 *
 *   node --test conformance/mtconnect/            (from sims/)
 *
 * Part 1, in-process, every preset on the Node agent (the Haas-style agent; also the fallback for the cppagent presets):
 *   /probe, /current, /sample?from=&count= (two chunks), /assets, the same under the device prefix, /current while the
 *   adapter link is down (all UNAVAILABLE) and while an alarm is active, and the error documents NO_DEVICE,
 *   OUT_OF_RANGE (from, at, count), INVALID_XPATH, INVALID_REQUEST, ASSET_NOT_FOUND. For the cppagent presets also
 *   the Devices.xml we write for cppagent.
 * Part 2, Docker: each cppagent preset in the real image (cppagent 2.8.0.6 fed by our SHDR adapter), with this working
 *   tree's src/ and presets/ mounted over the image's (MTC_CONF_MOUNT=0 to test the image as built).
 *
 * Skips: Part 1 and 2 need Python with xmlschema (sims/.venv-test or MTC_PYTHON); Part 2 needs Docker and the image
 * plant-sim/mtconnect-cnc:0.1.0 (MTC_IMAGE; MTC_DOCKER_TEST=0 skips it).
 * Deviations that are deliberate (vendor fidelity) or upstream are listed in waivers.mjs; anything else fails.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PRESETS, preset, startApp, get, api, sleep, parseXml, header, validateDocs, pythonSkipReason, dockerSkipReason, startContainer, APP } from './lib.mjs';
import { WAIVERS, makeWaiverLedger } from './waivers.mjs';

const pySkip = pythonSkipReason();
const dockerSkip = pySkip || dockerSkipReason();
const ledger = makeWaiverLedger();
const ran = new Set();   /* `${backend} ${preset}` that got as far as validating */

/* Validate, then split errors into waived / unwaived. Returns a printable list of unwaived problems. */
function check(t, presetName, backend, docs) {
  const res = validateDocs(docs);
  const notes = new Set();
  const bad = [];
  for (const d of docs) {
    const r = res.get(d.name);
    if (!r.schema || /^no vendored schema/.test(r.errors[0] || '')) { bad.push(`${d.name}: ${r.errors.join('; ')}`); continue; }
    if (d.expectSchema && !r.schema.startsWith(d.expectSchema)) { bad.push(`${d.name}: validated as ${r.schema}, expected ${d.expectSchema}`); }
    for (const e of r.errors) { if (!ledger.xsd(presetName, backend, e)) { bad.push(`${d.name} [${r.schema}]: ${e}`); } }
    if (r.note) { notes.add(r.note); }
  }
  for (const n of notes) { t.diagnostic(n); }
  t.diagnostic(`${docs.length} documents validated`);
  return bad;
}

async function errorDocs(A, name, docs) {
  const cases = [
    ['/NO-SUCH-DEVICE/probe', 'NO_DEVICE', 404],
    ['/sample?from=999999999', 'OUT_OF_RANGE', 400],
    ['/current?at=999999999', 'OUT_OF_RANGE', 400],
    ['/sample?count=999999999', 'OUT_OF_RANGE', 400],
    ['/current?path=' + encodeURIComponent('DataItem['), 'INVALID_XPATH', 400],
    ['/sample?from=abc', null, 400],
    ['/assets/NO-SUCH-ASSET', 'ASSET_NOT_FOUND', 404]
  ];
  const out = [];
  for (const [q, code, status] of cases) {
    const r = await get(A + q);
    out.push([q, r.status, status]);
    assert.ok(r.text.startsWith('<?xml'), `${name} ${q}: XML error document (got ${r.status} ${r.text.slice(0, 80)})`);
    const doc = parseXml(r.text);
    assert.equal(doc.local, 'MTConnectError', `${name} ${q}`);
    const codes = doc.children.find(c => c.local === 'Errors')?.children.map(e => e.attrs.errorCode) || [doc.children.find(c => c.local === 'Error')?.attrs.errorCode];
    if (code) { assert.ok(codes.includes(code), `${name} ${q}: errorCode ${codes} (expected ${code})`); }
    assert.ok(r.status >= 400 && r.status < 500, `${name} ${q}: HTTP ${r.status}`);
    docs.push({ name: `${name} ${q} ${r.status}`, text: r.text });
  }
  return out;
}

/* ── Part 1: Node agent, in-process ───────────────────────────────────────────────────────────── */
for (const p of PRESETS) {
  test(`XSD, Node agent: ${p}`, { skip: pySkip || false }, async t => {
    const cfg = preset(p);
    const v = String(cfg.settings.schemaVersion);
    const app = await startApp(p);
    try {
      ran.add('node ' + p);
      await sleep(1200);
      const A = app.agent();
      const docs = [];
      const fetchDoc = async (q, kind) => { const r = await get(A + q); assert.equal(r.status, 200, `${p} ${q}: ${r.text.slice(0, 200)}`); docs.push({ name: `${p} ${q}`, text: r.text, expectSchema: `MTConnect${kind}_${v}` }); return parseXml(r.text); };
      await fetchDoc('/probe', 'Devices');
      const cur = await fetchDoc('/current', 'Streams');
      const h = header(cur);
      const s1 = await fetchDoc(`/sample?from=${h.firstSequence}&count=40`, 'Streams');
      await fetchDoc(`/sample?from=${header(s1).nextSequence}&count=40`, 'Streams');
      await fetchDoc(`/${encodeURIComponent(cfg.device.name)}/current`, 'Streams');
      await fetchDoc('/assets', 'Assets');
      /* an active alarm: the condition item carries a Fault / Warning with nativeCode */
      const alarm = cfg.alarms.find(a => a.condition !== false && a.condition !== 'none');
      if (alarm) {
        await api(app.ui, 'POST', `/api/alarms/${encodeURIComponent(alarm.id)}/raise`, {});
        await sleep(600);
        const c = await fetchDoc('/current', 'Streams');
        assert.match(JSON.stringify(c, (k, val) => (k === 'parent' ? undefined : val)), /"(Fault|Warning)"/, `${p}: an active condition after raising ${alarm.id}`);
        await api(app.ui, 'POST', `/api/alarms/${encodeURIComponent(alarm.id)}/clear`, {});
      }
      /* adapter link down: every item UNAVAILABLE */
      const fl = await api(app.ui, 'POST', '/api/faults', { target: 'device', type: 'commLoss' });
      await sleep(300);
      await fetchDoc('/current', 'Streams');
      await api(app.ui, 'DELETE', '/api/faults/' + fl.id);
      await errorDocs(A, p, docs);
      for (const d of docs.filter(x => / \d{3}$/.test(x.name))) { d.expectSchema = `MTConnectError_${v}`; }
      /* the Devices.xml we would hand cppagent (cppagent presets only) */
      if (cfg.settings.agentBackend === 'cppagent') {
        const { CppAgent } = await import(new URL('file:///' + path.join(APP, 'src', 'mtc', 'cppagent.mjs').replace(/\\/g, '/')).href);
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mtc-devxml-'));
        const ca = new CppAgent({ dir: tmp, port: 5099, shdrPort: 7878, settings: () => app.ctx.sim.cfg.settings, feed: app.ctx.server.feed, log: () => {} });
        docs.push({ name: `${p} cppagent Devices.xml`, text: fs.readFileSync(ca.writeFiles(), 'utf8'), expectSchema: `MTConnectDevices_${v}` });
        fs.rmSync(tmp, { recursive: true, force: true });
      }
      const bad = check(t, p, 'node', docs);
      assert.deepEqual(bad, [], `${p}: unwaived XSD violations:\n  ${bad.join('\n  ')}`);
    } finally { await app.stop(); }
  });
}

/* ── Part 2: cppagent in Docker ──────────────────────────────────────────────────────────────── */
const CPP = PRESETS.filter(p => preset(p).settings.agentBackend === 'cppagent');
CPP.forEach((p, i) => {
  test(`XSD, cppagent container: ${p}`, { skip: dockerSkip || false }, async t => {
    const v = String(preset(p).settings.schemaVersion);
    const c = await startContainer(p, i);
    try {
      assert.ok(c.ready, `${p}: container never reported AVAILABLE\n${c.logs().slice(-2000)}`);
      ran.add('cppagent ' + p);
      const docs = [];
      const fetchDoc = async (q, kind) => { const r = await get(c.agent + q); assert.equal(r.status, 200, `${p} ${q}: ${r.text.slice(0, 200)}`); docs.push({ name: `${p} ${q}`, text: r.text, expectSchema: `MTConnect${kind}_${v}` }); return parseXml(r.text); };
      const probe = await fetchDoc('/probe', 'Devices');
      assert.match(header(probe).version, /^2\.8\./, 'cppagent 2.8 header version');
      const cur = await fetchDoc('/current', 'Streams');
      const h = header(cur);
      const s1 = await fetchDoc(`/sample?from=${h.firstSequence}&count=40`, 'Streams');
      await fetchDoc(`/sample?from=${header(s1).nextSequence}&count=40`, 'Streams');
      await fetchDoc('/assets', 'Assets');
      const alarm = preset(p).alarms.find(a => a.condition !== false && a.condition !== 'none');
      if (alarm) { await api(c.ui, 'POST', `/api/alarms/${encodeURIComponent(alarm.id)}/raise`, {}); await sleep(1500); await fetchDoc('/current', 'Streams'); }
      const fl = await api(c.ui, 'POST', '/api/faults', { target: 'device', type: 'commLoss' });
      await sleep(2000);
      await fetchDoc('/current', 'Streams');
      await api(c.ui, 'DELETE', '/api/faults/' + fl.id);
      for (const q of ['/NO-SUCH-DEVICE/probe', '/sample?from=999999999', '/current?path=' + encodeURIComponent('DataItem[')]) {
        const r = await get(c.agent + q);
        assert.ok(r.status >= 400 && r.text.includes('MTConnectError'), `${p} ${q}: ${r.status}`);
        docs.push({ name: `${p} ${q} ${r.status}`, text: r.text, expectSchema: `MTConnectError_${v}` });
      }
      const bad = check(t, p, 'cppagent', docs);
      assert.deepEqual(bad, [], `${p}: unwaived XSD violations:\n  ${bad.join('\n  ')}`);
    } finally { c.stop(); }
  });
});

test('every XSD waiver still matches something (or did not get the chance to)', { skip: pySkip || false }, t => {
  for (const w of WAIVERS.filter(x => x.xsd)) {
    const n = ledger.used.get(w.id);
    t.diagnostic(`waiver ${w.id}: ${n} XSD error(s)`);
    const couldRun = [...ran].some(r => { const [b, p] = r.split(' '); return (!w.backend || w.backend === b) && (!w.presets || w.presets.test(p)); });
    if (couldRun) { assert.ok(n > 0, `waiver ${w.id} matched nothing: the deviation is gone, drop the waiver`); }
  }
});

after(() => {});
