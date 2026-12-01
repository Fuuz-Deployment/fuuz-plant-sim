/*
 * MTConnect semantics the XSDs cannot express.
 *
 *   1. Vocabulary: every DataItem type / subType / category / units of every preset exists in the standard for the
 *      version the agent declares (MTConnect SysML model facts: model-facts.json, or the model itself when cached).
 *   2. Header and sequence rules (MTConnect Part 1, Fundamentals, MTConnectStreams Header: firstSequence,
 *      lastSequence, nextSequence, instanceId): first <= last, next = last + 1 at the end of the buffer, every
 *      sequence inside [first, last] and unique, instanceId stable across requests and documents.
 *   3. /sample chunking: from + count returns contiguous sequences, nextSequence = last returned + 1, chunks chain
 *      with no gap or overlap, from = nextSequence at the end returns nothing, path filters keep next past the scan.
 *   4. UNAVAILABLE (Part 2, "Unavailable" / Part 1 agent initialisation): every data item starts UNAVAILABLE, every
 *      data item is in /current, conditions use <Unavailable/>, samples are numbers / 3-vectors or UNAVAILABLE.
 *   5. SHDR: every line our adapter sends reads, under cppagent 2.8's tokenizer / mapper rules (shdr-ref.mjs), as
 *      exactly the observation the feed meant (values, conditions, MESSAGE nativeCode|text, quoting and escaping).
 * Docker part: the same header / chunking / UNAVAILABLE rules and the vocabulary (Agent device included) against the
 * real cppagent containers, plus a MESSAGE with a pipe and quotes going through cppagent end to end.
 *
 * Skips: the docker part without Docker / the image (see schema.test.mjs); the model cross-check without the cached
 * SysML model (node conformance/mtconnect/facts.mjs --fetch). Nothing here needs Python except that cross-check.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { PRESETS, preset, startApp, get, api, sleep, parseXml, header, observations, dataItems, dockerSkipReason, startContainer, APP } from './lib.mjs';
import { loadFacts, deriveFacts, modelCached, subset, FACTS_FILE, MODEL } from './facts.mjs';
import { WAIVERS, makeWaiverLedger } from './waivers.mjs';
import { readLine, tokenize } from './shdr-ref.mjs';

const facts = loadFacts();
const ledger = makeWaiverLedger();
const ran = new Set();
const dockerSkip = dockerSkipReason();
const mod = f => import(new URL('file:///' + path.join(APP, 'src', 'mtc', f).replace(/\\/g, '/')).href);

const vnum = v => { const [a, b] = String(v).split('.').map(Number); return a * 100 + (b || 0); };
const after = (a, b) => vnum(a) > vnum(b);

/* ── 1. vocabulary ────────────────────────────────────────────────────────────────────────── */
/* returns { findings: ["<id> <type>: <problem>"], warnings: [...] } */
export function vocabulary(items, version) {
  const findings = [], warnings = [];
  for (const di of items) {
    const { id, type, subType, category, units } = di;
    if (!type || type.includes(':')) { continue; }   /* extension types: not the standard's business (namespace checked by the XSD test) */
    const f = facts.types[type];
    const tag = `${id} ${type}`;
    if (!f) { findings.push(`${tag}: not a type in the standard (model ${MODEL.revision.slice(0, 7)})`); continue; }
    if (category !== 'CONDITION' && category !== f.category) { findings.push(`${tag}: category ${category} (model: ${f.category})`); }
    if (f.introduced && after(f.introduced, version)) { findings.push(`${tag}: introduced in ${f.introduced}, document is ${version}`); }
    if (f.deprecated && !after(f.deprecated, version)) { warnings.push(`${tag}: deprecated since ${f.deprecated}`); }
    if (subType) {
      const s = f.subTypes[subType];
      if (!s) { findings.push(`${tag}: subType ${subType} is not defined for ${type}`); }
      else {
        if (s.introduced && after(s.introduced, version)) { findings.push(`${tag}: subType ${subType} introduced in ${s.introduced}, document is ${version}`); }
        if (s.deprecated && !after(s.deprecated, version)) { warnings.push(`${tag}: subType ${subType} deprecated since ${s.deprecated}`); }
      }
    }
    if (category === 'SAMPLE' && f.units) {
      /* the deprecated OVERRIDE subType (SPINDLE_SPEED, PATH_FEEDRATE, AXIS_FEEDRATE, ROTARY_VELOCITY) is a percentage */
      const ok = units === f.units || (subType === 'OVERRIDE' && units === 'PERCENT');
      if (!units) { findings.push(`${tag}: SAMPLE without units (model: ${f.units})`); }
      else if (!ok) { findings.push(`${tag}: units ${units} (model: ${f.units})`); }
    }
  }
  return { findings, warnings };
}

