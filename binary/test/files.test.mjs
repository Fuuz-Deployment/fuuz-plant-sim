/* logs that stay small, settings that survive (src/files.mjs, src/leftover.mjs) */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { trimLog, tailFile, readJson, writeJson } from '../src/files.mjs';
import { leftover, writeRun, processStart } from '../src/leftover.mjs';
import { SimManager, hubSettings } from '../src/hub.mjs';
import { recoverInstalls } from '../src/release.mjs';

const tmp = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fuuz-files-')); t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })); return d; };
const until = async (f, ms = 8000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await f()) { return true; } await new Promise(r => setTimeout(r, 50)); } return false; };

test('trimLog: a big log moves to .1 while a program keeps appending to it; tailFile reads the end', async t => {
  const f = path.join(tmp(t), 'sim.log');
  assert.equal(trimLog(f), false, 'no log');
  const out = fs.openSync(f, 'a');
  const p = spawn(process.execPath, ['-e', "process.stdout.write('x'.repeat(5000) + '\\n'); process.stdin.once('data', () => { process.stdout.write('after\\n'); process.exit(0); });"], { stdio: ['pipe', out, 'inherit'] });
  fs.closeSync(out);
  assert.ok(await until(() => fs.statSync(f).size === 5001));
  assert.equal(trimLog(f, 10000), false);
  assert.equal(trimLog(f, 1000), true);
  assert.equal(fs.statSync(f + '.1').size, 5001);
  p.stdin.write('go');
  await new Promise(r => p.on('exit', r));
  assert.equal(fs.readFileSync(f, 'utf8'), 'after\n', 'it carries on at the start of the emptied file');
  assert.equal(tailFile(f + '.1', 4), 'xxx\n');
  assert.equal(tailFile(f, 100), 'after\n');
  assert.equal(tailFile(f + '.none', 100), '');
});

test('settings: written whole, and a damaged hub.json is kept as hub.json.bad, not overwritten', t => {
  const home = tmp(t), f = path.join(home, 'hub.json'), lines = [];
  assert.deepEqual(readJson(f), {});
  writeJson(f, { a: 1 });
  assert.deepEqual(readJson(f), { a: 1 });
  assert.deepEqual(fs.readdirSync(home), ['hub.json'], 'no temporary file left');
  fs.writeFileSync(f, '{"tenants":[{"id":"build"');
  const s = hubSettings(home, { log: l => lines.push(l) });
  assert.deepEqual(s.tenants(), []);
  s.saveTenant({ name: 'New', host: 'new.fuuz.app' });
  assert.equal(fs.readFileSync(f + '.bad', 'utf8'), '{"tenants":[{"id":"build"');
  assert.equal(s.tenants().length, 1);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /hub\.json\.bad/);
});

const makeSim = (dir, sim, main) => {
  fs.mkdirSync(path.join(dir, 'install'), { recursive: true }); fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'install', 'sim.json'), JSON.stringify(sim));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: sim.id, version: '1.0.0', type: 'module', scripts: { start: 'node main.js' } }));
  fs.writeFileSync(path.join(dir, 'main.js'), main);
};
/* a simulator without ports of its own, so the start only checks a free one */
const RUN = "import fs from 'node:fs'; fs.appendFileSync(process.env.STATE_FILE + '.pids', process.pid + '\\n'); setInterval(() => {}, 1000);";
const setup = t => {
  const home = tmp(t);
  makeSim(path.join(home, 'sims', 'demo'), { id: 'demo', title: 'Demo', ui: 59871, ports: [59871] }, RUN);
  const make = () => new SimManager({ home, roots: [path.join(home, 'sims')], runtime: { command: process.execPath, args: [] } });
  return { home, make, pids: () => { try { return fs.readFileSync(path.join(home, 'sim-data', 'demo', 'config.json.pids'), 'utf8').trim().split('\n').map(Number); } catch { return []; } } };
};
const gone = pid => { try { process.kill(pid, 0); return false; } catch { return true; } };

test('SimManager: two starts at once make one process; quitting during a start leaves none', async t => {
  const { make, pids } = setup(t), m = make();
  t.after(() => m.stopAll());
  const [a, b] = await Promise.all([m.start('demo'), m.start('demo')]);
  assert.equal(a.pid, b.pid);
  assert.ok(await until(() => pids().length === 1));
  await m.stop('demo');
  assert.ok(await until(() => gone(a.pid)));
  const q = make(), started = q.start('demo');
  await q.stopAll();
  const r = await started.catch(() => null);
  if (r) { assert.ok(await until(() => gone(r.pid)), 'the one that was starting is stopped too'); }
  assert.equal(q.procs.get('demo')?.exit === null, false);
  await assert.rejects(q.start('demo'), /is stopping/);
});

test('SimManager: a simulator left running by a crashed Kōjō is taken back and can be stopped; another process with its id is not', async t => {
  const { home, make, pids } = setup(t), m = make();
  const { pid } = await m.start('demo');
  assert.ok(await until(() => pids().length === 1));
  const file = m.runFile('demo'), run = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(run.pid, pid);
  assert.ok(Math.abs(processStart(pid) - run.at) < 5000);
  /* the Kōjō that started it still runs (this test's parent): not taken */
  fs.writeFileSync(file, JSON.stringify({ ...run, owner: process.ppid }));
  assert.equal(leftover(file), null);
  /* it is gone: taken back */
  const dead = spawn(process.execPath, ['-e', '0']); await new Promise(r => dead.on('exit', r));
  fs.writeFileSync(file, JSON.stringify({ ...run, owner: dead.pid }));
  const next = make();
  next.adopt();
  assert.equal((await next.list())[0].managed, true);
  assert.deepEqual(await next.start('demo'), { started: false, already: true });
  assert.deepEqual(await next.stop('demo'), { stopped: true });
  assert.ok(await until(() => gone(pid)));
  assert.ok(await until(async () => (await next.list())[0].state === 'stopped'));
  assert.ok(!fs.existsSync(file));
  /* the id now belongs to some other process, started at another time */
  writeRun(file, process.pid);
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: 1000, owner: dead.pid }));
  assert.equal(leftover(file), null);
  assert.ok(!fs.existsSync(file));
  assert.ok(fs.existsSync(home));
});

test('recoverInstalls: a cut-off update puts the old version back; other leftovers go; a running Kōjō\'s are left alone', async t => {
  const home = tmp(t), sims = path.join(home, 'sims');
  const dead = spawn(process.execPath, ['-e', '0']); await new Promise(r => dead.on('exit', r));
  const folder = (n, id) => makeSim(path.join(sims, n), { id, title: n, ui: 1, ports: [1] }, '');
  folder('coil-line.old-' + dead.pid, 'coil-line');
  folder('coil-line.old-' + dead.pid + '-1', 'coil-line');
  folder('coil-line.tmp-' + dead.pid, 'coil-line');
  folder('opcua-mes', 'opcua-mes'); folder('opcua-mes.old-' + dead.pid, 'opcua-mes');
  folder('bms.tmp-' + process.ppid, 'bms');
  await recoverInstalls({ home });
  assert.deepEqual(fs.readdirSync(sims).sort(), ['bms.tmp-' + process.ppid, 'coil-line', 'opcua-mes']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(sims, 'coil-line', 'install', 'sim.json'), 'utf8')).title, 'coil-line.old-' + dead.pid);
  await recoverInstalls({ home: path.join(home, 'none') });
});
