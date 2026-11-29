#!/usr/bin/env node
/*
 * package.mjs: Fuuz Package Builder definitions for the equipment simulators that use a native gateway
 * driver (OPC UA, EtherNet/IP, Modbus TCP, MQTT), one package per simulator, from packages.json.
 * (MTConnect has its own package, with flows, in apps/mtconnect-cnc/fuuz.)
 *
 *   node package.mjs                    writes dist/packages.json (every definition) and prints a summary
 *   node package.mjs --emit <dir>       also writes create-packages.graphql + .variables.json for the API Explorer
 *
 * Each package selects, by id, the records tools/fuuz-wire.mjs creates in the tenant you build it in:
 * Device, then DeviceGatewayDevice, then DeviceSubscription. No flows, so no module. The gateway (`gateway`
 * in packages.json) is a prerequisite in the target tenant, not package content, because a gateway registers
 * itself; so the linter ignores the gateway dependency checks, and every other check stays on. Then open each
 * in Fuuz (Package Builder), lint, and Download as .fuuz File.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CFG = JSON.parse(fs.readFileSync(path.join(HERE, 'packages.json'), 'utf8'));
const GW = CFG.gateway;
const rich = text => ({ blocks: text.split('\n').map((t, i) => ({ key: `b${i}`, text: t, type: 'unstyled', depth: 0, inlineStyleRanges: [], entityRanges: [], data: {} })), entityMap: {} });
const fields = names => [...names, '_customFields._externalId'].map(name => ({ name }));
const LINTER = { linterOptions: { lintOnSave: true, failOnError: true, ignoreSystemModels: false, ignoreEmptySelections: false,
  /* the gateway is a prerequisite, not content */
  ignoreErrors: { MissingDataModel: false, MissingModelDependency: true, MissingDataModelDependency: false, MissingDataDependency: true, MissingNullableDataDependency: false },
  ignoreWarnings: { InvalidMutationField: false, MissingRequiredField: false, MissingVersion: false, NoDataSelected: false, UnselectedScreen: false } } };

export function definitions() {
  return CFG.packages.map(p => {
    const vid = `${p.id}_pdv_${p.version.replace(/\./g, '_')}`;
    const sel = (modelName, ids, f, insertBefore) => ({
      id: `${vid}_${modelName}`, packageDefinitionVersionId: vid, api: 'application', modelName,
      selected: ids.map(([id, label]) => ({ id, label })), fields: fields(f),
      metadata: { dataTransform: '$', viewFields: [{ id: 'id', label: 'id' }], labelField: 'id', ...(insertBefore ? { insertBefore: [{ modelName: insertBefore }] } : {}) }
    });
    const link = `${GW}.${p.device}`;
    return {
      definition: { id: p.id, name: p.name, description: rich(`${p.description}\nNeeds a device gateway with id ${GW} on the plant-floor network, and the simulator running there.`), tags: p.tags },
      version: { id: vid, version: p.version, description: rich(`${p.version}: ${p.description}`), packageDefinitionId: p.id, metadata: LINTER },
      selections: [
        sel('Device', [[p.device, p.device]], ['id', 'name', 'description', 'deviceDriverId', 'configuration', 'active', 'statusSyncIntervalSeconds'], 'DeviceGatewayDevice'),
        sel('DeviceGatewayDevice', [[link, link]], ['id', 'deviceGatewayId', 'deviceId'], 'DeviceSubscription'),
        sel('DeviceSubscription', p.subscriptions.map(k => [`sims.${p.device}.${k}`, k]), ['id', 'name', 'description', 'configuration', 'deviceGatewayDeviceId', 'deviceSubscriptionTypeId', 'updateFrequencySeconds', 'publishLocalOnly'])
      ]
    };
  });
}

export const CREATE_DOC = 'mutation($d:[PackageDefinitionCreatePayloadInput!]!,$v:[PackageDefinitionVersionCreatePayloadInput!]!,$s:[PackageDefinitionSelectionCreatePayloadInput!]!){ createPackageDefinition(payload:$d){ id name } createPackageDefinitionVersion(payload:$v){ id version } createPackageDefinitionSelection(payload:$s){ id modelName } }';
export const createVars = defs => ({
  d: defs.map(x => ({ create: x.definition })),
  v: defs.map(x => ({ create: x.version })),
  s: defs.flatMap(x => x.selections.map(create => ({ create })))
});

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const defs = definitions();
  fs.mkdirSync(path.join(HERE, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(HERE, 'dist', 'packages.json'), JSON.stringify(defs, null, 2) + '\n');
  for (const x of defs) { console.log(`${x.definition.id} ${x.version.version}: ${x.selections.map(s => `${s.modelName} x${s.selected.length}`).join(', ')}  (${x.definition.name})`); }
  const at = process.argv.indexOf('--emit');
  if (at > 0) {
    const dir = process.argv[at + 1];
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'create-packages.graphql'), '# Creates every package definition (Package Builder). Then lint and export each in Fuuz.\n' + CREATE_DOC + '\n');
    fs.writeFileSync(path.join(dir, 'create-packages.variables.json'), JSON.stringify(createVars(defs), null, 1) + '\n');
    console.log(`wrote create-packages.graphql + .variables.json to ${dir}`);
  }
}
