#!/usr/bin/env node
/*
 * engine-e2e.mjs: install, test and uninstall the plant-sim engine packages' path on this computer, several times.
 *
 *   node tools/engine-e2e.mjs --exe <fuuz-sim executable> [--cycles 3] [--plants all|<type,...>] [--no-docker]
 *                             [--host-ip <ip>] [--node-modules <dir>]
 *
 * Each cycle:
 *   install    a fresh FUUZ_SIM_HOME, the executable started on the packages' ports (OPC UA 4850, API 4851, console 4880)
 *   test       for each plant type: apply it at size S, then read every node its package subscribes to, twice, from a
 *              container set up like the shared gateway (sims/gateway/install/docker-compose.yml): on plant-floor, its
 *              CoreDNS as resolver, and the same extra_hosts, connecting to the packages' endpoint
 *              opc.tcp://host.docker.internal:4850/UA/PlantSim with the endpoint checked (a strict client). Every node
 *              must read Good while the engine clock runs (machines start Idle for a random 0-10 min, so how many
 *              values changed is reported, not required). Without Docker (--no-docker), the
 *              reads run from this computer at localhost instead.
 *   uninstall  the executable stopped, its ports free again, the home folder deleted, no container left
 *
 * Exit 0 when every cycle passes. Docker output is read back through `docker logs` (an ssh session on Windows drops
 * the output of an attached `docker run`).
 */
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { ENGINE_PLANTS, ENGINE_ENDPOINT, engineNodes } from './fuuz-wire-engine.mjs';

