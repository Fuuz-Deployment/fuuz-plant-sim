#!/usr/bin/env node
/*
 * package.mjs: the edge data reduction package as a Fuuz Package Builder definition (PackageDefinition +
 * PackageDefinitionVersion + one PackageDefinitionSelection per model), the form Fuuz exports to a .fuuz archive.
 *
 *   node package.mjs                 writes dist/package-definition.json
 *   node package.mjs --emit <dir>    also writes package.graphql + package.variables.json for the API Explorer
 *
 * Selections, in dependency order: module group and modules (simsEdgeAgg, simsShared for the shared health flow), the
 * two data models and their versions, the three devices and their gateway links, the ingest subscription, the four
 * flows and the edge flow's gateway binding. The historian device's configuration carries the Basic auth header, so
 * export only from a tenant whose device holds a password you are willing to ship (the sim's: quest).
 *
 * To create the records in the source tenant first: SIMS_GATEWAY=<id> node ../../../fuuz/tenant-emit.mjs --out <dir>
 * build.mjs (devices, links, flows; the models go to <dir>/fuuz-edge.datamodels.json for the MCP model tool), then the
 * subscription (create, never upsert: an upserted subscription gets no topic) and the gateway binding of the edge flow.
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
  /* the gateway (plant-sim-gateway) is a prerequisite in the target tenant, not package content */
  ignoreErrors: { MissingDataModel: false, MissingModelDependency: true, MissingDataModelDependency: false, MissingDataDependency: true, MissingNullableDataDependency: false },
  ignoreWarnings: { InvalidMutationField: false, MissingRequiredField: false, MissingVersion: false, NoDataSelected: false, UnselectedScreen: false } } };

export function packageDefinition() {
  const p = build({ passwd: '' });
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
  const edge = p.flows.filter(x => x.bindToGateway);
  const order = [
    ['ModuleGroup', p.moduleGroups, ['id', 'name', 'icon', 'description'], r => r.name],
    ['Module', [...p.modules, { id: 'simsShared', name: 'simsShared' }], ['id', 'name', 'description', 'moduleGroupId'], r => r.name],
    ['DataModel', p.dataModels.map(m => m.dataModel), ['id', 'name', 'description', 'dataModelKindId', 'dataModelTypeId', 'moduleId'], r => r.name],
    ['DataModelVersion', versions, ['id', 'number', 'description', 'dataModelId', 'dataModelTypeId', 'modelDefinition'], r => r.label],
    ['Device', p.devices, ['id', 'name', 'description', 'deviceDriverId', 'configuration', 'active', 'statusSyncIntervalSeconds'], r => r.name],
    ['DeviceGatewayDevice', p.links, ['id', 'deviceGatewayId', 'deviceId'], r => r.id],
    ['DeviceSubscription', p.subscriptions, ['id', 'name', 'description', 'configuration', 'deviceGatewayDeviceId', 'deviceSubscriptionTypeId', 'updateFrequencySeconds', 'publishLocalOnly'], r => r.name],
    ['DataFlow', p.flows, FLOW_FIELDS, r => r.id],
    ['DeviceGatewayDataFlow', edge.map(x => ({ id: `${p.gateway}.${x.id}` })), ['id', 'deviceGatewayId', 'dataFlowId'], r => r.id]
  ];
  const selections = order.map(([m, rows, fields, label], i) => sel(m, rows, fields, label, order[i + 1] ? [order[i + 1][0]] : null));
  return {
    definition: { id: PKG.id, name: PKG.name, description: rich(PKG.description.replace(/plant-sim-gateway/g, p.gateway)), tags: PKG.tags },
    version: { id: versionId, version: PKG.version, description: rich(PKG.versionNotes), packageDefinitionId: PKG.id, metadata: LINTER },
    selections,
    bindings: edge.map(x => ({ id: `${p.gateway}.${x.id}`, deviceGatewayId: p.gateway, dataFlowId: x.id }))
  };
}

export const PACKAGE_DOC = 'mutation($d:[PackageDefinitionCreatePayloadInput!]!,$v:[PackageDefinitionVersionCreatePayloadInput!]!,$s:[PackageDefinitionSelectionCreatePayloadInput!]!){ createPackageDefinition(payload:$d){ id name } createPackageDefinitionVersion(payload:$v){ id version } createPackageDefinitionSelection(payload:$s){ id modelName } }';
export const packageVars = d => ({ d: [{ create: d.definition }], v: [{ create: d.version }], s: d.selections.map(create => ({ create })) });

/* the two records tenant-emit.mjs does not create: the ingest subscription and the edge flow's gateway binding */
export const EXTRAS_DOC = 'mutation SimsEdgeAggExtras($s: [DeviceSubscriptionCreatePayloadInput!]!, $b: [DeviceGatewayDataFlowCreatePayloadInput!]!) { createDeviceSubscription(payload: $s) { id fullyQualifiedTopicName } createDeviceGatewayDataFlow(payload: $b) { id } }';
export const extrasVars = (p, d) => ({ s: p.subscriptions.map(create => ({ create })), b: d.bindings.map(create => ({ create })) });

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const d = packageDefinition();
  fs.mkdirSync(path.join(HERE, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(HERE, 'dist', 'package-definition.json'), JSON.stringify(d, null, 2) + '\n');
  console.log(`dist/package-definition.json: package ${d.definition.id} ${d.version.version}; ${d.selections.map(s => `${s.modelName} x${s.selected.length}`).join(', ')}`);
  const at = process.argv.indexOf('--emit');
  if (at > 0) {
    const dir = process.argv[at + 1];
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.graphql'), '# Creates the Package Builder definition. Then open it in Fuuz (Package Builder), lint, and export the .fuuz archive.\n' + PACKAGE_DOC + '\n');
    fs.writeFileSync(path.join(dir, 'package.variables.json'), JSON.stringify(packageVars(d), null, 1) + '\n');
    fs.writeFileSync(path.join(dir, 'extras.graphql'), '# After tenant-emit.mjs build.mjs: the ingest subscription and the edge flow binding.\n' + EXTRAS_DOC + '\n');
    fs.writeFileSync(path.join(dir, 'extras.variables.json'), JSON.stringify(extrasVars(build({ passwd: '' }), d), null, 1) + '\n');
    console.log(`wrote package.graphql, extras.graphql (+ .variables.json) to ${dir}`);
  }
}