function judge(t, presetName, backend, { findings, warnings }) {
  const bad = findings.filter(f => !ledger.model(presetName, backend, f));
  for (const w of [...new Set(warnings)]) { t.diagnostic('deprecated (allowed): ' + w); }
  for (const f of findings.filter(x => !bad.includes(x))) { t.diagnostic('waived: ' + f); }
  assert.deepEqual(bad, [], `${presetName}: data items the standard does not allow:\n  ${bad.join('\n  ')}`);
}

test('model-facts.json matches the MTConnect SysML model', { skip: modelCached() ? false : 'SysML model not cached (node conformance/mtconnect/facts.mjs --fetch)' }, () => {
  const full = deriveFacts();
  assert.ok(full, 'could not derive facts from the cached model (Python?)');
  const want = subset(full);
  const have = JSON.parse(fs.readFileSync(FACTS_FILE, 'utf8'));
  assert.deepEqual(have.types, want.types, 'regenerate with node conformance/mtconnect/facts.mjs --write');
  assert.deepEqual(have.missing, want.missing);
  assert.deepEqual(have.units, want.units);
});

/* ── 2–4 against one agent (Node in-process, or a container) ─────────────────────────────────── */
async function sequenceRules(A, label, { schemaVersion }) {
  const probe = parseXml((await get(A + '/probe')).text);
  const cur1 = parseXml((await get(A + '/current')).text);
  const cur2 = parseXml((await get(A + '/current')).text);
  const h1 = header(cur1), h2 = header(cur2), hp = header(probe);
  assert.equal(h1.instanceId, h2.instanceId, `${label}: instanceId stable between requests`);
  assert.equal(hp.instanceId, h1.instanceId, `${label}: same instanceId in Devices and Streams`);
  assert.match(String(h1.instanceId), /^\d+$/);
  for (const h of [h1, h2]) {
    const [f, l, n, b] = [+h.firstSequence, +h.lastSequence, +h.nextSequence, +h.bufferSize];
    assert.ok(f >= 1 && f <= l, `${label}: 1 <= firstSequence ${f} <= lastSequence ${l}`);
    assert.equal(n, l + 1, `${label}: /current nextSequence = lastSequence + 1`);
    assert.ok(l - f + 1 <= b, `${label}: buffer holds lastSequence - firstSequence + 1 = ${l - f + 1} <= bufferSize ${b}`);
  }
  const seqs = observations(cur1).map(o => o.sequence);
  assert.equal(new Set(seqs).size, seqs.length, `${label}: /current sequences unique`);
  assert.ok(seqs.every(s => s >= +h1.firstSequence && s <= +h1.lastSequence), `${label}: /current sequences inside [first, last]`);
  assert.ok(!Number.isNaN(Date.parse(h1.creationTime)), `${label}: creationTime`);
  if (vnum(schemaVersion) >= 107) { assert.ok(hp.deviceModelChangeTime && h1.deviceModelChangeTime, `${label}: deviceModelChangeTime in ${schemaVersion} headers`); }

  /* chunking: three chained chunks of 25 from firstSequence */
  let from = +header(parseXml((await get(A + '/current')).text)).firstSequence;
  let prevNext = null;
  for (let k = 0; k < 3; k++) {
    const doc = parseXml((await get(`${A}/sample?from=${from}&count=25`)).text);
    const h = header(doc);
    const got = observations(doc).map(o => o.sequence).sort((a, b) => a - b);
    const avail = Math.min(25, +h.lastSequence - from + 1);
    assert.equal(got.length, avail, `${label}: chunk ${k} from ${from}: ${avail} observations expected, got ${got.length}`);
    got.forEach((s, i) => assert.equal(s, from + i, `${label}: chunk ${k} contiguous from ${from}`));
    if (got.length) { assert.equal(+h.nextSequence, got[got.length - 1] + 1, `${label}: nextSequence = last returned + 1`); }
    if (prevNext !== null) { assert.equal(from, prevNext); }
    prevNext = from = +h.nextSequence;
  }
  /* past the end: nothing new yet → empty, nextSequence = from (or the next items if the machine moved on) */
  const endH = header(parseXml((await get(A + '/current')).text));
  const end = +endH.lastSequence + 1;
  const tail = parseXml((await get(`${A}/sample?from=${end}&count=5`)).text);
  const tailSeqs = observations(tail).map(o => o.sequence);
  if (tailSeqs.length) { assert.equal(Math.min(...tailSeqs), end, `${label}: sample from the end starts at ${end}`); }
  else { assert.equal(+header(tail).nextSequence, end, `${label}: empty sample keeps nextSequence = from`); }
  /* count larger than what is left: nextSequence = lastSequence + 1 */
  const big = parseXml((await get(`${A}/sample?from=${+endH.lastSequence - 3}&count=50`)).text);
  const bh = header(big);
  assert.equal(+bh.nextSequence, +bh.lastSequence + 1, `${label}: count beyond the end → nextSequence = lastSequence + 1`);
  /* a path filter: only matching items, nextSequence past every returned one */
  const execPath = encodeURIComponent('//DataItem[@type="EXECUTION"]');
  const f = parseXml((await get(`${A}/sample?from=${+bh.firstSequence}&count=3&path=${execPath}`)).text);
  const fo = observations(f);
  assert.ok(fo.every(o => o.local === 'Execution'), `${label}: path filter returns Execution only (${fo.map(o => o.local)})`);
  if (fo.length) { assert.ok(+header(f).nextSequence > Math.max(...fo.map(o => o.sequence)), `${label}: filtered nextSequence beyond the last returned`); }
  return { probe, cur: cur1 };
}

