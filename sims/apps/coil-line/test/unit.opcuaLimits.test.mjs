/*
 * The OPC UA server limits against the Fuuz gateway's one-session-per-DeviceSubscription behaviour (2026-10-07: with 50
 * sessions only the first 49 subscriptions, all CTL01, ever connected). Fails if any plant type at any size has more
 * subscribable data points than the server accepts sessions / connections for.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plantTypes, loadPlant } from '../src/engine/plant.mjs';
import { OPCUA_LIMITS, SESSION_HEADROOM } from '../src/server/index.mjs';
import { PLANT_ROOT } from './lib/profile-run.mjs';

/* what tools/fuuz-connect.mjs creates: one DeviceSubscription per tag that is not 'none' */
const subscribable = (plant) => plant.tags.filter((t) => t.subscription !== 'none').length;

test('maxSessions / maxConnectionsPerEndpoint / maxSubscriptions exceed the largest plant\'s data points + headroom', () => {
  const rows = [];
  for (const t of plantTypes(PLANT_ROOT).types) {
    for (const size of ['S', 'M', 'L']) {
      let plant;
      try { plant = loadPlant(PLANT_ROOT, t.id, size).plant; } catch { continue; }
      rows.push({ type: t.id, size, n: subscribable(plant) });
    }
  }
  assert.ok(rows.length >= 6, 'plant types loaded: ' + rows.length);
  const max = rows.reduce((a, r) => (r.n > a.n ? r : a));
  const need = max.n + SESSION_HEADROOM;
  assert.ok(OPCUA_LIMITS.maxSessions >= need, `maxSessions ${OPCUA_LIMITS.maxSessions} < ${need} (${max.type}/${max.size}: ${max.n} subscriptions + ${SESSION_HEADROOM})`);
  assert.ok(OPCUA_LIMITS.maxConnectionsPerEndpoint >= need, `maxConnectionsPerEndpoint ${OPCUA_LIMITS.maxConnectionsPerEndpoint} < ${need}`);
  assert.ok(OPCUA_LIMITS.maxSubscriptions >= need, `maxSubscriptions ${OPCUA_LIMITS.maxSubscriptions} < ${need}`);
  const steelM = rows.find((r) => r.type === 'steel-processing' && r.size === 'M');
  assert.ok(steelM && steelM.n > 49, 'steel-processing M has more data points than the old 49-session cap: ' + steelM?.n);
  console.log(`largest: ${max.type}/${max.size} ${max.n} subscriptions; limits ${JSON.stringify(OPCUA_LIMITS)}`);
});
