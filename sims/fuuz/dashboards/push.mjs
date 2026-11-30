#!/usr/bin/env node
/*
 * push.mjs: write the dashboards into the tenant the records are built in, through its Fuuz MCP server.
 *
 *   node push.mjs [mcpServer=fuuz-reactinfuuz-mesIsa95] [--only flow|flows|screens] [--device <id>]   (flows: the dashboards' own, amr-flow.mjs)
 *
 * Creates (or updates) the shared `simsDeviceDashboard` System flow in module simsShared and one canvas screen per
 * device in its package's module, then deploys each new version. Routes and access records are separate
 * (README). Large arguments go through ../tools/mcp-call.mjs, so nothing passes through a chat turn.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DEVICES } from './devices.mjs';
import { flow, screen, FLOW_ID } from './build.mjs';
import { AMR_FLOWS } from './amr-flow.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const SERVER = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'fuuz-reactinfuuz-mesIsa95';
const only = argv.includes('--only') ? argv[argv.indexOf('--only') + 1] : null;
const devOnly = argv.includes('--device') ? argv[argv.indexOf('--device') + 1] : null;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sims-push-'));
let n = 0;
function call(tool, args, allowFail = false) {
  const f = path.join(tmp, `a${n++}.json`);
  fs.writeFileSync(f, JSON.stringify(args));
  try { return execFileSync(process.execPath, [path.join(HERE, '..', 'tools', 'mcp-call.mjs'), SERVER, tool, f], { encoding: 'utf8' }); }
  catch (e) { const out = (e.stdout || '') + (e.stderr || ''); if (allowFail) { return 'FAILED: ' + out; } throw new Error(`${tool} failed: ${out.slice(0, 1200)}`); }
}
const versionId = out => { const m = out.match(/version [\d.]+ \(id: ([a-z0-9]+)\)/i) || out.match(/"versionId"\s*:\s*"([a-z0-9]+)"/i) || out.match(/\(id: ([a-z0-9]{20,})\)[^(]*draft/i); return m && m[1]; };
const deploy = (componentType, out, extra = {}) => {
  const id = versionId(out);
  if (!id) { console.log('  (no new version to deploy)'); return; }
  console.log('  deploy', componentType, id, '->', call('system_deploy_app_component_version', { componentType, versionId: id, ...extra }).trim().split('\n')[0]);
};

if (!only || only === 'flow') {
  const desc = 'Renders the live dashboard page for a plant simulator device (sims/fuuz/dashboards). Request {device, theme}; returns {data:{markdown}}, an iframe srcdoc the screen shows in a DisplayText.';
  let out = call('system_data_flow_mutations', { operation: 'create', header: { name: FLOW_ID, dataFlowTypeId: 'System', moduleId: 'simsShared', description: desc, active: true }, version: { description: 'Device dashboard renderer', flow: flow() } }, true);
  if (out.startsWith('FAILED')) {
    if (!/already exists|taken|exists/i.test(out)) { throw new Error(out); }
    out = call('system_data_flow_mutations', { operation: 'update', where: { name: FLOW_ID }, version: { description: 'Device dashboard renderer', flow: flow() }, versionBump: 'minor' });
  }
  console.log('flow', FLOW_ID + ':', out.trim().split('\n')[0]);
  deploy('dataFlow', out, { forceStopPreviousVersions: true });
}
/* the dashboards' own flows (the AMR mission request, amr-flow.mjs) */
if (!only || only === 'flows') {
  for (const x of AMR_FLOWS) {
    const version = { description: x.description.split('.')[0], flow: x.flow() };
    let out = call('system_data_flow_mutations', { operation: 'create', header: { name: x.id, dataFlowTypeId: 'System', moduleId: x.moduleId, description: x.description, active: true }, version }, true);
    if (out.startsWith('FAILED')) {
      if (!/already exists|taken|exists/i.test(out)) { throw new Error(out); }
      out = call('system_data_flow_mutations', { operation: 'update', where: { name: x.id }, version, versionBump: 'minor' });
    }
    console.log('flow', x.id + ':', out.trim().split('\n')[0]);
    deploy('dataFlow', out, { forceStopPreviousVersions: true });
  }
}
if (!only || only === 'screens') {
  for (const d of DEVICES.filter(x => !devOnly || x.device === devOnly)) {
    const design = screen(d);
    let out = call('system_screen_design_mutations', { operation: 'create', header: { name: d.screen, moduleId: d.module, description: `Live dashboard for ${d.device}: device health, every metric, live streaming values and the native event console.` }, version: { description: 'Live device dashboard', design } }, true);
    if (out.startsWith('FAILED')) {
      if (!/already exists|taken|exists/i.test(out)) { throw new Error(out); }
      out = call('system_screen_design_mutations', { operation: 'update', where: { name: d.screen }, version: { description: 'Live device dashboard', design }, versionBump: 'minor' });
    }
    console.log('screen', JSON.stringify(d.screen) + ':', out.trim().split('\n')[0]);
    deploy('screen', out);
  }
}
fs.rmSync(tmp, { recursive: true, force: true });
