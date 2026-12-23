#!/usr/bin/env node
/*
 * package.mjs: the Plant Sim Labels app as a Fuuz Package Builder definition (PackageDefinition +
 * PackageDefinitionVersion + one PackageDefinitionSelection per model), the form Fuuz exports to a .fuuz archive.
 *
 *   node package.mjs                 writes dist/package-definition.json
 *   node package.mjs --emit <dir>    also writes, for the API Explorer:
 *                                      package.graphql + package.variables.json   the Package Builder definition
 *                                      setup.graphql + setup.variables.json       per tenant, once, before the first save:
 *                                                                                 the DocumentDesign custom fields and the
 *                                                                                 Zpl render format
 *                                      subscriptions.graphql + .variables.json    the four device subscriptions the
 *                                                                                 learner would otherwise create by hand
 *
 * Selections (records that must exist in the source tenant when the package is exported): the module group and
 * module, the data mappings (one per sample design: they must be in the source tenant, deployed), the flows, the screen
 * and its route. Not shipped: custom field definitions (labelsSeed creates the missing ones), the sample label
 * designs (labelsSeed creates them on the target), the printer device and the subscriptions (the learner's exercise).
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
  /* the gateway, its devices and their subscriptions are prerequisites in the target tenant, not package content */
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
  const FLOW_FIELDS = ['id', 'name', 'description', 'active', 'substitutesDataFlowId', 'dataFlowTypeId', 'logLevelId',
    'mcpToolConfiguration.enabled', 'mcpToolConfiguration.inputSchema', 'mcpToolConfiguration.outputSchema', 'mcpToolConfiguration.readOnly',
    'mcpToolConfiguration.destructive', 'mcpToolConfiguration.idempotent', 'moduleId'];
  const order = [
    ['ModuleGroup', p.moduleGroups, ['id', 'name', 'icon', 'description'], r => r.name],
    ['Module', p.modules, ['id', 'name', 'description', 'moduleGroupId'], r => r.name],
    ['DataMapping', p.dataMappings, ['id', 'name', 'description', 'active', 'moduleId'], r => r.name],
    ['DataFlow', p.flows, FLOW_FIELDS, r => r.id],
    ['Screen', p.screens, ['id', 'name', 'description', 'active', 'edgeScreen', 'forceFullscreen', 'moduleId', 'substitutesScreenId', 'isWidget'], r => r.name],
    ['Route', p.routes, ['id', 'title', 'path', 'moduleId', 'screenId', 'isMenuAccessible', 'submenu', 'isFullscreen', 'navigateOnQuerystring', 'ignoreQuerystringKeys'], r => r.title]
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

/* once per tenant: DocumentDesign custom fields + the Zpl render format (skip the format if the tenant has it) */
export const SETUP_DOC = 'mutation LabelsSetup($c: [DataModelCustomFieldCreatePayloadInput!]!, $f: [DocumentRenderFormatCreatePayloadInput!]!) { createDataModelCustomField(payload: $c) { id } createDocumentRenderFormat(payload: $f) { id } }';
export const setupVars = p => ({ c: p.customFields.map(create => ({ create })), f: p.renderFormats.map(create => ({ create })) });
export const SUBSCRIPTIONS_DOC = 'mutation LabelsSubscriptions($s: [DeviceSubscriptionCreatePayloadInput!]!) { createDeviceSubscription(payload: $s) { id } }';
export const subscriptionVars = p => ({ s: p.subscriptions.filter(s => !s.exists).map(s => ({ create: {
  id: s.id, name: s.name, description: s.description, configuration: s.configuration, deviceGatewayDeviceId: s.deviceGatewayDeviceId,
  deviceSubscriptionTypeId: s.deviceSubscriptionTypeId, updateFrequencySeconds: 1, publishLocalOnly: false } })) });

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
    fs.writeFileSync(path.join(dir, 'package.graphql'), '# Creates the Package Builder definition. Then open it in Fuuz (Package Builder), lint, and export the .fuuz archive.\n' + PACKAGE_DOC + '\n');
    fs.writeFileSync(path.join(dir, 'package.variables.json'), JSON.stringify(packageVars(d), null, 1) + '\n');
    fs.writeFileSync(path.join(dir, 'setup.graphql'), '# Once per tenant, before the first save: DocumentDesign custom fields and the Zpl render format.\n# If the tenant already has some (the MES Label Designer creates the first seven fields and Zpl), drop those from the variables.\n' + SETUP_DOC + '\n');
    fs.writeFileSync(path.join(dir, 'setup.variables.json'), JSON.stringify(setupVars(p), null, 1) + '\n');
    fs.writeFileSync(path.join(dir, 'subscriptions.graphql'), '# Optional: the device subscriptions of the training exercise (README "Wire a simulator"), if you would rather not create them by hand.\n' + SUBSCRIPTIONS_DOC + '\n');
    fs.writeFileSync(path.join(dir, 'subscriptions.variables.json'), JSON.stringify(subscriptionVars(p), null, 1) + '\n');
    console.log(`wrote package, setup and subscriptions .graphql + .variables.json to ${dir}`);
  }
}