function unavailableRules(label, probe, cur) {
  const items = dataItems(probe).filter(d => d.deviceElement === 'Device');
  const obs = observations(cur);
  const byId = new Map();
  for (const o of obs) { if (!byId.has(o.dataItemId)) { byId.set(o.dataItemId, []); } byId.get(o.dataItemId).push(o); }
  const missing = items.filter(d => !byId.has(d.id)).map(d => d.id);
  assert.deepEqual(missing, [], `${label}: every data item of the device is in /current`);
  for (const d of items) {
    for (const o of byId.get(d.id)) {
      if (d.category === 'CONDITION') {
        assert.ok(['Normal', 'Warning', 'Fault', 'Unavailable'].includes(o.local), `${label}: ${d.id} condition element ${o.el}`);
        if (o.local === 'Unavailable' || o.local === 'Normal') { assert.ok(!o.attrs.nativeCode || o.local === 'Normal', `${label}: ${d.id} Unavailable carries no nativeCode`); }
      } else if (o.text !== 'UNAVAILABLE' && d.category === 'SAMPLE') {
        const three = /_3D$/.test(d.units || '') || d.type === 'PATH_POSITION';
        const parts = o.text.trim().split(/\s+/);
        assert.ok(parts.every(p => /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(p)) && (!three || parts.length === 3), `${label}: ${d.id} sample value '${o.text}'`);
      }
    }
  }
}

