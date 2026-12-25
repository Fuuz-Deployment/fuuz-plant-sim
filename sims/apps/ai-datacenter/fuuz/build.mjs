#!/usr/bin/env node
/*
 * build.mjs: every Fuuz record the AI data center package needs, from config.json + src/points.mjs + shape.jsonata.
 *
 *   node build.mjs            writes dist/fuuz-aidc.json
 *
 *   devices        simsAidcModbus (modbusTCP: the EPMS / BMS gateway, unit 1), simsAidcPrometheus (HTTP Client),
 *                  simsAidcIngestServer (HTTP Server on the gateway) + simsAidcIngestClient (posts into it)
 *   subscriptions  9 modbusValues blocks on simsAidcModbus (sims.simsAidcModbus.<block>, continuousValues), and one
 *                  httpEndpoint on the ingest server (sims.simsAidcIngestServer.gpu)
 *   flow           simsAidcPoll (Edge, on the gateway): schedule → GET Prometheus /api/v1/query → shape → POST
 *                  the snapshot to the ingest endpoint (why the edge flow posts by itself: mtconnect-cnc/fuuz/README)
 * sims/tools/fuuz-wire.mjs imports the Modbus device from here, so there is one definition.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ingestHealthFlow, ingestHealthEndpoints } from '../../../tools/fuuz-ingest-health.mjs';
import { reason, postTry } from '../../../tools/fuuz-reason.mjs';
import { BLOCKS, SETPOINTS, HOLDING_BASE, blockLength } from '../src/points.ts';
import { RACKS, TRAYS, GPUS_PER_TRAY, hostName } from '../src/model.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const cfg = JSON.parse(fs.readFileSync(path.join(HERE, 'config.json'), 'utf8'));
const GW = cfg.gateway;
const LOG = { executionStarted: false, executionSucceeded: false, executionFailed: true, enableTraceLogging: false };
const q = s => JSON.stringify(s);
const DESC = 'Equipment simulator AI data center package (sims/apps/ai-datacenter/fuuz).';
export const MODBUS = cfg.modbus.deviceId, PROM = cfg.prometheus.deviceId;
export const INGEST_SERVER = 'simsAidcIngestServer', INGEST_CLIENT = 'simsAidcIngestClient', FLOW_POLL = 'simsAidcPoll';

/* the PromQL the edge flow sends: every GPU's temperature, utilisation, power, clocks event reasons and last XID,
   plus the Slurm exporter (one call, one JSON vector) */
export const PROMQL = '{__name__=~"DCGM_FI_DEV_GPU_TEMP|DCGM_FI_DEV_GPU_UTIL|DCGM_FI_DEV_POWER_USAGE|DCGM_FI_DEV_CLOCKS_EVENT_REASONS|DCGM_FI_DEV_XID_ERRORS|slurm_queue_running|slurm_queue_pending|slurm_gpus_alloc|slurm_gpus_total|slurm_nodes_drain"}';
export const GPU_KEYS = [];
for (let r = 0; r < RACKS; r++) { for (let t = 0; t < TRAYS; t++) { for (let g = 0; g < GPUS_PER_TRAY; g++) { GPU_KEYS.push(`${hostName(r, t)}:${g}`); } } }

