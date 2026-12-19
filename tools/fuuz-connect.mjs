#!/usr/bin/env node
/*
 * fuuz-connect.mjs: connect the plant-sim to a paired Fuuz gateway, with one DeviceSubscription per data point.
 * (GATEWAY-DEMO.md § A, edge/PHASE1-WRITES.md.)
 *
 *   node tools/fuuz-connect.mjs                      DRY RUN: gateway check + the plan, nothing written
 *   node tools/fuuz-connect.mjs --apply              device (active) → gateway link → subscriptions in batches
 *   node tools/fuuz-connect.mjs --teardown [--apply] remove exactly what this tool creates (by its ids)
 *   options: --sim <url> (default $SIM_URL or http://localhost:4851)   --gateway <id> (default plant-sim-gateway)
 *            --batch <n> (default 25)   --only <workunit>   --json
 *            --from-profile <type> [--size M]   plan from the repo profile instead of a running sim (prepare writes
 *                                               before the PC image is rebuilt; subscriptions to nodes the running
 *                                               sim does not serve yet would only report BadNodeIdUnknown)
 *
 * Tenant: $FUUZ_API_URL + $FUUZ_API_KEY (bearer; docker/.env on the PC), else the MCP config at $FUUZ_MCP_CONFIG
 * (server fuuz-reactinfuuz-mesIsa95). The key is never printed.
 *
 * Safety rules learned in Phase 0 (edge/PHASE0-PROBES.md):
 *   - subscriptions are only ever CREATED (createDeviceSubscription), never upserted: an upsert leaves
 *     fullyQualifiedTopicName null, and the gateway's opcuaClient driver crashes on a null topic;
 *   - every topic is checked in the create RESPONSE; any null-topic row is deleted in the same run,
 *     within seconds, before the gateway's config sync can pick it up, and the run stops (exit 3);
 *   - the device is created ACTIVE before any subscription exists;
 *   - re-runs are idempotent: existing ids are kept (an existing row with a null topic is deleted and reported).
 * Writes a manifest (ids + topics) to edge/state/connect-<gateway>.json (gitignored).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const argv = process.argv.slice(2);
const has = f => argv.includes(f);
const opt = (f, d) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : d);
const APPLY = has('--apply');
const TEARDOWN = has('--teardown');
const SIM = (opt('--sim', process.env.SIM_URL || 'http://localhost:4851')).replace(/\/$/, '');
const GATEWAY = opt('--gateway', 'plant-sim-gateway');
const BATCH = Math.max(1, Math.min(100, Number(opt('--batch', 25))));
const ONLY = opt('--only', null);
const FROM_PROFILE = opt('--from-profile', null);
const SIZE = opt('--size', 'M');

const DEVICE = 'plantSimOpcua';
const LINK = `${GATEWAY}.${DEVICE}`;
const ENDPOINT = 'opc.tcp://host.docker.internal:4850/UA/PlantSim';   /* the engine on this computer, from the gateway in Docker */

/* ── tenant access ── */
function tenant() {
  if (process.env.FUUZ_API_URL && process.env.FUUZ_API_KEY) {
    return { base: process.env.FUUZ_API_URL.replace(/\/$/, ''), auth: 'Bearer ' + process.env.FUUZ_API_KEY.replace(/^Bearer\s+/i, '') };
  }
  const file = process.env.FUUZ_MCP_CONFIG;
  if (file && fs.existsSync(file)) {
    const srv = JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers?.[process.env.FUUZ_MCP_SERVER || 'fuuz-reactinfuuz-mesIsa95'];
    const auth = srv?.headers?.Authorization || srv?.headers?.authorization;
    if (srv?.url && auth) { return { base: srv.url.replace(/\/mcp\/?$/, ''), auth }; }
  }
  throw new Error('set FUUZ_API_URL + FUUZ_API_KEY (docker/.env) or FUUZ_MCP_CONFIG');
}
let T = null;   /* resolved on first use, so the plan helpers can be imported without credentials */
async function gql(query, variables = {}) {
  T = T || tenant();
  const r = await fetch(T.base + '/application', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: T.auth }, body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(60000) });
  const text = await r.text();
  let j; try { j = JSON.parse(text); } catch { throw new Error('HTTP ' + r.status + ' ' + text.slice(0, 200)); }
  if (j.errors) { throw new Error(JSON.stringify(j.errors).slice(0, 600)); }
  return j.data;
}
const createRows = (M, rows, fields = 'id') => gql(`mutation($p:[${M}CreatePayloadInput!]!){ create${M}(payload:$p){ ${fields} } }`, { p: rows.map(create => ({ create })) }).then(d => d['create' + M]);
const deleteIds = (M, ids) => (ids.length ? gql(`mutation($p:[${M}DeletePayloadInput!]!){ delete${M}(payload:$p){ id } }`, { p: ids.map(id => ({ where: { id } })) }).then(d => d['delete' + M]) : []);