async function allUnavailable(A, label, itemsOf) {
  const doc = parseXml((await get(A + '/current')).text);
  const ids = new Set(itemsOf.map(d => d.id));
  const bad = observations(doc).filter(o => ids.has(o.dataItemId) && !(o.category === 'CONDITION' ? o.local === 'Unavailable' : o.text === 'UNAVAILABLE'));
  assert.deepEqual(bad.map(o => `${o.dataItemId}=${o.text || o.local}`), [], `${label}: every item UNAVAILABLE while the adapter link is down`);
}

for (const p of PRESETS) {
  test(`semantics, Node agent: ${p}`, async t => {
    const cfg = preset(p);
    const v = String(cfg.settings.schemaVersion);
    const app = await startApp(p);
    try {
      const A = app.agent();
      /* 4a. initialisation: the first observation of every data item is UNAVAILABLE (read before anything wraps) */
      const probe0 = parseXml((await get(A + '/probe')).text);
      const items = dataItems(probe0);
      const start = parseXml((await get(`${A}/sample?from=1&count=${Math.min(items.length, +header(probe0).bufferSize)}`)).text);
      if (+header(start).firstSequence === 1) {
        const firstObs = new Map();
        for (const o of observations(start).sort((a, b) => a.sequence - b.sequence)) { if (!firstObs.has(o.dataItemId)) { firstObs.set(o.dataItemId, o); } }
        const notUnavail = items.filter(d => { const o = firstObs.get(d.id); return !o || !(o.category === 'CONDITION' ? o.local === 'Unavailable' : o.text === 'UNAVAILABLE'); }).map(d => d.id);
        assert.deepEqual(notUnavail, [], `${p}: every data item starts UNAVAILABLE (sequences 1..${items.length})`);
      } else { t.diagnostic('buffer already wrapped; initial UNAVAILABLE not checked'); }
      await sleep(1200);
      /* 1. vocabulary */
      judge(t, p, 'node', vocabulary(items, v));
      ran.add('node ' + p);
      /* 2, 3 */
      const { probe, cur } = await sequenceRules(A, p, { schemaVersion: v });
      /* 4b */
      unavailableRules(p, probe, cur);
      const fl = await api(app.ui, 'POST', '/api/faults', { target: 'device', type: 'commLoss' });
      await sleep(300);
      await allUnavailable(A, p, items);
      await api(app.ui, 'DELETE', '/api/faults/' + fl.id);
      /* a model change (rename) = new instanceId, sequences restart */
      const i0 = header(cur).instanceId;
      await api(app.ui, 'PUT', '/api/device', { name: cfg.device.name + 'X' });
      await sleep(1200);
      const h = header(parseXml((await get(A + '/current')).text));
      assert.notEqual(h.instanceId, i0, `${p}: new instanceId after a device model change`);
      assert.ok(+h.instanceId > +i0, `${p}: instanceId grows`);
    } finally { await app.stop(); }
  });
}

/* ── 5. SHDR, read by cppagent's rules ──────────────────────────────────────────────────────── */
test('cppagent tokenizer port agrees with cppagent\'s own test vectors (test_package/shdr_tokenizer_test.cpp @ v2.8.0.6)', () => {
  const V = [
    ['   |hello   |   kitty| cat | ', ['', 'hello', 'kitty', 'cat', '']], ['hello|kitty|', ['hello', 'kitty', '']],
    ['|hello|kitty|', ['', 'hello', 'kitty', '']], ['"a\\|b"|z', ['a|b', 'z']], ['y|"\\|b\\|c"|z', ['y', '|b|c', 'z']],
    ['y|"a\\|b\\|"|z', ['y', 'a|b|', 'z']], ['a\\|b"|z', ['a\\', 'b"', 'z']], ['y|"a\\|b', ['y', '"a\\', 'b']],
    ['y|"a\\|', ['y', '"a\\', '']], ['y|"a\\|"z', ['y', '"a\\', '"z']], ['x|y||z', ['x', 'y', '', 'z']],
    ['hello|xxx={b="12345", c="xxxxx"}}|bbb', ['hello', 'xxx={b="12345", c="xxxxx"}}', 'bbb']]
  ];
  for (const [i, o] of V) { assert.deepEqual(tokenize(i), o, i); }
});

