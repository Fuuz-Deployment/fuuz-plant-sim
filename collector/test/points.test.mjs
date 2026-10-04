/* points.mjs: driver-shaped points, ILP typing/escaping, and the column map vs the DDL contract. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { signalPoint, eventPoint, factPoint, pointToIlp, toIlp, COLUMN_TYPES, SYMBOL_COLUMNS, toSignedStatus, qualityClass, driverWritePayload } from '../src/points.mjs';
import { splitSql } from '../../contracts/lib/sql.mjs';
import { fixtureTags } from './fixture.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tags = fixtureTags();
const T = (wu, s) => tags.find(t => t.workunit === wu && t.signal === s);
const RT = Date.UTC(2026, 9, 4, 12, 0, 0, 40);
const TS = new Date(Date.UTC(2026, 9, 4, 12, 0, 0));

test('signalPoint: driver write shape for a numeric module signal', () => {
  const p = signalPoint(T('RF01', 'GearboxVibration'), { value: 2.25, statusCode: 0, sourceTimestamp: TS }, { rt: RT });
  assert.deepEqual(p, {
    measurement: 'signal_raw',
    tags: { site: 'SITE-DETROIT', area: 'AREA-ROLLFORM', line: 'LINE-RF', workunit: 'RF01', module: 'RF01-STANDS', signal: 'GearboxVibration', path: 'ENT-ACME/SITE-DETROIT/AREA-ROLLFORM/LINE-RF/WC-RF01/RF01/RF01-STANDS/GearboxVibration', src: 'live' },
    fields: { q: 0, rt: RT * 1000, v: 2.25 },
    timestamp: TS.getTime()
  });
  for (const v of Object.values(p.tags)) { assert.equal(typeof v, 'string'); }
  for (const v of Object.values(p.fields)) { assert.ok(['number', 'string', 'boolean'].includes(typeof v)); }
});

test('signalPoint: WorkUnit-level signal has module "" (contract), strings go to vs, booleans to 0/1', () => {
  const s = signalPoint(T('RF02', 'Status/StateName'), { value: 'Running', statusCode: 0, sourceTimestamp: TS }, { rt: RT });
  assert.equal(s.tags.module, '');
  assert.equal(s.tags.signal, 'Status/StateName');
  assert.equal(s.fields.vs, 'Running');
  assert.equal(s.fields.v, undefined);
  const b = signalPoint(T('RF01', 'Running'), { value: true, statusCode: 0, sourceTimestamp: TS }, { rt: RT });
  assert.equal(b.fields.v, 1);
});

test('quality: OPC UA unsigned status → signed INT, classes per contract', () => {
  assert.equal(toSignedStatus(0x808A0000), -2138439680);        /* BadNotConnected */
  assert.equal(toSignedStatus(0x40900000), 1083179008);         /* UncertainLastUsableValue */
  assert.equal(qualityClass(toSignedStatus(0x808A0000)), 'bad');
  assert.equal(qualityClass(1083179008), 'uncertain');
  assert.equal(qualityClass(0), 'good');
  const p = signalPoint(T('RF01', 'LineSpeed'), { value: null, statusCode: 0x808A0000, sourceTimestamp: TS }, { rt: RT });
  assert.equal(p.fields.q, -2138439680);
  assert.equal(p.fields.v, undefined, 'a Bad sample without a value is still a row (q only)');
  assert.match(pointToIlp(p), / q=-2138439680i,rt=\d+t /);
});

test('timestamp falls back to serverTimestamp, then rt', () => {
  const tag = T('RF01', 'LineSpeed');
  assert.equal(signalPoint(tag, { value: 1, statusCode: 0, serverTimestamp: TS }, { rt: RT }).timestamp, TS.getTime());
  assert.equal(signalPoint(tag, { value: 1, statusCode: 0 }, { rt: RT }).timestamp, RT);
});

test('ILP: fields typed from the DDL (int i, timestamp t µs, double bare), tags escaped', () => {
  const p = signalPoint(T('RF01', 'GearboxVibration'), { value: 50, statusCode: 0, sourceTimestamp: TS }, { rt: RT });
  assert.equal(pointToIlp(p),
    'signal_raw,site=SITE-DETROIT,area=AREA-ROLLFORM,line=LINE-RF,workunit=RF01,module=RF01-STANDS,signal=GearboxVibration,path=ENT-ACME/SITE-DETROIT/AREA-ROLLFORM/LINE-RF/WC-RF01/RF01/RF01-STANDS/GearboxVibration,src=live ' +
    `q=0i,rt=${RT * 1000}t,v=50 ${TS.getTime()}`);
  const odd = { measurement: 'signal_raw', tags: { path: 'a b,c=d\\e', module: '' }, fields: { vs: 'say "hi"\\ \nnext', q: 0 }, timestamp: 1 };
  assert.equal(pointToIlp(odd), 'signal_raw,path=a\\ b\\,c\\=d\\\\e,module= vs="say \\"hi\\"\\\\ \\\nnext",q=0i 1');
});

test('ILP: refuses a point with no timestamp or no fields; toIlp counts them', () => {
  assert.equal(pointToIlp({ measurement: 'signal_raw', tags: {}, fields: { q: 0 } }), null);
  assert.equal(pointToIlp({ measurement: 'signal_raw', tags: {}, fields: {}, timestamp: 1 }), null);
  const r = toIlp([{ measurement: 'x', tags: {}, fields: { a: 1 }, timestamp: 5 }, { measurement: 'x', tags: {}, fields: {}, timestamp: 5 }]);
  assert.equal(r.lines, 1); assert.equal(r.refused, 1); assert.equal(r.text, 'x a=1 5\n');
});

