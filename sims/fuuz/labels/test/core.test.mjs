/* lib/core.js (merge, formats, signals) and lib/render.mjs (Code 128, ZPL -> SVG) */
import test from 'node:test';
import assert from 'node:assert/strict';
import { CORE } from '../src/flows.mjs';
import { C128, code128, renderZpl } from '../lib/render.mjs';

test('Code 128 table: 107 symbols, unique, 11 modules each (stop 13)', () => {
  assert.equal(C128.length, 107);
  assert.equal(new Set(C128).size, 107);
  C128.forEach((p, i) => assert.equal([...p].reduce((a, c) => a + +c, 0), i === 106 ? 13 : 11, `symbol ${i}`));
});

/* the bar/space widths back to symbol values (6 widths per symbol, 7 for stop), and the checksum */
function decode(widths) {
  assert.equal(widths.slice(-7), C128[106], 'stop pattern');
  const vals = [];
  for (let k = 0; k < widths.length - 7; k += 6) { vals.push(C128.indexOf(widths.slice(k, k + 6))); }
  return vals;
}
for (const [data, mode] of [['ACME BIB 750ML', 'N'], ['>;>80210614141000408310207320037' + '0040', 'N'], ['>;>810>6CH261203-04', 'N'], ['5ACR5S2A8VS104233', 'A'], ['123456', 'A']]) {
  test(`Code 128 round trip: ${data} (mode ${mode})`, () => {
    const r = code128(data, mode);
    assert.deepEqual(r.errors, []);
    const vals = decode(r.modules);
    assert.deepEqual(vals, r.values.slice(0, -1));
    assert.ok(!vals.includes(-1));
    const body = vals.slice(0, -1), check = vals[vals.length - 1];
    assert.equal(body.reduce((a, v, i) => a + v * (i || 1), 0) % 103, check, 'checksum');
  });
}

