#!/usr/bin/env node
/*
 * install.mjs — install the MTConnect package (devices, subscriptions, flows) into a Fuuz tenant.
 *
 *   node install.mjs                       DRY RUN: what would be created (no tenant access needed)
 *   node install.mjs --apply               create everything, deploy the flows, bind the edge flows to the gateway
 *   node install.mjs --teardown [--apply]  remove exactly what this package creates
 *   node install.mjs --package [--apply] also create the Fuuz Package Builder definition (package.mjs), to
 *                                          export as a .fuuz archive and publish to the App Store
 *   node install.mjs --emit <dir>          write numbered GraphQL documents + variables to paste into the
 *                                          tenant's API Explorer (no API key needed; see README)
 *
 * Tenant access for --apply / --teardown: FUUZ_API_URL + FUUZ_API_KEY from the environment or the repo's
 * docker/.env (gitignored). The key is never printed. Every mutation here was checked against the
 * mesIsa95 schema. Safety rules (edge/PHASE0-PROBES.md): subscriptions are only created, never upserted;
 * every topic in the create response is checked and a null-topic row is deleted at once; re-runs keep
 * whatever already exists.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from './build.mjs';
import { packageDefinition, PACKAGE_DOC, packageVars } from './package.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../../../..');
const argv = process.argv.slice(2);
const has = f => argv.includes(f);
const opt = (f, d) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : d);
const PACKAGE = has('--package'), APPLY = has('--apply'), TEARDOWN = has('--teardown'), EMIT = opt('--emit', null);
const log = (...a) => console.log(...a);
const pkg = build();
/* records from earlier versions of this package (topic hand-off, executeFlow hand-off); teardown removes them too */
const LEGACY = { topics: ['simsMtconnectSnapshots'], flows: ['simsMtconnectEdgePublish', 'simsMtconnectPublish'] };

/* ── GraphQL documents (shared by --apply and --emit) ── */
const DOC = {
  modules: 'mutation($g:[ModuleGroupCreatePayloadInput!]!,$m:[ModuleCreatePayloadInput!]!){ createModuleGroup(payload:$g){ id } createModule(payload:$m){ id } }',
  records: 'mutation($d:[DeviceCreatePayloadInput!]!,$l:[DeviceGatewayDeviceCreatePayloadInput!]!,$s:[DeviceSubscriptionCreatePayloadInput!]!){ createDevice(payload:$d){ id } createDeviceGatewayDevice(payload:$l){ id } createDeviceSubscription(payload:$s){ id fullyQualifiedTopicName } }',
  flows: 'mutation($f:[DataFlowCreatePayloadInput!]!,$v:[DataFlowVersionCreatePayloadInput!]!){ createDataFlow(payload:$f){ id } createDataFlowVersion(payload:$v){ id number dataFlowId } }',
  deploy: 'mutation($p:[DeployDataFlowVersionPayloadInput!]!){ deployDataFlowVersion(payload:$p){ id } }',
  bind: 'mutation($p:[DeviceGatewayDataFlowCreatePayloadInput!]!){ createDeviceGatewayDataFlow(payload:$p){ id label } }'
};
const flowRow = f => ({ create: { id: f.id, ...f.header } });
const versionRow = f => ({ create: { dataFlowId: f.id, number: '1.0.0', description: `${f.id} 1.0.0 (sims/apps/mtconnect-cnc/fuuz)`, flow: { id: f.id, name: f.id, version: '1.0.0', type: f.header.dataFlowTypeId, nodes: f.nodes } } });
const recordVars = () => ({ d: pkg.devices.map(c => ({ create: c })), l: pkg.links.map(c => ({ create: c })), s: pkg.subscriptions.map(c => ({ create: c })) });
const edgeFlows = pkg.flows.filter(f => f.bindToGateway);

