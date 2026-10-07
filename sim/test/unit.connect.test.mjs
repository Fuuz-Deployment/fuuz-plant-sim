/* tools/fuuz-connect.mjs plan rows (offline, no tenant): store-and-forward on the fact ring (B) and the roofing points (R). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { subscriptionRow, planTags, subscriptionId } from '../../tools/fuuz-connect.mjs';

test('connect plan for RF01 from the repo profile: 23 roofing S&F rows, telemetry without S&F, fact ring 1 s S&F, never 0 s', async () => {
  const { tags, plant } = await planTags({ fromProfile: 'steel-processing', size: 'M' });
  assert.equal(plant.source, 'profile');
  const rf = tags.filter(t => t.workunit === 'RF01' && t.subscription !== 'none');
  const rows = rf.map(t => ({ t, r: subscriptionRow(t) }));
  const roof = rows.filter(x => x.t.subscription === 'R');
  assert.equal(roof.length, 23);
  for (const { r } of roof) { assert.equal(r.configuration.storeAndForward, true, r.id); assert.match(r.description, /roofing control point, store-and-forward/); }
  assert.equal(rows.find(x => x.r.id === 'ps.RF01.Coil.GaugeMm').r.updateFrequencySeconds, 5);
  const ring = rows.find(x => x.r.id === 'ps.RF01.PLC.Facts.Ring').r;
  assert.deepEqual([ring.configuration.storeAndForward, ring.updateFrequencySeconds], [true, 1]);
  for (const id of ['ps.RF01.RF01-STACKER.TableSpeed', 'ps.RF01.RF01-BUNDLER.ScaleKg', 'ps.RF01.RF01-TAGPRN.PrinterStatus']) {
    const r = rows.find(x => x.r.id === id)?.r;
    assert.ok(r, id);
    assert.equal(r.configuration.storeAndForward, false, id);
  }
  assert.ok(rows.every(x => x.r.updateFrequencySeconds >= 1), 'never 0 (a hot loop on the gateway)');
  assert.equal(new Set(rows.map(x => x.r.id)).size, rows.length, 'unique ids');
  assert.ok(!rf.some(t => t.signal === 'PLC/Cmd/MesWatchdog' || t.signal === 'PLC/Cmd/Request'), 'written nodes are not subscribed');
  assert.equal(subscriptionId({ workunit: 'RF01', module: '', signal: 'Bundle/Full' }), 'ps.RF01.Bundle.Full');
});
