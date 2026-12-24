/* i3X 1.0 end to end over HTTP: discovery, values, history, writes, envelopes, faults, auth, live edits. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { main } from '../src/main.ts';
import { startApp, client, request, sleep, vqtProblems } from './lib.mjs';

let app, c;
before(async () => { app = await startApp(); c = client(app.base); await sleep(1200); });
after(async () => { await app.stop(); });

const FILLER = 'cbus-l3-filler', SPEED = 'cbus-l3-filler-speed', SP = 'cbus-l3-filler-speed-setpoint', DRIVE = 'cbus-l3-filler-drive';
const resultOf = r => { assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.success, true, JSON.stringify(r.body)); return r.body.result; };

test('GET /info: spec version 1.0 and the required capability flags; no auth needed', async () => {
  const i = resultOf(await c.get('/info'));
  assert.equal(i.specVersion, '1.0');
  assert.deepEqual(i.capabilities, { query: { history: true }, update: { current: true, history: true }, subscribe: { stream: true } });
  assert.equal(i.serverName, 'Riverbend Columbus i3X');
});

test('namespaces, object types and relationship types are consistent', async () => {
  const ns = resultOf(await c.get('/namespaces'));
  const uris = new Set(ns.map(n => n.uri));
  assert.ok(uris.has('https://cesmii.org/i3x') && uris.has('https://isa.org/isa95'));
  const types = resultOf(await c.get('/objecttypes'));
  for (const t of types) {
    for (const k of ['elementId', 'displayName', 'namespaceUri', 'sourceTypeId', 'schema']) { assert.ok(t[k] !== undefined, `${t.elementId}.${k}`); }
    assert.ok(uris.has(t.namespaceUri), `${t.elementId} namespace registered`);
    if (t.schema.type === 'object') { assert.ok(t.schema.properties, `${t.elementId} has properties`); }
  }
  const filler = types.find(t => t.elementId === 'filler-type');
  assert.deepEqual(filler.related, { relationshipType: 'InheritsFrom', types: ['packaging-machine-type'] });
  assert.ok(filler.schema.properties.mainDrive.properties.current, 'inherited and nested schema served expanded');
  const isa = resultOf(await c.get('/objecttypes?namespaceUri=' + encodeURIComponent('https://isa.org/isa95')));
  assert.ok(isa.length >= 5 && isa.every(t => t.namespaceUri === 'https://isa.org/isa95'));
  const rels = resultOf(await c.get('/relationshiptypes'));
  const ids = new Set(rels.map(r => r.elementId));
  for (const r of rels) { assert.ok(ids.has(r.reverseOf), `${r.elementId} reverse ${r.reverseOf} registered`); assert.equal(r.relationshipId, r.elementId); }
  for (const k of ['HasParent', 'HasChildren', 'HasComponent', 'ComponentOf', 'SuppliesTo', 'SuppliedBy', 'Monitors', 'MonitoredBy']) { assert.ok(ids.has(k), k); }
});

test('bulk queries keep request order and length; misses are per item with HTTP 200', async () => {
  const r = await c.post('/objecttypes/query', { elementIds: ['nope', 'filler-type', 'motor-type'] });
  assert.equal(r.status, 200);
  assert.equal(r.body.success, false);
  assert.deepEqual(r.body.results.map(x => x.elementId), ['nope', 'filler-type', 'motor-type']);
  assert.deepEqual(r.body.results[0].responseDetail, { title: 'Not Found', status: 404, detail: 'Object type not found: nope' });
  assert.equal(r.body.results[1].result.elementId, 'filler-type');
  const rr = await c.post('/relationshiptypes/query', { elementIds: ['HasComponent'] });
  assert.equal(rr.body.success, true);
  assert.equal(rr.body.results[0].result.reverseOf, 'ComponentOf');
  const bad = await c.post('/objects/list', { ids: [] });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.success, false);
  assert.equal(bad.body.responseDetail.status, 400);
});

test('objects: one root, every relationship stored both ways, parentId matches HasParent', async () => {
  const roots = resultOf(await c.get('/objects?root=true'));
  assert.deepEqual(roots.map(o => o.elementId), ['riverbend']);
  const all = resultOf(await c.get('/objects?includeMetadata=true'));
  const byId = new Map(all.map(o => [o.elementId, o]));
  const types = new Set(resultOf(await c.get('/objecttypes')).map(t => t.elementId));
  const rels = new Map(resultOf(await c.get('/relationshiptypes')).map(r => [r.elementId, r.reverseOf]));
  assert.ok(all.length > 80);
  for (const o of all) {
    assert.ok(types.has(o.typeElementId), `${o.elementId} type`);
    assert.equal(o.isExtended, false);
    const m = o.metadata.relationships;
    if (o.parentId) { assert.equal(m.HasParent, o.parentId, `${o.elementId} HasParent`); } else { assert.equal(m.HasParent, undefined); }
    for (const [rel, targets] of Object.entries(m)) {
      for (const t of [].concat(targets)) {
        const back = [].concat(byId.get(t).metadata.relationships[rels.get(rel)] || []);
        assert.ok(back.includes(o.elementId), `${o.elementId} ${rel} ${t} has its reverse`);
      }
    }
    if (o.isComposition) { assert.ok([].concat(m.HasComponent).length > 0); }
  }
  const f = byId.get(FILLER);
  assert.equal(f.isComposition, true);
  assert.equal(f.metadata.typeNamespaceUri, 'urn:riverbend:packaging:1.0');
  assert.ok(f.metadata.relationships.HasComponent.includes(SPEED) && f.metadata.relationships.HasComponent.includes(DRIVE));
  assert.deepEqual(f.metadata.relationships.SuppliesTo, ['cbus-l3-capper']);
  assert.equal(byId.get(SPEED).metadata.relationships.ComponentOf, FILLER);
  assert.equal(byId.get(SPEED).metadata.system.tagId, 'FillerSpeed');
  const fillers = resultOf(await c.get('/objects?typeElementId=filler-type'));
  assert.deepEqual(fillers.map(o => o.elementId), [FILLER]);
  assert.equal(fillers[0].metadata, undefined, 'no metadata unless asked');
});

test('objects/related includes hierarchy and graph edges, filterable by type', async () => {
  const r = await c.post('/objects/related', { elementIds: [FILLER, 'nope'] });
  assert.equal(r.body.results[1].responseDetail.status, 404);
  const edges = r.body.results[0].result;
  const kinds = new Set(edges.map(e => e.sourceRelationship));
  for (const k of ['HasParent', 'HasChildren', 'HasComponent', 'SuppliesTo', 'MonitoredBy']) { assert.ok(kinds.has(k), k); }
  assert.equal(edges.find(e => e.sourceRelationship === 'HasParent').object.elementId, 'cbus-l3-filling');
  const only = (await c.post('/objects/related', { elementIds: ['cbus-l3'], relationshipType: 'HasChildren' })).body.results[0].result;
  assert.ok(only.every(e => e.sourceRelationship === 'HasChildren'));
  assert.ok(only.some(e => e.object.elementId === 'cbus-l3-filling'));
});

test('objects/value: leaves, compositions, maxDepth recursion through HasComponent only', async () => {
  const r = await c.post('/objects/value', { elementIds: [SPEED, FILLER, 'cbus', 'nope'] });
  assert.equal(r.body.success, false);
  const [leaf, comp, area, miss] = r.body.results;
  assert.deepEqual(vqtProblems(leaf.result), []);
  assert.equal(leaf.result.isComposition, false);
  assert.equal(typeof leaf.result.value, 'number');
  assert.ok(leaf.result.value > 500, 'filler running near 600 bpm');
  assert.equal(comp.result.isComposition, true);
  assert.equal(comp.result.components, undefined, 'maxDepth 1: no components');
  assert.equal(typeof comp.result.value.speed, 'number');
  assert.equal(typeof comp.result.value.mainDrive.current, 'number', 'nested composition in the value');
  assert.deepEqual({ value: area.result.value, quality: area.result.quality }, { value: null, quality: 'GoodNoData' });
  assert.equal(miss.responseDetail.detail, 'Element not found: nope');

  const two = (await c.post('/objects/value', { elementIds: [FILLER], maxDepth: 2 })).body.results[0].result;
  assert.ok(two.components[SPEED] && two.components[DRIVE]);
  assert.equal(two.components[DRIVE].components, undefined, 'depth 2 stops below the drive');
  const inf = (await c.post('/objects/value', { elementIds: [FILLER], maxDepth: 0 })).body.results[0].result;
  assert.ok(inf.components[DRIVE].components['cbus-l3-filler-drive-current']);
  for (const [id, v] of Object.entries(inf.components)) { assert.deepEqual(vqtProblems(v, id), []); }
  const line = (await c.post('/objects/value', { elementIds: ['cbus-l3'], maxDepth: 0 })).body.results[0].result;
  assert.ok(line.components['cbus-l3-oee'], 'line KPIs are components');
  assert.equal(line.components['cbus-l3-filling'], undefined, 'HasChildren are never included');
  assert.equal((await c.post('/objects/value', { elementIds: [FILLER], maxDepth: -1 })).status, 400);
});

test('every object answers a valid VQT', async () => {
  const all = resultOf(await c.get('/objects'));
  const r = await c.post('/objects/value', { elementIds: all.map(o => o.elementId), maxDepth: 0 });
  assert.equal(r.body.success, true);
  assert.equal(r.body.results.length, all.length);
  for (const x of r.body.results) { assert.deepEqual(vqtProblems(x.result, x.elementId), []); }
});

test('objects/history: newest first, time range, compositions, required times', async () => {
  await sleep(2200);
  const end = new Date(Date.now() + 1000).toISOString(), start = new Date(Date.now() - 600000).toISOString();
  const r = await c.post('/objects/history', { elementIds: [SPEED, FILLER, 'nope'], startTime: start, endTime: end, maxDepth: 2 });
  const [leaf, comp, miss] = r.body.results;
  assert.ok(leaf.result.values.length >= 2, 'speed changes every second');
  const ts = leaf.result.values.map(v => Date.parse(v.timestamp));
  assert.deepEqual(ts, [...ts].sort((a, b) => b - a), 'newest first');
  for (const v of leaf.result.values) { assert.deepEqual(vqtProblems(v), []); }
  assert.ok(comp.result.values.length >= 2);
  assert.equal(typeof comp.result.values[0].value.speed, 'number');
  assert.ok(comp.result.components[SPEED].values.length >= 2);
  assert.equal(miss.responseDetail.status, 404);
  const org = (await c.post('/objects/history', { elementIds: ['cbus'], startTime: start, endTime: end })).body.results[0].result.values;
  assert.equal(org.length, 1, 'an organizational object answers one GoodNoData point');
  assert.deepEqual(vqtProblems(org[0]), []);
  assert.deepEqual([org[0].value, org[0].quality], [null, 'GoodNoData']);
  const empty = await c.post('/objects/history', { elementIds: [SPEED], startTime: '2020-01-01T00:00:00Z', endTime: '2020-01-02T00:00:00Z' });
  assert.deepEqual(empty.body.results[0].result.values, []);
  assert.equal((await c.post('/objects/history', { elementIds: [SPEED] })).status, 400);
  /* history writes go into this server's own history: create, replace, validate */
  const iso = msAgo => new Date(Date.now() - msAgo).toISOString();
  const at = iso(30 * 60000);
  const put = await c.put('/objects/history', { updates: [
    { elementId: SPEED, value: { value: 512.5, quality: 'Good', timestamp: at } },
    { elementId: SPEED, value: { value: 513, quality: 'Good', timestamp: at } },
    { elementId: SPEED, value: { value: null, quality: 'Good', timestamp: at } },
    { elementId: SPEED, value: { value: 1, quality: 'Good', timestamp: '2026-01-15 08:00' } },
    { elementId: SPEED, value: { value: 1, quality: 'Good', timestamp: iso(3 * 3600000) } },
    { elementId: SPEED, value: { value: 1, quality: 'Good', timestamp: iso(-5 * 60000) } },
    { elementId: SPEED, value: { value: 400, quality: 'Good', timestamp: iso(40 * 60000) } },
    { elementId: 'cbus', value: { value: 1, quality: 'Good', timestamp: at } },
    { elementId: 'nope', value: { value: 1, quality: 'Good', timestamp: at } }
  ] });
  assert.deepEqual(put.body.results.map(x => x.success), [true, true, false, false, false, false, true, false, false]);
  assert.deepEqual(put.body.results.filter(x => !x.success).map(x => x.responseDetail.status), [400, 400, 400, 400, 403, 404]);
  assert.match(put.body.results[4].responseDetail.detail, /older than the history/, 'the server would drop it at once: no success for it');
  assert.match(put.body.results[5].responseDetail.detail, /in the future/);
  const back = (await c.post('/objects/history', { elementIds: [SPEED], startTime: iso(60 * 60000), endTime: iso(20 * 60000) })).body.results[0].result.values;
  assert.deepEqual(back.map(v => v.value), [513, 400], 'newest first whatever the order written; the second write at a time replaced the first');
  assert.equal(back[0].timestamp, at);
  app.sim.setSettings({ historyWrites: 'off' });
  try {
    assert.equal((await c.put('/objects/history', { updates: [] })).status, 501);
    assert.equal((await c.get('/info')).body.result.capabilities.update.history, false);
  } finally { app.sim.setSettings({ historyWrites: 'on' }); }
});

