#!/usr/bin/env node
/*
 * build.mjs: every Fuuz record the i3X packaging line package needs, from config.json + shape.jsonata.
 *
 *   node build.mjs            writes dist/fuuz-i3x.json
 *
 *   devices        simsI3xLine3 (HTTP Client on the i3X REST API), simsI3xIngestServer (HTTP Server on the gateway)
 *                  + simsI3xIngestClient (posts into it)
 *   subscriptions  one httpEndpoint on the ingest server (sims.simsI3xIngestServer.line3)
 *   flow           simsI3xPoll (Edge, on the gateway): schedule → POST /objects/value (the line, the air header and
 *                  the six machines, maxDepth 0) → shape (flat "<alias>.<attribute>" values + quality) → POST the
 *                  snapshot to the ingest endpoint. Same pattern as apps/ai-datacenter/fuuz and apps/mtconnect-cnc/fuuz:
 *                  the gateway has no i3X driver, and an HTTP Server subscription is how an edge flow's data
 *                  reaches the tenant as a device subscription (dashboards, Event Console).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ingestHealthFlow, ingestHealthEndpoints } from '../../../tools/fuuz-ingest-health.mjs';
import { reason, postTry } from '../../../tools/fuuz-reason.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const cfg = JSON.parse(fs.readFileSync(path.join(HERE, 'config.json'), 'utf8'));
const GW = cfg.gateway;
const LOG = { executionStarted: false, executionSucceeded: false, executionFailed: true, enableTraceLogging: false };
const q = s => JSON.stringify(s);
const DESC = 'Equipment simulator i3X packaging line package (sims/apps/i3x-packaging/fuuz).';
export const I3X = cfg.i3x.deviceId;
export const INGEST_SERVER = 'simsI3xIngestServer', INGEST_CLIENT = 'simsI3xIngestClient', FLOW_POLL = 'simsI3xPoll';

export function build() {
  const devices = [
    { id: I3X, name: cfg.i3x.name, deviceDriverId: 'HTTPClient', active: true, statusSyncIntervalSeconds: 60, description: DESC, configuration: { baseUrl: cfg.i3x.baseUrl, headers: { Accept: 'application/json', 'Content-Type': 'application/json' } } },
    { id: INGEST_SERVER, name: 'sims: i3X line ingest (HTTP Server on the gateway)', deviceDriverId: 'HTTPServer', active: true, statusSyncIntervalSeconds: 60, description: DESC, configuration: { port: cfg.ingest.port, endpoints: ingestHealthEndpoints(), requestSizeLimit: '1mb' } },
    { id: INGEST_CLIENT, name: 'sims: i3X line ingest client (posts into the HTTP Server)', deviceDriverId: 'HTTPClient', active: true, statusSyncIntervalSeconds: 60, description: DESC, configuration: { baseUrl: `http://127.0.0.1:${cfg.ingest.port}`, headers: { 'Content-Type': 'application/json' } } }
  ];
  const links = devices.map(d => ({ id: `${GW}.${d.id}`, deviceGatewayId: GW, deviceId: d.id }));
  const subscriptions = [
    { id: `sims.${INGEST_SERVER}.${cfg.ingest.key}`, name: cfg.ingest.path, description: `i3X snapshot of Line 3 (line, air header, 6 machines; flat values + quality), posted by ${FLOW_POLL} every ${cfg.pollEverySeconds} s`,
      deviceGatewayDeviceId: `${GW}.${INGEST_SERVER}`, deviceSubscriptionTypeId: 'httpEndpoint', updateFrequencySeconds: 1, publishLocalOnly: false,
      configuration: { path: cfg.ingest.path, storeAndForward: false, continuousValues: false } }
  ];

  const every = Math.max(1, Math.min(60, +cfg.pollEverySeconds || 60));
  const extra = Math.floor(60 / every) - 1;
  const shape = fs.readFileSync(path.join(HERE, 'shape.jsonata'), 'utf8').replace('$A := __ALIASES__;', () => '$A := ' + JSON.stringify(cfg.elements) + ';');
  const nodes = [
    { id: 'sched', name: 'Every minute', type: 'cronSchedule', logging: LOG, data: { schedule: cfg.pollCron, payload: {}, nextNodes: extra > 0 ? ['poll', 'wait1'] : ['poll'] } },
    { id: 'poll', name: 'Poll i3X', type: 'transform', logging: LOG, data: { transform: '{}', nextNodes: ['try'] } }
  ];
  for (let k = 1; k <= extra; k++) { nodes.push({ id: `wait${k}`, name: `+${k * every} s`, type: 'delay', logging: LOG, data: { delay: every * 1000, nextNodes: k < extra ? ['poll', `wait${k + 1}`] : ['poll'] } }); }
  nodes.push(
    { id: 'try', name: 'Try read', type: 'tryCatch', logging: LOG, data: { tryNextNodes: ['get'], catchNextNodes: ['down'] } },
    { id: 'get', name: 'POST /v1/objects/value (Line 3)', type: 'executeDeviceFunction V2', logging: LOG, data: {
      deviceIdTransform: q(I3X), functionIdTransform: q('HTTPRequest'), functionTimeoutSecondsTransform: '4',
      requestTransform: { type: q('POST'), path: q(cfg.i3x.apiPath + '/objects/value'), data: q({ elementIds: Object.keys(cfg.elements), maxDepth: 0 }), responseType: q('json') }, nextNodes: ['shape'] } },
    { id: 'shape', name: 'Shape Line 3 snapshot', type: 'transform', logging: LOG, data: { transform: shape, nextNodes: ['tryPost'] } },
    { id: 'down', name: 'i3X server unreachable', type: 'transform', logging: LOG, data: { transform: `{ "status": "unreachable", "polledAt": $now(), "error": ${reason('the i3X server did not answer')} }`, nextNodes: ['tryPost'] } },
    ...postTry(LOG),
    { id: 'post', name: 'POST to the ingest subscription', type: 'executeDeviceFunction V2', logging: LOG, data: {
      deviceIdTransform: q(INGEST_CLIENT), functionIdTransform: q('HTTPRequest'), functionTimeoutSecondsTransform: '5',
      requestTransform: { type: q('POST'), path: q(cfg.ingest.path), data: '$', responseType: q('text') }, nextNodes: [] } }
  );
  const flows = [{ id: FLOW_POLL, header: { name: FLOW_POLL, dataFlowTypeId: 'Edge', moduleId: cfg.module, active: true, logLevelId: 'Info',
    description: `Polls the i3X server (HTTP Client ${I3X}, POST /objects/value for Line 3, the air header and the six machines) every ${every} s, flattens the VQT reply and posts it into ${INGEST_SERVER}'s subscription ${cfg.ingest.path}.` }, nodes, bindToGateway: true }];
  flows.push(ingestHealthFlow(LOG));   /* GET / on the ingest server answers 200 (sims/tools/fuuz-ingest-health.mjs) */
  const moduleGroups = [{ ...cfg.moduleGroup }];
  const modules = [{ id: cfg.module, name: cfg.moduleName, description: 'i3X packaging line simulator: the i3X edge poll flow and the live dashboard (sims/apps/i3x-packaging/fuuz).', moduleGroupId: cfg.moduleGroup.id }];
  return { gateway: GW, moduleGroups, modules, devices, links, subscriptions, flows };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const pkg = build();
  fs.mkdirSync(path.join(HERE, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(HERE, 'dist', 'fuuz-i3x.json'), JSON.stringify(pkg, null, 2) + '\n');
  console.log(`dist/fuuz-i3x.json: ${pkg.devices.length} devices, ${pkg.subscriptions.length} subscription, flow ${FLOW_POLL} ${pkg.flows[0].nodes.length} nodes`);
}
