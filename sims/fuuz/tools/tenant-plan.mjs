#!/usr/bin/env node
/*
 * tenant-plan.mjs: everything a simulator package selects, as one JSON plan, for a tenant reached through a signed-in
 * browser tab instead of the MCP server (push.mjs needs the MCP; tenant-run.js applies this plan with the page's own
 * session, so no token leaves the browser).
 *
 *   node tools/tenant-plan.mjs --devices simsTorqueSt10,simsOmronNx102Modbus --out <dir> [--render] [--seed] [--access]
 *
 *   wire      devices, gateway links, subscriptions (tools/fuuz-wire.mjs --emit; it reads the running sims' tags)
 *   flows     each device's Native-tab live flow, plus its package's own flows (packages.json flows: the torque
 *             session, keep-alive and command flows from drivers/open-protocol), with their gateway bindings
 *   screens   each device's dashboard screen
 *   models    PlantSimNativeValue, when a dashboard keeps its last values (the MQTT ones, native/last-values.mjs)
 *   --gateway <id>  wire and draw the dashboards on another gateway than packages.json's (a test tenant's own; retarget
 *             the exported packages back with retarget-gateway.mjs)
 *   --render  also the shared render flow simsDeviceDashboard   --seed  the shared Native seed flow (every device)
 *   --access  the routes of these dashboards, and the shared role menu and policy rewritten for every dashboard
 *
 * Writes <dir>/plan.json. Serve <dir> on localhost (tools/serve-cors.mjs) and run tenant-run.js in the tab.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DEVICES } from '../dashboards/devices.mjs';
import { flow as renderFlow, screen, FLOW_ID } from '../dashboards/build.mjs';
import { liveFlow, seedFlow, names } from '../native/generic.mjs';
import { MODEL, stored, storeFlow, storeSystemFlow } from '../native/last-values.mjs';
import { updateDoc } from '../dashboards/access.mjs';
import { handshakeFlow, keepAliveFlow, commandFlow } from '../drivers/open-protocol/flows.mjs';
import { AMR_FLOWS } from '../dashboards/amr-flow.mjs';
import { SITE_FLOW, siteFlow } from '../dashboards/bms-site.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = f => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : null);
const ids = (opt('--devices') || '').split(',').filter(Boolean);
const out = opt('--out');
if (!ids.length || !out) { console.error('usage: tenant-plan.mjs --devices <id,id> --out <dir> [--render] [--seed] [--access]'); process.exit(2); }
const CFG = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'packages.json'), 'utf8'));
const GW = opt('--gateway') || CFG.gateway;

/* the packages' own flows, by id: { id, name, type, moduleId, description, nodes, bindToGateway } */
const OWN = Object.fromEntries([handshakeFlow(), keepAliveFlow(), commandFlow()].map(f => [f.id, f]));
/* the dashboards' own flows: the AMR mission request and acknowledgment (amr-flow.mjs) and the BMS site context (bms-site.mjs) */
const sys = (id, moduleId, description, nodes, dataFlowTypeId = 'System') => ({ id, header: { name: id, dataFlowTypeId, moduleId, description }, nodes });
for (const x of AMR_FLOWS) { OWN[x.id] = sys(x.id, x.moduleId, x.description, x.flow().nodes, x.typeId); }
OWN[SITE_FLOW] = sys(SITE_FLOW, 'simsBms', 'BMS dashboard Site section: the NWS observation and 7-day forecast, Google News headlines and OpenStreetMap tiles for the building, fetched through the HTTP connections simsBmsNws, simsBmsGoogleNews and simsBmsOsmTiles.', siteFlow().nodes);
const asPlan = (id, f) => ({ id, name: f.header.name, type: f.header.dataFlowTypeId, moduleId: f.header.moduleId, description: f.header.description, nodes: f.nodes, bindToGateway: Boolean(f.bindToGateway) });

/* 1. wire: fuuz-wire.mjs --emit, read back */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sims-plan-'));
execFileSync(process.execPath, [path.join(HERE, '..', '..', 'tools', 'fuuz-wire.mjs'), '--emit', tmp, '--only', ids.join(','), '--gateway', GW], { stdio: ['ignore', 'ignore', 'inherit'] });
const files = fs.readdirSync(tmp).filter(f => f.endsWith('.json')).sort();
const first = JSON.parse(fs.readFileSync(path.join(tmp, files[0]), 'utf8'));
const wire = { devices: first.d.map(x => x.create), links: first.l.map(x => x.create), subscriptions: files.slice(1).flatMap(f => JSON.parse(fs.readFileSync(path.join(tmp, f), 'utf8')).p.map(x => x.create)) };
fs.rmSync(tmp, { recursive: true, force: true });

/* 2. flows and screens */
const dash = DEVICES.filter(d => ids.includes(d.device)).map(d => (GW === CFG.gateway ? d : { ...d, gateway: GW }));
const flows = [];
if (argv.includes('--render')) { flows.push({ id: FLOW_ID, name: FLOW_ID, type: 'System', moduleId: 'simsShared', description: 'Renders the live dashboard page for a plant simulator device (sims/fuuz/dashboards). Request {device, theme}; returns {data:{markdown}}, an iframe srcdoc the screen shows in a DisplayText.', nodes: renderFlow([]).nodes }); }
if (argv.includes('--seed')) { const f = seedFlow(DEVICES); flows.push(asPlan(f.header.name, f)); }
for (const d of dash.filter(x => x.device !== 'simsLogixL83e')) { flows.push(asPlan(names(d).flow, liveFlow(d))); }
/* MQTT dashboards keep their last values (native/last-values.mjs): the PlantSimNativeValue model, the shared store flow,
   then an Edge collector each */
const keep = dash.filter(stored);
if (keep.length) { const f = storeSystemFlow(DEVICES); flows.push(asPlan(f.header.name, f)); }
for (const d of keep) { const f = storeFlow(d); flows.push(asPlan(f.header.name, f)); }   /* Edge, bound to the gateway */
const dataModels = keep.length ? [MODEL] : [];
for (const p of CFG.packages.filter(p => (p.devices || [{ id: p.device }]).some(x => ids.includes(x.id)))) {
  for (const f of p.flows || []) { if (!OWN[f]) { throw new Error(`${p.id}: no builder here for flow ${f}`); } flows.push(asPlan(f, OWN[f])); }
}
const screens = dash.map(d => ({ id: d.screenId, name: d.screen, moduleId: d.module, description: `Live dashboard for ${d.device}: device health, every metric, live streaming values and the native event console.`, design: screen(d) }));
const modules = [...new Set([...dash.map(d => d.module), ...flows.map(f => f.moduleId)])];

const plan = { gateway: GW, modules, wire, dataModels, flows, screens, access: argv.includes('--access') ? updateDoc(ids) : null };
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, 'plan.json'), JSON.stringify(plan));
console.log(`plan.json: ${wire.devices.length} devices, ${wire.subscriptions.length} subscriptions, ${dataModels.length} data models, ${flows.length} flows (${flows.map(f => f.id).join(', ')}), ${screens.length} screens${plan.access ? ', access' : ''}`);