test('PUT /objects/value (writeMode override): set points keep the value, simulated values and compositions take it as an override', async () => {
  const r = await c.put('/objects/value', { updates: [
    { elementId: SP, value: { value: 450 } },
    { elementId: SPEED, value: { value: 1 } },
    { elementId: FILLER, value: { value: { bowlLevel: 61.5, mainDrive: { vibration: 2.5 } } } },
    { elementId: 'nope', value: { value: 1 } },
    { elementId: SP, value: {} },
    { elementId: FILLER, value: { value: { noSuchAttribute: 1 } } },
    { elementId: 'cbus', value: { value: 1 } }
  ] });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.results.map(x => x.success), [true, true, true, false, false, false, false]);
  assert.equal(r.body.results[0].result, null);
  assert.deepEqual(r.body.results.slice(3).map(x => x.responseDetail.status), [404, 400, 400, 403]);
  assert.equal((await c.post('/objects/value', { elementIds: [SP] })).body.results[0].result.value, 450);
  assert.equal(app.sim.get('FillerSpeedSP').value, 450);
  assert.equal(app.sim.get('FillerDriveVibration').value, 2.5, 'nested component written');
  /* the echo of a composition's own current value is accepted (what the CESMII suite does) */
  const cur = (await c.post('/objects/value', { elementIds: ['cbus-air-b'] })).body.results[0].result.value;
  assert.equal((await c.put('/objects/value', { updates: [{ elementId: 'cbus-air-b', value: { value: cur, quality: 'Good' } }] })).body.success, true);
  await c.put('/objects/value', { updates: [{ elementId: SP, value: { value: 600 } }] });
});

