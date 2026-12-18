/*
 * End-to-end check against the real engine (needs `npm install` in sim/ and contracts/):
 *   node cli/test/e2e/real-sim.mjs
 * Scaffolds a new plant in a throwaway root, validates it, starts the real sim on spare ports
 * (4950/4951), applies the plant, speeds it up, injects a failure mode and a sensor fault, and
 * checks the results through the CLI. Not part of `npm test` (it starts node-opcua).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { run, EXIT } from '../../src/cli.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'plant-sim-e2e-'));
fs.cpSync(path.join(REPO, 'profiles', '_archetypes'), path.join(root, 'profiles', '_archetypes'), { recursive: true });
fs.mkdirSync(path.join(root, 'hierarchy', 'bindings'), { recursive: true });
fs.copyFileSync(path.join(REPO, 'hierarchy', 'mesIsa95.equipment.json'), path.join(root, 'hierarchy', 'mesIsa95.equipment.json'));
fs.cpSync(path.join(REPO, 'contracts'), path.join(root, 'contracts'), { recursive: true, filter: s => !s.includes('node_modules') });

const API = 'http://127.0.0.1:4951';
async function cli(...argv) {
  const out = [];
  const code = await run([...argv, '--json', '--root', root, '--api', API], { stdout: s => out.push(s), stderr: s => out.push(s), env: {} });
  const doc = JSON.parse(out.join('\n'));
  console.log('$ plant-sim ' + argv.join(' ') + '  -> exit ' + code);
  return { code, doc };
}

let sim;
try {
  assert.equal((await cli('new', 'plant', 'e2e-utility', '--name', 'E2E utility plant')).code, EXIT.OK);
  const v = await cli('validate', '--profile', 'e2e-utility');
  assert.equal(v.code, EXIT.OK, JSON.stringify(v.doc.data.errors));

  sim = spawn(process.execPath, [path.join(REPO, 'sim', 'src', 'main.mjs')], {
    env: { ...process.env, PLANT_ROOT: root, STATE_FILE: path.join(root, 'state.json'), OPCUA_PORT: '4950', CONTROL_PORT: '4951', DEFAULT_PLANT: '' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  sim.stdout.on('data', d => { log += d; }); sim.stderr.on('data', d => { log += d; });
  for (let i = 0; i < 60; i++) { if ((await cli('status')).code === EXIT.OK) { break; } await new Promise(r => setTimeout(r, 1000)); }

  const started = await cli('start', 'e2e-utility', '--size', 'M', '--seed', '11', '--time-factor', '600');
  assert.equal(started.code, EXIT.OK, JSON.stringify(started.doc) + '\n' + log.slice(-2000));

  const st = await cli('status');
  assert.equal(st.doc.data.plant.type, 'e2e-utility');
  assert.equal(st.doc.data.machines.length, 2);
  console.log('  machines:', st.doc.data.machines.map(m => m.code + ' ' + m.state).join(', '));

  const pv = await cli('preview', 'e2e-utility', '--size', 'M');
  const comp = pv.doc.data.machines.find(m => m.archetype === 'airCompressor');
  const mode = comp.failureModes[0].id;
  const inj = await cli('inject', comp.code, mode, '--start-p', '0.9', '--pf-hours', '1');
  assert.equal(inj.code, EXIT.OK, JSON.stringify(inj.doc));

  const sf = await cli('sensor-fault', '--machine', comp.code, '--fault', 'COMMS', '--hold-sec', '36000');
  assert.equal(sf.code, EXIT.OK, JSON.stringify(sf.doc));
  await new Promise(r => setTimeout(r, 2000));

  const m = await cli('machine', comp.code);
  assert.equal(m.code, EXIT.OK);
  const bad = m.doc.data.signals.filter(s => s.qualityName === 'Bad');
  console.log('  ' + comp.code + ': ' + m.doc.data.state + ', failures ' + JSON.stringify((m.doc.data.activeFailures || []).map(f => [f.id, f.p])) + ', ' + bad.length + '/' + m.doc.data.signals.length + ' signals Bad');
  assert.ok(bad.length > 0, 'COMMS should mark signals Bad');
  assert.ok((m.doc.data.activeFailures || []).some(f => f.id === mode) || m.doc.data.state === 'Fault', 'the injected mode should be active or have failed the machine');

  const ev = await cli('events', '--machine', comp.code, '--limit', '20');
  assert.equal(ev.code, EXIT.OK);
  const tags = await cli('tags');
  console.log('  ' + tags.doc.data.length + ' tags, events: ' + [...new Set(ev.doc.data.map(e => e.kind))].join(', '));
  assert.equal((await cli('machine', 'NOPE')).code, EXIT.API);
  console.log('E2E OK');
} finally {
  sim?.kill();
  fs.rmSync(root, { recursive: true, force: true });
}
