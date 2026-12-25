#!/usr/bin/env node
/*
 * refresh-packages.mjs: write a change to the packages' shared records, or to the flows an app builds itself, into the
 * .fuuz files, offline.
 *
 *   node fuuz/refresh-packages.mjs [--dry-run] [--bump patch|minor|<x.y.z>] [--note <text>] [<app id> ...]      (no app id: every app)
 *
 * In each apps/<id>/<package>@<version>.fuuz it brings these up to date, and nothing else:
 *   - the shared access records (role with its menu, policy, policy group and their joins) from dashboards/access.mjs;
 *   - the <package id>Subscriptions flow from subscriptions-via-flow.mjs, for the subscriptions the package lists;
 *   - the shared dashboard flow (simsDeviceDashboard) from dashboards/build.mjs, and the machine's subtitle on the Native
 *     tab from dashboards/devices.mjs;
 *   - the AMR package's own data models, mission flows and screen from dashboards/ (amr-package.mjs);
 *   - the transform nodes of the flows the historian, SAP, MTConnect, i3X and AI data center apps build (BUILT below);
 *     a changed flow gets a new version.
 * A package that changes gets a new version (patch by default) everywhere it is written: file name, definition,
 * manifest, install/sim.json, packages.json, and the config an app builds its own package from. --note goes in front of
 * the version notes. A package that is up to date is left alone, so a second run does nothing.
 * --dry-run prints what would change, record by record, and writes nothing.
 */
import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appPackages } from '../install/fuuz-packages.mjs';
import { createHash } from 'node:crypto';
import { records } from './dashboards/access.mjs';
import { DEVICES } from './dashboards/devices.mjs';
import { flow as dashboardFlow, FLOW_ID } from './dashboards/build.mjs';
import { untar, tar, subscriptionFlow, bumpVersion } from './subscriptions-via-flow.mjs';
import { AMR_PACKAGE, amrData, amrSelections, amrSubscriptions } from './dashboards/amr-package.mjs';
import * as aidc from '../apps/ai-datacenter/fuuz/build.mjs';
import * as i3x from '../apps/i3x-packaging/fuuz/build.mjs';
import * as mtconnect from '../apps/mtconnect-cnc/fuuz/build.mjs';
import * as ecc from '../apps/sap-ecc/fuuz/build.mjs';
import * as s4 from '../apps/sap-s4hana/fuuz/build.mjs';
import * as historian from './historian/build.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/* where an app that builds its own package keeps the package's version and notes */
const OWN = { historian: 'historian/config.json', 'zpl-printer': 'labels/config.json' };
export const configsOf = (id, dir) => [path.join(dir, 'fuuz', 'config.json'), path.join(dir, 'fuuz', 'machines.json'), ...(OWN[id] ? [path.join(HERE, OWN[id])] : [])].filter(f => fs.existsSync(f));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const DASHBOARD = JSON.parse(JSON.stringify(dashboardFlow().nodes));
/* flow id -> { transform node id: its transform } */
const BUILT = new Map([aidc, i3x, mtconnect, ecc, s4, historian].flatMap(m => m.build().flows)
  .map(f => [f.id, Object.fromEntries(f.nodes.filter(n => n.type === 'transform').map(n => [n.id, n.data.transform]))]));

/* the Native tab's line under the title starts with the device's subtitle; packages differ in what follows it */
function refreshSubtitle({ header, version: v }) {
  const d = DEVICES.find(x => x.screenId === header.id), native = v.design.components.find(c => c.tabTitle === 'Native')?.props.design, data = native?.sub?.props.data;
  if (!d || !data) { return; }
  const text = JSON.parse(data.__transform), end = text.indexOf(` · ${d.chips[0]}`), rest = end < 0 ? '' : text.slice(end);
  /* the oldest screens have a line of their own there: no subtitle in it, and no separate line (meta) under it */
  if (text === d.subtitle + rest || (!rest && !native.meta)) { return; }
  data.__transform = JSON.stringify(d.subtitle + rest);
  v.number = bumpVersion(v.number, 'minor');
  v.id = 'c' + createHash('sha1').update(JSON.stringify([v.number, v.design])).digest('hex').slice(0, 24);
}