test('PUT /objects/value (writeMode writable): read-only leaves and changed read-only parts are refused', async () => {
  app.sim.setSettings({ writeMode: 'writable' });
  try {
    const r = await c.put('/objects/value', { updates: [
      { elementId: SP, value: { value: 470 } },
      { elementId: SPEED, value: { value: -5 } },
      { elementId: FILLER, value: { value: { speed: -5 } } },
      { elementId: FILLER, value: { value: { speedSetpoint: 480 } } }
    ] });
    assert.deepEqual(r.body.results.map(x => x.success), [true, false, false, true]);
    assert.deepEqual(r.body.results.slice(1, 3).map(x => x.responseDetail.status), [403, 403]);
    assert.equal(app.sim.get('FillerSpeedSP').value, 480);
  } finally { app.sim.setSettings({ writeMode: 'override' }); await c.put('/objects/value', { updates: [{ elementId: SP, value: { value: 600 } }] }); }
});

test('PUT /objects/value: what a numeric tag cannot hold is refused per item, and a composition with one bad part changes nothing', async () => {
  const before = [app.sim.get('FillerSpeedSP').value, app.sim.get('FillerDriveVibration').value];
  for (const value of ['abc', {}, null, []]) {
    const r = await c.put('/objects/value', { updates: [{ elementId: SP, value: { value } }, { elementId: 'cbus-l3-filler-speed-setpoint', value: { value: before[0] } }] });
    assert.deepEqual(r.body.results.map(x => x.success), [false, true], JSON.stringify(value));
    assert.equal(r.body.results[0].responseDetail.status, 400);
  }
  const comp = await c.put('/objects/value', { updates: [{ elementId: FILLER, value: { value: { speedSetpoint: before[0] + 7, mainDrive: { vibration: 'abc' } } } }] });
  assert.equal(comp.body.results[0].responseDetail.status, 400);
  assert.deepEqual([app.sim.get('FillerSpeedSP').value, typeof app.sim.get('FillerDriveVibration').value], [before[0], 'number']);
});

