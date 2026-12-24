/* Byte-level checks of the encapsulation, Connection Manager, routing and Logix services. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import net from 'node:net';
import { start, RawClient, request, sym, u16, u32, sleep } from './lib.mjs';

let ctx, c;
const MR = Buffer.from([0x20, 0x02, 0x24, 0x01]);
/* a base tag's symbol instance path */
const inst = b => Buffer.concat([Buffer.from([0x20, 0x6B, 0x25, 0x00]), u16(b.instance)]);
const identityGaa = () => request(0x01, Buffer.from([0x20, 0x01, 0x24, 0x01]));

before(async () => {
  ctx = await start();
  c = await new RawClient(ctx.port).connect();
  await c.register();
});
after(async () => { c.close(); await ctx.stop(); });

test('RegisterSession echoes the body and context; bad version is refused; wrong session gets 0x64', async () => {
  assert.notEqual(c.session, 0);
  const x = await new RawClient(ctx.port).connect();
  const bad = await x.send(0x65, Buffer.from([2, 0, 0, 0]));
  assert.equal(bad.readUInt32LE(8), 0x69);
  x.session = 0xDEADBEEF;
  const r = await x.rr(identityGaa());
  assert.equal(r.status, 0x64);
  x.close();
});

test('ListIdentity over TCP: item at offset 26, L83E identity, state 3, context echoed', async () => {
  const f = await c.send(0x63, Buffer.alloc(0), Buffer.from('_pycomm_'));
  assert.equal(f.subarray(12, 20).toString(), '_pycomm_');
  assert.equal(f.readUInt16LE(24), 1);           /* item count */
  assert.equal(f.readUInt16LE(26), 0x0C);
  assert.equal(f.readUInt16BE(34), 44818);       /* sockaddr port, big-endian */
  const id = f.subarray(48);
  assert.equal(id.readUInt16LE(0), 1);           /* vendor */
  assert.equal(id.readUInt16LE(2), 14);          /* PLC */
  assert.equal(id.readUInt16LE(4), 166);         /* 1756-L83E */
  assert.deepEqual([id[6], id[7]], [33, 11]);
  assert.equal(id.readUInt16LE(8), 0x3060);      /* remote run */
  assert.equal(id.toString('latin1', 15, 15 + id[14]), '1756-L83E/B');
  assert.equal(f[f.length - 1], 3);
});

test('ListIdentity over UDP answers with the sender context', async () => {
  const s = dgram.createSocket('udp4');
  const got = new Promise(res => s.on('message', m => res(m)));
  await new Promise(r => s.bind(0, '127.0.0.1', r));
  const h = Buffer.alloc(24); h.writeUInt16LE(0x63); Buffer.from('discover').copy(h, 12);
  s.send(h, ctx.port, '127.0.0.1');
  const m = await Promise.race([got, sleep(2000).then(() => null)]);
  s.close();
  assert.ok(m, 'UDP reply');
  assert.equal(m.subarray(12, 20).toString(), 'discover');
  assert.equal(m.readUInt16LE(26), 0x0C);
});

test('a UDP port that another program holds is not shared, and any free port is free for UDP too', async t => {
  const before = await start(), held = before.port;   /* free for both a moment ago */
  await before.stop();
  const other = dgram.createSocket('udp4');
  let stolen = 0;
  other.on('message', () => stolen++);
  await new Promise(r => other.bind(held, '127.0.0.1', r));
  const bind = dgram.Socket.prototype.bind;
  const errors = x => x.sim.log.since().filter(e => /^UDP \d+ unavailable/.test(e.summary)).length;
  const taken = await start({ port: held });
  assert.equal(taken.port, held, 'TCP still answers there');
  assert.equal(errors(taken), 1);
  await taken.stop();
  /* the first UDP port it tries is the one of the other program */
  let tried = 0;
  t.mock.method(dgram.Socket.prototype, 'bind', function (port, ...rest) { return bind.call(this, tried++ ? port : held, ...rest); });
  const free = await start();
  t.mock.restoreAll();
  assert.deepEqual([tried, errors(free), stolen], [2, 0, 0]);
  await free.stop();
  other.close();
});

test('bare and wrapped requests both reach the controller; reply service at offset 40', async () => {
  const bare = await c.rr(identityGaa());
  assert.equal(bare.cip[0], 0x81);
  assert.equal(bare.cip[2], 0);
  const wrapped = await c.rr(c.ucmm(identityGaa(), 0));
  assert.equal(wrapped.cip[0], 0x81, 'embedded reply returned directly');
  const name = await c.rr(c.ucmm(request(0x01, Buffer.from([0x20, 0x64, 0x24, 0x01])), 0));
  assert.equal(name.cip.toString('latin1', 6, 6 + name.cip.readUInt16LE(4)), 'PKG_LINE_1');
});

