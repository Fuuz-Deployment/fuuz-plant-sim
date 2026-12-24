/* What a command, an injection or a request body may ask for: a value the engine can't run is refused before anything
   changes, and an injection on an active failure mode moves the same episode forward. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { FailureRt } from '../src/failures.mjs';
import { Rng } from '../src/rng.mjs';
import { createApi } from '../src/api.mjs';
import { loadPlant } from '../src/plant.mjs';
import { miniEngine, fixtureEngine, FIXTURES } from './lib/mini.mjs';

const is400 = e => e.status === 400;

test('strip commands: lengths under 1 cm, unsafe quantities and slit counts over 64 fail; the usual ones run', () => {
  const { engine } = miniEngine([{ key: 'S', mode: 'mesDriven' }]);
  const cmd = (type, payload) => engine.command('S', { type, payload });
  const coil = { lotNumber: 'L1', weightKg: 4000, thicknessMm: 0.5, widthMm: 1000 };
  for (const mults of [0, 65, 1e9]) { assert.equal(cmd('CoilOn', { ...coil, mults }).status, 'Failed', 'mults ' + mults); }
  assert.equal(cmd('CoilOn', { ...coil, weightKg: Infinity }).status, 'Failed');
  assert.equal(cmd('CoilOn', { ...coil, mults: 64 }).status, 'Acknowledged');
  cmd('LoadJob', { workOrderNumber: 'W1' });
  const cut = p => cmd('LoadCutLine', { workOrderNumber: 'W1', sequence: 1, lengthM: 3, quantity: 10, ...p });
  for (const p of [{ lengthM: 1e-9 }, { lengthM: Infinity }, { quantity: Infinity }, { quantity: 1e300 }, { quantity: 0 }]) { assert.equal(cut(p).status, 'Failed', JSON.stringify(p)); }
  for (const p of [{ pieces: 5, pieceLengthM: 1e-9 }, { pieces: 1e300, pieceLengthM: 1 }]) { assert.equal(cmd('LoadPackingRun', p).status, 'Failed', JSON.stringify(p)); }
  assert.equal(cut({}).status, 'Acknowledged');
});

test('PLC/Cmd/Request: seq is a whole number from 1 to 4294967295 (LastSeq is a UInt32 that starts at 0)', () => {
  const { engine } = miniEngine([{ key: 'S', mode: 'mesDriven' }]);
  const m = engine.machines[0];
  const write = seq => m.writeRequest(JSON.stringify({ seq, code: 'C', type: 'Pause', payload: {} }), engine.now, 'opcua');
  for (const seq of [0, '0', -1, 1.5, 4294967296, null, '', [3], true, undefined]) { assert.match(write(seq).error || '', /whole number seq \(1 to 4294967295\)/, 'seq ' + seq); }
  assert.equal(m.cmdLastSeq, 0);
  assert.equal(write(4294967295).processed, true);
});

test('sensor fault hold and failure injection: not a usable number is a 400 and nothing changes', () => {
  const { engine } = fixtureEngine({ faultRate: 0, randomSensorFaults: false });
  const m = engine.machines.find(x => x.failures.length), fm = m.failures[0], path = m.signals[0].tag.path;
  for (const holdSec of ['abc', -1, 1e300, Infinity]) { assert.throws(() => engine.injectSensorFault({ path, fault: 'STALE', holdSec }), is400, String(holdSec)); }
  const inject = x => engine.inject({ machine: m.code, failureMode: fm.id, ...x });
  for (const x of [{ pfHours: 0 }, { pfHours: -2 }, { pfHours: 'soon' }, { startP: 'high' }]) { assert.throws(() => inject(x), is400, JSON.stringify(x)); }
  assert.equal(fm.active, false);
  assert.ok(inject({ startP: 0.5, pfHours: 2 }));
});

const mode = (over = {}) => {
  const truth = [], failed = [];
  const m = { code: 'WU', siteCode: 'S', areaCode: 'A', lineCode: 'L', engine: { emitTruth: fm => truth.push(fm.phase) }, onFailure: fm => failed.push(fm.id) };
  return { truth, failed, fm: new FailureRt({ id: 'wear', name: 'Wear', category: 'wear', mtbfHours: 1e9, onsetToPHours: { min: 10, max: 10 }, pfHours: { min: 30, max: 30 }, effects: [], atFailure: { reason: 'BREAKDOWN' }, ...over }, m, { ctx: {} }, new Rng(1, 'fm')) };
};

test('an injection on an active mode moves the same episode forward and takes its pfHours; it never moves back', () => {
  const { fm, truth, failed } = mode();
  const id = fm.inject(1000, { startP: 0.1 });
  assert.equal(fm.inject(2000, { startP: 0.5, pfHours: 3 }), id, 'same episode');
  assert.equal(fm.p, 0.5);
  assert.equal(fm.pMs, 2000);
  assert.deepEqual(truth, ['incipient', 'detectable']);
  fm.advance(3000, 2, 1);
  assert.ok(Math.abs(fm.p - 1) < 1e-9, 'P to F in 3 h: the half left of p 0.25..1 takes 2 h');
  fm.inject(4000, { startP: 0.2 });
  assert.ok(fm.p > 0.99, 'not back');
  fm.inject(5000, { startP: 1 });
  assert.deepEqual(failed, ['wear'], 'fails once');
});

test('an injection on a mode caught by its planned repair runs to failure', () => {
  const { fm, failed } = mode({ repair: { atP: 0.1, planProb: 1 } });
  fm._startTimeDriven(1000, 0, null, 'random');
  assert.notEqual(fm.planAt, null);
  fm.inject(2000, { startP: 0.9 });
  assert.equal(fm.planAt, null);
  fm.advance(3000, 100, 1);
  assert.deepEqual(failed, ['wear']);
});

test('control API: a body that is not a JSON object is a 400', async t => {
  const got = [];
  const api = createApi({ apply: async b => { got.push(b); return {}; } });
  await new Promise(r => api.listen(0, '127.0.0.1', r));
  t.after(() => { api.closeAllConnections(); api.close(); });
  const post = body => new Promise((resolve, reject) => {
    const q = http.request({ host: '127.0.0.1', port: api.address().port, method: 'POST', path: '/plant', headers: { host: 'localhost' } }, r => { r.resume(); r.on('end', () => resolve(r.statusCode)); });
    q.on('error', reject); q.end(body);
  });
  for (const b of ['null', '[]', '5', '"x"', '{']) { assert.equal(await post(b), 400, b); }
  assert.deepEqual(got, []);
  assert.equal(await post('{"type":"x"}'), 202);
});

test('a size named like an object method is unknown, not a crash', () => {
  assert.throws(() => loadPlant(FIXTURES, 'example', 'constructor'), is400);
});
