#!/usr/bin/env node
// Discovers the running simulators and writes the portal's config:
//   site/services.json  what the landing page lists
//   Caddyfile           the landing page on :80 (each sim's page under /probe/<port>/), plus one listener per sim
//                       port, so http://<tailnet-name>:7011 is the sim on localhost:7011
//
// Caddy reaches each sim over the plant-floor network (its address and container port), which the portal joins: the
// sims publish their ports on the Docker host's loopback only (SIMS_BIND), and a container can't reach those on a Linux
// engine (Docker in WSL, a Linux server). A service that is not on plant-floor (the older ../docker stack) is reached
// at its port on the Docker host, as before. PORTAL_VIA=host reaches every sim that way (sims started with SIMS_BIND=0.0.0.0).
//
//   node sims/portal/gen.mjs            then   docker compose -f sims/portal/docker-compose.yml up -d --build
//
// Run it again after adding or removing a simulator, then the same `up -d --build`: the page and the Caddyfile are copied
// into the portal image (no bind mounts, so it also works from Windows against Docker Engine in WSL), and only the portal
// container is recreated; the tailscale container and its sign-in stay.
// Looks at containers of the compose projects in PROJECTS (and customer installs, fuuz-sim-<sim>) that publish a
// port answering HTTP on localhost. services.json also carries the catalog (catalog.mjs): every simulator the root
// compose can start, so the panel can list and launch the ones that are not running yet.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { catalog as readCatalog } from './catalog.mjs';
import { wslHostAddress } from './host.mjs';
import { brokers, caddyRoutes, caddyMqttx, MQTTX_PORT } from './mqtt.mjs';

const PROJECTS = (process.env.PORTAL_PROJECTS || 'plant-sims,plant-sim,sap-s4hana,sims-historian,sims-zpl-printer,bootcamp-gw').split(',');
const UPSTREAM = process.env.PORTAL_UPSTREAM || 'host.docker.internal';
const VIA_HOST = process.env.PORTAL_VIA === 'host';
// the launcher (launcher.mjs) runs on the Docker host; the panel reaches it at /launcher/. On Windows with Docker Engine
// in WSL that host is not host.docker.internal (host.mjs); PORTAL_LAUNCHER overrides either way.
const LAUNCHER = process.env.PORTAL_LAUNCHER || `${wslHostAddress() || UPSTREAM}:${process.env.LAUNCHER_PORT || 8098}`;
const here = new URL('.', import.meta.url);

// what a published port is, by the container port behind it (the sims' web UI is always 8080)
const ROLE = {
  8080: 'Simulator UI', 8082: 'MTConnect agent', 5000: 'MTConnect agent', 8000: 'HTTP API', 8090: 'Fleet manager API',
  5700: 'Gateway UI', 5993: 'Gateway UI', 4851: 'Status API', 4860: 'Network control API', 9000: 'QuestDB console', 8812: 'Postgres wire', 9009: 'ILP', 9003: 'QuestDB health', 80: 'HTTP', 9090: 'Prometheus',
};
// platform pieces that are not equipment, with a friendlier name
// sims without a /api/meta UI, by container name
const NAMED = {
  'sap-s4hana-sap-s4hana-1': { title: 'SAP S/4HANA (Production + EWM)', group: 'SAP OData V2' },
  'sims-historian-historian-1': { title: 'Plant historian (QuestDB)', group: 'Historian' },
  'sims-historian-historian-feeder-1': { title: 'Historian feeder', group: 'Historian' },
  'sims-historian-historian-hf-1': { title: 'High-rate edge feeder (10 Hz)', group: 'Historian' },
  'plant-sims-sap-odata-mock-1': { title: 'SAP Gateway OData (production orders)', group: 'SAP OData V2' },
  'fuuz-sim-sap-odata-mock-sap-odata-mock-1': { title: 'SAP Gateway OData (production orders)', group: 'SAP OData V2' },
};
const PLATFORM = { 'plant-sim-gateway-1': 'Fuuz device gateway', 'bootcamp-gw-gateway-1': 'Bootcamp gateway (bootcamp-gw)', 'plant-sim-netctl-1': 'Network control (netctl)', 'plant-sim-questdb-1': 'QuestDB', 'plant-sim-plant-sim-1': 'Coil line (OPC UA)', 'plant-sim-ecoat-sim-1': 'E-coat line (OPC UA)' };

