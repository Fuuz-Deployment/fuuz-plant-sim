/* build.test.mjs: the builder's output (deterministic, complete), the screens, the role and policy, the models and the
 * Package Builder definition. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { build, screenFiles, access, content } from '../build.mjs';
import { packageDefinition, recordsVars } from '../package.mjs';
import { shotManifest } from '../lib/content.mjs';
import { PAGES } from '../src/pages.mjs';
import { MODELS } from '../src/models.mjs';
import { cfg } from '../src/checks.mjs';

test('build() is deterministic', () => {
  assert.equal(JSON.stringify(build()), JSON.stringify(build()));
  assert.equal(JSON.stringify(packageDefinition()), JSON.stringify(packageDefinition()));
});

test('the package holds the module, four models, four flows, two screens with routes, and the access records', () => {
  const p = build();
  assert.deepEqual(p.modules.map(m => m.id), ['bootcamp301']);
  assert.deepEqual(p.dataModels.map(m => m.dataModel.name), ['BootcampCourse', 'BootcampStep', 'BootcampProgress', 'BootcampEvidence']);
  assert.deepEqual(p.flows.map(f => f.id), ['bootcampCheck', 'bootcampRecord', 'bootcampSeed', 'bootcampApi']);
  assert.deepEqual(p.screens.map(s => s.id), ['bootcampLanding', 'bootcampCourseViewer']);
  assert.deepEqual(p.routes.map(r => r.path), [PAGES.bootcampLanding.path, PAGES.bootcampCourseViewer.path]);
  for (const r of p.routes) { assert.equal(r.path, `/${r.moduleId}/${r.screenId}`); }
  assert.equal(p.courses.length, 9);
  assert.equal(p.checks.length, 94);
  assert.equal(p.learner.length, cfg.learner.length);
});

test('screens: sandbox React, deep MUI imports, no GraphQL, one config.ts per view', () => {
  const a = screenFiles('landing'), b = screenFiles('course');
  for (const f of ['/App.tsx', '/Landing.tsx', '/Course.tsx', '/api.ts', '/ui.tsx', '/config.ts', '/package.json']) { assert.ok(a[f], f); }
  assert.match(a['/config.ts'], /"startView": "landing"/);
  assert.match(b['/config.ts'], /"startView": "course"/);
  assert.match(a['/config.ts'], new RegExp(cfg.tenant.url.replace(/[./]/g, '\\$&')));
  for (const [f, s] of Object.entries(a)) {
    assert.doesNotMatch(s, /from '@mui\/material'/, f);
    assert.doesNotMatch(s, /\bquery\s+[A-Z]\w*\s*[({]|mutation\s+[A-Z]/, f);
  }
  assert.match(a['/api.ts'], /flowId: FLOW_API/);
  assert.match(a['/api.ts'], /'bootcampApi'/);
  const sc = build().screens[0];
  assert.equal(sc.version.design.components[0].type, 'sandbox');
  assert.deepEqual(sc.flowIds, ['bootcampApi']);
});

test('role, menu and policy', () => {
  const x = access();
  assert.equal(x.role.name, 'Bootcamp 301 Learner');
  const links = x.role.menu.items[0].children.map(c => c.link);
  assert.deepEqual(links, [PAGES.bootcampLanding.path, PAGES.bootcampCourseViewer.path, PAGES.labelDesigns.path]);
  const st = x.policy.policy.statements;
  const res = action => st.filter(s => s.actions.includes(action)).flatMap(s => s.resources);
  assert.deepEqual(res('orchestration:executeFlow').sort(), ['bootcampApi', 'bootcampCheck', 'bootcampRecord', 'bootcampSeed'].map(f => 'orchestration:dataFlow:' + f));
  assert.ok(res('screen:*').includes('screen:bootcampLanding') && res('screen:*').includes('screen:bootcampCourseViewer'));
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
});

test('Package Builder definition: every selection, in dependency order, chained by insertBefore', () => {
  const d = packageDefinition();
  assert.equal(d.definition.id, 'bootcamp301');
  const names = d.selections.map(s => s.modelName);
  assert.deepEqual(names, ['ModuleGroup', 'Module', 'DataModel', 'DataModelVersion', 'DataFlow', 'Screen', 'Route', 'AccessControlPolicy',
    'AccessControlPolicyGroup', 'AccessControlPolicyGroupAccessControlPolicy', 'Role', 'RoleAccessControlPolicyGroup']);
  for (let i = 0; i < d.selections.length - 1; i++) { assert.equal(d.selections[i].metadata.insertBefore[0].modelName, names[i + 1]); }
  assert.equal(d.selections.find(s => s.modelName === 'DataFlow').selected.length, 4);
  const v = recordsVars(build());
  assert.equal(v.dm.length, 4);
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

test('screen sources parse as TypeScript / TSX (esbuild from sims/node_modules)', async () => {
  const esbuild = await import('esbuild');
  for (const [p, s] of Object.entries(screenFiles('course'))) {
    if (!/\.tsx?$/.test(p)) { continue; }
    await esbuild.transform(s, { loader: p.endsWith('x') ? 'tsx' : 'ts' });
  }
});