test('routing: empty slot → 0x01/0x0204 after the timeout; past the chassis → 0x01/0x0312 at once', async () => {
  let t0 = Date.now();
  const empty = await c.rr(c.ucmm(identityGaa(), 4));
  assert.ok(Date.now() - t0 >= 250, 'held for the Unconnected Send timeout');
  assert.deepEqual([...empty.cip.subarray(0, 4)], [0xD2, 0, 0x01, 1]);
  assert.equal(empty.cip.readUInt16LE(4), 0x0204);
  assert.deepEqual([...empty.cip.subarray(6, 8)], [1, 0], 'remaining path size + reserved');
  t0 = Date.now();
  const past = await c.rr(c.ucmm(identityGaa(), 12));
  assert.ok(Date.now() - t0 < 200);
  assert.equal(past.cip.readUInt16LE(4), 0x0312);
  const fo = await c.rr(c.forwardOpen({ slot: 5, serial: 77 }));
  assert.deepEqual([fo.cip[0], fo.cip[2]], [0xD4, 0x01]);
  assert.equal(fo.cip.readUInt16LE(4), 0x0204);
});

test('Forward Open: large 4002, standard 504, too big → 0x0109 + max, duplicate → 0x0100, limit → 0x0113', async () => {
  const x = await new RawClient(ctx.port).connect(); await x.register();
  const big = await x.rr(x.forwardOpen({ large: true, size: 9000, serial: 1 }));
  assert.equal(big.cip[2], 0x01);
  assert.equal(big.cip[3], 2, 'two words of extended status');
  assert.equal(big.cip.readUInt16LE(4), 0x0109);
  assert.equal(big.cip.readUInt16LE(6), 4002);
  const ok = await x.open({ large: true, size: 4002, serial: 2 });
  assert.equal(ok.cip[0], 0xDB);
  assert.equal(ok.cip[2], 0);
  assert.equal(ok.cip.readUInt32LE(8), 0x12345678, 'T→O id echoed');
  const dup = await x.rr(x.forwardOpen({ large: true, size: 4002, serial: 2 }));
  assert.equal(dup.cip.readUInt16LE(4), 0x0100);
  const std = await new RawClient(ctx.port).connect(); await std.register();
  assert.equal((await std.open({ size: 504, serial: 3 })).cip[0], 0xD4);
  await ctx.api('PUT', '/api/tags/SIM_MaxConnections', { generator: { type: 'manual', value: 0 } });
  ctx.sim.write('SIM_MaxConnections', 0, 'ui');
  const lim = await std.rr(std.forwardOpen({ serial: 4 }));
  assert.equal(lim.cip.readUInt16LE(4), 0x0113);
  ctx.sim.write('SIM_MaxConnections', 256, 'ui');
  /* the open connection keeps working */
  const r = await x.unit(request(0x4C, sym('Heartbeat'), u16(1)));
  assert.equal(r.cip[2], 0);
  /* Forward Close */
  const fc = await x.rr(request(0x4E, Buffer.from([0x20, 0x06, 0x24, 0x01]), Buffer.concat([Buffer.from([0x0A, 0x0E]), u16(2), u16(0x1337), u32(42), Buffer.from([3, 0, 0x01, 0, 0x20, 0x02, 0x24, 0x01])])));
  assert.deepEqual([fc.cip[0], fc.cip[2]], [0xCE, 0]);
  x.close(); std.close();
});

test('SendUnitData: T→O id and sequence echoed; a repeated sequence is a retry (not re-executed)', async () => {
  await c.open({ large: true, size: 4000, serial: 10 });
  const r = await c.unit(request(0x4C, sym('Line', 'Speed'), u16(1)), 7);
  assert.equal(r.connId, 0x12345678);
  assert.equal(r.seq, 7);
  assert.deepEqual([...r.cip.subarray(0, 4)], [0xCC, 0, 0, 0]);
  assert.equal(r.cip.readUInt16LE(4), 0xCA, 'REAL');
  const before = ctx.sim.get('Line_GoodCount').value;
  const w = request(0x4D, sym('Line', 'GoodCount'), Buffer.concat([u16(0xC4), u16(1), u32(before + 1000)]));
  await c.unit(w, 8);
  ctx.sim.write('Line_GoodCount', 5, 'ui');
  const again = await c.unit(w, 8);
  assert.equal(again.cip[2], 0);
  assert.equal(ctx.sim.get('Line_GoodCount').value, 5, 'the retry was answered from cache, not executed');
});

