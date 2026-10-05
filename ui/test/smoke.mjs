#!/usr/bin/env node
/*
 * Smoke test of the mock control API: every route in contracts/control-api.md answers with the
 * documented shape, the plant moves, a plant swap lands, SSE streams. Exits 1 on any failure.
 */
import http from 'node:http';
import { createMock } from '../mock/server.mjs';

let failures = 0;
const ok = (cond, what) => { if (cond) { console.log('  ok   ' + what); } else { failures += 1; console.log('  FAIL ' + what); } };
const has = (o, keys) => o && keys.every(k => k in o);

const mock = createMock({ applyDelayMs: 100, prerollMin: 30, timeFactor: 60 });
const base = await mock.listen(0);

async function call(method, p, body) {
  const res = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* csv */ }
  return { status: res.status, json, text, type: res.headers.get('content-type') };
}
const get = p => call('GET', p);
const post = (p, b) => call('POST', p, b);
const sleep = ms => new Promise(r => setTimeout(r, ms));

try {
  console.log('health and plant selection');
  for (const p of ['/', '/health']) {
    const h = await get(p);
    ok(h.status === 200 && has(h.json, ['ok', 'service', 'opcuaEndpoint', 'plant', 'simTime', 'timeFactor', 'paused']) && h.json.service === 'plant-sim', 'GET ' + p);
  }
  const host = await get('/host');
  ok(host.status === 200 && host.json.simulator === true && has(host.json, ['notice', 'hostLabel', 'hostDescription', 'dockerHost', 'dockerEngine', 'container', 'process', 'sim'])
    && has(host.json.container, ['hostname', 'os', 'cpu', 'memory', 'uptimeSec']), 'GET /host (banner identity, same builder as the sim)');
  const types = await get('/plant-types');
  ok(types.status === 200 && Array.isArray(types.json) && types.json.length >= 3, 'GET /plant-types lists ' + types.json?.length + ' types');
  ok(types.json.every(t => has(t, ['id', 'name', 'description', 'card', 'unitOfWork', 'bound', 'sizes']) && has(t.unitOfWork, ['kind', 'label'])), 'plant type shape');
  ok(types.json.every(t => Object.values(t.sizes).every(c => has(c, ['machines', 'tags', 'estSamplesPerSec', 'proposed', 'subscriptionA', 'subscriptionB']))), 'sizes carry resolver counts');
  ok(types.json.some(t => !t.bound) && types.json.some(t => t.bound), 'both bound and unbound types present');
  const steelM = types.json.find(t => t.id === 'steel-processing')?.sizes.M;
  ok(steelM && steelM.machines === 12, 'synthetic steel plant M has 12 WorkUnits');

  const pv = await get('/plant-types/steel-processing/preview?size=M');
  ok(pv.status === 200 && has(pv.json, ['plantType', 'size', 'enterprise', 'site', 'counts', 'nodes', 'machines']) && !('tags' in pv.json), 'GET preview (tags=0 omits tags)');
  ok(pv.json.nodes.every(n => has(n, ['key', 'code', 'status', 'level', 'name', 'path', 'parentCode'])), 'preview node shape');
  ok(pv.json.machines.every(m => has(m, ['code', 'name', 'archetype', 'archetypeName', 'mode', 'process', 'modules', 'failureModes'])), 'preview machine shape');
  ok(new Set(pv.json.nodes.map(n => n.level)).size >= 5 && pv.json.nodes.some(n => n.status === 'existing') && pv.json.nodes.some(n => n.status === 'proposed'), 'binding has existing and proposed nodes across levels');
  ok(new Set(pv.json.machines.map(m => m.code.split('-')[0])).size > 0 && new Set(pv.json.nodes.filter(n => n.level === 'Area').map(n => n.code)).size === 3, 'synthetic plant has 3 areas');
  const pvt = await get('/plant-types/steel-processing/preview?size=S&tags=1');
  ok(Array.isArray(pvt.json.tags) && pvt.json.tags.length === pvt.json.counts.tags && pvt.json.tags[0].nodeId.startsWith('ns=1;s='), 'preview tags=1 returns the resolver tag list');
  ok((await get('/plant-types/nope/preview')).status === 404, 'unknown plant type → 404');
  ok((await get('/plant-types/example/preview?size=L')).status === 400, 'unknown size → 400');
  const fx = await get('/plant-types/example/preview?size=S');
  ok(fx.json.nodes.find(n => n.code === 'RF01')?.status === 'existing' && fx.json.nodes.find(n => n.code === 'RF01-STANDS')?.status === 'proposed', 'contract fixture resolves with its binding');

  const plant = await get('/plant');
  ok(plant.status === 200 && has(plant.json, ['type', 'size', 'seed', 'appliedAt', 'startSimTime', 'counts', 'nodes', 'machines']), 'GET /plant');

  console.log('live state');
  const s1 = await get('/state');
  ok(s1.status === 200 && has(s1.json, ['plant', 'simTime', 'timeFactor', 'paused', 'machines']) && s1.json.plant.type === 'steel-processing' && s1.json.machines.length === 12, 'GET /state');
  const MS = ['code', 'name', 'path', 'areaCode', 'lineCode', 'archetype', 'mode', 'state', 'stateIndex', 'reason', 'stateSince', 'speed', 'speedUnit', 'phase', 'uow', 'job', 'goodCount', 'scrapCount', 'runHours', 'activeFailures', 'alarms', 'sensorFaults', 'factsSeq', 'eventsSeq', 'cmdLastSeq'];
  ok(s1.json.machines.every(m => has(m, MS)), 'MachineSummary has every documented field');
  ok(s1.json.machines.every(m => m.alarms.every(a => has(a, ['code', 'severity', 'since', 'text', 'moduleCode']))), 'alarms carry {code, severity, since, text, moduleCode}');
  ok(s1.json.machines.every(m => has(m, ['nominalSpeed', 'paused', 'tooling'])), 'MachineSummary carries nominalSpeed, paused, tooling (real sim superset)');
  ok(s1.json.machines.some(m => m.mode === 'mesDriven' && m.job), 'an MES-driven line carries a job');
  await sleep(2500);
  const s2 = await get('/state');
  const good = st => st.machines.reduce((a, m) => a + m.goodCount, 0);
  ok(Date.parse(s2.json.simTime) > Date.parse(s1.json.simTime) && good(s2.json) > good(s1.json), 'sim time advances and counts climb');
  const states = new Set(s2.json.machines.map(m => m.state));
  ok(states.size >= 2, 'machines are in ' + states.size + ' different states');

  const md = await get('/machines/RF01');
  ok(md.status === 200 && has(md.json, ['signals', 'events', 'facts', 'commands']) && md.json.signals.length > 10 && has(md.json.signals[0], ['path', 'name', 'module', 'value', 'quality', 'unit', 'class']), 'GET /machines/:code');
  ok((await get('/machines/NOPE')).status === 404, 'unknown machine → 404');
  const tree = await get('/tree');
  ok(tree.status === 200 && has(tree.json, ['enterprise', 'site', 'nodes']) && tree.json.nodes[0].children.length > 0, 'GET /tree');
  const tagsA = await get('/tags?subscription=A');
  ok(Array.isArray(tagsA.json) && tagsA.json.every(t => t.subscription === 'A'), 'GET /tags subscription=A');
  const csvB = await get('/tags?format=csv&subscription=B');
  const lines = csvB.text.trim().split('\n');
  ok(csvB.type.startsWith('text/csv') && lines[0].startsWith('nodeId,path') && lines.length - 1 === 2 * 12, 'GET /tags csv sub B = Facts/Seq + Facts/Ring per WorkUnit (' + (lines.length - 1) + ' rows)');
  ok((await get('/tags?subscription=X')).status === 400, 'bad subscription → 400');
  const ev = await get('/events?limit=5');
  ok(Array.isArray(ev.json) && ev.json.length === 5 && ev.json.every(e => has(e, ['id', 'seq', 'kind', 'occurredAt', 'workUnit', 'data']) && e.id === e.workUnit + ':E' + e.seq), 'GET /events (with workUnit)');
  const evm = await get('/events?machine=RF02&limit=50');
  ok(evm.json.every(e => e.id.startsWith('RF02:E')), 'GET /events?machine filters');
  const since = ev.json[ev.json.length - 1].seq;
  ok((await get('/events?machine=RF02&sinceSeq=' + since)).json.every(e => e.seq > since), 'GET /events?sinceSeq filters');
  const fa = await get('/facts?limit=20');
  ok(Array.isArray(fa.json) && fa.json.length > 0 && fa.json.every(f => has(f, ['id', 'seq', 'type', 'occurredAt', 'workUnit', 'payload']) && f.id === f.workUnit + ':' + f.seq), 'GET /facts ids are <WorkUnit>:<seq>');

  console.log('control');
  const pr = await post('/params', { timeFactor: 9999, noise: -3 });
  ok(pr.json.timeFactor === 600 && pr.json.noise === 0, 'POST /params clamps');
  await post('/params', { timeFactor: 60 });
  ok((await get('/params')).json.timeFactor === 60, 'GET /params');
  const sc = await get('/scenarios');
  ok(Array.isArray(sc.json) && sc.json.length > 0 && has(sc.json[0], ['machine', 'moduleCode', 'failureMode', 'name', 'category', 'usageDriven', 'active', 'p', 'phase', 'truthId']), 'GET /scenarios');
  const inj = await post('/scenarios/inject', { machine: 'RF01', failureMode: 'gearboxBearingWear', startP: 0.5, hold: true });
  ok(inj.status === 200 && inj.json.truthId, 'POST /scenarios/inject');
  ok((await get('/scenarios')).json.some(x => x.machine === 'RF01' && x.failureMode === 'gearboxBearingWear' && x.active), 'injected mode is active');
  ok((await post('/scenarios/clear', { machine: 'RF01', failureMode: 'gearboxBearingWear' })).status === 200, 'POST /scenarios/clear');
  ok((await post('/sensor-fault', { machine: 'RF01', fault: 'COMMS', holdSec: 30 })).status === 200, 'POST /sensor-fault');
  ok((await post('/sensor-fault', { machine: 'RF01', fault: 'BOGUS' })).status === 400, 'bad sensor fault → 400');
  ok((await post('/machines/SL01/mode', { mode: 'mesDriven' })).json.mode === 'mesDriven', 'POST /machines/:code/mode');
  const c1 = await post('/machines/RF02/command', { type: 'Resume', payload: {} });
  ok(c1.status === 200 && c1.json.status === 'Failed', 'POST command refuses Resume when not paused');
  const c2 = await post('/machines/RF02/command', { type: 'Pause', payload: {} });
  ok(c2.json.status === 'Acknowledged', 'POST command Pause acknowledged');
  const cmds = await get('/commands?machine=RF02');
  ok(cmds.json.length === 2 && cmds.json.every(c => has(c, ['workUnit', 'seq', 'code', 'type', 'payload', 'receivedAt', 'status', 'message']) && c.workUnit === 'RF02'), 'GET /commands shape (with workUnit)');
  const acks = (await get('/facts?machine=RF02&limit=200')).json.filter(f => f.type === 'CommandAck' || f.type === 'CommandFailed');
  ok(acks.length >= 2, 'commands emit CommandAck/CommandFailed facts');

  const bf = await post('/backfill', { days: 1 });
  ok(bf.status === 202 && bf.json.jobId, 'POST /backfill → 202');
  await sleep(1200);
  const bj = await get('/backfill/' + bf.json.jobId);
  ok(bj.status === 200 && has(bj.json, ['status', 'simFrom', 'simTo', 'simCursor', 'progress', 'rows', 'rowsPerSec']) && bj.json.progress > 0, 'GET /backfill/:jobId progresses');

  console.log('stream');
  const frames = await new Promise(resolve => {
    const got = [];
    const req = http.get(base + '/stream', res => {
      res.setEncoding('utf8');
      res.on('data', d => { got.push(d); });
    });
    setTimeout(() => { req.destroy(); resolve(got.join('')); }, 2300);
  });
  ok(/event: state\ndata: \{/.test(frames) && (frames.match(/event: state/g) || []).length >= 2, 'GET /stream sends state frames every second');
  ok(/event: (event|fact)\n/.test(frames), 'GET /stream sends event/fact frames');

  const pt = await get('/plant-types/plastics-molding/tags?size=S&format=csv&subscription=B');
  ok(pt.status === 200 && pt.text.split('\n')[0].startsWith('nodeId,path,site') && pt.text.trim().split('\n').length - 1 === 4, 'GET /plant-types/:id/tags (pre-apply export)');
  ok((await get('/plant-types/nope/tags')).status === 404, 'pre-apply tags of an unknown type → 404');

  console.log('services (harness, collector, netctl, qdb)');
  const hh = await get('/api/harness/health');
  ok(hh.status === 200 && has(hh.json, ['ok', 'qdb', 'schedule', 'sink']), 'harness /health');
  const st = await get('/api/harness/streams');
  ok(st.json.length === 4 && st.json.every(x => has(x, ['stream', 'watermark', 'lagSec', 'lastRun', 'pendingWindows'])), 'harness /streams: 4 streams');
  const ht = await get('/api/harness/health-table?workunit=RF01');
  ok(ht.json.length > 0 && ht.json.every(r => r.workunit === 'RF01' && has(r, ['module', 'indicator', 'value', 'score', 'status', 'rulH', 'confidence', 'failureMode', 'since', 'detail'])), 'harness /health-table?workunit=');
  ok(Array.isArray((await get('/api/harness/signals')).json), 'harness /signals');
  const sc0 = await get('/api/harness/score/latest');
  ok(sc0.status === 200 && has(sc0.json, ['window', 'assetWeeks', 'summary', 'byFailureMode', 'events', 'falseAlertList']), 'harness /score/latest');
  ok((await post('/api/harness/sink/offline', { offline: true })).json.offline === true, 'harness sink offline');
  const runOff = await post('/api/harness/run', {});
  ok(Object.entries(runOff.json).filter(([k]) => k !== 'ms').every(([, r]) => r.windows === 0), 'sink offline: a run pushes nothing, watermarks hold');
  await post('/api/harness/sink/offline', { offline: false });
  const cs = await get('/api/collector/stats');
  ok(cs.status === 200 && has(cs.json, ['opcua', 'questdb', 'buffer', 'rowsPerSec', 'totals', 'rings']) && Object.keys(cs.json.rings.perWorkUnit).length === 12, 'collector /stats');
  const w1 = await post('/api/netctl/wan', { state: 'down', mode: 'reject' });
  ok(w1.json.state === 'down' && w1.json.mode === 'reject' && w1.json.rules.length > 0, 'netctl cut');
  ok((await get('/api/harness/health')).json.sink.offline === true, 'mock: a WAN cut takes the harness sink offline (Phase F coupling)');
  ok((await post('/api/netctl/wan', { state: 'sideways' })).status === 400, 'netctl bad body → 400');
  const w2 = await post('/api/netctl/wan', { state: 'up' });
  ok(w2.json.state === 'up' && w2.json.rules.length === 0, 'netctl restore');
  const P = (await get('/tags?subscription=A')).json.find(t => t.dataType === 'Double').path;
  const sim0 = (await get('/state')).json.simTime;
  const qx = await get('/api/qdb/exec?query=' + encodeURIComponent("SELECT ts, avg_v, min_v, max_v, n, n_bad, n_uncertain FROM signal_1m WHERE path = '" + P + "' AND ts >= '" + new Date(Date.parse(sim0) - 3600e3).toISOString() + "' AND ts < '" + sim0 + "' ORDER BY ts"));
  ok(qx.status === 200 && qx.json.columns.map(c => c.name).join() === 'ts,avg_v,min_v,max_v,n,n_bad,n_uncertain' && qx.json.dataset.length >= 59, 'qdb /exec rollup shape (' + qx.json.dataset.length + ' buckets)');
  const qs = await get('/api/qdb/exec?query=' + encodeURIComponent("SELECT ts, state, prev_state, reason FROM machine_state WHERE workunit = 'RF01' AND ts < '" + sim0 + "' LATEST ON ts PARTITION BY workunit"));
  ok(qs.json.dataset.length === 1, 'qdb /exec state-before (LATEST ON)');

  console.log('plant swap');
  ok((await post('/plant', { type: 'nope', size: 'M' })).status === 404, 'POST /plant unknown type → 404');
  ok((await post('/plant', { type: 'example', size: 'L' })).status === 400, 'POST /plant unknown size → 400');
  const plantFrames = new Promise(resolve => {
    const got = [];
    const req = http.get(base + '/stream', res => { res.setEncoding('utf8'); res.on('data', d => got.push(d)); });
    setTimeout(() => { req.destroy(); resolve(got.join('')); }, 1500);
  });
  const ap = await post('/plant', { type: 'plastics-molding', size: 'S', seed: 7, timeFactor: 5 });
  ok(ap.status === 202 && ap.json.type === 'plastics-molding' && ap.json.seed === 7 && ap.json.counts.machines === 2, 'POST /plant → 202');
  await sleep(400);
  const h2 = (await get('/health')).json;
  ok(h2.plant.type === 'plastics-molding' && h2.plant.size === 'S' && h2.plant.seed === 7 && h2.timeFactor === 5, 'health reports the new plant');
  ok((await get('/state')).json.machines.length === 2, 'state follows the new plant');
  ok((await get('/nope')).status === 404, 'unknown route → 404');
  ok(/event: plant\ndata: \{"type":"plastics-molding"/.test(await plantFrames), 'SSE event: plant after the swap');
} catch (e) {
  failures += 1;
  console.log('  FAIL threw: ' + (e.stack || e));
} finally {
  await mock.close();
}

console.log(failures ? '\nsmoke: ' + failures + ' FAILED' : '\nsmoke: all passed');
process.exit(failures ? 1 : 0);
