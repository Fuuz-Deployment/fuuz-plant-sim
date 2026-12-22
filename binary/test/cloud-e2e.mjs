/*
 * The cloud tunnel end to end on localhost, with the local provider and a real simulator:
 *   node test/cloud-e2e.mjs [--app <sims/apps/mtconnect-cnc folder with its node_modules>]
 * Starts the MTConnect CNC simulator (one machine; a checkout's app or a release's folder) on free ports, exposes it, issues a key, and checks:
 * a read with the key (200, control API and MTConnect), without a key, with a wrong key, a forbidden
 * route, the console and MCP (401), then revokes the key (401). Its own data folder; nothing else runs.
 */
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cloudManager } from '../src/cloud.mjs';
import { startCommand } from '../src/hub.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const i = process.argv.indexOf('--app');
/* the real path: a release folder may be a junction, and a simulator's `main` check compares its own URL with argv[1] */
const app = fs.realpathSync(path.resolve(i > 0 ? process.argv[i + 1] : path.join(HERE, '..', '..', 'sims', 'apps', 'mtconnect-cnc')));
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const sleep = ms => new Promise(r => setTimeout(r, ms));

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kojo-cloud-e2e-'));
const simJson = JSON.parse(fs.readFileSync(path.join(app, 'install', 'sim.json'), 'utf8'));
const ui = await freePort(), proto = await freePort();
const env = { ...simJson.env, INSTANCES: 'fanuc-lathe', FANUC_LATHE_PROTOCOL_PORT: String(proto), UI_PORT: String(ui), STATE_FILE: path.join(home, 'sim', 'config.json') };
fs.mkdirSync(path.join(home, 'sim'), { recursive: true });
const cmd = startCommand(JSON.parse(fs.readFileSync(path.join(app, 'package.json'), 'utf8')));
const child = spawn(process.execPath, cmd, { cwd: app, env: { ...process.env, ...env }, stdio: ['ignore', fs.openSync(path.join(home, 'sim.log'), 'a'), fs.openSync(path.join(home, 'sim.log'), 'a')], windowsHide: true });
const results = [];
let failed = 0;
const check = (what, got, want) => { const pass = want.includes(got); if (!pass) { failed++; } results.push((pass ? 'PASS ' : 'FAIL ') + what + ': ' + got + (pass ? '' : ' (want ' + want.join(' or ') + ')')); };
let cloud = null;
try {
  let up = false;
  for (let n = 0; n < 150 && !up; n++) { try { up = (await fetch('http://127.0.0.1:' + proto + '/probe')).ok && (await fetch('http://127.0.0.1:' + ui + '/api/health')).ok; } catch { /* starting */ } if (!up) { await sleep(200); } }
  if (!up) { throw new Error('the simulator did not come up; its log:\n' + fs.readFileSync(path.join(home, 'sim.log'), 'utf8').slice(-3000)); }
  const sim = { id: simJson.id, title: simJson.title, ui, env, dir: app };
  cloud = cloudManager({ home, sims: () => [sim], port: 0, provider: 'local', log: l => console.log('  ' + l) });
  await cloud.expose(sim.id, true);
  const base = cloud.status().provider.url;
  console.log('simulator ' + sim.id + ' ui ' + ui + ', MTConnect ' + proto + '; tunnel listener ' + base);
  const { key, record } = cloud.issue({ label: 'e2e tenant', sims: [sim.id] });
  const get = (p, headers = {}, method = 'GET') => fetch(base + p, { method, headers, ...(method === 'POST' ? { body: '{}' } : {}) });
  const auth = { authorization: 'Bearer ' + key };
  const cur = await get('/s/mtconnect-cnc/mtconnect-fanuc-lathe/current', auth);
  const text = await cur.text();
  check('MTConnect /current with the key', cur.status, [200]);
  check('  it is an MTConnectStreams document', /<MTConnectStreams/.test(text), [true]);
  check('control API /api/tags with the key', (await get('/s/mtconnect-cnc/api/api/tags', auth)).status, [200]);
  check('without a key', (await get('/s/mtconnect-cnc/mtconnect-fanuc-lathe/current')).status, [401]);
  check('with a wrong key', (await get('/s/mtconnect-cnc/mtconnect-fanuc-lathe/current', { authorization: 'Bearer kojo_' + cloud.identity.installId + '_' + 'A'.repeat(43) })).status, [401]);
  /* a good key on a route Kojo does not forward: 404 that names the route as not allowed (nothing reaches the simulator) */
  const refused = async (p, method) => { const r = await get(p, auth, method); const b = await r.text(); return r.status === 404 && /is not an allowed route/.test(b) ? 'refused 404' : r.status + ' ' + b.slice(0, 80); };
  check('forbidden route: fault injection', await refused('/s/mtconnect-cnc/api/api/faults', 'POST'), ['refused 404']);
  check('forbidden route: config export', await refused('/s/mtconnect-cnc/api/api/config/export'), ['refused 404']);
  check('forbidden route: streaming sample', await refused('/s/mtconnect-cnc/mtconnect-fanuc-lathe/sample?interval=1000'), ['refused 404']);
  check('the Kōjō console API', (await get('/api/hub/info', auth)).status, [401]);
  check('MCP', (await get('/mcp', auth, 'POST')).status, [401]);
  cloud.revoke(record.id);
  check('after revoke', (await get('/s/mtconnect-cnc/mtconnect-fanuc-lathe/current', auth)).status, [401]);
  check('key in the request log', JSON.stringify(cloud.log()).includes(key), [false]);
  await cloud.expose(sim.id, false);
  check('listener after the switch is off', cloud.status().listener.running, [false]);
} catch (e) { failed++; results.push('FAIL ' + (e.stack || e.message)); }
finally {
  await cloud?.shutdown();
  child.kill();
  await sleep(300);
  fs.rmSync(home, { recursive: true, force: true });
}
console.log(results.join('\n'));
console.log(failed ? 'E2E FAILED (' + failed + ')' : 'E2E OK (' + results.length + ' checks)');
process.exit(failed ? 1 : 0);
