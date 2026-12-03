#!/usr/bin/env node
/*
 * package.mjs: Bootcamp 301 as a Fuuz Package Builder definition (PackageDefinition + PackageDefinitionVersion + one
 * PackageDefinitionSelection per model), the form Fuuz exports to a .fuuz archive. Same pattern as sims/fuuz/labels.
 *
 *   node package.mjs                 writes dist/package-definition.json
 *   node package.mjs --emit <dir>    also writes, for the API Explorer of the SOURCE tenant (where the package is built):
 *                                      records.graphql + records.variables.json   creates every record of the package
 *                                      package.graphql + package.variables.json   the Package Builder definition
 *
 * Selections (records that must exist in the source tenant when the package is exported): module group, module, the
 * four data models and their versions, the four flows, the two screens and their routes, the role, its policy, policy
 * group and joins. Not shipped: course rows (bootcampSeed writes them on the target from the content it carries),
 * progress and evidence, and everything the learner creates.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from './build.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = JSON.parse(fs.readFileSync(path.join(HERE, 'config.json'), 'utf8')).package;
const rich = text => ({ blocks: text.split('\n').map((t, i) => ({ key: `b${i}`, text: t, type: 'unstyled', depth: 0, inlineStyleRanges: [], entityRanges: [], data: {} })), entityMap: {} });
const f = names => [...names, '_customFields._externalId'].map(name => ({ name }));
const LINTER = { linterOptions: { lintOnSave: true, failOnError: true, ignoreSystemModels: false, ignoreEmptySelections: false,
  /* the gateway, the simulator packages and their devices are prerequisites in the target tenant, not package content */
  ignoreErrors: { MissingDataModel: false, MissingModelDependency: true, MissingDataModelDependency: false, MissingDataDependency: true, MissingNullableDataDependency: false },
  ignoreWarnings: { InvalidMutationField: false, MissingRequiredField: false, MissingVersion: false, NoDataSelected: false, UnselectedScreen: false } } };

export function packageDefinition() {
  const p = build();
  const a = p.access;
  const versionId = `${PKG.id}_pdv_${PKG.version.replace(/\./g, '_')}`;
  const sel = (modelName, rows, fields, label, insertBefore) => ({
    id: `${versionId}_${modelName}`, packageDefinitionVersionId: versionId, api: 'application', modelName,
    selected: rows.map(r => ({ id: r.id, label: label(r) })), fields: f(fields),
    metadata: { dataTransform: '$', viewFields: [{ id: 'id', label: 'id' }], labelField: 'id', ...(insertBefore ? { insertBefore: insertBefore.map(modelName => ({ modelName })) } : {}) }
  });
  const FLOW_FIELDS = ['id', 'name', 'description', 'active', 'substitutesDataFlowId', 'dataFlowTypeId', 'logLevelId',
    'mcpToolConfiguration.enabled', 'mcpToolConfiguration.inputSchema', 'mcpToolConfiguration.outputSchema', 'mcpToolConfiguration.readOnly',
    'mcpToolConfiguration.destructive', 'mcpToolConfiguration.idempotent', 'moduleId'];
  const versions = p.dataModels.map(m => ({ id: `${m.dataModel.id}_v${m.version.number}`, dataModelId: m.dataModel.id, label: m.dataModel.name }));
  const order = [
    ['ModuleGroup', p.moduleGroups, ['id', 'name', 'icon', 'description'], r => r.name],
    ['Module', p.modules, ['id', 'name', 'description', 'moduleGroupId'], r => r.name],
    ['DataModel', p.dataModels.map(m => m.dataModel), ['id', 'name', 'description', 'dataModelKindId', 'dataModelTypeId', 'moduleId'], r => r.name],
    ['DataModelVersion', versions, ['id', 'number', 'description', 'dataModelId', 'dataModelTypeId', 'modelDefinition'], r => r.label],
    ['DataFlow', p.flows, FLOW_FIELDS, r => r.id],
    ['Screen', p.screens, ['id', 'name', 'description', 'active', 'edgeScreen', 'forceFullscreen', 'moduleId', 'substitutesScreenId', 'isWidget'], r => r.name],
    ['Route', p.routes, ['id', 'title', 'path', 'moduleId', 'screenId', 'isMenuAccessible', 'submenu', 'isFullscreen', 'navigateOnQuerystring', 'ignoreQuerystringKeys'], r => r.title],
    ['AccessControlPolicy', [a.policy], ['id', 'name', 'description', 'policy'], r => r.name],
    ['AccessControlPolicyGroup', [a.group], ['id', 'name', 'description'], r => r.name],
    ['AccessControlPolicyGroupAccessControlPolicy', [a.groupPolicy], ['id', 'accessControlPolicyGroupId', 'accessControlPolicyId'], r => r.id],
    ['Role', [a.role], ['id', 'name', 'description', 'menu'], r => r.name],
    ['RoleAccessControlPolicyGroup', [a.roleGroup], ['id', 'roleId', 'accessControlPolicyGroupId'], r => r.id]
  ];
  const selections = order.map(([m, rows, fields, label], i) => sel(m, rows, fields, label, order[i + 1] ? [order[i + 1][0]] : null));
  return {
    definition: { id: PKG.id, name: PKG.name, description: rich(PKG.description), tags: PKG.tags },
    version: { id: versionId, version: PKG.version, description: rich(PKG.versionNotes), packageDefinitionId: PKG.id, metadata: LINTER },
    selections
  };
}

