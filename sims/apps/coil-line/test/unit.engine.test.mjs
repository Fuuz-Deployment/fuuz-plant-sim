/* Engine: determinism, PLC command rules, rings, sensor faults, process models, coupling, shifts, ILP. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Rng } from '../src/engine/rng.mjs';
import { seqBaseFor } from '../src/engine/engine.mjs';
import { EVENT_RING, FACT_RING } from '../src/engine/machine.mjs';
import { shouldStore, newDeadbandState, markStored, signalPrefix, signalValue, eventLines, factLine, truthLine, sym, str } from '../src/engine/ilp.mjs';
import { Q } from '../src/engine/util.mjs';
import { miniEngine, fixtureEngine, tagVal, tagQ, sig, runUntil, T0 } from './lib/mini.mjs';

/* everything observable: events, facts, commands, truth, and a hash of every published sample */
function record(engine) {
  const log = [];
  const h = createHash('sha256');
  engine.on('event', (m, r) => log.push('E ' + JSON.stringify(r)));
  engine.on('fact', (m, r) => log.push('F ' + JSON.stringify(r)));
  engine.on('command', (m, r) => log.push('C ' + JSON.stringify(r)));
  engine.on('truth', r => log.push('T ' + JSON.stringify(r)));
  engine.sink = { sample: (i, t, v, q) => h.update(i + ':' + t + ':' + v + ':' + q + ';'), event() {}, fact() {}, command() {}, truth() {} };
  return { log, digest: () => h.digest('hex') };
}

test('determinism: same seed → identical event/fact/truth logs and samples over 2 sim-hours, however the clock is chunked', () => {
  const run = (seed, chunked) => {
    const { engine } = fixtureEngine({ seed, faultRate: 5, autoMes: true });
    const r = record(engine);
    engine.inject({ machine: 'RF01', failureMode: 'lubePumpWear', startP: 0.97, pfHours: 0.5 });
    const end = engine.startMs + 2 * 3600000;
    if (!chunked) { engine.advanceTo(end); }
    else {
      /* a 600× live clock with wall-time jitter: irregular chunks of sim time */
      const rng = new Rng('jitter');
      while (engine.now < end) { engine.advanceTo(Math.min(end, engine.now + Math.floor(rng.uniform(0, 90000)))); }
    }
    return { log: r.log, digest: r.digest() };
  };
  const a = run(11, false), b = run(11, true), c = run(12, false);
  assert.ok(a.log.length > 50, 'a busy log (' + a.log.length + ' records)');
  assert.ok(a.log.some(l => l.startsWith('T ')) && a.log.some(l => l.startsWith('C ')), 'truth and commands included');
  assert.deepEqual(a.log, b.log);
  assert.equal(a.digest, b.digest);
  assert.notDeepEqual(a.log, c.log, 'another seed gives another plant history');
});

