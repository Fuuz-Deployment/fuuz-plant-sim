#!/usr/bin/env node
/*
 * push-alarms.mjs: the simulator alarm notifications in a tenant, through its MCP server (tools/mcp-call.mjs).
 *
 *   node native/push-alarms.mjs <mcpServer> [--records]
 *     --records   also create the channels, the Plant Simulators recipient and the channel-recipient links (first install;
 *                 the PlantSimAlarmEvent data model must be deployed first):
 *                 a one-shot System flow (simsAlarmChannelsSetup) creates them on deploy and is then switched off.
 *
 * Then, per alarm source, the Integration flow <device>AlarmNotify (native/alarms.mjs) is created or updated and deployed.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ALARMS, flow, records } from './alarms.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const [SERVER] = process.argv.slice(2);
if (!SERVER) { console.error('usage: push-alarms.mjs <mcpServer> [--records]'); process.exit(2); }
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sims-alarms-'));
let n = 0;
function call(tool, args, allowFail = false) {
  const f = path.join(tmp, `a${n++}.json`);
  fs.writeFileSync(f, JSON.stringify(args));
  try { return execFileSync(process.execPath, [path.join(HERE, '..', 'tools', 'mcp-call.mjs'), SERVER, tool, f], { encoding: 'utf8' }); }
  catch (e) { const out = (e.stdout || '') + (e.stderr || ''); if (allowFail) { return 'FAILED: ' + out; } throw new Error(`${tool} failed: ${out.slice(0, 1200)}`); }
}
const versionId = out => (out.match(/version [\d.]+ \(id: ([a-z0-9]+)\)/i) || [])[1];
function upsert(f, note) {
  let out = call('system_data_flow_mutations', { operation: 'create', header: f.header, version: { description: note, flow: { nodes: f.nodes } } }, true);
  if (out.startsWith('FAILED')) {
    if (!/already exists|taken|exists/i.test(out)) { throw new Error(out); }
    out = call('system_data_flow_mutations', { operation: 'update', where: { name: f.header.name }, header: { description: f.header.description, active: f.header.active }, version: { description: note, flow: { nodes: f.nodes } }, versionBump: 'minor' });
  }
  const id = versionId(out);
  console.log('flow', f.header.name + ':', out.trim().split('\n')[0].slice(0, 120));
  if (id) { console.log('  deploy', call('system_deploy_app_component_version', { componentType: 'dataFlow', versionId: id, forceStopPreviousVersions: true }).trim().split('\n')[0]); }
}
/* the ControlLogix sits on sims-gateway (the default) with sims.* subscriptions in MES ISA 95; the build tenant still has it
   on its own gateway, sims-logix-gateway, with sims.logix.* subscriptions */
const TENANT = /mesIsa95/.test(SERVER) ? { simsLogixL83e: { subscriptionPrefix: null } } : { simsLogixL83e: { gateway: 'sims-logix-gateway' } };

if (process.argv.includes('--records')) {
  const r = records();
  const LOG = { executionStarted: false, executionSucceeded: false, executionFailed: true, enableTraceLogging: false };
  const vars = { c: r.channels.map(c => ({ create: c })), r: [{ create: r.recipient }], l: r.links.map(l => ({ create: l })) };
  upsert({ header: { name: 'simsAlarmChannelsSetup', dataFlowTypeId: 'Integration', moduleId: 'simsShared', active: true, logLevelId: 'Info',
    description: 'One-shot: creates the plant simulator alarm notification channels, the Plant Simulators recipient and their links. Switched off after it runs.' },
    nodes: [
      { id: 'tick', name: 'On deploy', type: 'periodic', logging: LOG, data: { schedule: '* * * * *', payload: {}, nextNodes: ['create'] } },
      { id: 'create', name: 'Create channels and recipients', type: 'mutate', logging: LOG, data: { api: 'Application', nextNodes: [],
        mutation: 'mutation ($c: [NotificationChannelCreatePayloadInput!]!, $r: [RecipientCreatePayloadInput!]!, $l: [NotificationChannelRecipientCreatePayloadInput!]!) { a: createNotificationChannel(payload: $c) { id } b: createRecipient(payload: $r) { id } c: createNotificationChannelRecipient(payload: $l) { id } }',
        variablesTransform: JSON.stringify(vars) } }
    ] }, 'create alarm channels');
  console.log('  (runs at the next minute; switch simsAlarmChannelsSetup off afterwards)');
}
for (const a of ALARMS) { upsert(flow({ ...a, ...(TENANT[a.device] || {}) }), 'alarm notifications'); }
fs.rmSync(tmp, { recursive: true, force: true });
