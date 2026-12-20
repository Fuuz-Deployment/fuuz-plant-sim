/*
 * catalog/tags.json matches the simulators' presets (names, units, alarm limits), and every tag has a model.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { APPS, CATALOG_FILE, catalogText } from '../tools/make-catalog.mjs';
import { SITES, TAGS } from '../src/plants.mjs';
import { tagLines, CATALOG_TS } from '../src/schema.mjs';
import { parseIlp } from './lp.mjs';
import { catalog } from './lib.mjs';

const presetsHere = SITES.every(s => fs.existsSync(path.join(APPS, s.app, 'presets', `${s.preset}.json`)));

test('catalog/tags.json is up to date with the presets (node tools/make-catalog.mjs)', { skip: presetsHere ? false : 'the simulators\' presets are not next to this app' }, () => {
  assert.equal(fs.readFileSync(CATALOG_FILE, 'utf8').replace(/\r\n/g, '\n'), catalogText()); // a Windows checkout (core.autocrlf) has CRLF
});

test('three sites, 41 tags, every one modelled, names as the simulators show them', () => {
  assert.deepEqual(catalog.sites.map(s => s.site), ['BARDSTOWN', 'DETROIT', 'SPARTANBURG']);
  assert.equal(catalog.tags.length, 41);
  for (const t of catalog.tags) { assert.ok(TAGS[t.site][t.id], t.tag); }
  const by = Object.fromEntries(catalog.tags.map(t => [t.tag, t]));
  assert.equal(by['FV2.Temperature'].source.address, 'unit 1 input register 1132 (float32)');
  assert.equal(by['HTST01.HoldTubeTemp'].source.address, 'ns=1;s=ENT-ACME/SITE-DETROIT/AREA-PROCESS/LINE-HTST/HTST01/HoldTubeTemp');
  assert.equal(by['PL1/SPM'].source.address, 'acme/spartanburg/press/press-line-1/SPM');
  assert.deepEqual(by['HTST01.HoldTubeTemp'].alarms.map(a => [a.type, a.limit]), [['lo', 72]]);
  assert.equal(new Set(catalog.tags.map(t => t.site + t.tag)).size, 41, 'unique per site');
});

test('the tags table as line protocol: strings quoted, decimals an integer, missing limits left out', () => {
  const lines = tagLines(catalog);
  assert.equal(lines.length, 41);
  const [p] = parseIlp(lines[0]);
  assert.equal(p.table, 'tags');
  assert.deepEqual(p.tags, { site: 'BARDSTOWN', asset: 'Cooker', tag: 'Cooker.MashTemp' });
  assert.deepEqual([p.fields.unit.v, p.fields.data_type.v, p.fields.decimals, p.fields.range_lo, p.fields.range_hi.v, p.fields.alarm_hi.v, p.fields.source_app.v],
    ['degC', 'float32', { type: 'LONG', v: 2 }, { type: 'DOUBLE', v: 0 }, 110, 102, 'modbus-distillery']);
  assert.equal(p.fields.alarm_lo, undefined);
  assert.equal(p.ts, CATALOG_TS);
});
