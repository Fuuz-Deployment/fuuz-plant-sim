/* Deadband (never hides a quality edge) and ring consumption (dedupe, order, gaps, resets). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Deadband } from '../src/deadband.mjs';
import { RingTracker } from '../src/rings.mjs';

const BAD = 0x808A0000 | 0;
const UNC = 0x40900000;
const tag = { path: 'A/B/Speed', deadband: 0.5 };
const quiet = { log() {}, warn() {}, error() {} };

test('deadband: first sample stored, small moves suppressed, a full deadband vs the last STORED value stored', () => {
  const d = new Deadband();
  assert.equal(d.accept(tag, 10, 0), true);
  assert.equal(d.accept(tag, 10.3, 0), false);
  assert.equal(d.accept(tag, 10.4, 0), false);
  assert.equal(d.accept(tag, 10.5, 0), true, 'drift of a full deadband from the last stored value');
  assert.equal(d.accept(tag, 10.1, 0), false);
  assert.equal(d.accept(tag, 9.9, 0), true);
  assert.deepEqual(d.stats, { seen: 6, stored: 3, suppressed: 3, qualityEdges: 0 });
});

test('deadband: a Good→Bad edge is stored even when the value did not move; Bad→Good too', () => {
  const d = new Deadband();
  d.accept(tag, 10, 0);
  assert.equal(d.accept(tag, 10, BAD), true, 'Good→Bad with the same value');
  assert.equal(d.accept(tag, 10, BAD), false, 'repeated Bad is not an edge');
  assert.equal(d.accept(tag, null, BAD), true, 'value lost while Bad: stored (value changed)');
  assert.equal(d.accept(tag, 10.1, 0), true, 'Bad→Good is stored even inside the deadband');
  assert.equal(d.accept(tag, 10.1, UNC), true, 'Good→Uncertain');
  assert.equal(d.stats.qualityEdges, 3);
});

test('deadband: zero deadband = on change; strings and booleans on change; heartbeat', () => {
  const d = new Deadband({ heartbeatMs: 1000 });
  const z = { path: 'z', deadband: 0 };
  assert.equal(d.accept(z, 1, 0, 0), true);
  assert.equal(d.accept(z, 1, 0, 10), false);
  assert.equal(d.accept(z, 1.0001, 0, 20), true);
  assert.equal(d.accept(z, 1.0001, 0, 1020), true, 'heartbeat after 1 s');
  const s = { path: 's', deadband: 5 };
  assert.equal(d.accept(s, 'Running', 0, 0), true);
  assert.equal(d.accept(s, 'Running', 0, 1), false);
  assert.equal(d.accept(s, 'Fault', 0, 2), true);
});

const facts = (wu, from, to) => Array.from({ length: to - from + 1 }, (_, i) => ({ id: `${wu}:${from + i}`, seq: from + i, type: 'Count', occurredAt: new Date(1e12 + (from + i) * 1000).toISOString(), payload: {} }));

test('ring: repeated snapshots apply each fact once, in seq order', () => {
  const r = new RingTracker('fact', { log: quiet });
  assert.deepEqual(r.ingest('RF02', JSON.stringify(facts('RF02', 1, 3))).map(f => f.seq), [1, 2, 3]);
  assert.deepEqual(r.ingest('RF02', JSON.stringify(facts('RF02', 1, 3))).map(f => f.seq), []);
  const shuffled = facts('RF02', 2, 6).reverse();
  assert.deepEqual(r.ingest('RF02', shuffled).map(f => f.seq), [4, 5, 6], 'out-of-order snapshot sorted');
  const s = r.snapshot();
  assert.equal(s.applied, 6);
  assert.equal(s.duplicates, 5);
  assert.equal(s.gaps, 0);
  assert.equal(s.perWorkUnit.RF02.lastSeq, 6);
});

test('ring: a wrapped ring is a loud FactGap with the missing range; WorkUnits are independent', () => {
  const errors = [];
  const r = new RingTracker('fact', { log: { ...quiet, error: m => errors.push(m) } });
  r.ingest('RF01', facts('RF01', 1, 64));
  r.ingest('RF02', facts('RF02', 1, 10));
  const fresh = r.ingest('RF01', facts('RF01', 100, 163));     /* 65..99 never seen */
  assert.equal(fresh[0].seq, 100);
  const s = r.snapshot();
  assert.equal(s.gaps, 1);
  assert.equal(s.missing, 35);
  assert.deepEqual({ from: s.lastGap.from, to: s.lastGap.to, wu: s.lastGap.workunit }, { from: 65, to: 99, wu: 'RF01' });
  assert.equal(s.perWorkUnit.RF02.gaps, 0);
  assert.match(errors[0], /FactGap.*RF01: seq 65\.\.99 \(35 records\)/);
});

test('ring: a hole inside one snapshot is a gap; seeded seq detects a gap across a restart', () => {
  const r = new RingTracker('event', { log: quiet });
  const ev = s => ({ id: 'RF01:E' + s, seq: s, kind: 'state', occurredAt: new Date().toISOString(), data: {} });
  r.ingest('RF01', [ev(1), ev(2), ev(4)]);
  assert.equal(r.snapshot().gaps, 1);
  const r2 = new RingTracker('fact', { log: quiet });
  r2.seed('RF01', 50);
  assert.deepEqual(r2.ingest('RF01', facts('RF01', 45, 52)).map(f => f.seq), [51, 52]);
  assert.equal(r2.snapshot().gaps, 0);
  r2.seed('RF02', 10);
  r2.ingest('RF02', facts('RF02', 15, 20));
  assert.equal(r2.snapshot().perWorkUnit.RF02.gaps, 1);
});

test('ring: ids must be deterministic; a sequence that goes backwards re-baselines (plant re-applied)', () => {
  const r = new RingTracker('fact', { log: quiet });
  r.ingest('RF01', [...facts('RF01', 1, 2), { id: 'bogus', seq: 3 }, { id: 'RF02:4', seq: 4 }]);
  assert.equal(r.snapshot().rejected, 2);
  r.ingest('RF01', facts('RF01', 1, 900));
  const fresh = r.ingest('RF01', facts('RF01', 1, 5));
  assert.deepEqual(fresh.map(f => f.seq), [1, 2, 3, 4, 5]);
  assert.equal(r.snapshot().resets, 1);
  assert.equal(r.ingest('RF01', 'not json').length, 0);
  assert.equal(r.snapshot().parseErrors, 1);
});
