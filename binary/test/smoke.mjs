/*
 * Smoke test of a built executable (not part of npm test: it needs `node build.mjs` first).
 *   node test/smoke.mjs [path/to/fuuz-sim(.exe)]
 * Starts it twice on spare ports with a throwaway home (first start unpacks, second reuses), then:
 * the dashboard and its API, the console page, /api/sim/health through the console, a plant swap, an OPC UA read of a live
 * signal, and a clean stop. Then the AI path: `fuuz-sim mcp` builds a custom plant into the home's
 * plants folder and runs it on the live sim, and the plant-sim commands run as `fuuz-sim <command>`. A plant
 * file that cannot be used is reported, and it goes on when nobody reads its output.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const target = (process.platform === 'win32' ? 'win' : process.platform) + '-' + process.arch;
const exe = path.resolve(process.argv[2] || path.join(HERE, '..', 'dist', 'fuuz-sim-' + target + (process.platform === 'win32' ? '.exe' : '')));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fuuz-sim-smoke-'));
const P = { console: 4980, api: 4961, opcua: 4960 };
const CONSOLE = 'http://localhost:' + P.console;
const sleep = ms => new Promise(r => setTimeout(r, ms));

function start() {
  const t0 = Date.now();
  const p = spawn(exe, ['--no-open', '--no-shortcuts', '--port', String(P.console), '--api-port', String(P.api), '--opcua-port', String(P.opcua)], { env: { ...process.env, FUUZ_SIM_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { out += d; });
  const ready = (async () => {
    for (let i = 0; i < 120; i++) {
      try { const r = await fetch(CONSOLE + '/api/sim/health'); if (r.ok) { return Date.now() - t0; } } catch { /* starting */ }
      if (p.exitCode !== null) { throw new Error('exited ' + p.exitCode + '\n' + out); }
      await sleep(250);
    }
    throw new Error('not ready in 30 s\n' + out);
  })();
  return { p, ready, out: () => out };
}

async function stop(run) {
  run.p.kill('SIGINT');
  for (let i = 0; i < 40 && run.p.exitCode === null; i++) { await sleep(250); }
  if (run.p.exitCode === null) { run.p.kill(); }
}

