/* The times of a mission's steps (src/server/transactions.ts): the parts of a round trip, and clocks that differ. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Transactions } from '../src/server/transactions.ts';

const MISSION = { id: 'M-1', requestId: 'r-1', name: 'Transport', source: 'Fuuz', phase: 'QUEUED', robot: null };
const iso = n => new Date(n).toISOString();

/* one step: 100 ms to Fuuz, 50 ms in the flow, 200 ms back, with Fuuz's clock `skew` ms ahead */
function roundTrip(skew) {
  let now = 0;
  const t = new Transactions(() => now), sent = Date.parse(t.step(MISSION).sentAt);
  now = 350;
  t.ack({ missionId: 'M-1', seq: 1, startedAt: iso(sent + 100 + skew), answeredAt: iso(sent + 150 + skew), ok: true });
  return t.view()[0].steps[0];
}
const times = s => [s.toFuuzMs, s.fuuzMs, s.toEdgeMs, s.roundTripMs];

test('a round trip splits into the way to Fuuz, the flow and the way back', () => {
  assert.deepEqual(times(roundTrip(0)), [100, 50, 200, 350]);
  assert.deepEqual(times(roundTrip(30)), [130, 50, 170, 350], 'a clock difference moves time from one way to the other');
});

test('clocks that differ by more than the trip took: no one-way times, the rest stays', () => {
  for (const skew of [-5000, 5000]) { assert.deepEqual(times(roundTrip(skew)), [null, 50, null, 350]); }
});

test('the way of a request from Fuuz, from its sentAt', () => {
  const trip = sentAt => { const t = new Transactions(() => 0); t.step(MISSION); t.answered('M-1', 0, sentAt); return t.view()[0].requestMs; };
  const ms = trip(iso(Date.now() - 400));
  assert.ok(ms >= 400 && ms < 1000, String(ms));
  for (const bad of [iso(Date.now() + 60000), 'soon', undefined, 5]) { assert.equal(trip(bad), null, String(bad)); }
});