test('MES-driven: no cut line → Starved/WAIT_JOB; every command type and its refusal rules', () => {
  const { engine } = fixtureEngine({ faultRate: 0, randomSensorFaults: false });
  const m = engine.machines[0];
  const cmd = (type, payload) => engine.command('RF01', { type, payload });
  const st = () => [tagVal(engine, 'RF01/Status/StateName'), tagVal(engine, 'RF01/Status/Reason')];
  engine.step();
  assert.deepEqual(st(), ['Starved', 'WAIT_JOB']);
  assert.equal(cmd('Bogus', {}).status, 'Failed');
  assert.match(cmd('LoadCutLine', { workOrderNumber: 'WO1', sequence: 1, lengthM: 3, quantity: 5 }).message, /no job/);
  assert.match(cmd('CoilOn', { lotNumber: 'L1' }).message, /weightKg/);
  assert.equal(cmd('SelectTooling', { toolingCode: 'T-CORR' }).status, 'Acknowledged');
  assert.ok(runUntil(engine, () => m.tooling === 'T-CORR', 3 * 3600000), 'tooling changeover completes');
  assert.equal(cmd('LoadJob', { workOrderNumber: 'WO1', productCode: 'TRIM-048-CHAR' }).status, 'Acknowledged');
  assert.match(cmd('LoadJob', { workOrderNumber: 'WO2' }).message, /another job/);
  assert.match(cmd('LoadCutLine', { workOrderNumber: 'WO1', sequence: 1, lengthM: 3, quantity: 5 }).message, /no coil/);
  assert.equal(cmd('CoilOn', { lotNumber: 'L1', materialCode: 'COIL-048-PM-CHAR', weightKg: 3000, thicknessMm: 0.48, widthMm: 1220 }).status, 'Acknowledged');
  assert.match(cmd('CoilOn', { lotNumber: 'L2', weightKg: 3000, thicknessMm: 0.48, widthMm: 1220 }).message, /already mounted/);
  assert.match(cmd('SelectTooling', { toolingCode: 'T-TRIM' }).message, /coil is mounted/);
  assert.match(cmd('LoadCutLine', { workOrderNumber: 'WO9', sequence: 1, lengthM: 3, quantity: 5 }).message, /wrong job/);
  assert.equal(cmd('LoadCutLine', { workOrderNumber: 'WO1', sequence: 1, lengthM: 3, quantity: 40 }).status, 'Acknowledged');
  assert.match(cmd('LoadCutLine', { workOrderNumber: 'WO1', sequence: 2, lengthM: 3, quantity: 5 }).message, /in progress/);
  assert.match(cmd('CoilOff', {}).message, /job is running/);
  assert.match(cmd('Resume', {}).message, /not paused/);
  assert.ok(runUntil(engine, () => tagVal(engine, 'RF01/Status/StateName') === 'Running', 3 * 3600000));
  assert.equal(cmd('Pause', {}).status, 'Acknowledged');
  engine.step();
  assert.deepEqual(st(), ['Idle', 'OPERATOR']);
  assert.equal(cmd('Resume', {}).status, 'Acknowledged');
  runUntil(engine, () => m.cutLine.done >= 10, 3600000);
  /* packing run interrupts the cut line, then waits for RestoreJob */
  assert.match(cmd('RestoreJob', { workOrderNumber: 'WO1', sequence: 1 }).message, /nothing interrupted/);
  assert.equal(cmd('LoadPackingRun', { pieces: 3, pieceLengthM: 1.2 }).status, 'Acknowledged');
  assert.ok(runUntil(engine, () => !m.cutLine, 3600000), 'packing run finished');
  engine.step();
  assert.deepEqual(st(), ['Starved', 'WAIT_JOB']);
  assert.match(cmd('RestoreJob', { workOrderNumber: 'WO1', sequence: 7 }).message, /wrong sequence/);
  assert.equal(cmd('RestoreJob', { workOrderNumber: 'WO1', sequence: 1 }).status, 'Acknowledged');
  assert.ok(runUntil(engine, () => m.cutLine.finished, 3600000));
  assert.equal(m.cutLine.done, 40);
  assert.match(cmd('CompleteJob', { workOrderNumber: 'WO2' }).message, /not the loaded job/);
  assert.equal(cmd('CompleteJob', { workOrderNumber: 'WO1' }).status, 'Acknowledged');
  assert.equal(cmd('CoilOff', {}).status, 'Acknowledged');
  assert.equal(m.uow, null);
  assert.ok(m.factHist.some(f => f.type === 'CoilEnd' && f.payload.lotNumber === 'L1' && f.payload.lengthRunM > 100));
  assert.ok(m.factHist.some(f => f.type === 'ToolingChanged' && f.payload.toolingCode === 'T-CORR'));
  const packing = m.factHist.filter(f => f.type === 'Count' && f.payload.packingRun);
  assert.equal(packing.reduce((a, f) => a + f.payload.pieces, 0) + packing.reduce((a, f) => a + f.payload.scrapPieces, 0) >= 3, true);
  /* Count facts sum to GoodCount; every command answered once */
  const counted = m.factHist.filter(f => f.type === 'Count').reduce((a, f) => a + f.payload.pieces, 0);
  assert.equal(counted, m.goodCount);
  assert.equal(m.factHist.filter(f => f.type === 'CommandAck' || f.type === 'CommandFailed').length, m.cmdLastSeq);
});

