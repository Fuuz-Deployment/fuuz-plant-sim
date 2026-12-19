/* Wires the e-coat module into the tenant the way the plant sim's own tools wired the coil line (device plantSimOpcua, link plant-sim-gateway.plantSimOpcua,
 * subscriptions ps.<unit>.<module>.<signal> of type nodeValues at 1 s):
 *   - Device ecoatSimOpcua (driver opcuaClient) pointing at the module's endpoint on the compose network
 *   - the gateway link plant-sim-gateway.ecoatSimOpcua
 *   - one DeviceSubscription per tag in tags.json (the Sim control tags are left out)
 * node wire-tenant.cjs                      dry run   |   --apply   writes   |   --endpoint opc.tcp://host.docker.internal:4870/UA/PlantSim
 * Do this only once the module is running and reachable from the gateway container: subscriptions to a server the gateway cannot reach just error. Idempotent. */
const fs = require('fs'), path = require('path');
// The tenant GraphQL helper lives with the MES app (csFuuz/fuuz-isa95-mes, screens/processConfiguration/seed/tenant.cjs). Point TENANT_HELPER at it.
if (!process.env.TENANT_HELPER) { console.error('Set TENANT_HELPER to the path of fuuz-isa95-mes/.../processConfiguration/seed/tenant.cjs (it supplies gql and the tenant credentials).'); process.exit(1); }
const { gql } = require(path.resolve(process.env.TENANT_HELPER));
const APPLY = process.argv.includes('--apply');
if (APPLY && process.env.ECOAT_ALLOW_TENANT_WRITES !== '1') { console.error('--apply writes to the tenant. Set ECOAT_ALLOW_TENANT_WRITES=1 as well to confirm. Nothing was written.'); process.exit(1); }
const ei = process.argv.indexOf('--endpoint');
const ENDPOINT = ei > 0 ? process.argv[ei + 1] : 'opc.tcp://host.docker.internal:4870/UA/PlantSim';
const tags = JSON.parse(fs.readFileSync(path.join(__dirname, 'tags.json'), 'utf8')).filter(t => t.unit !== 'Sim');
const nodes = (c) => c.edges.map(e => e.node);
const have = (model, id) => gql(`query($i:String!){ x: ${model}(first:1, where:{id:{_eq:$i}}){ edges{ node{ id } } } }`, { i: id }).x.edges.length > 0;
const make = (model, row) => gql(`mutation($p:[${model[0].toUpperCase() + model.slice(1)}CreatePayloadInput!]!){ create${model[0].toUpperCase() + model.slice(1)}(payload:$p){ id } }`, { p: [{ create: row }] });
const out = { device: 0, link: 0, subs: 0, kept: 0 };

if (!have('device', 'ecoatSimOpcua')) { if (APPLY) make('device', { id: 'ecoatSimOpcua', name: 'e-coat sim OPC UA', description: 'E-coat line module for the plant sim (plantsim/ecoat-sim.mjs in processConfiguration); same convention as plantSimOpcua.', deviceDriverId: 'opcuaClient', active: true, statusSyncIntervalSeconds: 60, configuration: { endpoint: ENDPOINT, applicationName: 'FuuzDeviceGateway', securityMode: 'None', securityPolicy: 'None' } }); out.device++; } else out.kept++;
if (!have('deviceGatewayDevice', 'plant-sim-gateway.ecoatSimOpcua')) { if (APPLY) make('deviceGatewayDevice', { id: 'plant-sim-gateway.ecoatSimOpcua', deviceGatewayId: 'plant-sim-gateway', deviceId: 'ecoatSimOpcua' }); out.link++; } else out.kept++;
const existing = new Set(nodes(gql('{ deviceSubscription(first:1000, where:{deviceGatewayDeviceId:{_eq:"plant-sim-gateway.ecoatSimOpcua"}}){ edges{ node{ id } } } }').deviceSubscription).map(n => n.id));
tags.forEach(t => {
  const id = 'ps.' + [t.unit, t.module, t.name].filter(Boolean).join('.');
  if (existing.has(id)) { out.kept++; return; }
  if (APPLY) make('deviceSubscription', { id, name: t.path, description: (t.unitText ? t.unitText + ', ' : '') + t.signalType + (t.min != null ? ', range ' + t.min + ' to ' + t.max : ''), configuration: { nodes: [t.nodeId], storeAndForward: false, continuousValues: false }, deviceGatewayDeviceId: 'plant-sim-gateway.ecoatSimOpcua', deviceSubscriptionTypeId: 'nodeValues', updateFrequencySeconds: 1 });
  out.subs++;
});
console.log((APPLY ? 'APPLIED' : 'DRY RUN') + ': device ' + out.device + ', gateway link ' + out.link + ', subscriptions ' + out.subs + ' to create (' + tags.length + ' tags), ' + out.kept + ' already there; endpoint ' + ENDPOINT);
