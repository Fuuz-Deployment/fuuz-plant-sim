/* The ZPL printer simulator (sims/apps/zpl-printer) ships its own TypeScript copy of this app's renderer
 * (lib/render.mjs) as src/render.ts, so it needs nothing from here. Keep them in step: every sample format, and a few
 * edge cases, must render to the same SVG, items and diagnostics with both. When lib/render.mjs changes, port the
 * change to apps/zpl-printer/src/render.ts. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CORE, SEEDS } from '../src/flows.mjs';
import * as ours from '../lib/render.mjs';
import * as sim from '../../../apps/zpl-printer/src/render.ts';

const samples = [
  ...SEEDS.map(s => {
    const d = s.design;
    return { name: s.id, zpl: CORE.merge(d.template, CORE.sampleValues(d), CORE.formatsOf(d)).zpl, stock: d.stock };
  }),
  { name: 'box, text and Code 128', zpl: '^XA^FO20,20^GB200,100,4^FS^FO40,40^A0N,30,30^FDHELLO^FS^FO40,200^BY2^BCN,80,Y,N,N^FD12345^FS^XZ', stock: { widthDots: 812, heightDots: 406, dpmm: 8 } },
  { name: 'Code 39, field block, hex', zpl: '^XA^CF0,24^FO10,10^FB300,2,0,C^FH^FDA_5F B^FS^FO10,80^B3N,N,60,Y,N^FDABC-123^FS^XZ', stock: { widthDots: 400, heightDots: 200, dpmm: 8 } },
  { name: 'UTF-8 in ^FH and an overlong barcode', zpl: `^XA^FO10,10^A0N,30,30^FH^FDcaf_C3_A9 _E9^FS^FO10,80^BCN,80,Y,N,N^FD${'1'.repeat(300)}^FS^XZ`, stock: {} },
  { name: 'unknown command and two labels', zpl: '^XA^FO10,10^ZZ1^FDx^FS^XZ^XA^FO5,5^GB10,10,1^FS^XZ', stock: {} }
];

for (const s of samples) {
  test(`the ZPL printer simulator renders ${s.name} as this app's renderer does`, () => {
    assert.deepEqual(sim.renderZpl(s.zpl, s.stock), ours.renderZpl(s.zpl, s.stock), 'port fuuz/labels/lib/render.mjs changes to apps/zpl-printer/src/render.ts');
    assert.deepEqual(sim.tokenize(s.zpl), ours.tokenize(s.zpl));
  });
}

test('Code 128 tables and encoder agree', () => {
  assert.deepEqual(sim.C128, ours.C128);
  for (const [d, m] of [['12345', 'N'], ['>;123456>6AB', 'N'], ['ABC1234567xyz', 'A'], ['>:hello>5', 'N']]) {
    assert.deepEqual(sim.code128(d, m), ours.code128(d, m), `code128(${d}, ${m})`);
  }
});
