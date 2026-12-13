// Every simulator the root compose (sims/docker-compose.yml) can start, whether it is running or not.
// Read straight from the compose files, so it needs no Docker: the launch panel lists what can be launched,
// gen.mjs adds the UI ports to the Caddyfile, and launcher.mjs only starts services named here.
//
//   catalog(simsDir) -> [{ app, file, title, service, uiPort, ports: [host ports], ip, targets: { host port: container
//                          port }, support }]
// ip is the service's plant-floor address: the portal's Caddy reaches it there (ip:container port), because the
// published ports are bound to the Docker host's loopback (SIMS_BIND), which a container can't reach on a Linux engine.
//
// `support` marks services with no config UI (brokers, QuestDB): started with their app, not listed on their own.
// Parsing is line-based on purpose: the compose files are written by hand in one style, and a YAML parser would
// be the portal's first dependency.
import fs from 'node:fs';
import path from 'node:path';

const BIND = String.raw`(?:\$\{SIMS_BIND:-[\d.]+\}:|[\d.]+:)?`;   // ${SIMS_BIND:-127.0.0.1}: or 127.0.0.1:
const PORT = new RegExp(String.raw`^\s+-\s+"?${BIND}\$\{(\w+):-(\d+)\}:(\d+)(?:\/\w+)?"?`);   // - "${SIMS_BIND:-127.0.0.1}:${X_UI_PORT:-7045}:8080"
const FIXED = new RegExp(String.raw`^\s+-\s+"?${BIND}(\d+):(\d+)(?:\/\w+)?"?`);               // - "1883:1883"

export function includedFiles(simsDir) {
  const root = fs.readFileSync(path.join(simsDir, 'docker-compose.yml'), 'utf8');
  return [...root.matchAll(/^\s+-\s+((?:apps|\.sims)\/[\w-]+\/docker-compose\.yml)\s*$/gm)].map(m => m[1]);
}

/* the first comment line of a compose file, cleaned of "Runs alone: ..." */
function titleOf(text, app) {
  const first = (text.match(/^#\s*(.+)$/m) || [])[1] || app;
  return first.replace(/\s*(?:Runs alone|alone):.*$/i, '').replace(/\s*\(README\.md\)\.?/, '').replace(/[.:]\s*$/, '').trim() || app;
}

export function parseCompose(text, app, file) {
  const out = [];
  let inServices = false, cur = null, inPorts = false;
  for (const line of text.split('\n')) {
    if (/^\S/.test(line)) { inServices = /^services:\s*$/.test(line); cur = null; inPorts = false; continue; }
    if (!inServices) { continue; }
    const svc = line.match(/^ {2}([\w.-]+):\s*$/);
    if (svc) { cur = { app, file, title: titleOf(text, app), service: svc[1], uiPort: null, ports: [], ip: null, targets: {} }; out.push(cur); inPorts = false; continue; }
    if (!cur) { continue; }
    const ip = line.match(/^\s+(?:plant-floor:\s*\{\s*)?ipv4_address:\s*(172\.30\.0\.\d+)/);
    if (ip) { cur.ip = ip[1]; }
    if (/^ {4}ports:\s*$/.test(line)) { inPorts = true; continue; }
    if (/^ {4}\S/.test(line)) { inPorts = false; continue; }
    if (!inPorts) { continue; }
    const m = line.match(PORT);
    if (m) { const host = +m[2]; if (!cur.ports.includes(host)) { cur.ports.push(host); cur.targets[host] = +m[3]; } if (+m[3] === 8080 && !cur.uiPort) { cur.uiPort = host; } continue; }
    const f = line.match(FIXED);
    if (f) { const host = +f[1]; if (!cur.ports.includes(host)) { cur.ports.push(host); cur.targets[host] = +f[2]; } if (+f[2] === 8080 && !cur.uiPort) { cur.uiPort = host; } }
  }
  for (const s of out) { s.support = !s.uiPort; }
  return out;
}

/* the protocol family a simulator is grouped under on the panel */
export function familyOf(protocol = '', app = '') {
  const p = (protocol + ' ' + app).toLowerCase();
  if (/sap|odata|bapi/.test(p)) { return 'Business systems'; }
  if (/historian|questdb/.test(p)) { return 'Historian'; }
  if (/opc ua|opcua/.test(p) && /modbus/.test(p)) { return 'OPC UA + Modbus'; }
  if (/opc ua|opcua/.test(p)) { return 'OPC UA'; }
  if (/modbus/.test(p)) { return 'Modbus TCP'; }
  if (/ethernet\/ip|enip/.test(p)) { return 'EtherNet/IP'; }
  if (/s7comm|s7-/.test(p)) { return 'Siemens S7'; }
  if (/mqtt/.test(p)) { return 'MQTT'; }
  if (/mtconnect/.test(p)) { return 'MTConnect'; }
  if (/i3x/.test(p)) { return 'i3X'; }
  if (/open protocol|torque/.test(p)) { return 'Open Protocol'; }
  if (/zpl|label/.test(p)) { return 'Labels'; }
  return 'Other';
}

/* the app's own title and protocol, from the startSim({ app: { title, protocol } }) in its main.mjs */
function appInfo(simsDir, app) {
  let src = '';
  try { src = fs.readFileSync(path.join(simsDir, '.sims', app, 'src', 'main.mjs'), 'utf8'); } catch { /* none (not fetched: node tools/fetch-sims.mjs all) */ }
  const title = (src.match(/title:\s*'([^']+)'/) || [])[1];
  const protocol = (src.match(/protocol:\s*'([^']+)'/) || [])[1];
  return { title: title ? title.replace(/\s+simulator\b/i, '').trim() : null, protocol: protocol || null };
}

/* where main.mjs does not name the app (or names a preset), or the app is a published image with no source here */
const TITLES = { historian: 'Plant historian', 'coil-line': 'Steel coil processing line', 'ecoat-line': 'E-coat paint line', 'sap-odata-mock': 'SAP Gateway OData (production orders)' };
const PROTOCOLS = { 'coil-line': 'OPC UA', 'ecoat-line': 'OPC UA', 'sap-odata-mock': 'SAP OData V2' };

export function catalog(simsDir) {
  return includedFiles(simsDir).flatMap(file => {
    const app = file.split('/')[1];
    let text;
    try { text = fs.readFileSync(path.join(simsDir, file), 'utf8'); } catch { return []; }
    const info = appInfo(simsDir, app);
    const protocol = info.protocol || PROTOCOLS[app] || null;
    return parseCompose(text, app, file).map(s => ({
      ...s, title: TITLES[app] || info.title || s.title, protocol, family: familyOf(protocol || '', app)
    }));
  });
}