function plan() {
  log(`gateway ${pkg.gateway}; machines: ${pkg.machines.map(m => `${m.key} (${m.baseUrl})`).join(', ')}`);
  log(`devices (${pkg.devices.length}): ${pkg.devices.map(d => `${d.id} [${d.deviceDriverId}]`).join(', ')}`);
  log(`subscriptions (${pkg.subscriptions.length}): ${pkg.subscriptions.map(s => s.configuration.path).join(', ')} on ${pkg.subscriptions[0].deviceGatewayDeviceId}`);
  log(`flows: ${pkg.flows.map(f => `${f.id} (${f.header.dataFlowTypeId}${f.bindToGateway ? ', on the gateway' : ''}, ${f.nodes.length} nodes)`).join(', ')}`);
}

/* ── --emit: documents for the API Explorer ── */
if (EMIT) {
  fs.mkdirSync(EMIT, { recursive: true });
  const write = (name, doc, vars, note) => {
    fs.writeFileSync(path.join(EMIT, `${name}.graphql`), (note ? `# ${note}\n` : '') + doc + '\n');
    fs.writeFileSync(path.join(EMIT, `${name}.variables.json`), JSON.stringify(vars, null, 1) + '\n');
  };
  write('0-module', DOC.modules, { g: pkg.moduleGroups.map(create => ({ create })), m: pkg.modules.map(create => ({ create })) }, 'Run first if the tenant has no "'+pkg.modules[0].id+'" module yet (the flows live in it).');
  write('1-records', DOC.records, recordVars(), 'Run first. Check that every fullyQualifiedTopicName in the result is set; delete any subscription that comes back without one before the gateway syncs it.');
  write('2-flows', DOC.flows, { f: pkg.flows.map(flowRow), v: pkg.flows.map(versionRow) }, 'Creates the flows and their 1.0.0 versions. Copy each returned createDataFlowVersion id into 3-deploy.');
  write('3-deploy', DOC.deploy, { p: pkg.flows.map(f => ({ dataFlowVersionId: `<version id of ${f.id} from step 2>`, forceStopPreviousVersions: true })) }, 'Replace the placeholders with the version ids from step 2.');
  write('4-bind', DOC.bind, { p: edgeFlows.map(f => ({ create: { id: `${pkg.gateway}.${f.id}`, deviceGatewayId: pkg.gateway, dataFlowId: f.id } })) }, 'Binds the edge flows to the gateway; the gateway picks them up on its next sync.');
  const pd = packageDefinition();
  write('5-package', PACKAGE_DOC, packageVars(pd), 'Optional: the Package Builder definition. Open it in Fuuz (Package Builder), lint, export the .fuuz archive, publish.');
  log(`wrote 6 documents (+ variables) to ${EMIT}. Paste 0-4 into the API Explorer in order (5 is the optional package definition); see README.md.`);
  process.exit(0);
}

