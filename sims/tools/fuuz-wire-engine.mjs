/*
 * fuuz-wire-engine.mjs: Fuuz devices and subscriptions for the plant-sim engine (sim/ in this repo, also the
 * fuuz-sim single executable), one device per shipped plant type, appended to fuuz-wire.mjs's DEVICES.
 *
 * The engine runs on the host (the executable, or the Docker stack's plant-sim service, which publishes 4850), not on
 * the plant-floor network, so the gateway reaches it at host.docker.internal: Docker Desktop resolves that name, and the
 * shared gateway compose maps it to the host on Linux (sims/gateway/install/docker-compose.yml, extra_hosts).
 *
 * One device per plant type, so a package installs only the subscriptions of the plant it is for: the engine serves
 * one plant at a time, and a subscription to a plant that is not running would only report BadNodeIdUnknown. The node
 * ids are resolved offline from the repo's profiles and bindings (sim/src/plant.mjs, size S), so no running sim is
 * needed, and a renamed path fails the tests here, not in the tenant.
 *
 * The gateway opens one OPC UA session per subscription, so each plant gets a representative set, as the other
 * simulators do: per machine its state, good and scrap counts and its first process signal (3 to 4 x the machines at
 * size S, 16 to 28 nodes). Subscription ids are sims.<device>.<key>; the keys are what fuuz/dashboards/engine.mjs shows.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPlant } from '../../sim/src/plant.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const ENGINE_ENDPOINT = 'opc.tcp://host.docker.internal:4850/UA/PlantSim';
export const ENGINE_SIZE = 'S';

/* [plant type, device and package id, short name for packages, screens and routes (no "/" or "&": the export names files from it)] */
export const ENGINE_PLANTS = [
  ['aerospace', 'simsEngineAerospace', 'Aerospace Structures'],
  ['food-beverage', 'simsEngineFoodBeverage', 'Food and Beverage'],
  ['metal-fab', 'simsEngineMetalFab', 'Metal Fabrication'],
  ['plastics-molding', 'simsEnginePlasticsMolding', 'Injection Moulding'],
  ['steel-mill', 'simsEngineSteelMill', 'Steel Mini-mill'],
  ['steel-processing', 'simsEngineSteelProcessing', 'Steel Coil Processing']
].map(([plantType, id, name]) => ({ plantType, id, name }));

const UNIT = { degC: '°C', degF: '°F' };
export const unitOf = t => UNIT[t.unit] || t.unit || '';
const keyOf = code => code.replace(/[^A-Za-z0-9]/g, '');

/*
 * The representative nodes of one plant type: [{ key, nodeId, machine, machineName, role, tag }], role being
 * state | good | scrap | signal. Machines in tree order.
 */
export function engineNodes(plantType, size = ENGINE_SIZE) {
  const { plant } = loadPlant(REPO, plantType, size);
  const out = [];
  for (const m of plant.machines) {
    const tags = plant.tags.filter(t => t.workunit === m.code);
    const own = (signal, role, suffix) => {
      const t = tags.find(x => !x.module && x.signal === signal);
      if (t) { out.push({ key: `${keyOf(m.code)}_${suffix}`, nodeId: t.nodeId, machine: m.code, machineName: m.name, role, tag: t }); }
    };
    own('Status/StateName', 'state', 'State');
    own('Status/GoodCount', 'good', 'Good');
    own('Status/ScrapCount', 'scrap', 'Scrap');
    /* the machine's own first process value (its archetype lists the defining signal first) */
    const sig = tags.find(x => !x.module && !x.standard && x.class === 'PROCESS' && x.subscription === 'A');
    if (sig) { out.push({ key: `${keyOf(m.code)}_${keyOf(sig.signal)}`, nodeId: sig.nodeId, machine: m.code, machineName: m.name, role: 'signal', tag: sig }); }
  }
  return { plant, nodes: out };
}

const describe = n => n.role === 'signal' ? `${n.machineName}: ${n.tag.signal}${unitOf(n.tag) ? ' (' + unitOf(n.tag) + ')' : ''}`
  : `${n.machineName}: ${{ state: 'machine state', good: 'good count', scrap: 'scrap count' }[n.role]}`;

export const engineDevices = sub => ENGINE_PLANTS.map(p => ({
  id: p.id, name: `sims: plant-sim engine, ${p.name} (OPC UA)`, driver: 'opcuaClient',
  description: `The plant-sim engine (fuuz-sim executable or the Docker stack) running the ${p.plantType} plant type at size ${ENGINE_SIZE}, on this computer: ${ENGINE_ENDPOINT}.`,
  configuration: { endpoint: ENGINE_ENDPOINT, applicationName: 'FuuzDeviceGateway', securityMode: 'None', securityPolicy: 'None' },
  plantType: p.plantType,
  async subscriptions() {
    return engineNodes(p.plantType).nodes.map(n => ({
      t: { id: n.key },
      row: sub(p.id, n.key, `${p.name} ${n.tag.path}`, 'nodeValues', { nodes: [n.nodeId], storeAndForward: false, continuousValues: true }, describe(n))
    }));
  }
}));

/*
 * node tools/fuuz-wire-engine.mjs --write-packages   rewrites the simsEngine* entries of fuuz/packages.json from the
 * nodes above, keeping each one's version and notes (bump the version yourself when the selection changes).
 */
export function packageEntries(existing = []) {
  return ENGINE_PLANTS.map(p => {
    const { nodes } = engineNodes(p.plantType);
    const machines = [...new Set(nodes.map(n => n.machine))];
    const old = existing.find(x => x.id === p.id);
    return {
      id: p.id, name: 'Plant Sim Engine ' + p.name, version: old?.version || '1.0.0',
      versionNotes: old?.versionNotes || `1.0.0: first release. The plant-sim engine (fuuz-sim executable or the Docker stack) running the ${p.plantType} plant type at size ${ENGINE_SIZE}, over OPC UA at host.docker.internal:4850, with ${nodes.length} node subscriptions and a live dashboard.`,
      description: `The plant-sim engine on this computer running the ${p.plantType} plant type at size ${ENGINE_SIZE} (fuuz-sim, or the Docker stack): the opcuaClient device ${p.id} at ${ENGINE_ENDPOINT} and ${nodes.length} node subscriptions across ${machines.join(', ')} (state, good and scrap counts, and each machine's first process value). Start the engine with this plant type before installing.`,
      tags: ['opcua', 'plant-sim', 'engine', p.plantType, 'simulator'],
      devices: [{ id: p.id, subscriptions: nodes.map(n => n.key) }]
    };
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]) && process.argv.includes('--write-packages')) {
  const fs = await import('node:fs');
  const f = path.join(REPO, 'sims', 'fuuz', 'packages.json');
  const cfg = JSON.parse(fs.readFileSync(f, 'utf8'));
  const entries = packageEntries(cfg.packages);
  cfg.packages = [...cfg.packages.filter(x => !entries.some(e => e.id === x.id)), ...entries];
  fs.writeFileSync(f, JSON.stringify(cfg, null, 2) + '\n');
  console.log('wrote ' + entries.length + ' simsEngine entries to ' + f);
}
