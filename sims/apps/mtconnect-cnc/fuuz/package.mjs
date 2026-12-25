#!/usr/bin/env node
/*
 * package.mjs — the MTConnect package as a Fuuz Package Builder definition (PackageDefinition +
 * PackageDefinitionVersion + one PackageDefinitionSelection per model), the form Fuuz exports to a
 * .fuuz archive and publishes to the App Store.
 *
 *   node package.mjs                 writes dist/package-definition.json (the three record sets)
 *   node package.mjs --emit <dir>    also writes package.graphql + package.variables.json for the API Explorer
 *
 * The selections hold the same records install.mjs creates (from build.mjs), in dependency order:
 * Device → DeviceGatewayDevice → DeviceSubscription, DataFlow → DeviceGatewayDataFlow. The flows'
 * module (equipment, from the MES app) is not selected, so installing never overwrites it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from './build.mjs';
import { DEVICES } from '../../../fuuz/dashboards/devices.mjs';
import { FLOW_ID } from '../../../fuuz/dashboards/build.mjs';
import { SEED_FLOW, names } from '../../../fuuz/native/generic.mjs';
import { accessPicks, routeId } from '../../../fuuz/dashboards/access.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = JSON.parse(fs.readFileSync(path.join(HERE, 'machines.json'), 'utf8')).package;
const rich = text => ({ blocks: text.split('\n').map((t, i) => ({ key: `b${i}`, text: t, type: 'unstyled', depth: 0, inlineStyleRanges: [], entityRanges: [], data: {} })), entityMap: {} });
const f = names => [...names, '_customFields._externalId'].map(name => ({ name }));
const LINTER = { linterOptions: { lintOnSave: true, failOnError: true, ignoreSystemModels: false, ignoreEmptySelections: false,
  /* the gateway (sims-gateway) is a prerequisite in the target tenant, not package content: a gateway
     registers itself. The flows' module and its group ship in the package. */
  ignoreErrors: { MissingDataModel: false, MissingModelDependency: true, MissingDataModelDependency: false, MissingDataDependency: true, MissingNullableDataDependency: false },
  ignoreWarnings: { InvalidMutationField: false, MissingRequiredField: false, MissingVersion: false, NoDataSelected: false, UnselectedScreen: false } } };

