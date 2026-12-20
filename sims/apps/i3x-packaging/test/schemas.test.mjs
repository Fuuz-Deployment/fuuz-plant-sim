/* The Effect Schemas at the edge: env, settings, tag addresses, i3X query parameters and request-body fields. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  decodeEnv, settingsErrors, addressErrors, decodeQuery, idsOf, maxDepthOf, timeOf, requiredOf, relationshipTypeOf,
  updatesOf, valueWriteOf, historyWriteOf
} from '../src/schemas.ts';
import { validateSettings } from '../src/main.ts';
import { validateAddress } from '../src/i3x/space.ts';

const presetsDir = new URL('../presets/', import.meta.url);
const presets = fs.readdirSync(presetsDir).filter(f => f.endsWith('.json')).map(f => [f, JSON.parse(fs.readFileSync(new URL(f, presetsDir), 'utf8'))]);

test('env: defaults, empty values mean the default, the shipped install env passes', () => {
  assert.deepEqual(decodeEnv({}), { protocolPort: undefined, advertiseHost: 'localhost', advertisePort: '', authToken: '' });
  assert.deepEqual(decodeEnv({ PROTOCOL_PORT: '', ADVERTISE_HOST: '', ADVERTISE_PORT: '', I3X_AUTH_TOKEN: '' }), decodeEnv({}));
  const sim = JSON.parse(fs.readFileSync(new URL('../install/sim.json', import.meta.url), 'utf8'));
  assert.deepEqual(decodeEnv(sim.env), { protocolPort: 8071, advertiseHost: 'localhost', advertisePort: '8071', authToken: '' });
  assert.deepEqual(decodeEnv({ PROTOCOL_PORT: '0', I3X_AUTH_TOKEN: 's3cret', ADVERTISE_HOST: '10.0.0.5' }), { protocolPort: 0, advertiseHost: '10.0.0.5', advertisePort: '0', authToken: 's3cret' });
  assert.equal(decodeEnv({ PROTOCOL_PORT: '9000', ADVERTISE_PORT: '443' }).advertisePort, '443');
});

test('env: each bad value is named, all at once', () => {
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: 'abc' }), /PROTOCOL_PORT must be a TCP port 0-65535/);
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: '70000' }), /PROTOCOL_PORT must be a TCP port/);
  assert.throws(() => decodeEnv({ ADVERTISE_PORT: '-1' }), /ADVERTISE_PORT must be a TCP port/);
  assert.throws(() => decodeEnv({ ADVERTISE_HOST: 'a b' }), /ADVERTISE_HOST must be a host name or address/);
  assert.throws(() => decodeEnv({ PROTOCOL_PORT: 'x', ADVERTISE_HOST: 'http://x' }), e => /PROTOCOL_PORT/.test(e.message) && /ADVERTISE_HOST/.test(e.message));
});

test("settings: every preset's settings pass", () => {
  assert.ok(presets.length > 0);
  for (const [f, cfg] of presets) {
    assert.deepEqual(settingsErrors(cfg.settings), [], f);
    assert.deepEqual(validateSettings(cfg.settings, cfg), [], f);
  }
});

test('settings: absent and numeric strings pass; each bad value keeps its message, in order', () => {
  assert.deepEqual(settingsErrors({}), []);
  assert.deepEqual(settingsErrors({ port: '8080', historyMinutes: '5', queueLimit: 1.5, stream: undefined, authToken: '' }), []);
  assert.deepEqual(settingsErrors({
    port: 0, stream: 'maybe', historyWrites: 'yes', writeMode: 'all', basePath: 'v1',
    historyMinutes: 0, historyMaxPoints: -1, queueLimit: 'x', subscriptionTtlS: null, authToken: 5
  }), [
    'port must be 1..65535', 'stream must be allow or refuse', 'historyWrites must be on or off', 'writeMode must be override or writable',
    'basePath must start with /', 'historyMinutes must be > 0', 'historyMaxPoints must be > 0', 'queueLimit must be > 0',
    'subscriptionTtlS must be > 0', 'authToken must be a string'
  ]);
  assert.deepEqual(settingsErrors({ port: 65536 }), ['port must be 1..65535']);
  assert.deepEqual(settingsErrors({ port: 80.5 }), ['port must be 1..65535']);
  assert.deepEqual(settingsErrors({ port: null }), ['port must be 1..65535']);
  assert.deepEqual(settingsErrors({ basePath: '/v1 x' }), ['basePath must start with /']);
  /* the model errors follow the scalar ones */
  assert.deepEqual(validateSettings({ port: 0, objects: 'x' }, {}), ['port must be 1..65535', 'objects must be an array']);
});

test('addresses: field types keep their messages, then the graph rules', () => {
  assert.deepEqual(addressErrors({}), []);
  assert.deepEqual(addressErrors(undefined), []);
  assert.deepEqual(addressErrors({ elementId: '', parentId: 'p', attribute: 'a', typeElementId: 't' }), []);
  assert.deepEqual(addressErrors({ elementId: 5, parentId: null, attribute: [], typeElementId: {} }),
    ['elementId must be a string', 'parentId must be a string', 'attribute must be a string', 'typeElementId must be a string']);
  const [, cfg] = presets[0];
  for (const t of cfg.tags) { assert.deepEqual(validateAddress(t, { tags: cfg.tags.filter(x => x !== t), settings: cfg.settings }), [], t.id); }
  const t = cfg.tags[0];
  assert.deepEqual(validateAddress({ ...t, address: { ...t.address, parentId: 'nowhere' } }, { tags: [], settings: cfg.settings }), ['parentId nowhere is not an object in settings.objects']);
  assert.deepEqual(validateAddress({ ...t, address: {} }, { tags: [], settings: {} }), ['parentId is required (the composition object this value belongs to)']);
});