test('command mailbox: seq ≤ LastSeq ignored; LastResult JSON; autonomous machines refuse', () => {
  const { engine } = fixtureEngine({ faultRate: 0 });
  const m = engine.machines[0];
  const r1 = m.writeRequest(JSON.stringify({ seq: 5, code: 'C5', type: 'LoadJob', payload: { workOrderNumber: 'W' } }), engine.now);
  assert.equal(r1.status, 'Acknowledged');
  const facts = m.factHist.length;
  const r2 = m.writeRequest(JSON.stringify({ seq: 5, code: 'C5', type: 'CompleteJob', payload: { workOrderNumber: 'W' } }), engine.now);
  assert.equal(r2.processed, false);
  assert.ok(r2.ignored);
  assert.equal(m.writeRequest(JSON.stringify({ seq: 3, type: 'Pause' }), engine.now).processed, false);
  assert.equal(m.factHist.length, facts, 'no fact for an ignored repeat');
  assert.deepEqual(JSON.parse(tagVal(engine, 'RF01/PLC/Cmd/LastResult')), { seq: 5, code: 'C5', status: 'Acknowledged', message: 'job W loaded' });
  assert.equal(tagVal(engine, 'RF01/PLC/Cmd/LastSeq'), 5);
  assert.equal(m.writeRequest('nope', engine.now).processed, false);
  engine.setMode('RF01', 'autonomous');
  const r3 = engine.command('RF01', { type: 'Pause', payload: {} });
  assert.equal(r3.status, 'Failed');
  assert.match(r3.message, /autonomous/);
});

test('rings: ids, sizes, monotonic seqs; fact/event seq base is time-derived', () => {
  const { engine } = fixtureEngine({ modes: { RF01: 'autonomous' } });
  const m = engine.machines[0];
  const base = seqBaseFor(engine.startMs);
  assert.equal(base, Math.floor((T0 - Date.UTC(2020, 0, 1)) / 1000));
  engine.advanceTo(engine.startMs + 12 * 3600000);
  assert.equal(m.eventRing.length, EVENT_RING);
  assert.equal(m.factRing.length, FACT_RING);
  const ev = JSON.parse(m.eventsJson());
  const fa = JSON.parse(m.factsJson());
  assert.equal(ev.length, 128);
  assert.equal(fa.length, 64);
  for (let k = 1; k < ev.length; k++) { assert.equal(ev[k].seq, ev[k - 1].seq + 1); assert.equal(ev[k].id, 'RF01:E' + ev[k].seq); }
  for (let k = 1; k < fa.length; k++) { assert.equal(fa[k].seq, fa[k - 1].seq + 1); assert.equal(fa[k].id, 'RF01:' + fa[k].seq); }
  assert.ok(fa[0].seq > base);
  assert.equal(tagVal(engine, 'RF01/PLC/Facts/Seq'), m.factsSeq);
  for (const e of ev) { assert.ok(['state', 'production', 'alarm', 'quality'].includes(e.kind)); assert.ok(!('_t' in e)); }
  assert.ok(!ev.some(e => e.kind === 'production' && e.data.kind === 'piece'), 'no per-piece events');
  const counted = m.factHist.filter(f => f.type === 'Count').reduce((a, f) => a + f.payload.pieces, 0);
  assert.ok(m.factHist.length >= 2000 || (m.goodCount - counted >= 0 && m.goodCount - counted < 10), 'only the open Count batch is unposted');
  assert.ok(ev.every(e => e.workUnit === 'RF01') && fa.every(f => f.workUnit === 'RF01'), 'every record carries workUnit');
});

