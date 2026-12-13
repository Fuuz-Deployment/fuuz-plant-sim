#!/usr/bin/env node
/* preview.mjs: dist/preview/<device>.html, each dashboard page fed with fake messages in that driver's shape,
 * for checking the layout and charts without Fuuz. Open the files in a browser. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEVICES } from './devices.mjs';
import { encode } from '../../.sims/ai-datacenter/src/server/modbus.mjs';
import { allPoints } from '../../.sims/ai-datacenter/src/points.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const rd = f => fs.readFileSync(path.join(HERE, f), 'utf8');
const out = path.join(HERE, 'dist', 'preview');
fs.mkdirSync(out, { recursive: true });

const DEMO = String(function demo(C) {
  var t0 = Date.now(), n = 0;
  function wave(p, a, o) { return o + a * Math.sin((Date.now() - t0) / 1000 / p); }
  var counters = {};
  function cnt(k, step) { counters[k] = (counters[k] || 1000) + step; return counters[k]; }
  function val(k) {
    var r = Math.random();
    switch (k) {
      case 'RCV_MilkTemp': return wave(20, 0.8, 3.6) + r * 0.1; case 'SILO1_Level': return wave(60, 25, 55); case 'COLD_RoomTemp': return wave(30, 0.5, 2.7);
      case 'CIP_ReturnConductivity': return wave(15, 20, 40); case 'CW_ActualWeight': return 1035 + (r - 0.5) * 8; case 'Filler_ProdProcessedCount': return cnt(k, 3);
      case 'MD_RejectCount': return r < 0.05 ? cnt(k, 1) : (counters[k] || 12); case 'Filler_StateCurrent': return r < 0.03 ? 5 : 6; case 'HTST_ForwardFlow': return r > 0.05;
      case 'HTST_Divert': return r < 0.05; case 'CIP_PhaseHold': return Math.round(wave(40, 30, 60));
      case 'MIX01_OEE': return wave(50, 6, 82); case 'FILL01_OEE': return wave(40, 5, 76); case 'MIX01_QtyGood': return cnt(k, 1); case 'FILL01_QtyGood': return cnt(k, 2);
      case 'MIX01_QtyScrap': return r < 0.1 ? cnt(k, 1) : (counters[k] || 20); case 'Info_DatabaseOnline': return true; case 'Info_JobOrderCount': return 16; case 'Info_MesTime': return new Date().toISOString();
      case 'Shift_Name': return 'Day'; case 'Job01_State': case 'MIX01_State': return 'Running'; case 'Job01_WorkCenter': return 'WC-MIX01';
      case 'Line_Speed': return 240 + (r - 0.5) * 4; case 'Line_SpeedSP': return 240; case 'Line_GoodCount': return cnt(k, 4); case 'Line_State': return 2; case 'Line_StateText': return 'Running';
      case 'Recipe_Name': return 'SKU-1042 12oz'; case 'AlarmCode': return 0; case 'HMI_Start': return false;
      case 'R_int': var c = cnt(k, 1); return [c, 7800 + Math.round(r * 500), c - 230, 230, 1, 0, 0, 0, 0, 100];
      case 'R_float': return [10240, 17865, 16384, 17913, 2048, 17858, 0, 17252, 0, 16256, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
      case 'GI': return [1, 0, 0, 0]; case 'ALM1': return [0, 0, 0, 0, 128, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
      case 'UO': return [1, 1, 1, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0].map(Boolean); case 'UI': return [1, 1, 1, 1, 0, 0, 0, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1].map(Boolean);
    }
    return r * 100;
  }
  function shape(k, v) {
    if (C.driver === 'opcuaClient') { return { value: v, nodeId: 'ns=1;s=' + k }; }
    if (C.driver === 'modbusTCP') { return { address: 0, length: v.length, values: v }; }
    return v;
  }
  var DEVS = ['press-01', 'press-02', 'agv-01', 'agv-02', 'oven-01', 'cnc-03', 'robot-07', 'conveyor-a', 'compressor-1', 'imm-04'], AREAS = ['stamping', 'logistics', 'paint', 'machining', 'assembly', 'molding'];
  function tick() {
    var keys = Object.keys(C.subs || {});
    if (C.streams && window.__AIDC__) {
      /* AI pod: the register blocks from a snapshot of the running simulator, wiggled, and the GPU snapshot */
      var A = window.__AIDC__;
      Object.keys(A.blocks).forEach(function (k) {
        var v = A.blocks[k].map(function (w) { return w > 100 && w < 32768 && Math.random() < 0.5 ? w + Math.round((Math.random() - 0.5) * 6) : w; });
        window.__DASH_DEBUG__.feed({ topic: 'mfgx.tenant.demo.deviceSubscription.modbus.modbusTCP.' + C.device + '.g.modbusValues.sims.' + C.device + '.' + k, value: { address: 0, length: v.length, values: v } }, 'bk', C.streams[0]);
      });
      if (Math.random() < 0.3) {
        var g = JSON.parse(JSON.stringify(A.gpu));
        g.gpus.temp = g.gpus.temp.map(function (t) { return t == null ? null : t + Math.round((Math.random() - 0.5) * 2); });
        window.__DASH_DEBUG__.feed({ body: g }, 'bk2', C.streams[1]);
      }
      return;
    }
    if (C.driver === 'modbusTCP' && window.__BLOCKS__) {
      /* a Modbus device with a live register snapshot (the building simulator): every block, as the gateway sends it */
      Object.keys(window.__BLOCKS__).forEach(function (k) {
        var v = window.__BLOCKS__[k];
        window.__DASH_DEBUG__.feed({ topic: 'mfgx.tenant.demo.deviceSubscription.modbus.modbusTCP.' + C.device + '.g.modbusValues.sims.' + C.device + '.' + k, value: { address: 0, length: v.length, values: v } });
      });
      return;
    }
    if (C.kind === 'mqtt') {
      for (var i = 0; i < 6; i++) {
        var d = DEVS[Math.floor(Math.random() * DEVS.length)], a = AREAS[DEVS.indexOf(d) % AREAS.length];
        var m = ['Status/State', 'Process/Temperature', 'Counters/Good', 'Process/Pressure', 'Energy/kW'][i % 5];
        window.__DASH_DEBUG__.feed({ topic: 'x.sims.simsMqttFactory.uns', value: { topic: 'acme/detroit/' + a + '/' + d + '/' + m, message: '', parsedValue: { value: +(Math.random() * 100).toFixed(2), quality: 'GOOD' } } });
        var ty = ['DDATA', 'DDATA', 'DDATA', 'NDATA', 'DBIRTH', 'STATE'][i];
        window.__DASH_DEBUG__.feed({ topic: 'x.sims.simsMqttFactory.sparkplug', value: { topic: 'spBv1.0/ACME-Detroit/' + ty + '/Molding-GW/' + d, message: 'CAE=' } });
      }
      return;
    }
    var derived = {}; Object.keys(C.derive || {}).forEach(function (s) { C.derive[s].forEach(function (d) { derived[d.key] = 1; }); });
    keys.forEach(function (k) { if (!derived[k] && Math.random() < 0.7) { window.__DASH_DEBUG__.feed({ topic: 'mfgx.tenant.demo.deviceSubscription.x.' + C.device + '.g.t.sims.' + C.device + '.' + k, value: shape(k, val(k)) }); } });
  }
  setInterval(tick, 700); tick();
});

