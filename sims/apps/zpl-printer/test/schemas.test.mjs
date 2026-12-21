/* The Effect Schemas at the edge: env, settings (every preset's), ~HS tag addresses and the printer's REST inputs. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { addressErrors, decodeEnv, decodeLabelsQuery, decodePrintBody, decodeResetBody, settingsErrors } from '../src/server/schemas.ts';
import { SETTINGS_DEFAULTS } from '../src/server/printer.ts';
import { validateAddress, validateSettings } from '../src/main.ts';

const presetsDir = new URL('../presets/', import.meta.url);
const presets = fs.readdirSync(presetsDir).filter(f => f.endsWith('.json')).map(f => [f, JSON.parse(fs.readFileSync(new URL(f, presetsDir), 'utf8'))]);

test('env: defaults, a port, and a bad port refused at start', () => {
  assert.deepEqual(decodeEnv({}), { protocolPort: 9100, advertiseHost: 'localhost' });
  assert.deepEqual(decodeEnv({ PROTOCOL_PORT: '9126', ADVERTISE_HOST: '198.18.0.60' }), { protocolPort: 9126, advertiseHost: '198.18.0.60' });
  assert.deepEqual(decodeEnv({ PROTOCOL_PORT: '' }), { protocolPort: 9100, advertiseHost: 'localhost' });
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: 'abc' }), /PROTOCOL_PORT must be a TCP port/);
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: '70000' }), /PROTOCOL_PORT/);
  assert.throws(() => decodeEnv({ ADVERTISE_HOST: 'a b' }), /ADVERTISE_HOST/);
});

test('settings: every preset and the defaults pass; numbers or numeric strings; each bad value named', () => {
  assert.ok(presets.length > 0);
  for (const [f, p] of presets) { assert.deepEqual(validateSettings(p.settings || {}), [], f); }
  assert.deepEqual(settingsErrors(SETTINGS_DEFAULTS), []);
  assert.deepEqual(settingsErrors({}), []);
  assert.deepEqual(settingsErrors(undefined), []);
  assert.deepEqual(settingsErrors({ dpi: '300', widthIn: '2.25', lengthIn: 1.25, printMsPerLabel: 0, keepLabels: '10', maxQueue: '', maxClients: null, thermalTransfer: false, other: 'kept' }), []);
  assert.deepEqual(settingsErrors({ dpi: 250, widthIn: 0, lengthIn: 'long', printMsPerLabel: -1, keepLabels: 0, maxQueue: 1.5, maxClients: 'many', thermalTransfer: 'yes' }), [
    'dpi must be 152, 203, 300 or 600',
    'widthIn must be a number of inches > 0',
    'lengthIn must be a number of inches > 0',
    'printMsPerLabel must be a number >= 0 (0 = instant)',
    'keepLabels must be a whole number >= 1',
    'maxQueue must be a whole number >= 1',
    'maxClients must be a whole number >= 1',
    'thermalTransfer must be true or false'
  ]);
});

test('addresses: hs is line.field (lines 1-3, fields a-y), optional; the old message word for word', () => {
  for (const [f, p] of presets) { for (const t of p.tags || []) { assert.deepEqual(validateAddress(t), [], `${f} ${t.id}`); } }
  assert.deepEqual(addressErrors({}), []);
  assert.deepEqual(addressErrors(undefined), []);
  assert.deepEqual(addressErrors({ hs: '' }), []);
  assert.deepEqual(addressErrors({ hs: '1.b' }), []);
  assert.deepEqual(addressErrors({ hs: '2.p', other: 1 }), []);
  assert.deepEqual(addressErrors({ hs: '4.b' }), ['hs must be line.field, e.g. 1.b']);
  assert.deepEqual(addressErrors({ hs: '1.z' }), ['hs must be line.field, e.g. 1.b']);
  assert.deepEqual(addressErrors({ hs: null }), ['hs must be line.field, e.g. 1.b']);
  assert.deepEqual(addressErrors({ hs: 1.5 }), ['hs must be line.field, e.g. 1.b']);
  assert.deepEqual(validateAddress({ address: { hs: 'x' } }), ['hs must be line.field, e.g. 1.b']);
});

test('POST /api/print, POST /api/reset and GET /api/labels inputs', () => {
  assert.deepEqual(decodePrintBody({ zpl: '^XA^FDx^FS^XZ', extra: 1 }), { ok: true, value: { zpl: '^XA^FDx^FS^XZ' } });
  for (const bad of [{}, { zpl: '' }, { zpl: '  \n' }, { zpl: 5 }, null, 'zpl', []]) {
    assert.deepEqual(decodePrintBody(bad), { ok: false, error: 'zpl (string) is required' }, JSON.stringify(bad));
  }
  assert.deepEqual(decodeResetBody({ conditions: true }), { conditions: true });
  for (const b of [{}, { conditions: 'true' }, { conditions: 1 }, null, undefined, 'x']) { assert.deepEqual(decodeResetBody(b), { conditions: false }, String(b)); }

  const q = s => decodeLabelsQuery(new URLSearchParams(s));
  assert.deepEqual(q(''), { ok: true, value: { since: 0, limit: 50, svg: false } });
  assert.deepEqual(q('since=7&limit=5&svg=1'), { ok: true, value: { since: 7, limit: 5, svg: true } });
  assert.deepEqual(q('limit=0'), { ok: true, value: { since: 0, limit: 1, svg: false } });
  assert.deepEqual(q('limit=-3&svg=true'), { ok: true, value: { since: 0, limit: 1, svg: false } });
  assert.deepEqual(q('limit=&since='), { ok: true, value: { since: 0, limit: 50, svg: false } });
  assert.deepEqual(q('limit=abc'), { ok: false, error: 'limit must be a number of labels' });
  assert.deepEqual(q('since=x&limit=y'), { ok: false, error: 'since must be a label id; limit must be a number of labels' });
});
