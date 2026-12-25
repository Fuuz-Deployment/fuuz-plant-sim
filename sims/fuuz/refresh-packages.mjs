#!/usr/bin/env node
/*
 * refresh-packages.mjs: write a change to the packages' shared records, dashboards or flows into the .fuuz files, offline.
 *
 *   node fuuz/refresh-packages.mjs [--dry-run] [--bump patch|minor|<x.y.z>] [--note <text>] [<app id> ...]      (no app id: every app)
 *
 * In each apps/<id>/<package>@<version>.fuuz it brings these up to date, and nothing else:
 *   - the shared access records (roles with their menu, policies, policy groups and their joins) from dashboards/access.mjs;
 *   - the <package id>Subscriptions flow from subscriptions-via-flow.mjs, for the subscriptions the package lists;
 *   - every node, the description and the active switch of every other flow a builder here makes (BUILT below), but not
 *     the weigh scale's own (apps/weigh-scale/fuuz/package.mjs) nor the label printer's (labels/);
 *   - the dashboard screens from dashboards/build.mjs;
 *   - the AMR package's own data models, mission flows and policies from dashboards/ (amr-package.mjs).
 * A flow or screen that changes gets a new version. plantSimControlLogixNative, a copy of the ControlLogix dashboard's
 * Native tab, is left as it is.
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
import { flow as dashboardFlow, screen, FLOW_ID } from './dashboards/build.mjs';
import { SITE_FLOW, siteFlow } from './dashboards/bms-site.mjs';
import { liveFlow, seedFlow, names, SEED_FLOW } from './native/generic.mjs';
import * as logix from './native/logix.mjs';
import { handshakeFlow, keepAliveFlow, commandFlow } from './drivers/open-protocol/flows.mjs';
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
const plain = x => JSON.parse(JSON.stringify(x));
/* flow id -> { header, nodes } as its builder makes it */
const LOGIX = 'simsLogixL83e';   /* has a live flow of its own */
const BUILT = new Map([
  ...[aidc, i3x, mtconnect, ecc, s4, historian].flatMap(m => m.build().flows), handshakeFlow(), keepAliveFlow(), commandFlow(),
  { id: FLOW_ID, ...dashboardFlow() }, { id: SEED_FLOW, ...seedFlow(DEVICES) }, { id: SITE_FLOW, ...siteFlow() },
  { id: logix.FLOW_ID, ...logix.flow() }, { id: logix.READ_FLOW_ID, ...logix.readFlow() },
  ...DEVICES.filter(d => d.device !== LOGIX).map(d => ({ id: names(d).flow, ...liveFlow(d) }))
].map(f => [f.id, plain({ header: f.header ?? {}, nodes: f.nodes })]));
/* a node without logging settings runs with the defaults */
const NO_LOG = { executionStarted: false, executionSucceeded: false, executionFailed: true, enableTraceLogging: false };
const comparable = nodes => nodes.map(({ id, name, type, logging, data, note }) => ({ id, name, type, logging: logging ?? NO_LOG, data, note }));

function setNumber(v, id, number, content) {
  v.description = v.description?.replace(v.number, number);
  v.number = number;
  v.id = v.id.startsWith(id + '_v') ? `${id}_v${number.replace(/\./g, '_')}` : 'c' + createHash('sha1').update(JSON.stringify([id, number, content])).digest('hex').slice(0, 24);
}

/* the subscriptions a package's flow creates */
export function subscriptionsOf(flow) {
  const t = flow.version.flow.nodes.find(n => n.id === 'want').data.transform;
  return JSON.parse(t.slice(t.indexOf('[$filter(') + 9, t.lastIndexOf(', function($s)')));
}

/* package-data.json with the shared records and the subscription flow up to date (a copy) */
export function refresh(data, definition) {
  const out = structuredClone(data);
  if (out.data.some(e => e.modelName === 'Role')) {
    for (const [model, rows] of Object.entries(records().access)) {
      const { payload } = out.data.find(e => e.modelName === model);
      for (const row of rows) {
        const have = payload.find(x => x.id === row.id);
        if (have) { Object.assign(have, row); } else { payload.push({ ...row, ...(model === 'Role' ? { homeScreenId: null } : {}), _customFields: { _externalId: null } }); }
      }
    }
  }
  const id = definition.packageDefinitionVersion.packageDefinitionId, amr = id === AMR_PACKAGE;
  if (amr) { amrData(out); }
  const flowId = id + 'Subscriptions';
  const i = out.dataFlows.findIndex(f => f.header.id === flowId);
  if (i >= 0) {
    const old = out.dataFlows[i], listed = subscriptionsOf(old), subscriptions = amr ? amrSubscriptions(listed) : listed;
    const made = after => subscriptionFlow({ flowId, moduleId: old.header.moduleId, packageName: definition.packageDefinition.name, subscriptions, after });
    const now = made(old.version.number);
    out.dataFlows[i] = same(old.version.flow.nodes, now.version.flow.nodes) ? now : made(bumpVersion(old.version.number, 'minor'));
  }
  for (const { header, version: v } of out.dataFlows.filter(f => BUILT.has(f.header.id))) {
    const { header: { description = header.description, active = header.active }, nodes } = BUILT.get(header.id);
    Object.assign(header, { description, active });
    if (same(comparable(v.flow.nodes), comparable(nodes))) { continue; }
    v.flow.nodes = nodes;
    setNumber(v, header.id, bumpVersion(v.number, header.id === FLOW_ID ? 'minor' : 'patch'), nodes);
    Object.assign(v.flow, { id: v.id, version: v.number });
  }
  for (const { header, version: v } of out.screens) {
    const d = DEVICES.find(x => x.screenId === header.id), design = d && plain(screen(d));
    if (!d || same(v.design, design)) { continue; }
    v.design = design;
    setNumber(v, header.id, bumpVersion(v.number, 'minor'), design);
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

/* the package definition selects every access record the package carries */
export function selectAccess(definition, data) {
  for (const model of Object.keys(records().access)) {
    const selection = definition.packageDefinitionSelections.find(s => s.modelName === model), entry = data.data.find(e => e.modelName === model);
    if (selection && entry) { selection.selected = entry.payload.map(({ id, name }) => selection.selected.find(x => x.id === id) ?? { id, label: model === 'Role' ? name : id }); }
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
    selectAccess(definition, next);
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
