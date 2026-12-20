/* Wave 2.5: regression tests for bugs E1–E4 and the contract v1.2 features (profile.md, plc-interface.md § Slit runs). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { reasonResolver } from '../src/engine/machine.mjs';
import { LiveSim } from '../src/engine/live.mjs';
import { splitSql } from '../src/engine/contracts/sql.mjs';
import fs from 'node:fs';
import { DDL_FILE } from '../src/engine/backfill.mjs';
import { miniEngine, fixtureEngine, tagVal, sig, runUntil, FIXTURES } from './lib/mini.mjs';

const CYC = { type: 'cyclic', nominalCpm: 60, partsPerCycle: 2, uowCycles: { min: 200, max: 200 } };
const STRIP = { type: 'continuousStrip', nominalSpeed: 60, threadSpeed: 10, accelSec: 5, pieceLengthM: { min: 3, max: 3 }, piecesPerCutLine: { min: 50, max: 50 }, uowWeightKg: { min: 300, max: 2000 } };
const facts = (engine, type) => engine.machines.flatMap(m => m.factHist).filter(f => !type || f.type === type);

/* ── E1 ── */
test('E1: an out-of-spec per:"cycle" measurement scraps the cycle (as per:"piece" does)', () => {
  const run = per => {
    const { engine } = miniEngine([{ key: 'P', process: CYC, quality: { characteristics: [{ name: 'h', target: 10, usl: 9, sigma: 0.01, per }] } }]);
    engine.advanceTo(engine.startMs + 2 * 3600000);
    return { good: tagVal(engine, 'P/Status/GoodCount'), scrap: tagVal(engine, 'P/Status/ScrapCount'), oos: engine.machines[0].eventHist.filter(e => e.kind === 'production' && e.data.scrapReason === 'OUT_OF_SPEC').length };
  };
  const cyc = run('cycle'), pc = run('piece');
  assert.ok(cyc.scrap > 1000 && cyc.good === 0, 'per cycle: every cycle out of spec → scrap ' + JSON.stringify(cyc));
  assert.ok(pc.scrap > 1000 && pc.good === 0, 'per piece: ' + JSON.stringify(pc));
  assert.ok(cyc.oos > 0);
});

test('E1: an out-of-spec per:"uow" measurement scraps a batch', () => {
  const { engine } = miniEngine([{ key: 'B', process: { type: 'batch', batchQty: { min: 10, max: 10 }, phases: [{ name: 'Mix', durationMin: { min: 10, max: 10 }, producing: true }] },
    quality: { characteristics: [{ name: 'v', target: 5, lsl: 6, sigma: 0, per: 'uow' }] } }]);
  engine.advanceTo(engine.startMs + 3 * 3600000);
  assert.equal(tagVal(engine, 'B/Status/GoodCount'), 0);
  assert.ok(tagVal(engine, 'B/Status/ScrapCount') >= 100);
  assert.equal(engine.machines[0].eventHist.filter(e => e.kind === 'quality').length, engine.machines[0].eventHist.filter(e => e.kind === 'production' && e.data.kind === 'batch_end').length, 'measured once per batch');
});

/* ── E2 ── */
test('E2: module contexts see the new uow / cutLength inside the event that announces them', () => {
  const { engine } = miniEngine([{ key: 'A', process: STRIP, signals: [sig('W', { type: 'perCycle', on: 'uowStart', value: 'uow.weightKg' }, { hi: 1e6 })],
    modules: [{ key: 'A-M', signals: [
      sig('Start', { type: 'integrate', start: 'uow.weightKg', rate: 0, resetOn: 'uowStart' }, { hi: 1e6 }),
      sig('Latched', { type: 'perCycle', on: 'uowStart', value: 'uow.weightKg' }, { hi: 1e6 }),
      sig('Cut', { type: 'perCycle', on: 'cutLineDone', value: 'cutLength' }, { hi: 1e6 })] }] }]);
  const starts = [];
  engine.on('event', (m, e) => { if (e.kind === 'production' && e.data.kind === 'uow_start') { starts.push(e.data.weightKg); } });
  let checked = 0;
  for (let k = 0; k < 6 * 3600; k++) {
    const n = starts.length;
    engine.step();
    if (starts.length > n) {
      const w = starts[starts.length - 1];
      assert.equal(tagVal(engine, 'A-M/Start'), w, 'integrate start = this coil');
      assert.equal(tagVal(engine, 'A-M/Latched'), w, 'module perCycle on uowStart');
      assert.equal(tagVal(engine, 'A/W'), w);
      checked++;
    }
  }
  assert.ok(checked >= 3 && new Set(starts).size >= 3, 'several coils of different weight (' + starts.join(',') + ')');
});

