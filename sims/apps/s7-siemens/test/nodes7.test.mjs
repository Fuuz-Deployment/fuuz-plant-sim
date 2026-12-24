/* nodeS7 (plcpeople, pure JS, independent of our code) against the 1516 and 1215C personas. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { start, wait } from './lib.mjs';

const NodeS7 = createRequire(import.meta.url)('nodes7');
let p1500, p1200;

before(async () => { p1500 = await start('siemens-1516-3pn'); p1200 = await start('siemens-1215c'); });
after(async () => { await p1500.stop(); await p1200.stop(); });

function client(port, slot = 1) {
  const conn = new NodeS7({ silent: true });
  return new Promise((resolve, reject) => {
    conn.initiateConnection({ port, host: '127.0.0.1', rack: 0, slot, timeout: 3000 }, err => {
      if (err) { reject(new Error('connect: ' + JSON.stringify(err))); return; }
      resolve({
        conn,
        read: async items => {
          conn.removeItems(); conn.setTranslationCB(t => t); conn.addItems(items);
          return new Promise((res, rej) => conn.readAllItems((bad, vals) => (bad ? rej(new Error('bad quality: ' + JSON.stringify(vals))) : res(vals))));
        },
        write: (items, values) => new Promise((res, rej) => conn.writeItems(items, values, bad => (bad ? rej(new Error('write failed')) : res()))),
        close: () => new Promise(r => conn.dropConnection(() => r()))
      });
    });
  });
}

const addr = (p, id) => p.sim.tag(id).address;

test('1516: PDU 960 and AmQ 8 negotiated with nodeS7 (960 / 8 requested)', async () => {
  const c = await client(p1500.port);
  assert.equal(c.conn.maxPDU, 960);
  assert.equal(c.conn.maxParallel, 8);
  await c.close();
});

test('1215C: PDU capped at 240, AmQ 3', async () => {
  const c = await client(p1200.port);
  assert.equal(c.conn.maxPDU, 240);
  assert.equal(c.conn.maxParallel, 3);
  await c.close();
});

test('1516: every type reads back what the simulator holds, many items per request', async () => {
  const s = p1500.sim;
  const rec = addr(p1500, 'RawInputs');
  const items = {
    run: 'DB1,X0.0', state: 'DB1,INT2', sp: 'DB1,REAL4', good: 'DB1,DINT12', product: `DB1,S${addr(p1500, 'ProductCode').offset}.20`,
    shift: `DB1,DTLZ${addr(p1500, 'ShiftStart').offset}`, energy: `DB1,LREAL${addr(p1500, 'EnergyTotal').offset}`,
    recipeName: `DB30,S${addr(p1500, 'RecipeName').offset}.24`, mix: `DB30,DINT${addr(p1500, 'MixTime').offset}`,
    raw: `DB20,INT${rec.offset}.8`, heartbeat: 'MW10', clock: 'M0.5', estop: 'I0.0', green: 'Q0.1', tankRaw: 'IW64', words: `DB40,WORD${addr(p1500, 'AlarmWords').offset}.4`
  };
  const c = await client(p1500.port);
  const v = await c.read(Object.values(items));
  const g = k => v[items[k]];
  assert.equal(g('run'), s.get('Running').value);
  assert.equal(g('state'), s.get('State').value);
  assert.equal(g('sp'), 120);
  assert.ok(Math.abs(g('good') - s.get('GoodCount').value) <= 4);
  assert.equal(g('product'), s.get('ProductCode').value);
  assert.equal(new Date(g('shift')).getTime(), s.get('ShiftStart').value);
  assert.ok(Math.abs(g('energy') - s.get('EnergyTotal').value) < 0.1);
  assert.equal(g('recipeName'), 'TOMATO-SAUCE-500G');
  assert.equal(g('mix'), 90000);
  assert.equal(g('raw').length, 8);
  assert.ok(g('raw').every(x => x >= 0 && x <= 27648));
  assert.equal(typeof g('clock'), 'boolean');
  assert.equal(g('estop'), true);
  assert.equal(g('green'), s.get('BeaconGreen').value);
  assert.ok(Math.abs(g('tankRaw') - Math.round(s.get('TankLevel').value * 276.48)) < 300);
  assert.deepEqual(g('words'), [0, 0, 0, 0]);
  await c.close();
});

test('1516: writes land in the simulator (REAL, INT, DINT, STRING, BOOL); read-only refused', async () => {
  const s = p1500.sim;
  const c = await client(p1500.port);
  const a = id => addr(p1500, id);
  await c.write([`DB30,REAL${a('FillTarget').offset}`, `DB30,INT${a('RecipeNo').offset}`, `DB30,DINT${a('MixTime').offset}`, `DB30,S${a('RecipeName').offset}.24`, `DB30,X${a('RecipeActive').offset}.${a('RecipeActive').bit}`],
    [512.5, 7, 45000, 'CHILI-1KG', false]);
  await wait(50);
  assert.equal(s.get('FillTarget').value, 512.5);
  assert.equal(s.get('RecipeNo').value, 7);
  assert.equal(s.get('MixTime').value, 45000);
  assert.equal(s.get('RecipeName').value, 'CHILI-1KG');
  assert.equal(s.get('RecipeActive').value, false);
  /* Speed is read-only: the item fails, the value stays the simulator's */
  await assert.rejects(c.write([`DB1,REAL${a('Speed').offset}`], [999]));
  assert.notEqual(s.get('Speed').value, 999);
  await c.close();
});