test('Read Tag: atomic, STRING, struct type bytes, BOOL member 0xFF, beyond end 0x2105, unknown 0x05', async () => {
  const rd = async (p, n = 1) => (await c.unit(request(0x4C, p, u16(n)))).cip;
  ctx.sim.write('Recipe_Name', 'ABC', 'ui');
  const s = await rd(sym('Recipe', 'Name'));
  assert.deepEqual([...s.subarray(4, 8)], [0xA0, 0x02, 0xCE, 0x0F], 'STRING handle 0x0FCE');
  assert.equal(s.readInt32LE(8), 3);
  assert.equal(s.toString('latin1', 12, 15), 'ABC');
  const line = await rd(sym('Line'));
  assert.deepEqual([...line.subarray(4, 6)], [0xA0, 0x02]);
  assert.equal(line.length, 8 + ctx.server.ctl.image.base(null, 'Line').buf.length);
  ctx.sim.write('Line_Running', true, 'ui');
  const b = await rd(sym('Line', 'Running'));
  assert.equal(b.readUInt16LE(4), 0xC1);
  assert.equal(b[6], 0xFF);
  assert.equal((await rd(sym('AI_Eng', 15), 2)).readUInt16LE(4), 0x2105);
  assert.equal((await rd(sym('NoSuchTag')))[2], 0x05);
  assert.equal((await rd(sym('Line', 'NoMember')))[2], 0x05);
  assert.equal((await rd(sym('Program:MainProgram', 'CycleCount')))[2], 0);
  assert.equal((await rd(sym('Program:Nope', 'X')))[2], 0x05);
});

test('Read Tag Fragmented: type bytes on every fragment, status 0x06 until the last', async () => {
  const x = await new RawClient(ctx.port).connect(); await x.register(); await x.open({ size: 504, serial: 20 });
  let off = 0, chunks = 0, last;
  do {
    last = (await x.unit(request(0x52, sym('Trend_Buffer'), Buffer.concat([u16(500), u32(off)])))).cip;
    assert.equal(last.readUInt16LE(4), 0xCA);
    off += last.length - 6; chunks++;
  } while (last[2] === 0x06);
  assert.equal(last[2], 0);
  assert.equal(off, 2000);
  assert.ok(chunks >= 4);
  x.close();
});

test('Write Tag type mismatch → 0xFF/0x2107; read-only external access → 0x0F; RMW on a DINT and a BOOL array word', async () => {
  const wr = async (p, type, n, data) => (await c.unit(request(0x4D, p, Buffer.concat([u16(type), u16(n), data])))).cip;
  const mm = await wr(sym('Line', 'SpeedSP'), 0xC4, 1, u32(1));
  assert.equal(mm[2], 0xFF); assert.equal(mm.readUInt16LE(4), 0x2107);
  assert.equal((await wr(sym('AI_Eng', 0), 0xCA, 1, Buffer.alloc(4)))[2], 0x0F);
  ctx.sim.write('HMI_JogFwd', false, 'ui'); ctx.sim.write('HMI_JogRev', false, 'ui');
  const rmw = (await c.unit(request(0x4E, sym('HMI_Cmd'), Buffer.concat([u16(4), u32(0b10), u32(0xFFFFFFFF)])))).cip;
  assert.equal(rmw[0], 0xCE); assert.equal(rmw[2], 0);
  assert.equal(ctx.sim.get('HMI_JogRev').value, true, 'bit 1 of HMI_Cmd reached the core');
  await c.unit(request(0x4E, sym('HMI_PB', 0), Buffer.concat([u16(4), u32(1 << 9), u32(0xFFFFFFFF)])));
  assert.equal(ctx.sim.get('HMI_PB').value[9], true);
  const bad = (await c.unit(request(0x4E, sym('Line', 'Speed'), Buffer.concat([u16(4), u32(1), u32(0xFFFFFFFF)])))).cip;
  assert.equal(bad[2], 0x03);
});

test('a write to a read-only core tag is accepted and overwritten by the logic at once', async () => {
  const before = ctx.sim.get('Line_Speed').value;
  const r = (await c.unit(request(0x4D, sym('Line', 'Speed'), Buffer.concat([u16(0xCA), u16(1), (() => { const b = Buffer.alloc(4); b.writeFloatLE(999); return b; })()])))).cip;
  assert.equal(r[2], 0);
  const back = (await c.unit(request(0x4C, sym('Line', 'Speed'), u16(1)))).cip.readFloatLE(6);
  assert.notEqual(back, 999);
  assert.equal(ctx.sim.get('Line_Speed').value !== 999, true, before !== undefined);
});

