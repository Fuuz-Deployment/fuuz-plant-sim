/*
 * cloud-routes.mjs: what the Kōjō cloud tunnel may forward to each simulator. Data, not code: one entry
 * per simulator id, each with its faces (an HTTP port of the simulator) and the routes allowed on it.
 *
 * A tunnel request is  /s/<sim id>/<face>/<path on that port>
 *   e.g. /s/sap-s4hana/odata/sap/opu/odata/sap/API_PRODUCT_SRV/A_Product?$top=5
 *        /s/opcua-food-plant/api/api/tags
 *
 * face.port: 'ui' (the simulator's UI port: the shared control API of sims/core), or the name of a
 *   variable in its install/sim.json env (PROTOCOL_PORT, REST_PORT, ...). face.instances: the env
 *   variable listing instances (mtconnect-cnc INSTANCES); then port is a template with {INST}
 *   (the instance id upper-cased, - as _) and the face is named <face>-<instance>.
 * route: { m: methods, p: path pattern } where a segment `:x` is any one segment and a final `*` is
 *   any rest (none included). Only GET and HEAD, except `post-query` routes (reads by POST: i3X,
 *   Prometheus) marked q: true. refuseQuery: query parameters that are refused (streaming).
 * writes: routes that write one named field, `:field` in the path; allowed only for a simulator whose
 *   exposure lists that field and a read-write key (Cloud tab, per simulator, off by default).
 * refuseIfEnv: the simulator is not exposed when one of these is set in its env (it talks to something
 *   real: the historian on an external InfluxDB).
 *
 * Found in sims/apps/<id>/src (server/index.ts, routes.ts, main.ts) and sims/core/API.md, 2026-12-20.
 */

const R = ['GET', 'HEAD'];
const g = (...paths) => paths.map(p => ({ m: R, p }));
const q = (...paths) => paths.map(p => ({ m: ['POST'], p, q: true }));

/* the shared control API (sims/core, every startSim app, on its UI port): the read side only */
export const CORE_READ = g('/api/health', '/api/meta', '/api/device', '/api/snapshot', '/api/model', '/api/groups', '/api/tags', '/api/tags/:id',
  '/api/alarms', '/api/alarms/history', '/api/postings', '/api/fuuz/status');
/* writes a tag as the UI does: { value } */
export const CORE_WRITE = [{ m: ['POST'], p: '/api/tags/:field/write' }];
/* never forwarded, whatever an entry says: the console, settings, MCP, faults, run/stop, plant swap, upload, backfill */
export const NEVER = [/^\/api\/(faults|scenarios|config|presets|log|clients)(\/|$)/, /\/(backfill|reset|import|upload|quit|settings)(\/|$)/i, /^\/api\/hub(\/|$)/, /^\/mcp(\/|$)/, /^\/ws(\/|$)/];

const core = (...extra) => ({ api: { port: 'ui', routes: [...CORE_READ, ...extra], writes: CORE_WRITE } });
const PLANT_SIM_READ = ['/health', '/host', '/plant-types', '/plant-types/:id/preview', '/plant-types/:id/tags', '/plant', '/state', '/machines/:code', '/tree', '/tags', '/events', '/facts', '/commands', '/params', '/scenarios'];
const MTC = ['/', '/probe', '/current', '/sample', '/assets', '/asset/:id', '/:device/probe', '/:device/current', '/:device/sample', '/:device/assets', '/:device/asset/:id'];

