/* The committed .fuuz files against their sources: one version everywhere, the same shared access records in every
   package covering exactly the shipped dashboards, and devices that point at the port their simulator listens on. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import jsonata from 'jsonata';
import { appPackages } from '../../../install/fuuz-packages.mjs';
import { untar } from '../../subscriptions-via-flow.mjs';
import { refresh, setVersion, configsOf, diff, subscriptionsOf } from '../../refresh-packages.mjs';
import { records } from '../../dashboards/access.mjs';
import * as historian from '../../historian/flows.mjs';
import * as historianApp from '../../../apps/historian/fuuz/flows.mjs';
import { lineDevices } from '../../../tools/fuuz-wire-lines.mjs';

const json = f => JSON.parse(fs.readFileSync(f, 'utf8'));
const PKGS = appPackages().map(p => {
  const e = Object.fromEntries(untar(zlib.gunzipSync(fs.readFileSync(p.file))).map(x => [x.name, x.data]));
  const read = n => JSON.parse(e[n].toString('utf8'));
  return { ...p, dir: path.dirname(p.file), definition: read('definition.json'), manifest: read('manifest.json'), data: read('package-data.json') };
});
const rows = (p, model) => p.data.data.filter(e => e.modelName === model).flatMap(e => e.payload);

test('a package has one version: file name and sim.json, definition, manifest, packages.json, its own config', () => {
  const listed = new Map(json(new URL('../../packages.json', import.meta.url)).packages.map(x => [x.id, x]));
  for (const p of PKGS) {
    const v = p.definition.packageDefinitionVersion;
    assert.equal(v.version, p.version, p.id + ': definition.json');
    assert.equal(p.manifest.version, p.version, p.id + ': manifest.json');
    assert.ok(p.definition.packageDefinitionSelections.every(s => s.packageDefinitionVersionId === v.id), p.id + ': selections');
    const entry = listed.get(v.packageDefinitionId);
    if (entry) { assert.deepEqual([entry.name, entry.version], [p.package, p.version], p.id + ': packages.json'); }
    listed.delete(v.packageDefinitionId);
    for (const c of configsOf(p.id, p.dir)) { assert.equal(json(c).package.version, p.version, c); }
  }
  assert.deepEqual([...listed.keys()], [], 'packages.json lists only packages that ship');
});

test('refresh-packages.mjs has nothing to do: access records, screens and every node of every flow are current', () => {
  assert.deepEqual(Object.keys(historian.WORK).map(historian.transformOf), Object.keys(historianApp.WORK).map(historianApp.transformOf), 'the two copies of the historian flows');
  for (const p of PKGS) { assert.deepEqual(diff(p.data, refresh(p.data, p.definition)), [], `${p.id}: run node fuuz/refresh-packages.mjs ${p.id}`); }
});

/* the weigh scale and the label printer have builders of their own, with a test each */
test('refresh-packages.mjs puts any node, header or screen back that differs from its source', () => {
  const REST = ['weigh-scale', 'zpl-printer'], COPY = 'plantSimControlLogixNative';
  const nodesOf = f => f.version.flow.nodes.map(({ logging, ...n }) => n);   /* a node without logging runs with the defaults */
  for (const p of PKGS.filter(x => !REST.includes(x.id))) {
    const old = structuredClone(p.data), screens = old.screens.filter(s => s.header.id !== COPY);
    for (const f of old.dataFlows) { f.version.flow.nodes.at(-1).name = 'old'; }
    for (const s of screens) { s.version.design.components.at(-1).name = 'old'; }
    const next = refresh(old, p.definition);
    for (const [i, f] of next.dataFlows.entries()) {
      assert.deepEqual(diff(nodesOf(p.data.dataFlows[i]), nodesOf(f)), [], `${p.id}: ${f.header.id}`);
      assert.notEqual(f.version.number, p.data.dataFlows[i].version.number, `${p.id}: ${f.header.id} gets a new version`);
      assert.deepEqual([f.version.flow.version, f.version.flow.id], [f.version.number, f.version.id]);
    }
    for (const s of screens) { assert.deepEqual(diff(p.data.screens.find(x => x.header.id === s.header.id).version.design, next.screens.find(x => x.header.id === s.header.id).version.design), [], `${p.id}: ${s.header.id}`); }
  }
  const p = structuredClone(PKGS.find(x => x.id === 'mtconnect-cnc')), listener = d => d.dataFlows.find(f => f.header.id === 'simsMtconnectListener');
  listener(p.data).header.active = true;
  assert.equal(listener(refresh(p.data, p.definition)).header.active, false);
});