/* ── E3 ── */
test('E3: LiveSim applies the DDL before any live ILP write, retrying until QuestDB answers', async () => {
  const stmts = splitSql(fs.readFileSync(DDL_FILE, 'utf8'));
  const log = [];
  let execCalls = 0;
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      if (u.pathname === '/exec') {
        execCalls++;
        if (execCalls <= 2) { res.writeHead(503); return res.end('{"error":"starting"}'); }   /* QuestDB not up yet */
        log.push('ddl'); res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"ddl":"OK"}');
      }
      if (u.pathname === '/write') { log.push('write:' + body.split(',')[0]); res.writeHead(204); return res.end(); }
      res.writeHead(404); res.end();
    });
  });
  await new Promise(r => srv.listen(0, r));
  const url = 'http://127.0.0.1:' + srv.address().port;
  const sim = new LiveSim({ plantRoot: FIXTURES, stateFile: null, qdbHttp: url, defaults: { type: 'example', size: 'M', seed: 1 }, log: () => {} });
  sim.ddlRetryMs = 50;
  await sim.startup();
  sim.engine.inject({ machine: 'RF01', failureMode: 'lubePumpWear', startP: 0.2 });   /* a sim_truth row is queued at once */
  assert.equal(sim.ilp.status().queued, 1);
  await sim.ilp.flush();
  assert.equal(log.length, 0, 'nothing written before the DDL');
  sim.start();
  for (let k = 0; k < 100 && !log.some(l => l.startsWith('write')); k++) { await new Promise(r => setTimeout(r, 20)); }
  await sim.shutdown();
  srv.close();
  const firstWrite = log.findIndex(l => l.startsWith('write'));
  assert.ok(firstWrite > 0, 'a write happened');
  assert.equal(log.slice(0, firstWrite).filter(l => l === 'ddl').length, stmts.length, 'every DDL statement before the first write');
  assert.equal(log[firstWrite], 'write:sim_truth');
  assert.ok(execCalls > stmts.length, 'retried after QuestDB refused');
});

/* ── E4 ── */
test('E4: setMode republishes Status/Mode at once', () => {
  const { engine } = fixtureEngine({ faultRate: 0 });
  engine.step();
  assert.equal(tagVal(engine, 'RF01/Status/Mode'), 'MesDriven');
  engine.setMode('RF01', 'autonomous');
  assert.equal(tagVal(engine, 'RF01/Status/Mode'), 'Autonomous', 'no step needed');
  engine.setMode('RF01', 'mesDriven');
  assert.equal(tagVal(engine, 'RF01/Status/Mode'), 'MesDriven');
  assert.equal(tagVal(engine, 'RF01/Status/Reason'), 'WAIT_JOB');
});