test('query: the first value, flags only as "true"', () => {
  assert.deepEqual(decodeQuery(new URLSearchParams('')), { namespaceUri: null, typeElementId: null, includeMetadata: false, root: false });
  assert.deepEqual(decodeQuery(new URLSearchParams('namespaceUri=a&namespaceUri=b&typeElementId=t&includeMetadata=true&root=1')),
    { namespaceUri: 'a', typeElementId: 't', includeMetadata: true, root: false });
});

test('request bodies: ids, maxDepth, times, required ids, relationshipType, updates', () => {
  assert.deepEqual(idsOf({ elementIds: ['a', 'b'] }), { ok: true, value: ['a', 'b'] });
  assert.deepEqual(idsOf({ elementIds: ['a', 1] }), { ok: false, error: 'elementIds: array of strings required' });
  assert.deepEqual(idsOf({}, 'subscriptionIds'), { ok: false, error: 'subscriptionIds: array of strings required' });

  assert.deepEqual(maxDepthOf({}), { ok: true, value: 1 });
  assert.deepEqual(maxDepthOf({ maxDepth: null }), { ok: true, value: 1 });
  assert.deepEqual(maxDepthOf({ maxDepth: 0 }), { ok: true, value: 0 });
  for (const maxDepth of [-1, 1.5, '2', true]) { assert.deepEqual(maxDepthOf({ maxDepth }), { ok: false, error: 'maxDepth must be an integer >= 0 (0 = infinite)' }); }

  assert.deepEqual(timeOf({ startTime: '2026-01-01T00:00:00Z' }, 'startTime'), { ok: true, value: Date.parse('2026-01-01T00:00:00Z') });
  assert.deepEqual(timeOf({ endTime: 'soon' }, 'endTime'), { ok: false, error: 'endTime: RFC 3339 timestamp required' });
  assert.deepEqual(timeOf({ startTime: 5 }, 'startTime'), { ok: false, error: 'startTime: RFC 3339 timestamp required' });

  assert.deepEqual(requiredOf({ clientId: 'c' }, 'clientId'), { ok: true, value: 'c' });
  assert.deepEqual(requiredOf({ clientId: '' }, 'clientId'), { ok: false, error: 'clientId: Field required' });
  assert.deepEqual(requiredOf({}, 'subscriptionId'), { ok: false, error: 'subscriptionId: Field required' });

  assert.deepEqual(relationshipTypeOf({}), { ok: true, value: null });
  assert.deepEqual(relationshipTypeOf({ relationshipType: 'HasChildren' }), { ok: true, value: 'HasChildren' });
  assert.deepEqual(relationshipTypeOf({ relationshipType: 3 }), { ok: false, error: 'relationshipType must be a string or null' });

  assert.deepEqual(updatesOf({ updates: [1, {}] }), { ok: true, value: [1, {}] });
  assert.deepEqual(updatesOf({ updates: {} }), { ok: false, error: 'updates: array required' });
});

test('PUT /objects/value item: value.value is required (any JSON, null too)', () => {
  assert.deepEqual(valueWriteOf({ elementId: 'x', value: { value: 3 } }), { ok: true, value: 3 });
  assert.deepEqual(valueWriteOf({ elementId: 'x', value: { value: null } }), { ok: true, value: null });
  for (const u of [{ elementId: 'x' }, { value: 3 }, { value: {} }, { value: [] }, { value: null }, { value: 0 }]) {
    assert.deepEqual(valueWriteOf(u), { ok: false, error: 'updates[].value.value is required' }, JSON.stringify(u));
  }
});

test('PUT /objects/history item value: shape, then timestamp, then quality, then the null rule', () => {
  const ts = '2026-01-01T00:00:00.000Z';
  assert.deepEqual(historyWriteOf({ value: 1, quality: 'Good', timestamp: ts }), { ok: true, value: { value: 1, quality: 'Good', timestamp: ts } });
  assert.deepEqual(historyWriteOf({ value: null, quality: 'Bad', timestamp: ts }), { ok: true, value: { value: null, quality: 'Bad', timestamp: ts } });
  const SHAPE = 'updates[].value needs value, quality and timestamp';
  for (const v of [undefined, null, 5, [], { quality: 'Good', timestamp: ts }, { value: 1, timestamp: ts }, { value: 1, quality: 1, timestamp: ts }, { value: 1, quality: 'Good', timestamp: 0 }]) {
    assert.deepEqual(historyWriteOf(v), { ok: false, error: SHAPE }, JSON.stringify(v));
  }
  assert.deepEqual(historyWriteOf({ value: 1, quality: 'Nope', timestamp: '2026-01-01T00:00:00+01:00' }), { ok: false, error: 'timestamp must be RFC 3339 UTC (…Z)' });
  assert.deepEqual(historyWriteOf({ value: 1, quality: 'Nope', timestamp: ts }), { ok: false, error: 'quality must be Good, GoodNoData, Bad or Uncertain' });
  assert.deepEqual(historyWriteOf({ value: null, quality: 'Good', timestamp: ts }), { ok: false, error: 'null values go with Bad / GoodNoData, and only those' });
  assert.deepEqual(historyWriteOf({ value: 1, quality: 'GoodNoData', timestamp: ts }), { ok: false, error: 'null values go with Bad / GoodNoData, and only those' });
});