test('Count batching: every countBatchPieces pieces or countBatchSec, sum == GoodCount growth (autonomous: workOrderNumber null)', () => {
  const { engine } = fixtureEngine({ modes: { RF01: 'autonomous' } });
  const m = engine.machines[0];
  const counts = [];
  engine.on('fact', (mm, f) => { if (f.type === 'Count') { counts.push(f); } });
  const g0 = m.goodCount;
  engine.advanceTo(engine.startMs + 8 * 3600000);
  /* flush the open batch by waiting out countBatchSec with the machine stopped */
  m.paused = true;
  engine.advanceTo(engine.now + 40000);
  assert.equal(counts.reduce((a, f) => a + f.payload.pieces, 0), m.goodCount - g0);
  assert.ok(counts.every(f => f.payload.pieces + f.payload.scrapPieces <= 10 && f.payload.workOrderNumber === null && f.payload.postingKey === f.id));
});

test('sensor faults: COMMS / STALE / FLATLINE freeze with their codes, DRIFT goes BadOutOfRange, SPIKE is Good, COUNTER_RESET', () => {
  const { engine } = miniEngine([{ key: 'A', signals: [
    sig('T', { type: 'expr', expr: '50 + t % 7' }, { lo: 0, hi: 100 }),
    sig('C', { type: 'counter', rate: 2 }, { class: 'COUNTER', hi: 1e9 })
  ] }]);
  const P = engine.tags.find(t => t.signal === 'T').path;
  const qcode = () => tagQ(engine, 'A/T');
  engine.step();
  engine.injectSensorFault({ path: P, fault: 'COMMS', holdSec: 30 });
  engine.step();
  const frozen = tagVal(engine, 'A/T');
  engine.step(); engine.step();
  assert.equal(qcode(), Q.BadNotConnected);
  assert.equal(tagVal(engine, 'A/T'), frozen);
  engine.injectSensorFault({ path: P, fault: 'STALE', holdSec: 30 }); engine.step();
  assert.equal(qcode(), Q.UncertainLastUsableValue);
  engine.injectSensorFault({ path: P, fault: 'FLATLINE', holdSec: 30 }); engine.step();
  assert.equal(qcode(), Q.Uncertain);
  engine.injectSensorFault({ path: P, fault: 'NONE' }); engine.step();
  assert.equal(qcode(), Q.Good);
  engine.injectSensorFault({ path: P, fault: 'DRIFT', holdSec: 7200 });
  const v0 = tagVal(engine, 'A/T');
  for (let k = 0; k < 60; k++) { engine.step(); }
  assert.ok(Math.abs(tagVal(engine, 'A/T') - v0) > 0.5, 'drifted ~1 % of span per minute');
  runUntil(engine, () => qcode() === Q.BadOutOfRange, 7200000);
  assert.equal(qcode(), Q.BadOutOfRange);
  engine.injectSensorFault({ path: P, fault: 'NONE' }); engine.step();
  engine.injectSensorFault({ path: P, fault: 'SPIKE' }); engine.step();
  assert.ok(tagVal(engine, 'A/T') > 100 || tagVal(engine, 'A/T') < 0, 'wild sample');
  assert.equal(qcode(), Q.Good, 'still Good');
  engine.step();
  assert.ok(tagVal(engine, 'A/T') >= 50 && tagVal(engine, 'A/T') < 57, 'one sample only');
  const CP = engine.tags.find(t => t.signal === 'C').path;
  for (let k = 0; k < 10; k++) { engine.step(); }
  const before = tagVal(engine, 'A/C');
  engine.injectSensorFault({ path: CP, fault: 'COUNTER_RESET' }); engine.step();
  assert.ok(before > 20 && tagVal(engine, 'A/C') === 0, 'jumps to 0');
  engine.step();
  assert.equal(tagVal(engine, 'A/C'), 2, 'then counts on from 0');
  assert.throws(() => engine.injectSensorFault({ path: 'ENTERPRISE/SITE/AREA/LINE/A/Status/Speed', fault: 'COMMS' }), /profile signals/);
  assert.throws(() => engine.injectSensorFault({ machine: 'A', fault: 'BOGUS' }), /fault must be/);
});

