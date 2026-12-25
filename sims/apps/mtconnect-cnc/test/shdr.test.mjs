/* The SHDR adapter against a fake agent (a plain TCP reader), on the FANUC lathe preset. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import { Simulator } from '@fuuz-sims/sdk';
import { Feed } from '../src/mtc/feed.ts';
import { ShdrAdapter, shdrLine, shdrValue } from '../src/mtc/shdr.ts';
import { Machine } from '../src/machine.ts';
import { validateAddress } from '../src/mtc/devices.ts';
import { validateSettings } from '../src/main.ts';
import { bothEnds, keepAliveMs } from '../../../core/test/sockets.mjs';

const preset = JSON.parse(fs.readFileSync(new URL('../presets/fanuc-0i-tf-lathe.json', import.meta.url), 'utf8'));
let sim, feed, machine, shdr;
const TS = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\|/;

before(async () => {
  sim = new Simulator(preset, { app: { id: 't', title: 't', protocol: 'MTConnect' }, validateAddress, validateSettings }).start();
  feed = new Feed(sim);
  machine = new Machine(sim, feed);
  shdr = await new ShdrAdapter(feed, { port: 0, heartbeatMs: 7000, header: () => ['adapterVersion: 2.0', 'manufacturer: FANUC'] }).start();
  await new Promise(r => setTimeout(r, 1200));
});
after(async () => { await shdr.close(); machine.close(); feed.close(); sim.stop(); });

/* a fake agent: collects lines, can send */
function agent() {
  const s = net.connect(shdr.port, '127.0.0.1');
  s.setEncoding('utf8');
  const lines = [];
  let buf = '';
  let closed = false;
  s.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { lines.push(buf.slice(0, i)); buf = buf.slice(i + 1); } });
  s.on('close', () => { closed = true; });
  s.on('error', () => {});
  return { s, lines, get closed() { return closed; }, wait: ms => new Promise(r => setTimeout(r, ms)) };
}

test('line format and escaping', () => {
  assert.equal(shdrValue('a|b'), '"a\\|b"');
  assert.match(shdrLine({ kind: 'value', id: 'execution', value: 'ACTIVE', ts: Date.UTC(2026, 10, 28) }), /^2026-11-28T00:00:00\.000Z\|execution\|ACTIVE$/);
  assert.equal(shdrLine({ kind: 'condition', id: 'Xtravel', level: 'FAULT', nativeCode: '500', nativeSeverity: '', qualifier: 'HIGH', text: 'OVER|TRAVEL', ts: 0 }).split('|').slice(1).join('|'), 'Xtravel|FAULT|500||HIGH|OVER TRAVEL');
});

test('on connect: header commands, then a full timestamped snapshot', async () => {
  const a = agent();
  await a.wait(300);
  assert.deepEqual(a.lines.slice(0, 2), ['* adapterVersion: 2.0', '* manufacturer: FANUC']);
  const snap = a.lines.slice(2);
  assert.ok(snap.every(l => TS.test(l)), 'every line timestamped');
  const keys = new Set(snap.map(l => l.split('|')[1]));
  for (const k of ['avail', 'execution', 'Xact', 'S1speed', 'part_count', 'Xtravel', 'system']) { assert.ok(keys.has(k), k); }
  assert.ok(snap.some(l => /\|avail\|AVAILABLE$/.test(l)));
  assert.ok(snap.some(l => /\|S1temp\|UNAVAILABLE$/.test(l)), 'always-unavailable item');
  assert.ok(snap.some(l => /\|system\|NORMAL\|\|\|\|$/.test(l)), 'conditions start NORMAL (clear all)');
  assert.ok(snap.some(l => /\|path_position\|-?[\d.]+ -?[\d.]+ -?[\d.]+$/.test(l)), '3D path position, space separated');
  a.s.destroy();
});

test('PING → PONG with the heartbeat; live values keep coming', async () => {
  const a = agent();
  await a.wait(200);
  a.s.write('* PING\n');
  await a.wait(1200);
  assert.ok(a.lines.includes('* PONG 7000'));
  const n = a.lines.length;
  await a.wait(1100);
  assert.ok(a.lines.length > n, 'live updates');
  a.s.destroy();
});

test('alarm → condition line with the bare FANUC number; clear → NORMAL', async () => {
  const a = agent();
  await a.wait(200);
  sim.raiseAlarm('OT0500');
  await a.wait(200);
  assert.ok(a.lines.some(l => /\|Xtravel\|FAULT\|500\|\|\|OVER TRAVEL \( \+X \)$/.test(l)), a.lines.slice(-3).join('\n'));
  await a.wait(1100);
  assert.ok(a.lines.some(l => /\|execution\|STOPPED$/.test(l)), 'the fault stops the machine');
  sim.clearAlarm('OT0500');
  await a.wait(200);
  assert.ok(a.lines.some(l => /\|Xtravel\|NORMAL\|\|\|\|$/.test(l)));
  sim.ackAllAlarms();
  a.s.destroy();
});

test('bad quality → UNAVAILABLE', async () => {
  const a = agent();
  await a.wait(200);
  const f = sim.injectFault({ target: 'S1load', type: 'quality', params: { quality: 'bad' } });
  await a.wait(1200);
  assert.ok(a.lines.some(l => /\|S1load\|UNAVAILABLE$/.test(l)));
  sim.clearFault(f.id);
  a.s.destroy();
});

test('adapter link down: the agent socket is closed and reconnects are refused until restored', async () => {
  const a = agent();
  await a.wait(200);
  const f = sim.injectFault({ target: 'device', type: 'commLoss' });
  await a.wait(200);
  assert.equal(a.closed, true);
  const b = agent();
  await b.wait(300);
  assert.equal(b.closed, true, 'refused while down');
  sim.clearFault(f.id);
  const c = agent();
  await c.wait(300);
  assert.equal(c.closed, false);
  assert.ok(c.lines.length > 20, 'snapshot after reconnect');
  c.s.destroy();
});

test('accepted sockets have keep-alive; an agent that does not read is dropped, not written into memory', async () => {
  assert.equal(await keepAliveMs(shdr.port), 30000);
  const { client, sock } = await bothEnds(shdr.port);
  await new Promise(r => setTimeout(r, 100));
  assert.equal(shdr.sockets.has(sock), true);
  Object.defineProperty(sock, 'writableLength', { get: () => 8e6 });
  shdr.resend();
  await new Promise(r => setTimeout(r, 100));
  assert.equal(shdr.sockets.has(sock), false);
  client.destroy();
});