export const PACKAGE_DOC = 'mutation($d:[PackageDefinitionCreatePayloadInput!]!,$v:[PackageDefinitionVersionCreatePayloadInput!]!,$s:[PackageDefinitionSelectionCreatePayloadInput!]!){ createPackageDefinition(payload:$d){ id name } createPackageDefinitionVersion(payload:$v){ id version } createPackageDefinitionSelection(payload:$s){ id modelName } }';
export const packageVars = d => ({ d: [{ create: d.definition }], v: [{ create: d.version }], s: d.selections.map(create => ({ create })) });

/* the records themselves, for the source tenant. Flows and screens are created with their first version; deploy them in
   the designer afterwards (or with system_deploy_app_component_version), then run bootcampSeed once. */
export const RECORDS_DOC = `mutation Bootcamp301Records($mg: [ModuleGroupCreatePayloadInput!]!, $m: [ModuleCreatePayloadInput!]!, $dm: [DataModelCreatePayloadInput!]!,
  $r: [RouteCreatePayloadInput!]!, $pol: [AccessControlPolicyCreatePayloadInput!]!, $grp: [AccessControlPolicyGroupCreatePayloadInput!]!,
  $gp: [AccessControlPolicyGroupAccessControlPolicyCreatePayloadInput!]!, $role: [RoleCreatePayloadInput!]!, $rg: [RoleAccessControlPolicyGroupCreatePayloadInput!]!) {
  createModuleGroup(payload: $mg) { id } createModule(payload: $m) { id } createDataModel(payload: $dm) { id }
  createRoute(payload: $r) { id } createAccessControlPolicy(payload: $pol) { id } createAccessControlPolicyGroup(payload: $grp) { id }
  createAccessControlPolicyGroupAccessControlPolicy(payload: $gp) { id } createRole(payload: $role) { id } createRoleAccessControlPolicyGroup(payload: $rg) { id }
}`;
export const recordsVars = p => ({
  mg: p.moduleGroups.map(create => ({ create })), m: p.modules.map(create => ({ create })),
  dm: p.dataModels.map(x => ({ create: { ...x.dataModel, versions: [x.version] } })),
  r: p.routes.map(create => ({ create })), pol: [{ create: p.access.policy }], grp: [{ create: p.access.group }],
  gp: [{ create: p.access.groupPolicy }], role: [{ create: p.access.role }], rg: [{ create: p.access.roleGroup }]
});

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const d = packageDefinition();
  fs.mkdirSync(path.join(HERE, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(HERE, 'dist', 'package-definition.json'), JSON.stringify(d, null, 2) + '\n');
  console.log(`dist/package-definition.json: package ${d.definition.id} ${d.version.version}; ${d.selections.map(s => `${s.modelName} x${s.selected.length}`).join(', ')}`);
  const at = process.argv.indexOf('--emit');
  if (at > 0) {
    const dir = process.argv[at + 1];
    const p = build();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'records.graphql'), '# Source tenant: module, models, routes, role, policy. Flows and screens: system_data_flow_mutations / system_screen_design_mutations from dist/fuuz-bootcamp.json, then deploy.\n' + RECORDS_DOC + '\n');
    fs.writeFileSync(path.join(dir, 'records.variables.json'), JSON.stringify(recordsVars(p), null, 1) + '\n');
    fs.writeFileSync(path.join(dir, 'package.graphql'), '# Creates the Package Builder definition. Then open it in Fuuz (Package Builder), lint, and export the .fuuz archive.\n' + PACKAGE_DOC + '\n');
    fs.writeFileSync(path.join(dir, 'package.variables.json'), JSON.stringify(packageVars(d), null, 1) + '\n');
    console.log(`wrote records and package .graphql + .variables.json to ${dir}`);
  }
}
