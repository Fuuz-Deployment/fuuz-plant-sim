/* The gateway watchdog (gateway/install/watchdog.sh, the gateway's healthcheck) against made-up driver logs in the
   shapes the Fuuz gateway writes. Runs the script with sh and GNU date, so Linux and macOS only. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { COMPOSE, SCRIPT, embed, extract } from '../../install/embed-watchdog.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const gnuDate = (() => { try { return execFileSync('date', ['-d', '@0', '+%s']).toString().trim() === '0'; } catch { return false; } })();
const skip = process.platform === 'win32' || !gnuDate ? 'needs sh and GNU date' : false;

/* is the watchdog's state folder one of the gateway's tmpfs mounts? */
const stateDir = /^STATE=\$\{SIMS_WATCHDOG_STATE:-([^}]+)\}/m.exec(fs.readFileSync(SCRIPT, 'utf8'))[1];
const gatewayService = /\n  gateway:\n([\s\S]*?)\n\n/.exec(fs.readFileSync(COMPOSE, 'utf8').replace(/\r\n/g, '\n'))[1];
const onTmpfs = JSON.parse(/^    tmpfs: (\[.*\])/m.exec(gatewayService)?.[1] || '[]').includes(stateDir);

const NOW = Math.floor(Date.parse('2026-12-08T12:00:00Z') / 1000);
const iso = sec => new Date(sec * 1000).toISOString();
const hdr = (sec, level, dev, text) => `[ ${iso(sec)} ] [${level}] (${dev}) : ${text} `;
const MB = 'sims: Building BMS (Modbus TCP)';
const TQ = 'sims: Torque controller ST-10 (Open Protocol)';
const scanError = (sec, message = 'Modbus client is disconnected') => [
  hdr(sec, 'error', MB, 'Failed to scan Modbus for device subscriptions {'),
  '  "error": {', '    "name": "Error",', `    "message": "${message}",`,
  `    "stack": "Error: ${message}\\n    at modbusTCP.__scan (/fuuzdevicegateway/drivers/modbusTCP-2026.12.0.05070752/index.js:149069:17)"`,
  '  },', '  "info": { "deviceSubscriptionId": "sims.simsBmsModbus.ZONES1", "address": 200, "length": 80 }', '}'
].join('\n');

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sims-watchdog-'));
  const calls = path.join(dir, 'kill-calls');
  const stub = path.join(dir, 'kill.sh');
  fs.writeFileSync(stub, `echo "$@" >> ${calls}\n`);
  const env = {
    ...process.env, SIMS_WATCHDOG: 'on', SIMS_WATCHDOG_DATA: dir, SIMS_WATCHDOG_STATE: path.join(dir, 'state'),
    SIMS_WATCHDOG_KILL: `sh ${stub}`
  };
  const log = (driver, dev, lines, mtime = NOW, name = 'log-12-08-2026.log') => {
    const d = path.join(dir, 'logs', driver, dev); fs.mkdirSync(d, { recursive: true });
    const f = path.join(d, name); fs.writeFileSync(f, lines.join('\n') + '\n'); fs.utimesSync(f, mtime, mtime);
  };
  const run = (now = NOW, extra = {}) => {
    const r = spawnSync('sh', [SCRIPT], { env: { ...env, SIMS_WATCHDOG_NOW: String(now), ...extra }, encoding: 'utf8' });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  const killed = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n') : []);
  /* Docker restarts the container: its files stay, also in /tmp; only what compose mounts as a tmpfs is empty again */
  const restart = () => { if (onTmpfs) { fs.rmSync(path.join(dir, 'state'), { recursive: true, force: true }); } };
  const history = () => { const h = path.join(dir, 'sims-watchdog.log'); return fs.existsSync(h) ? fs.readFileSync(h, 'utf8') : ''; };
  return { dir, log, run, killed, restart, history };
}

test('docker-compose.yml embeds the current watchdog.sh', () => {
  const compose = fs.readFileSync(COMPOSE, 'utf8'); const script = fs.readFileSync(SCRIPT, 'utf8');
  assert.equal(embed(compose, script), compose, 'run node gateway/install/embed-watchdog.mjs from sims/');
  assert.equal(extract(compose), script.replace(/\r\n/g, '\n'));
  assert.match(compose, /test: \["CMD", "sh", "\/root\/\.fuuzdevicegateway\/sims-watchdog\.sh"\]/);
  assert.match(compose, /printf '%s' "\$\$SIMS_WATCHDOG_SH" > \/gw\/sims-watchdog\.sh/);
});