/* the subscriptions a package's flow creates */
export function subscriptionsOf(flow) {
  const t = flow.version.flow.nodes.find(n => n.id === 'want').data.transform;
  return JSON.parse(t.slice(t.indexOf('[$filter(') + 9, t.lastIndexOf(', function($s)')));
}

/* package-data.json with the shared records and the subscription flow up to date (a copy) */
export function refresh(data, definition) {
  const out = structuredClone(data);
  const r = records();
  const shared = { Role: r.role, AccessControlPolicy: r.policy, AccessControlPolicyGroup: r.group, AccessControlPolicyGroupAccessControlPolicy: r.groupPolicy, RoleAccessControlPolicyGroup: r.roleGroup };
  for (const { modelName, payload } of out.data) {
    const row = shared[modelName] && payload.find(x => x.id === shared[modelName].id);
    if (row) { Object.assign(row, shared[modelName]); }
  }
  const id = definition.packageDefinitionVersion.packageDefinitionId, amr = id === AMR_PACKAGE;
  if (amr) { amrData(out); }
  const flowId = id + 'Subscriptions';
  const i = out.dataFlows.findIndex(f => f.header.id === flowId);
  if (i >= 0) {
    const old = out.dataFlows[i], listed = subscriptionsOf(old), subscriptions = amr ? amrSubscriptions(listed) : listed;
    out.dataFlows[i] = subscriptionFlow({ flowId, moduleId: old.header.moduleId, packageName: definition.packageDefinition.name, subscriptions,
      after: same(listed, subscriptions) ? old.version.number : bumpVersion(old.version.number, 'minor') });
  }
  const page = out.dataFlows.find(f => f.header.id === FLOW_ID)?.version;
  if (page && !same(page.flow.nodes, DASHBOARD)) {
    page.flow.nodes = DASHBOARD;
    page.number = page.flow.version = bumpVersion(page.number, 'minor');
    page.id = page.flow.id = `${FLOW_ID}_v${page.number.replace(/\./g, '_')}`;
  }
  out.screens.forEach(refreshSubtitle);
  for (const { header, version: v } of out.dataFlows.filter(f => BUILT.has(f.header.id))) {
    const built = BUILT.get(header.id), stale = v.flow.nodes.filter(n => n.id in built && n.data.transform !== built[n.id]);
    if (!stale.length) { continue; }
    for (const n of stale) { n.data.transform = built[n.id]; }
    const number = bumpVersion(v.number, 'patch');
    v.description = v.description.replace(v.number, number);
    v.number = v.flow.version = number;
    v.id = v.flow.id = `${header.id}_v${number.replace(/\./g, '_')}`;
  }
  return out;
}

export function setVersion(definition, manifest, version) {
  const v = definition.packageDefinitionVersion, from = v.id;
  v.id = `${v.packageDefinitionId}_pdv_${version.replace(/\./g, '_')}`;
  v.version = manifest.version = version;
  for (const s of definition.packageDefinitionSelections) {
    if (s.id.startsWith(from + '_')) { s.id = v.id + s.id.slice(from.length); }
    s.packageDefinitionVersionId = v.id;
  }
}

