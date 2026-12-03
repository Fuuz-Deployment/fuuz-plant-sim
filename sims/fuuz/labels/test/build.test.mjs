/* build.mjs and package.mjs: deterministic output, the flow sandbox rules, the screen files */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { build, screenFiles, CUSTOM_FIELDS } from '../build.mjs';
import { packageDefinition, setupVars, subscriptionVars } from '../package.mjs';
import { CORE } from '../src/flows.mjs';

const require = createRequire(import.meta.url);

test('build and package output are deterministic', () => {
  assert.equal(JSON.stringify(build()), JSON.stringify(build()));
  assert.equal(JSON.stringify(packageDefinition()), JSON.stringify(packageDefinition()));
});

test('flows: ids, types, every nextNodes target exists, Integration flows ship inactive', () => {
  const p = build();
  assert.deepEqual(p.flows.map(f => f.id).slice(0, 4), ['labelsPrint', 'labelsOnSignal', 'labelsSeed', 'labelsDesignApi']);
  for (const f of p.flows) {
    const ids = new Set(f.nodes.map(n => n.id));
    assert.equal(ids.size, f.nodes.length, `${f.id}: unique node ids`);
    for (const n of f.nodes) {
      const d = n.data || {};
      for (const k of ['nextNodes', 'onTrueNextNodes', 'onFalseNextNodes', 'tryNextNodes', 'catchNextNodes']) {
        for (const t of d[k] || []) { assert.ok(ids.has(t), `${f.id}.${n.id}.${k} -> ${t}`); }
      }
      for (const b of d.branches || []) { for (const t of b.nextNodes) { assert.ok(ids.has(t), `${f.id}.${n.id} branch ${b.name}`); } }
      if (n.type === 'executeFlow') { assert.ok(p.flows.some(x => x.id === d.flowId), `${f.id}.${n.id} calls ${d.flowId}`); }
    }
    assert.equal(f.header.moduleId, 'simsLabels');
    /* ids: the platform capitalises the letter after a digit; keep ids free of digits */
    assert.ok(!/\d/.test(f.id), f.id);
    if (f.header.dataFlowTypeId === 'Integration') { assert.equal(f.header.active, false); assert.equal(f.nodes[0].type, 'deviceSubscription'); }
  }
});

test('JavaScript nodes: no Map, Set, Date or $state.payload; they return their output', () => {
  for (const f of build().flows) {
    for (const n of f.nodes.filter(x => x.type === 'javascriptTransform')) {
      const body = n.data.transform.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      assert.ok(!/\bnew\s+(Map|Set|Date)\b|\bDate\.(now|parse)\b/.test(body), `${f.id}.${n.id}`);
      assert.ok(!/\$state\.payload/.test(body), `${f.id}.${n.id}`);
      assert.match(body, /\breturn\b/);
    }
  }
});

test('custom fields: the 13 DocumentDesign fields match what customFields(design) writes', () => {
  const p = build();
  assert.deepEqual(CUSTOM_FIELDS.map(c => c.apiFieldName).sort(), Object.keys(p.seeds[0].customFields).sort());
  for (const c of CUSTOM_FIELDS) {
    assert.equal(c.dataModelName, 'DocumentDesign');
    assert.ok(['text', 'decimal'].includes(c.dataModelCustomFieldTypeId));
    assert.equal(typeof c.groupLabel, 'string');
    assert.equal(c.deprecationReason, '');
  }
  assert.equal(setupVars(p).c.length, 13);
  assert.equal(subscriptionVars(p).s.length, 4, 'the Food Plant subscription already exists');
});

test('package: selections in dependency order, labels by name', () => {
  const d = packageDefinition();
  assert.deepEqual(d.selections.map(s => s.modelName), ['ModuleGroup', 'Module', 'DataFlow', 'Screen', 'Route']);
  assert.equal(d.selections.find(s => s.modelName === 'DataFlow').selected.length, 9);
  assert.equal(d.version.version, '0.1.0');
});

test('screen: sandbox component, deep MUI imports, the shared core and renderer, relative imports resolve', () => {
  const p = build();
  const s = p.screens[0];
  const comp = s.version.design.components[0];
  assert.equal(comp.type, 'sandbox');
  const files = comp.props.files;
  assert.deepEqual(Object.keys(files).sort(), ['/App.tsx', '/LabelPreview.tsx', '/api.ts', '/labelCore.js', '/package.json', '/zplRender.js']);
  assert.equal(p.routes[0].screenId, s.id);
  for (const [name, src] of Object.entries(files)) {
    for (const m of src.matchAll(/from '(\.\/[^']+)'/g)) {
      const target = m[1].slice(1);
      assert.ok(['', '.ts', '.tsx', '.js'].some(ext => files[target + ext] !== undefined), `${name} imports ${m[1]}`);
    }
  }
  assert.match(files['/labelCore.js'], /export default LABEL_CORE;\n$/);
  /* the screen's copy of the core is the flows' core */
  const screenCore = new Function(files['/labelCore.js'].replace(/export default LABEL_CORE;\n$/, '') + '\nreturn LABEL_CORE;')();
  assert.deepEqual(Object.keys(screenCore), Object.keys(CORE));
  assert.deepEqual(screenFiles(), files);
});

test('screen sources compile (esbuild, when installed in sims/node_modules)', async (t) => {
  let esbuild;
  try { esbuild = require('esbuild'); } catch { t.skip('esbuild not installed'); return; }
  const files = build().screens[0].version.design.components[0].props.files;
  for (const [name, src] of Object.entries(files)) {
    if (!/\.(tsx?|js)$/.test(name)) { continue; }
    await esbuild.transform(src, { loader: name.endsWith('.tsx') ? 'tsx' : name.endsWith('.ts') ? 'ts' : 'js', format: 'esm', jsx: 'automatic' });
  }
});
