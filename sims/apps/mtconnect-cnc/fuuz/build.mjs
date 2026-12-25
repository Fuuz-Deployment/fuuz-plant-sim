#!/usr/bin/env node
/*
 * build.mjs — generate the Fuuz package for the MTConnect CNC simulators: package.json-free, one
 * file (dist/fuuz-mtconnect.json) holding every record the install needs, built from
 * machines.json + shape.jsonata.
 *
 *   node build.mjs            writes dist/fuuz-mtconnect.json
 *
 * What it defines (all ids start with sims / simsMtc so teardown can find them):
 *   devices        one HTTP Client per CNC agent (GET /current), an HTTP Server on the gateway
 *                  (the ingest endpoint) and an HTTP Client that posts into it
 *   gateway links  each device on the gateway
 *   subscriptions  one httpEndpoint subscription per CNC on the ingest server: whatever is POSTed to
 *                  <pathPrefix><key> becomes that subscription's data, which any flow can listen to
 *   flows          simsMtconnectPoll (Edge, on the gateway): schedule → GET /current per CNC → XML to
 *                  JSON → shape → POST the snapshot to the ingest endpoint → device subscription data
 *   (Handing off to a second flow needs tenant permissions the gateway's service user does not have:
 *   executeFlow needs orchestration:executeFlow, and topic publish/subscribe is refused with "User is
 *   not authorized". A device function call needs neither, so the POST lives in the edge flow.)
 *                  simsMtconnectListener (Integration, backend): one subscription to all four (the ingest server's #) and
 *                  logs each machine's state — the "another flow" that consumes the data. Installed inactive: it
 *                  writes a log line per machine on every poll
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ingestHealthFlow, ingestHealthEndpoints } from '../../../tools/fuuz-ingest-health.mjs';
import { reason, postTry } from '../../../tools/fuuz-reason.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(fs.readFileSync(path.join(HERE, 'machines.json'), 'utf8'));
const SHAPE = fs.readFileSync(path.join(HERE, 'shape.jsonata'), 'utf8');
const GW = cfg.gateway;
const LOG = { executionStarted: false, executionSucceeded: false, executionFailed: true, enableTraceLogging: false };
const q = s => JSON.stringify(s);                 /* a JSONata string literal */

export const INGEST_SERVER = 'simsMtcIngestServer';
export const INGEST_CLIENT = 'simsMtcIngestClient';
export const FLOW_POLL = 'simsMtconnectPoll';
export const FLOW_LISTEN = 'simsMtconnectListener';
const DESC = 'Equipment simulator MTConnect package (sims/apps/mtconnect-cnc/fuuz); created by its install tool.';