/* ── v1.2 #1 reasonRoles ── */
test('reasonRoles: explicit reason > reasonRoles > coil default > role name', () => {
  const r = reasonResolver({ proc: { setupReason: 'MY-SETUP' }, avail: {}, roles: { CHANGEOVER: 'TOOL-CHANGE', WAIT_MATERIAL: 'WAIT-COIL', OPERATOR: 'OP' }, coil: true });
  assert.equal(r('setup'), 'MY-SETUP');
  assert.equal(r('changeover'), 'TOOL-CHANGE');
  assert.equal(r('starved'), 'WAIT-COIL');
  assert.equal(r('operator'), 'OP');
  assert.equal(r('plannedRepair'), 'PLANNED_REPAIR');
  const c = reasonResolver({ coil: true });
  assert.deepEqual([c('setup'), c('starved'), c('turnaround')], ['COIL_CHANGE', 'WAIT_COIL', 'SETUP']);
  const n = reasonResolver({ coil: false });
  assert.deepEqual([n('setup'), n('starved'), n('upstream'), n('downstream'), n('minorStop'), n('waitJob'), n('planned'), n('breakdown')], ['SETUP', 'WAIT_MATERIAL', 'STARVED', 'BLOCKED', 'MINOR_STOP', 'WAIT_JOB', 'BREAK', 'BREAKDOWN']);
});

test('reasonRoles in the engine: BREAK, OPERATOR, WAIT_JOB, MINOR_STOP, SETUP, CHANGEOVER', () => {
  const roles = { BREAK: 'BRK', OPERATOR: 'OP-PAUSE', WAIT_JOB: 'NO-JOB', MINOR_STOP: 'SMALL-STOP', SETUP: 'SET-UP', CHANGEOVER: 'TOOLS' };
  const { engine } = miniEngine([
    { key: 'A', availability: { minorStopMtbfMin: 5, minorStopDurationMin: { min: 1, max: 1 } }, process: { ...CYC, setupMin: { min: 1, max: 1 }, changeoverMin: { min: 2, max: 2 }, changeoverEveryUow: { min: 1, max: 1 } } },
    { key: 'M', mode: 'mesDriven' }
  ], { reasonRoles: roles, products: [{ code: 'P1' }, { code: 'P2' }], shifts: { timeZone: 'UTC', starts: ['00:00'], plannedDownMinPerShift: 60 } }, { faultRate: 1 });
  const reasons = new Set();
  engine.on('event', (m, e) => { if (e.kind === 'state') { reasons.add(m.code + ':' + e.data.reason); } });
  engine.advanceTo(engine.startMs + 13 * 3600000);
  engine.command('M', { type: 'Pause', payload: {} });
  engine.step();
  for (const x of ['A:BRK', 'A:SMALL-STOP', 'A:SET-UP', 'A:TOOLS', 'M:OP-PAUSE', 'M:NO-JOB']) { assert.ok(reasons.has(x), x + ' in ' + [...reasons].join(' ')); }
  assert.equal(engine.machines[1].reasonFor('waitJob'), 'NO-JOB');
});

/* ── v1.2 #2 planned repair ── */
const fmPlan = (planProb) => [{
  id: 'wear', name: 'Wear', category: 'wear', mtbfHours: 0.5, onsetToPHours: { min: 1, max: 1 }, pfHours: { min: 2, max: 2 },
  effects: [{ signal: 'V', mode: 'add', shape: 'linear', magnitude: 1 }],
  atFailure: { reason: 'BREAKDOWN', durationMin: { min: 60, max: 60 } }, repair: { atP: 0.5, planProb, resetsSignals: [] }
}];
test('planned repair: caught at atP of P→F → Maintenance / PLANNED_REPAIR for durationMin × 0.5; truth cleared with no F', () => {
  const { engine } = miniEngine([{ key: 'A', signals: [sig('V', { type: 'expr', expr: '0' })], failureModes: fmPlan(1) }], { reasonRoles: { PLANNED_REPAIR: 'CBM' } }, { faultRate: 1 });
  const truth = new Map(), states = [];
  engine.on('truth', r => truth.set(r.truth_id, r));
  engine.on('event', (m, e) => { if (e.kind === 'state') { states.push([e._t, e.data.state, e.data.reason]); } });
  engine.advanceTo(engine.startMs + 24 * 3600000);
  const rows = [...truth.values()];
  const done = rows.filter(r => r.cleared_ts);
  assert.ok(done.length >= 2, 'several episodes');
  for (const r of done) {
    assert.equal(r.f_ts, null, 'never reaches F');
    assert.ok(r.p_ts && r.cleared_ts > r.p_ts);
  }
  const maint = states.findIndex(s => s[1] === 'Maintenance');
  assert.ok(maint >= 0);
  assert.equal(states[maint][2], 'CBM');
  assert.ok(Math.abs(states[maint + 1][0] - states[maint][0] - 30 * 60000) <= 1000, 'durationMin × 0.5 (state edges are on the step grid, as for F)');
  assert.ok(!states.some(s => s[1] === 'Fault' && s[2] === 'BREAKDOWN'));
});

