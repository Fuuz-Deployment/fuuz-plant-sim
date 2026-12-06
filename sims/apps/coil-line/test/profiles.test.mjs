/*
 * Every plant type under PLANT_ROOT/profiles (agents D and E) through the engine:
 *   each size for 12 sim-hours with every failure mode injected near F — no throw, no NaN, no
 *   engine warning, production happens, Count facts match GoodCount, every injected mode reaches F
 *   and is repaired (sim_truth complete). Skips when profiles/ is empty.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plantTypes } from '../src/engine/plant.mjs';
import { runProfile, PLANT_ROOT } from './lib/profile-run.mjs';

const { types, error } = plantTypes(PLANT_ROOT);

test('profiles/ catalogue loads', t => {
  if (!types.length) { t.skip('no plant types under ' + PLANT_ROOT + '/profiles' + (error ? ' (' + error + ')' : '')); return; }
  for (const p of types) { assert.ok(!p.error, p.id + ': ' + p.error); }
});

for (const p of types) {
  for (const size of Object.keys(p.sizes)) {
    test(p.id + ' / ' + size + ': 12 sim-hours, every failure mode to F and back', () => {
      const r = runProfile(p.id, size, 12, { injectAll: true });
      assert.equal(r.nan, 0, 'NaN evaluations');
      assert.deepEqual(r.warnings, []);
      assert.ok(r.machines.some(m => m.good > 0), 'something was produced');
      for (const m of r.machines) {
        const mc = r.engine.machineByCode.get(m.code);
        /* only the open batch (fewer than countBatchPieces) may be unposted */
        const open = m.good - m.counted;
        if (mc.plc.facts) { assert.ok(open >= 0 && open < mc.plc.countBatchPieces, m.code + ': Count sum ' + m.counted + ' vs GoodCount ' + m.good); }
      }
      const injected = r.truth.filter(x => x.injected_by === 'manual');
      const total = r.engine.machines.reduce((a, m) => a + m.failures.length, 0);
      assert.equal(injected.length, total, 'one truth row per mode');
      assert.deepEqual(injected.filter(x => !x.f_ts).map(x => x.failure_mode), [], 'every mode reached F');
      /* repaired when its atFailure duration fits the 12 h window */
      const def = id => r.engine.machines.flatMap(m => m.failures).find(f => f.truthId === id).def;
      const stuck = injected.filter(x => !x.cleared_ts && (def(x.truth_id).atFailure.durationMin?.max ?? 90) <= 11 * 60).map(x => x.workunit + '/' + x.failure_mode);
      assert.deepEqual(stuck, [], 'modes not repaired after their atFailure duration');
    });
  }
}