test('Symbol listing: attributes in the requested order, paging with 0x06, system entries, program scope, instance reads', async () => {
  const list = async (attrs, startInst = 0, prog = null, client = c) => {
    const p = Buffer.concat([prog ? sym('Program:' + prog) : Buffer.alloc(0), Buffer.from([0x20, 0x6B, 0x25, 0x00]), u16(startInst)]);
    return (await client.unit(request(0x55, p, Buffer.concat([u16(attrs.length), ...attrs.map(u16)])))).cip;
  };
  const parse = (r, attrs) => {
    const out = []; let o = 4;
    while (o < r.length) {
      const rec = { inst: r.readUInt32LE(o) }; o += 4;
      for (const a of attrs) {
        if (a === 1) { const n = r.readUInt16LE(o); rec.name = r.toString('latin1', o + 2, o + 2 + n); o += 2 + n; }
        if (a === 2) { rec.type = r.readUInt16LE(o); o += 2; }
        if (a === 8) { rec.dims = r.readUInt32LE(o); o += 12; }
        if (a === 7) { rec.size = r.readUInt16LE(o); o += 2; }
        if (a === 10) { rec.access = r[o]; o += 1; }
      }
      out.push(rec);
    }
    return out;
  };
  const a = parse(await list([1, 2, 8]), [1, 2, 8]);
  const b = parse(await list([2, 7, 8, 1]), [2, 7, 8, 1]);
  assert.deepEqual(a.map(x => x.name), b.map(x => x.name), 'same records whatever the attribute order');
  const names = a.map(x => x.name);
  for (const n of ['Program:MainProgram', 'Program:Filler', 'Task:MainTask', 'Map:Local', 'Line', 'Motor', 'Alarm']) { assert.ok(names.includes(n), n); }
  assert.ok(!names.some(n => n.startsWith('SIM_')), 'simulator controls are not in the controller');
  const motor = b.find(x => x.name === 'Motor');
  assert.equal(motor.type & 0x8000, 0x8000); assert.equal(motor.type & 0x6000, 0x2000); assert.equal(motor.dims, 8);
  const alarm = b.find(x => x.name === 'Alarm');
  assert.equal(alarm.type, 0x20D3, 'BOOL[64] is DWORD[2]'); assert.equal(alarm.dims, 2);
  const hidden = a.find(x => x.name.startsWith('__'));
  assert.ok(hidden.type & 0x1000, 'system bit');
  /* paging on a small connection */
  const x = await new RawClient(ctx.port).connect(); await x.register(); await x.open({ size: 120, serial: 30 });
  let startInst = 0, all = [], status;
  do { const r = await list([1, 2, 8], startInst, null, x); status = r[2]; const recs = parse(r, [1, 2, 8]); all = all.concat(recs); startInst = recs[recs.length - 1].inst + 1; } while (status === 0x06);
  assert.deepEqual(all.map(r => r.name), names);
  x.close();
  const prog = parse(await list([1, 2], 0, 'Filler'), [1, 2]).map(r => r.name);
  assert.deepEqual(prog.sort(), ['BowlLevel', 'FillWeight', 'Rejects', 'Routine:MainRoutine', 'Valve_Open'].sort());
  /* symbol-instance addressing with a member */
  const line = a.find(r => r.name === 'Line');
  const viaInst = (await c.unit(request(0x4C, Buffer.concat([Buffer.from([0x20, 0x6B, 0x25, 0x00]), u16(line.inst), sym('Speed')]), u16(1)))).cip;
  assert.equal(viaInst[2], 0); assert.equal(viaInst.readUInt16LE(4), 0xCA);
});

test('Template: attributes 1-5 (attr 3 two bytes), definition, "Name;n" + 2 chars per member, over-read returns filler', async () => {
  const img = ctx.server.ctl.image;
  const t = [...img.templates.values()].find(u => u.name === 'MOTOR');
  const p = Buffer.from([0x20, 0x6C, 0x25, 0x00, t.instance & 0xFF, t.instance >> 8]);
  const attrs = (await c.unit(request(0x03, p, Buffer.concat([u16(4), u16(4), u16(3), u16(2), u16(1)])))).cip;
  assert.equal(attrs[2], 0);
  assert.equal(attrs.readUInt32LE(10), t.attr4, 'pylogix reads attr 4 at offset 10');
  assert.equal(attrs.readUInt16LE(24), t.members.length, 'pylogix reads the member count at offset 24');
  const want = t.attr4 * 4 - 21;     /* pycomm3 asks 2 bytes more than libplctag */
  let data = Buffer.alloc(0), off = 0, st;
  do { const r = (await c.unit(request(0x4C, p, Buffer.concat([u32(off), u16(want - off)])))).cip; st = r[2]; data = Buffer.concat([data, r.subarray(4)]); off = data.length; } while (st === 0x06);
  assert.equal(st, 0);
  assert.equal(data.length, want);
  const strings = data.subarray(t.members.length * 8).toString('latin1').split('\0');
  assert.match(strings[0], /^MOTOR;n(?:[A-Z]{2})+$/);
  assert.equal(strings[0].length, 'MOTOR;n'.length + 2 * t.members.length);
  assert.ok(strings.includes('ZZZZZZZZZZMOTOR0'));
});