/* AI pod: a live snapshot of the simulator (sims/apps/ai-datacenter on :7081 / :9491), when it runs */
let AIDC = null;
try {
  const tags = await fetch('http://localhost:7081/api/tags').then(r => r.json());
  const val = Object.fromEntries(tags.map(t => [t.id, t]));
  const blocks = {};
  const SUBS = { site: [0, 23], cduA: [100, 24], cduB: [200, 24], upsA: [300, 15], upsB: [400, 15], plant: [700, 13], racks: [500, 76], crahs: [600, 41], setpoints: [1000, 9] };
  for (const [k, [a0, n]] of Object.entries(SUBS)) {
    const w = new Array(n).fill(0);
    for (const p of allPoints()) { if (p.address >= a0 && p.address < a0 + n) { const t = val[p.id]; encode({ address: p }, t.value, t.quality).forEach((x, i) => { w[p.address - a0 + i] = x; }); } }
    blocks[k] = w;
  }
  const { build } = await import('../../apps/ai-datacenter/fuuz/build.mjs');
  const { default: jsonata } = await import('../../.sims/ai-datacenter/node_modules/jsonata/jsonata.js').catch(() => import('jsonata'));
  const f = build().flows[0];
  const body = await fetch('http://localhost:9491' + JSON.parse(f.nodes.find(n => n.id === 'get').data.requestTransform.path)).then(r => r.json());
  const gpu = await jsonata(f.nodes.find(n => n.id === 'shape').data.transform).evaluate({ response: { body } });
  AIDC = { blocks, gpu };
} catch (e) { console.log('AI pod preview without live data (' + e.message + ')'); }

/* the building simulator (sims/apps/bms-building on Modbus :5611), when it runs: one read per register block */
let BMS = null;
try {
  const { BMS_BLOCKS } = await import('../../tools/fuuz-wire-bms.mjs');
  const { default: ModbusRTU } = await import('modbus-serial');   /* not a dependency of sims/: npm i --no-save modbus-serial */
  const c = new ModbusRTU();
  await c.connectTCP('127.0.0.1', { port: 5611 });
  c.setTimeout(2000);
  BMS = {};
  for (const [k, type, a, n] of BMS_BLOCKS) {
    const r = type === 'Input Register' ? await c.readInputRegisters(a, n) : type === 'Holding Register' ? await c.readHoldingRegisters(a, n)
      : type === 'Discrete Input' ? await c.readDiscreteInputs(a, n) : await c.readCoils(a, n);
    BMS[k] = Array.isArray(r.data) ? r.data.slice(0, n) : r.data;
  }
  c.close(() => {});
} catch (e) { BMS = null; console.log('BMS preview without live data (' + e.message + ')'); }

for (const d of DEVICES) {
  const { package: _p, module: _m, screen: _s, route: _r, ...cfg } = d;
  const html = '<!doctype html><html><head><meta charset="utf-8"><title>' + d.title + '</title><style>' + rd('kit.css') + '</style></head><body><div class="wrap" id="root"></div>'
    + '<script>window.__THEME__=' + JSON.stringify(process.argv[2] || 'dark') + ';window.__DASH__=' + JSON.stringify(cfg) + ';' + (d.streams && AIDC ? 'window.__AIDC__=' + JSON.stringify(AIDC) + ';' : '') + (d.device === 'simsBmsModbus' && BMS ? 'window.__BLOCKS__=' + JSON.stringify(BMS) + ';' : '') + '</script>'
    + '<script>' + rd('kit.js') + '</script><script>' + rd('page.js') + '</script><script>(' + DEMO + ')(window.__DASH__);</script></body></html>';
  fs.writeFileSync(path.join(out, d.device + '.html'), html);
}
console.log('wrote', DEVICES.length, 'previews to', path.relative(process.cwd(), out));
