#!/usr/bin/env node
/*
 * from-dev.mjs: writes a simulator's install compose (apps/<sim>/install/docker-compose.yml, what customers run)
 * from its development compose (apps/<sim>/docker-compose.yml), so the two stay the same simulator:
 *   - images only: `build:` goes, the image becomes ${SIM_IMAGE:-ghcr.io/fuuz-deployment/plant-sim-<sim>:<tag>}
 *   - the project is fuuz-sim-<sim> on the external plant-floor network
 *   - every simulator container gets the Connect to Fuuz settings (FUUZ_*): the shared gateway sims-gateway
 *     (gateway/install) and the sim's Fuuz package, from META below and fuuz/packages.json
 *   - no files from the repo: brokers get their configuration inline
 * Then it prints the $Sims lines for install.ps1 and the SIMS lines for install.sh.
 *
 *   node install/from-dev.mjs [sim …]      (from sims/; default: every sim in META)
 * Review the diff: a compose with something new (another bind mount, a new service kind) fails here on purpose.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const sims = path.join(here, '..');
const TAG = '0.3.0';
const REGISTRY = 'ghcr.io/fuuz-deployment';
/* the packages: fuuz/packages.json, plus the ones an app builds itself ({ package: { id, name, version } } in its own file) */
const OWN_PKG_FILES = [...fs.readdirSync(path.join(sims, 'apps')).flatMap(a => ['config.json', 'machines.json'].map(f => path.join(sims, 'apps', a, 'fuuz', f))),
  path.join(sims, 'fuuz', 'labels', 'config.json')].filter(f => fs.existsSync(f));
const PKGS = [...JSON.parse(fs.readFileSync(path.join(sims, 'fuuz', 'packages.json'), 'utf8')).packages,
  ...OWN_PKG_FILES.map(f => JSON.parse(fs.readFileSync(f, 'utf8')).package).filter(p => p && p.id && p.version)];

