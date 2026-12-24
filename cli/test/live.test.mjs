/* Live commands against a stub of the control API (contracts/control-api.md shapes). */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { run, EXIT } from '../src/cli.mjs';

const calls = [];
let plant = null;
let params = { timeFactor: 1, paused: false, faultRate: 1, noise: 1 };
let server, api;

const MACHINE = {
  code: 'COMP-01', state: 'Running', reason: null, speed: 12.4, speedUnit: 'm3/min',
  activeFailures: [{ id: 'oilCoolerFouling', p: 0.4, phase: 'detectable' }],
  signals: [{ name: 'DischargePressure', value: 7.1, unit: 'bar', quality: 0, qualityName: 'Good' }, { name: 'OilTemp', value: 81, unit: 'degC', quality: 2156527616, qualityName: 'Bad' }]
};

before(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const json = body ? JSON.parse(body) : null;
      calls.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body: json });
      const send = (status, obj, type = 'application/json') => { res.writeHead(status, { 'content-type': type }); res.end(type === 'application/json' ? JSON.stringify(obj) : obj); };
      const r = req.method + ' ' + url.pathname;
      if (r === 'GET /health') { return send(200, { ok: true, plant, simTime: '2026-12-18T12:00:00.000Z', timeFactor: params.timeFactor, paused: params.paused, opcuaEndpoint: 'opc.tcp://localhost:4850/UA/PlantSim' }); }
      if (r === 'GET /state') { return send(200, { plant, machines: [MACHINE] }); }
      if (r === 'POST /plant') {
        if (json.type === 'nope') { return send(404, { error: 'unknown plant type nope' }); }
        setTimeout(() => { plant = { type: json.type, size: json.size, seed: json.seed ?? 42 }; }, 30);
        return send(202, { type: json.type, size: json.size, seed: json.seed ?? 42, counts: { tags: 99 } });
      }
      if (r === 'POST /params') { params = { ...params, ...json }; return send(200, params); }
      if (r === 'GET /machines/COMP-01') { return send(200, MACHINE); }
      if (url.pathname.startsWith('/machines/')) { return send(404, { error: 'unknown machine' }); }
      if (r === 'POST /scenarios/inject') { return send(200, { truthId: 'T-1' }); }
      if (r === 'POST /scenarios/clear') { return send(200, { cleared: 1 }); }
      if (r === 'POST /sensor-fault') { return send(200, { paths: ['a/b/OilTemp'] }); }
      if (r === 'GET /events') { return send(200, [{ id: 'COMP-01:E1', seq: 1, kind: 'state', occurredAt: '2026-12-18T12:00:00.000Z', workUnit: 'COMP-01', data: { state: 'Running' } }]); }
      if (r === 'GET /tags') { return url.searchParams.get('format') === 'csv' ? send(200, 'nodeId,path\nns=1;s=x,x\n', 'text/csv') : send(200, [{ nodeId: 'ns=1;s=x', dataType: 'Double', unit: 'bar' }]); }
      send(404, { error: 'no route' });
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  api = 'http://127.0.0.1:' + server.address().port;
});
after(() => server.close());

async function cli(...argv) {
  const out = [];
  const code = await run([...argv, '--json', '--api', api], { stdout: s => out.push(s), stderr: s => out.push(s), env: {} });
  return { code, doc: JSON.parse(out.join('\n')) };
}
const last = () => calls[calls.length - 1];

test('start applies the plant and waits until the sim reports it', async () => {
  const r = await cli('start', 'food-beverage', '--size', 's', '--seed', '7', '--time-factor', '60');
  assert.equal(r.code, EXIT.OK, JSON.stringify(r.doc));
  assert.equal(r.doc.data.ready, true);
  const post = calls.find(c => c.method === 'POST' && c.path === '/plant');
  assert.deepEqual(post.body, { type: 'food-beverage', size: 'S', seed: 7, timeFactor: 60 });
});