test('0xAC change counter moves when a tag is added; controller name follows a rename; wall clock', async () => {
  const gal = async () => (await c.unit(request(0x03, Buffer.from([0x20, 0xAC, 0x24, 0x01]), Buffer.concat([u16(5), u16(1), u16(2), u16(3), u16(4), u16(10)])))).cip;
  const a = await gal();
  assert.equal(a[2], 0);
  const before = a.readUInt16LE(10);
  const add = await ctx.api('POST', '/api/tags', { id: 'NewTag', dataType: 'int32', generator: { type: 'constant', value: 7 }, address: { tagPath: 'New_Tag' } });
  assert.equal(add.status, 201);
  assert.equal((await gal()).readUInt16LE(10), (before + 1) & 0xFFFF);
  assert.equal((await c.unit(request(0x4C, sym('New_Tag'), u16(1)))).cip.readInt32LE(6), 7);
  const bad = await ctx.api('POST', '/api/tags', { id: 'BadTag', dataType: 'float32', address: { tagPath: 'Line.NoSuchMember' } });
  assert.equal(bad.status, 400);
  await ctx.api('PUT', '/api/device', { name: 'LINE_7' });
  const nm = (await c.unit(request(0x01, Buffer.from([0x20, 0x64, 0x24, 0x01])))).cip;
  assert.equal(nm.toString('latin1', 6, 6 + nm.readUInt16LE(4)), 'LINE_7');
  const clk = (await c.unit(request(0x03, Buffer.from([0x20, 0x8B, 0x24, 0x01]), Buffer.concat([u16(1), u16(6)])))).cip;
  const us = Number(clk.readBigUInt64LE(10));
  assert.ok(Math.abs(us / 1000 - Date.now()) < 5000);
});

test('PROGRAM mode: status 0x3070, values freeze, writes still accepted; major fault: mode 5 + bit 10', async () => {
  const status = async () => (await c.rr(identityGaa())).cip.readUInt16LE(12);
  ctx.sim.setDevice({ run: 'stop' });
  assert.equal(await status(), 0x3070);
  const hb = ctx.sim.get('Heartbeat').value;
  await sleep(1300);
  assert.equal(ctx.sim.get('Heartbeat').value, hb, 'frozen');
  const w = (await c.unit(request(0x4D, sym('HMI_Mode'), Buffer.concat([u16(0xC2), u16(1), Buffer.from([3])])))).cip;
  assert.equal(w[2], 0);
  assert.equal(ctx.sim.get('HMI_Mode').value, 3);
  ctx.sim.setDevice({ run: 'run' });
  ctx.sim.runScenario('major-fault');
  assert.equal(await status(), 0x3450);
  assert.equal(ctx.sim.isRunning(), false, 'a major fault stops the logic');
  ctx.sim.stopScenario('major-fault');
  ctx.sim.clearAlarm('MAJOR_FAULT_T04_C20');
  assert.equal(await status(), 0x3060);
});

test('download in progress: tag services answer 0x05; afterwards the change counter has moved', async () => {
  ctx.sim.write('SIM_Download', true, 'ui');
  assert.equal((await c.unit(request(0x4C, sym('Heartbeat'), u16(1)))).cip[2], 0x05);
  ctx.sim.write('SIM_Download', false, 'ui');
  assert.equal((await c.unit(request(0x4C, sym('Heartbeat'), u16(1)))).cip[2], 0);
});

test('device faults: protocol errors, latency, refuse, comm loss, power off and on', async () => {
  let f = ctx.sim.injectFault({ target: 'device', type: 'protocolError', params: { rate: 1 } });
  assert.equal((await c.unit(request(0x4C, sym('Heartbeat'), u16(1)))).cip[2], 0x02);
  ctx.sim.clearFault(f.id);
  f = ctx.sim.injectFault({ target: 'device', type: 'latency', params: { ms: 250 } });
  const t0 = Date.now();
  await c.unit(request(0x4C, sym('Heartbeat'), u16(1)));
  assert.ok(Date.now() - t0 >= 230);
  ctx.sim.clearFault(f.id);
  f = ctx.sim.injectFault({ target: 'device', type: 'refuse' });
  const r = new RawClient(ctx.port); await r.connect(); await sleep(100);
  assert.equal(r.closed, true, 'new connection closed');
  ctx.sim.clearFault(f.id);
  f = ctx.sim.injectFault({ target: 'device', type: 'commLoss' });
  await sleep(150);
  assert.equal(c.closed, true, 'existing session dropped');
  ctx.sim.clearFault(f.id);
  f = ctx.sim.injectFault({ target: 'device', type: 'powerOff' });
  await sleep(150);
  await assert.rejects(new RawClient(ctx.port).connect(), 'port closed');
  ctx.sim.clearFault(f.id);
  await sleep(200);
  const back = await new RawClient(ctx.port).connect(); await back.register();
  assert.equal((await back.rr(identityGaa())).cip[2], 0);
  back.close();
  c = await new RawClient(ctx.port).connect(); await c.register();
});