test('random sensor faults happen at the tunable rate and are recorded per machine', () => {
  const { engine } = fixtureEngine({ modes: { RF01: 'autonomous' }, faultRate: 5 });
  let bad = 0;
  for (let k = 0; k < 2 * 86400; k++) { engine.step(); if (engine.sensorFaultsFor(engine.machines[0]).length) { bad++; } }
  assert.ok(bad > 0, 'some sensor fault within 2 days at faultRate 5');
});

test('cyclic process: cycles × partsPerCycle, stack events, uow lots, Count sum', () => {
  const { engine } = miniEngine([{ key: 'P', process: { type: 'cyclic', nominalCpm: 30, partsPerCycle: 2, uowCycles: { min: 100, max: 100 }, stackParts: 20, setupMin: { min: 5, max: 5 } },
    signals: [sig('Strokes', { type: 'counter', on: 'cycle' }, { class: 'COUNTER', hi: 1e9 }), sig('Parts', { type: 'counter', on: 'piece' }, { class: 'COUNTER', hi: 1e9 })] }]);
  const ev = []; let counted = 0;
  engine.on('event', (m, e) => { if (e.kind === 'production') { ev.push(e.data.kind); } });
  engine.on('fact', (m, f) => { if (f.type === 'Count') { counted += f.payload.pieces; } });
  engine.advanceTo(engine.startMs + 3 * 3600000);
  engine.step();
  const strokes = tagVal(engine, 'P/Strokes'), parts = tagVal(engine, 'P/Parts');
  assert.ok(strokes > 2000);
  assert.equal(parts, strokes * 2);
  assert.ok(ev.filter(k => k === 'stack').length >= Math.floor(tagVal(engine, 'P/Status/GoodCount') / 20) - 1);
  assert.ok(ev.filter(k => k === 'uow_end').length >= 20, 'lots of 100 cycles');
  engine.machines[0].paused = true; engine.advanceTo(engine.now + 40000);
  assert.equal(counted, tagVal(engine, 'P/Status/GoodCount'));
});

test('batch process: phases, producing flag, sp.* setpoints, Status/Phase, batch_start/end', () => {
  const { engine } = miniEngine([{ key: 'B', process: { type: 'batch', batchQty: { min: 100, max: 100 }, turnaroundMin: { min: 10, max: 10 }, phases: [
    { name: 'Charge', durationMin: { min: 10, max: 10 }, setpoints: { temp: 20 } },
    { name: 'Melt', durationMin: { min: 30, max: 30 }, producing: true, setpoints: { temp: 'param.melt' } },
    { name: 'Tap', durationMin: { min: 5, max: 5 } }] },
    params: { melt: 1600 },
    signals: [sig('Temp', { type: 'follow', target: 'sp.temp', lagSec: 0 }, { lo: 0, hi: 2000 }), sig('Taps', { type: 'counter', on: 'phaseEnd:Tap' }, { class: 'COUNTER', hi: 1e9 })] }]);
  const ev = [];
  engine.on('event', (m, e) => ev.push(e));
  runUntil(engine, () => tagVal(engine, 'B/Status/Phase') === 'Melt', 3 * 3600000);
  engine.step();
  assert.equal(tagVal(engine, 'B/Status/StateName'), 'Running');
  assert.equal(tagVal(engine, 'B/Temp'), 1600);
  runUntil(engine, () => tagVal(engine, 'B/Status/Phase') === 'Tap', 3600000);
  engine.step();
  assert.equal(tagVal(engine, 'B/Status/StateName'), 'Changeover');
  assert.equal(tagVal(engine, 'B/Status/Reason'), 'TAP');
  engine.advanceTo(engine.now + 4 * 3600000);
  assert.ok(tagVal(engine, 'B/Taps') >= 3);
  const kinds = ev.filter(e => e.kind === 'production').map(e => e.data.kind);
  for (const k of ['batch_start', 'batch_end', 'phase_start', 'phase_end']) { assert.ok(kinds.includes(k), k); }
  assert.ok(tagVal(engine, 'B/Status/GoodCount') + tagVal(engine, 'B/Status/ScrapCount') >= 300);
});