const SIMS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = path.resolve(SIMS, '..');
const argv = process.argv.slice(2);
const opt = (f, d) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : d);
const EXE = opt('--exe');
const CYCLES = Number(opt('--cycles', 3));
const DOCKER = !argv.includes('--no-docker');
const want = opt('--plants', 'all');
const PLANTS = ENGINE_PLANTS.filter(p => want === 'all' || want.split(',').includes(p.plantType));
const NODE_MODULES = opt('--node-modules', path.join(REPO, 'sim', 'node_modules'));   /* node-opcua for the reader (a local copy where the repo is on a network share) */
const IMAGE = 'node:22-slim';
const PORTS = { opcua: 4850, api: 4851, console: 4880 };
const API = `http://localhost:${PORTS.api}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
if (!EXE || !fs.existsSync(EXE)) { console.error('usage: engine-e2e.mjs --exe <fuuz-sim executable> [--cycles n] [--plants all|a,b] [--no-docker]'); process.exit(2); }

/* the gateway's network settings, read from its compose file so the test follows it */
const COMPOSE = fs.readFileSync(path.join(SIMS, 'gateway', 'install', 'docker-compose.yml'), 'utf8');
const GW_DNS = /dns:\s*\[([\d.]+)\]/.exec(COMPOSE)?.[1];
const HOST_IP = opt('--host-ip');   /* where host.docker.internal points instead of host-gateway (an engine in WSL on Windows) */
const GW_HOSTS0 = [...(/extra_hosts:\s*\[([^\]]*)\]/.exec(COMPOSE)?.[1] || '').matchAll(/"([^"]+)"/g)].map(m => m[1]);
const GW_HOSTS = HOST_IP ? GW_HOSTS0.map(h => h.replace(/host-gateway$/, HOST_IP)) : GW_HOSTS0;

const portFree = port => new Promise(res => {
  const s = net.connect({ port, host: '127.0.0.1' });
  s.once('connect', () => { s.destroy(); res(false); });
  s.once('error', () => res(true));
});

/* a bind-mount source as the daemon sees it: on Windows the pc's engine runs in WSL (DOCKER_HOST tcp), which sees C:\ as
   /mnt/c; Docker Desktop accepts that form too */
const hostPath = p => (process.platform === 'win32' ? p.replace(/^([A-Za-z]):[\\/]/, (_, d) => `/mnt/${d.toLowerCase()}/`).replace(/\\/g, '/') : p);
/* async, so the event loop keeps running (a blocked loop leaves an idle keep-alive socket to the API to be reset) */
function run(cmd, args, opts = {}) {
  return new Promise(res => {
    const c = spawn(cmd, args, opts);
    let out = '';
    c.stdout.on('data', d => { out += d; }); c.stderr.on('data', d => { out += d; });
    c.on('close', code => res({ code, out }));
    c.on('error', e => res({ code: -1, out: e.message }));
  });
}

function docker(args, opts = {}) {
  const r = spawnSync('docker', args, { encoding: 'utf8', ...opts });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

/* a one-shot container; its output comes back through docker logs */
async function containerRun(name, args) {
  docker(['rm', '-f', name]);
  const ran = await run('docker', ['run', '--name', name, ...args]);
  const logs = docker(['logs', name]).out;
  docker(['rm', '-f', name]);
  return { code: ran.code, out: logs + (ran.code ? '\n[docker run exit ' + ran.code + '] ' + ran.out : '') };
}

/* the reader, as the container runs it (CommonJS, node-opcua from the repo's sim/node_modules) */
const READER = `
const { OPCUAClient, AttributeIds, MessageSecurityMode, SecurityPolicy } = require('node-opcua');
const nodes = require('/t/nodes.json');
(async () => {
  const c = OPCUAClient.create({ applicationName: 'engine-e2e', securityMode: MessageSecurityMode.None, securityPolicy: SecurityPolicy.None, connectionStrategy: { maxRetry: 2, initialDelay: 500 } });
  await c.connect(process.env.EP);
  const s = await c.createSession();
  const read = () => s.read(nodes.map(n => ({ nodeId: n.nodeId, attributeId: AttributeIds.Value })));
  const reads = [];
  for (let i = 0; i < 3; i++) { if (i) { await new Promise(r => setTimeout(r, 5000)); } reads.push(await read()); }
  const bad = nodes.map((n, i) => [n.key, ...reads.map(r => r[i].statusCode.name)]).filter(x => x.slice(1).some(c => c !== 'Good'));
  const changed = nodes.filter((n, i) => new Set(reads.map(r => JSON.stringify(r[i].value.value))).size > 1);
  const signals = nodes.filter(n => n.role === 'signal').length;
  console.log('RESULT ' + JSON.stringify({ nodes: nodes.length, bad, changed: changed.length, signals, signalsMoved: changed.filter(n => n.role === 'signal').length }));
  await s.close(); await c.disconnect();
})().catch(e => { console.log('RESULT ' + JSON.stringify({ error: e.message })); process.exitCode = 1; });
`;

async function readNodes(nodes, work) {
  if (!DOCKER) {
    const req = createRequire(path.join(NODE_MODULES, '..', 'package.json'));
    const file = path.join(work, 'reader.cjs');
    fs.writeFileSync(file, READER.replace("require('node-opcua')", `require(${JSON.stringify(req.resolve('node-opcua'))})`).replace("require('/t/nodes.json')", `require(${JSON.stringify(path.join(work, 'nodes.json'))})`));
    const r = await run(process.execPath, [file], { env: { ...process.env, EP: `opc.tcp://localhost:${PORTS.opcua}/UA/PlantSim` } });
    return parse(r.out);
  }
  fs.writeFileSync(path.join(work, 'reader.cjs'), READER);
  const args = ['--network', 'plant-floor', ...(useDns ? ['--dns', useDns] : []), ...GW_HOSTS.flatMap(h => ['--add-host', h]),
    '--mount', `type=bind,source=${hostPath(work)},target=/t,readonly`, '--mount', `type=bind,source=${hostPath(NODE_MODULES)},target=/app/node_modules,readonly`, '-w', '/app', '-e', `EP=${ENGINE_ENDPOINT}`,
    IMAGE, 'sh', '-c', 'cp /t/reader.cjs /app/reader.cjs && node /app/reader.cjs'];
  return parse((await containerRun('engine-e2e-reader', args)).out);
}
const parse = out => { const m = /RESULT (.*)/.exec(out); return m ? JSON.parse(m[1]) : { error: "no result: " + out.slice(0, 900) }; };

async function waitHealth(ms) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { const r = await fetch(API + '/health'); if (r.ok) { return r.json(); } } catch { /* starting */ }
    await sleep(250);
  }
  throw new Error('the engine did not answer /health in ' + ms / 1000 + ' s');
}