test('planned repair: planProb 0 runs every episode to F; manual injections always run to F', () => {
  const { engine } = miniEngine([{ key: 'A', signals: [sig('V', { type: 'expr', expr: '0' })], failureModes: fmPlan(0) }], {}, { faultRate: 1 });
  const truth = new Map();
  engine.on('truth', r => truth.set(r.truth_id, r));
  engine.advanceTo(engine.startMs + 24 * 3600000);
  assert.ok([...truth.values()].filter(r => r.cleared_ts).every(r => r.f_ts), 'all reached F');
  const { engine: e2 } = miniEngine([{ key: 'A', signals: [sig('V', { type: 'expr', expr: '0' })], failureModes: fmPlan(1) }], {}, { faultRate: 0 });
  runUntil(e2, () => tagVal(e2, 'A/Status/StateName') === 'Running', 3600000);
  e2.inject({ machine: 'A', failureMode: 'wear', startP: 0.6 });
  assert.ok(runUntil(e2, () => tagVal(e2, 'A/Status/StateName') === 'Fault', 6 * 3600000), 'manual injection faults');
});

/* ── v1.2 #3 flow changeoverEveryUow ── */
test('continuousFlow: changeovers only every changeoverEveryUow lots (none without it)', () => {
  const flow = extra => miniEngine([{ key: 'F', process: { type: 'continuousFlow', nominalRate: 10, rateUnit: 't', uowDurationMin: { min: 30, max: 30 }, changeoverMin: { min: 10, max: 10 }, ...extra } }], { products: [{ code: 'P1' }, { code: 'P2' }] }).engine;
  const count = e => { let lots = 0, co = 0; e.on('event', (m, x) => { if (x.kind === 'production' && x.data.kind === 'uow_end') { lots++; } if (x.kind === 'production' && x.data.kind === 'changeover_start') { co++; } }); e.advanceTo(e.startMs + 24 * 3600000); return { lots, co }; };
  const none = count(flow({}));
  assert.ok(none.lots > 30);
  assert.equal(none.co, 0, 'no changeover on handoff');
  const every3 = count(flow({ changeoverEveryUow: { min: 3, max: 3 } }));
  assert.ok(Math.abs(every3.co - every3.lots / 3) <= 1, JSON.stringify(every3));
});

/* ── v1.2 #4 batch turnaroundState ── */
test('batch turnaroundState: Idle between batches', () => {
  const { engine } = miniEngine([{ key: 'C', process: { type: 'batch', turnaroundMin: { min: 20, max: 20 }, turnaroundState: 'Idle', turnaroundReason: 'WAIT_DEMAND', phases: [{ name: 'Wash', durationMin: { min: 10, max: 10 }, producing: true }] } }]);
  const st = new Set();
  engine.on('event', (m, e) => { if (e.kind === 'state') { st.add(e.data.state + '/' + e.data.reason); } });
  engine.advanceTo(engine.startMs + 3 * 3600000);
  assert.ok(st.has('Idle/WAIT_DEMAND'), [...st].join(' '));
  assert.ok(!st.has('Changeover/WAIT_DEMAND'));
});

