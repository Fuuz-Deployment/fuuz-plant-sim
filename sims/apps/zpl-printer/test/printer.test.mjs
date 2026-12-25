/* The ZPL printer end to end over a real TCP socket: the five label app formats, ^PQ, several formats per
 * connection, ~HS / ~HQES, conditions that hold formats, offline, and the REST API. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { main } from '../src/main.ts';
import { ZplStream, quantityOf } from '../src/server/zpl.ts';
import { renderZpl } from '../src/render.ts';
import { keepAliveMs, bytesTaken } from '../../../core/test/sockets.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zpl-'));
let ctx, port, base;
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* one print job: connect, write the chunks (with a pause between), half-close, collect what comes back until the printer closes */
function job(chunks, { gapMs = 20 } = {}) {
  return new Promise(resolve => {
    const s = net.connect(port, '127.0.0.1');
    let data = '', connected = false;
    s.setEncoding('latin1');
    s.on('data', d => { data += d; });
    s.on('error', () => {});
    s.on('close', () => resolve({ data, connected }));
    s.on('connect', async () => {
      connected = true;
      for (const c of [].concat(chunks)) { s.write(c); await sleep(gapMs); }
      s.end();
    });
  });
}
/* a query on an open socket: write, wait for n <ETX><CR><LF> frames */
function query(cmd, frames = 3, ms = 2000) {
  return new Promise(resolve => {
    const s = net.connect(port, '127.0.0.1');
    let data = '';
    const t = setTimeout(() => { s.destroy(); resolve(data); }, ms);
    s.setEncoding('latin1');
    s.on('data', d => { data += d; if ((data.match(/\u0003\r\n/g) || []).length >= frames) { clearTimeout(t); s.destroy(); resolve(data); } });
    s.on('error', () => { clearTimeout(t); resolve(data); });
    s.on('connect', () => s.write(cmd));
  });
}
const api = async (m, p, b) => { const r = await fetch(base + p, { method: m, headers: { 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }); return { status: r.status, type: r.headers.get('content-type'), body: r.headers.get('content-type')?.includes('json') ? await r.json() : await r.text() }; };
const get = async p => (await api('GET', p)).body;
const tag = async id => (await get('/api/tags/' + id)).value;
async function until(fn, ms = 3000) { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) { return v; } if (Date.now() > end) { return v; } await sleep(25); } }
const parseHs = text => text.split('\u0003\r\n').filter(Boolean).map(l => l.replace('\u0002', '').split(','));
const simple = (txt, extra = '') => `^XA^FO20,20^A0N,30,30^FD${txt}^FS${extra}^XZ`;