test('a body over 1 MB is answered 413; basePath "/" serves the API at the root', async () => {
  const big = await c.post('/objects/value', JSON.stringify({ elementIds: ['x'.repeat(3 << 20)] }));
  assert.equal(big.status, 413);
  app.sim.setSettings({ basePath: '/' });
  try { assert.equal((await request(`http://127.0.0.1:${app.ctx.server.port}/info`)).status, 200); }
  finally { app.sim.setSettings({ basePath: '/v1' }); }
  assert.equal((await c.get('/info')).status, 200);
});

test('a port already taken: the server says so and stays on the old one', async () => {
  const busy = net.createServer(); await new Promise(r => busy.listen(0, '127.0.0.1', r));
  const free = net.createServer(); await new Promise(r => free.listen(0, '127.0.0.1', r));
  const old = free.address().port; await new Promise(r => free.close(r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'port-')), file = path.join(dir, 'c.json');
  const cfg = JSON.parse(fs.readFileSync(new URL('../presets/packaging-line-3.json', import.meta.url), 'utf8'));
  cfg.settings.port = old;
  fs.writeFileSync(file, JSON.stringify(cfg));
  const own = await main({ env: { STATE_FILE: file, UI_PORT: '0', UI_HOST: '127.0.0.1' }, handleSignals: false, protocolHost: '127.0.0.1' });
  try {
    assert.equal(own.server.port, old);
    own.sim.setSettings({ port: busy.address().port });
    await own.server.whenSettled();
    assert.equal(own.server.port, old);
    assert.equal((await request(`http://127.0.0.1:${old}/v1/info`)).status, 200);
    assert.ok(own.sim.log.entries.some(e => /cannot listen on port .* staying on/.test(e.summary)));
    /* a port set while the power is off is used at power on */
    const next = busy.address().port;
    const off = own.sim.injectFault({ target: 'device', type: 'powerOff' });
    own.sim.setSettings({ port: next });
    await own.server.whenSettled();
    await new Promise(r => busy.close(r));
    own.sim.clearFault(off.id);
    await own.server.whenSettled();
    assert.equal(own.server.port, next);
  } finally { await own.server.close(); await own.shutdown(); busy.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('gzip on request, CORS, error envelopes for unknown paths and bad JSON', async () => {
  const g = await request(app.base() + '/objects', { gzip: true });
  assert.equal(g.headers['content-encoding'], 'gzip');
  assert.equal(g.body.success, true);
  const plain = await c.get('/info');
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.equal(plain.headers['access-control-allow-origin'], '*');
  const pre = await request(app.base() + '/objects/value', { method: 'OPTIONS', headers: { Origin: 'http://x', 'Access-Control-Request-Method': 'POST' } });
  assert.equal(pre.status, 204);
  const nf = await request(app.base().replace('/v1', '') + '/objects');
  assert.equal(nf.status, 404);
  assert.equal(nf.body.success, false);
  const badJson = await c.post('/objects/value', '{not json');
  assert.equal(badJson.status, 400);
  assert.deepEqual(Object.keys(badJson.body.responseDetail).sort(), ['detail', 'status', 'title']);
});

test('live tag edits change the address space', async () => {
  const api = (m, p, b) => fetch(app.ui + p, { method: m, headers: { 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }).then(r => r.json());
  const added = await api('POST', '/api/tags', { id: 'FillerCo2', name: 'Filler CO2 purge', dataType: 'float32', unit: 'bar', generator: { type: 'constant', value: 1.2 }, address: { parentId: FILLER, attribute: 'co2Purge', elementId: 'cbus-l3-filler-co2' } });
  assert.equal(added.id, 'FillerCo2', JSON.stringify(added));
  await sleep(1200);
  const v = (await c.post('/objects/value', { elementIds: ['cbus-l3-filler-co2', FILLER] })).body.results;
  assert.equal(v[0].result.value, 1.2);
  assert.equal(v[1].result.value.co2Purge, 1.2);
  const bad = await fetch(app.ui + '/api/tags', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'Orphan', dataType: 'float32', generator: { type: 'constant', value: 1 }, address: { parentId: 'cbus-l3-filling' } }) });
  assert.equal(bad.status, 400, 'a work cell is not a composition');
  await api('DELETE', '/api/tags/FillerCo2');
  assert.equal((await c.post('/objects/list', { elementIds: ['cbus-l3-filler-co2'] })).body.results[0].responseDetail.status, 404);
});

test('device faults: source loss → Bad, latency, protocol errors, power off', async () => {
  const api = (m, p, b) => fetch(app.ui + p, { method: m, headers: { 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }).then(r => r.json());
  let f = await api('POST', '/api/faults', { target: 'device', type: 'commLoss' });
  await sleep(150);
  const lost = (await c.post('/objects/value', { elementIds: [SPEED, FILLER] })).body.results;
  assert.deepEqual([lost[0].result.value, lost[0].result.quality], [null, 'Bad']);
  assert.deepEqual([lost[1].result.value, lost[1].result.quality], [null, 'Bad']);
  await api('DELETE', '/api/faults/' + f.id);
  await sleep(150);
  assert.equal((await c.post('/objects/value', { elementIds: [SPEED] })).body.results[0].result.quality, 'Good');

  f = await api('POST', '/api/faults', { target: 'FillerBowlLevel', type: 'quality', params: { quality: 'uncertain' } });
  await sleep(1200);
  const u = (await c.post('/objects/value', { elementIds: ['cbus-l3-filler-bowl-level', FILLER] })).body.results;
  assert.equal(u[0].result.quality, 'Uncertain');
  assert.equal(typeof u[0].result.value, 'number');
  assert.equal(u[1].result.quality, 'Uncertain', 'one uncertain component makes the composition Uncertain');
  await api('DELETE', '/api/faults/' + f.id);

  f = await api('POST', '/api/faults', { target: 'device', type: 'latency', params: { ms: 300 } });
  const t0 = Date.now();
  await c.get('/info');
  assert.ok(Date.now() - t0 >= 280);
  await api('DELETE', '/api/faults/' + f.id);

  f = await api('POST', '/api/faults', { target: 'device', type: 'protocolError', params: { rate: 1 } });
  const e = await c.get('/namespaces');
  assert.equal(e.status, 500);
  assert.equal(e.body.responseDetail.status, 500);
  await api('DELETE', '/api/faults/' + f.id);

  f = await api('POST', '/api/faults', { target: 'device', type: 'powerOff' });
  await sleep(200);
  await assert.rejects(c.get('/info', { timeout: 1000 }));
  await api('DELETE', '/api/faults/' + f.id);
  await sleep(300);
  assert.equal((await c.get('/info')).status, 200);
});

test('bearer token: 401 everywhere but /info', async () => {
  const a = await startApp({}, { I3X_AUTH_TOKEN: 's3cret' });
  try {
    const cc = client(a.base);
    assert.equal((await cc.get('/info')).status, 200);
    const r = await cc.get('/namespaces');
    assert.equal(r.status, 401);
    assert.equal(r.body.responseDetail.title, 'Unauthorized');
    assert.equal((await cc.get('/namespaces', { headers: { Authorization: 'Bearer s3cret' } })).status, 200);
  } finally { await a.stop(); }
});

test('a port taken while the power is off is tried again until it is free', async () => {
  const taken = net.createServer(), port = app.ctx.server.port;
  const seq0 = app.sim.log.seq, errors = () => app.sim.log.entries.filter(e => e.seq > seq0 && e.dir === 'error' && /trying again/.test(e.summary)).length;
  const answers = () => new Promise(r => { const s = net.connect(port, '127.0.0.1'); s.on('connect', () => { s.destroy(); r(true); }); s.on('error', () => r(false)); });
  const f = app.sim.injectFault({ target: 'device', type: 'powerOff' });
  try {
    await sleep(300);
    await new Promise((r, j) => taken.once('error', j).listen(port, '127.0.0.1', r));
    app.sim.clearFault(f.id);
    await sleep(300);
    assert.equal(errors(), 1);
  } finally { await new Promise(r => taken.close(r)); }
  await sleep(2500);
  assert.equal(await answers(), true);
});