/* ── v1.2 #5 pitchM ── */
test('cyclic pitchM: a coil runs length / pitch cycles; uow.lengthM / weightKg deplete; CoilOn weight honoured', () => {
  const press = { type: 'cyclic', nominalCpm: 40, partsPerCycle: 1, uowCycles: { min: 100, max: 100 }, pitchM: 0.5 };
  const { engine } = miniEngine([{ key: 'BL', process: press, signals: [sig('Left', { type: 'expr', expr: 'uow.lengthM' }), sig('Kg', { type: 'expr', expr: 'uow.weightKg' }, { hi: 1e6 })] }],
    { materials: [{ code: 'M', attributes: { thicknessMm: 1, widthMm: 1000 } }] });
  const m = engine.machines[0];
  runUntil(engine, () => m.uow && m.uow.cyclesDone > 10, 3600000);
  assert.equal(m.uow.lengthM, 50);
  assert.equal(m.uow.cycles, 100);
  engine.step();
  assert.ok(tagVal(engine, 'BL/Left') < 50 && tagVal(engine, 'BL/Left') > 0, 'depleting: ' + tagVal(engine, 'BL/Left'));
  assert.ok(Math.abs(tagVal(engine, 'BL/Kg') - tagVal(engine, 'BL/Left') * 7.85) < 0.2);
  const ends = m.eventHist.filter(e => e.kind === 'production' && e.data.kind === 'uow_end');
  runUntil(engine, () => m.eventHist.filter(e => e.kind === 'production' && e.data.kind === 'uow_end').length > ends.length, 3600000);
  const last = m.eventHist.filter(e => e.kind === 'production' && e.data.kind === 'uow_end').pop();
  assert.equal(last.data.qty, 100, '100 cycles per coil');
  /* MES: the CoilOn weight decides the cycles */
  const { engine: e2 } = miniEngine([{ key: 'BL', mode: 'mesDriven', process: press }]);
  const cmd = (type, payload) => e2.command('BL', { type, payload });
  assert.match(cmd('CoilOn', { lotNumber: 'L1' }).message, /weightKg/, 'coil-fed press needs the coil data');
  assert.equal(cmd('CoilOn', { lotNumber: 'L1', weightKg: 1000, thicknessMm: 1, widthMm: 1000 }).status, 'Acknowledged');
  assert.equal(e2.machines[0].uow.cycles, Math.floor(1000 / 7.85 / 0.5));
  cmd('LoadJob', { workOrderNumber: 'W' });
  cmd('LoadCutLine', { workOrderNumber: 'W', sequence: 1, quantity: 10000 });
  runUntil(e2, () => !e2.machines[0].uow, 6 * 3600000);
  const end = facts(e2, 'CoilEnd')[0];
  assert.ok(end && end.payload.lotNumber === 'L1' && end.payload.remainingKg < 0.5 * 7.85, JSON.stringify(end));
  assert.equal(tagVal(e2, 'BL/Status/Reason'), 'WAIT_COIL', 'coil ran out mid cut line');
});

/* ── v1.2 #6 slit runs (engine level; the OPC UA path is in opcua.slit.test.mjs) ── */
const SLITTER = { ...STRIP, nominalSpeed: 200, threadSpeed: 20, accelSec: 10, pieceLengthM: undefined, uowWeightKg: { min: 8000, max: 8000 }, setupMin: { min: 5, max: 5 },
  slitting: { maxKnives: 8, minEdgeTrimMm: 10, dropLengthM: { min: 500, max: 500 }, lanesPerRun: { min: 2, max: 3 } } };
const slitter = (mode, extra = {}) => miniEngine([{ key: 'SL', mode, process: SLITTER, signals: [sig('Mults', { type: 'expr', expr: 'uow.mults' })], ...extra }],
  { materials: [{ code: 'M', attributes: { thicknessMm: 0.8, widthMm: 1250 } }], products: [{ code: 'S1', attributes: { slitWidthMm: 300 } }, { code: 'S2', attributes: { slitWidthMm: 150 } }] }, { faultRate: 0, randomSensorFaults: false }).engine;