export const ALLOWLIST = {
  'sap-ecc': { faces: { ...core(...g('/api/ecc/summary', '/api/ecc/orders', '/api/ecc/orders/:aufnr', '/api/ecc/materials', '/api/ecc/stock', '/api/ecc/sales', '/api/ecc/docs', '/api/ecc/tables', '/api/ecc/tables/:tab', '/api/ecc/functions')),
    /* the RFC over HTTP front: its listing and WSDL; function calls are POSTs (phase 2: a read-only function list) */
    rfc: { port: 'PROTOCOL_PORT', routes: g('/', '/rfc/v1', '/sap/public/ping', '/rfc/v1/functions', '/rfc/v1/functions/:name', '/sap/bc/soap/wsdl11', '/sap/bc/soap/wsdl') } } },
  'sap-s4hana': { faces: { ...core(...g('/api/s4/summary', '/api/s4/orders', '/api/s4/orders/:id', '/api/s4/stock', '/api/s4/docs', '/api/s4/ewm', '/api/s4/deliveries', '/api/s4/services')),
    odata: { port: 'PROTOCOL_PORT', routes: g('/health', '/sim/ewm/stock', '/sap/opu/odata/sap/*') } } },
  /* one server on PORT: the mock's own page and OData (fe-mockserver-core) */
  'sap-odata-mock': { faces: { odata: { port: 'PORT', routes: g('/health', '/sap/opu/odata/sap/ZPP_PRODORD_SRV/*') } } },
  'mtconnect-cnc': { faces: { ...core(), mtconnect: { port: '{INST}_PROTOCOL_PORT', instances: 'INSTANCES', routes: g(...MTC), refuseQuery: ['interval'] } } },
  'i3x-packaging': { faces: { ...core(), i3x: { port: 'PROTOCOL_PORT', routes: [...g('/', '/v1/info', '/v1/namespaces', '/v1/objecttypes', '/v1/relationshiptypes', '/v1/objects'),
    ...q('/v1/objecttypes/query', '/v1/relationshiptypes/query', '/v1/objects/list', '/v1/objects/related', '/v1/objects/value', '/v1/objects/history')] } } },
  /* the historian runs its own servers (not startSim) */
  historian: { refuseIfEnv: ['HISTORIAN_URL'], faces: {
    api: { port: 'ui', routes: g('/', '/api/health', '/health', '/api/status', '/status', '/api/catalog', '/catalog') },
    hf: { port: 'HF_STATUS_PORT', routes: g('/', '/health', '/status', '/tags') },
    /* InfluxDB 3: health and read-only SQL / InfluxQL; no writes, no /query (v1) */
    influx: { port: 'HISTORIAN_DB_PORT', routes: g('/health', '/ping', '/api/v3/query_sql', '/api/v3/query_influxql') } } },
  'zpl-printer': { faces: core(...g('/api/printer', '/api/labels', '/api/labels/queue', '/api/labels/:id')) },
  'mqtt-amr-fleet': { faces: { ...core(), rest: { port: 'REST_PORT', routes: g('/', '/api/v1', '/api/v1/status', '/api/v1/kpi', '/api/v1/robots', '/api/v1/robots/:serial', '/api/v1/missions', '/api/v1/missions/:id', '/api/v1/map', '/api/v1/events', '/api/v1/mission-options') } } },
  'ai-datacenter': { faces: { ...core(),
    dcgm: { port: 'DCGM_PORT', routes: g('/metrics', '/node/:host/metrics', '/health') },
    prometheus: { port: 'PROM_PORT', routes: [...g('/-/healthy', '/-/ready', '/api/v1/query', '/api/v1/labels', '/api/v1/label/:l/values', '/api/v1/targets'), ...q('/api/v1/query')] },
    redfish: { port: 'REDFISH_PORT', routes: g('/redfish', '/redfish/*') },
    slurm: { port: 'SLURM_PORT', routes: g('/slurm/:v/jobs', '/slurm/:v/nodes', '/slurm/:v/ping', '/slurm/:v/diag') } } },
  'coil-line': { faces: { ...core(...g(...PLANT_SIM_READ.map(p => '/api/plant-sim' + p))), control: { port: 'CONTROL_PORT', routes: g('/', ...PLANT_SIM_READ) } } },
  'ecoat-line': { faces: core(...g('/api/ecoat/spec', '/api/ecoat/line')) },
  's7-siemens': { faces: core(...g('/api/s7/status')) },
  /* MT-SICS, continuous output and shared data are TCP, not HTTP; the scale's REST read side on the UI port (load, tare, zero, fill are POSTs) */
  'weigh-scale': { faces: core(...g('/api/scale', '/api/scale/events', '/api/scale/fields')) },
  /* the rest: their device protocol is not HTTP (OPC UA, Modbus, EtherNet/IP, MQTT, Open Protocol); the control API's read side */
  ...Object.fromEntries(['bms-building', 'enip-cheese', 'enip-logix', 'modbus-distillery', 'modbus-energy', 'modbus-fanuc-robot', 'mqtt-auto-plant', 'mqtt-factory',
    'omron-nx', 'opcua-aerospace', 'opcua-food-plant', 'opcua-mes', 'openprotocol-torque'].map(id => [id, { faces: core() }]))
};

/* a path pattern as a matcher: { re, keys } */
const cache = new Map();
function compile(p) {
  if (cache.has(p)) { return cache.get(p); }
  const keys = [];
  const segs = p.split('/').filter(Boolean);
  let src = '';
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    if (s === '*' && i === segs.length - 1) { src += '(?:/.*)?'; break; }
    if (s.startsWith(':')) { keys.push(s.slice(1)); src += '/([^/]+)'; } else { src += '/' + s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
  }
  const out = { re: new RegExp('^' + (src || '/') + '/?$'), keys };
  cache.set(p, out);
  return out;
}
const match = (pattern, pathname) => {
  const { re, keys } = compile(pattern);
  const m = re.exec(pathname);
  return m ? Object.fromEntries(keys.map((k, i) => [k, decodeURIComponent(m[i + 1])])) : null;
};

const instKey = i => String(i).toUpperCase().replace(/[^A-Z0-9]/g, '_');
/* a simulator's faces with their ports, from its sim.json env: [{ name, port, routes, writes, refuseQuery }] */
export function facesFor(sim, list = ALLOWLIST) {
  const entry = list[sim.id];
  if (!entry) { return []; }
  const env = sim.env || {};
  const out = [];
  for (const [name, f] of Object.entries(entry.faces)) {
    const port = v => (v === 'ui' ? Number(sim.ui) : Number(env[v]) || null);
    if (f.instances) {
      for (const inst of String(env[f.instances] || '').split(',').map(s => s.trim()).filter(Boolean)) {
        out.push({ name: name + '-' + inst, port: port(f.port.replace('{INST}', instKey(inst))), routes: f.routes, writes: f.writes || [], refuseQuery: f.refuseQuery || [] });
      }
    } else { out.push({ name, port: port(f.port), routes: f.routes, writes: f.writes || [], refuseQuery: f.refuseQuery || [] }); }
  }
  return out.filter(f => f.port);
}