test('events: each kind maps to its table with the contract columns', () => {
  const tag = T('RF02', 'Events/Ring');
  const at = '2026-10-04T14:03:11.250Z';
  const st = eventPoint(tag, { id: 'RF02:E5531', seq: 5531, kind: 'state', occurredAt: at, data: { state: 'Fault', prevState: 'Running', reason: 'JAM', uow: 'C-2610-00042', job: 'TEST-WO-2101' } }, { rt: RT });
  assert.equal(st.measurement, 'machine_state');
  assert.deepEqual(st.tags, { site: 'SITE-DETROIT', area: 'AREA-ROLLFORM', line: 'LINE-RF', workunit: 'RF02', state: 'Fault', prev_state: 'Running', reason: 'JAM', src: 'live' });
  assert.deepEqual(st.fields, { uow: 'C-2610-00042', job: 'TEST-WO-2101', rt: RT * 1000 });
  assert.equal(st.timestamp, Date.parse(at));

  const pr = eventPoint(tag, { id: 'RF02:E5532', seq: 5532, kind: 'production', occurredAt: at, data: { kind: 'cut_line_done', uow: 'C1', job: 'J1', seq: 2, qty: 120, lengthM: 432, weightKg: 1500.5, good: true, scrapReason: null, detail: { a: 1 } } }, { rt: RT });
  assert.equal(pr.measurement, 'production_event');
  assert.equal(pr.tags.kind, 'cut_line_done');
  assert.equal(pr.tags.scrap_reason, undefined);
  assert.equal(pr.fields.event_id, 'RF02:E5532');
  assert.equal(pr.fields.detail, '{"a":1}');
  assert.match(pointToIlp(pr), /seq=2i,qty=120,length_m=432,weight_kg=1500.5,good=t,detail="\{\\"a\\":1\}"/);

  const al = eventPoint(tag, { id: 'RF02:E5533', seq: 5533, kind: 'alarm', occurredAt: at, data: { module: 'RF02-SHEAR', code: 'BRAKE_TIME', severity: 5, active: true, text: 'x' } }, { rt: RT });
  assert.equal(al.measurement, 'alarm_event');
  assert.equal(al.tags.module, 'RF02-SHEAR');
  assert.match(pointToIlp(al), /severity=5i,active=t,text="x",event_id="RF02:E5533"/);

  const qm = eventPoint(tag, { id: 'RF02:E5534', seq: 5534, kind: 'quality', occurredAt: at, data: { characteristic: 'profileHeight', value: 32.04, target: 32, lsl: 31.5, usl: 32.5, inSpec: false } }, { rt: RT });
  assert.equal(qm.measurement, 'quality_measure');
  assert.equal(qm.fields.in_spec, false);
  assert.match(pointToIlp(qm), /in_spec=f/);

  assert.equal(eventPoint(tag, { id: 'RF02:E1', seq: 1, kind: 'mystery', occurredAt: at, data: {} }), null);
});

test('facts: plc_fact row keeps id, seq (LONG), type, payload JSON and source time', () => {
  const tag = T('RF02', 'PLC/Facts/Ring');
  const f = { id: 'RF02:1187', seq: 1187, type: 'Count', occurredAt: '2026-10-04T14:03:11.250Z', workUnit: 'RF02', payload: { workOrderNumber: 'TEST-WO-2101', sequence: 1, pieces: 10, pieceLengthM: 3.6, scrapPieces: 0, postingKey: 'RF02:1187' } };
  const p = factPoint(tag, f, { rt: RT });
  assert.deepEqual(p.tags, { workunit: 'RF02', type: 'Count', src: 'live' });
  assert.equal(p.fields.fact_id, 'RF02:1187');
  assert.equal(p.fields.seq, 1187);
  assert.equal(JSON.parse(p.fields.payload).postingKey, 'RF02:1187');
  assert.equal(p.timestamp, Date.parse('2026-10-04T14:03:11.250Z'));
  assert.match(pointToIlp(p), /^plc_fact,workunit=RF02,type=Count,src=live seq=1187i,fact_id="RF02:1187",payload="\{.*\}",rt=\d+t 1791\d+$/);
  assert.deepEqual(driverWritePayload([p]), { points: [p], precision: 'ms', flush: true });
});

test('COLUMN_TYPES and SYMBOL_COLUMNS agree with contracts/questdb.sql', () => {
  const ddl = splitSql(fs.readFileSync(path.join(HERE, '..', '..', 'contracts', 'questdb.sql'), 'utf8'));
  const map = { DOUBLE: 'double', INT: 'int', LONG: 'long', TIMESTAMP: 'timestamp', BOOLEAN: 'boolean', VARCHAR: 'varchar' };
  for (const stmt of ddl.filter(s => /^CREATE TABLE/i.test(s))) {
    const table = stmt.match(/CREATE TABLE IF NOT EXISTS (\w+)/i)[1];
    const body = stmt.slice(stmt.indexOf('(') + 1, stmt.lastIndexOf(') TIMESTAMP('));
    const cols = body.split(',').map(s => s.trim().split(/\s+/)).filter(a => a.length >= 2);
    const designated = stmt.match(/\) TIMESTAMP\((\w+)\)/)[1];
    const types = {}; const syms = [];
    for (const [name, type] of cols) {
      if (name === designated) { continue; }
      if (/^SYMBOL$/i.test(type)) { syms.push(name); } else { types[name] = map[type.toUpperCase()]; }
    }
    assert.deepEqual(COLUMN_TYPES[table], types, 'COLUMN_TYPES.' + table);
    assert.deepEqual([...SYMBOL_COLUMNS[table]].sort(), syms.sort(), 'SYMBOL_COLUMNS.' + table);
  }
});