test('LoadSlitPattern: refusal rules', () => {
  const e = slitter('mesDriven');
  const cmd = (type, payload) => e.command('SL', { type, payload });
  const pat = (lanes, extra = {}) => ({ runCode: 'R1', masterWidthMm: 1250, lanes, ...extra });
  assert.match(cmd('LoadSlitPattern', pat([{ sequence: 1, workOrderNumber: 'W1', widthMm: 300, coilsAcross: 2 }])).message, /no coil/);
  cmd('CoilOn', { lotNumber: 'M1', weightKg: 8000, thicknessMm: 0.8, widthMm: 1250 });
  assert.match(cmd('LoadSlitPattern', pat([{ sequence: 1, workOrderNumber: 'W1', widthMm: 100, coilsAcross: 8 }])).message, /knives/, '8 strands need 9 knives > 8');
  assert.match(cmd('LoadSlitPattern', pat([{ sequence: 1, workOrderNumber: 'W1', widthMm: 412, coilsAcross: 3 }])).message, /exceeds the master/, '1236 + 2×10 > 1250');
  assert.match(cmd('LoadSlitPattern', pat([{ sequence: 1, workOrderNumber: 'W1', widthMm: 300, coilsAcross: 0 }])).message, /coilsAcross/);
  assert.equal(cmd('LoadSlitPattern', pat([{ sequence: 1, workOrderNumber: 'W1', widthMm: 410, coilsAcross: 2 }, { sequence: 2, workOrderNumber: 'W2', widthMm: 200, coilsAcross: 2 }])).status, 'Acknowledged');
  assert.match(cmd('LoadSlitPattern', pat([{ sequence: 1, workOrderNumber: 'W1', widthMm: 300, coilsAcross: 1 }], { runCode: 'R2' })).message, /another run active \(R1\)/);
  assert.match(cmd('CoilOff', {}).message, /slit run R1/);
  const { engine: rf } = fixtureEngine({ faultRate: 0 });
  rf.command('RF01', { type: 'CoilOn', payload: { lotNumber: 'X', weightKg: 3000, thicknessMm: 0.48, widthMm: 1220 } });
  assert.match(rf.command('RF01', { type: 'LoadSlitPattern', payload: pat([{ sequence: 1, workOrderNumber: 'W1', widthMm: 300, coilsAcross: 1 }]) }).message, /not a slitter/);
});

test('slit run: SlitCoil per strand per drop, SlitTrim per drop, SlitRunDone; weights add up to the master; Count == GoodCount', () => {
  const e = slitter('mesDriven');
  const m = e.machines[0];
  const cmd = (type, payload) => e.command('SL', { type, payload });
  cmd('CoilOn', { lotNumber: 'M1', weightKg: 8000, thicknessMm: 0.8, widthMm: 1250 });
  const lengthM = m.uow.lengthM;
  const r = cmd('LoadSlitPattern', { runCode: 'R1', masterWidthMm: 1250, usedWidthMm: 1220, trimWidthMm: 30, lanes: [{ sequence: 1, workOrderNumber: 'W1', widthMm: 410, coilsAcross: 2 }, { sequence: 2, workOrderNumber: 'W2', widthMm: 200, coilsAcross: 2 }] });
  assert.equal(r.status, 'Acknowledged');
  const drops = Math.floor(lengthM / 500);
  assert.ok(runUntil(e, () => facts(e, 'SlitRunDone').length > 0, 6 * 3600000), 'run completes');
  e.step();
  const coils = facts(e, 'SlitCoil'), trims = facts(e, 'SlitTrim'), done = facts(e, 'SlitRunDone')[0];
  assert.equal(coils.length, 4 * drops, '4 strands × ' + drops + ' drops');
  assert.equal(trims.length, drops);
  assert.deepEqual(coils.slice(0, 4).map(c => [c.payload.strand, c.payload.laneSequence, c.payload.workOrderNumber, c.payload.widthMm]), [[1, 1, 'W1', 410], [2, 1, 'W1', 410], [3, 2, 'W2', 200], [4, 2, 'W2', 200]]);
  assert.ok(coils.every(c => c.payload.postingKey === c.id && c.payload.runCode === 'R1'));
  assert.ok(Math.abs(coils.reduce((a, c) => a + c.payload.lengthM, 0) / 4 - lengthM) < 0.01, 'every metre of the master in a drop');
  const slitKg = coils.reduce((a, c) => a + c.payload.weightKg, 0), trimKg = trims.reduce((a, c) => a + c.payload.weightKg, 0);
  assert.ok(Math.abs(slitKg + trimKg - 8000) < 0.1, 'slit ' + slitKg + ' + trim ' + trimKg + ' = master 8000');
  assert.ok(Math.abs(coils[0].payload.weightKg - 8000 / lengthM * 410 / 1250 * coils[0].payload.lengthM) < 0.01, 'kg = master kg/m × width share × length');
  assert.deepEqual(done.payload.lanes.map(l => [l.sequence, l.producedCoils]), [[1, 2 * drops], [2, 2 * drops]]);
  assert.ok(Math.abs(done.payload.lanes.reduce((a, l) => a + l.producedKg, 0) - slitKg) < 0.01);
  assert.equal(m.uow, null, 'master used up');
  assert.ok(facts(e, 'CoilEnd').length === 1);
  const counted = facts(e, 'Count').reduce((a, f) => a + f.payload.pieces, 0);
  assert.equal(counted, m.goodCount, 'Count facts reconcile GoodCount');
  assert.ok(facts(e, 'Count').every(f => f.payload.slitRunCode === 'R1'));
  assert.equal(m.goodCount + m.scrapCount, 4 * drops);
  assert.equal(tagVal(e, 'SL/Status/Reason'), 'WAIT_JOB');
});

