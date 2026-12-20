/* Roofing roll-former PLC (RF01): contracts/roll-former-hmi.md, Roll Former HMI-SPEC §1-§5 (B 4add42b98). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cutListChecksum, hex8, parseChecksum, PACK, PAUSE } from '../src/engine/roofing.mjs';
import { roofEngine, rv } from './lib/roofplant.mjs';
import { runUntil, FIXTURES } from './lib/mini.mjs';

const VECTORS = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'rollFormer-checksum.json'), 'utf8'));
const WO = 'TEST-WO-RF-0001';
const PROFILE = 'CORR-042-ZN';
const LINES = [{ sequence: 1, lengthMm: 6000, quantity: 20 }, { sequence: 2, lengthMm: 4500, quantity: 12 }];
const SUM = cutListChecksum(WO, PROFILE, LINES);
const MIN = 60000;

/* a MES-driven RF01 with no autostart; helpers send through the command mailbox (next seq), like Fuuz */
function line({ bundlePieces = 5 } = {}) {
  const { engine, rf } = roofEngine();
  rf.roof.autostart = false;
  const send = (type, payload = {}) => engine.command('RF01', { type, payload });
  const facts = type => rf.factHist.filter(f => f.type === type);
  const alive = () => rf.roof.writeWatchdog((rf.roof.watchdog.value ?? 0) + 1);
  const run = (pred, ms) => runUntil(engine, () => { if (engine.stepIdx % 5 === 0) { alive(); } return pred(); }, ms);
  const download = (extra = {}) => send('DownloadJob', { workOrderNumber: WO, profileCode: PROFILE, checksum: hex8(SUM), lines: LINES, bundle: { pieces: bundlePieces }, ...extra });
  const coilOn = () => send('CoilOn', { lotNumber: 'C-TEST-RF-1', materialCode: 'COIL-042-ZN', weightKg: 3000, thicknessMm: 0.42, widthMm: 940 });
  /* download + coil + setup done + grant(limit) + cut line 1 loaded + start: the line is cutting */
  const runningJob = (limit = -1) => {
    alive();
    assert.equal(download().status, 'Acknowledged');
    assert.equal(coilOn().status, 'Acknowledged');
    assert.equal(send('PermissiveGrant', { workOrderNumber: WO, checksum: SUM, limitPieces: limit }).status, 'Acknowledged');
    assert.equal(send('LoadCutLine', { workOrderNumber: WO, sequence: 1, lengthM: 6, quantity: 20 }).status, 'Acknowledged');
    assert.ok(run(() => rf.stateName === 'Idle' && rf.reason === 'WAIT_START', 40 * MIN), 'waits for the start button after setup: ' + rf.stateName + '/' + rf.reason);
    assert.equal(rf.roof.scenario({ action: 'start' }, engine.now).ok, true);
    assert.ok(run(() => rf.stateName === 'Running', 5 * MIN), 'runs after start');
  };
  return { engine, rf, send, facts, alive, run, download, coilOn, runningJob };
}

test('checksum: the shared vectors (FNV-1a 32-bit, HMI-SPEC §2) and the FNV reference values', () => {
  const raw = s => { let h = 0x811c9dc5; for (const b of Buffer.from(s, 'utf8')) { h ^= b; h = Math.imul(h, 0x01000193) >>> 0; } return hex8(h); };
  for (const r of VECTORS.fnvReference) { assert.equal(raw(r.input), r.hex, 'FNV-1a reference ' + JSON.stringify(r.input)); }
  assert.equal(VECTORS.cases.length, 6);
  for (const c of VECTORS.cases) {
    const v = cutListChecksum(c.workOrderNumber, c.profileCode, c.lines);
    assert.equal(hex8(v), c.hex, c.name);
    assert.equal(v, c.uint32, c.name + ' (uint32)');
    assert.equal(raw(c.canonical), c.hex, c.name + ' (canonical string)');
  }
  assert.equal(parseChecksum('0xED3E3A6F'), SUM);
  assert.equal(parseChecksum(String(SUM)), SUM);
  assert.equal(parseChecksum(SUM), SUM);
  assert.equal(parseChecksum('nope'), null);
});