for (const p of PRESETS.filter(x => preset(x).settings.agentBackend === 'cppagent')) {
  test(`SHDR lines read back as the observations the feed meant (cppagent rules): ${p}`, async t => {
    const { Feed } = await mod('feed.mjs');
    const { ShdrAdapter } = await mod('shdr.mjs');
    const app = await startApp(p);
    const feed = new Feed(app.ctx.sim);
    const adapter = await new ShdrAdapter(feed, { port: 0, header: () => ['adapterVersion: 2.0', 'shdrVersion: 2'] }).start();
    const sent = [];
    feed.on('obs', o => { if (feed.linkUp) { sent.push(o); } });
    const sock = net.connect(adapter.port, '127.0.0.1');
    sock.setEncoding('utf8');
    const lines = [];
    let buf = '';
    sock.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { lines.push(buf.slice(0, i)); buf = buf.slice(i + 1); } });
    try {
      await sleep(500);
      /* awkward values through a MESSAGE item (if the preset has one) and an alarm → condition */
      const model = feed.model;
      const msg = model.dataItems.find(d => d.category === 'EVENT' && d.type === 'MESSAGE');
      const tricky = ['TOOL 12|LIFE "80%"', '"QUOTED"', 'back\\slash', '  padded  '];
      if (msg) { for (const v of tricky) { await api(app.ui, 'POST', `/api/tags/${msg.tagId}/write`, { value: v }); await sleep(120); } }
      const alarm = preset(p).alarms.find(a => a.condition !== false && a.condition !== 'none');
      if (alarm) { await api(app.ui, 'POST', `/api/alarms/${encodeURIComponent(alarm.id)}/raise`, {}); await sleep(400); await api(app.ui, 'POST', `/api/alarms/${encodeURIComponent(alarm.id)}/clear`, {}); }
      await sleep(1500);
      const byKey = new Map();
      for (const d of model.dataItems) {
        const e = { id: d.id, category: d.category, type: d.type, threeSpace: /_3D$/.test(d.units || '') || d.type === 'PATH_POSITION' };
        byKey.set(d.id, e); if (d.name) { byKey.set(d.name, e); }
      }
      const errors = [];
      const data = lines.filter(l => !l.startsWith('*'));
      for (const l of lines.filter(x => x.startsWith('*'))) { if (!/^\* [A-Za-z]+: ?.*$/.test(l) && !/^\* PONG \d+$/.test(l)) { errors.push('bad protocol command line: ' + l); } }
      const parsed = data.map(l => ({ line: l, ...readLine(l, byKey) }));
      for (const r of parsed) { for (const e of r.errors) { errors.push(`${r.line} → ${e}`); } if (r.observations.length !== 1) { errors.push(`${r.line} → ${r.observations.length} observations`); } }
      /* pair each line with the feed observation it came from (same data item, same timestamp); snapshot lines sent
         on connect do not go through the feed's obs event and are only parsed */
      const pool = new Map();
      for (const o of sent) { const k = o.id + '@' + new Date(o.ts).toISOString(); if (!pool.has(k)) { pool.set(k, []); } pool.get(k).push(o); }
      const clean = s => String(s ?? '').replace(/[|\r\n]/g, ' ').trim();
      let compared = 0;
      const seenMsg = new Set();
      for (const r of parsed) {
        const got = r.observations[0];
        if (!got || r.timestamp === undefined) { continue; }
        const o = pool.get(got.id + '@' + new Date(r.timestamp).toISOString())?.shift();
        if (!o) { continue; }
        compared++;
        if (o.kind === 'condition') {
          const lvl = o.level === 'UNAVAILABLE' ? undefined : o.level.toLowerCase();
          if ((got.props.level?.toLowerCase()) !== lvl) { errors.push(`${r.line}: level ${got.props.level}, sent ${o.level}`); }
          if ((got.props.nativeCode ?? '') !== clean(o.nativeCode)) { errors.push(`${r.line}: nativeCode ${got.props.nativeCode}, sent ${o.nativeCode}`); }
          if ((got.props.VALUE ?? '') !== clean(o.text)) { errors.push(`${r.line}: text '${got.props.VALUE}', sent '${o.text}'`); }
        } else if (o.value === 'UNAVAILABLE') {
          if (!got.unavailable) { errors.push(`${r.line}: should read as UNAVAILABLE`); }
        } else if (got.props.VALUE !== String(o.value).trim()) {
          errors.push(`${r.line}: value '${got.props.VALUE}' (nativeCode '${got.props.nativeCode ?? ''}'), sent '${o.value}'`);
        } else if (msg && o.id === msg.id) { seenMsg.add(o.value); }
      }
      t.diagnostic(`${data.length} SHDR lines read, ${compared} paired with their feed observation and compared`);
      assert.deepEqual(errors, [], `${p}: SHDR lines cppagent would read differently:\n  ${errors.join('\n  ')}`);
      assert.ok(compared >= 10, `${p}: only ${compared} lines compared`);
      if (msg) { assert.deepEqual(tricky.filter(v => !seenMsg.has(v)), [], `${p}: every MESSAGE write went through and read back`); }
    } finally { sock.destroy(); await adapter.close(); feed.close(); await app.stop(); }
  });
}