test('slit runs: uow.mults in the context; autonomous slitters plan their own runs; CoilOn mults (single-job path)', () => {
  const e = slitter('autonomous');
  let mults = 0;
  for (let k = 0; k < 12 * 3600 && !mults; k++) { e.step(); mults = tagVal(e, 'SL/Mults'); }
  const run = e.machines[0].cutLine.slit;
  assert.equal(mults, run.strands);
  assert.ok(run.strands >= 2 && run.strands <= 7 && run.usedWidthMm + 20 <= 1250, JSON.stringify({ strands: run.strands, used: run.usedWidthMm }));
  e.advanceTo(e.now + 24 * 3600000);
  assert.ok(facts(e, 'SlitRunDone').length >= 2, 'several masters slit');
  assert.equal(e.nanCount, 0);
  /* MES single-job slit: CoilOn mults + LoadCutLine → mults per cut */
  const p = { ...SLITTER, slitting: undefined, pieceLengthM: { min: 3, max: 3 } };
  const { engine: s } = miniEngine([{ key: 'S', mode: 'mesDriven', process: p }], { materials: [{ code: 'M', attributes: { thicknessMm: 0.8, widthMm: 1250 } }] });
  assert.equal(s.command('S', { type: 'CoilOn', payload: { lotNumber: 'L', weightKg: 500, thicknessMm: 0.8, widthMm: 1250, mults: 5 } }).status, 'Acknowledged');
  s.command('S', { type: 'LoadJob', payload: { workOrderNumber: 'W' } });
  s.command('S', { type: 'LoadCutLine', payload: { workOrderNumber: 'W', sequence: 1, lengthM: 20, quantity: 10 } });
  runUntil(s, () => s.machines[0].cutLine?.finished, 3 * 3600000);
  assert.equal(s.machines[0].goodCount + s.machines[0].scrapCount, 10, '2 cuts × 5 mults');
});

test('backfill autoMes drives a MES-driven slitter with LoadSlitPattern', () => {
  const e = slitter('mesDriven');
  e.autoMes = true;
  e.advanceTo(e.startMs + 24 * 3600000);
  const types = new Set(e.machines[0].cmdHist.map(c => c.type + ':' + c.status));
  assert.ok(types.has('CoilOn:Acknowledged') && types.has('LoadSlitPattern:Acknowledged'), [...types].join(' '));
  assert.ok(facts(e, 'SlitRunDone').length >= 1);
});