before(async () => {
  ctx = await main({ env: { STATE_FILE: path.join(tmp, 'c.json'), UI_PORT: '0', UI_HOST: '127.0.0.1' }, handleSignals: false, protocolPort: 0 });
  port = ctx.server.port;
  base = `http://127.0.0.1:${ctx.port}`;
  await api('PUT', '/api/settings', { printMsPerLabel: 0 });
});
after(async () => { await ctx.server.close(); await ctx.shutdown(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('stream parser: formats split across chunks, several per chunk, host commands between them', () => {
  const s = new ZplStream();
  assert.deepEqual(s.push('junk\r\n^X'), []);
  assert.equal(s.push('A^FDone^FS^X').length, 0);
  assert.equal(s.pending, true);
  const a = s.push('Z~HS^xa^fdtwo^fs^xz~HQ');
  assert.deepEqual(a.map(x => x.kind + (x.cmd || '')), ['format', 'tildeHS', 'format']);
  assert.equal(a[0].zpl, '^XA^FDone^FS^XZ');
  assert.equal(s.pending, false);
  const b = s.push('ES');
  assert.deepEqual(b.map(x => [x.cmd, x.arg]), [['HQ', 'ES']]);
  assert.equal(quantityOf('^XA^PQ4,0,1,Y^FDx^FS^XZ'), 4);
  assert.equal(quantityOf('^XA^FDx^FS^XZ'), 1);
});

test('stream parser: a large ~DG graphic in small chunks is one item, read once; an endless one is dropped', () => {
  const dg = '~DGR:LOGO.GRF,3000000,300,' + 'F0'.repeat(3000000);   /* 6 MB of hex: a full 12 x 8 inch label at 600 dpi is about this */
  const s = new ZplStream(), t0 = Date.now();
  let out = [];
  for (let i = 0; i < dg.length; i += 1460) { out = out.concat(s.push(dg.slice(i, i + 1460))); }
  out = out.concat(s.push('^XA^FDx^FS^XZ'));
  assert.deepEqual(out.map(x => x.kind), ['tilde', 'format']);
  assert.equal(out[0].raw.length, dg.length);
  assert.ok(Date.now() - t0 < 5000, `${Date.now() - t0} ms`);
  for (const start of ['~DGR:X.GRF,1,1,', '^XA^FD']) {
    const e = new ZplStream();
    e.push(start);
    for (let i = 0; i < 9; i++) { e.push('A'.repeat(1 << 20)); }
    assert.equal(e.dropped, 1, start);
    assert.ok(e.buf.length <= 8 << 20);
  }
});

test('preview: ^FH bytes are UTF-8 text, else Latin-1; a barcode is drawn to 255 characters', () => {
  const text = d => renderZpl(`^XA^FO10,10^A0N,30,30^FH^FD${d}^FS^XZ`).items[0].text;
  assert.equal(text('caf_C3_A9 _E2_82_AC5'), 'caf\u00e9 \u20ac5');
  assert.equal(text('caf_E9'), 'caf\u00e9');
  const r = renderZpl(`^XA^FO10,10^BCN,80,Y,N,N^FD${'1'.repeat(5000)}^FS^XZ`);
  assert.equal(r.items[0].data.length, 255);
  assert.ok(r.diagnostics.some(d => /5000 characters/.test(d.message)));
});

/* The label app's five formats (sims/fuuz/labels) are printed against this simulator by fuuz-plant-sim's own copy
 * of this test, next to the label app. */
test('^PQ copies count as labels; several formats and jobs on one connection, split across chunks', async () => {
  await api('POST', '/api/reset');
  await job(simple('THREE', '^PQ3'));
  assert.ok(await until(async () => (await tag('LabelsPrinted')) === 3));
  assert.equal(await tag('FormatsPrinted'), 1);
  assert.equal((await get('/api/labels/latest')).quantity, 3);

  const two = simple('A') + '\r\n' + simple('B');
  await job([two.slice(0, 7), two.slice(7, 40), two.slice(40), '\r\n' + simple('C', '^PQ2').slice(0, 10), simple('C', '^PQ2').slice(10)]);
  assert.ok(await until(async () => (await tag('FormatsPrinted')) === 4));
  assert.equal(await tag('LabelsPrinted'), 3 + 1 + 1 + 2);
  const l = (await get('/api/labels')).labels;
  assert.deepEqual(l.slice(0, 3).map(x => x.data[0]), ['C', 'B', 'A']);
  /* a settings-only format prints nothing; an unterminated one is discarded */
  await job('^XA^MNY^PR4^XZ^XA^FO1,1^FDhalf');
  await sleep(100);
  assert.equal(await tag('FormatsPrinted'), 4);
});

test('~HS, ~HI and ~HQES answer; paper out holds formats in the buffer and they print when cleared', async () => {
  await api('POST', '/api/reset', { conditions: true });
  let hs = parseHs(await query('~HS'));
  assert.equal(hs.length, 3);
  assert.equal(hs[0].length, 12); assert.equal(hs[1].length, 11); assert.equal(hs[2].length, 2);
  assert.deepEqual([hs[0][1], hs[0][2], hs[0][4], hs[1][2], hs[1][3]], ['0', '0', '000', '0', '0']);
  assert.equal(hs[0][3], '1218');   /* 6 in at 203 dpi */
  assert.match(await query('~HI', 1), /^\u0002ZPL-SIM-203,SIM1\.0\.0,8,/);

  await api('POST', '/api/tags/PaperOut/write', { value: true });
  await job([simple('Q1'), simple('Q2')]);
  assert.ok(await until(async () => (await tag('QueueLength')) === 2));
  assert.equal(await tag('FormatsPrinted'), 0);
  assert.equal(await tag('Status'), 'PAPER OUT');
  assert.equal((await get('/api/device')).state, 'PaperOut');
  assert.ok((await get('/api/alarms')).active.some(a => a.code === 'PAPER_OUT' && a.active));
  hs = parseHs(await query('~HS'));
  assert.deepEqual([hs[0][1], hs[0][2], hs[0][4]], ['1', '1', '002']);
  assert.match(await query('~HQES', 1), /ERRORS:\s+1 00000000 00000001/);
  assert.equal((await get('/api/labels/queue')).queued.length, 2);

  await api('POST', '/api/tags/PaperOut/write', { value: false });
  assert.ok(await until(async () => (await tag('FormatsPrinted')) === 2));
  assert.equal(await tag('QueueLength'), 0);
  assert.deepEqual((await get('/api/labels')).labels.map(l => l.data[0]), ['Q2', 'Q1']);
  assert.equal(await tag('Status'), 'READY');
});

test('head open, ribbon out, paused (tag, ~PP / ~PS, device Stop) hold formats; ~JA cancels them', async () => {
  await api('POST', '/api/reset', { conditions: true });
  /* head open + ribbon out, chosen as a state on the Device page */
  await api('POST', '/api/device/state', { state: 'HeadOpen' });
  assert.equal(await tag('HeadOpen'), true);
  await api('POST', '/api/tags/RibbonOut/write', { value: true });
  await job(simple('H'));
  assert.ok(await until(async () => (await tag('QueueLength')) === 1));
  const hs = parseHs(await query('~HS'));
  assert.deepEqual([hs[1][2], hs[1][3]], ['1', '1']);
  assert.match(await query('~HQES', 1), /ERRORS:\s+1 00000000 00000006/);
  await api('POST', '/api/tags/HeadOpen/write', { value: false });
  await sleep(100);
  assert.equal(await tag('FormatsPrinted'), 0, 'ribbon still out');
  /* direct thermal: the ribbon does not matter */
  await api('PUT', '/api/settings', { thermalTransfer: false });
  assert.ok(await until(async () => (await tag('FormatsPrinted')) === 1));
  await api('PUT', '/api/settings', { thermalTransfer: true });
  await api('POST', '/api/tags/RibbonOut/write', { value: false });

  /* ~PP pauses, formats wait, ~JA cancels them, ~PS resumes */
  await job('~PP' + simple('P1') + simple('P2'));
  assert.ok(await until(async () => (await tag('QueueLength')) === 2));
  assert.equal(await tag('Paused'), true);
  assert.equal(await tag('Status'), 'PAUSED');
  await job('~JA~PS');
  assert.ok(await until(async () => (await tag('Paused')) === false));
  assert.equal(await tag('QueueLength'), 0);
  assert.equal(await tag('FormatsPrinted'), 1);

  /* the device's Stop pauses too */
  await api('PUT', '/api/device', { run: 'stop' });
  await job(simple('S'));
  assert.ok(await until(async () => (await tag('QueueLength')) === 1));
  await api('PUT', '/api/device', { run: 'run' });
  assert.ok(await until(async () => (await tag('FormatsPrinted')) === 2));
});

test('offline refuses connections (and the core power-off fault closes the port); nothing is printed', async () => {
  await api('POST', '/api/reset', { conditions: true });
  await api('POST', '/api/tags/Offline/write', { value: true });
  assert.ok((await get('/api/alarms')).active.some(a => a.code === 'OFFLINE' && a.active));
  const r = await job(simple('OFF'));
  await sleep(100);
  assert.equal(await tag('FormatsReceived'), 0);
  assert.equal(await tag('Status'), 'OFFLINE');
  await api('POST', '/api/tags/Offline/write', { value: false });
  await job(simple('ON'));
  assert.ok(await until(async () => (await tag('FormatsPrinted')) === 1));
  assert.ok(r);

  const f = (await api('POST', '/api/faults', { target: 'device', type: 'powerOff' })).body;
  await sleep(50);
  const refused = await new Promise(res => { const s = net.connect(port, '127.0.0.1'); s.on('connect', () => { s.destroy(); res(false); }); s.on('error', () => res(true)); });
  assert.equal(refused, true);
  await api('DELETE', '/api/faults/' + f.id);
  assert.ok(await until(async () => (await job(simple('BACK'))).connected));
});

test('REST: labels, since, svg, latest, print, queue, reset', async () => {
  await api('POST', '/api/reset', { conditions: true });
  const p = await api('POST', '/api/print', { zpl: simple('API1') + simple('API2') });
  assert.equal(p.status, 201);
  assert.equal(p.body.results.length, 2);
  assert.ok(await until(async () => (await tag('FormatsPrinted')) === 2));
  await job(simple('TCP'));
  assert.ok(await until(async () => (await tag('FormatsPrinted')) === 3));
  const all = await get('/api/labels');
  assert.equal(all.count, 3);
  assert.equal(all.labels[0].svg, undefined);
  assert.equal(all.labels[0].svgUrl, `/api/labels/${all.labels[0].id}.svg`);
  assert.equal((await get('/api/labels?since=2')).count, 1);
  assert.equal((await get('/api/labels?limit=1&svg=1')).labels[0].svg.startsWith('<svg'), true);
  const svg = await api('GET', `/api/labels/${all.labels[2].id}.svg`);
  assert.equal(svg.status, 200);
  assert.match(svg.type, /^image\/svg\+xml/);
  assert.match(svg.body, />API1</);
  assert.equal((await api('GET', '/api/labels/999')).status, 404);
  assert.equal((await api('POST', '/api/print', { zpl: 'nothing' })).status, 400);
  const pr = await get('/api/printer');
  assert.equal(pr.status, 'READY');
  assert.equal(pr.labelsPrinted, 3);
  assert.match(pr.hostStatus, /^\u0002030,0,0,1218,000,/);
  const reset = await api('POST', '/api/reset', {});
  assert.equal(reset.body.labelsPrinted, 0);
  assert.equal((await get('/api/labels')).count, 0);
  assert.equal((await api('GET', '/api/labels/latest')).status, 404);
  /* clients and the protocol log saw the TCP job */
  assert.ok((await get('/api/log')).some(e => /format #\d+/.test(e.summary)));
});

test('a port taken while the power is off is tried again until it is free', async () => {
  const taken = net.createServer();
  const seq0 = ctx.sim.log.seq, errors = () => ctx.sim.log.entries.filter(e => e.seq > seq0 && e.dir === 'error' && /trying again/.test(e.summary)).length;
  const answers = () => new Promise(r => { const s = net.connect(port, '127.0.0.1'); s.on('connect', () => { s.destroy(); r(true); }); s.on('error', () => r(false)); });
  const f = ctx.sim.injectFault({ target: 'device', type: 'powerOff' });
  try {
    await sleep(300);
    await new Promise((r, j) => taken.once('error', j).listen(port, '0.0.0.0', r));
    ctx.sim.clearFault(f.id);
    await sleep(300);
    assert.equal(errors(), 1);
  } finally { await new Promise(r => taken.close(r)); }
  await sleep(2500);
  assert.equal(await answers(), true);
});

test('accepted sockets have keep-alive; a flood of data is not read ahead of the printer; a job whose sender is gone still prints', async () => {
  assert.equal(await keepAliveMs(port), 30000);
  const f = ctx.sim.injectFault({ target: 'device', type: 'latency', params: { ms: 300, jitterMs: 0 } });
  try {
    const n = await bytesTaken(port, Buffer.from('~HS'), { mb: 12 });
    assert.ok(n < 8e6, `${n} of 12000000 bytes read`);
    const printed = async () => (await get('/api/printer')).labelsPrinted;
    const before = await printed();
    const s = net.connect(port, '127.0.0.1');
    s.on('error', () => {});
    s.write('^XA^FO10,10^FDa^FS^XZ');
    await sleep(100);
    s.write('^XA^FO10,10^FDb^FS^XZ');
    await sleep(100);
    s.resetAndDestroy();
    await sleep(1500);
    assert.equal(await printed() - before, 2);
  } finally { ctx.sim.clearFault(f.id); }
});