/* ── the plan ── */
export const subscriptionId = t => 'ps.' + t.workunit + (t.module ? '.' + t.module : '') + '.' + t.signal.replace(/\//g, '.');
/* store-and-forward: the fact ring (B) and the roofing control points (R, contracts/roll-former-hmi.md); 1 s, never 0 */
export function subscriptionRow(t) {
  const facts = t.subscription === 'B';
  const roof = t.subscription === 'R';
  const sf = facts || roof;
  return {
    id: subscriptionId(t), name: t.path, deviceGatewayDeviceId: LINK, deviceSubscriptionTypeId: 'nodeValues',
    description: `plant-sim data point ${t.path} (${t.class}${t.unit ? ', ' + t.unit : ''})${facts ? '; PLC fact ring, store-and-forward' : ''}${roof ? '; roofing control point, store-and-forward' : ''}`,
    updateFrequencySeconds: facts ? 1 : Math.max(1, Math.round((t.sampleMs || 1000) / 1000)),
    publishLocalOnly: false,
    configuration: { nodes: [t.nodeId], storeAndForward: sf, continuousValues: false }
  };
}

/* the data points: from the running sim, or (--from-profile) resolved from the repo profile + binding */
export async function planTags({ fromProfile = null, size = 'M', sim = SIM } = {}) {
  if (fromProfile) {
    const { loadPlant } = await import('../sim/src/plant.mjs');
    const { plant } = loadPlant(ROOT, fromProfile, size);
    return { plant: { type: plant.plantType, size: plant.size, source: 'profile' }, tags: plant.tags, nodes: plant.nodes };
  }
  const plant = await (await fetch(sim + '/plant', { signal: AbortSignal.timeout(20000) })).json();
  const tags = await (await fetch(sim + '/tags?format=json', { signal: AbortSignal.timeout(30000) })).json();
  return { plant, tags, nodes: null };
}
const deviceRow = active => ({
  id: DEVICE, name: 'plant-sim OPC UA', deviceDriverId: 'opcuaClient', active, statusSyncIntervalSeconds: 60,
  description: 'plant-sim (external/plant-sim) OPC UA server on the compose network; created by tools/fuuz-connect.mjs.',
  configuration: { endpoint: ENDPOINT, applicationName: 'FuuzDeviceGateway', securityMode: 'None', securityPolicy: 'None' }
});

async function main() {
  const log = (...a) => console.log(...a);
  /* 1. the gateway must exist and be heartbeating */
  const gw = (await gql(`{ deviceGateway(where:{id:{_eq:"${GATEWAY}"}}, first:1){ edges { node { id name hostname applicationVersion statusOk statusLastUpdatedAt statusSyncIntervalSeconds socketActive } } } }`)).deviceGateway.edges[0]?.node;
  if (!gw) { log(`gateway ${GATEWAY} is not paired on this tenant. Pair it in the gateway UI first (plain HTTP on :5700).`); process.exit(2); }
  const ageSec = (Date.now() - Date.parse(gw.statusLastUpdatedAt)) / 1000;
  const limit = Math.max(90, 3 * (gw.statusSyncIntervalSeconds || 30));
  log(`gateway ${gw.id} (${gw.hostname}, ${gw.applicationVersion}): statusOk ${gw.statusOk}, last status ${Math.round(ageSec)} s ago (limit ${limit} s), socketActive ${gw.socketActive}`);
  if (!gw.statusOk || ageSec > limit) { log('gateway is not healthy: stopping.'); process.exit(2); }

  /* existing rows */
  const ex = await gql(`{ device(where:{id:{_eq:"${DEVICE}"}}, first:1){ edges { node { id active } } }
    deviceGatewayDevice(where:{id:{_eq:"${LINK}"}}, first:1){ edges { node { id } } }
    deviceSubscription(where:{deviceGatewayDeviceId:{_eq:"${LINK}"}}, first:1000){ edges { node { id fullyQualifiedTopicName } } } }`);
  const exDevice = ex.device.edges[0]?.node;
  const exLink = ex.deviceGatewayDevice.edges[0]?.node;
  const exSubs = new Map(ex.deviceSubscription.edges.map(e => [e.node.id, e.node]));
  log(`existing: device ${exDevice ? (exDevice.active ? 'active' : 'INACTIVE') : 'none'}, link ${exLink ? 'yes' : 'none'}, subscriptions ${exSubs.size}`);

  if (TEARDOWN) {
    const ids = [...exSubs.keys()].filter(id => id.startsWith('ps.'));
    log(`teardown: ${ids.length} subscriptions, link ${exLink ? LINK : '-'}, device ${exDevice ? DEVICE : '-'}`);
    if (!APPLY) { log('[DRY RUN] add --apply to remove them.'); return; }
    for (let i = 0; i < ids.length; i += BATCH) { await deleteIds('DeviceSubscription', ids.slice(i, i + BATCH)); }
    if (exLink) { await deleteIds('DeviceGatewayDevice', [LINK]); }
    if (exDevice) { await deleteIds('Device', [DEVICE]); }
    log('teardown done.');
    return;
  }

  /* 2. the data points, from the running sim */
  const planned = await planTags({ fromProfile: FROM_PROFILE, size: SIZE });
  const plant = planned.plant;
  const tags = planned.tags
    .filter(t => t.subscription !== 'none' && (!ONLY || t.workunit === ONLY));
  const rows = tags.map(subscriptionRow);
  const dup = rows.length - new Set(rows.map(r => r.id)).size;
  if (dup) { throw new Error(dup + ' duplicate subscription ids'); }
  const nullTopic = [...exSubs.values()].filter(s => !s.fullyQualifiedTopicName).map(s => s.id);
  const todo = rows.filter(r => !exSubs.has(r.id));
  const byWu = rows.reduce((m, r) => { const wu = r.id.split('.')[1]; m[wu] = (m[wu] || 0) + 1; return m; }, {});
  log(`plant ${plant?.type || '?'} size ${plant?.size || '?'} from ${FROM_PROFILE ? 'the repo profile (--from-profile)' : SIM}: ${rows.length} data points (${Object.entries(byWu).map(([k, v]) => k + ' ' + v).join(', ')})`);
  log(`plan: device ${DEVICE} ${exDevice ? (exDevice.active ? '(exists, active)' : '(exists → set active)') : '(create, active)'} · link ${LINK} ${exLink ? '(exists)' : '(create)'} · subscriptions: create ${todo.length}, keep ${rows.length - todo.length}${nullTopic.length ? ', DELETE null-topic ' + nullTopic.length : ''}`);
  log('sample:', JSON.stringify(rows[0]));
  if (!APPLY) { log('\n[DRY RUN] nothing written. --apply to write.'); return; }

  /* 3. apply */
  if (nullTopic.length) { await deleteIds('DeviceSubscription', nullTopic); log('deleted pre-existing null-topic rows:', nullTopic.join(', ')); }
  if (!exDevice) { await createRows('Device', [deviceRow(true)]); log('created device', DEVICE, '(active)'); }
  else if (!exDevice.active) { await gql('mutation($p:[DeviceUpdatePayloadInput!]!){ updateDevice(payload:$p){ id } }', { p: [{ where: { id: DEVICE }, update: { active: true } }] }); log('activated device', DEVICE); }
  if (!exLink) { await createRows('DeviceGatewayDevice', [{ id: LINK, deviceGatewayId: GATEWAY, deviceId: DEVICE }]); log('created link', LINK); }

  const manifest = [];
  for (let i = 0; i < todo.length; i += BATCH) {
    const batch = todo.slice(i, i + BATCH);
    const out = await createRows('DeviceSubscription', batch, 'id fullyQualifiedTopicName');
    const bad = out.filter(o => !o.fullyQualifiedTopicName).map(o => o.id);
    if (bad.length) {
      await deleteIds('DeviceSubscription', bad);
      log(`STOP: ${bad.length} subscription(s) came back with NO topic and were deleted at once: ${bad.join(', ')}`);
      process.exit(3);
    }
    manifest.push(...out);
    log(`${new Date().toISOString()} batch ${i / BATCH + 1}: created ${out.length}, all with topics (${manifest.length}/${todo.length})`);
  }
  const dir = path.join(ROOT, 'edge', 'state');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `connect-${GATEWAY}.json`);
  fs.writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), gateway: GATEWAY, device: DEVICE, link: LINK, plant, subscriptions: manifest }, null, 1));
  log(`done: ${manifest.length} created; manifest ${path.relative(process.cwd(), file)}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch(e => { console.error('ERROR', e.message); process.exit(1); });
}
