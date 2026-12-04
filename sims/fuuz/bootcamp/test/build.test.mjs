/* build.test.mjs: the builder's output (deterministic, complete), the screens, the role and policy, the models and the
 * Package Builder definition. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { build, screenPage, access, content, deck } from '../build.mjs';
import { packageDefinition, recordsVars } from '../package.mjs';
import { shotManifest } from '../lib/content.mjs';
import { PAGES } from '../src/pages.mjs';
import { MODELS } from '../src/models.mjs';
import { cfg } from '../src/checks.mjs';

test('build() is deterministic', () => {
  assert.equal(JSON.stringify(build()), JSON.stringify(build()));
  assert.equal(JSON.stringify(packageDefinition()), JSON.stringify(packageDefinition()));
});

test('the package holds the module, eight models, five flows, three screens with routes, and the access records', () => {
  const p = build();
  assert.deepEqual(p.modules.map(m => m.id), ['bootcamp301']);
  assert.deepEqual(p.dataModels.map(m => m.dataModel.name), ['BootcampCourse', 'BootcampStep', 'BootcampProgress', 'BootcampEvidence', 'BootcampEdiOrder', 'BootcampEdiOrderLine', 'BootcampSlide', 'BootcampSlideSession']);
  assert.deepEqual(p.flows.map(f => f.id), ['bootcampCheck', 'bootcampRecord', 'bootcampSeed', 'bootcampSlideSeed', 'bootcampApi']);
  assert.deepEqual(p.screens.map(s => s.id), ['bootcampLanding', 'bootcampCourseViewer', 'bootcampSlides']);
  assert.deepEqual(p.routes.map(r => r.path), [PAGES.bootcampLanding.path, PAGES.bootcampCourseViewer.path, cfg.screens.slides.route.path]);
  for (const r of p.routes) { assert.equal(r.path, `/${r.moduleId}/${r.screenId}`); }
  assert.equal(p.courses.length, 12);
  assert.equal(p.checks.length, 123);
  assert.equal(p.learner.length, cfg.learner.length);
});

test('screens: canvas page over the screen bridge, no GraphQL, one start view per screen', () => {
  const p = build();
  for (const [sc, view] of [[p.screens[0], 'landing'], [p.screens[1], 'course'], [p.screens[2], 'slides']]) {
    const comp = sc.version.design.components[0];
    assert.equal(comp.type, 'canvas');
    const d = comp.props.design;
    assert.equal(d.ROOT.type.resolvedName, 'Screen');
    assert.equal(d.bcReq.type.resolvedName, 'TextInput');
    assert.equal(d.bcReq.props.dataPath, 'bcReq');
    assert.equal(d.bcCallButton.type.resolvedName, 'FlowButton');
    assert.equal(d.bcHidden.props.hidden, true);
    assert.match(d.bcCallButton.props.payload.__transform, /\$metadata\.user\.id/);
    const flow = comp.props.inlineWebFlows[0].flowDefinition;
    assert.equal(d.bcCallButton.props.dataFlowId, flow.id);
    assert.equal(flow.type, 'Screen');
    assert.equal(flow.nodes.find(n => n.type === 'executeFlow').data.flowId, 'bootcampApi');
    /* every parent lists its children */
    for (const [id, n] of Object.entries(d)) { if (id !== 'ROOT') { assert.ok(d[n.parent].nodes.includes(id), id); } }
    const html = screenPage(view);
    assert.match(html, new RegExp('"startView":"' + view + '"'));
    assert.doesNotMatch(html, /\bquery\s+[A-Z]\w*\s*[({]|mutation\s+[A-Z]/);
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
    /* config, the shared-ui kit (as the device dashboards use it), the bridge, the page */
    assert.equal(scripts.length, 4);
    for (const js of scripts) { new Function(js); }
    assert.match(scripts[1], /window\.FzKit\s*=/);
    assert.match(html, /--mes-bg-card/);
    assert.match(d.bcPageForm.props.query.dataTransform.transform, /srcdoc=/);
    assert.deepEqual(sc.flowIds, ['bootcampApi']);
  }
});