test('points: the HMI-SPEC §3.1 roofing nodes, subscription R, writable watchdog, three new telemetry modules', () => {
  const { engine } = roofEngine();
  const base = 'ENT-ACME/SITE-DETROIT/AREA-ROLLFORM/LINE-RF/WC-RF01/RF01/';
  const want = ['Roof/ProfileCode', 'Tooling/RollSetId', 'Roof/PanelLengthSp', 'Roof/PanelLengthAct', 'Bundle/Number', 'Bundle/Pieces', 'Bundle/Full', 'Bundle/WeightKg',
    'Coil/Id', 'Coil/ColorCode', 'Coil/Coating', 'Coil/GaugeMm', 'Tag/PrintedSeq', 'Permissive/Granted', 'Permissive/Seq', 'Permissive/LimitRemaining',
    'Pause/Requested', 'Pause/State', 'Job/Id', 'Job/Checksum', 'Status/PackState', 'Status/PackMode', 'PLC/Heartbeat'];
  const byPath = new Map(engine.tags.map(t => [t.path, t]));
  for (const p of want) {
    const t = byPath.get(base + p);
    assert.ok(t, 'missing ' + p);
    assert.equal(t.subscription, 'R', p + ' is a real-time S&F point');
  }
  const wd = byPath.get(base + 'PLC/Cmd/MesWatchdog');
  assert.ok(wd && wd.writable && wd.dataType === 'UInt32' && wd.subscription === 'none');
  assert.equal(byPath.get(base + 'Job/Checksum').dataType, 'UInt32');
  for (const [mod, sigs] of Object.entries({ 'RF01-STACKER': ['TableSpeed', 'PiecesOnTable', 'StackerState', 'DropCount'], 'RF01-BUNDLER': ['BundlerState', 'StrapCount', 'ScaleKg'], 'RF01-TAGPRN': ['PrinterStatus', 'LabelsRemaining', 'LastPrintSeq'] })) {
    for (const s of sigs) { const t = byPath.get(base + mod + '/' + s); assert.ok(t, 'missing ' + mod + '/' + s); assert.equal(t.subscription, 'A', 'telemetry stays on A (no S&F)'); }
  }
  /* other lines are untouched */
  assert.equal(engine.tags.filter(t => t.subscription === 'R' && !t.path.startsWith(base)).length, 0);
});

test('DownloadJob: watchdog first, then stored with the PLC checksum read back (Job/Id, Job/Checksum, JobLoaded)', () => {
  const { engine, rf, send, facts, alive, download } = line();
  const r0 = download();
  assert.equal(r0.status, 'Failed');
  assert.equal(r0.reasonCode, 'WATCHDOG_LOST');
  alive();
  const r = download();
  assert.equal(r.status, 'Acknowledged', r.message);
  assert.match(r.message, /0xed3e3a6f \(matches the sent checksum\)/);
  engine.step();
  assert.equal(rv(engine, 'Job/Id'), WO);
  assert.equal(rv(engine, 'Job/Checksum'), SUM);
  assert.equal(rv(engine, 'Roof/ProfileCode'), PROFILE);
  assert.equal(rv(engine, 'Status/JobId'), WO);
  const jl = facts('JobLoaded').at(-1);
  assert.deepEqual([jl.payload.workOrderNumber, jl.payload.checksum, jl.payload.checksumHex], [WO, SUM, '0xed3e3a6f']);
  /* a wrong checksum is stored as the PLC computes it, and said so: Fuuz compares the read-back (303) */
  const r2 = download({ checksum: '0x00000001' });
  assert.equal(r2.status, 'Acknowledged');
  assert.match(r2.message, /DIFFERS from the sent 0x00000001/);
  assert.equal(rv(engine, 'Job/Checksum'), SUM);
  const ack = facts('CommandAck').at(-1);
  assert.equal(ack.payload.commandSeq, rf.cmdLastSeq);
  assert.equal(JSON.parse(rv(engine, 'PLC/Cmd/LastResult')).status, 'Acknowledged');
  void send;
});