/* why a simulator may not be exposed (null when it may): no allowlist, real-device settings */
export function refusal(sim, simJson = {}, list = ALLOWLIST) {
  const entry = list[sim.id];
  if (!entry) { return 'no cloud allowlist for this simulator'; }
  if (simJson.realDevice === true || simJson.cloud?.expose === false) { return 'its sim.json marks it as connected to real equipment'; }
  const env = sim.env || {};
  const real = (entry.refuseIfEnv || []).filter(k => env[k] || process.env[k]);
  if (real.length) { return 'it is configured with real-device settings (' + real.join(', ') + ')'; }
  if (!facesFor(sim, list).length) { return 'no HTTP port found in its sim.json'; }
  return null;
}

/*
 * Is this request allowed? { ok, face, upstreamPath, write?, field?, reason }
 * pathname is the part after /s/<sim>/ ("<face>/<rest>"); search the query string ('' or '?…').
 * writeFields: the fields this simulator's exposure lets a read-write key write.
 */
export function allow({ sim, method, rest, search = '', writeFields = [], list = ALLOWLIST }) {
  const segs = rest.split('/');
  const faceName = segs.shift();
  const face = facesFor(sim, list).find(f => f.name === faceName);
  if (!face) { return { ok: false, reason: 'no such face' }; }
  let upstreamPath = '/' + segs.join('/');
  /* no dot segments, no encoded slashes or backslashes, no double slashes: the path is what it says */
  if (/(^|\/)\.\.?(\/|$)/.test(upstreamPath) || /%2f|%5c|%2e|\\/i.test(upstreamPath) || /\/\//.test(upstreamPath)) { return { ok: false, reason: 'path not allowed' }; }
  let decoded;
  try { decoded = decodeURIComponent(upstreamPath); } catch { return { ok: false, reason: 'bad path' }; }
  if (NEVER.some(re => re.test(decoded))) { return { ok: false, reason: 'never forwarded' }; }
  const params = new URLSearchParams(search);
  if (face.refuseQuery.some(k => params.has(k))) { return { ok: false, reason: 'query parameter not allowed' }; }
  const m = String(method).toUpperCase();
  for (const r of face.routes) {
    if (r.m.includes(m) && match(r.p, upstreamPath)) { return { ok: true, face, upstreamPath, write: false }; }
  }
  for (const r of face.writes) {
    const got = r.m.includes(m) && match(r.p, upstreamPath);
    if (got) {
      if (!writeFields.includes(got.field)) { return { ok: false, reason: 'field not writable: ' + got.field, write: true }; }
      return { ok: true, face, upstreamPath, write: true, field: got.field };
    }
  }
  return { ok: false, reason: 'route not allowed' };
}

/*
 * a face's example request path for the Get started guide and the tunnel test (no leading slash):
 * the first of PREFER it allows, else its first fixed GET route that is not a health check or the
 * root, else a health check, else the root. A final `*` is cut off (the OData service root).
 */
const PREFER = ['/current', '/api/tags', '/probe', '/v1/info', '/api/v1/status', '/api/v1/targets', '/metrics', '/api/status', '/status', '/rfc/v1/functions', '/redfish'];
const HEALTH = /(^|\/)(health|healthy|ready|ping)$/;
/* a face with only parameter routes (Slurm's /slurm/:v/jobs): a sample value for the parameter */
const SAMPLE = { v: 'v0.0.40' };
export function examplePath(face) {
  const gets = face.routes.filter(r => r.m.includes('GET')).map(r => r.p.replace(/\/\*$/, '')).filter(p => p && !p.includes('*'));
  let fixed = gets.filter(p => !p.includes(':'));
  if (!fixed.length) { fixed = gets.filter(p => p.split('/').every(x => !x.startsWith(':') || SAMPLE[x.slice(1)])).map(p => p.split('/').map(x => (x.startsWith(':') ? SAMPLE[x.slice(1)] : x)).join('/')); }
  const pick = PREFER.find(p => fixed.includes(p)) || fixed.find(p => p !== '/' && !HEALTH.test(p)) || fixed.find(p => HEALTH.test(p)) || fixed[0] || '/';
  return pick.replace(/^\/+/, '');
}

/* for the Cloud tab: each face's port and routes as text, and its example path */
export const describeFaces = sim => facesFor(sim).map(f => ({ name: f.name, port: f.port, example: examplePath(f),
  routes: f.routes.map(r => (r.q ? 'POST (query) ' : 'GET ') + r.p), writes: f.writes.map(r => r.m.join('/') + ' ' + r.p), refuseQuery: f.refuseQuery }));
