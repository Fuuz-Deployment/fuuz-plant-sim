#!/usr/bin/env node
/*
 * access.mjs: the records that put the dashboards in a menu and let a user open them. All packages ship the
 * same shared records (same ids, same content), so whichever installs last leaves the same result. They cover exactly
 * the dashboards the shipped packages contain; refresh-packages.mjs writes a change here into the .fuuz files:
 *
 *   Role plantSimulators ("Plant Simulators")                    looks: policy group plantSimulatorsViewers
 *   Role plantSimulatorsOperator ("Plant Simulators Operator")   looks and operates: both policy groups
 *                               Both have the same menu: one group linking every dashboard.
 *   AccessControlPolicyGroup plantSimulatorsViewers      -> AccessControlPolicy plantSimulatorsView: view the dashboards, run
 *                               the flows that only read, read device records, subscribe to device subscriptions
 *   AccessControlPolicyGroup plantSimulatorsOperators    -> AccessControlPolicy plantSimulatorsOperate: run the flows that
 *                               change a simulator (WRITES)
 *   Route                       one per dashboard        /<module>/<screenId>
 * The AMR package joins a policy for its mission models to each group (amr-missions.mjs).
 *
 * After installing, a user assigns themselves one of the roles (Access Control → Users), then picks it in the role
 * switcher to get the menu.
 *
 *   node access.mjs            prints the GraphQL that creates all of it (for the API Explorer)
 *   node access.mjs --update <device,…>   routes for those devices' dashboards + the access records written in place
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { DEVICES } from './devices.mjs';
import { FLOW_ID } from './build.mjs';
import { SEED_FLOW } from '../native/generic.mjs';

const VIEWERS = 'plantSimulatorsViewers', OPERATORS = 'plantSimulatorsOperators', VIEW = 'plantSimulatorsView', OPERATE = 'plantSimulatorsOperate';
export const routeId = d => d.routeId || d.package + 'Dashboard';
export const routePath = d => `/${d.module}/${d.screenId}`;
/* dashboards that are not in DEVICES: the native ControlLogix canvas (native/logix.mjs, no menu entry of its own) and
   the weigh scale (built by apps/weigh-scale/fuuz), with the System flows they call */
const SCALE = JSON.parse(fs.readFileSync(new URL('../../apps/weigh-scale/fuuz/config.json', import.meta.url), 'utf8'));
const NATIVE = { screens: ['plantSimControlLogixNative', SCALE.screen.id], flows: ['simsLogixRead', 'simsScaleRead'] };
/* the flows that change a simulator: only an operator runs them */
const WRITES = ['simsScaleWrite', 'simsTorqueCommand', 'simsAmrMissionRequest'];
const EXTRA_LINKS = [{ text: 'Weigh Scale', link: `/${SCALE.module}/${SCALE.screen.id}`, icon: SCALE.screen.menuIcon }];

const WIDE = 'It can also read every device, gateway and subscription record in this tenant (a device\'s configuration included) and receive the live values of every device, not only the simulators\'.';
const allow = (actions, resources) => ({ effect: 'allow', actions, resources, rules: [] });
const flowOf = id => 'orchestration:dataFlow:' + id;