test('DownloadJob NACK reasons: BAD_PAYLOAD, TOO_MANY_LINES, PROFILE_UNKNOWN, NOT_IN_PRODUCTION_MODE, JOB_ACTIVE', () => {
  const { engine, rf, send, alive, runningJob } = line();
  alive();
  const nack = (payload, code) => { const r = send('DownloadJob', payload); assert.equal(r.status, 'Failed', JSON.stringify(payload).slice(0, 80)); assert.equal(r.reasonCode, code, r.message); const lr = JSON.parse(rv(engine, 'PLC/Cmd/LastResult')); assert.equal(lr.reasonCode, code); };
  nack({ workOrderNumber: WO, profileCode: PROFILE, lines: [{ sequence: 1, lengthMm: 6000.5, quantity: 2 }] }, 'BAD_PAYLOAD');
  nack({ workOrderNumber: WO, profileCode: PROFILE, lines: [{ sequence: 1, lengthMm: 100, quantity: 2 }] }, 'BAD_PAYLOAD');
  nack({ workOrderNumber: WO, profileCode: PROFILE, lines: [] }, 'BAD_PAYLOAD');
  nack({ workOrderNumber: WO, profileCode: PROFILE, lines: Array.from({ length: 65 }, (_, k) => ({ sequence: k + 1, lengthMm: 3000, quantity: 1 })) }, 'TOO_MANY_LINES');
  nack({ workOrderNumber: WO, profileCode: 'PBR-36', lines: LINES }, 'PROFILE_UNKNOWN');
  rf.roof.scenario({ action: 'maintenance', value: true }, engine.now);
  nack({ workOrderNumber: WO, profileCode: PROFILE, lines: LINES }, 'NOT_IN_PRODUCTION_MODE');
  rf.roof.scenario({ action: 'maintenance', value: false }, engine.now);
  runningJob();
  nack({ workOrderNumber: 'TEST-WO-RF-0099', profileCode: PROFILE, lines: LINES }, 'JOB_ACTIVE');
  nack({ workOrderNumber: WO, profileCode: PROFILE, lines: LINES }, 'JOB_ACTIVE');   /* the same job while a cut line runs */
  assert.equal(rf.stateName, 'Running', 'a refused download never disturbs the running line');
});