export function build() {
  const devices = [
    ...cfg.machines.map(m => ({ id: m.deviceId, name: m.name, deviceDriverId: 'HTTPClient', active: true, statusSyncIntervalSeconds: 60, description: DESC, configuration: { baseUrl: m.baseUrl, headers: { Accept: 'application/xml' } } })),
    { id: INGEST_SERVER, name: 'sims: MTConnect ingest (HTTP Server on the gateway)', deviceDriverId: 'HTTPServer', active: true, statusSyncIntervalSeconds: 60, description: DESC, configuration: { port: cfg.ingest.port, endpoints: ingestHealthEndpoints(), requestSizeLimit: '1mb' } },
    { id: INGEST_CLIENT, name: 'sims: MTConnect ingest client (posts into the HTTP Server)', deviceDriverId: 'HTTPClient', active: true, statusSyncIntervalSeconds: 60, description: DESC, configuration: { baseUrl: `http://127.0.0.1:${cfg.ingest.port}`, headers: { 'Content-Type': 'application/json' } } }
  ];
  const links = devices.map(d => ({ id: `${GW}.${d.id}`, deviceGatewayId: GW, deviceId: d.id }));
  const subscriptions = cfg.machines.map(m => ({
    id: `sims.${INGEST_SERVER}.${m.key}`, name: `${cfg.ingest.pathPrefix}${m.key}`,
    description: `MTConnect snapshot of ${m.key} (${m.name}), posted by ${FLOW_POLL} every poll`,
    deviceGatewayDeviceId: `${GW}.${INGEST_SERVER}`, deviceSubscriptionTypeId: 'httpEndpoint',
    updateFrequencySeconds: 1, publishLocalOnly: false,
    configuration: { path: `${cfg.ingest.pathPrefix}${m.key}`, storeAndForward: false, continuousValues: false }
  }));
  /* the platform names a subscription's topic deterministically (verified against the tenant) */

  /* ── edge flow: poll ── */
  /* Fuuz cron has minute resolution: one tick a minute, then a chain of fixed delays fires the poll every
     pollEverySeconds (e.g. 5 s → the tick plus 11 delays = 12 polls a minute) */
  const every = Math.max(1, Math.min(60, +cfg.pollEverySeconds || 60));
  const extra = Math.floor(60 / every) - 1;
  const poll = [
    { id: 'sched', name: 'Every minute', type: 'cronSchedule', logging: LOG, data: { schedule: cfg.pollCron, payload: {}, nextNodes: extra > 0 ? ['poll', 'wait1'] : ['poll'] } },
    { id: 'poll', name: 'Poll all machines', type: 'transform', logging: LOG, data: { transform: '{}', nextNodes: cfg.machines.map((_, i) => `try${i}`) } }
  ];
  for (let k = 1; k <= extra; k++) {
    poll.push({ id: `wait${k}`, name: `+${k * every} s`, type: 'delay', logging: LOG, data: { delay: every * 1000, nextNodes: k < extra ? ['poll', `wait${k + 1}`] : ['poll'] } });
  }
  cfg.machines.forEach((m, i) => {
    poll.push(
      { id: `try${i}`, name: `Try ${m.key}`, type: 'tryCatch', logging: LOG, data: { tryNextNodes: [`get${i}`], catchNextNodes: [`down${i}`] } },
      { id: `get${i}`, name: `GET ${m.key} /current`, type: 'executeDeviceFunction V2', logging: LOG, data: {
        deviceIdTransform: q(m.deviceId), functionIdTransform: q('HTTPRequest'), functionTimeoutSecondsTransform: '4',
        requestTransform: { type: q('GET'), path: q('/current'), responseType: q('text') }, nextNodes: [`xml${i}`] } },
      { id: `xml${i}`, name: `Parse ${m.key} XML`, type: 'xmlToJson', logging: LOG, data: {
        /* the HTTPRequest function returns { requestId, deviceGatewayId, response: { statusCode, headers, body } } */
        inputTransform: "$type(response.body) = 'string' ? response.body : ($type(response.data) = 'string' ? response.data : ($type($) = 'string' ? $ : $string($)))",
        attributeKeyTransform: q('@'), charKeyTransform: q('_'), outputTransform: `{ "machine": ${q(m.key)}, "doc": $ }`, enableAdvancedConfiguration: true,
        advancedConfigurationTransform: "{ \"emptyTag\": '', \"explicitCharkey\": false, \"trim\": false, \"normalizeTags\": false, \"normalize\": false, \"explicitRoot\": true, \"explicitArray\": false, \"ignoreAttrs\": false, \"mergeAttrs\": false, \"xmlns\": false, \"explicitChildren\": false, \"strict\": true }",
        nextNodes: ['shape'] } },
      /* an agent that does not answer is reported the way MTConnect reports a machine that is off */
      { id: `down${i}`, name: `${m.key} unreachable`, type: 'transform', logging: LOG, data: { transform: `{ "machine": ${q(m.key)}, "availability": "UNAVAILABLE", "polledAt": $now(), "error": ${reason('the MTConnect agent did not answer')} }`, nextNodes: ['tryPost'] } }
    );
  });
  poll.push(
    { id: 'shape', name: 'Shape snapshot', type: 'transform', logging: LOG, data: { transform: SHAPE, nextNodes: ['tryPost'] } },
    ...postTry(LOG),
    /* one shared POST: the path is that machine's subscription endpoint on the gateway's HTTP Server */
    { id: 'post', name: 'POST to its subscription', type: 'executeDeviceFunction V2', logging: LOG, data: {
      deviceIdTransform: q(INGEST_CLIENT), functionIdTransform: q('HTTPRequest'), functionTimeoutSecondsTransform: '5',
      requestTransform: { type: q('POST'), path: `${q(cfg.ingest.pathPrefix)} & machine`, data: '$', responseType: q('text') }, nextNodes: [] } }
  );


  /* ── backend flow: listen to the subscriptions (the consumer) ──
     One subscription to every machine ('#' on the ingest server), not one per machine: the per-machine keys are the
     ones the dashboards' browser flows bind, and a backend (server-side) subscriber on the very same binding key as a
     browser one is how two same-named queues with different arguments can be declared on the message bus. The
     log line takes the machine from the message, so one subscription logs all four. */
  const ingest = devices.find(d => d.id === INGEST_SERVER);
  const listen = [{ id: 'sub', name: 'Every CNC snapshot', type: 'deviceSubscription', logging: LOG, data: {
    deviceDriverType: { id: 'server', name: 'Server', label: 'Server' },
    deviceSubscriptionType: { id: 'httpEndpoint', label: 'HTTP POST Endpoint' },
    driver: { name: 'HTTP Server', label: 'HTTP Server', id: 'HTTPServer' },
    device: { id: INGEST_SERVER, name: ingest.name, label: ingest.name },
    deviceGateway: { id: GW, name: GW, label: GW },
    deviceSubscription: { id: '#', name: '#', label: '#' },
    nextNodes: ['log'] } }];
  listen.push({ id: 'log', name: 'Log machine state', type: 'log', logging: LOG, data: {
    messageTransform: "( $v := $type(value) = 'string' ? $eval(value) : value; $v := $exists($v.body) ? $v.body : $v; $v.machine & ': ' & $string($v.execution) & ' / ' & $string($v.controllerMode) & ' / program ' & $string($v.program) & ' / parts ' & $string($v.partCount) & ' / alarms ' & $string($count($v.conditions)) )",
    level: 'Info', includeContext: false, includePayload: false, nextNodes: [] } });

  const flows = [
    { id: FLOW_POLL, header: { name: FLOW_POLL, dataFlowTypeId: 'Edge', moduleId: cfg.module, active: true, logLevelId: 'Info', description: 'Polls each MTConnect CNC agent (HTTP Client, GET /current) on a schedule, parses the XML and posts each snapshot into its device subscription (HTTP Server httpEndpoint) so any flow can listen to it.' }, nodes: poll, bindToGateway: true },
    { id: FLOW_LISTEN, header: { name: FLOW_LISTEN, dataFlowTypeId: 'Integration', moduleId: cfg.module, active: false, logLevelId: 'Info', description: 'Example consumer, installed inactive: listens to the CNC device subscriptions and logs one line per machine on every poll. Make it active to try it.' }, nodes: listen }
  ];
  /* the flows live in a module the package owns (and its group), so installing never depends on, or overwrites, another app's module */
  flows.push(ingestHealthFlow(LOG));   /* GET / on the ingest server answers 200 (sims/tools/fuuz-ingest-health.mjs) */
  const moduleGroups = [{ id: cfg.moduleGroup.id, name: cfg.moduleGroup.name, icon: cfg.moduleGroup.icon, description: cfg.moduleGroup.description }];
  const modules = [{ id: cfg.module, name: cfg.moduleName, description: 'MTConnect CNC simulators: HTTP polling edge flow and the example listener (sims/apps/mtconnect-cnc/fuuz).', moduleGroupId: cfg.moduleGroup.id }];
  return { gateway: GW, machines: cfg.machines, moduleGroups, modules, devices, links, subscriptions, flows };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const pkg = build();
  fs.mkdirSync(path.join(HERE, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(HERE, 'dist', 'fuuz-mtconnect.json'), JSON.stringify(pkg, null, 2) + '\n');
  console.log(`dist/fuuz-mtconnect.json: ${pkg.devices.length} devices, ${pkg.links.length} gateway links, ${pkg.subscriptions.length} subscriptions, ${pkg.flows.length} flows (${pkg.flows.map(f => f.id + ' ' + f.nodes.length + ' nodes').join(', ')})`);
}
