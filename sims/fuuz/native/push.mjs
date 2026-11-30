#!/usr/bin/env node
/*
 * push.mjs: write and deploy the native ControlLogix screen and its two flows in a tenant, through that tenant's
 * MCP server (tools/mcp-call.mjs reads the server's URL and auth from ~/.claude.json; nothing is printed).
 *
 *   node native/push.mjs <mcpServer> <gateway> [--create]
 *     e.g. node native/push.mjs fuuz-reactinfuuz-mesIsa95 plant-sim-gateway
 *
 * The screen and the live flow name the gateway explicitly: the platform rejects a wildcard gateway in a
 * subscription binding key ("Unable to create a handler for the given binding key").
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { flow, readFlow, design, FLOW_ID, READ_FLOW_ID } from './logix.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const [server, gateway] = process.argv.slice(2);
const create = process.argv.includes('--create');
if (!server || !gateway) { console.error('usage: push.mjs <mcpServer> <gateway> [--create]'); process.exit(2); }
const SCREEN_ID = 'plantSimControlLogixNative';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'native-push-'));

function call(tool, args) {
  const f = path.join(tmp, 'a.json');
  fs.writeFileSync(f, JSON.stringify(args));
  return execFileSync(process.execPath, [path.join(HERE, '..', 'tools', 'mcp-call.mjs'), server, tool, f], { encoding: 'utf8' });
}
function draftId(out) { const m = out.match(/\(id: ([a-z0-9]+)\)/); if (!m) { throw new Error(out.slice(0, 400)); } return m[1]; }
function deploy(componentType, out) {
  const id = draftId(out);
  console.log(call('system_deploy_app_component_version', { componentType, versionId: id }).trim());
}

const note = `gateway ${gateway}`;
/* tab 1 is the HTML dashboard: take it from the tenant's own HTML dashboard screen (dashboards/build.mjs builds it, with
   its inline feed flows), so this screen always carries the version that matches the deployed simsDeviceDashboard */
const live = call('system_screen_design_mutations', { operation: 'read', where: { id: 'plantSimControlLogixDashboard' } });
const htmlTab = JSON.parse(live.slice(live.indexOf('\n{') + 1, live.lastIndexOf('}\n') + 1)).design.components[0];
const screenDesign = () => { const d = design(gateway); d.components[0] = { ...htmlTab, name: 'Dashboard', tabTitle: 'Dashboard' }; return d; };
for (const [id, f] of [[FLOW_ID, flow(gateway)], [READ_FLOW_ID, readFlow()]]) {
  const out = create ? call('system_data_flow_mutations', { operation: 'create', header: f.header, version: { description: note, flow: { nodes: f.nodes } } })
    : call('system_data_flow_mutations', { operation: 'update', where: { id }, version: { description: note, flow: { nodes: f.nodes } } });
  console.log(id + ': ' + out.split('\n')[0]);
  deploy('dataFlow', out);
}
const sOut = create
  ? call('system_screen_design_mutations', { operation: 'create', header: { name: 'Plant Sim ControlLogix Native', moduleId: 'simsLogix', description: 'ControlLogix dashboard built from native screen elements, fed by the simsLogixLive screen flow.' }, version: { description: note, design: screenDesign() } })
  : call('system_screen_design_mutations', { operation: 'update', where: { id: SCREEN_ID }, version: { description: note, design: screenDesign() } });
console.log(SCREEN_ID + ': ' + sOut.split('\n')[0]);
deploy('screen', sOut);
fs.rmSync(tmp, { recursive: true, force: true });