/* what differs between two JSON values, one line each; list items are matched by id, not by place */
export function diff(a, b, at = '') {
  if (same(a, b)) { return []; }
  const short = x => { const s = JSON.stringify(x) ?? 'nothing'; return s.length > 160 ? s.slice(0, 157) + '...' : s; };
  const keyed = l => new Map(l.map((x, i) => [String(typeof x === 'object' && x ? x.modelName || x.header?.id || x.id || x.link || i : x), x]));
  const lists = Array.isArray(a) && Array.isArray(b);
  if (!lists && !(a && b && typeof a === 'object' && typeof b === 'object')) { return [`${at}: ${short(a)} -> ${short(b)}`]; }
  const [x, y] = lists ? [keyed(a), keyed(b)] : [new Map(Object.entries(a)), new Map(Object.entries(b))];
  const out = [];
  for (const [k, v] of x) { if (y.has(k)) { out.push(...diff(v, y.get(k), `${at}/${k}`)); } else { out.push(`${at}: - ${lists ? short(v) : k}`); } }
  for (const [k, v] of y) { if (!x.has(k)) { out.push(`${at}: + ${lists ? short(v) : k + ' ' + short(v)}`); } }
  return out.length ? out : [`${at}: order`];
}

function edit(file, pairs) {
  let s = fs.readFileSync(file, 'utf8');
  for (const [re, to] of pairs) {
    if (!re.test(s)) { throw new Error(`${file}: no ${re}`); }
    s = s.replace(re, to);
  }
  fs.writeFileSync(file, s);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const argv = process.argv.slice(2);
  const opt = f => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : null);
  const dry = argv.includes('--dry-run'), bump = opt('--bump') || 'patch', note = opt('--note');
  const ids = argv.filter((a, i) => !a.startsWith('--') && !['--bump', '--note'].includes(argv[i - 1]));
  const all = appPackages();
  const unknown = ids.filter(id => !all.some(p => p.id === id));
  if (unknown.length) { console.error(`no Fuuz package in apps/${unknown.join(', apps/')}`); process.exit(2); }
  for (const p of all.filter(x => !ids.length || ids.includes(x.id))) {
    const entries = untar(zlib.gunzipSync(fs.readFileSync(p.file)));
    const [definition, manifest, data] = ['definition.json', 'manifest.json', 'package-data.json'].map(n => JSON.parse(entries.find(e => e.name === n).data.toString('utf8')));
    const next = refresh(data, definition);
    const changes = diff(data, next);
    if (!changes.length) { console.log(`${p.id}: ${p.name} is up to date`); continue; }
    const version = bumpVersion(p.version, bump);
    const before = structuredClone({ definition, manifest });
    setVersion(definition, manifest, version);
    if (definition.packageDefinitionVersion.packageDefinitionId === AMR_PACKAGE) { amrSelections(definition, next); }
    console.log(`${p.id}: ${p.package} ${p.version} -> ${version}`);
    if (dry) { for (const c of [...changes, ...diff(before, { definition, manifest })]) { console.log('  ' + c); } continue; }

    for (const [n, obj] of [['definition.json', definition], ['manifest.json', manifest], ['package-data.json', next]]) { entries.find(e => e.name === n).data = Buffer.from(JSON.stringify(obj, null, 2), 'utf8'); }
    const app = path.dirname(p.file), file = path.join(app, `${p.package}@${version}.fuuz`);
    fs.writeFileSync(file, zlib.gzipSync(tar(entries)));
    if (file !== p.file) { fs.rmSync(p.file); }
    const line = note ? JSON.stringify(`${version}: ${note} `).slice(1, -1) : '';
    const versions = [[/("version": ")[^"]*/, (m, k) => k + version], ...(line ? [[/("versionNotes": ")/, (m, k) => k + line]] : [])];
    edit(path.join(app, 'install', 'sim.json'), [[/("packageVersion": ")[^"]*/, (m, k) => k + version]]);
    for (const f of configsOf(p.id, app)) { edit(f, versions); }
    const list = path.join(HERE, 'packages.json'), cfg = JSON.parse(fs.readFileSync(list, 'utf8'));
    const entry = cfg.packages.find(x => x.id === definition.packageDefinitionVersion.packageDefinitionId);
    if (entry) {
      entry.version = version;
      if (note) { entry.versionNotes = `${version}: ${note} ${entry.versionNotes || ''}`.trim(); }
      fs.writeFileSync(list, JSON.stringify(cfg, null, 2) + '\n');
    }
  }
}