test('no logs, or healthy devices: healthy', { skip }, () => {
  const w = setup();
  assert.equal(w.run().code, 0);
  w.log('modbusTCP', 'simsBms', [hdr(NOW - 5, 'info', MB, 'status - request:1'), hdr(NOW - 5, 'info', MB, 'status - response:1')]);
  w.log('tcpSocket', 'simsTorque', [hdr(NOW - 600, 'info', TQ, `Initialized device '${TQ}' with driver 'TCP Socket'.`), hdr(NOW - 3, 'info', TQ, 'write - request:9')]);
  const r = w.run();
  assert.equal(r.code, 0, r.out); assert.match(r.out, /healthy/); assert.deepEqual(w.killed(), []);
});

test('Modbus stuck "client is disconnected" for 5 min restarts the gateway once, then backs off', { skip }, () => {
  const w = setup();
  const flood = now => w.log('modbusTCP', 'simsBms', [scanError(now - 2), scanError(now - 1), scanError(now)], now);
  flood(NOW);
  let r = w.run(NOW);
  assert.equal(r.code, 0, r.out); assert.match(r.out, /disconnected for 0s/);
  flood(NOW + 200); r = w.run(NOW + 200);
  assert.equal(r.code, 0); assert.match(r.out, /disconnected for 200s/); assert.deepEqual(w.killed(), []);
  flood(NOW + 300); r = w.run(NOW + 300);
  assert.equal(r.code, 1); assert.match(r.out, /stuck: modbus:simsBms\(300s\)/); assert.match(r.out, /restarting the gateway/);
  assert.deepEqual(w.killed(), ['-TERM 1']);
  assert.match(w.history(), new RegExp(`^${NOW + 300} restart 2026-12-08T12:05:00Z modbus:simsBms\\(300s\\)`));
  /* the gateway is stopping: no second SIGTERM */
  flood(NOW + 330); r = w.run(NOW + 330);
  assert.match(r.out, /restart in progress/); assert.equal(w.killed().length, 1);
  /* after the restart the same stall comes back: the 2nd restart waits 30 min */
  w.restart();
  flood(NOW + 600); w.run(NOW + 600);
  flood(NOW + 900); r = w.run(NOW + 900);
  assert.equal(r.code, 1); assert.match(r.out, /not restarting yet: 1 restart\(s\) in 6 h, the next may come 1200s from now/);
  assert.equal(w.killed().length, 1);
  flood(NOW + 2100); r = w.run(NOW + 2100);
  assert.match(r.out, /restarting the gateway/); assert.equal(w.killed().length, 2);
});

test('Modbus: Initialized device after the errors, other errors, or a quiet log are not a stall', { skip }, () => {
  const w = setup();
  w.log('modbusTCP', 'a', [scanError(NOW - 10), hdr(NOW - 5, 'info', MB, `Initialized device '${MB}' with driver 'Modbus TCP'.`)]);
  w.log('modbusTCP', 'b', [scanError(NOW - 1, 'Req timed out')]);
  w.log('modbusTCP', 'c', [scanError(NOW - 300)], NOW - 300);                    /* stopped logging 5 min ago */
  w.log('modbusTCP', 'd', [scanError(NOW - 1)], NOW - 3600);                     /* a log nobody writes any more */
  const first = w.run(NOW); assert.equal(first.code, 0, first.out);
  const later = w.run(NOW + 400); assert.equal(later.code, 0, later.out); assert.deepEqual(w.killed(), []);
});

test('TCP socket closed with no Initialized device after it for 5 min restarts the gateway', { skip }, () => {
  const w = setup();
  const lines = [
    hdr(NOW - 9000, 'info', TQ, `Initialized device '${TQ}' with driver 'TCP Socket'.`),
    hdr(NOW - 240, 'error', TQ, 'TCP Client Error. {'), '  "err": { "code": "ECONNRESET", "syscall": "write" }', '}',
    hdr(NOW - 240, 'info', TQ, 'TCP Socket closed, attempting reconnect.'),
    hdr(NOW - 10, 'info', TQ, 'write - request:1'), hdr(NOW - 10, 'info', TQ, 'write - response:1')
  ];
  w.log('tcpSocket', 'simsTorqueSt10', lines);
  let r = w.run(NOW);
  assert.equal(r.code, 0, r.out); assert.match(r.out, /socket closed 240s ago/);
  w.log('tcpSocket', 'simsTorqueSt10', lines, NOW + 60); r = w.run(NOW + 60);
  assert.equal(r.code, 1, r.out); assert.match(r.out, /stuck: socket:simsTorqueSt10\(300s\)/); assert.deepEqual(w.killed(), ['-TERM 1']);
  /* on the next day's file (no closed or initialized line yet) the stall is remembered */
  const w2 = setup();
  w2.log('tcpSocket', 't', lines.slice(0, 5), NOW - 100);
  w2.run(NOW - 100);
  w2.log('tcpSocket', 't', [hdr(NOW, 'info', TQ, 'write - request:2')], NOW, 'log-12-09-2026.log');
  r = w2.run(NOW + 60); assert.equal(r.code, 1, r.out); assert.match(r.out, /socket:t\(300s\)/);
});