async function cycle(n) {
  const res = { cycle: n, ok: true, steps: [] };
  const step = (name, ok, detail) => { res.steps.push({ name, ok, detail }); if (!ok) { res.ok = false; } log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ': ' + detail : ''}`); };
  log(`cycle ${n}`);
  /* install */
  for (const [k, p] of Object.entries(PORTS)) { if (!(await portFree(p))) { step('ports free before install', false, `${k} ${p} in use`); return res; } }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fuuz-sim-e2e-home-'));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'fuuz-sim-e2e-work-'));
  const t0 = Date.now();
  const proc = spawn(EXE, ['--no-open'], { env: { ...process.env, FUUZ_SIM_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  proc.stdout.on('data', d => { out += d; }); proc.stderr.on('data', d => { out += d; });
  try {
    await waitHealth(60000);
    step('install', true, `started in ${Date.now() - t0} ms, unpacked into a fresh home`);
    await fetch(API + '/params', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ faultRate: 0 }) });
    /* test: rotate the order so each cycle starts from a different plant */
    const order = PLANTS.map((_, i) => PLANTS[(i + n - 1) % PLANTS.length]);
    for (const p of order) {
      const r = await fetch(API + '/plant', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: p.plantType, size: 'S', seed: 11 + n }) });
      if (!r.ok) { step(p.plantType, false, 'apply HTTP ' + r.status); continue; }
      for (let i = 0; i < 80; i++) { const h = await (await fetch(API + '/health')).json(); if (h.plant?.type === p.plantType) { break; } await sleep(250); }
      await sleep(2500);
      const { nodes } = engineNodes(p.plantType);
      fs.writeFileSync(path.join(work, 'nodes.json'), JSON.stringify(nodes.map(x => ({ key: x.key, nodeId: x.nodeId, role: x.role }))));
      const simTime = async () => Date.parse((await (await fetch(API + '/state')).json()).simTime);
      const s0 = await simTime();
      const t = await readNodes(nodes, work);
      const ticked = Math.round((await simTime() - s0) / 1000);
      /* machines start Idle for a random 0-10 min, so values may not move yet: live is the clock running and every node Good */
      const ok = !t.error && t.bad.length === 0 && t.nodes === nodes.length && ticked >= 5;
      step(`${p.plantType} via ${DOCKER ? 'gateway-like container' : 'localhost'}`, ok, t.error || `${t.nodes} nodes Good, engine clock +${ticked} s, ${t.changed} values changed (${t.signalsMoved}/${t.signals} process values)${t.bad.length ? ', bad ' + JSON.stringify(t.bad) : ''}`);
    }
  } catch (e) {
    step('test', false, e.message + (e.cause ? ' (' + (e.cause.code || e.cause.message) + ')' : '') + '\n' + out.slice(-2500));
  } finally {
    /* uninstall */
    proc.kill(process.platform === 'win32' ? undefined : 'SIGINT');
    for (let i = 0; i < 60 && proc.exitCode === null && proc.signalCode === null; i++) { await sleep(250); }
    if (proc.exitCode === null && proc.signalCode === null) { proc.kill('SIGKILL'); await sleep(500); }
    let free = true;
    for (let i = 0; i < 20; i++) { free = (await Promise.all(Object.values(PORTS).map(portFree))).every(Boolean); if (free) { break; } await sleep(500); }
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    fs.rmSync(work, { recursive: true, force: true });
    const left = DOCKER ? docker(['ps', '-a', '--filter', 'name=engine-e2e', '--format', '{{.Names}}']).out.trim() : '';
    step('uninstall', free && !fs.existsSync(home) && !left, `ports ${free ? 'free' : 'STILL IN USE'}, home ${fs.existsSync(home) ? 'LEFT' : 'deleted'}${left ? ', containers left: ' + left : ''}`);
  }
  return res;
}

/* where the shared gateway is not installed (no plant-floor network), a temporary one on its subnet stands in for this
   run; the gateway's CoreDNS is used only when it is there */
let madeNetwork = false;
let useDns = GW_DNS;
if (DOCKER) {
  const net0 = docker(['network', 'inspect', 'plant-floor']);
  if (net0.code) {
    const subnet = /subnet:\s*([\d./]+)/.exec(COMPOSE)?.[1] || '172.30.0.0/24';
    const c = docker(['network', 'create', '--subnet', subnet, 'plant-floor']);
    if (c.code) { console.error('cannot create network plant-floor: ' + c.out); process.exit(1); }
    madeNetwork = true;
  }
  if (madeNetwork || !net0.out.includes(`"${GW_DNS}/`)) { useDns = null; }
}
log(`engine-e2e: ${path.basename(EXE)} on ${os.platform()}-${os.arch()}, ${CYCLES} cycles, ${PLANTS.length} plants, ${DOCKER ? `reads from a container on ${madeNetwork ? 'a temporary ' : ''}plant-floor (dns ${useDns || 'docker'}, extra_hosts ${GW_HOSTS.join(' ') || 'none'})` : 'reads from localhost'}`);
const results = [];
for (let n = 1; n <= CYCLES; n++) { results.push(await cycle(n)); }
if (madeNetwork) { docker(['network', 'rm', 'plant-floor']); }
const failed = results.filter(r => !r.ok).length;
log(`${CYCLES - failed}/${CYCLES} cycles passed`);
process.exitCode = failed ? 1 : 0;
