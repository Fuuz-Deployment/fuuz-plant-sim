#!/usr/bin/env node
/*
 * subscriptions-via-flow.mjs: rewrite exported simulator packages (.fuuz) so they install into an application that
 * already has subscriptions of the same type.
 *
 *   node subscriptions-via-flow.mjs --out <dir> [--bump patch|minor|<x.y.z>] [--note <text>] <file.fuuz> [...]
 *
 * Why. Fuuz's package installer checks every field of DeviceSubscriptionWhereUniqueInput before it creates a
 * subscription, and that input lists deviceSubscriptionTypeId (nodeValues, tagValues, modbusValues, ...) next to id,
 * name and fullyQualifiedTopicName. So once one package has installed OPC UA subscriptions, every other package with
 * OPC UA subscriptions fails: "Cannot create DeviceSubscription data: <n> documents have conflicting unique fields",
 * n being how many of that type the application already has. Our ids, names and topics are unique (checked across
 * every simulator package, apps/<id>/*.fuuz); the type can't be, and it is required. Creating the same records through the
 * API works, so the packages do that themselves.
 *
 * What it does to each package:
 *   - drops the DeviceSubscription records and their selection;
 *   - adds a Document flow, <package id>Subscriptions, in the package's module. It fires on a Create or Update of one
 *     of the package's DeviceGatewayDevice links, creates whichever of the package's subscriptions don't exist yet
 *     (same ids and fields as before) and puts the package's configuration back on those that have another one, so
 *     a new version of the package that reads another address reaches the subscriptions already there. The installer creates the link, and the paired gateway updates the link's
 *     status every time it reports on the device, so the subscriptions appear on install or at the gateway's next
 *     status report (about a minute), and come back by themselves if someone deletes them;
 *   - bumps the version (patch by default), in the file name too.
 *
 * Subscriptions an older version installed keep their id and topic. They are no longer
 * package records, so uninstalling the package leaves them (delete them first, or the link can't be removed).
 *
 * Writes <out>/<name>@<new version>.fuuz. Reads and writes the tar itself, like retarget-gateway.mjs.
 */
import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';
import crypto from 'node:crypto';