/* title (installer list, Start menu), short (Install-<short>.cmd), the Fuuz package and its dashboard, shared needs */
export const META = {
  'ai-datacenter': { title: 'AI data center (GB200 NVL72 pod)', short: 'AIDataCenter', pkg: 'simsAidc', name: 'Plant Sim AI Data Center', screen: 'plantSimAiDataCenterDashboard' },
  'enip-cheese': { title: 'Cheese plant (ControlLogix EtherNet/IP)', short: 'CheesePlant', pkg: 'simsCheese', screen: 'plantSimCheesePlantDashboard' },
  /* no Connect page (the feeders are not core sims): the QuestDB web console; the Fuuz packages are in apps/historian/fuuz* */
  'historian': { title: 'Plant historian (QuestDB)', short: 'Historian', ui: 9124, health: '/', open: '/', noFuuz: true },
  'i3x-packaging': { title: 'i3X packaging line (CESMII i3X)', short: 'i3XPackaging', pkg: 'simsI3x', name: 'Plant Sim i3X Packaging Line', screen: 'plantSimI3XPackagingLineDashboard' },
  'modbus-distillery': { title: 'Bourbon distillery (Modbus TCP)', short: 'Distillery', pkg: 'simsDistillery', screen: 'plantSimDistilleryDashboard' },
  'modbus-energy': { title: 'Energy meters and drive (Modbus TCP)', short: 'Energy', pkg: 'simsEnergy', screen: 'plantSimEnergyDashboard' },
  'modbus-fanuc-robot': { title: 'FANUC robot (Modbus TCP)', short: 'FanucRobot', pkg: 'simsRobot', screen: 'plantSimFanucRobotDashboard' },
  'mqtt-amr-fleet': { title: 'AMR fleet (VDA 5050 over MQTT)', short: 'AMRFleet', pkg: 'simsAmr', screen: 'plantSimAmrFleetDashboard', needs: ['broker'] },
  'mqtt-auto-plant': { title: 'Automotive assembly plant (MQTT)', short: 'AutoPlant', pkg: 'simsAutoPlant', screen: 'plantSimAutoAssemblyPlantDashboard' },
  'mqtt-factory': { title: 'MQTT factory (Sparkplug B, UNS)', short: 'MqttFactory', pkg: 'simsMqtt', screen: 'plantSimMqttFactoryDashboard', needs: ['broker'] },
  'mtconnect-cnc': { title: 'CNC machines (MTConnect)', short: 'MTConnectCNC', pkg: 'simsMtconnect', name: 'Plant Sim MTConnect CNCs', screen: 'plantSimFanucLatheDashboard' },
  'omron-nx': { title: 'Omron NX / NJ / CP2E (OPC UA + Modbus TCP)', short: 'Omron', pkg: 'simsOmron', screen: 'plantSimOmronFlowWrapperDashboard' },
  'opcua-aerospace': { title: 'Aerostructures plant (OPC UA)', short: 'Aerospace', pkg: 'simsAerospace', screen: 'plantSimAerospacePlantDashboard' },
  'coil-line': { title: 'Steel coil processing line (OPC UA)', short: 'CoilLine', pkg: 'simsCoilLine', name: 'Plant Sim Coil Line', screen: 'plantSimCoilLineDashboard' },
  'ecoat-line': { title: 'E-coat paint line (OPC UA)', short: 'EcoatLine', pkg: 'simsEcoat', name: 'Plant Sim E-coat Line', screen: 'plantSimEcoatLineDashboard' },
  'opcua-food-plant': { title: 'Food plant (OPC UA)', short: 'FoodPlant', pkg: 'simsFoodPlant', screen: 'plantSimFoodPlantDashboard' },
  'opcua-mes': { title: 'MES (OPC UA)', short: 'MES', pkg: 'simsMes', screen: 'plantSimMesDashboard' },
  'openprotocol-torque': { title: 'Torque controller (Open Protocol)', short: 'Torque', pkg: 'simsTorque', screen: 'plantSimTorqueStationDashboard' },
  's7-siemens': { title: 'Siemens S7 PLCs (S7comm + OPC UA)', short: 'SiemensS7', pkg: 'simsS7', screen: 'plantSimSiemensS7Dashboard' },
  'sap-ecc': { title: 'SAP ECC 6.0', short: 'SAPECC', pkg: 'simsSapEcc', name: 'Plant Sim SAP ECC' },
  /* no config UI: the OData service itself, health at /health, no Connect to Fuuz page */
  'sap-odata-mock': { title: 'SAP Gateway OData (production orders)', short: 'SAPOData', ui: 8122, health: '/health', open: '/sap/opu/odata/sap/ZPP_PRODORD_SRV/$metadata', noFuuz: true },
  'sap-s4hana': { title: 'SAP S/4HANA', short: 'SAPS4HANA', pkg: 'simsSapS4', name: 'Plant Sim SAP S-4HANA' /* no "/": the export names its file <name>@<version>.fuuz */ },
  /* the printer is the Labels app's target (fuuz/labels): its package has the print flows; the learner creates the device */
  'zpl-printer': { title: 'ZPL label printer', short: 'ZPLPrinter', pkg: 'simsLabels', name: 'Plant Sim Labels', screen: 'plantSimLabelDesigns' }
};

/* inline Mosquitto configuration: the dev composes mount it from the repo */
const MOSQUITTO = 'persistence true\\npersistence_location /mosquitto/data/\\nautosave_interval 60\\nlog_dest stdout\\nlog_type error\\nlog_type warning\\nlog_type notice\\nconnection_messages true\\nmax_queued_messages 10000\\nallow_anonymous true\\nlistener 1883\\n';