test('permissive: refused on a mismatch; no start without it; first-panel limit holds after 1 panel; full grant resumes', () => {
  const { engine, rf, send, facts, run, alive, download, coilOn } = line();
  alive(); download(); coilOn();
  const bad = send('PermissiveGrant', { workOrderNumber: WO, checksum: SUM + 1, limitPieces: 1 });
  assert.equal(bad.reasonCode, 'JOB_MISMATCH');
  assert.equal(send('LoadCutLine', { workOrderNumber: WO, sequence: 1, lengthM: 6, quantity: 20 }).status, 'Acknowledged');
  assert.ok(run(() => rf.reason === 'NO_PERMISSIVE', 40 * MIN), 'no permissive: ' + rf.stateName + '/' + rf.reason);
  assert.equal(rf.roof.scenario({ action: 'start' }, engine.now).ok, false, 'the start button does nothing without the permissive');
  assert.equal(rv(engine, 'Status/PackState'), PACK.Idle);
  assert.equal(send('PermissiveGrant', { workOrderNumber: WO, checksum: hex8(SUM), limitPieces: 1 }).status, 'Acknowledged');
  run(() => false, 2000);
  assert.equal(rv(engine, 'Permissive/Granted'), true);
  assert.equal(rv(engine, 'Permissive/LimitRemaining'), 1);
  assert.equal(rv(engine, 'Permissive/Seq'), rf.cmdLastSeq);
  assert.equal(rf.reason, 'WAIT_START');
  rf.roof.scenario({ action: 'start' }, engine.now);
  assert.ok(run(() => rf.stateName === 'Starting', MIN));
  assert.equal(rv(engine, 'Status/PackState'), PACK.Starting);
  assert.ok(run(() => rf.reason === 'FIRST_ARTICLE', 10 * MIN), 'held after the first panel');
  /* the limit counts GOOD panels: RF01's startup scrap panel (threading head) does not use the first-article permissive */
  assert.equal(rf.roof.done.pieces, 1, 'exactly one good panel cut');
  assert.equal(rf.roof.done.scrap, 1, 'plus the startup scrap panel (quality.startupScrapPieces = 1)');
  assert.equal(rv(engine, 'Permissive/LimitRemaining'), 0);
  assert.equal(rf.roof.packState, PACK.Holding);
  assert.ok(run(() => rf.roof.packState === PACK.Held, MIN));
  assert.ok(facts('PermissiveChanged').some(f => f.payload.limitRemaining === 0 && f.payload.reason === 'LIMIT_REACHED'));
  assert.equal(send('PermissiveGrant', { workOrderNumber: WO, checksum: SUM, limitPieces: -1 }).status, 'Acknowledged');
  assert.ok(run(() => rf.roof.packState === PACK.Unholding, MIN), 'Held → Unholding without a new start press');
  assert.ok(run(() => rf.roof.packState === PACK.Execute, MIN));
  assert.ok(run(() => rf.roof.done.pieces >= 4, 10 * MIN));
});

test('revoke while cutting: controlled hold (Holding → Held), never an abort; a new grant resumes', () => {
  const { engine, rf, send, run, runningJob } = line();
  runningJob();
  const r = send('PermissiveRevoke', { reason: 'SWEEP' });
  assert.equal(r.status, 'Acknowledged');
  assert.ok(run(() => rf.reason === 'PERMISSIVE_REVOKED', MIN));
  assert.equal(rf.roof.packState, PACK.Holding);
  assert.ok(run(() => rf.roof.packState === PACK.Held, MIN));
  assert.notEqual(rf.stateName, 'Fault');
  assert.equal(rv(engine, 'Permissive/Granted'), false);
  assert.equal(send('PermissiveGrant', { workOrderNumber: WO, checksum: SUM, limitPieces: -1 }).status, 'Acknowledged');
  assert.ok(run(() => rf.stateName === 'Running', MIN));
});

