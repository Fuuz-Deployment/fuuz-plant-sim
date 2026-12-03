/* build.mjs and package.mjs: deterministic output, the flow sandbox rules, the screen files */
import test from 'node:test';
import assert from 'node:assert/strict';
import { build, screenPage, CUSTOM_FIELDS } from '../build.mjs';
import { packageDefinition, setupVars, subscriptionVars } from '../package.mjs';
import { CORE } from '../src/flows.mjs';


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
      if (n.type === 'dataMapping') { assert.ok(p.dataMappings.some(x => x.id === d.dataMappingId.id), `${f.id}.${n.id} runs data mapping ${d.dataMappingId.id}`); }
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
  assert.deepEqual(d.selections.map(s => s.modelName), ['ModuleGroup', 'Module', 'DataMapping', 'DataFlow', 'Screen', 'Route']);
  assert.equal(d.selections.find(s => s.modelName === 'DataFlow').selected.length, 14);
  assert.equal(d.selections.find(s => s.modelName === 'DataMapping').selected.length, 5);
  assert.equal(d.version.version, '0.2.0');
});

test('screen: canvas page over the screen bridge, with the flows\' core and the ZPL renderer', () => {
  const p = build();
  const s = p.screens[0];
  const comp = s.version.design.components[0];
  assert.equal(comp.type, 'canvas');
  assert.equal(p.routes[0].screenId, s.id);
  const d = comp.props.design, flow = comp.props.inlineWebFlows[0].flowDefinition;
  assert.equal(d.lblCallButton.props.dataFlowId, flow.id);
  assert.equal(flow.nodes.find(n => n.type === 'executeFlow').data.flowId, 'labelsDesignApi');
  /* the bridge's request id must not take a name the API uses (get, save and setActive send their own id) */
  assert.match(flow.nodes.find(n => n.type === 'setContext').data.transform, /\$k != "__rid"/);
  const html = screenPage();
  assert.doesNotMatch(html.replace(/var LABEL_CORE[\s\S]*?\n\}\)\(\);/, ''), /\bmutation\s+[A-Z]/);
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  /* config, the shared-ui kit (as the device dashboards use it), the bridge, the page */
  assert.equal(scripts.length, 4);
  for (const js of scripts) { new Function(js); }
  assert.match(scripts[1], /window\.FzKit\s*=/);
  assert.match(html, /--mes-bg-card/);
  /* the page's copy of the core is the flows' core, and the renderer draws a label */
  const lib = new Function('var window = {}, document = {};' + scripts[3].split('(function () {\n\'use strict\';')[0] + '\nreturn { core: LABEL_CORE, zpl: ZPL };')();
  assert.deepEqual(Object.keys(lib.core), Object.keys(CORE));
  assert.match(lib.zpl.renderZpl('^XA^FO10,10^A0N,30,30^FDHi^FS^XZ', { widthDots: 400, heightDots: 200, dpmm: 8, dpi: 203 }).svg, /^<svg/);
});
