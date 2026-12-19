/*
 * The OPC UA write validator (sim/src/opcua.mjs validateWrite): one typed reason per refusal, mapped to a specific
 * StatusCode; non-finite numbers and wrong scalar types never reach the engine. Plus value coercion (non-finite →
 * BadOutOfRange, not a Good 0) and the rejected-write log throttle.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as opcua from 'node-opcua';
import { validateWrite, WRITE_REASONS, WriteRejections, coerce, NONFINITE, MAX_REQUEST_CHARS } from '../src/opcua.mjs';

const { Variant, DataType, VariantArrayType, StatusCodes } = opcua;
const v = (dataType, value, arrayType) => new Variant({ dataType, value, ...(arrayType !== undefined ? { arrayType } : {}) });
const reason = (kind, variant) => { const r = validateWrite(kind, variant); return r.ok ? 'ok' : r.reason; };

test('reasons map to specific StatusCodes', () => {
  assert.equal(WRITE_REASONS['not-writable'], StatusCodes.BadNotWritable);
  assert.equal(WRITE_REASONS['out-of-range'], StatusCodes.BadOutOfRange);
  assert.equal(WRITE_REASONS['type-mismatch'], StatusCodes.BadTypeMismatch);
  assert.equal(WRITE_REASONS.unknown, StatusCodes.BadNodeIdUnknown);
  assert.equal(WRITE_REASONS['invalid-argument'], StatusCodes.BadInvalidArgument);
});

test('mailbox (PLC/Cmd/Request): String JSON object with a numeric seq', () => {
  assert.equal(reason('mailbox', v(DataType.String, JSON.stringify({ seq: 3, type: 'CoilOn' }))), 'ok');
  assert.equal(reason('mailbox', v(DataType.String, JSON.stringify({ seq: '4', type: 'CoilOn' }))), 'ok', 'numeric string seq, as before');
  assert.equal(reason('mailbox', v(DataType.Double, 3)), 'type-mismatch');
  assert.equal(reason('mailbox', v(DataType.String, ['a'], VariantArrayType.Array)), 'type-mismatch');
  assert.equal(reason('mailbox', v(DataType.String, '{not json')), 'invalid-argument');
  assert.equal(reason('mailbox', v(DataType.String, '[1,2]')), 'invalid-argument');
  assert.equal(reason('mailbox', v(DataType.String, '{"type":"CoilOn"}')), 'invalid-argument');
  assert.equal(reason('mailbox', v(DataType.String, '{"seq":"abc"}')), 'invalid-argument');
  assert.equal(reason('mailbox', v(DataType.String, '{"seq":null}')), 'invalid-argument');
  assert.equal(reason('mailbox', v(DataType.String, 'x'.repeat(MAX_REQUEST_CHARS + 1))), 'out-of-range');
  assert.equal(reason('mailbox', null), 'type-mismatch');
});

test('watchdog (PLC/Cmd/MesWatchdog): a finite integer in UInt32 range', () => {
  assert.equal(reason('watchdog', v(DataType.UInt32, 7)), 'ok');
  assert.equal(reason('watchdog', v(DataType.Double, 7)), 'ok', 'a whole Double is accepted');
  assert.equal(reason('watchdog', v(DataType.Double, NaN)), 'out-of-range');
  assert.equal(reason('watchdog', v(DataType.Double, Infinity)), 'out-of-range');
  assert.equal(reason('watchdog', v(DataType.Double, 1.5)), 'out-of-range');
  assert.equal(reason('watchdog', v(DataType.Double, -1)), 'out-of-range');
  assert.equal(reason('watchdog', v(DataType.Double, 2 ** 32)), 'out-of-range');
  assert.equal(reason('watchdog', v(DataType.String, '7')), 'type-mismatch');
  assert.equal(reason('watchdog', v(DataType.Boolean, true)), 'type-mismatch');
});

test('any other node is not writable', () => {
  assert.equal(reason('value', v(DataType.Double, 1)), 'not-writable');
});

test('coerce: non-finite or garbage numbers are NONFINITE (served Bad), not a Good 0', () => {
  assert.equal(coerce('Double', 1.25), 1.25);
  assert.equal(coerce('Double', '2.5'), 2.5);
  for (const x of [NaN, Infinity, -Infinity, 'abc', {}, [1, 2]]) {
    assert.equal(coerce('Double', x), NONFINITE, 'Double ' + String(x));
    assert.equal(coerce('Int32', x), NONFINITE, 'Int32 ' + String(x));
    assert.equal(coerce('UInt32', x), NONFINITE, 'UInt32 ' + String(x));
  }
  assert.equal(coerce('Double', null), 0, 'null / undefined (nothing to report) still read 0');
  assert.equal(coerce('Int32', undefined), 0);
  assert.equal(coerce('Int32', 3e10), 2147483647, 'finite values still clamp to the type');
  assert.equal(coerce('UInt32', -5), 0);
  assert.equal(coerce('Boolean', 0), false);
  assert.equal(coerce('String', null), '');
});

test('rejected writes: counted per reason; first per node logs, the rest go into one summary per window', async () => {
  const lines = [];
  const w = new WriteRejections(l => lines.push(l), 50);
  w.record('ns=1;s=A', 'type-mismatch', 'x');
  w.record('ns=1;s=A', 'type-mismatch', 'x');
  w.record('ns=1;s=A', 'out-of-range', 'y');
  w.record('ns=1;s=B', 'invalid-argument', 'z');
  assert.equal(lines.length, 2, 'one line per first-seen node');
  await new Promise(r => setTimeout(r, 120));
  assert.equal(lines.length, 3, 'one summary');
  assert.match(lines[2], /2 more rejected write\(s\).*type-mismatch 1, out-of-range 1/);
  const s = w.snapshot();
  assert.equal(s.total, 4);
  assert.deepEqual([s.byReason['type-mismatch'], s.byReason['out-of-range'], s.byReason['invalid-argument']], [2, 1, 1]);
  w.close();
});