test('bundle: latched full at the rule, line blocked, BundleAck only resets it (Fuuz confirms first), TagPrintedAck', () => {
  const { engine, rf, send, facts, run, runningJob } = line({ bundlePieces: 5 });
  runningJob();
  assert.ok(run(() => rf.roof.bundle.full, 10 * MIN), 'bundle fills');
  const bf = facts('BundleFull').at(-1);
  assert.equal(bf.payload.bundleNumber, 1);
  assert.equal(bf.payload.pieces, 5);
  assert.ok(bf.payload.weightKg > 0 && bf.payload.lengthM === 30);
  assert.ok(run(() => rf.stateName === 'Blocked' && rf.reason === 'BUNDLE_FULL', MIN));
  assert.equal(rv(engine, 'Bundle/Full'), true);
  assert.equal(rv(engine, 'Bundle/Pieces'), 5);
  assert.equal(rv(engine, 'Bundle/Number'), 1);
  /* the stacker module sees it */
  assert.equal(rv(engine, 'RF01-STACKER/StackerState'), 2);
  assert.equal(rv(engine, 'RF01-STACKER/PiecesOnTable'), 5);
  run(() => false, 30 * MIN);
  assert.equal(rv(engine, 'Bundle/Full'), true, 'the PLC never resets the counter by itself');
  assert.equal(rf.roof.done.pieces, 5, 'nothing cut while blocked');
  assert.equal(send('PermissiveGrant', { workOrderNumber: WO, checksum: SUM, limitPieces: -1 }).reasonCode, 'BUNDLE_FULL');
  assert.equal(send('BundleAck', { bundleNumber: 2, bundleCode: 'B-2', pieces: 5 }).reasonCode, 'BUNDLE_MISMATCH');
  assert.equal(send('TagPrintedAck', { bundleNumber: 1, bundleCode: 'B-1' }).status, 'Acknowledged');
  assert.ok(facts('TagPrinted').some(f => f.payload.bundleNumber === 1));
  run(() => false, 2000);
  assert.equal(rv(engine, 'Tag/PrintedSeq'), 1);
  assert.equal(rv(engine, 'RF01-TAGPRN/LastPrintSeq'), 1);
  assert.equal(rv(engine, 'RF01-TAGPRN/LabelsRemaining'), 499);
  assert.equal(send('BundleAck', { bundleNumber: 1, bundleCode: 'B-1', pieces: 5 }).status, 'Acknowledged');
  run(() => false, 2000);
  assert.deepEqual([rv(engine, 'Bundle/Full'), rv(engine, 'Bundle/Pieces'), rv(engine, 'Bundle/Number')], [false, 0, 2]);
  assert.equal(rv(engine, 'RF01-BUNDLER/BundlerState'), 1, 'strapping after the release');
  assert.equal(send('BundleAck', { bundleNumber: 2, bundleCode: 'B-2', pieces: 0 }).reasonCode, 'NOT_FULL');
  assert.ok(run(() => rf.stateName === 'Running', MIN), 'the line restarts on its own once released');
});

test('pause: Requested → Holding at the next cut → Paused; idempotent; grant refused; release → ResumeRequested → None at Execute', () => {
  const { engine, rf, send, facts, run, runningJob } = line({ bundlePieces: 40 });
  runningJob();
  const r = send('PauseRequest', { reason: 'QualityCheck', checkCode: 'CHK-1' });
  assert.equal(r.status, 'Acknowledged');
  run(() => false, 200);
  assert.equal(rv(engine, 'Pause/Requested'), true);
  assert.equal(rv(engine, 'Pause/State'), PAUSE.Requested);
  assert.ok(run(() => rf.roof.pause.state === PAUSE.Holding, 5 * MIN), 'holds at the next cut');
  assert.ok(run(() => rf.roof.pause.state === PAUSE.Paused, MIN));
  assert.equal(rf.reason, 'QC_PAUSE');
  assert.equal(rf.roof.packState, PACK.Held);
  const again = send('PauseRequest', { reason: 'QualityCheck', checkCode: 'CHK-1' });
  assert.equal(again.status, 'Acknowledged');
  assert.match(again.message, /ALREADY_STOPPED/);
  assert.equal(send('PermissiveGrant', { workOrderNumber: WO, checksum: SUM, limitPieces: -1 }).reasonCode, 'PAUSE_ACTIVE');
  assert.equal(send('PauseRelease', { checkCode: 'CHK-1' }).status, 'Acknowledged');
  assert.equal(rf.roof.pause.state, PAUSE.ResumeRequested);
  assert.ok(run(() => rf.roof.pause.state === PAUSE.None, 2 * MIN), 'None once the line executes again');
  assert.equal(rf.roof.packState, PACK.Execute);
  assert.deepEqual(facts('PauseStateChanged').map(f => f.payload.state), [1, 2, 3, 4, 0]);
  assert.equal(send('PauseRelease', {}).reasonCode, 'NOT_PAUSED');
});