test('role, menu and policy', () => {
  const x = access();
  assert.equal(x.role.name, 'Bootcamp 301 Learner');
  const links = x.role.menu.items[0].children.map(c => c.link);
  assert.deepEqual(links, [PAGES.bootcampLanding.path, PAGES.bootcampCourseViewer.path, cfg.screens.slides.route.path, PAGES.labelDesigns.path]);
  const st = x.policy.policy.statements;
  const res = action => st.filter(s => s.actions.includes(action)).flatMap(s => s.resources);
  assert.deepEqual(res('orchestration:executeFlow').sort(), ['bootcampApi', 'bootcampCheck', 'bootcampRecord', 'bootcampSeed', 'bootcampSlideSeed'].map(f => 'orchestration:dataFlow:' + f));
  assert.ok(res('screen:*').includes('screen:bootcampLanding') && res('screen:*').includes('screen:bootcampCourseViewer') && res('screen:*').includes('screen:bootcampSlides'));
  assert.ok(res('graphql:create').includes('graphql:fuuzBootcamp:bootcamp301:*'));
  assert.equal(x.groupPolicy.accessControlPolicyId, x.policy.id);
  assert.equal(x.roleGroup.roleId, x.role.id);
});

test('models: id field, the JSON fields, one index each at least', () => {
  for (const m of MODELS) {
    const d = m.version.modelDefinition;
    assert.equal(d.fields[0].name, 'id');
    assert.equal(d.metadata.mfgx.module.id, 'bootcamp301');
    assert.ok(d.metadata.mfgx.indices.length >= 1);
    assert.equal(m.dataModel.moduleId, 'bootcamp301');
  }
  const step = MODELS.find(m => m.dataModel.name === 'BootcampStep').version.modelDefinition.fields.map(f => f.name);
  for (const k of Object.keys(content().stepRows[0])) { assert.ok(step.includes(k), `BootcampStep has no field ${k}`); }
  const course = MODELS.find(m => m.dataModel.name === 'BootcampCourse').version.modelDefinition.fields.map(f => f.name);
  for (const k of Object.keys(content().courseRows[0])) { assert.ok(course.includes(k), `BootcampCourse has no field ${k}`); }
  const slide = MODELS.find(m => m.dataModel.name === 'BootcampSlide').version.modelDefinition.fields.map(f => f.name);
  for (const k of Object.keys(deck().rows[0])) { assert.ok(slide.includes(k), `BootcampSlide has no field ${k}`); }
});

test('Package Builder definition: every selection, in dependency order, chained by insertBefore', () => {
  const d = packageDefinition();
  assert.equal(d.definition.id, 'bootcamp301');
  const names = d.selections.map(s => s.modelName);
  assert.deepEqual(names, ['ModuleGroup', 'Module', 'DataModel', 'DataModelVersion', 'DataFlow', 'Screen', 'Route', 'AccessControlPolicy',
    'AccessControlPolicyGroup', 'AccessControlPolicyGroupAccessControlPolicy', 'Role', 'RoleAccessControlPolicyGroup']);
  for (let i = 0; i < d.selections.length - 1; i++) { assert.equal(d.selections[i].metadata.insertBefore[0].modelName, names[i + 1]); }
  assert.equal(d.selections.find(s => s.modelName === 'DataFlow').selected.length, 5);
  const v = recordsVars(build());
  assert.equal(v.dm.length, 8);
  assert.ok(v.dm[0].create.versions[0].modelDefinition);
});

test('shots/MANIFEST.md lists every screenshot step', () => {
  const c = content();
  const m = shotManifest(c.courses, PAGES);
  const n = c.courses.flatMap(x => x.steps).filter(s => s.screenshot).length;
  assert.equal(m.count, n);
  assert.ok(n >= 30, `${n} screenshots`);
  assert.match(m.text, new RegExp(`${n} screenshots\\.`));
  assert.ok(!m.text.includes('`undefined`'));
});
