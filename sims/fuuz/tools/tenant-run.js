/*
 * tenant-run.js: apply a plan from tenant-plan.mjs in a signed-in Fuuz tab (paste into the page, or run through a
 * browser tool). Uses the page's own session for the application API; nothing is printed but ids.
 *
 *   await runPlan('http://127.0.0.1:8765/plan.json', { api: 'https://api.<tenant host>/application', token })
 *
 * Steps, each skipped when its records exist: modules → devices → gateway links → subscriptions (created only, never
 * updated; a null topic stops the run) → data models (created and deployed once) → flows (create, then a new minor version, deployed with the previous ones
 * stopped; Edge flows bound to the gateway) → screens (create, new minor version, deploy) → access (routes, role
 * menu, policy). Returns a log.
 */
window.runPlan = async function runPlan(url, { gq }) {
  const plan = await (await fetch(url)).json();
  const log = [];
  const one = async (model, id, fields = 'id') => (await gq(`query($id:String){ ${model}(where:{id:{_eq:$id}}, first:1){ edges{ node{ ${fields} } } } }`, { id }))[model].edges[0]?.node;
  const q = async (model, where, fields) => {
    const r = await gq(`query($w:${model[0].toUpperCase() + model.slice(1)}WhereInput){ ${model}(where:$w, first:500){ edges{ node{ ${fields} } } } }`, { w: where });
    return r[model].edges.map(e => e.node);
  };
  const exists = async (model, ids) => new Set((await q(model, { id: { _in: ids } }, 'id')).map(n => n.id));
  const create = (M, rows, fields = 'id') => (rows.length ? gq(`mutation($p:[${M}CreatePayloadInput!]!){ create${M}(payload:$p){ ${fields} } }`, { p: rows.map(create => ({ create })) }) : null);
  const bump = numbers => {
    const v = numbers.map(n => n.split('.').map(Number)).sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]).pop();
    return v ? `${v[0]}.${v[1] + 1}.0` : '1.0.0';
  };

  /* modules */
  const mods = await exists('module', plan.modules);
  const newMods = plan.modules.filter(m => !mods.has(m));
  if (newMods.length) { await create('Module', newMods.map(id => ({ id, name: id, description: 'Plant simulator: ' + id, moduleGroupId: 'plantSimulators' }))); log.push('modules +' + newMods.join(',')); }

  /* wire */
  const devs = await exists('device', plan.wire.devices.map(d => d.id));
  await create('Device', plan.wire.devices.filter(d => !devs.has(d.id)));
  const links = await exists('deviceGatewayDevice', plan.wire.links.map(l => l.id));
  await create('DeviceGatewayDevice', plan.wire.links.filter(l => !links.has(l.id)));
  const subs = await exists('deviceSubscription', plan.wire.subscriptions.map(s => s.id));
  const newSubs = plan.wire.subscriptions.filter(s => !subs.has(s.id));
  if (newSubs.length) {
    const r = await create('DeviceSubscription', newSubs, 'id fullyQualifiedTopicName');
    const bad = r.createDeviceSubscription.filter(s => !s.fullyQualifiedTopicName);
    if (bad.length) { throw new Error('null topic: ' + bad.map(s => s.id).join(',')); }
  }
  log.push(`wire: devices +${plan.wire.devices.filter(d => !devs.has(d.id)).length}, links +${plan.wire.links.filter(l => !links.has(l.id)).length}, subscriptions +${newSubs.length}`);

  /* data models: created and deployed once, never changed here (a new field is a new version, by hand) */
  for (const m of plan.dataModels || []) {
    if (await one('dataModel', m.dataModel.id)) { log.push(`data model ${m.dataModel.id} exists`); continue; }
    const { id, name, description, dataModelKindId } = m.dataModel;
    await create('DataModel', [{ id, name, description, dataModelKindId }]);
    const v = await create('DataModelVersion', [{ dataModelId: id, number: m.version.number, description: m.version.description, dataModelTypeId: m.version.dataModelTypeId, modelDefinition: m.version.modelDefinition }]);
    const vid = v.createDataModelVersion[0].id;
    await gq('mutation($p:[DeployDataModelVersionPayloadInput!]!){ deployDataModelVersion(payload:$p){ id } }', { p: [{ dataModelVersionId: vid, mappingExpression: '$' }] });
    /* the flows below query and write it: wait until it is deployed (provisioning takes a few seconds) */
    let st = '';
    for (let i = 0; i < 40 && st !== 'deployed'; i++) {
      await new Promise(r => setTimeout(r, 1500));
      st = (await q('dataModelDeployment', { dataModelVersionId: { _eq: vid } }, 'dataModelDeploymentStatusId'))[0]?.dataModelDeploymentStatusId || '';
      if (st === 'errored') { throw new Error(`data model ${id}: deployment errored`); }
    }
    if (st !== 'deployed') { throw new Error(`data model ${id}: not deployed after 60 s (${st || 'no deployment'})`); }
    log.push(`data model ${id} 1 deployed`);
  }

  /* flows */
  for (const f of plan.flows) {
    if (!(await one('dataFlow', f.id))) {
      await create('DataFlow', [{ id: f.id, name: f.name, description: f.description, dataFlowTypeId: f.type, moduleId: f.moduleId, active: true, logLevelId: 'Info' }]);
    }
    const number = bump((await q('dataFlowVersion', { dataFlowId: { _eq: f.id } }, 'number')).map(v => v.number));
    const v = await create('DataFlowVersion', [{ dataFlowId: f.id, number, description: f.description.split('.')[0], flow: { id: f.id, name: f.name, version: number, type: f.type, nodes: f.nodes } }]);
    await gq('mutation($p:[DeployDataFlowVersionPayloadInput!]!){ deployDataFlowVersion(payload:$p){ id } }', { p: [{ dataFlowVersionId: v.createDataFlowVersion[0].id, forceStopPreviousVersions: true }] });
    if (f.bindToGateway) {
      const bid = `${plan.gateway}.${f.id}`;
      if (!(await one('deviceGatewayDataFlow', bid))) { await create('DeviceGatewayDataFlow', [{ id: bid, deviceGatewayId: plan.gateway, dataFlowId: f.id }]); }
    }
    log.push(`flow ${f.id} ${number}`);
  }

  /* screens */
  for (const s of plan.screens) {
    if (!(await one('screen', s.id))) { await create('Screen', [{ id: s.id, name: s.name, description: s.description, moduleId: s.moduleId, active: true }]); }
    const number = bump((await q('screenVersion', { screenId: { _eq: s.id } }, 'number')).map(v => v.number));
    const v = await create('ScreenVersion', [{ screenId: s.id, number, description: 'Live device dashboard', design: s.design }]);
    await gq('mutation($p:[DeployScreenVersionPayloadInput!]!){ deployScreenVersion(payload:$p){ id } }', { p: [{ screenVersionId: v.createScreenVersion[0].id }] });
    log.push(`screen ${s.id} ${number}`);
  }

  /* access: routes (only the missing ones), role menu, policy */
  if (plan.access) {
    const routeIds = [...plan.access.matchAll(/id:"([^"]+)",title:/g)].map(m => m[1]);
    const have = await exists('route', routeIds);
    let doc = plan.access;
    if (routeIds.length && routeIds.every(id => have.has(id))) { doc = doc.replace(/routes:createRoute\(payload:\[.*?\]\)\{id\}/s, ''); }
    else if (routeIds.some(id => have.has(id))) { throw new Error('some routes exist, some do not: ' + routeIds.join(',')); }
    await gq(doc);
    log.push('access: routes ' + routeIds.filter(id => !have.has(id)).join(',') + ', role menu, policy');
  }
  return log;
};