/* Modbus register blocks, one subscription each (Fuuz reads unit 1: the consolidated map) */
const RACK_BLOCKS = BLOCKS.filter(b => b.key.startsWith('rack'));
const CRAH_BLOCKS = BLOCKS.filter(b => b.key.startsWith('crah'));
export const MODBUS_BLOCKS = [
  ...BLOCKS.filter(b => !b.key.startsWith('rack') && !b.key.startsWith('crah')).map(b => ({ key: b.key, registerType: 'Input Register', address: b.base, length: blockLength(b), description: `${b.name}: input registers ${b.base}+${blockLength(b)} (unit ${b.unit} on its own)` })),
  { key: 'racks', registerType: 'Input Register', address: RACK_BLOCKS[0].base, length: RACK_BLOCKS.at(-1).base + blockLength(RACK_BLOCKS.at(-1)) - RACK_BLOCKS[0].base, description: 'Racks R01-R04: input registers 500+76 (20 words per rack)' },
  { key: 'crahs', registerType: 'Input Register', address: CRAH_BLOCKS[0].base, length: CRAH_BLOCKS.at(-1).base + blockLength(CRAH_BLOCKS.at(-1)) - CRAH_BLOCKS[0].base, description: 'CRAH-1 and CRAH-2: input registers 600+41 (CRAH-2 at 630)' },
  { key: 'setpoints', registerType: 'Holding Register', address: HOLDING_BASE, length: SETPOINTS.length, description: 'Setpoints and commands: holding registers 1000+9 (CDU supply, DP, CRAH air, FWS, GPU power cap, CDU enables, alarm reset)' }
];
export const modbusDevice = () => ({ id: MODBUS, name: cfg.modbus.name, driver: 'modbusTCP', configuration: { host: cfg.modbus.host, port: cfg.modbus.port, scanRateSeconds: cfg.modbus.scanRateSeconds } });
export const modbusSubscription = b => ({
  id: `sims.${MODBUS}.${b.key}`, name: `${b.registerType} ${b.address}+${b.length}`, description: b.description,
  deviceGatewayDeviceId: `${GW}.${MODBUS}`, deviceSubscriptionTypeId: 'modbusValues', updateFrequencySeconds: 1, publishLocalOnly: false,
  configuration: { address: b.address, length: b.length, registerType: b.registerType, swapEndianness: false, storeAndForward: false, continuousValues: true }
});