test('merge: placeholders filled, values escaped under ^FH, missing listed', () => {
  const tpl = '^XA\n^FO10,10^A0N,30,30^FD{{name}} / {{lot}}^FS\n^FO10,50^FDfixed^FS\n^FO10,90^FD{{gone}}^FS\n^XZ';
  const r = CORE.merge(tpl, { name: 'A^B~C_D', lot: 'L1' }, {});
  assert.match(r.zpl, /\^FH_\^FDA_5EB_7EC_5FD \/ L1\^FS/);
  assert.match(r.zpl, /\^FO10,50\^FDfixed\^FS/, 'a field without placeholders is left alone');
  assert.deepEqual(r.missing, ['gone']);
  assert.ok(!/\{\{/.test(r.zpl));
});

test('formats: digits, upper, max, gs1 (keeps the human-readable prefix), int, fixed', () => {
  assert.equal(CORE.formatValue('7', 'digits:5'), '00007');
  assert.equal(CORE.formatValue('abc', 'upper'), 'ABC');
  assert.equal(CORE.formatValue('abcdef', 'max:3'), 'abc');
  assert.equal(CORE.formatValue('00614141000000012', 'gs1'), '006141410000000128');
  assert.equal(CORE.formatValue('(00) 00614141000000012', 'gs1'), '(00) 006141410000000128');
  assert.equal(CORE.formatValue('1061414100040', 'gs1'), '10614141000408');
  assert.equal(CORE.formatValue('12.7', 'int'), '13');
  assert.equal(CORE.formatValue('3.14159', 'fixed:2'), '3.14');
});

test('mqttMatch wildcards', () => {
  assert.ok(CORE.mqttMatch('acme/detroit/assembly/line1/+/PostProduction', 'acme/detroit/assembly/line1/asm-01/PostProduction'));
  assert.ok(!CORE.mqttMatch('acme/detroit/assembly/line1/+/PostProduction', 'acme/detroit/assembly/line2/asm-01/PostProduction'));
  assert.ok(CORE.mqttMatch('acme/#', 'acme/a/b'));
});

test('planJobs: change prints once per key, everyN crosses multiples, inactive never prints', () => {
  const d = (id, trigger, active = true) => ({ id, name: id, active, design: { trigger, copies: 1 } });
  const ev = { device: 'dev', subscription: 'k', value: 24, payload: { value: 24 } };
  const designs = [d('a', { device: 'dev', mode: 'change', keyPath: 'value' }), d('b', { device: 'dev', mode: 'everyN', everyN: 12, countPath: 'value' }), d('c', { device: 'dev', mode: 'always' }, false)];
  assert.deepEqual(CORE.planJobs(designs, ev, {}).jobs.map(j => j.designId), ['a', 'b']);
  const last = { a: { value: 24 }, b: { value: 13 } };
  const r = CORE.planJobs(designs, ev, last);
  assert.deepEqual(r.jobs.map(j => j.designId), ['b']);
  assert.match(r.skipped[0].reason, /unchanged/);
  assert.deepEqual(CORE.planJobs(designs, { ...ev, value: 23 }, last).jobs.map(j => j.designId), ['a'], 'a: key changed; b: 23 has not crossed 24');
});

test('planJobs: a design stops by itself, and a new version starts a new count', () => {
  const d = (versionId, more = {}) => [{ id: 'a', name: 'a', versionId, design: { trigger: { device: 'dev', mode: 'always', ...more } } }];
  const ev = { device: 'dev', value: 1 };
  const at = (n, designs, versionId = 'v1') => CORE.planJobs(designs, ev, {}, { a: { versionId, n } });
  assert.deepEqual(CORE.planJobs(d('v1'), ev, {}).jobs[0].auto, { versionId: 'v1', n: 1 });
  assert.equal(at(499, d('v1')).jobs[0].auto.n, 500, 'a design saved before stopAfter existed stops at 500 too');
  assert.equal(at(500, d('v1')).jobs.length, 0);
  assert.match(at(500, d('v1')).skipped[0].reason, /stopped after 500 labels/);
  assert.equal(at(500, d('v2')).jobs[0].auto.n, 1, 'saving deploys a new version');
  assert.equal(at(3, d('v1', { stopAfter: 3 })).jobs.length, 0);
  assert.equal(at(99999, d('v1', { stopAfter: 0 })).jobs.length, 1, '0 = never');
  assert.equal(at(99999, d('v1', { ack: { functionId: 'plcWriteTag' } })).jobs.length, 1, 'the PLC waits for its answer');
});

test('planJobs everyN: late messages do not print, a reset counter does, and one case has one claim', () => {
  const design = [{ id: 'zplLabel_X', name: 'x', versionId: 'v1', design: { trigger: { device: 'dev', mode: 'everyN', everyN: 12, countPath: 'value' } } }];
  const plan = (value, count, epoch = 0) => CORE.planJobs(design, { device: 'dev', value }, {}, count === undefined ? {} : { zplLabel_X: { versionId: 'v1', n: 1, count, epoch } });
  assert.equal(plan(690760, 690750).jobs[0].claim, 'X-e0-n12-57563');
  assert.equal(plan(690763, 690750).jobs[0].claim, 'X-e0-n12-57563', 'parallel runs of the same case ask for the same id');
  assert.equal(plan(690732, 690770).jobs.length, 0, 'a message that comes three cases late');
  assert.equal(plan(5, 690770).jobs[0].claim, 'X-e1-n12-0', 'a counter that starts again gets a new epoch');
  assert.deepEqual(plan(5, 690770).jobs[0].auto, { versionId: 'v1', n: 2, count: 5, epoch: 1 });
  assert.equal(plan(24, 5, 1).jobs[0].claim, 'X-e1-n12-2');
  assert.equal(plan(690800, 690763).jobs[0].auto.n, 4, 'three cases after the last label this run sees');
  assert.equal(plan(700000, 690763).jobs[0].auto.n, 2, 'the cases made while the flow was off were not printed');
});

test('normalizeDesign: stopAfter is 500, 0 for a design that acknowledges, or what was typed', () => {
  const stop = trigger => CORE.normalizeDesign({ name: 'x', widthIn: 4, heightIn: 2, dpi: 203, template: '^XA^XZ', trigger: { device: 'dev', subscription: 'k', ...trigger } });
  assert.equal(stop({}).design.trigger.stopAfter, 500);
  assert.equal(stop({ stopAfter: '' }).design.trigger.stopAfter, 500);
  assert.equal(stop({ stopAfter: 0 }).design.trigger.stopAfter, 0);
  assert.equal(stop({ ack: { functionId: 'plcWriteTag' } }).design.trigger.stopAfter, 0);
  assert.equal(stop({ stopAfter: -1 }).ok, false);
});

test('normalizeDesign: errors and warnings', () => {
  const bad = CORE.normalizeDesign({ name: '', widthIn: 4, heightIn: 6, dpi: 999, template: 'no label' });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.length >= 3);
  const ok = CORE.normalizeDesign({ name: 'x', widthIn: 4, heightIn: 2, dpi: 300, template: '^XA^FO0,0^FD{{a}}^FS^XZ', bindings: [{ name: 'b', path: 'b' }] });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.design.stock, { widthDots: 1200, heightDots: 600, dpmm: 12, dpi: 300, displayUnit: 'in' });
  assert.equal(ok.warnings.length, 2, 'a unmapped, b unused');
});

test('renderZpl draws text, boxes and barcodes into an SVG', () => {
  const r = renderZpl('^XA^FO20,20^GB200,100,4^FS^FO40,40^A0N,30,30^FDHELLO^FS^FO40,200^BY2^BCN,80,Y,N,N^FD12345^FS^XZ', { widthDots: 812, heightDots: 406, dpmm: 8 });
  assert.match(r.svg, /^<svg/);
  assert.match(r.svg, /HELLO/);
  assert.equal(r.labels, 1);
  assert.deepEqual(r.diagnostics.filter(x => x.severity === 'error'), []);
});
