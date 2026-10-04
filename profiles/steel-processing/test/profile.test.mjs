/*
 * Static checks of the steel-processing plant type (agent E):
 *   validator clean for this profile, S within the first-gateway budget, the app's real codes,
 *   the Count-fact budget at nominal rate (computed here, because nominalSpeed is a gauge
 *   expression the validator cannot evaluate), and the code style of proposed equipment.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateAll } from '../../../contracts/validate.mjs';
import { loadCatalog, resolvePlant } from '../../../contracts/lib/resolve.mjs';
import { compileValue } from '../../../contracts/lib/expr.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const cat = loadCatalog(ROOT);
const profile = cat.profiles.get('steel-processing');
const binding = cat.bindings.get('steel-processing');
const resolve = size => resolvePlant({ profile, archetypes: cat.archetypes, binding, size });

test('validator: no errors and no warnings for steel-processing', () => {
  const r = validateAll({ root: ROOT, only: 'steel-processing' });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.warnings.filter(w => w.includes('steel-processing')), []);
});

test('size S = the four existing lines, at most 400 tags; M adds BL01 and utilities', () => {
  const s = resolve('S');
  assert.deepEqual(s.machines.map(m => m.code), ['RF01', 'RF02', 'CTL01', 'SL01']);
  assert.ok(s.machines.every(m => m.status === 'existing'));
  assert.ok(s.counts.tags <= 400, 'S has ' + s.counts.tags + ' tags');
  const m = resolve('M');
  assert.deepEqual(m.machines.map(x => x.code), ['RF01', 'RF02', 'CTL01', 'SL01', 'BL01', 'COMP-01', 'COMP-02', 'PWR-MAIN']);
});

test('coil lines take commands, start autonomous, publish facts; utilities publish none and ignore shifts', () => {
  const m = resolve('L');
  for (const code of ['RF01', 'RF02', 'CTL01', 'SL01', 'BL01']) {
    const x = m.machines.find(y => y.code === code);
    assert.equal(x.mode, 'autonomous', code);
    assert.equal(x.plc.commands, true, code);
    assert.equal(x.plc.facts, true, code);
  }
  for (const code of ['COMP-01', 'COMP-02', 'PWR-MAIN', 'DC-01']) {
    const x = m.machines.find(y => y.code === code);
    assert.equal(x.plc.facts, false, code);
    assert.equal(x.followsShifts, false, code);
  }
});

test("the coil module's real codes: materials, products, tooling, downtime reasons", () => {
  const mats = profile.materials.map(x => x.code);
  for (const c of ['COIL-042-ZN', 'COIL-048-PM-CHAR', 'COIL-048-PM-WHITE', 'COIL-060-GALV', 'COIL-1250-GALV-060']) { assert.ok(mats.includes(c), c); }
  const prods = Object.fromEntries(profile.products.map(p => [p.code, p.toolingCode]));
  assert.equal(prods['CORR-042-ZN'], 'T-CORR');
  assert.equal(prods['TRIM-048-CHAR'], 'T-TRIM');
  assert.equal(prods['TRIM-048-WHITE'], 'T-TRIM');
  assert.equal(prods['SHEET-060-GALV'], 'T-FLAT');
  for (const w of [400, 300, 200, 150]) { assert.equal(prods['SLIT-060-GALV-' + w], 'T-SLIT'); }
  for (const r of ['COIL-CHANGE', 'ROLL-ADJUST', 'JAM', 'TOOL-CHANGE', 'WAIT-COIL', 'SHEET-QUALITY']) { assert.ok(r in profile.reasons, r); }
  /* engine reason roles map onto the app's hyphenated codes (v1.2) */
  assert.deepEqual(profile.reasonRoles, { SETUP: 'COIL-CHANGE', CHANGEOVER: 'TOOL-CHANGE', WAIT_MATERIAL: 'WAIT-COIL', MINOR_STOP: 'JAM', BREAKDOWN: 'COIL-BREAKDOWN' });
  for (const code of Object.values(profile.reasonRoles)) { assert.ok(code in profile.reasons, code); }
  /* the slitter matches the coil module's CoilLineConfiguration (12 knives, 10 mm minimum edge trim) and its slit products are narrower than the master */
  const sl = resolve('S').machines.find(m => m.code === 'SL01').process.slitting;
  assert.deepEqual([sl.maxKnives, sl.minEdgeTrimMm], [12, 10]);
  for (const p of profile.products.filter(x => x.workUnits.includes('SL01'))) { assert.ok(p.attributes.slitWidthMm > 0 && p.attributes.slitWidthMm < 1250, p.code); }
  /* coil attributes mirror CoilSpecification */
  const attrs = profile.unitOfWork.attributes.map(a => a.name);
  for (const a of ['substrate', 'grade', 'coatingClass', 'colourCode', 'thicknessMm', 'widthMm', 'massKgPerM']) { assert.ok(attrs.includes(a), a); }
  for (const m of profile.materials) { assert.ok(Math.abs(m.attributes.massKgPerM - m.attributes.thicknessMm * m.attributes.widthMm * 0.00785) < 0.15, m.code + ' kg/m'); }
});

