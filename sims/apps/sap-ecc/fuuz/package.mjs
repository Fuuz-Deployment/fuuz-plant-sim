#!/usr/bin/env node
/*
 * package.mjs — the SAP ECC package as a Fuuz Package Builder definition (PackageDefinition +
 * PackageDefinitionVersion + one PackageDefinitionSelection per model), the form Fuuz exports to a .fuuz archive.
 *
 *   node package.mjs                 writes dist/package-definition.json
 *   node package.mjs --emit <dir>    also writes package.graphql + package.variables.json for the API Explorer
 *
 * Selections: the module group and module, the HTTP Client (SOAP) device and its gateway link, the System flows (the
 * SAP RFC variant is left out until the gateway's sapRfc driver installs: build.mjs). No screens
 * or dashboard yet (sims/fuuz/dashboards belongs to another branch). The device configuration carries the RFC
 * password, so export the package only from a tenant whose device holds a password you are willing to ship.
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
  /* the gateway (sims-gateway) is a prerequisite in the target tenant, not package content */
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
  const order = [
    ['ModuleGroup', p.moduleGroups, ['id', 'name', 'icon', 'description'], r => r.name],
    ['Module', p.modules, ['id', 'name', 'description', 'moduleGroupId'], r => r.name],
    ['Device', p.devices, ['id', 'name', 'description', 'deviceDriverId', 'configuration', 'active', 'statusSyncIntervalSeconds'], r => r.name],
    ['DeviceGatewayDevice', p.links, ['id', 'deviceGatewayId', 'deviceId'], r => r.id],
    ['DataFlow', p.flows, FLOW_FIELDS, r => r.id]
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
