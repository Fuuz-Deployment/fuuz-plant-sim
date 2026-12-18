/*
 * Smoke test of a built executable (not part of npm test: it needs `node build.mjs` first).
 *   node test/smoke.mjs [path/to/fuuz-sim(.exe)]
 * Starts it twice on spare ports with a throwaway home (first start unpacks, second reuses), then:
 * the console page, /api/sim/health through the console, a plant swap, an OPC UA read of a live
 * signal, and a clean stop.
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
  const p = spawn(exe, ['--no-open', '--port', String(P.console), '--api-port', String(P.api), '--opcua-port', String(P.opcua)], { env: { ...process.env, FUUZ_SIM_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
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

const json = async (url, init) => { const r = await fetch(url, init); const b = await r.json(); if (!r.ok) { throw new Error(url + ' ' + r.status + ' ' + JSON.stringify(b)); } return b; };

let run;
try {
  console.log('exe ' + exe + ' (' + (fs.statSync(exe).size / 1e6).toFixed(1) + ' MB)');
  run = start();
  console.log('first start (unpacks): ready in ' + await run.ready + ' ms');
  const page = await (await fetch(CONSOLE + '/')).text();
  assert.match(page, /<div id="root">|<script/i, 'console index.html');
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
  await stop(run);
  console.log('SMOKE OK');
} catch (e) {
  console.error(e.message);
  if (run) { console.error('--- exe output ---\n' + run.out().slice(-3000)); await stop(run); }
  process.exitCode = 1;
} finally {
  await sleep(500);
  fs.rmSync(home, { recursive: true, force: true });
}