test('1516: HMI command bit: Cmd_Stop stops the line, Cmd_Start restarts it, the PLC resets the bits', async () => {
  const s = p1500.sim;
  const c = await client(p1500.port);
  await c.write(['DB1,X0.6'], [true]);
  await wait(100);
  assert.equal(s.model.state, 'Stopped');
  assert.equal(s.get('Cmd_Stop').value, false, 'command bit reset by the PLC');
  assert.equal((await c.read(['DB1,X0.6']))['DB1,X0.6'], false);
  await c.write(['DB1,X0.5'], [true]);
  await wait(100);
  assert.equal(s.model.state, 'Running');
  await c.close();
});

test('1215C: the same program reads on the 1200 at PDU 240 (requests split by the client)', async () => {
  const c = await client(p1200.port);
  const big = `DB10,REAL2.30`;     /* 120 bytes from the motor DB in one item */
  const v = await c.read(['DB1,REAL4', 'DB1,DINT12', `DB1,S${addr(p1200, 'ProductCode').offset}.20`, big]);
  assert.equal(v['DB1,REAL4'], 120);
  assert.equal(v[big].length, 30);
  await c.close();
});

test('slot 2 on a 1516 is refused (COTP DR); slot 0 is accepted', async () => {
  await assert.rejects(client(p1500.port, 2));
  const c = await client(p1500.port, 0);
  assert.equal(c.conn.maxPDU, 960);
  await c.close();
});

test('E-stop stops the line and blocks Cmd_Start until it is cleared; a stopped CPU leaves the command bit', async () => {
  const s = p1500.sim;
  const cmd = async id => { s.write(id, true, 'client'); await wait(100); };
  s.setState('Running', true);
  s.raiseAlarm('ESTOP');
  assert.equal(s.model.state, 'Stopped');
  await cmd('Cmd_Start');
  assert.equal(s.model.state, 'Stopped');
  assert.ok(s.log.since(0).some(e => /Start refused/.test(e.summary)));
  s.clearAlarm('ESTOP');
  await cmd('Cmd_Start');
  assert.equal(s.model.state, 'Running');
  s.setDevice({ run: 'stop' });
  await cmd('Cmd_Stop');
  assert.equal(s.get('Cmd_Stop').value, true, 'no program runs to take it');
  assert.equal(s.model.state, 'Running');
  s.setDevice({ run: 'run' });
  s.write('Cmd_Stop', false, 'client');
});

test('an open guard stops the line and blocks Cmd_Start; Cmd_Reset never starts it through an interlock', async () => {
  const s = p1500.sim;
  const cmd = async id => { s.write(id, true, 'client'); await wait(100); };
  s.setState('Running', true);
  s.raiseAlarm('GUARD_OPEN');
  assert.equal(s.model.state, 'Stopped');
  await cmd('Cmd_Start');
  assert.equal(s.model.state, 'Stopped');
  for (const id of ['GUARD_OPEN', 'ESTOP']) {
    s.raiseAlarm(id);
    s.setState('Fault', true);
    await cmd('Cmd_Reset');
    assert.equal(s.model.state, 'Fault', id);
    s.clearAlarm(id);
  }
  await cmd('Cmd_Reset');
  assert.equal(s.model.state, 'Running', 'nothing locks it any more');
});

test('RunTime starts again at 0 when a TIME (int32 ms) is full', async () => {
  const s = p1500.sim;
  s.setState('Running', true);
  s.write('RunTime', 2 ** 31 - 100, 'model');
  const v = () => s.get('RunTime').value;
  for (let i = 0; i < 50 && v() > 2 ** 30; i++) { await wait(100); }   /* its next update */
  assert.ok(v() >= 0 && v() < 10000, String(v()));
});

test('the pack counters follow Speed: twice the speed counts twice, a stopped line or zero speed counts nothing', () => {
  const s = p1500.sim, line = p1500.line, get = s.get;
  const v = id => get.call(s, id).value;
  const count = (speed, sec) => {   /* `sec` simulated seconds at a fixed speed */
    s.get = function (id) { return id === 'Speed' ? { ...get.call(this, id), value: speed } : get.call(this, id); };
    try { const a = v('ItemsTotal'), g = v('GoodCount'), r = v('RejectCount'); line.lastT = s.simT - sec; line.count(); return [v('ItemsTotal') - a, v('GoodCount') - g, v('RejectCount') - r]; }
    finally { s.get = get; }
  };
  s.setState('Running', true);
  const [slow] = count(60, 1000), [fast, good, rejects] = count(120, 1000);
  assert.ok(Math.abs(slow - 1000) <= 1 && Math.abs(fast - 2000) <= 1, `${slow} ${fast}`);
  assert.ok(Math.abs(good - 1960) <= 1 && Math.abs(rejects - 40) <= 1, `${good} ${rejects}`);
  assert.deepEqual(count(0, 1000), [0, 0, 0]);
  s.setState('Stopped', true);
  assert.deepEqual(count(120, 1000), [0, 0, 0]);
  s.setState('Running', true);
});
