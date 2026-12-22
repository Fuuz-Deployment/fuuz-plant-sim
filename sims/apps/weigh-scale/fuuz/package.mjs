#!/usr/bin/env node
/*
 * package.mjs: the weigh-scale Fuuz package as a .fuuz archive (a gzipped tar of manifest.json, definition.json and
 * package-data.json, the layout a Fuuz package export has), from build.mjs.
 *
 *   node package.mjs            writes ../Plant Sim Weigh Scale@<version>.fuuz (the one package of this app,
 *                               install/fuuz-packages.mjs), then lints it
 *   node package.mjs --check    builds it in memory and fails unless the committed .fuuz has the same content
 *                               (npm run check:builders runs this)
 *
 * The archive is reproducible: fixed file order, mtime and mode, so a rebuild with the same sources has the same bytes.
 * Lint: every flow a screen, button or node names is in the package, every device a flow calls is, the subscription
 * flow covers the ingest subscription, and the shared flows are there.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { build, readFuuz, cfg, SHARED_FLOWS, FLOW_WRITE, REST, INGEST_CLIENT } from './build.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = cfg.package;
export const FILE = path.join(HERE, '..', `${PKG.name}@${PKG.version}.fuuz`);
const MTIME = Date.UTC(2026, 11, 20) / 1000;

function tar(files) {
  const parts = [];
  for (const { name, data } of files) {
    const h = Buffer.alloc(512);
    const put = (s, a, len) => h.write(s, a, len, 'utf8');
    const oct = (n, len) => n.toString(8).padStart(len - 1, '0') + '\0';
    put(name, 0, 100); put(oct(0o644, 8), 100, 8); put(oct(0, 8), 108, 8); put(oct(0, 8), 116, 8);
    put(oct(data.length, 12), 124, 12); put(oct(MTIME, 12), 136, 12);
    h.fill(0x20, 148, 156); h[156] = 0x30; put('ustar\0', 257, 6); put('00', 263, 2);
    let sum = 0; for (const b of h) { sum += b; }
    put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
    parts.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

export function archive(p = build()) {
  const files = [['manifest.json', p.manifest], ['definition.json', p.definition], ['package-data.json', p.data]]
    .map(([name, obj]) => ({ name, data: Buffer.from(JSON.stringify(obj, null, 2), 'utf8') }));
  return zlib.gzipSync(tar(files), { level: 9 });
}

/* problems with a built package, as sentences */
export function lint(p) {
  const out = [];
  const flows = new Set(p.data.dataFlows.map(f => f.header.id));
  const devices = new Set(p.data.data.find(e => e.modelName === 'Device').payload.map(d => d.id));
  const text = JSON.stringify(p.data);
  for (const m of text.matchAll(/\$executeFlow\(\\"([A-Za-z0-9]+)\\"/g)) { if (!flows.has(m[1])) { out.push(`a transform runs flow ${m[1]}, which is not in the package`); } }
  for (const m of text.matchAll(/"flowId": "([A-Za-z0-9]+)"/g)) { if (!flows.has(m[1])) { out.push(`a node runs flow ${m[1]}, which is not in the package`); } }
  for (const m of text.matchAll(/\\"deviceId\\": \\"([A-Za-z0-9]+)\\"/g)) { if (!devices.has(m[1])) { out.push(`a transform calls device ${m[1]}, which is not in the package`); } }
  if (!text.includes(`\\"${INGEST_CLIENT}\\"`)) { out.push(`no flow posts through ${INGEST_CLIENT}`); }
  if (!flows.has(FLOW_WRITE)) { out.push('the write-back flow is missing'); }
  const subsFlow = p.data.dataFlows.find(f => f.header.dataFlowTypeId === 'Document');
  for (const s of p.subscriptions) { if (!subsFlow || !JSON.stringify(subsFlow).includes(s.id)) { out.push(`subscription ${s.id} is not created by the subscriptions flow`); } }
  const screen = p.data.screens[0];
  const tabs = screen.version.design.components.map(c => c.tabTitle);
  if (tabs.join('|') !== 'Native|Scale settings|Event Console') { out.push(`screen tabs are ${tabs.join(', ')}`); }
  const inline = new Set(screen.version.design.components.flatMap(c => (c.props.inlineWebFlows || []).map(f => f.flowDefinition.id)));
  for (const m of JSON.stringify(screen).matchAll(/"dataFlowId":"(inline_[A-Za-z0-9]+)"/g)) { if (!inline.has(m[1])) { out.push(`a button runs ${m[1]}, which the screen does not define`); } }
  for (const id of SHARED_FLOWS) { if (!flows.has(id)) { out.push(`shared flow ${id} is missing`); } }
  const sel = new Set(p.definition.packageDefinitionSelections.flatMap(s => s.selected.map(x => `${s.modelName}:${x.id}`)));
  for (const e of p.data.data) { for (const r of e.payload) { if (!sel.has(`${e.modelName}:${r.id}`)) { out.push(`${e.modelName} ${r.id} is not selected in definition.json`); } } }
  for (const f of p.data.dataFlows) { if (!sel.has(`DataFlow:${f.header.id}`)) { out.push(`flow ${f.header.id} is not selected`); } }
  if (!sel.has(`Screen:${screen.header.id}`)) { out.push('the screen is not selected'); }
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const p = build();
  const problems = lint(p);
  if (problems.length) { for (const x of problems) { console.error('lint: ' + x); } process.exit(1); }
  const rel = path.relative(process.cwd(), FILE);
  if (process.argv.includes('--check')) {
    if (!fs.existsSync(FILE)) { console.error(`${rel}: missing; run node apps/weigh-scale/fuuz/package.mjs`); process.exit(1); }
    const have = readFuuz(FILE);
    const same = ['manifest', 'definition', 'data'].every(k => JSON.stringify(have[k]) === JSON.stringify({ manifest: p.manifest, definition: p.definition, data: p.data }[k]));
    if (!same) { console.error(`${rel}: out of date with apps/weigh-scale/fuuz (run node apps/weigh-scale/fuuz/package.mjs and commit it)`); process.exit(1); }
    console.log(`${rel}: up to date, lint clean`);
  } else {
    fs.writeFileSync(FILE, archive(p));
    console.log(`${rel}: ${(fs.statSync(FILE).size / 1024).toFixed(0)} KB, ${p.data.dataFlows.length} flows, ${p.data.screens.length} screen, lint clean`);
  }
}