test('continuousFlow: rate → GoodCount, time-sliced lots', () => {
  const { engine } = miniEngine([{ key: 'F', process: { type: 'continuousFlow', nominalRate: 50, rateUnit: 'L', uowDurationMin: { min: 30, max: 30 } }, signals: [] }]);
  let lots = 0;
  engine.on('event', (m, e) => { if (e.kind === 'production' && e.data.kind === 'uow_end') { lots++; } });
  engine.advanceTo(engine.startMs + 3 * 3600000);
  const total = tagVal(engine, 'F/Status/GoodCount') + tagVal(engine, 'F/Status/ScrapCount');
  assert.ok(total > 50 * 60 * 2.5, 'about 50/min: ' + total);
  assert.ok(lots >= 5);
  assert.equal(engine.tags.find(t => t.signal === 'Status/Speed').unit, 'L/min');
});

test('line coupling: upstream fault starves downstream; downstream fault blocks upstream; buffers decouple', () => {
  const fm = [{ id: 'trip', name: 'Trip', category: 'electrical', mtbfHours: 1e9, pfHours: { min: 1, max: 1 }, effects: [], atFailure: { reason: 'BREAKDOWN', durationMin: { min: 60, max: 60 } } }];
  const mk = buffers => miniEngine([{ key: 'U', failureModes: fm }, { key: 'D', failureModes: fm }], { line: { sequence: ['U', 'D'], buffers } }).engine;
  const e = mk([]);
  runUntil(e, () => tagVal(e, 'U/Status/StateName') === 'Running' && tagVal(e, 'D/Status/StateName') === 'Running', 3 * 3600000);
  e.inject({ machine: 'U', failureMode: 'trip', startP: 1 });
  runUntil(e, () => tagVal(e, 'D/Status/StateName') === 'Starved', 600000);
  e.step();
  assert.equal(tagVal(e, 'U/Status/StateName'), 'Fault');
  assert.equal(tagVal(e, 'D/Status/StateName'), 'Starved');
  assert.equal(tagVal(e, 'D/Status/Reason'), 'STARVED');
  e.clearFailures({ machine: 'U' });
  runUntil(e, () => tagVal(e, 'D/Status/StateName') !== 'Starved', 600000);
  e.inject({ machine: 'D', failureMode: 'trip', startP: 1 });
  assert.ok(runUntil(e, () => tagVal(e, 'U/Status/StateName') === 'Blocked', 600000), 'upstream blocked');
  assert.equal(tagVal(e, 'U/Status/Reason'), 'BLOCKED');
  /* a 600 m buffer (10 min at 60 m/min) keeps the downstream line running after an upstream trip */
  const b = mk([{ after: 'U', capacity: 600, unit: 'm' }]);
  runUntil(b, () => tagVal(b, 'U/Status/StateName') === 'Running' && tagVal(b, 'D/Status/StateName') === 'Running', 3 * 3600000);
  b.inject({ machine: 'U', failureMode: 'trip', startP: 1 });
  b.advanceTo(b.now + 60000);
  assert.equal(tagVal(b, 'U/Status/StateName'), 'Fault');
  assert.notEqual(tagVal(b, 'D/Status/StateName'), 'Starved', 'buffer still feeding');
});