test('Count-fact budget at nominal rate: at most 30 facts per sim-minute per WorkUnit', () => {
  const m = resolve('M');
  const rng = { rand: () => 0.5, gauss: () => 0 };
  for (const x of m.machines.filter(y => y.plc.facts)) {
    const p = x.process;
    const prods = profile.products.filter(pr => pr.workUnits.includes(x.key));
    for (const pr of prods) {
      const mat = profile.materials.find(mm => mm.code === pr.materialCodes[0]);
      const ctx = { uow: { ...mat.attributes }, product: { ...pr.attributes, code: pr.code } };
      let ppm, slitFpm = 0;
      if (p.type === 'continuousStrip') {
        const v = compileValue(p.nominalSpeed, rng)(ctx);
        if (p.slitting) {
          /* worst case: every knife used, shortest drop; each drop emits strands SlitCoil + 1 SlitTrim at once */
          const strands = p.slitting.maxKnives - 1;
          const dropsPerMin = v / p.slitting.dropLengthM.min;
          ppm = strands * dropsPerMin;
          slitFpm = (strands + 1) * dropsPerMin;
        } else { ppm = v / p.pieceLengthM.min; }
      } else { ppm = compileValue(p.nominalCpm, rng)(ctx) * (p.partsPerCycle || 1); }
      const fpm = ppm / x.plc.countBatchPieces + Math.min(ppm, 60 / x.plc.countBatchSec) + slitFpm;
      assert.ok(fpm <= 30, x.code + ' / ' + pr.code + ': ' + fpm.toFixed(1) + ' Count facts per minute');
    }
  }
});

test('proposed codes are machine-first and the utilities match metal-fab exactly', () => {
  const l = resolve('L');
  for (const n of l.nodes.filter(y => y.level === 'EquipmentModule')) {
    assert.ok(n.code.startsWith(n.parentCode + '-'), n.code + ' under ' + n.parentCode);
    assert.equal(n.status, 'proposed');
    assert.notEqual(n.code, n.parentCode + '-DECOILER', 'the -DECOILER code is the StorageUnit');
  }
  const mf = cat.bindings.get('metal-fab');
  for (const k of ['AREA-UTIL', 'LINE-UTIL', 'WC-UTIL-AIR', 'COMP-01', 'COMP-02', 'WC-UTIL-PWR', 'PWR-MAIN', 'WC-UTIL-DUST', 'DC-01']) {
    assert.deepEqual([binding.nodes[k].code, binding.nodes[k].status], [mf.nodes[k].code, mf.nodes[k].status], k);
  }
  const mfl = resolvePlant({ profile: cat.profiles.get('metal-fab'), archetypes: cat.archetypes, binding: mf, size: 'L' });
  for (const code of ['COMP-01', 'COMP-02', 'PWR-MAIN', 'DC-01']) {
    const a = l.nodes.find(n => n.code === code), b = mfl.nodes.find(n => n.code === code);
    assert.deepEqual([a.level, a.parentCode, a.path], [b.level, b.parentCode, b.path], code);
  }
});