/* ── docker: the real cppagent ─────────────────────────────────────────────────────────────── */
const CPP = PRESETS.filter(p => preset(p).settings.agentBackend === 'cppagent');
CPP.forEach((p, i) => {
  test(`semantics, cppagent container: ${p}`, { skip: dockerSkip || false }, async t => {
    const cfg = preset(p);
    const v = String(cfg.settings.schemaVersion);
    const c = await startContainer(p, i + 10);
    try {
      assert.ok(c.ready, `${p}: container never reported AVAILABLE\n${c.logs().slice(-2000)}`);
      const A = c.agent;
      const probe = parseXml((await get(A + '/probe')).text);
      const items = dataItems(probe);
      judge(t, p, 'cppagent', vocabulary(items, v));
      ran.add('cppagent ' + p);
      const r = await sequenceRules(A, p + ' (cppagent)', { schemaVersion: v });
      unavailableRules(p + ' (cppagent)', r.probe, r.cur);
      /* MESSAGE end to end: what the client sees is exactly what was written */
      const msg = cfg.tags.find(tg => tg.address?.category === 'EVENT' && tg.address?.type === 'MESSAGE');
      if (msg) {
        const value = 'TOOL 12|LIFE "80%"';
        await api(c.ui, 'POST', `/api/tags/${msg.id}/write`, { value });
        await sleep(1500);
        const o = observations(parseXml((await get(A + '/current')).text)).find(x => x.dataItemId === msg.address.dataItemId);
        assert.equal(o?.text, value, `${p}: MESSAGE through SHDR → cppagent (got nativeCode '${o?.attrs.nativeCode ?? ''}')`);
        assert.ok(!o.attrs.nativeCode, `${p}: no nativeCode invented from the text`);
      }
      const fl = await api(c.ui, 'POST', '/api/faults', { target: 'device', type: 'commLoss' });
      await sleep(2500);
      await allUnavailable(A, p + ' (cppagent)', items.filter(d => d.deviceElement === 'Device'));
      await api(c.ui, 'DELETE', '/api/faults/' + fl.id);
    } finally { c.stop(); }
  });
});

test('every model waiver still matches something (or did not get the chance to)', t => {
  for (const w of WAIVERS.filter(x => x.model)) {
    const n = ledger.used.get(w.id);
    t.diagnostic(`waiver ${w.id}: ${n} finding(s)`);
    const couldRun = [...ran].some(r => { const [b, p] = r.split(' '); return (!w.backend || w.backend === b) && (!w.presets || w.presets.test(p)); });
    if (couldRun) { assert.ok(n > 0, `waiver ${w.id} matched nothing: drop it`); }
  }
  t.diagnostic(`facts from ${facts.source}`);
});