test('shifts: PlannedDown (break mid-shift, local time zone) and weekendsOff', () => {
  const { engine } = miniEngine([{ key: 'A' }], { shifts: { timeZone: 'America/Detroit', starts: ['06:00', '14:00', '22:00'], plannedDownMinPerShift: 30, weekendsOff: true } });
  /* T0 = 08:00 Detroit (Sunday 2026-10-04!) → weekend */
  engine.step();
  assert.equal(tagVal(engine, 'A/Status/StateName'), 'PlannedDown');
  /* Monday: the 06:00 shift breaks 09:45–10:15 local */
  engine.advanceTo(Date.UTC(2026, 9, 5, 13, 50));
  assert.equal(tagVal(engine, 'A/Status/StateName'), 'PlannedDown');
  assert.equal(engine.shiftNow, 0);
  engine.advanceTo(Date.UTC(2026, 9, 5, 14, 20));
  assert.notEqual(tagVal(engine, 'A/Status/StateName'), 'PlannedDown');
});

test('ILP: escaping, row shapes, deadband rule (quality edges always stored)', () => {
  assert.equal(sym('a b,c=d'), 'a\\ b\\,c\\=d');
  assert.equal(str('say "hi"\n'), '"say \\"hi\\"\\n"');
  const tag = { site: 'S', area: 'A', line: 'L', workunit: 'W', module: '', signal: 'Status/Speed', path: 'E/S/A/L/W/Status/Speed' };
  assert.equal(signalPrefix(tag, 'backfill') + signalValue(1.5, 0, 1000, null), 'signal_raw,site=S,area=A,line=L,workunit=W,module=,signal=Status/Speed,path=E/S/A/L/W/Status/Speed,src=backfill v=1.5,q=0i,rt=1000000t 1000\n');
  assert.match(signalValue('x', -2138374144, 1000, null), /^vs="x",q=-2138374144i/);
  const m = { siteCode: 'S', areaCode: 'A', lineCode: 'L', code: 'W' };
  const rec = { id: 'W:E1', seq: 1, kind: 'state', occurredAt: '', data: { state: 'Fault', prevState: 'Running', reason: 'JAM', uow: 'C-1', job: null } };
  Object.defineProperty(rec, '_t', { value: 5000 });
  assert.equal(eventLines(m, rec, 'backfill', null), 'machine_state,site=S,area=A,line=L,workunit=W,state=Fault,prev_state=Running,reason=JAM,src=backfill uow="C-1",rt=5000000t 5000\n');
  const f = { id: 'W:9', seq: 9, type: 'Count', payload: { pieces: 10 } };
  Object.defineProperty(f, '_t', { value: 7000 });
  assert.equal(factLine(m, f, 'backfill', null), 'plc_fact,workunit=W,type=Count,src=backfill seq=9i,fact_id="W:9",payload="{\\"pieces\\":10}",rt=7000000t 7000\n');
  assert.match(truthLine({ ts: 1, truth_id: 't', site: 'S', area: 'A', line: 'L', workunit: 'W', module: 'M', failure_mode: 'x', p_ts: 2, f_ts: null, cleared_ts: null, affected: '[]', injected_by: 'manual' }, 'live'), /^sim_truth,.*injected_by=manual,src=live truth_id="t",p_ts=2000t,affected="\[\]" 1\n$/);
  const st = newDeadbandState(1);
  const chk = (v, q, db) => { const s = shouldStore(st, 0, v, q, db); if (s) { markStored(st, 0, v, q); } return s; };
  assert.equal(chk(10, 0, 0.5), true, 'first sample');
  assert.equal(chk(10.4, 0, 0.5), false);
  assert.equal(chk(10.5, 0, 0.5), false, 'strictly more than the deadband');
  assert.equal(chk(10.6, 0, 0.5), true);
  assert.equal(chk(10.6, Q.BadNotConnected | 0, 0.5), true, 'quality edge');
  assert.equal(chk(10.6, Q.BadNotConnected | 0, 0.5), false);
  assert.equal(chk(10.6, 0, 0.5), true, 'quality edge back');
  assert.equal(chk(10.61, 0, 0), true, 'deadband 0: any change');
  assert.equal(chk(10.61, 0, 0), false);
});