/* ── tenant ── */
function tenant() {
  let url = process.env.FUUZ_API_URL, key = process.env.FUUZ_API_KEY;
  const envFile = path.join(REPO, 'docker', '.env');
  if ((!url || !key) && fs.existsSync(envFile)) {
    for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
      const m = /^\s*(FUUZ_API_URL|FUUZ_API_KEY)\s*=\s*(.*?)\s*$/.exec(line);
      if (m && m[1] === 'FUUZ_API_URL' && !url) { url = m[2].replace(/^["']|["']$/g, ''); }
      if (m && m[1] === 'FUUZ_API_KEY' && !key) { key = m[2].replace(/^["']|["']$/g, ''); }
    }
  }
  return url && key ? { base: url.replace(/\/$/, ''), auth: 'Bearer ' + key.replace(/^Bearer\s+/i, '') } : null;
}
const T = tenant();
async function gql(query, variables = {}) {
  const r = await fetch(T.base + '/application', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: T.auth }, body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(60000) });
  const text = await r.text();
  let j; try { j = JSON.parse(text); } catch { throw new Error('HTTP ' + r.status + ' ' + text.slice(0, 200)); }
  if (j.errors) { throw new Error(JSON.stringify(j.errors).slice(0, 600)); }
  return j.data;
}
const del = (M, ids) => (ids.length ? gql(`mutation($p:[${M}DeletePayloadInput!]!){ delete${M}(payload:$p){ id } }`, { p: ids.map(id => ({ where: { id } })) }) : null);

async function main() {
  plan();
  if (!APPLY && !TEARDOWN) { log('\n[DRY RUN] nothing written. --apply to install (needs FUUZ_API_URL + FUUZ_API_KEY), or --emit <dir> for the API Explorer route.'); return; }
  if (!T) { log('\nno tenant credentials: set FUUZ_API_URL + FUUZ_API_KEY (environment or docker/.env), or use --emit <dir>.'); process.exit(2); }

  const ids = { d: pkg.devices.map(d => d.id), l: pkg.links.map(l => l.id), s: pkg.subscriptions.map(s => s.id), t: LEGACY.topics, f: TEARDOWN ? [...pkg.flows.map(f => f.id), ...LEGACY.flows] : pkg.flows.map(f => f.id), m: pkg.modules.map(x => x.id), g: pkg.moduleGroups.map(x => x.id) };
  const ex = await gql(`query($d:[ID!],$l:[ID!],$s:[ID!],$t:[ID!],$f:[ID!],$m:[ID!],$g:[ID!]){
    module(where:{id:{_in:$m}}, first:10){ edges{ node{ id } } }
    moduleGroup(where:{id:{_in:$g}}, first:10){ edges{ node{ id } } }
    device(where:{id:{_in:$d}}, first:100){ edges{ node{ id } } }
    deviceGatewayDevice(where:{id:{_in:$l}}, first:100){ edges{ node{ id } } }
    deviceSubscription(where:{id:{_in:$s}}, first:100){ edges{ node{ id fullyQualifiedTopicName } } }
    topic(where:{id:{_in:$t}}, first:10){ edges{ node{ id } } }
    dataFlow(where:{id:{_in:$f}}, first:10){ edges{ node{ id currentDeploymentId } } }
    deviceGatewayDataFlow(where:{dataFlowId:{_in:$f}}, first:10){ edges{ node{ id dataFlowId } } } }`, ids);
  const have = k => new Set(ex[k].edges.map(e => e.node.id));
  const H = { d: have('device'), l: have('deviceGatewayDevice'), s: have('deviceSubscription'), t: have('topic'), f: have('dataFlow'), m: have('module'), g: have('moduleGroup') };
  const bound = new Set(ex.deviceGatewayDataFlow.edges.map(e => e.node.dataFlowId));

  if (TEARDOWN) {
    log(`\nteardown: ${bound.size} gateway bindings, ${H.f.size} flows, ${H.t.size} legacy topic, ${H.s.size} subscriptions, ${H.l.size} links, ${H.d.size} devices, ${H.m.size} module, ${H.g.size} module group`);
    if (!APPLY) { log('[DRY RUN] add --apply to remove them.'); return; }
    if (PACKAGE) { const pd = packageDefinition(); try { await del('PackageDefinitionSelection', pd.selections.map(x => x.id)); await del('PackageDefinitionVersion', [pd.version.id]); await del('PackageDefinition', [pd.definition.id]); log('removed the package definition'); } catch (e) { log('package definition: ' + e.message.slice(0, 160)); } }
    await del('DeviceGatewayDataFlow', ex.deviceGatewayDataFlow.edges.map(e => e.node.id));
    for (const id of H.f) { try { await gql('mutation($p:[DataFlowUpdatePayloadInput!]!){ updateDataFlow(payload:$p){ id } }', { p: [{ where: { id }, update: { active: false } }] }); await del('DataFlow', [id]); } catch (e) { log(`flow ${id}: ${e.message.slice(0, 160)} (left inactive; delete it in the UI)`); } }
    await del('Topic', [...H.t]);
    await del('DeviceSubscription', [...H.s]);
    await del('DeviceGatewayDevice', [...H.l]);
    await del('Device', [...H.d]);
    try { await del('Module', [...H.m]); await del('ModuleGroup', [...H.g]); } catch (e) { log('module: ' + e.message.slice(0, 160) + ' (something else still uses it)'); }
    log('teardown done.');
    return;
  }

  /* 1. records */
  const nullTopic = ex.deviceSubscription.edges.filter(e => !e.node.fullyQualifiedTopicName).map(e => e.node.id);
  if (nullTopic.length) { await del('DeviceSubscription', nullTopic); nullTopic.forEach(id => H.s.delete(id)); log('deleted null-topic subscriptions:', nullTopic.join(', ')); }
  const rv = recordVars();
  rv.d = rv.d.filter(r => !H.d.has(r.create.id)); rv.l = rv.l.filter(r => !H.l.has(r.create.id)); rv.s = rv.s.filter(r => !H.s.has(r.create.id));
  if (rv.d.length + rv.l.length + rv.s.length) {
    const out = await gql(DOC.records, rv);
    const bad = out.createDeviceSubscription.filter(o => !o.fullyQualifiedTopicName).map(o => o.id);
    if (bad.length) { await del('DeviceSubscription', bad); log(`STOP: subscription(s) without a topic were deleted at once: ${bad.join(', ')}`); process.exit(3); }
    log(`created ${out.createDevice.length} devices, ${out.createDeviceGatewayDevice.length} links, ${out.createDeviceSubscription.length} subscriptions (all with topics)`);
  } else { log('records: all present'); }

  /* 2. the flows' module (and its group), owned by this package */
  const ng = pkg.moduleGroups.filter(x => !H.g.has(x.id)), nm = pkg.modules.filter(x => !H.m.has(x.id));
  if (ng.length + nm.length) { await gql(DOC.modules, { g: ng.map(create => ({ create })), m: nm.map(create => ({ create })) }); log(`created module ${nm.map(x => x.id).join(', ') || '-'} (group ${ng.map(x => x.id).join(', ') || '-'})`); }

  /* 3. flows (create + version), deploy, bind */
  const newFlows = pkg.flows.filter(f => !H.f.has(f.id));
  if (newFlows.length) {
    const out = await gql(DOC.flows, { f: newFlows.map(flowRow), v: newFlows.map(versionRow) });
    log(`created flows ${out.createDataFlow.map(x => x.id).join(', ')}`);
    await gql(DOC.deploy, { p: out.createDataFlowVersion.map(v => ({ dataFlowVersionId: v.id, forceStopPreviousVersions: true })) });
    log('deployed', out.createDataFlowVersion.map(v => `${v.dataFlowId} ${v.number}`).join(', '));
  } else { log('flows: all present (edit them in the designer, or tear down and re-install to pick up a rebuilt package)'); }
  const toBind = edgeFlows.filter(f => !bound.has(f.id));
  if (toBind.length) { await gql(DOC.bind, { p: toBind.map(f => ({ create: { id: `${pkg.gateway}.${f.id}`, deviceGatewayId: pkg.gateway, dataFlowId: f.id } })) }); log(`bound to ${pkg.gateway}: ${toBind.map(f => f.id).join(', ')}`); }
  if (PACKAGE) {
    const pd = packageDefinition();
    const have = await gql('query($i:[ID!]){ packageDefinitionVersion(where:{id:{_in:$i}}){ edges{ node{ id readOnly } } } }', { i: [pd.version.id] });
    if (have.packageDefinitionVersion.edges.length) { log(`package ${pd.version.id} already exists (bump package.version in machines.json for a new one)`); }
    else { await gql(PACKAGE_DOC, packageVars(pd)); log(`created package definition ${pd.definition.id} ${pd.version.version}: open it in Package Builder to lint and export`); }
  }
  log('\ndone. The gateway picks the edge flows up on its next sync; data starts on the next minute.');
}

main().catch(e => { console.error('ERROR', e.message); process.exit(1); });
