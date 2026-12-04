#!/usr/bin/env node
/*
 * tenant-emit.mjs: one GraphQL document per package build, to install its records straight into a tenant from the API
 * Explorer (no API key, no Package Builder export). For a tenant that is both where the records live and where they run,
 * such as a training sandbox.
 *
 *   SIMS_GATEWAY=<gateway id> node tenant-emit.mjs --out <dir> <build.mjs | dist/*.json> [...]
 *
 * Calls build() of each package's build.mjs (or reads the dist JSON it writes) (labels, historian, sap-s4hana, and fuuz-bootcamp-301's) and writes, per
 * file, <out>/<name>.graphql + <name>.variables.json:
 *   upsert:  module groups, modules, routes, render formats, role, policy and policy group
 *   create:  data mappings with version 1.0.0 and their test cases, then deploy them (before the flows that use them)
 *   create:  devices and their gateway links, the role's and the policy group's link records
 *   create:  flows with version 1.0.0, screens with version 1.0.0
 *   deploy:  every flow and screen version (deployDataFlowVersion, deployScreenVersion)
 * Data models are not in the document: DataModelCreateInput takes no moduleId, data model type or versions (build.mfgx,
 * 2026-12-03), so they go to <name>.datamodels.json as { header, version } for the MCP tool system_data_model_mutations
 * (operation create), then deploy with system_deploy_app_component_version (asynchronous). Run the document first: it
 * creates the models' module. Flows and screens that exist
 * already make the create fail: change them through the MCP mutation tools instead.
 *
 * Device headers carry the build's placeholder for passwords unless the package's build() puts the real value in
 * (historian: HISTORIAN_PASSWORD, S/4: SAP_S4_PASSWORD); the emitted variables then hold that value, so keep <out>
 * outside the repository.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const argv = process.argv.slice(2);
const out = argv[argv.indexOf('--out') + 1];
const files = argv.filter((a, i) => a !== '--out' && argv[i - 1] !== '--out');
if (!out || argv.indexOf('--out') < 0 || files.length === 0) { console.error('usage: node tenant-emit.mjs --out <dir> <dist.json> [...]'); process.exit(2); }

const VERSION = '1.0.0';
const vid = id => `${id}_v${VERSION.replace(/\./g, '_')}`;

export function emit(p) {
  const vars = {};
  const ops = [];
  const add = (name, type, op, rows, sel = 'id') => {
    if (!rows || rows.length === 0) { return; }
    vars[name] = rows;
    ops.push({ decl: `$${name}: [${type}!]!`, call: `${op}(payload: $${name}) { ${sel} }` });
  };
  const up = r => ({ where: { id: r.id }, create: r, update: Object.fromEntries(Object.entries(r).filter(([k]) => k !== 'id')) });
  add('mg', 'ModuleGroupUpsertPayloadInput', 'upsertModuleGroup', (p.moduleGroups || []).map(up));
  add('m', 'ModuleUpsertPayloadInput', 'upsertModule', (p.modules || []).map(up));
  add('dev', 'DeviceCreatePayloadInput', 'createDevice', (p.devices || []).map(create => ({ create })));
  add('lnk', 'DeviceGatewayDeviceCreatePayloadInput', 'createDeviceGatewayDevice', (p.links || []).map(create => ({ create })));
  add('fmt', 'DocumentRenderFormatUpsertPayloadInput', 'upsertDocumentRenderFormat', (p.renderFormats || []).map(up));
  /* Data Mappings before the flows whose Data Mapping nodes name them: header, version (mapping + editor diagram),
     test cases, deploy (the deployment is what a flow runs) */
  const maps = p.dataMappings || [];
  add('dm', 'DataMappingCreatePayloadInput', 'createDataMapping', maps.map(({ version, testCases, ...m }) => ({ create: m })));
  add('dmv', 'DataMappingVersionCreatePayloadInput', 'createDataMappingVersion', maps.map(m => ({ create: {
    id: vid(m.id), dataMappingId: m.id, number: m.version.number || VERSION, description: m.version.description, mapping: m.version.mapping, diagram: m.version.diagram } })), 'id number');
  add('dmt', 'DataMappingTestCaseCreatePayloadInput', 'createDataMappingTestCase', maps.flatMap(m => (m.testCases || []).map(t => ({ create: { dataMappingId: m.id, ...t } }))));
  add('dmd', 'DeployDataMappingVersionPayloadInput', 'deployDataMappingVersion', maps.map(m => ({ dataMappingVersionId: vid(m.id) })));
  const flows = p.flows || [];
  add('f', 'DataFlowCreatePayloadInput', 'createDataFlow', flows.map(f => ({ create: { id: f.id, ...f.header } })));
  add('fv', 'DataFlowVersionCreatePayloadInput', 'createDataFlowVersion', flows.map(f => ({ create: {
    id: vid(f.id), dataFlowId: f.id, number: VERSION, description: `${f.id} ${VERSION}`,
    flow: { id: f.id, name: f.header.name, version: VERSION, type: f.header.dataFlowTypeId, nodes: f.nodes } } })), 'id number');
  const screens = p.screens || [];
  add('s', 'ScreenCreatePayloadInput', 'createScreen', screens.map(({ version, flowIds, ...s }) => ({ create: s })));
  add('sv', 'ScreenVersionCreatePayloadInput', 'createScreenVersion', screens.map(s => ({ create: {
    id: vid(s.id), screenId: s.id, number: VERSION, description: s.version.description, design: s.version.design } })), 'id number');
  add('r', 'RouteUpsertPayloadInput', 'upsertRoute', (p.routes || []).map(up));
  const a = p.access;
  if (a) {
    add('pol', 'AccessControlPolicyUpsertPayloadInput', 'upsertAccessControlPolicy', [up(a.policy)]);
    add('grp', 'AccessControlPolicyGroupUpsertPayloadInput', 'upsertAccessControlPolicyGroup', [up(a.group)]);
    add('gp', 'AccessControlPolicyGroupAccessControlPolicyCreatePayloadInput', 'createAccessControlPolicyGroupAccessControlPolicy', [{ create: a.groupPolicy }]);
    add('role', 'RoleUpsertPayloadInput', 'upsertRole', [up(a.role)]);
    add('rg', 'RoleAccessControlPolicyGroupCreatePayloadInput', 'createRoleAccessControlPolicyGroup', [{ create: a.roleGroup }]);
  }
  add('fd', 'DeployDataFlowVersionPayloadInput', 'deployDataFlowVersion', flows.map(f => ({ dataFlowVersionId: vid(f.id), forceStopPreviousVersions: true })));
  add('sd', 'DeployScreenVersionPayloadInput', 'deployScreenVersion', screens.map(s => ({ screenVersionId: vid(s.id) })));
  const doc = `mutation Install(${ops.map(o => o.decl).join(', ')}) {\n${ops.map(o => '  ' + o.call).join('\n')}\n}\n`;
  const models = (p.dataModels || []).map(({ dataModel: d, version: v }) => ({
    header: { name: d.name, dataModelKindId: d.dataModelKindId, description: d.description },
    version: { dataModelTypeId: v.dataModelTypeId || d.dataModelTypeId, description: v.description, modelDefinition: v.modelDefinition } }));
  return { doc, vars, models };
}

fs.mkdirSync(out, { recursive: true });
for (const file of files) {
  const p = file.endsWith('.mjs') ? (await import(pathToFileURL(path.resolve(file)).href)).build() : JSON.parse(fs.readFileSync(file, 'utf8'));
  const { doc, vars, models } = emit(p);
  const dir = path.dirname(path.resolve(file));
  const name = file.endsWith('.mjs') ? path.basename(path.basename(dir) === 'fuuz' ? path.dirname(dir) : dir) : path.basename(file, '.json');
  fs.writeFileSync(path.join(out, `${name}.graphql`), doc);
  fs.writeFileSync(path.join(out, `${name}.variables.json`), JSON.stringify(vars));
  if (models.length) { fs.writeFileSync(path.join(out, `${name}.datamodels.json`), JSON.stringify(models, null, 1)); }
  console.log(`${name}: ${Object.entries(vars).map(([k, v]) => `${k} ${v.length}`).join(', ')}${models.length ? `; data models ${models.length} (${name}.datamodels.json)` : ''}`);
}