export function packageDefinition() {
  const p = build();
  const versionId = `${PKG.id}_pdv_${PKG.version.replace(/\./g, '_')}`;
  const sel = (modelName, rows, fields, label, insertBefore) => ({
    id: `${versionId}_${modelName}`, packageDefinitionVersionId: versionId, api: 'application', modelName,
    selected: rows.map(r => ({ id: r.id, label: label(r) })), fields: f(fields),
    metadata: { dataTransform: '$', viewFields: [{ id: 'id', label: 'id' }], labelField: 'id', ...(insertBefore ? { insertBefore: insertBefore.map(modelName => ({ modelName })) } : {}) }
  });
  const edge = p.flows.filter(x => x.bindToGateway);
  /* the live dashboards (fuuz/dashboards) and the shared Plant Simulators access records */
  const dash = DEVICES.filter(d => d.package === PKG.id);
  const access = Object.fromEntries(accessPicks());
  const FLOW_FIELDS = ['id', 'name', 'description', 'active', 'substitutesDataFlowId', 'dataFlowTypeId', 'logLevelId',
    'mcpToolConfiguration.enabled', 'mcpToolConfiguration.inputSchema', 'mcpToolConfiguration.outputSchema', 'mcpToolConfiguration.readOnly',
    'mcpToolConfiguration.destructive', 'mcpToolConfiguration.idempotent', 'moduleId'];
  const order = [
    ['ModuleGroup', p.moduleGroups, ['id', 'name', 'icon', 'description'], r => r.name],
    ['Module', [...p.modules, { id: 'simsShared', name: 'simsShared' }], ['id', 'name', 'description', 'moduleGroupId'], r => r.name],
    ['Device', p.devices, ['id', 'name', 'description', 'deviceDriverId', 'configuration', 'active', 'statusSyncIntervalSeconds'], r => r.name],
    ['DeviceGatewayDevice', p.links, ['id', 'deviceGatewayId', 'deviceId'], r => r.id],
    ['DeviceSubscription', p.subscriptions, ['id', 'name', 'description', 'configuration', 'deviceGatewayDeviceId', 'deviceSubscriptionTypeId', 'updateFrequencySeconds', 'publishLocalOnly'], r => r.name],
    /* the dashboards' Native tab: the shared starting-value reader and each dashboard device's live Screen flow */
    ['DataFlow', [...p.flows, { id: FLOW_ID }, { id: SEED_FLOW }, ...dash.map(d => ({ id: names(d).flow }))], FLOW_FIELDS, r => r.id],
    ['Screen', dash.map(d => ({ id: d.screenId, name: d.screen })), ['id', 'name', 'description', 'active', 'edgeScreen', 'forceFullscreen', 'moduleId', 'substitutesScreenId', 'isWidget'], r => r.name],
    ['Route', dash.map(d => ({ id: routeId(d), name: d.route })), ['id', 'title', 'path', 'moduleId', 'screenId', 'isMenuAccessible', 'submenu', 'isFullscreen', 'navigateOnQuerystring', 'ignoreQuerystringKeys'], r => r.name],
    ['DeviceGatewayDataFlow', edge.map(x => ({ id: `${p.gateway}.${x.id}` })), ['id', 'deviceGatewayId', 'dataFlowId'], r => r.id],
    ['AccessControlPolicy', access.AccessControlPolicy, ['id', 'name', 'policy', 'description'], r => r.id],
    ['AccessControlPolicyGroup', access.AccessControlPolicyGroup, ['id', 'name', 'description'], r => r.id],
    ['AccessControlPolicyGroupAccessControlPolicy', access.AccessControlPolicyGroupAccessControlPolicy, ['id', 'accessControlPolicyGroupId', 'accessControlPolicyId'], r => r.id],
    ['Role', access.Role, ['id', 'name', 'description', 'menu', 'homeScreenId'], r => r.name],
    ['RoleAccessControlPolicyGroup', access.RoleAccessControlPolicyGroup, ['id', 'accessControlPolicyGroupId', 'roleId'], r => r.id]
  ];
  const selections = order.map(([m, rows, fields, label], i) => sel(m, rows, fields, label, order[i + 1] ? [order[i + 1][0]] : null));
  return {
    definition: { id: PKG.id, name: PKG.name, description: rich(PKG.description), tags: PKG.tags }  /* the publisher is set when the package is published to the App Store (app management user only) */,
    version: { id: versionId, version: PKG.version, description: rich(PKG.versionNotes), packageDefinitionId: PKG.id, metadata: LINTER }  /* readOnly and exportedFileId are set by Fuuz on export */,
    selections,
    /* the gateway binding ids the package uses; install.mjs creates them with these ids too */
    bindings: edge.map(x => ({ id: `${p.gateway}.${x.id}`, deviceGatewayId: p.gateway, dataFlowId: x.id }))
  };
}

export const PACKAGE_DOC = 'mutation($d:[PackageDefinitionCreatePayloadInput!]!,$v:[PackageDefinitionVersionCreatePayloadInput!]!,$s:[PackageDefinitionSelectionCreatePayloadInput!]!){ createPackageDefinition(payload:$d){ id name } createPackageDefinitionVersion(payload:$v){ id version } createPackageDefinitionSelection(payload:$s){ id modelName } }';
export const packageVars = d => ({ d: [{ create: d.definition }], v: [{ create: d.version }], s: d.selections.map(create => ({ create })) });

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const d = packageDefinition();
  fs.mkdirSync(path.join(HERE, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(HERE, 'dist', 'package-definition.json'), JSON.stringify(d, null, 2) + '\n');
  console.log(`dist/package-definition.json: package ${d.definition.id} ${d.version.version}; ${d.selections.map(s => `${s.modelName} ×${s.selected.length}`).join(', ')}`);
  const at = process.argv.indexOf('--emit');
  if (at > 0) {
    const dir = process.argv[at + 1];
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.graphql'), '# Creates the Package Builder definition. Then open it in Fuuz (Package Builder), lint, and export the .fuuz archive.\n' + PACKAGE_DOC + '\n');
    fs.writeFileSync(path.join(dir, 'package.variables.json'), JSON.stringify(packageVars(d), null, 1) + '\n');
    console.log(`wrote package.graphql + package.variables.json to ${dir}`);
  }
}