export function build() {
  const md = modbusDevice();
  const devices = [
    { id: MODBUS, name: md.name, deviceDriverId: 'modbusTCP', active: true, statusSyncIntervalSeconds: 60, description: DESC, configuration: md.configuration },
    { id: PROM, name: cfg.prometheus.name, deviceDriverId: 'HTTPClient', active: true, statusSyncIntervalSeconds: 60, description: DESC, configuration: { baseUrl: cfg.prometheus.baseUrl, headers: { Accept: 'application/json' } } },
    { id: INGEST_SERVER, name: 'sims: AI pod ingest (HTTP Server on the gateway)', deviceDriverId: 'HTTPServer', active: true, statusSyncIntervalSeconds: 60, description: DESC, configuration: { port: cfg.ingest.port, endpoints: ingestHealthEndpoints(), requestSizeLimit: '1mb' } },
    { id: INGEST_CLIENT, name: 'sims: AI pod ingest client (posts into the HTTP Server)', deviceDriverId: 'HTTPClient', active: true, statusSyncIntervalSeconds: 60, description: DESC, configuration: { baseUrl: `http://127.0.0.1:${cfg.ingest.port}`, headers: { 'Content-Type': 'application/json' } } }
  ];
  const links = devices.map(d => ({ id: `${GW}.${d.id}`, deviceGatewayId: GW, deviceId: d.id }));
  const subscriptions = [
    ...MODBUS_BLOCKS.map(modbusSubscription),
    { id: `sims.${INGEST_SERVER}.${cfg.ingest.key}`, name: cfg.ingest.path, description: `GPU + Slurm snapshot of the AI pod (288 GPUs), posted by ${FLOW_POLL} every ${cfg.pollEverySeconds} s`,
      deviceGatewayDeviceId: `${GW}.${INGEST_SERVER}`, deviceSubscriptionTypeId: 'httpEndpoint', updateFrequencySeconds: 1, publishLocalOnly: false,
      configuration: { path: cfg.ingest.path, storeAndForward: false, continuousValues: false } }
  ];

  const every = Math.max(1, Math.min(60, +cfg.pollEverySeconds || 60));
  const extra = Math.floor(60 / every) - 1;
  const shape = fs.readFileSync(path.join(HERE, 'shape.jsonata'), 'utf8').replace('$K := __KEYS__;', () => '$K := ' + JSON.stringify(GPU_KEYS) + ';');
  const nodes = [
    { id: 'sched', name: 'Every minute', type: 'cronSchedule', logging: LOG, data: { schedule: cfg.pollCron, payload: {}, nextNodes: extra > 0 ? ['poll', 'wait1'] : ['poll'] } },
    { id: 'poll', name: 'Poll Prometheus', type: 'transform', logging: LOG, data: { transform: '{}', nextNodes: ['try'] } }
  ];
  for (let k = 1; k <= extra; k++) { nodes.push({ id: `wait${k}`, name: `+${k * every} s`, type: 'delay', logging: LOG, data: { delay: every * 1000, nextNodes: k < extra ? ['poll', `wait${k + 1}`] : ['poll'] } }); }
  nodes.push(
    { id: 'try', name: 'Try query', type: 'tryCatch', logging: LOG, data: { tryNextNodes: ['get'], catchNextNodes: ['down'] } },
    { id: 'get', name: 'GET /api/v1/query (GPUs + Slurm)', type: 'executeDeviceFunction V2', logging: LOG, data: {
      deviceIdTransform: q(PROM), functionIdTransform: q('HTTPRequest'), functionTimeoutSecondsTransform: '4',
      requestTransform: { type: q('GET'), path: q('/api/v1/query?query=' + encodeURIComponent(PROMQL)), responseType: q('json') }, nextNodes: ['shape'] } },
    { id: 'shape', name: 'Shape GPU snapshot', type: 'transform', logging: LOG, data: { transform: shape, nextNodes: ['tryPost'] } },
    { id: 'down', name: 'Prometheus unreachable', type: 'transform', logging: LOG, data: { transform: `{ "pod": "aipod1", "status": "unreachable", "polledAt": $now(), "error": ${reason('Prometheus did not answer')} }`, nextNodes: ['tryPost'] } },
    ...postTry(LOG),
    { id: 'post', name: 'POST to the ingest subscription', type: 'executeDeviceFunction V2', logging: LOG, data: {
      deviceIdTransform: q(INGEST_CLIENT), functionIdTransform: q('HTTPRequest'), functionTimeoutSecondsTransform: '5',
      requestTransform: { type: q('POST'), path: q(cfg.ingest.path), data: '$', responseType: q('text') }, nextNodes: [] } }
  );
  const flows = [{ id: FLOW_POLL, header: { name: FLOW_POLL, dataFlowTypeId: 'Edge', moduleId: cfg.module, active: true, logLevelId: 'Info',
    description: `Polls the AI pod's Prometheus (HTTP Client ${PROM}, one instant query for every GPU and the Slurm exporter) every ${every} s, shapes a per-GPU snapshot and posts it into ${INGEST_SERVER}'s subscription ${cfg.ingest.path}.` }, nodes, bindToGateway: true }];
  flows.push(ingestHealthFlow(LOG));   /* GET / on the ingest server answers 200 (sims/tools/fuuz-ingest-health.mjs) */
  const moduleGroups = [{ ...cfg.moduleGroup }];
  const modules = [{ id: cfg.module, name: cfg.moduleName, description: 'AI data center simulator: the Prometheus edge poll flow and the live dashboard (sims/apps/ai-datacenter/fuuz).', moduleGroupId: cfg.moduleGroup.id }];
  return { gateway: GW, moduleGroups, modules, devices, links, subscriptions, flows };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const pkg = build();
  fs.mkdirSync(path.join(HERE, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(HERE, 'dist', 'fuuz-aidc.json'), JSON.stringify(pkg, null, 2) + '\n');
  console.log(`dist/fuuz-aidc.json: ${pkg.devices.length} devices, ${pkg.subscriptions.length} subscriptions (${MODBUS_BLOCKS.map(b => `${b.key} ${b.address}+${b.length}`).join(', ')}), flow ${FLOW_POLL} ${pkg.flows[0].nodes.length} nodes`);
}
