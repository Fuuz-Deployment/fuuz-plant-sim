#!/usr/bin/env node
/*
 * package.mjs: Fuuz Package Builder definitions for the equipment simulators that use a native gateway
 * driver (OPC UA, EtherNet/IP, Modbus TCP, MQTT), one package per simulator, from packages.json.
 * (MTConnect has its own package, with flows, in apps/mtconnect-cnc/fuuz.)
 *
 *   node package.mjs                         writes dist/packages.json (every definition) and prints a summary
 *   node package.mjs --emit <dir>            also writes create-packages.graphql + .variables.json (definitions,
 *                                            versions and selections) for the API Explorer
 *   options: --only <package id,…>  just those packages
 *   node package.mjs --emit <dir> --versions-only   the same without the definitions (a new version of packages
 *                                            that already exist)
 *
 * Each package selects, by id, records in the tenant you build it in:
 *   ModuleGroup plantSimulators, Module <package> + simsShared                       (shared group and modules)
 *   DataFlow simsDeviceDashboard (shared), Screen + Route for the device dashboard   (dashboards/)
 *   DataFlow simsNativeSeed (shared) and <device>Live per dashboard device          (native/generic.mjs: the Native tab)
 *   Device, DeviceGatewayDevice, DeviceSubscription                                  (tools/fuuz-wire.mjs)
 *   DataFlow + DeviceGatewayDataFlow for a package's own flows (flows, edgeFlows)    (e.g. drivers/open-protocol)
 *   AccessControlPolicy, AccessControlPolicyGroup + join, Role + join                (dashboards/access.mjs, shared)
 * Shared records have the same ids and content in every package, so installing several leaves one copy. The
 * gateway is a prerequisite in the target tenant, not package content, because a gateway registers itself; so
 * the linter ignores the gateway dependency checks, and every other check stays on. Then open each in Fuuz
 * (Package Builder), lint, and Download as .fuuz File.
 */
import { SEED_FLOW, names } from './native/generic.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEVICES } from './dashboards/devices.mjs';
import { FLOW_ID } from './dashboards/build.mjs';
import { ROLE, GROUP, POLICY, routeId } from './dashboards/access.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CFG = JSON.parse(fs.readFileSync(path.join(HERE, 'packages.json'), 'utf8'));
const GW = CFG.gateway;
const rich = text => ({ blocks: text.split('\n').map((t, i) => ({ key: `b${i}`, text: t, type: 'unstyled', depth: 0, inlineStyleRanges: [], entityRanges: [], data: {} })), entityMap: {} });
const fields = names => [...names, '_customFields._externalId'].map(name => ({ name }));
const LINTER = { linterOptions: { lintOnSave: true, failOnError: true, ignoreSystemModels: false, ignoreEmptySelections: false,
  /* the gateway is a prerequisite, not content */
  ignoreErrors: { MissingDataModel: false, MissingModelDependency: true, MissingDataModelDependency: false, MissingDataDependency: true, MissingNullableDataDependency: false },
  ignoreWarnings: { InvalidMutationField: false, MissingRequiredField: false, MissingVersion: false, NoDataSelected: false, UnselectedScreen: false } } };

/* Selections in install order: each one inserts before the next. */
const F = {
  ModuleGroup: ['id', 'name', 'icon', 'description'],
  Module: ['id', 'name', 'description', 'moduleGroupId'],
  /* HTTP connections a package's flows call (no credentials in these: keyless public APIs) */
  Connection: ['id', 'name', 'active', 'connectorId', 'url', 'options', 'credentials', 'requestPayloadLogging', 'responsePayloadLogging'],
  DataFlow: ['id', 'name', 'description', 'active', 'substitutesDataFlowId', 'dataFlowTypeId', 'logLevelId', 'mcpToolConfiguration.enabled', 'mcpToolConfiguration.inputSchema',
    'mcpToolConfiguration.outputSchema', 'mcpToolConfiguration.readOnly', 'mcpToolConfiguration.destructive', 'mcpToolConfiguration.idempotent', 'moduleId'],
  Screen: ['id', 'name', 'description', 'active', 'edgeScreen', 'forceFullscreen', 'moduleId', 'substitutesScreenId', 'isWidget'],
  Route: ['id', 'title', 'path', 'moduleId', 'screenId', 'isMenuAccessible', 'submenu', 'isFullscreen', 'navigateOnQuerystring', 'ignoreQuerystringKeys'],
  Device: ['id', 'name', 'description', 'deviceDriverId', 'configuration', 'active', 'statusSyncIntervalSeconds'],
  DeviceGatewayDevice: ['id', 'deviceGatewayId', 'deviceId'],
  DeviceSubscription: ['id', 'name', 'description', 'configuration', 'deviceGatewayDeviceId', 'deviceSubscriptionTypeId', 'updateFrequencySeconds', 'publishLocalOnly'],
  /* Edge flows bound to the gateway (the torque session and keep-alive) */
  DeviceGatewayDataFlow: ['id', 'deviceGatewayId', 'dataFlowId'],
  AccessControlPolicy: ['id', 'name', 'policy', 'description'],
  AccessControlPolicyGroup: ['id', 'name', 'description'],
  AccessControlPolicyGroupAccessControlPolicy: ['id', 'accessControlPolicyGroupId', 'accessControlPolicyId'],
  Role: ['id', 'name', 'description', 'menu', 'homeScreenId'],
  RoleAccessControlPolicyGroup: ['id', 'accessControlPolicyGroupId', 'roleId']
};

/* --definition <package id>=<definition id>: a tenant where the definition came from an install has its own id */
const DEF_ID = Object.fromEntries((process.argv.includes('--definition') ? process.argv[process.argv.indexOf('--definition') + 1].split(',') : []).map(x => x.split('=')));