test('status lists machines with active failures', async () => {
  const r = await cli('status');
  assert.equal(r.code, EXIT.OK);
  assert.equal(r.doc.data.plant.type, 'food-beverage');
  assert.deepEqual(r.doc.data.machines[0].activeFailures, ['oilCoolerFouling@40%']);
});

test('speed, pause and resume set params; bad factors are usage errors', async () => {
  assert.equal((await cli('speed', '120')).code, EXIT.OK);
  assert.deepEqual(last().body, { timeFactor: 120 });
  assert.equal((await cli('pause')).doc.data.paused, true);
  assert.equal((await cli('resume')).doc.data.paused, false);
  const before = calls.length;
  assert.equal((await cli('speed', '9000')).code, EXIT.USAGE);
  assert.equal((await cli('speed', '')).code, EXIT.USAGE);
  assert.equal((await cli('start', 'food-beverage', '--seed', '1.5')).code, EXIT.USAGE);
  assert.equal(calls.length, before, 'nothing is sent on a usage error');
});

test('machine shows signal quality', async () => {
  const r = await cli('machine', 'COMP-01');
  assert.equal(r.code, EXIT.OK);
  assert.equal(r.doc.data.signals[1].qualityName, 'Bad');
  const missing = await cli('machine', 'NOPE');
  assert.equal(missing.code, EXIT.API);
  assert.equal(missing.doc.error.code, 'NOT_FOUND');
});

test('inject, clear and sensor-fault send the control API bodies', async () => {
  const i = await cli('inject', 'COMP-01', 'oilCoolerFouling', '--start-p', '0.5', '--pf-hours', '2', '--hold');
  assert.equal(i.code, EXIT.OK);
  assert.deepEqual(last().body, { machine: 'COMP-01', failureMode: 'oilCoolerFouling', startP: 0.5, hold: true, pfHours: 2 });
  assert.equal(i.doc.data.truthId, 'T-1');
  await cli('clear', 'COMP-01');
  assert.deepEqual(last().body, { machine: 'COMP-01' });
  const s = await cli('sensor-fault', '--machine', 'COMP-01', '--fault', 'STALE', '--hold-sec', '60');
  assert.equal(s.code, EXIT.OK);
  assert.deepEqual(last().body, { fault: 'STALE', machine: 'COMP-01', holdSec: 60 });
  assert.equal((await cli('sensor-fault', '--machine', 'COMP-01', '--fault', 'MELT')).code, EXIT.USAGE);
  assert.equal((await cli('sensor-fault', '--fault', 'STALE')).code, EXIT.USAGE);
  assert.equal((await cli('inject', 'COMP-01', 'x', '--start-p', '2')).code, EXIT.USAGE);
});

test('events and tags', async () => {
  const e = await cli('events', '--machine', 'COMP-01', '--limit', '5');
  assert.equal(e.code, EXIT.OK);
  assert.deepEqual(last().query, { machine: 'COMP-01', limit: '5' });
  const t = await cli('tags', '--subscription', 'A');
  assert.equal(t.doc.data[0].nodeId, 'ns=1;s=x');
  const csv = await cli('tags', '--format', 'csv');
  assert.match(csv.doc.data, /^nodeId,path/);
});

test('API errors exit 4 with the sim\'s message', async () => {
  const r = await cli('start', 'nope');
  assert.equal(r.code, EXIT.API);
  assert.equal(r.doc.error.message, 'unknown plant type nope');
  assert.equal(r.doc.error.details.status, 404);
});

test('an unreachable sim exits 3', async () => {
  const out = [];
  const code = await run(['status', '--json', '--api', 'http://127.0.0.1:1'], { stdout: s => out.push(s), env: {} });
  assert.equal(code, EXIT.UNREACHABLE);
  assert.equal(JSON.parse(out.join('\n')).error.code, 'UNREACHABLE');
});