test('clients and the protocol log are visible through the control API', async () => {
  await c.open({ size: 504, serial: 99 });
  const cl = await ctx.api('GET', '/api/clients');
  assert.ok(cl.json.some(x => x.protocol === 'EtherNet/IP' && /0x/.test(x.info.session) && /:504/.test(x.info.connections)));
  const log = await ctx.api('GET', '/api/log');
  assert.ok(log.json.some(e => /Forward Open ok/.test(e.summary)));
  assert.ok(log.json.some(e => /Read_Tag/.test(e.summary)));
});

const msp = reqs => {
  const head = Buffer.alloc(2 + reqs.length * 2); head.writeUInt16LE(reqs.length, 0);
  let o = head.length;
  reqs.forEach((r, k) => { head.writeUInt16LE(o, 2 + k * 2); o += r.length; });
  return request(0x0A, MR, Buffer.concat([head, ...reqs]));
};

test('Multiple Service Packet: one inside another is refused (0x08); replies past the reply size → 0x11', async () => {
  await c.open({ large: true, size: 4000, serial: 201 });
  const heartbeat = request(0x4C, sym('Heartbeat'), u16(1));
  const nested = (await c.unit(msp([msp([heartbeat]), heartbeat]))).cip;
  assert.equal(nested[2], 0x1E, 'embedded error');
  const at = k => nested.subarray(4 + nested.readUInt16LE(4 + 2 + k * 2));
  assert.deepEqual([at(0)[0], at(0)[2]], [0x8A, 0x08]);
  assert.deepEqual([at(1)[0], at(1)[2]], [0xCC, 0]);
  const big = (await c.unit(msp(Array(200).fill(request(0x4C, sym('AI_Eng'), u16(4)))))).cip;
  assert.deepEqual([big[0], big[2]], [0x8A, 0x11]);
});

test('attribute lists: fewer ids than counted → 0x13; a clock value no date can hold → 0x09, not stored', async () => {
  const st = async (svc, path, data) => (await c.unit(request(svc, Buffer.from(path), data))).cip;
  assert.equal((await st(0x55, [0x20, 0x6B, 0x25, 0, 0, 0], Buffer.concat([u16(5), u16(1)])))[2], 0x13);
  assert.equal((await st(0x03, [0x20, 0x8B, 0x24, 1], Buffer.concat([u16(5), u16(6)])))[2], 0x13);
  assert.equal((await st(0x04, [0x20, 0x8B, 0x24, 1], u16(1)))[2], 0x13);
  const bad = await st(0x04, [0x20, 0x8B, 0x24, 1], Buffer.concat([u16(1), u16(6), Buffer.alloc(8, 0xFF)]));
  assert.equal(bad[2], 0x0A);
  assert.deepEqual([bad.readUInt16LE(4), bad.readUInt16LE(6), bad.readUInt16LE(8)], [1, 6, 0x09]);
  const clk = await st(0x03, [0x20, 0x8B, 0x24, 1], Buffer.concat([u16(2), u16(5), u16(6)]));
  assert.equal(clk[2], 0);
  assert.equal(clk.readInt32LE(10), new Date().getUTCFullYear());
});

test('a value the core refuses (NaN in a REAL) → 0x03, the tag keeps its value', async () => {
  const before = ctx.sim.get('Line_SpeedSP').value;
  const nan = Buffer.alloc(4); nan.writeFloatLE(NaN);
  const w = (await c.unit(request(0x4D, sym('Line', 'SpeedSP'), Buffer.concat([u16(0xCA), u16(1), nan])))).cip;
  assert.deepEqual([w[0], w[2]], [0xCD, 0x03]);
  assert.equal(ctx.sim.get('Line_SpeedSP').value, before);
  assert.equal((await c.unit(request(0x4C, sym('Line', 'SpeedSP'), u16(1)))).cip.readFloatLE(6), Math.fround(before));
});