test('pause atPieces: holds after that job panel count, not at the next cut', () => {
  const { rf, send, run, runningJob } = line({ bundlePieces: 40 });
  runningJob();
  const at = rf.roof.done.pieces + 4;
  send('PauseRequest', { reason: 'QualityCheck', checkCode: 'CHK-N', atPieces: at });
  assert.ok(run(() => rf.roof.pause.state === PAUSE.Holding, 10 * MIN));
  assert.equal(rf.roof.done.pieces, at);
});

test('coil and roll-set read-back, with the wrong-tag and wrong-roll-set scenarios', () => {
  const { engine, rf, facts, alive, download, coilOn } = line();
  alive(); download(); coilOn();
  engine.step();
  assert.equal(rv(engine, 'Coil/Id'), 'C-TEST-RF-1');
  assert.equal(rv(engine, 'Coil/ColorCode'), 'ZN');
  assert.equal(rv(engine, 'Coil/Coating'), 'Z275');
  assert.ok(Math.abs(rv(engine, 'Coil/GaugeMm') - 0.42) < 0.02);
  const cr = facts('CoilRead').at(-1);
  assert.deepEqual([cr.payload.coilId, cr.payload.colorCode, cr.payload.gaugeMm], ['C-TEST-RF-1', 'ZN', 0.42]);
  rf.roof.scenario({ action: 'coilTag', value: 'C-88214' }, engine.now); engine.step();
  assert.equal(rv(engine, 'Coil/Id'), 'C-88214', 'a wrong coil tag reads back (COIL_READBACK_MISMATCH in 303)');
  rf.roof.scenario({ action: 'coilTag', value: null }, engine.now); engine.step();
  assert.equal(rv(engine, 'Coil/Id'), 'C-TEST-RF-1');
  assert.equal(rv(engine, 'Tooling/RollSetId'), 'T-CORR', 'the live mesIsa95 CoilLineTooling code');
  rf.roof.scenario({ action: 'rollset', value: 'T-TRIM' }, engine.now); engine.step();
  assert.equal(rv(engine, 'Tooling/RollSetId'), 'T-TRIM');
  assert.equal(facts('ToolingChanged').at(-1).payload.toolingCode, 'T-TRIM');
  rf.roof.scenario({ action: 'rollset', value: '' }, engine.now); engine.step();
  assert.equal(rv(engine, 'Tooling/RollSetId'), '', 'unreadable tag (ROLLSET_NOT_REPORTED)');
});

test('LoadCutLine on a downloaded job must match a downloaded line (CUTLINE_MISMATCH)', () => {
  const { send, alive, download, coilOn } = line();
  alive(); download(); coilOn();
  assert.equal(send('LoadCutLine', { workOrderNumber: WO, sequence: 1, lengthM: 6.2, quantity: 20 }).reasonCode, 'CUTLINE_MISMATCH');
  assert.equal(send('LoadCutLine', { workOrderNumber: WO, sequence: 3, lengthM: 6, quantity: 20 }).reasonCode, 'CUTLINE_MISMATCH');
  assert.equal(send('LoadCutLine', { workOrderNumber: WO, sequence: 2, lengthM: 4.5, quantity: 12 }).status, 'Acknowledged');
});

test('D6 watchdog: Fuuz silent mid-job → the cut line runs on, then the permissive drops; no new job until it moves', () => {
  const { engine, rf, send, facts, runningJob } = line({ bundlePieces: 100 });
  runningJob();
  /* from here nobody writes the watchdog; 30 s later Fuuz counts as gone */
  assert.ok(runUntil(engine, () => rf.roof.watchdogLost(), 2 * MIN));
  assert.equal(rf.stateName, 'Running', 'never stops a running line because Fuuz went quiet');
  assert.equal(rv(engine, 'Permissive/Granted'), true);
  assert.ok(runUntil(engine, () => !rf.roof.granted, 15 * MIN), 'the permissive drops at the end of the cut line');
  assert.equal(facts('PermissiveChanged').at(-1).payload.reason, 'WATCHDOG');
  assert.equal(rf.cutLine.finished, true);
  assert.equal(rf.roof.done.pieces + rf.roof.done.scrap >= 20, true, 'the whole cut line was cut');
  assert.equal(send('DownloadJob', { workOrderNumber: 'TEST-WO-RF-0002', profileCode: PROFILE, lines: LINES }).reasonCode, 'WATCHDOG_LOST');
  const tagPath = engine.tags[rf.roof.tag.Watchdog].path;
  assert.equal(engine.writeWatchdogByPath(tagPath, 12345).ok, true, 'the OPC UA write path');
  assert.equal(rv(engine, 'PLC/Cmd/MesWatchdog'), 12345);
  assert.equal(rf.roof.watchdogLost(), false);
});