export function records() {
  const links = DEVICES.map(d => ({ text: d.route.replace(/ Dashboard$/, ''), link: routePath(d), icon: d.menuIcon || { opcua: 'microchip', mes: 'industry', plc: 'server', robot: 'robot', mqtt: 'tower-broadcast', cnc: 'gears', gpu: 'microchip' }[d.icon] || 'gauge-high' }));
  const menu = { items: [{ text: 'Plant Simulators', type: 'group', icon: 'industry', children: [...links, ...EXTRA_LINKS] }] };
  return {
    routes: DEVICES.map(d => ({ id: routeId(d), title: d.route, path: routePath(d), moduleId: d.module, screenId: d.screenId, isMenuAccessible: true, submenu: '', isFullscreen: false })),
    access: {
      AccessControlPolicy: [
        { id: VIEW, name: 'Plant Simulators: view dashboards', description: `Open the plant simulator dashboards and run the flows that only read. ${WIDE}`, policy: { statements: [
          allow(['screen:*'], [...DEVICES.map(d => d.screenId), ...NATIVE.screens].map(id => 'screen:' + id)),
          allow(['orchestration:executeFlow'], [FLOW_ID, SEED_FLOW, ...NATIVE.flows, ...DEVICES.flatMap(d => d.flows || [])].map(flowOf)),
          /* not narrowed to our devices: Fuuz's policy reference names no resource per record for device queries, and gives
             one for subscriptions ({deviceId}:{subscriptionId}) that the real topics don't follow (README.md, "Access") */
          allow(['graphql:query'], ['graphql:system:internetOfThings:*']),
          allow(['websocket:*'], ['websocket:deviceSubscription:*'])
        ] } },
        { id: OPERATE, name: 'Plant Simulators: operate', description: 'Run the flows that change a plant simulator: weigh scale settings, torque controller commands and AMR missions.', policy: { statements: [
          allow(['orchestration:executeFlow'], WRITES.map(flowOf))
        ] } }
      ],
      AccessControlPolicyGroup: [
        { id: VIEWERS, name: 'Plant Simulators viewers', description: 'Everything needed to look at the simulator dashboards, and nothing that changes a simulator.' },
        { id: OPERATORS, name: 'Plant Simulators operators', description: 'What it takes, on top of the viewers group, to change the simulators from their dashboards.' }
      ],
      AccessControlPolicyGroupAccessControlPolicy: [[VIEWERS, VIEW], [OPERATORS, OPERATE]].map(([g, p]) => ({ id: g + '.' + p, accessControlPolicyGroupId: g, accessControlPolicyId: p })),
      Role: [
        { id: 'plantSimulators', name: 'Plant Simulators', description: `Look at the live dashboards of the plant simulators (sims/fuuz). ${WIDE}`, menu },
        { id: 'plantSimulatorsOperator', name: 'Plant Simulators Operator', description: `Look at the live dashboards of the plant simulators and operate them: weigh scale settings, torque controller commands, AMR missions. ${WIDE}`, menu }
      ],
      RoleAccessControlPolicyGroup: [['plantSimulators', VIEWERS], ['plantSimulatorsOperator', VIEWERS], ['plantSimulatorsOperator', OPERATORS]].map(([r, g]) => ({ id: r + '.' + g, roleId: r, accessControlPolicyGroupId: g }))
    }
  };
}
/* the access records as a package definition selects them: [model, [{ id, label }]], in install order */
export const accessPicks = () => Object.entries(records().access).map(([model, rows]) => [model, rows.map(r => ({ id: r.id, name: r.name || r.id }))]);

const gql = o => JSON.stringify(o).replace(/"([A-Za-z_][A-Za-z0-9_]*)":/g, '$1:');
const create = (model, rows) => `${model}:create${model}(payload:${gql(rows.map(create => ({ create })))}){id}`;
export function createDoc() {
  const r = records();
  return 'mutation{' + [create('Route', r.routes), ...Object.entries(r.access).map(([model, rows]) => create(model, rows))].join(' ') + '}';
}

/* For a tenant that already has the shared records: create the routes of the given devices' dashboards, and write the
   access records in place (roles and policies list every dashboard; one that is new is created). */
export function updateDoc(deviceIds) {
  const r = records();
  const routes = r.routes.filter(x => DEVICES.some(d => deviceIds.includes(d.device) && routeId(d) === x.id));
  const upsert = ({ id, ...rest }) => ({ where: { id }, create: { id, ...rest }, update: rest });
  return 'mutation{' + [...(routes.length ? [create('Route', routes)] : []),
    ...Object.entries(r.access).map(([model, rows]) => `${model}:upsert${model}(payload:${gql(rows.map(upsert))}){id}`)].join(' ') + '}';
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const at = process.argv.indexOf('--update');
  process.stdout.write(at > 0 ? updateDoc(String(process.argv[at + 1] || '').split(',')) : createDoc());
}