export function untar(buf) {
  const files = [];
  for (let off = 0; off + 512 <= buf.length;) {
    const h = buf.subarray(off, off + 512);
    if (h.every(b => b === 0)) { break; }
    const str = (a, b) => h.subarray(a, b).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(str(124, 136).trim() || '0', 8);
    const type = String.fromCharCode(h[156] || 48);
    const name = [str(345, 500), str(0, 100)].filter(Boolean).join('/').replace(/^\.\//, '');
    if (type === '0' || type === '\0') { files.push({ name, data: buf.subarray(off + 512, off + 512 + size) }); }
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

export function tar(files) {
  const parts = [];
  for (const { name, data } of files) {
    const h = Buffer.alloc(512);
    const put = (s, a, len) => h.write(s, a, len, 'utf8');
    const oct = (n, len) => n.toString(8).padStart(len - 1, '0') + '\0';
    put(name, 0, 100); put(oct(0o600, 8), 100, 8); put(oct(0, 8), 108, 8); put(oct(0, 8), 116, 8);
    put(oct(data.length, 12), 124, 12); put(oct(Math.floor(Date.now() / 1000), 12), 136, 12);
    h.fill(0x20, 148, 156); h[156] = 0x30; put('ustar\0', 257, 6); put('00', 263, 2);
    let sum = 0; for (const b of h) { sum += b; }
    put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
    parts.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

const SUB_FIELDS = ['id', 'name', 'description', 'configuration', 'deviceGatewayDeviceId', 'deviceSubscriptionTypeId', 'updateFrequencySeconds', 'publishLocalOnly'];
const LOG = { executionMetrics: false, executionStarted: false, executionSucceeded: false, executionFailed: true, enableTraceLogging: false };
const node = (id, name, type, data, note) => ({ id, name, type, ...(note ? { note } : {}), logging: LOG, data });

/* The Document flow that creates and updates a package's subscriptions. A subscription is updated only when a
   configuration field the package sets differs (a field Fuuz or the gateway added is left alone), so the flow is quiet on
   the gateway's status reports. Its version id is a hash of the flow, so a rebuild with
   the same content keeps the id (the installer refuses a known version id with other content). */
export function subscriptionFlow({ flowId, moduleId, packageName, subscriptions, after = '0' }) {
  /* a package whose own subscriptions changed since is ahead of this flow's version */
  const number = [after, '1.1.0'].sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))[1];
  const rows = subscriptions.map(s => Object.fromEntries(SUB_FIELDS.filter(k => k in s).map(k => [k, s[k]])));
  const links = [...new Set(rows.map(r => r.deviceGatewayDeviceId))].sort();
  const nodes = [
    node('link', 'Gateway Link Created or Updated', 'dataChanges', { api: 'Application', type: 'DeviceGatewayDevice', operations: ['Create', 'Update'], nextNodes: ['mine'] },
      'The installer creates the link; the paired gateway updates its status each time it reports on the device.'),
    node('mine', "One of This Package's Links?", 'when', { transform: `value.after.id in ${JSON.stringify(links)}`, nextNodes: ['want'] }),
    node('want', 'Subscriptions for This Link', 'setContext', {
      transform: `{ "want": [$filter(${JSON.stringify(rows)}, function($s){ $s.deviceGatewayDeviceId = $$.value.after.id })] }`, nextNodes: ['have'] }),
    node('have', 'Existing Subscriptions', 'query', { api: 'Application',
      query: 'query($ids: [String!]) { deviceSubscription(where: { id: { _in: $ids } }, first: 1000) { edges { node { id configuration } } } }',
      variablesTransform: '{ "ids": [$state.context.want.id] }', nextNodes: ['todo'] }),
    node('todo', 'Missing and Changed Ones', 'transform', {
      transform: '( $have := [deviceSubscription.edges.node]; '
        + '$is := function($s){ $filter($have, function($h){ $h.id = $s.id }) }; '
        + '$differs := function($s){ ( $now := $is($s).configuration; $count($filter($keys($s.configuration), function($k){ $not($lookup($now, $k) = $lookup($s.configuration, $k)) })) > 0 ) }; '
        + '{ "create": [$filter($state.context.want, function($s){ $not($exists($is($s))) }).{ "create": $ }], '
        + '"update": [$filter($state.context.want, function($s){ $exists($is($s)) and $differs($s) }).{ "where": { "id": id }, "update": { "configuration": configuration } }] } )',
      nextNodes: ['any', 'changed'] }),
    node('any', 'Anything to Create?', 'when', { transform: '$count(create) > 0', nextNodes: ['make'] }),
    node('changed', 'Anything to Update?', 'when', { transform: '$count(update) > 0', nextNodes: ['fix'] }),
    node('make', 'Create Subscriptions', 'mutate', { api: 'Application',
      mutation: 'mutation($p: [DeviceSubscriptionCreatePayloadInput!]!) { createDeviceSubscription(payload: $p) { id fullyQualifiedTopicName } }',
      variablesTransform: '{ "p": [create] }', nextNodes: [] }),
    node('fix', 'Update Subscriptions', 'mutate', { api: 'Application',
      mutation: 'mutation($p: [DeviceSubscriptionUpdatePayloadInput!]!) { updateDeviceSubscription(payload: $p) { id } }',
      variablesTransform: '{ "p": [update] }', nextNodes: [] })
  ];
  const flow = { name: flowId, version: number, type: 'Document', nodes };
  const vid = 'c' + crypto.createHash('sha1').update(JSON.stringify(flow)).digest('hex').slice(0, 24);
  const description = `Creates the ${packageName} package's ${rows.length} device subscription${rows.length === 1 ? '' : 's'}, and puts back the package's configuration on changed ones, when one of its gateway links is created or updated (the package installer can't create subscriptions whose type another package already uses).`;
  return {
    header: { id: flowId, name: flowId, description, active: true, substitutesDataFlowId: null, dataFlowTypeId: 'Document', logLevelId: 'Info',
      mcpToolConfiguration: null, moduleId, _customFields: { _externalId: null } },
    version: { id: vid, number, description, dataFlowId: flowId, flow: { id: vid, ...flow }, diagram: null }
  };
}

export function bumpVersion(v, how) {
  if (/^\d+\.\d+\.\d+$/.test(how)) { return how; }
  const [a, b, c] = v.split('.').map(Number);
  return how === 'minor' ? `${a}.${b + 1}.0` : `${a}.${b}.${c + 1}`;
}

/* entries of a .fuuz -> the same package without DeviceSubscription records, with the flow, at the new version */
export function rewrite(entries, { bump = 'patch', note = null } = {}) {
  const get = n => { const f = entries.find(x => x.name === n); if (!f) { throw new Error(`no ${n}, not a .fuuz package`); } return f; };
  const def = JSON.parse(get('definition.json').data.toString('utf8'));
  const data = JSON.parse(get('package-data.json').data.toString('utf8'));
  const man = JSON.parse(get('manifest.json').data.toString('utf8'));
  const subsEntry = data.data.find(e => e.modelName === 'DeviceSubscription');
  if (!subsEntry || !subsEntry.payload.length) { return null; }
  const pid = def.packageDefinitionVersion.packageDefinitionId;
  const oldVid = def.packageDefinitionVersion.id;
  const from = def.packageDefinitionVersion.version;
  const version = bumpVersion(def.packageDefinitionVersion.version, bump);
  const newVid = `${pid}_pdv_${version.replace(/\./g, '_')}`;
  const moduleSel = def.packageDefinitionSelections.find(s => s.modelName === 'Module');
  const moduleId = (moduleSel?.selected || []).map(x => x.id).find(id => id === pid) || (moduleSel?.selected || []).map(x => x.id).find(id => id !== 'simsShared');
  if (!moduleId) { throw new Error(`${def.packageDefinition.name}: no module of its own for the flow`); }
  const flowId = `${pid}Subscriptions`;
  const flow = subscriptionFlow({ flowId, moduleId, packageName: def.packageDefinition.name, subscriptions: subsEntry.payload });

  data.data = data.data.filter(e => e !== subsEntry);
  data.dataFlows = [...data.dataFlows.filter(f => f.header.id !== flowId), flow];

  /* selections: drop DeviceSubscription and re-chain insertBefore over the gap; add the flow to DataFlow (or a
     DataFlow selection after Module when the package had no flows) */
  let sels = def.packageDefinitionSelections;
  const dropped = sels.find(s => s.modelName === 'DeviceSubscription');
  sels = sels.filter(s => s !== dropped);
  const after = dropped?.metadata?.insertBefore;
  for (const s of sels) {
    if ((s.metadata?.insertBefore || []).some(x => x.modelName === 'DeviceSubscription')) {
      if (after) { s.metadata.insertBefore = after; } else { delete s.metadata.insertBefore; }
    }
  }
  let flowSel = sels.find(s => s.modelName === 'DataFlow');
  if (!flowSel) {
    flowSel = { ...JSON.parse(JSON.stringify(moduleSel)), modelName: 'DataFlow', selected: [],
      fields: ['id', 'name', 'description', 'active', 'substitutesDataFlowId', 'dataFlowTypeId', 'logLevelId', 'moduleId', '_customFields._externalId'].map(name => ({ name })) };
    flowSel.metadata = { ...flowSel.metadata, insertBefore: moduleSel.metadata?.insertBefore };
    moduleSel.metadata = { ...moduleSel.metadata, insertBefore: [{ modelName: 'DataFlow' }] };
    sels.splice(sels.indexOf(moduleSel) + 1, 0, flowSel);
  }
  if (!flowSel.selected.some(x => x.id === flowId)) { flowSel.selected.push({ id: flowId, label: flowId }); }
  for (const s of sels) {
    s.id = s.id.startsWith(oldVid) ? newVid + s.id.slice(oldVid.length) : `${newVid}_${s.modelName}`;
    s.packageDefinitionVersionId = newVid;
  }
  def.packageDefinitionSelections = sels;
  def.packageDefinitionVersion = { ...def.packageDefinitionVersion, id: newVid, version };
  if (note && typeof def.packageDefinitionVersion.description === 'string') { def.packageDefinitionVersion.description = `${note} ${def.packageDefinitionVersion.description}`; }
  man.version = version;

  const put = (n, obj) => { get(n).data = Buffer.from(JSON.stringify(obj, null, 2), 'utf8'); };
  put('definition.json', def); put('package-data.json', data); put('manifest.json', man);
  return { name: def.packageDefinition.name, from, version, flowId, count: subsEntry.payload.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  const argv = process.argv.slice(2);
  const opt = f => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : null);
  const out = opt('--out');
  const bump = opt('--bump') || 'patch';
  const note = opt('--note');
  const files = argv.filter((a, i) => !a.startsWith('--') && !['--out', '--bump', '--note'].includes(argv[i - 1]));
  if (!out || files.length === 0) { console.error('usage: node subscriptions-via-flow.mjs --out <dir> [--bump patch|minor|x.y.z] <file.fuuz> [...]'); process.exit(2); }
  fs.mkdirSync(out, { recursive: true });
  for (const file of files) {
    const entries = untar(zlib.gunzipSync(fs.readFileSync(file)));
    const r = rewrite(entries, { bump, note });
    if (!r) { console.log(`${path.basename(file)}: no subscriptions, skipped`); continue; }
    const dest = path.resolve(out, `${r.name}@${r.version}.fuuz`);
    fs.writeFileSync(dest, zlib.gzipSync(tar(entries)));
    console.log(`${path.basename(file)} -> ${path.basename(dest)}: ${r.count} subscriptions now created by flow ${r.flowId}`);
  }
}