/* A catch branch gets the data the flow stopped at, not the error: that is in $state.lastError. */
test('a failure branch that answers with an error gives the reason', async () => {
  let seen = 0;
  for (const p of PKGS) {
    for (const { header, version } of p.data.dataFlows) {
      const nodes = version.flow.nodes, caught = new Set(nodes.flatMap(n => n.data.catchNextNodes || []));
      for (const n of nodes.filter(x => caught.has(x.id) && x.type === 'transform')) {
        assert.doesNotMatch(n.data.transform, /\$string\(\$\)|\$\.message/, `${p.id}: ${header.id}/${n.id}`);
        if (!/"error": *\(?\$/.test(n.data.transform)) { continue; }
        const out = await jsonata(n.data.transform).evaluate({ stopped: 'at' }, { state: { lastError: { message: 'connect ECONNREFUSED' } } });
        assert.equal(out.error, 'connect ECONNREFUSED', `${p.id}: ${header.id}/${n.id}`);
        seen++;
      }
    }
  }
  assert.ok(seen >= 40, `${seen} branches checked`);
});

/* The gateway's MQTT driver gives a message to the first subscription it matches, so an overlapping one gets nothing. */
test('no two MQTT subscriptions of a device match the same topic', () => {
  const overlap = ([a, ...x], [b, ...y]) => a === '#' || b === '#' || (a === undefined || b === undefined ? a === b : (a === b || a === '+' || b === '+') && overlap(x, y));
  assert.ok(overlap(['a', '#'], ['a', 'b', 'c']) && !overlap(['a', '#'], ['a-b']) && !overlap(['a', '+'], ['a', 'b', 'c']));
  for (const p of PKGS) {
    const flow = p.data.dataFlows.find(f => f.header.id.endsWith('Subscriptions'));
    const topics = (flow ? subscriptionsOf(flow) : []).flatMap(s => (s.configuration.topics || []).map(t => ({ s, t })));
    for (const [i, a] of topics.entries()) {
      for (const b of topics.slice(i + 1).filter(b => b.s.deviceGatewayDeviceId === a.s.deviceGatewayDeviceId)) {
        assert.ok(!overlap(a.t.split('/'), b.t.split('/')), `${p.id}: ${a.t} and ${b.t}`);
      }
    }
  }
});

/* what a role may do: the statements of every policy its groups join, over all packages */
const resourcesOf = (role, action) => {
  const all = model => PKGS.flatMap(p => rows(p, model));
  const groups = all('RoleAccessControlPolicyGroup').filter(x => x.roleId === role).map(x => x.accessControlPolicyGroupId);
  const policies = all('AccessControlPolicyGroupAccessControlPolicy').filter(x => groups.includes(x.accessControlPolicyGroupId)).map(x => x.accessControlPolicyId);
  return [...new Set(all('AccessControlPolicy').filter(x => policies.includes(x.id)).flatMap(x => x.policy.statements).filter(s => s.effect === 'allow' && s.actions.includes(action)).flatMap(s => s.resources))].sort();
};
const VIEWER = 'plantSimulators', OPERATOR = 'plantSimulatorsOperator', flowsOf = role => resourcesOf(role, 'orchestration:executeFlow').map(r => r.replace('orchestration:dataFlow:', ''));

test('both roles open exactly the dashboards the packages ship, from the same menu', () => {
  const withRole = PKGS.filter(p => rows(p, 'Role').length), screens = withRole.flatMap(p => p.data.screens.map(s => 'screen:' + s.header.id)).sort();
  for (const role of [VIEWER, OPERATOR]) { assert.deepEqual(resourcesOf(role, 'screen:*'), screens, role); }
  const routes = withRole.flatMap(p => rows(p, 'Route').map(x => x.path)).filter(x => x !== '/simsLogix/plantSimControlLogixNative').sort();   /* a second ControlLogix screen, not in the menu */
  for (const p of withRole) { assert.deepEqual(rows(p, 'Role').map(r => [r.id, r.menu.items[0].children.map(x => x.link).sort()]), [[VIEWER, routes], [OPERATOR, routes]], p.id); }
});

test('a viewer runs only flows that read, the operator every System flow', () => {
  const withRole = PKGS.filter(p => rows(p, 'Role').length);
  const shipped = new Map(withRole.flatMap(p => p.data.dataFlows.filter(f => f.header.dataFlowTypeId === 'System').map(f => [f.header.id, f])));
  assert.deepEqual(flowsOf(OPERATOR), [...shipped.keys()].filter(id => id !== 'simsIngestHealth').sort());   /* that one answers the gateway */
  const writes = flowsOf(OPERATOR).filter(id => !flowsOf(VIEWER).includes(id));
  assert.deepEqual(writes, ['simsAmrMissionRequest', 'simsScaleWrite', 'simsTorqueCommand']);
  for (const id of flowsOf(VIEWER)) {
    const nodes = shipped.get(id).version.flow.nodes;
    assert.ok(!nodes.some(n => n.type === 'mutate') && !writes.some(w => new RegExp(`(executeFlow\\(|"flowId":)\\W*${w}`).test(JSON.stringify(nodes))), `${id} changes nothing`);
  }
  assert.deepEqual(shipped.get('simsScaleRead').version.flow.nodes.find(n => n.type === 'setContext').data.transform, '{ "action": "read" }', 'whatever it is asked');
  for (const a of ['graphql:create', 'graphql:update', 'graphql:upsert', 'graphql:mutate']) { assert.deepEqual([resourcesOf(VIEWER, a), resourcesOf(OPERATOR, a)], [[], ['graphql:plantSimulators:simsAmr:*']], a); }
  /* what a screen loads by itself, a viewer may run */
  for (const p of withRole) {
    for (const s of p.data.screens) { for (const m of JSON.stringify(s).matchAll(/\$executeFlow\(\\+"([A-Za-z0-9]+)/g)) { assert.ok(flowsOf(VIEWER).includes(m[1]), `${s.header.id} loads ${m[1]}`); } }
  }
});

test('the roles say how far their read access goes', () => {
  const r = records().access;
  for (const x of [...r.Role, r.AccessControlPolicy.find(p => p.policy.statements.some(s => s.resources.includes('graphql:system:internetOfThings:*')))]) { assert.match(x.description, /every device, gateway and subscription record in this tenant/, x.id); }
});

test('coil and e-coat lines: the wiring and the package name the port install/sim.json gives the simulator', () => {
  for (const [app, device] of [['coil-line', 'simsCoilLine'], ['ecoat-line', 'simsEcoatLine']]) {
    const port = json(new URL(`../../../apps/${app}/install/sim.json`, import.meta.url)).env.PROTOCOL_PORT;
    const wire = lineDevices(() => {}).find(d => d.id === device);
    const packaged = rows(PKGS.find(p => p.id === app), 'Device').find(d => d.id === device);
    assert.equal(String(wire.opcuaPort), port, app);
    for (const c of [wire.configuration, packaged.configuration]) { assert.equal(new URL(c.endpoint).port, port, app); }
  }
});

test('setVersion renames the version and every selection id with it; diff names what changed', () => {
  const def = { packageDefinitionVersion: { id: 'p_pdv_1_0_0', version: '1.0.0', packageDefinitionId: 'p' }, packageDefinitionSelections: [{ id: 'p_pdv_1_0_0_Role', packageDefinitionVersionId: 'p_pdv_1_0_0' }] }, man = { version: '1.0.0' };
  setVersion(def, man, '1.0.1');
  assert.deepEqual(def.packageDefinitionSelections, [{ id: 'p_pdv_1_0_1_Role', packageDefinitionVersionId: 'p_pdv_1_0_1' }]);
  assert.equal(man.version, '1.0.1');
  assert.deepEqual(diff({ a: ['x', 'y'], b: 1 }, { a: ['y', 'z'], b: 2 }), ['/a: - "x"', '/a: + "z"', '/b: 1 -> 2']);
});

test('a package selects every record it carries', () => {
  for (const p of PKGS) {
    const selected = new Map(p.definition.packageDefinitionSelections.map(s => [s.modelName, s.selected.map(x => x.id).sort()]));
    const carried = { DataModel: p.data.dataModels.map(x => x.header.id), DataFlow: p.data.dataFlows.map(x => x.header.id), Screen: p.data.screens.map(x => x.header.id), ...Object.fromEntries(p.data.data.map(e => [e.modelName, e.payload.map(x => x.id)])) };
    for (const [model, ids] of Object.entries(carried)) { if (ids.length) { assert.deepEqual(selected.get(model), ids.sort(), `${p.id}: ${model}`); } }
  }
});