const ps = execFileSync('docker', ['ps', '--format', '{{json .}}'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
const label = (c, k) => (c.Labels.split(',').find(s => s.startsWith(k + '=')) || '').slice(k.length + 1);

async function probe(port, path = '/') {
  try {
    const r = await fetch(`http://localhost:${port}${path}`, { signal: AbortSignal.timeout(2500), redirect: 'manual' });
    // a redirect (QuestDB's console answers / with 301) can hold its body open: don't wait for it
    if (r.status >= 300 && r.status < 400) { r.body?.cancel().catch(() => {}); return { status: r.status, body: null }; }
    const body = r.headers.get('content-type')?.includes('json') ? await r.json().catch(() => null) : (await r.text(), null);
    return { status: r.status, body };
  } catch { return null; }
}

/* host port -> "address:container port" on plant-floor, where the portal's Caddy reaches it */
const targets = new Map();
function plantFloorIp(id) {
  try { return execFileSync('docker', ['inspect', '-f', '{{with index .NetworkSettings.Networks "plant-floor"}}{{.IPAddress}}{{end}}', id], { encoding: 'utf8' }).trim() || null; } catch { return null; }
}

const services = [];
for (const c of ps) {
  const project = label(c, 'com.docker.compose.project');
  if (!PROJECTS.includes(project) && !project.startsWith('fuuz-sim-')) continue;
  // "127.0.0.1:7011->8080/tcp" (SIMS_BIND's default), "0.0.0.0:7011->8080/tcp", ranges like "0.0.0.0:5700-5750->5700-5750/tcp"
  const seen = new Set();
  const maps = [...c.Ports.matchAll(/(?:0\.0\.0\.0|127\.0\.0\.1):(\d+)(?:-(\d+))?->(\d+)(?:-\d+)?\/tcp/g)].flatMap(m => {
    const lo = +m[1], hi = +(m[2] || m[1]), c0 = +m[3];
    return Array.from({ length: hi - lo + 1 }, (_, i) => ({ host: lo + i, container: c0 + i }));
  }).filter(m => !seen.has(m.host) && seen.add(m.host));
  const ip = plantFloorIp(c.ID);
  for (const m of maps) { if (ip && !targets.has(m.host)) { targets.set(m.host, `${ip}:${m.container}`); } }
  const links = [];
  for (const m of maps) {
    const r = await probe(m.host);
    if (!r || r.status >= 400) continue;               // not HTTP, or nothing at /
    const role = ROLE[m.container] || (m.container > 5700 && m.container <= 5750 ? 'Gateway HTTP endpoint' : `HTTP :${m.container}`);
    links.push({ port: m.host, role, primary: m.container === 8080 || m.container === 5700 || m.container === 5993 });
  }
  if (!links.length) continue;
  links.sort((a, b) => b.primary - a.primary || a.port - b.port);
  const ui = links.find(l => l.role === 'Simulator UI');
  const meta = ui ? (await probe(ui.port, '/api/meta'))?.body?.app : null;
  services.push({
    id: c.Names, service: label(c, 'com.docker.compose.service'), project,
    group: (PLATFORM[c.Names] || project === 'plant-sim') ? 'Platform' : (NAMED[c.Names]?.group || meta?.protocol || 'Other'),
    title: PLATFORM[c.Names] || NAMED[c.Names]?.title || (meta?.title || label(c, 'com.docker.compose.service')).replace(/ simulator$/i, ''),
    protocol: meta?.protocol || null, version: meta?.version || null,
    metaPort: ui ? ui.port : null, links,
  });
}
services.sort((a, b) => (a.group === 'Platform') - (b.group === 'Platform') || a.group.localeCompare(b.group) || a.title.localeCompare(b.title));

const catalog = readCatalog(fileURLToPath(new URL('..', here)));
// a running service keeps the catalog entry it was started from (the root compose names services the same way)
for (const s of services) {
  const c = catalog.find(x => x.service === s.service);
  if (c) { s.catalog = c.service; s.family = c.family; }
}
// the catalog's UI ports too, so a simulator launched from the panel is reachable without regenerating
const ports = [...new Set([...services.flatMap(s => s.links.map(l => l.port)), ...catalog.filter(c => c.uiPort).map(c => c.uiPort)])].sort((a, b) => a - b);
for (const c of catalog) { for (const [h, cp] of Object.entries(c.targets || {})) { if (c.ip && !targets.has(+h)) { targets.set(+h, `${c.ip}:${cp}`); } } }
const to = p => (!VIA_HOST && targets.get(p)) || `${UPSTREAM}:${p}`;
if (ports.includes(80)) throw new Error('a service publishes port 80, which the portal uses');

if (ports.includes(MQTTX_PORT)) throw new Error(`a service publishes port ${MQTTX_PORT}, which the portal's MQTT explorer uses`);
const mqtt = brokers();

const caddy = [
  '# generated by gen.mjs: do not edit',
  // admin stays on its default localhost:2019 (inside the container only) so `caddy reload` works
  '{', '\tauto_https off', '}', '',
  ':80 {',
  '\troot * /srv',
  ...ports.map(p => `\tredir /probe/${p} /probe/${p}/ 301\n\thandle_path /probe/${p}/* {\n\t\treverse_proxy ${to(p)}\n\t}`),
  `\thandle_path /launcher/* {\n\t\treverse_proxy ${LAUNCHER}\n\t}`,
  ...caddyRoutes(VIA_HOST ? UPSTREAM : null, mqtt),
  '\thandle {', '\t\theader /services.json Cache-Control no-store', '\t\tfile_server', '\t}',
  '}', '',
  ...caddyMqttx(VIA_HOST ? UPSTREAM : null, mqtt), '',
  ...ports.map(p => `:${p} {\n\treverse_proxy ${to(p)}\n}`), '',
].join('\n');

fs.mkdirSync(new URL('site/', here), { recursive: true });
fs.writeFileSync(new URL('site/services.json', here), JSON.stringify({ generated: new Date().toISOString(), services, catalog, mqtt: { port: MQTTX_PORT, brokers: mqtt } }, null, 1) + '\n');
fs.writeFileSync(new URL('Caddyfile', here), caddy);
console.log(`${services.length} running, ${catalog.length} in the catalog, ${ports.length} ports -> site/services.json, Caddyfile (launcher at ${LAUNCHER})`);
console.log('apply: docker compose up -d --build   (from sims/portal; the page and Caddyfile are copied into the portal image)');