test('a download moves the change counters when it happens, not at the next request', () => {
  const n = ctx.server.ctl.changeCounters.edits;
  ctx.sim.write('SIM_Download', true, 'ui'); ctx.sim.write('SIM_Download', false, 'ui');
  assert.equal(ctx.server.ctl.changeCounters.edits, (n + 1) & 0xFFFF);
});

test('a port taken while the power is off is tried again until it is free', async () => {
  const x = await start({ udp: false });
  const taken = net.createServer();
  try {
    const f = x.sim.injectFault({ target: 'device', type: 'powerOff' });
    await sleep(200);
    await new Promise((r, j) => taken.once('error', j).listen(x.port, '127.0.0.1', r));
    x.sim.clearFault(f.id);
    await sleep(300);
    assert.ok(x.sim.log.since(0).some(e => e.dir === 'error' && /trying again/.test(e.summary)));
    await new Promise(r => taken.close(r));
    await sleep(2500);
    const r = await new RawClient(x.port).connect(); await r.register();
    assert.equal((await r.rr(identityGaa())).cip[2], 0);
    r.close();
  } finally { taken.close(); await x.stop(); }
});

test('a major fault stops the logic again after a config was loaded during an earlier one', async () => {
  const x = await start({ udp: false });
  try {
    x.sim.raiseAlarm('MAJOR_FAULT_T04_C20');
    assert.equal(x.sim.isRunning(), false);
    x.sim.load(structuredClone(x.sim.cfg));
    assert.equal(x.sim.isRunning(), true);
    x.sim.raiseAlarm('MAJOR_FAULT_T04_C20');
    assert.equal(x.sim.isRunning(), false);
  } finally { await x.stop(); }
});

/* ── what Ignition's Logix driver sends ── */

test('Identity Get_Attribute_List: one attribute, several, known and unknown, a short list', async () => {
  const path = Buffer.from([0x20, 0x01, 0x24, 0x01]);
  const get = async (...ids) => (await c.rr(request(0x03, path, Buffer.concat([u16(ids.length), ...ids.map(u16)])))).cip;
  assert.equal((await get(4)).toString('hex'), '83000000' + '0100' + '04000000' + '210b', 'revision 33.11');
  assert.equal((await get(1, 3)).toString('hex'), '83000000' + '0200' + '010000000100' + '03000000a600');
  assert.equal((await get(4, 99, 1)).toString('hex'), '83000a00' + '0300' + '04000000210b' + '63001400' + '010000000100', 'an unknown attribute does not stop the others');
  for (let a = 1; a <= 7; a++) {
    const one = (await c.rr(request(0x0E, Buffer.concat([path, Buffer.from([0x30, a])])))).cip;
    assert.deepEqual((await get(a)).subarray(10), one.subarray(4), `attribute ${a} as Get_Attribute_Single gives it`);
  }
  assert.equal((await c.rr(request(0x03, path, u16(2)))).cip[2], 0x13);
  assert.equal((await c.rr(request(0x03, Buffer.from([0x20, 0x01, 0x24, 0x02]), Buffer.concat([u16(1), u16(4)])))).cip[2], 0x05);
});

test('members by number: every member of every structure reads as it does by name', async () => {
  const img = ctx.server.ctl.image;
  const read = async (p, n = 1) => (await c.rr(request(0x4C, p, u16(n)))).cip;
  /* the logic runs between two reads, so the type and length are compared here and values below */
  const shape = r => [r[2], r.length, r.subarray(4, 6).toString('hex')];
  let seen = 0;
  const walk = async (base, names, numbers, udt) => {
    for (const [k, m] of udt.members.entries()) {
      const byName = await read(sym(...names, m.name)), byNumber = await read(Buffer.concat([inst(base), sym(...numbers, k)]));
      assert.equal(byName[2], 0, `${names.join('.')}.${m.name} by name`);
      assert.deepEqual(shape(byNumber), shape(byName), `${names.join('.')}.${m.name} is member ${k}`);
      seen++;
      if (m.type.kind === 'struct') { await walk(base, [...names, m.name], [...numbers, k], m.type.udt); }
    }
  };
  for (const name of ['Line', 'Recipe']) { await walk(img.base(null, name), [name], [], img.base(null, name).type.udt); }
  for (const name of ['Motor', 'Conveyor']) { const b = img.base(null, name); for (const x of [0, b.dims - 1]) { await walk(b, [name, x], [x], b.type.udt); } }
  assert.ok(seen > 60, `${seen} members`);
});