test('heartbeat +1/s; e-stop → Aborted and FAULT_ACTIVE; autonomous = PackMode Manual, bundles clear by themselves', () => {
  const { engine, rf, send, run, runningJob } = line();
  const h0 = rv(engine, 'PLC/Heartbeat');
  run(() => false, 10000);
  assert.ok(Math.abs(rv(engine, 'PLC/Heartbeat') - h0 - 10) <= 1, 'heartbeat ' + h0 + ' → ' + rv(engine, 'PLC/Heartbeat'));
  runningJob();
  engine.roofAction('RF01', { action: 'estop', value: true });
  assert.ok(run(() => rf.stateName === 'Fault' && rf.reason === 'ESTOP', MIN));
  assert.equal(rf.roof.packState, PACK.Aborted);
  assert.equal(send('PermissiveGrant', { workOrderNumber: WO, checksum: SUM, limitPieces: -1 }).reasonCode, 'FAULT_ACTIVE');

  const auto = roofEngine({ mode: 'autonomous' });
  auto.engine.advanceTo(auto.engine.startMs + 3 * 3600000);
  assert.equal(rv(auto.engine, 'Status/PackMode'), 3);
  assert.ok(auto.rf.factHist.filter(f => f.type === 'BundleFull').length >= 1, 'autonomous bundles fill');
  assert.equal(auto.rf.roof.bundle.full, false, 'and clear without Fuuz');
  assert.ok(auto.rf.goodCount > 100);
});

test('autoMes (headless Fuuz stand-in): 8 h with no NACK, every bundle tagged and released, counts reconcile, ≤ 30 facts/min', () => {
  const { engine, rf } = roofEngine({ autoMes: true });
  const g0 = rf.goodCount;
  const nacks = [];
  let counted = 0, n = 0;
  engine.on('fact', (m, f) => { if (m !== rf) { return; } n++; if (f.type === 'CommandFailed') { nacks.push(f.payload.reasonCode + ': ' + f.payload.message); } if (f.type === 'Count') { counted += f.payload.pieces; } });
  engine.advanceTo(engine.startMs + 8 * 3600000);
  rf._flushCount(engine.now);
  assert.deepEqual(nacks, []);
  const bf = rf.factHist.filter(f => f.type === 'BundleFull').length;
  const tp = rf.factHist.filter(f => f.type === 'TagPrinted').length;
  assert.ok(bf >= 10, bf + ' bundles');
  assert.ok(tp >= bf - 1 && tp <= bf, 'tags ' + tp + ' for ' + bf + ' bundles');
  assert.ok(rf.factHist.some(f => f.type === 'PauseStateChanged' && f.payload.state === PAUSE.Paused), 'QC pauses happen');
  assert.ok(rf.factHist.some(f => f.type === 'PermissiveChanged' && f.payload.reason === 'LIMIT_REACHED'), 'first-article holds happen');
  assert.equal(counted, rf.goodCount - g0, 'Count facts sum to the GoodCount growth');
  assert.ok(n / (8 * 60) <= 30, (n / 480).toFixed(1) + ' facts per sim-minute');
  assert.ok(rf.goodCount - g0 > 800);
});