function convert(id) {
  const meta = META[id];
  if (!meta) { throw new Error(`${id}: not in META`); }
  const src = path.join(sims, 'apps', id, 'docker-compose.yml');
  let t = fs.readFileSync(src, 'utf8').replace(/\r\n/g, '\n');
  const p = PKGS.find(x => x.id === meta.pkg);
  const pkgName = meta.name || p?.name || '';
  const image = `\${SIM_IMAGE:-${REGISTRY}/plant-sim-${id}:${TAG}}`;

  /* body: drop the leading comment block and the trailing plant-floor network definition */
  t = t.replace(/^(#[^\n]*\n|\n)+/, '');
  t = t.replace(/\nnetworks:\n  plant-floor:\n    name: plant-floor\n    ipam: \{ config: \[ \{ subnet: 172\.30\.0\.0\/24 \} \] \}\n?$/, '\nnetworks:\n  plant-floor: { external: true }\n');
  if (!t.endsWith('networks:\n  plant-floor: { external: true }\n')) { throw new Error(`${id}: unexpected networks block at the end`); }

  /* images: build lines go, our images become the published one */
  t = t.replace(/^(\s*)build: \{[^\n]*\}\n/gm, '');
  if (/^\s*build:/m.test(t)) { throw new Error(`${id}: a multi-line build: block`); }
  t = t.replace(/^(\s*)image: plant-sim\/[\w.-]+:[\w.-]+\n/gm, (_, ind) => `${ind}image: ${image}\n${ind}pull_policy: missing\n`);
  if (!t.includes(image)) { throw new Error(`${id}: no plant-sim/ image to publish`); }

  /* brokers that mount their configuration from the repo get it inline */
  t = t.replace(/^    command: \["mosquitto", "-c", "\/mosquitto\/config\/[^"]+"\]\n/gm,
    `    command: ["sh", "-c", "printf '${MOSQUITTO}' > /tmp/mosquitto.conf && exec mosquitto -c /tmp/mosquitto.conf"]\n`);
  t = t.replace(/^      - \.\/mosquitto\/config:\/mosquitto\/config:ro\n/gm, '');
  t = t.replace(/^      - \.\/mosquitto\/certs:\/mosquitto\/certs:ro\n/gm, '');
  /* the shared broker (broker/install) replaces mqtt-factory's own */
  if (meta.needs?.includes('broker')) {
    t = t.replace(/^  mqtt-broker:\n(    [^\n]*\n|\n(?=    ))*/m, '');
    t = t.replace(/^    depends_on: \{ mqtt-broker: \{ condition: service_started \} \}\n/gm, '');
    t = t.replace(/^  mqtt-broker-data:\n/m, '');
    t = t.replace(/^\s+- "\$\{MQTT_BROKER_TLS_PORT[^\n]*\n/gm, '');
  }
  t = t.replace(/^services:\n\n+/m, 'services:\n');
  const binds = t.match(/^\s+- \.\.?\/[^\n]*/gm);
  if (binds) { throw new Error(`${id}: bind mounts from the repo: ${binds.join(', ')}`); }

  /* the Connect to Fuuz settings on every simulator container (the ones that run our image) */
  const services = t.split(/^(?=  [a-z0-9-]+:\n)/m);
  const addresses = [];
  t = services.map(block => {
    const isSim = !meta.noFuuz && (block.includes(image) || /^    <<: \*(?!fuuz)/m.test(block));
    if (!/^  [a-z0-9-]+:\n/.test(block) || !isSim) { return block; }
    const ip = block.match(/ipv4_address: (172\.30\.0\.\d+)/)?.[1];
    if (ip) { addresses.push(ip); }
    if (/^    environment:\n/m.test(block)) { return block.replace(/^    environment:\n/m, '    environment:\n      <<: *fuuz\n'); }
    if (/^    environment: \{/m.test(block)) { throw new Error(`${id}: inline environment map`); }
    return block.replace(/^(  [a-z0-9-]+:\n)/, '$1    environment:\n      <<: *fuuz\n');
  }).join('');
  /* anchors (x-logix: &logix) carry the image: the environments are still per service, done above */

  const ui = meta.ui ? [meta.ui] : [...t.matchAll(/"(?:\$\{SIMS_BIND:-127\.0\.0\.1\}:)?\$\{[A-Z0-9_]+:-(\d+)\}:8080"/g)].map(m => +m[1]);
  if (!ui.length) { throw new Error(`${id}: no UI port (…:8080)`); }
  const ports = [...new Set([...t.matchAll(/"(?:\$\{SIMS_BIND:-127\.0\.0\.1\}:)?\$\{[A-Z0-9_]+:-(\d+)\}:\d+(?:\/(?:tcp|udp))?"/g)].map(m => +m[1]))];

  const fuuz = [
    'x-fuuz: &fuuz',
    '  FUUZ_GATEWAY_NAME: sims-gateway',
    '  FUUZ_GATEWAY_URL: http://localhost:${GATEWAY_PORT:-5990}',
    '  FUUZ_GATEWAY_PROBE: http://sims-gateway:${GATEWAY_PORT:-5990}',
    `  FUUZ_PACKAGE_NAME: "${pkgName}"`,
    `  FUUZ_PACKAGE_VERSION: \${FUUZ_PACKAGE_VERSION:-${p?.version || ''}}`,
    '  FUUZ_PACKAGE_URL: ${FUUZ_PACKAGE_URL:-}',
    `  FUUZ_DASHBOARD_ROUTE: "${meta.screen ? `/${meta.pkg}/${meta.screen}` : ''}"`,
    '  FUUZ_ROLE: Plant Simulators',
    `  FUUZ_DEVICES: "${(p?.devices?.map(d => d.id) || [p?.device]).filter(Boolean).join(',')}"`,
    '  SIM_ALLOWED_ORIGINS: ${SIM_ALLOWED_ORIGINS:-}   # browser origins allowed to change the simulator (core/API.md § Access)',
    '  SIM_API_TOKEN: ${SIM_API_TOKEN:-}               # optional: changes then need this token',
    ''
  ].join('\n');

  const head = [
    `# ${meta.title} simulator: what the installer runs on a customer's computer. Images only, nothing to build.`,
    '# Generated from ../docker-compose.yml by sims/install/from-dev.mjs: change that file (or the generator), not this one.',
    '# The installer (sims/install) starts the shared gateway stack first (gateway.compose.yml, project fuuz-sims-gateway)' + (meta.needs ? `,\n# and ${meta.needs.map(n => `the shared ${n === 'broker' ? 'MQTT broker (broker.compose.yml, project fuuz-sims-broker)' : n}`).join(', ')}` : '') + ',',
    '# then downloads this one file and starts it:',
    '#',
    '#   docker network create --subnet 172.30.0.0/24 plant-floor     (once, shared by the gateway and every simulator)',
    `#   docker compose -p fuuz-sim-${id} up -d`,
    meta.noFuuz ? `#   then http://localhost:${ui[0]}${meta.health} answers when it is up` : `#   then open http://localhost:${ui[0]}/#connect for the Connect to Fuuz steps`,
    '#',
    '# The simulator joins the shared gateway (sims-gateway, http://localhost:5990) on the plant-floor network: the Fuuz',
    "# package's devices are bound to that gateway name and to the fixed plant-floor addresses below, so nothing is",
    "# configured by hand. `down -v` resets the simulator's settings; the gateway's pairing is not here.",
    '',
    `name: fuuz-sim-${id}`,
    '',
    ''
  ].join('\n');

  const out = path.join(sims, 'apps', id, 'install', 'docker-compose.yml');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, head + (meta.noFuuz ? '' : fuuz + '\n') + t);
  return { id, ...meta, ui: ui[0], ports, addresses };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const ids = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(META);
  const done = ids.map(convert);
  console.log('\n# install.ps1 $Sims');
  for (const s of done) {
    const needs = (s.needs ? `; Needs = @(${s.needs.map(n => `'${n}'`).join(', ')})` : '') + (s.health ? `; Health = '${s.health}'; Open = '${s.open}'` : '');
    console.log(`  '${s.id}' = @{ Title = '${s.title}'; Ui = ${s.ui}; Ports = @(${s.ports.join(', ')}); Short = '${s.short}'${needs} }`);
  }
  console.log('\n# install.sh SIMS');
  for (const s of done) { console.log(`${s.id}|${s.title}|${s.ui}|${s.ports.join(' ')}|${(s.needs || []).join(' ')}|${s.health || ''}|${s.open || ''}`); }
}