test('members by number: values of plain, BOOL, STRING and array members, single, fragmented and packed', async () => {
  const img = ctx.server.ctl.image, Line = img.base(null, 'Line'), Motor = img.base(null, 'Motor');
  const at = (b, ...n) => Buffer.concat([inst(b), sym(...n)]);
  const no = (b, name) => b.type.udt.members.findIndex(m => m.name === name);
  const read = async (p, n = 1) => (await c.rr(request(0x4C, p, u16(n)))).cip;
  await ctx.api('PUT', '/api/tags/M0_Run', { generator: { type: 'manual', value: true } });
  assert.equal(no(Motor, 'Run'), 1, 'after the hidden host byte');
  for (const on of [true, false]) {
    ctx.sim.write('M0_Run', on, 'ui');
    const want = 'cc000000c100' + (on ? 'ff' : '00');
    assert.equal((await read(at(Motor, 0, 1))).toString('hex'), want, 'Motor[0].Run by number');
    assert.equal((await read(sym('Motor', 0, 'Run'))).toString('hex'), want, 'Motor[0].Run by name');
  }
  ctx.sim.write('M3_Name', 'Capper 3', 'ui');
  const str = await read(at(Motor, 3, no(Motor, 'Name')));
  assert.equal(str.toString('latin1', 12, 12 + str.readInt32LE(8)), 'Capper 3');
  assert.equal((await read(at(Motor, 3, no(Motor, 'Name'), 0))).readInt32LE(6), 8, 'LEN of the nested STRING');
  assert.equal((await read(at(Motor, 3, no(Motor, 'Name'), 1, 7)))[6], '3'.charCodeAt(0), 'DATA[7] of the nested STRING');

  /* an array inside a structure: whole, one element, through writes */
  const spare = no(Line, 'Spare');
  const w = request(0x4D, at(Line, spare, 2), Buffer.concat([u16(0xC4), u16(2), u32(77), u32(88)]));
  assert.equal((await c.rr(w)).cip[2], 0);
  assert.equal((await read(sym('Line', 'Spare', 2), 2)).toString('hex'), 'cc000000c4004d00000058000000');
  assert.equal((await read(at(Line, spare), 4)).length, 4 + 2 + 16);
  const frag = (await c.rr(request(0x52, at(Line, spare), Buffer.concat([u16(4), u32(8)])))).cip;
  assert.equal(frag.toString('hex'), 'd2000000c4004d00000058000000', 'from byte 8');
  const bit = request(0x4D, at(Motor, 5, 3), Buffer.concat([u16(0xC1), u16(1), Buffer.from([1])]));
  assert.equal((await c.rr(bit)).cip[2], 0, 'Motor[5].Ready');
  assert.equal((await read(sym('Motor', 5, 'Ready')))[6], 0xFF);

  /* packed as Ignition packs them */
  const reqs = [request(0x4C, at(Motor, 5, 3), u16(1)), request(0x4C, at(Line, spare, 3), u16(1)), request(0x4C, at(Motor, 0, 99), u16(1))];
  const offs = []; let o = 2 + reqs.length * 2;
  for (const r of reqs) { offs.push(u16(o)); o += r.length; }
  const m = (await c.rr(request(0x0A, MR, Buffer.concat([u16(reqs.length), ...offs, ...reqs])))).cip;
  const part = k => m.subarray(4 + m.readUInt16LE(6 + k * 2), k + 1 < reqs.length ? 4 + m.readUInt16LE(8 + k * 2) : undefined).toString('hex');
  assert.equal(m[2], 0x1E, 'one of them failed');
  assert.deepEqual([part(0), part(1), part(2)], ['cc000000c100ff', 'cc000000c40058000000', 'cc000500']);
});

test('numbers that lead nowhere are refused', async () => {
  const img = ctx.server.ctl.image;
  const st = async p => { const r = (await c.rr(request(0x4C, p, u16(1)))).cip; return r[3] ? [r[2], r.readUInt16LE(4)] : [r[2]]; };
  const at = (name, ...n) => Buffer.concat([inst(img.base(null, name)), sym(...n)]);
  const members = img.base(null, 'Line').type.udt.members.length;
  assert.deepEqual(await st(at('Line', members)), [0x05], 'one past the last member');
  assert.deepEqual(await st(at('Line', 300)), [0x05], 'a 16-bit member number');
  assert.deepEqual(await st(at('Line', 0, 0)), [0x05], 'a number after a simple member');
  assert.deepEqual(await st(at('Motor', 8)), [0xFF, 0x2105], 'an index past the end');
  assert.deepEqual(await st(at('Motor', 0, 1, 0)), [0x05], 'a number after a BOOL member');
  assert.deepEqual(await st(at('Shift', 0)), [0x05], 'a number after a simple tag');
  assert.deepEqual(await st(at('AI_Eng', 1, 0)), [0x05], 'a second index');
  assert.deepEqual(await st(sym('Line', 0)), [0x05], 'a member number after a name');
  assert.deepEqual(await st(sym('Motor', 0, 1)), [0x05], 'a member number after a name and an index');
});