/* `fuuz-sim mcp` as an MCP client would start it */
function mcp() {
  const p = spawn(exe, ['mcp', '--api-port', String(P.api), '--hub-port', String(P.console)], { env: { ...process.env, FUUZ_SIM_HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  let id = 0;
  const waiting = new Map();
  p.stdout.on('data', d => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const msg = JSON.parse(buf.slice(0, i)); /* stdout must be protocol only */
      buf = buf.slice(i + 1);
      waiting.get(msg.id)?.(msg);
    }
  });
  const request = (method, params) => new Promise((resolve, reject) => {
    const n = ++id;
    waiting.set(n, m => (m.error ? reject(new Error(method + ': ' + m.error.message)) : resolve(m.result)));
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n');
  });
  const call = async (name, args = {}) => { const r = await request('tools/call', { name, arguments: args }); const doc = JSON.parse(r.content[0].text); if (r.isError) { throw new Error(name + ': ' + JSON.stringify(doc.error)); } return doc.data; };
  return { request, call, close: () => new Promise(r => { p.on('exit', r); p.stdin.end(); }) };
}

const runExe = (...args) => new Promise(resolve => {
  const p = spawn(exe, args, { env: { ...process.env, FUUZ_SIM_HOME: home } });
  let out = '';
  p.stdout.on('data', d => { out += d; });
  p.on('exit', code => resolve({ code, out }));
});

const json = async (url, init) => { const r = await fetch(url, init); const b = await r.json(); if (!r.ok) { throw new Error(url + ' ' + r.status + ' ' + JSON.stringify(b)); } return b; };

let run;
try {
  console.log('exe ' + exe + ' (' + (fs.statSync(exe).size / 1e6).toFixed(1) + ' MB)');
  run = start();
  console.log('first start (unpacks): ready in ' + await run.ready + ' ms');
  const hubPage = await (await fetch(CONSOLE + '/')).text();
  assert.match(hubPage, /<title>Fuuz Kōjō<\/title>/, 'the dashboard at /');
  assert.ok(!/\{\{[A-Z_]+\}\}/.test(hubPage) && hubPage.includes('<svg class="logo"'), 'the name and the Fuuz wordmark are filled in');
  for (const p of ['log', 'mcp']) { assert.equal((await fetch(CONSOLE + '/api/hub/' + p)).status, 200, p); }
  assert.ok((await json(CONSOLE + '/api/hub/mcp')).skills.some(k => k.name === 'plant-sim-authoring'), 'the MCP page lists the skill');
  /* the setup wizard: the gateway's compose file is in the executable, the checks answer */
  const compose = await (await fetch(CONSOLE + '/api/hub/gateway/docker-compose.yml')).text();
  assert.match(compose, /^name: fuuz-sims-gateway$/m, 'the gateway compose file is served offline');
  const wiz = await json(CONSOLE + '/api/hub/setup');
  assert.equal(wiz.state.step, 0);
  assert.ok(wiz.gateway && 'docker' in wiz.gateway && wiz.commands.up.includes('up -d'), JSON.stringify(wiz).slice(0, 300));
  console.log('setup: docker ' + JSON.stringify(wiz.gateway.docker) + ', gateway ' + JSON.stringify(wiz.gateway.container));
  const setup = await json(CONSOLE + '/api/hub/mcp');
  assert.ok(/^claude mcp add fuuz-sim --env \S*FUUZ_SIM_HOME=.* -- /.test(setup.claudeCode) && setup.args.includes('mcp'), JSON.stringify(setup));
  const page = await (await fetch(CONSOLE + '/console')).text();
  assert.match(page, /<div id="root">|<script/i, 'console index.html');
  assert.match(page, /<html data-standalone /, 'the console leaves out what only the Docker stack has');
  const info = await json(CONSOLE + '/api/hub/info');
  assert.equal(info.app, 'fuuz-sim');
  const hubSims = await json(CONSOLE + '/api/hub/sims');
  assert.ok(Array.isArray(hubSims.sims) && hubSims.simsDirs[0].startsWith(home), 'the dashboard looks in <home>/sims');
  assert.equal((await fetch(CONSOLE + '/hub/icon.png')).headers.get('content-type'), 'image/png');
  /* the cloud tunnel: the Cloud page is in the home page; nothing exposed, so no listener */
  assert.ok(hubPage.includes('PAGES.cloud') && hubPage.includes('HELP.cloud'), 'the Cloud page and its help');
  assert.ok(hubPage.includes('function cloudSteps(') && !hubPage.includes('CLOUD_STEPS'), 'Get started has its checklist logic (cloud-guide.mjs)');
  const cloud = await json(CONSOLE + '/api/hub/cloud');
  assert.equal(cloud.anyExposed, false); assert.equal(cloud.listener.running, false);
  assert.match(cloud.install.installId, /^[a-z0-9]{8}$/); assert.ok(!JSON.stringify(cloud).includes('PRIVATE KEY'));
  const deep = await fetch(CONSOLE + '/some/route');
  assert.equal(deep.status, 200, 'SPA fallback');
  const qdb = await fetch(CONSOLE + '/api/qdb/exec?query=select%201');
  assert.equal(qdb.status, 503);

  const types = await json(CONSOLE + '/api/sim/plant-types');
  console.log('plant types: ' + types.map(t => t.id).join(', '));
  assert.ok(types.length >= 6);
  await json(CONSOLE + '/api/sim/plant', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'food-beverage', size: 'S', seed: 5 }) });
  let h;
  for (let i = 0; i < 60; i++) { h = await json(CONSOLE + '/api/sim/health'); if (h.plant?.type === 'food-beverage') { break; } await sleep(250); }
  assert.equal(h.plant.type, 'food-beverage');
  await sleep(1500);
  const tags = await json('http://localhost:' + P.api + '/tags?subscription=A');
  const tag = tags.find(t => t.dataType === 'Double' && !t.standard) || tags[0];

  /* read it over OPC UA with node-opcua's client (from sim/node_modules) */
  const req = createRequire(path.join(HERE, '..', '..', 'sim', 'package.json'));
  const { OPCUAClient, AttributeIds } = await import(pathToFileURL(req.resolve('node-opcua')).href);
  const client = OPCUAClient.create({ endpointMustExist: false, connectionStrategy: { maxRetry: 2 } });
  await client.connect('opc.tcp://localhost:' + P.opcua + '/UA/PlantSim');
  const session = await client.createSession();
  const dv = await session.read({ nodeId: tag.nodeId, attributeId: AttributeIds.Value });
  console.log('OPC UA read ' + tag.nodeId + ' = ' + dv.value.value + ' (' + dv.statusCode.name + ')');
  assert.equal(typeof dv.value.value, 'number');
  await session.close(); await client.disconnect();

  await stop(run);
  /* Windows has no signals: kill() terminates, so only check the clean stop where SIGINT exists */
  if (process.platform !== 'win32') { assert.match(run.out(), /saving and stopping/); }
  run = start();
  console.log('second start (unpacked already): ready in ' + await run.ready + ' ms');
  h = await json(CONSOLE + '/api/sim/health');
  assert.equal(h.plant.type, 'food-beverage', 'the plant choice survives a restart');

  /* the AI path: an MCP client builds a custom plant and runs it on the live sim */
  const m = mcp();
  const init = await m.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } });
  assert.equal(init.serverInfo.name, 'fuuz-sim');
  assert.equal(init.serverInfo.title, 'Fuuz Kōjō');
  assert.match(init.instructions, /plant-sim-authoring/);
  const { skills } = await m.request('skills/list', {});
  assert.ok(skills.some(k => k.frontmatter.name === 'plant-sim-authoring'), 'the bundled skill is listed');
  const skill = await m.request('resources/read', { uri: 'skill://plant-sim-authoring/SKILL.md' });
  assert.ok(skill.contents[0].text.length > 1000, 'the skill text is in the executable');
  const { tools } = await m.request('tools/list');
  console.log('mcp: ' + tools.length + ' tools');
  assert.ok(['check_connection', 'start_simulator', 'simulator_values', 'historian_history'].every(n => tools.some(t => t.name === n)), 'the simulator and historian tools are listed');
  /* Fuuz tenants: added on the page's API, listed and assigned through MCP (no key ever passes) */
  assert.ok(['list_tenants', 'fuuz_packages', 'set_simulator_tenant'].every(n => tools.some(t => t.name === n)), 'the Fuuz tools are listed');
  const addT = body => fetch(CONSOLE + '/api/hub/tenants', { method: 'POST', headers: { 'content-type': 'application/json', origin: CONSOLE }, body: JSON.stringify(body) }).then(r => r.json());
  await addT({ name: 'Smoke A', host: 'a.invalid' });
  await addT({ name: 'Smoke B', host: 'b.invalid', gateway: 'GW-B' });
  const lt = await m.call('list_tenants');
  assert.deepEqual(lt.tenants.map(t => [t.name, t.active]), [['Smoke A', true], ['Smoke B', false]]);
  assert.equal((await m.call('fuuz_packages', { tenant: 'Smoke B' })).tenant, 'smoke-b');
  console.log('mcp: ' + lt.tenants.length + ' Fuuz tenants listed through the running hub');
  await m.call('create_plant', { id: 'smoke-plant', name: 'Smoke plant' });
  assert.ok(fs.existsSync(path.join(home, 'plants', 'profiles', 'smoke-plant', 'profile.json')), 'saved in the home plants folder');
  assert.equal((await m.call('validate_plant', { plantType: 'smoke-plant' })).valid, true);
  const listed = (await json(CONSOLE + '/api/sim/plant-types')).find(t => t.id === 'smoke-plant');
  assert.equal(listed?.custom, true, 'the running console lists the new plant without a restart');
  await m.call('start_plant', { plantType: 'smoke-plant', size: 'M', timeFactor: 60 });
  const st = await m.call('sim_status');
  assert.equal(st.plant?.type ?? st.health?.plant?.type, 'smoke-plant', JSON.stringify(st).slice(0, 400));
  await m.call('inject_failure', { machine: st.machines[0].code, failureMode: (await m.call('preview_plant', { plantType: 'smoke-plant' })).machines[0].failureModes[0].id, startP: 0.8 });
  const mach = await m.call('get_machine', { machine: st.machines[0].code });
  console.log('mcp: built smoke-plant, running ' + st.machines.map(x => x.code).join(', ') + '; ' + st.machines[0].code + ' active failures ' + JSON.stringify(mach.activeFailures ?? mach.machine?.activeFailures ?? '?'));
  /* Scenarios: the built-in ones are in the executable; the engine one runs on the live plant and Stop restores it */
  const scn = await m.call('list_scenarios');
  assert.ok(['line-stop-recovery', 'quality-drift', 'shift-change', 'power-outage', 'engine-failure'].every(id => scn.scenarios.some(x => x.id === id)), 'the built-in scenarios');
  assert.equal(scn.scenarios.find(x => x.id === 'engine-failure').ready, true, 'the engine runs');
  assert.equal(scn.scenarios.find(x => x.id === 'line-stop-recovery').ready, false, 'no S7 simulator here');
  const sr = await m.call('run_scenario', { id: 'engine-failure' });
  for (let i = 0; i < 40 && (await m.call('scenario_runs', { id: 'engine-failure' })).runs[0].steps[0].status.match(/pending|running/); i++) { await sleep(100); }
  const going = (await m.call('scenario_runs', { id: 'engine-failure' })).runs[0];
  assert.equal(going.steps[0].status, 'done', JSON.stringify(going));
  const stopped = await m.call('stop_scenario', { id: 'engine-failure' });
  assert.equal(stopped.state, 'stopped'); assert.equal(stopped.restored.length, 1, JSON.stringify(stopped));
  console.log('scenarios: ' + scn.scenarios.length + ' listed; engine-failure ' + sr.runId + ': ' + going.steps[0].result + ', then stopped and restored (' + stopped.restored[0] + ')');
  /* a file of the user's that cannot be used hides nothing, and the dashboard and the assistant are told */
  const bad = path.join(home, 'plants', 'profiles', 'bad-plant', 'profile.json');
  fs.mkdirSync(path.dirname(bad)); fs.writeFileSync(bad, '{');
  assert.deepEqual((await json(CONSOLE + '/api/hub/info')).engine.problems.map(x => x.file), [bad]);
  assert.ok((await json(CONSOLE + '/api/sim/plant-types')).some(t => t.id === 'smoke-plant'), 'the other plants are listed');
  await m.call('delete_plant', { plantType: 'bad-plant' });
  assert.ok(!fs.existsSync(bad));
  await m.close();

  const cli = await runExe('types', '--json');
  assert.equal(cli.code, 0);
  assert.ok(JSON.parse(cli.out).data.some(t => t.id === 'smoke-plant' && t.custom), 'fuuz-sim types sees it');
  const cfg = await runExe('mcp-config', '--hub-port', '4999');
  assert.ok(cfg.out.includes('mcpServers') && cfg.out.includes(path.basename(exe)), cfg.out);
  assert.ok(cfg.out.includes('"4999"') && cfg.out.includes('--env ') && cfg.out.includes('"FUUZ_SIM_HOME"'), 'the setup keeps the dashboard port and the home\n' + cfg.out);
  for (const args of [['--port', 'abc'], ['--bogus'], ['mcp', '--hub-port', '0'], ['constructor']]) { assert.equal((await runExe(...args)).code, 2, args.join(' ') + ' is a usage error'); }
  const notices = await fetch('http://localhost:' + P.console + '/third-party-notices.txt').then(r => r.text());
  assert.ok(/^Third-party notices/.test(notices) && notices.includes('react@') && notices.includes('Node.js v'), 'the third-party notices are served');
  assert.match(await fetch('http://localhost:' + P.console + '/license.txt').then(r => r.text()), /Apache License/, 'the licence is served');
  /* the program that started it is gone, and nobody reads its output: it still stops (Windows has no SIGINT to send) */
  run.p.stdout.destroy(); run.p.stderr.destroy();
  await stop(run);
  if (process.platform !== 'win32') { assert.equal(run.p.exitCode, 0, 'stops without a reader'); }
  console.log('SMOKE OK');
} catch (e) {
  console.error(e.message);
  if (run) { console.error('--- exe output ---\n' + run.out().slice(-3000)); await stop(run); }
  process.exitCode = 1;
} finally {
  await sleep(500);
  fs.rmSync(home, { recursive: true, force: true });
}
