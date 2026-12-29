/*
 * End to end, with a built executable and a release's simulators (not part of npm test):
 *   node test/e2e.mjs [fuuz-sim(.exe)] --release <folder | owner/name[@x.y.z]> [--shift 10000]
 * <folder> is what `node sims/install/build-sims.mjs --out <folder>` writes. With a throwaway home, and every port
 * moved by --shift so that a Kōjō already running here is left alone: installs every simulator, starts each and opens
 * its page, runs, stops and restores every built-in scenario, damages a simulator and installs it again, removes one,
 * and quits. A simulator that this computer cannot run (an address or a download it lacks) is named, with its reason.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

const { values: opt, positionals: [file] } = parseArgs({ allowPositionals: true, options: { release: { type: 'string' }, shift: { type: 'string', default: '10000' } } });
if (!opt.release) { console.error('--release <folder | owner/name[@x.y.z]> is required'); process.exit(2); }
const WIN = process.platform === 'win32';
const exe = path.resolve(file || path.join(import.meta.dirname, '..', 'dist', 'fuuz-sim-' + (WIN ? 'win' : process.platform) + '-' + process.arch + (WIN ? '.exe' : '')));
const release = fs.existsSync(opt.release) ? path.resolve(opt.release) : opt.release;
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kojo-e2e-'));
const [dash, api, opcua, cloud] = [4880, 4851, 4850, 4890].map(p => p + Number(opt.shift));
const BASE = 'http://localhost:' + dash;

let failed = 0;
const check = (ok, what, detail = '') => { failed += !ok; console.log((ok ? 'ok    ' : 'FAIL  ') + what + (detail ? ': ' + detail : '')); };
const get = async p => { const r = await fetch(BASE + p); if (!r.ok) { throw new Error(p + ' ' + r.status); } return r.json(); };
const post = async (p, body = {}) => { const r = await fetch(BASE + p, { method: 'POST', headers: { 'content-type': 'application/json', origin: BASE }, body: JSON.stringify(body) }); return { ok: r.ok, ...await r.json() }; };
const until = async (test, seconds) => {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await new Promise(r => setTimeout(r, 500))) { const v = await test().catch(() => null); if (v) { return v; } }
  return null;
};
const sims = async () => (await get('/api/hub/sims')).sims;
const sim = async id => (await sims()).find(s => s.id === id);
const settled = s => ['running', 'failed'].includes(s.state);

const log = path.join(home, 'e2e.log');
const out = fs.openSync(log, 'a');
const app = spawn(exe, ['--no-open', '--no-shortcuts', '--port', dash, '--api-port', api, '--opcua-port', opcua, '--cloud-port', cloud].map(String), { env: { ...process.env, FUUZ_SIM_HOME: home }, stdio: ['ignore', out, out] });
const exited = new Promise(r => app.on('exit', r));
try {
  check(await until(() => get('/api/hub/info'), 60), 'starts');
  await post('/api/hub/settings', { releaseSource: release });
  const listed = (await get('/api/hub/release?refresh=1')).sims || [];
  check(listed.length > 0, 'the release lists its simulators', String(listed.length));
  for (const s of listed) { await post('/api/hub/release/' + s.id + '/install'); }
  check(await until(async () => (await sims()).length === listed.length, 300), 'every simulator installs');

  for (const s of await sims()) { await post('/api/hub/sims/' + s.id + '/ports', { map: Object.fromEntries(s.ports.map(p => [p, p + Number(opt.shift)])) }); }
  const refused = {};
  const broker = await new Promise(r => { const s = net.connect(1883, '127.0.0.1', () => { s.destroy(); r(true); }).on('error', () => r(false)); });
  await Promise.all((await sims()).map(async s => {
    if (broker && s.needs.includes('broker')) { refused[s.id] = 'a broker runs here, and this one would push another Kōjō\'s same client off it'; return; }
    const r = await post('/api/hub/sims/' + s.id + '/start');
    if (!r.ok) { refused[s.id] = r.error; }
  }));
  await until(async () => (await sims()).every(s => refused[s.id] || settled(s)), 90);
  const running = (await sims()).filter(s => s.state === 'running');
  for (const s of (await sims()).filter(x => x.state !== 'running')) {
    const why = refused[s.id] || (await get('/api/hub/sims/' + s.id + '/log')).text?.match(/(?:Error|\[cause\]): .*/g)?.at(-1) || s.state;
    console.log('note  ' + s.id + ' does not run here: ' + why);
  }
  const silent = (await Promise.all(running.map(async s => ((await fetch('http://127.0.0.1:' + s.ui).catch(() => null))?.ok ? null : s.id)))).filter(Boolean);
  check(running.length > 0 && !silent.length, running.length + ' of ' + listed.length + ' simulators run, and their pages open', silent.join(', '));

  await post('/api/sim/plant', { type: 'food-beverage', size: 'S' });
  check(await until(async () => (await get('/api/sim/health')).plant, 20), 'the plant engine runs a plant');
  for (const s of (await get('/api/hub/scenarios')).scenarios) {
    const started = await post('/api/hub/scenarios/' + s.id + '/run');
    const run = async () => (await get('/api/hub/scenario-runs')).runs.find(r => r.runId === started.runId);
    await until(async () => (await run()).steps.some(x => x.status !== 'pending'), 20);
    const errors = (await run())?.steps.filter(x => x.status === 'failed').map(x => x.result) || [started.error];
    const stopped = await post('/api/hub/scenarios/' + s.id + '/stop');
    check(started.ok && !errors.length && stopped.restored?.length > 0, 'scenario ' + s.id + ' runs, stops and restores', errors.join('; '));
  }

  const victim = running[0].id;
  await post('/api/hub/sims/' + victim + '/stop');
  fs.writeFileSync(path.join(home, 'sims', victim, 'install', 'sim.json'), '{');
  check((await sims()).length === listed.length && (await sim(victim)).error, 'a damaged simulator is listed beside the others');
  await post('/api/hub/release/' + victim + '/install');
  check(await until(async () => !(await sim(victim)).error, 60), 'and can be installed again');
  const removed = await until(async () => (await post('/api/hub/sims/' + victim + '/remove', { data: true })).ok, 20);   /* refused while the install finishes */
  check(removed && !(await sim(victim)) && !fs.existsSync(path.join(home, 'sim-data', victim)), 'removed with its data');

  await post('/api/hub/quit');
  const code = await Promise.race([exited, new Promise(r => setTimeout(r, 60000, 'still running'))]);
  const left = (await Promise.all(running.map(s => fetch('http://127.0.0.1:' + s.ui).then(() => s.id, () => null)))).filter(Boolean);
  check(code === 0 && !left.length, 'quits, and every simulator with it', code === 0 ? left.join(', ') : String(code));
} catch (e) { check(false, 'the run', e.stack); } finally {
  app.kill();
  fs.closeSync(out);
}
if (failed) { console.log(failed + ' failed; the log and the data: ' + home); process.exitCode = 1; }
else { fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); console.log('E2E OK'); }
