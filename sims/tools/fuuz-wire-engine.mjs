/*
 * fuuz-wire-engine.mjs: representative OPC UA nodes of the plant-sim engine (sim/ in this repo, also the fuuz-sim single
 * executable) per shipped plant type, as a gateway reads them. Used by engine-e2e.mjs and
 * fuuz/native/test/engine.test.mjs. There is no Fuuz package for the engine.
 *
 * The engine runs on the host, not on the plant-floor network, so the gateway reaches it at host.docker.internal: Docker
 * Desktop resolves that name, and the shared gateway compose maps it to the host on Linux
 * (sims/gateway/install/docker-compose.yml, extra_hosts). The node ids are resolved offline from the repo's profiles
 * (sim/src/plant.mjs, size S): per machine its state, good and scrap counts and its first process signal (3 to 4 x the
 * machines, 16 to 28 nodes; the gateway opens one OPC UA session per subscription).
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPlant } from '../../sim/src/plant.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const ENGINE_ENDPOINT = 'opc.tcp://host.docker.internal:4850/UA/PlantSim';
const ENGINE_SIZE = 'S';

export const ENGINE_PLANTS = ['aerospace', 'food-beverage', 'metal-fab', 'plastics-molding', 'steel-mill', 'steel-processing'].map(plantType => ({ plantType }));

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