export function definitions(only = null) {
  return CFG.packages.filter(p => !only || only.includes(p.id)).map(p => {
    const vid = `${p.id}_pdv_${p.version.replace(/\./g, '_')}`;
    const dash = DEVICES.find(d => d.package === p.id);
    const devs = p.devices || [{ id: p.device, subscriptions: p.subscriptions }];
    const gw = p.gateway || GW, pre = p.subscriptionPrefix || 'sims', nat = p.native || { flows: [], screens: [], routes: [] };
    const picks = {
      ModuleGroup: [['plantSimulators', 'Plant Simulators']],
      Module: [[p.id, p.id], ['simsShared', 'simsShared']],
      Connection: (p.connections || []).map(c => [c, c]),
      /* the Native tab: the shared starting-value reader and each dashboard device's live Screen flow (ControlLogix: its own, in native.flows) */
      DataFlow: [[FLOW_ID, FLOW_ID], [SEED_FLOW, SEED_FLOW], ...DEVICES.filter(d => d.package === p.id && d.device !== 'simsLogixL83e').map(d => [names(d).flow, names(d).flowName]), ...nat.flows.map(f => [f, f]), ...(p.flows || []).map(f => [f, f])],
      Screen: [...(dash ? [[dash.screenId, dash.screen]] : []), ...nat.screens],
      Route: [...(dash ? [[routeId(dash), dash.route]] : []), ...nat.routes],
      Device: devs.map(d => [d.id, d.id]),
      DeviceGatewayDevice: devs.map(d => [`${gw}.${d.id}`, `${gw}.${d.id}`]),
      DeviceSubscription: devs.flatMap(d => (d.subscriptions || []).map(k => [`${pre}.${d.id}.${k}`, k])),
      DeviceGatewayDataFlow: (p.edgeFlows || []).map(f => [`${gw}.${f}`, `${gw}.${f}`]),
      AccessControlPolicy: [[POLICY, POLICY]],
      AccessControlPolicyGroup: [[GROUP, GROUP]],
      AccessControlPolicyGroupAccessControlPolicy: [[`${GROUP}.${POLICY}`, `${GROUP}.${POLICY}`]],
      Role: [[ROLE, 'Plant Simulators']],
      RoleAccessControlPolicyGroup: [[`${ROLE}.${GROUP}`, `${ROLE}.${GROUP}`]]
    };
    const used = Object.keys(F).filter(m => picks[m].length);
    const selections = used.map((modelName, i) => ({
      id: `${vid}_${modelName}`, packageDefinitionVersionId: vid, api: 'application', modelName,
      selected: picks[modelName].map(([id, label]) => ({ id, label })), fields: fields(F[modelName]),
      metadata: { dataTransform: '$', viewFields: [{ id: 'id', label: 'id' }], labelField: 'id', ...(used[i + 1] ? { insertBefore: [{ modelName: used[i + 1] }] } : {}) }
    }));
    return {
      definition: { id: p.id, name: p.name, tags: p.tags,
        description: rich(`${p.description}\nIncludes a live dashboard (${dash ? dash.route : 'none'}) and the shared Plant Simulators role: assign it to yourself after installing.\nNeeds a device gateway with id ${gw} on the plant-floor network, and the simulator running there.`) },
      version: { id: vid, version: p.version, description: rich(p.versionNotes || CFG.versionNotes || `${p.version}: ${p.description}`), packageDefinitionId: DEF_ID[p.id] || p.id, metadata: LINTER },
      selections
    };
  });
}

export const CREATE_DOC = 'mutation($d:[PackageDefinitionCreatePayloadInput!]!,$v:[PackageDefinitionVersionCreatePayloadInput!]!,$s:[PackageDefinitionSelectionCreatePayloadInput!]!){ createPackageDefinition(payload:$d){ id name } createPackageDefinitionVersion(payload:$v){ id version } createPackageDefinitionSelection(payload:$s){ id modelName } }';
export const VERSIONS_DOC = 'mutation($v:[PackageDefinitionVersionCreatePayloadInput!]!,$s:[PackageDefinitionSelectionCreatePayloadInput!]!){ createPackageDefinitionVersion(payload:$v){ id version } createPackageDefinitionSelection(payload:$s){ id modelName } }';
export const createVars = (defs, versionsOnly = false) => ({
  ...(versionsOnly ? {} : { d: defs.map(x => ({ create: x.definition })) }),
  v: defs.map(x => ({ create: x.version })),
  s: defs.flatMap(x => x.selections.map(create => ({ create })))
});

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const oi = process.argv.indexOf("--only");
  const defs = definitions(oi > 0 ? process.argv[oi + 1].split(",") : null);
  fs.mkdirSync(path.join(HERE, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(HERE, 'dist', 'packages.json'), JSON.stringify(defs, null, 2) + '\n');
  for (const x of defs) { console.log(`${x.definition.id} ${x.version.version}: ${x.selections.map(s => `${s.modelName} x${s.selected.length}`).join(', ')}`); }
  const at = process.argv.indexOf('--emit');
  if (at > 0) {
    const dir = process.argv[at + 1], vo = process.argv.includes('--versions-only');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'create-packages.graphql'), (vo ? VERSIONS_DOC : CREATE_DOC) + '\n');
    fs.writeFileSync(path.join(dir, 'create-packages.variables.json'), JSON.stringify(createVars(defs, vo), null, 1) + '\n');
    console.log(`wrote create-packages.graphql + .variables.json to ${dir}${vo ? ' (versions only)' : ''}`);
  }
}
