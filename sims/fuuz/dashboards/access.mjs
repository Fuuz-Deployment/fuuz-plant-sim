#!/usr/bin/env node
/*
 * access.mjs: the records that put the dashboards in a menu and let a user open them. All packages ship the
 * same shared records (same ids, same content), so whichever installs last leaves the same result. They cover exactly
 * the dashboards the shipped packages contain; refresh-packages.mjs writes a change here into the .fuuz files:
 *
 *   Role                 plantSimulators        "Plant Simulators", menu: one group linking every dashboard
 *   AccessControlPolicy  plantSimulatorsView    view the dashboards, run their render flow, read device status,
 *                                               subscribe to device subscriptions (live values, event console)
 *   AccessControlPolicyGroup plantSimulatorsViewers, joined to the policy and the role
 *   Route                one per dashboard      /<module>/<screenId>
 *
 * After installing, a user assigns themselves the "Plant Simulators" role (Access Control → Users), then picks it
 * in the role switcher to get the menu.
 *
 *   node access.mjs            prints the GraphQL that creates all of it (for the API Explorer)
 *   node access.mjs --update <device,…>   routes for those devices' dashboards + the role menu and policy rewritten in place
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { DEVICES } from './devices.mjs';
import { FLOW_ID } from './build.mjs';

export const ROLE = 'plantSimulators', GROUP = 'plantSimulatorsViewers', POLICY = 'plantSimulatorsView';
export const routeId = d => d.routeId || d.package + 'Dashboard';
export const routePath = d => `/${d.module}/${d.screenId}`;
/* dashboards that are not in DEVICES: the native ControlLogix canvas (native/logix.mjs, no menu entry of its own) and
   the weigh scale (built by apps/weigh-scale/fuuz), with the System flows they call */
const SCALE = JSON.parse(fs.readFileSync(new URL('../../apps/weigh-scale/fuuz/config.json', import.meta.url), 'utf8'));
export const NATIVE = { screens: ['plantSimControlLogixNative', SCALE.screen.id], flows: ['simsLogixRead', 'simsScaleWrite'] };
const EXTRA_LINKS = [{ text: 'Weigh Scale', link: `/${SCALE.module}/${SCALE.screen.id}`, icon: SCALE.screen.menuIcon }];

export function records() {
  const links = DEVICES.map(d => ({ text: d.route.replace(/ Dashboard$/, ''), link: routePath(d), icon: d.menuIcon || { opcua: 'microchip', mes: 'industry', plc: 'server', robot: 'robot', mqtt: 'tower-broadcast', cnc: 'gears', gpu: 'microchip' }[d.icon] || 'gauge-high' }));
  return {
    routes: DEVICES.map(d => ({ id: routeId(d), title: d.route, path: routePath(d), moduleId: d.module, screenId: d.screenId, isMenuAccessible: true, submenu: '', isFullscreen: false })),
    role: { id: ROLE, name: 'Plant Simulators', description: 'Live dashboards for the plant simulators (sims/fuuz). Assign it to yourself, then switch to it for the Plant Simulators menu.',
      menu: { items: [{ text: 'Plant Simulators', type: 'group', icon: 'industry', children: [...links, ...EXTRA_LINKS] }] } },
    policy: { id: POLICY, name: 'Plant Simulators: view dashboards', description: 'Open the plant simulator dashboards, run their render flow, read device status and stream device subscriptions.',
      policy: { statements: [
        { effect: 'allow', actions: ['screen:*'], resources: [...DEVICES.map(d => 'screen:' + d.screenId), ...NATIVE.screens.map(id => 'screen:' + id)], rules: [] },
        { effect: 'allow', actions: ['orchestration:executeFlow'], resources: ['orchestration:dataFlow:' + FLOW_ID, ...NATIVE.flows.map(id => 'orchestration:dataFlow:' + id), ...DEVICES.flatMap(d => d.flows || []).map(f => 'orchestration:dataFlow:' + f)], rules: [] },
        /* not narrowed to our devices: Fuuz's policy reference names no resource per record for device queries, and gives
           one for subscriptions ({deviceId}:{subscriptionId}) that the real topics don't follow (README.md, "Access") */
        { effect: 'allow', actions: ['graphql:query'], resources: ['graphql:system:internetOfThings:*'], rules: [] },
        { effect: 'allow', actions: ['websocket:*'], resources: ['websocket:deviceSubscription:*'], rules: [] }
      ] } },
    group: { id: GROUP, name: 'Plant Simulators viewers', description: 'Everything the Plant Simulators role needs to use the simulator dashboards.' },
    groupPolicy: { id: GROUP + '.' + POLICY, accessControlPolicyGroupId: GROUP, accessControlPolicyId: POLICY },
    roleGroup: { id: ROLE + '.' + GROUP, roleId: ROLE, accessControlPolicyGroupId: GROUP }
  };
}

const gql = o => JSON.stringify(o).replace(/"([A-Za-z_][A-Za-z0-9_]*)":/g, '$1:');
export function createDoc() {
  const r = records();
  return 'mutation{'
    + 'routes:createRoute(payload:' + gql(r.routes.map(create => ({ create }))) + '){id}'
    + ' role:createRole(payload:' + gql([{ create: r.role }]) + '){id}'
    + ' policy:createAccessControlPolicy(payload:' + gql([{ create: r.policy }]) + '){id}'
    + ' grp:createAccessControlPolicyGroup(payload:' + gql([{ create: r.group }]) + '){id}'
    + ' gp:createAccessControlPolicyGroupAccessControlPolicy(payload:' + gql([{ create: r.groupPolicy }]) + '){id}'
    + ' rg:createRoleAccessControlPolicyGroup(payload:' + gql([{ create: r.roleGroup }]) + '){id}}';
}

/* For a tenant that already has the shared records: create the routes of the given devices' dashboards, and rewrite the
   role's menu and the policy in place (both list every dashboard). */
export function updateDoc(deviceIds) {
  const r = records();
  const routes = r.routes.filter(x => DEVICES.some(d => deviceIds.includes(d.device) && routeId(d) === x.id));
  return 'mutation{'
    + (routes.length ? 'routes:createRoute(payload:' + gql(routes.map(create => ({ create }))) + '){id}' : '')
    + ' role:updateRole(payload:' + gql([{ where: { id: ROLE }, update: { menu: r.role.menu } }]) + '){id}'
    + ' policy:updateAccessControlPolicy(payload:' + gql([{ where: { id: POLICY }, update: { policy: r.policy.policy } }]) + '){id}}';
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const at = process.argv.indexOf('--update');
  process.stdout.write(at > 0 ? updateDoc(String(process.argv[at + 1] || '').split(',')) : createDoc());
}
