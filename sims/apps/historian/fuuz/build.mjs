#!/usr/bin/env node
/*
 * build.mjs: the Fuuz records of the plant historian package, from config.json and flows.mjs.
 *
 *   node build.mjs            writes dist/fuuz-historian.json
 *
 *   device   simsHistorian: HTTP Client (baseUrl = the historian's InfluxDB 3 HTTP API), no logon. Bound to the gateway.
 *   flows    System flows (request -> try { call } catch { fail } -> response), callable from screens, flows or the API.
 *            Each "call" transform talks to the InfluxDB 3 HTTP API through $executeDeviceFunction(HTTPRequest)
 *            (flows.mjs, a copy of factory-sim-historian's fuuz/flows.mjs: the flows of Plant Sim Historian 0.2.0):
 *              simsHistorianTags, simsHistorianHistory, simsHistorianLatest, simsHistorianEvents, simsHistorianQuery,
 *              simsHistorianWrite
 */
import fs from 'node:fs';
import { readConfig } from '../../../fuuz/gateway.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WORK, transformOf, FAIL_TRANSFORM, DEVICE, DEVICE_NAME, DEVICE_DESCRIPTION, MODULE_DESCRIPTION, CALL_NODE_NAME, deviceConfiguration } from './flows.mjs';

export { WORK, transformOf, FAIL_TRANSFORM, DEVICE } from './flows.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const cfg = readConfig(path.join(HERE, 'config.json'));
const GW = cfg.gateway;
const D = cfg.device;
const LOG = { executionStarted: false, executionSucceeded: false, executionFailed: true, enableTraceLogging: false, executionMetrics: false };
if (D.id !== DEVICE) { throw new Error(`config.json device.id must be ${DEVICE} (flows.mjs calls that device)`); }

function flow(id) {
  const nodes = [
    { id: 'req', name: 'Request', type: 'request', logging: LOG, data: { nextNodes: ['try'] } },
    { id: 'try', name: 'Try historian', type: 'tryCatch', logging: LOG, data: { tryNextNodes: ['call'], catchNextNodes: ['fail'] } },
    { id: 'call', name: CALL_NODE_NAME, type: 'transform', logging: LOG, data: { transform: transformOf(id), nextNodes: ['resp'] } },
    { id: 'fail', name: 'Historian call failed', type: 'transform', logging: LOG, data: { transform: FAIL_TRANSFORM, nextNodes: ['resp'] } },
    { id: 'resp', name: 'Response', type: 'response', logging: LOG, data: { responseTransform: '{ "data": $ }', nextNodes: [] } }
  ];
  return { id, header: { name: id, dataFlowTypeId: 'System', moduleId: cfg.module, active: true, logLevelId: 'Info', description: WORK[id].text }, nodes, bindToGateway: false };
}

export function device() {
  return {
    id: DEVICE, name: DEVICE_NAME, deviceDriverId: 'HTTPClient', active: true, statusSyncIntervalSeconds: 60,
    description: DEVICE_DESCRIPTION, configuration: deviceConfiguration(D.baseUrl)
  };
}

export function build() {
  const devices = [device()];
  const links = devices.map(d => ({ id: `${GW}.${d.id}`, deviceGatewayId: GW, deviceId: d.id }));
  const flows = Object.keys(WORK).map(flow);
  const moduleGroups = [{ ...cfg.moduleGroup }];
  const modules = [{ id: cfg.module, name: cfg.moduleName, description: MODULE_DESCRIPTION, moduleGroupId: cfg.moduleGroup.id }];
  return { gateway: GW, moduleGroups, modules, devices, links, subscriptions: [], flows };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const pkg = build();
  fs.mkdirSync(path.join(HERE, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(HERE, 'dist', 'fuuz-historian.json'), JSON.stringify(pkg, null, 2) + '\n');
  console.log(`dist/fuuz-historian.json: devices ${pkg.devices.map(d => `${d.id} [${d.deviceDriverId}]`).join(', ')}; ${pkg.flows.length} System flows`);
}