test('TCP socket: reconnected (Initialized device), or still retrying a target that is down, is not a stall', { skip }, () => {
  const w = setup();
  w.log('tcpSocket', 'a', [
    hdr(NOW - 900, 'info', TQ, 'TCP Socket closed, attempting reconnect.'),
    hdr(NOW - 800, 'info', TQ, `Initialized device '${TQ}' with driver 'TCP Socket'.`)
  ]);
  w.log('tcpSocket', 'b', [
    hdr(NOW - 900, 'info', TQ, 'TCP Socket closed, attempting reconnect.'),
    hdr(NOW - 20, 'error', TQ, 'TCP Client Error. {'), '  "err": { "code": "EHOSTUNREACH" }', '}',
    hdr(NOW - 20, 'info', TQ, 'TCP Socket closed, attempting reconnect.')
  ]);
  const r = w.run(NOW);
  assert.equal(r.code, 0, r.out); assert.doesNotMatch(r.out, /tcpSocket\/a/); assert.match(r.out, /tcpSocket\/b: socket closed 20s ago/);
  assert.deepEqual(w.killed(), []);
});

test('every check leaves a beat in the data folder, also when the watchdog is off: the console waits for it', { skip }, () => {
  for (const env of [{}, { SIMS_WATCHDOG: 'off' }]) {
    const w = setup(); w.run(NOW, env);
    assert.ok(Date.now() - fs.statSync(path.join(w.dir, '.sims-gateway-beat')).mtimeMs < 5000, JSON.stringify(env));
  }
});

test('SIMS_WATCHDOG=report never restarts, SIMS_WATCHDOG=off is always healthy', { skip }, () => {
  const w = setup();
  w.log('tcpSocket', 't', [hdr(NOW - 1000, 'info', TQ, 'TCP Socket closed, attempting reconnect.')]);
  let r = w.run(NOW, { SIMS_WATCHDOG: 'report' });
  assert.equal(r.code, 1); assert.match(r.out, /not restarting/); assert.deepEqual(w.killed(), []); assert.equal(w.history(), '');
  r = w.run(NOW, { SIMS_WATCHDOG: 'off' });
  assert.equal(r.code, 0); assert.match(r.out, /watchdog off/);
});

test('a gateway that ignores SIGTERM for 90 s gets SIGKILL (on its process, not PID 1)', { skip }, () => {
  const w = setup();
  w.log('tcpSocket', 't', [hdr(NOW - 1000, 'info', TQ, 'TCP Socket closed, attempting reconnect.')]);
  w.run(NOW);
  w.log('tcpSocket', 't', [hdr(NOW - 1000, 'info', TQ, 'TCP Socket closed, attempting reconnect.')], NOW + 95);
  w.run(NOW + 95);
  const calls = w.killed();
  assert.equal(calls[0], '-TERM 1');
  /* /proc/1/task/1/children only exists in the container; outside it there is nothing to SIGKILL */
  if (fs.existsSync('/proc/1/task/1/children') && fs.readFileSync('/proc/1/task/1/children', 'utf8').trim()) { assert.match(calls[1] || '', /^-KILL \d+$/); }
  assert.ok(!calls.includes('-KILL 1'));
});

test('the restarted gateway is not killed for the SIGTERM the one before it got, however slowly it starts', { skip }, () => {
  assert.ok(onTmpfs, stateDir + ' is a tmpfs of the gateway service: Docker empties it at every restart');
  const w = setup();
  const lines = [hdr(NOW - 1000, 'info', TQ, 'TCP Socket closed, attempting reconnect.')];
  w.log('tcpSocket', 't', lines); w.run(NOW);
  assert.deepEqual(w.killed(), ['-TERM 1']);
  w.restart();
  /* its driver has not logged "Initialized device" yet */
  for (const s of [30, 95, 125, 155]) {
    w.log('tcpSocket', 't', lines, NOW + s);
    const r = w.run(NOW + s);
    assert.match(r.out, /not restarting yet: 1 restart\(s\) in 6 h/, `${s} s: ${r.out}`);
  }
  assert.deepEqual(w.killed(), ['-TERM 1']);
});
void here;
