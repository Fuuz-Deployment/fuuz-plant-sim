/*
 * amr-package.mjs: the AMR package's own records from their sources, for refresh-packages.mjs: the mission data models with
 * their number sequence and policy (amr-missions.mjs), the mission flows (amr-flow.mjs), the screen (build.mjs), and the
 * subscriptions those flows start from. A flow or screen that changes gets a new version, with an id made from its content.
 */
import { createHash } from 'node:crypto';
import { DEVICES } from './devices.mjs';
import { screen } from './build.mjs';
import { AMR_FLOWS, ACK_SUBSCRIPTION, NEED_SUBSCRIPTION } from './amr-flow.mjs';
import { MODELS, SEQUENCE, MISSION_POLICY } from './amr-missions.mjs';

export const AMR_PACKAGE = 'simsAmr';
const plain = x => JSON.parse(JSON.stringify(x));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const hash = x => createHash('sha1').update(JSON.stringify(x)).digest('hex');
const uuid = h => [h.slice(0, 8), h.slice(8, 12), '5' + h.slice(13, 16), 'a' + h.slice(17, 20), h.slice(20, 32)].join('-');
const minor = v => { const [a, b] = v.split('.'); return `${a}.${Number(b) + 1}.0`; };

/* the HTTP Client device of earlier versions: everything goes over MQTT now */
const RETIRED = 'simsAmrFleetRest';
const current = rows => rows.filter(x => ![x.id, x.deviceId].some(v => v === RETIRED || String(v).endsWith('.' + RETIRED)));

export function amrData(data) {
  for (const e of data.data) { e.payload = current(e.payload); }
  /* data models: a changed one becomes the next version, and Fuuz moves the records over as they are ("$") */
  data.dataModels = MODELS.map(m => {
    const old = data.dataModels.find(x => x.header.id === m.header.id), definition = plain(m.definition);
    if (old && same(old.version.modelDefinition, definition)) { return { ...old, header: m.header }; }
    const number = String(Number(old?.version.number ?? 0) + 1), id = uuid(hash([number, definition]));
    return { header: m.header, version: { id, number, dataModelId: m.header.id, modelDefinition: definition, dataModelTypeId: 'transactional' }, migration: '$',
      migrations: [...(old?.migrations ?? []), { dataModelVersionId: id, dataModelVersion: { number }, mappingExpression: '$' }] };
  });
  for (const f of AMR_FLOWS) {
    const i = data.dataFlows.findIndex(x => x.header.id === f.id), old = data.dataFlows[i], nodes = plain(f.flow().nodes);
    if (old && same(old.version.flow.nodes, nodes) && old.header.description === f.description) { continue; }
    const number = old ? minor(old.version.number) : '1.0.0', id = 'c' + hash([f.id, number, nodes]).slice(0, 24);
    const next = { header: { id: f.id, name: f.id, description: f.description, active: true, substitutesDataFlowId: null, dataFlowTypeId: f.typeId, logLevelId: 'Info', mcpToolConfiguration: null, moduleId: f.moduleId, _customFields: { _externalId: null } },
      version: { id, number, description: f.description, dataFlowId: f.id, flow: { id, name: f.id, version: number, type: f.typeId, nodes }, diagram: null } };
    data.dataFlows.splice(old ? i : data.dataFlows.length, old ? 1 : 0, next);
  }
  const amr = DEVICES.find(d => d.package === AMR_PACKAGE), s = data.screens.find(x => x.header.id === amr.screenId), design = plain(screen(amr));
  if (!same(s.version.design, design)) { s.version = { ...s.version, design, number: minor(s.version.number) }; s.version.id = 'c' + hash([s.version.number, design]).slice(0, 24); }

  const put = (modelName, row, before, metadata = {}) => {
    let e = data.data.find(x => x.modelName === modelName);
    if (!e) { e = { api: 'application', modelName, payload: [], metadata }; data.data.splice(data.data.findIndex(x => x.modelName === before), 0, e); }
    const i = e.payload.findIndex(x => x.id === row.id);
    if (i < 0) { e.payload.push(row); } else { e.payload[i] = row; }
  };
  put('Sequence', SEQUENCE, 'Route', { insertEarly: true });
  put('AccessControlPolicy', MISSION_POLICY.policy);
  put('AccessControlPolicyGroupAccessControlPolicy', MISSION_POLICY.join);
}

/* the subscriptions the package lists, with the one the robots' requests arrive on */
export function amrSubscriptions(list) {
  const steps = list.find(s => s.id === ACK_SUBSCRIPTION);
  const need = { ...plain(steps), id: NEED_SUBSCRIPTION, name: steps.name.replace(/-steps$/, '-needs'), description: 'Fleet manager: a robot asks for its next mission; starts the flow simsAmrMissionNeed' };
  need.configuration.topics = steps.configuration.topics.map(t => t.replace(/-steps$/, '-needs'));
  return [...list.filter(s => s.id !== NEED_SUBSCRIPTION), need];
}

/* the package definition selects every record the package carries */
export function amrSelections(definition, data) {
  const all = definition.packageDefinitionSelections, version = definition.packageDefinitionVersion.id;
  const add = (modelName, fields, next, before) => {
    if (all.some(s => s.modelName === modelName)) { return; }
    all.push({ id: `${version}_${modelName}`, api: 'application', modelName, selected: [], fields: [...fields, '_customFields._externalId'].map(name => ({ name })),
      metadata: { dataTransform: '$', viewFields: [{ id: 'id', label: 'id' }, { id: 'name', label: 'name' }], labelField: 'name', insertBefore: [{ modelName: next }] }, packageDefinitionVersionId: version });
    if (before) { all.find(s => s.modelName === before).metadata.insertBefore = [{ modelName }]; }
  };
  for (const s of all) { s.selected = current(s.selected); }
  add('DataModel', ['id', 'name', 'description', 'dataModelKindId'], 'DataFlow');
  add('Sequence', ['id', 'name', 'type', 'increment', 'prefix', 'suffix', 'zeroPadding'], 'DataModel', 'Module');
  const pick = (modelName, rows) => { all.find(s => s.modelName === modelName).selected = rows; };
  pick('DataModel', data.dataModels.map(m => ({ id: m.header.id, label: m.header.name })));
  pick('Sequence', [{ id: SEQUENCE.id, label: SEQUENCE.name }]);
  pick('DataFlow', data.dataFlows.map(f => ({ id: f.header.id, label: f.header.name })));
  for (const model of ['AccessControlPolicy', 'AccessControlPolicyGroupAccessControlPolicy']) { pick(model, data.data.find(e => e.modelName === model).payload.map(p => ({ id: p.id, label: p.id }))); }
}
