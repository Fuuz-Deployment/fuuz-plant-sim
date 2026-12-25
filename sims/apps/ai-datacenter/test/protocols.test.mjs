/* End to end over the wire: Modbus TCP (modbus-serial as the independent client) and the HTTP faces. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import ModbusRTU from 'modbus-serial';
import { main } from '../src/main.ts';
import { BLOCKS, allPoints } from '../src/points.ts';
import { parse, evaluate, PromQLError } from '../src/server/promql.ts';
import { hostlist } from '../src/server/http.ts';
import { keepAliveMs, bytesTaken } from '../../../core/test/sockets.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aidc-'));
let ctx, P, base;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const api = (m, p, b) => fetch(base + p, { method: m, headers: { 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }).then(r => r.json());
const point = id => allPoints().find(p => p.id === id);
async function mb(unit = 1) { const c = new ModbusRTU(); await c.connectTCP('127.0.0.1', { port: ctx.server.port }); c.setID(unit); c.setTimeout(800); return c; }
const s16 = w => (w > 32767 ? w - 65536 : w);

before(async () => {
  ctx = await main({ env: { STATE_FILE: path.join(tmp, 'c.json'), UI_PORT: '0', UI_HOST: '127.0.0.1' }, handleSignals: false, ports: { modbus: 0, dcgm: 0, prom: 0, redfish: 0, slurm: 0 } });
  ctx.sim.setDevice({ timeFactor: 10 });
  P = ctx.web.ports;
  base = `http://127.0.0.1:${ctx.port}`;
  await sleep(2500);
});
after(async () => { await ctx.close(); await ctx.shutdown(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('Modbus unit 1: the consolidated map decodes to the tag values', async () => {
  const c = await mb(1);
  try {
    const site = (await c.readInputRegisters(0, 23)).data;
    const pue = site[point('SITE_PUE').address] / 1000;
    assert.ok(pue > 1.05 && pue < 1.4, 'PUE ' + pue);
    assert.equal(site[point('SITE_GpusTotal').address], 288);
    const e = point('SITE_ItEnergy').address;
    const kwh = site[e] * 65536 + site[e + 1];
    assert.ok(Math.abs(kwh - ctx.sim.get('SITE_ItEnergy').value) <= 2, 'uint32 high word first');
    const cdu = (await c.readInputRegisters(100, 24)).data;
    assert.ok(Math.abs(s16(cdu[1]) / 10 - ctx.sim.get('CDUA_SupplyTemp').value) < 0.3, 'CDU-A supply temperature');
    const racks = (await c.readInputRegisters(500, 80)).data;
    assert.ok(racks[3] / 10 > 80 && racks[23] / 10 > 80, 'R01 / R02 kW');
    const sp = (await c.readHoldingRegisters(1000, 9)).data;
    assert.deepEqual([s16(sp[0]) / 10, sp[2] / 10, sp[5]], [30, 120, 1200], 'setpoints');
  } finally { c.close(() => {}); }
});

test('Modbus per-asset unit ids: each block rebased to 0, same values as unit 1', async () => {
  const c1 = await mb(1), c11 = await mb(12);
  try {
    const a = (await c1.readInputRegisters(200, 5)).data, b = (await c11.readInputRegisters(0, 5)).data;
    assert.equal(b[0], a[0]); assert.ok(Math.abs(b[1] - a[1]) <= 2);
    const unitOf = Object.fromEntries(BLOCKS.map(x => [x.key, x.unit]));
    assert.equal(unitOf.rack4, 34);
  } finally { c1.close(() => {}); c11.close(() => {}); }
});

test('Modbus writes: FC6 setpoint, range check (exception 03), read-only (exception 02), FC1 (exception 01)', async () => {
  const c = await mb(1);
  try {
    await c.writeRegister(1005, 900);
    assert.equal(ctx.sim.get('SP_GpuPowerCapW').value, 900);
    await assert.rejects(c.writeRegister(1005, 100), e => e.modbusCode === 3);
    await assert.rejects(c.writeRegister(1, 5), e => e.modbusCode === 2);
    await assert.rejects(c.readCoils(0, 1), e => e.modbusCode === 1);
    await c.writeRegisters(1000, [315]);
    assert.equal(ctx.sim.get('SP_CduASupplySP').value, 31.5);
    await c.writeRegisters(1000, [300]); await c.writeRegister(1005, 1200);
    /* CDU-A and CDU-B supply setpoints: the second is out of range, so neither is written */
    await assert.rejects(c.writeRegisters(1000, [310, 9990]), e => e.modbusCode === 3);
    assert.equal(ctx.sim.get('SP_CduASupplySP').value, 30, 'a refused request writes nothing');
  } finally { c.close(() => {}); }
});

test('Modbus: a unit id with nothing behind it gets no reply; bad quality reads 0x8000', async () => {
  const c = await mb(99);
  try { await assert.rejects(c.readInputRegisters(0, 2), e => /timed out/i.test(e.message) || e.errno === 'ETIMEDOUT'); } finally { c.close(() => {}); }
  const f = await api('POST', '/api/faults', { target: 'CDUA_SupplyTemp', type: 'quality', params: { quality: 'bad' } });
  await sleep(1300);
  const c1 = await mb(1);
  try { assert.equal((await c1.readInputRegisters(101, 1)).data[0], 0x8000); } finally { c1.close(() => {}); }
  await api('DELETE', '/api/faults/' + f.id);
});

test('dcgm-exporter: Prometheus text with HELP / TYPE and dcgm labels, per node', async () => {
  const all = await fetch(`http://127.0.0.1:${P.dcgm}/metrics`).then(r => r.text());
  assert.match(all, /^# HELP DCGM_FI_DEV_SM_CLOCK SM clock frequency \(in MHz\)\.\n# TYPE DCGM_FI_DEV_SM_CLOCK gauge\n/);
  const temps = all.split('\n').filter(l => l.startsWith('DCGM_FI_DEV_GPU_TEMP{'));
  assert.equal(temps.length, 288);
  assert.match(temps[0], /^DCGM_FI_DEV_GPU_TEMP\{gpu="0",UUID="GPU-[0-9a-f-]{36}",pci_bus_id="[0-9A-F:.]+",device="nvidia0",modelName="NVIDIA GB200",Hostname="r01-ct01",DCGM_FI_DRIVER_VERSION="[\d.]+"\} \d+$/);
  const one = await fetch(`http://127.0.0.1:${P.dcgm}/node/r04-ct18/metrics`).then(r => r.text());
  assert.equal(one.split('\n').filter(l => l.startsWith('DCGM_FI_DEV_POWER_USAGE{')).length, 4);
  assert.equal((await fetch(`http://127.0.0.1:${P.dcgm}/node/nope/metrics`)).status, 404);
});

test('Prometheus API: selectors, regex on __name__, aggregation, topk, errors', async () => {
  const q = async s => fetch(`http://127.0.0.1:${P.prom}/api/v1/query?query=${encodeURIComponent(s)}`).then(async r => ({ status: r.status, j: await r.json() }));
  let r = await q('DCGM_FI_DEV_GPU_TEMP{rack="r02"}');
  assert.equal(r.j.status, 'success'); assert.equal(r.j.data.resultType, 'vector'); assert.equal(r.j.data.result.length, 72);
  assert.equal(r.j.data.result[0].metric.job, 'dcgm-exporter');
  assert.equal(typeof r.j.data.result[0].value[1], 'string');
  r = await q('{__name__=~"DCGM_FI_DEV_GPU_TEMP|DCGM_FI_DEV_GPU_UTIL", Hostname="r01-ct01"}');
  assert.equal(r.j.data.result.length, 8);
  r = await q('avg by (rack) (DCGM_FI_DEV_GPU_UTIL)');
  assert.deepEqual(r.j.data.result.map(x => x.metric.rack).sort(), ['r01', 'r02', 'r03', 'r04']);
  assert.equal(r.j.data.result[0].metric.__name__, undefined, 'aggregation drops the name');
  r = await q('topk(3, DCGM_FI_DEV_GPU_TEMP)');
  assert.equal(r.j.data.result.length, 3);
  r = await q('slurm_gpus_total');
  assert.equal(r.j.data.result[0].value[1], '288');
  r = await q('rate(DCGM_FI_DEV_TOTAL_ENERGY_CONSUMPTION[5m])');
  assert.equal(r.status, 400); assert.equal(r.j.errorType, 'bad_data');
  const t0 = Date.now();
  r = await q('{__name__=~"(([A-Z_]+)+)+x"}');
  assert.deepEqual([r.status, r.j.errorType], [503, 'timeout'], 'a catastrophic regex is cut off');
  assert.ok(Date.now() - t0 < 2000);
  r = await q('sum by (constructor) (slurm_gpus_total)');
  assert.deepEqual(r.j.data.result[0].metric, {}, 'a label nobody has');
  const at = async t => fetch(`http://127.0.0.1:${P.prom}/api/v1/query?query=slurm_gpus_total&time=${t}`).then(async x => ({ status: x.status, j: await x.json() }));
  assert.equal((await at('2026-01-15T08:00:00Z')).j.data.result[0].value[0], 1768464000);
  assert.equal((await at('soon')).status, 400);
  r = await fetch(`http://127.0.0.1:${P.prom}/api/v1/query`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'query=up%7Bjob%3D%22slurm%22%7D' }).then(x => x.json());
  assert.equal(r.data.result.length, 1);
  const root = await fetch(`http://127.0.0.1:${P.prom}/`, { redirect: 'manual' });
  assert.equal(root.status, 302, 'the web UI redirect a status probe sees');
  assert.equal((await fetch(`http://127.0.0.1:${P.prom}/`)).status, 200);
});

test('PromQL subset parser', () => {
  const series = [{ labels: { __name__: 'a', x: '1', y: 'p' }, value: 2 }, { labels: { __name__: 'a', x: '2', y: 'p' }, value: 4 }, { labels: { __name__: 'b', x: '1' }, value: 9 }];
  assert.deepEqual(evaluate(parse('sum(a)'), series).map(r => r.value), [6]);
  assert.deepEqual(evaluate(parse('max without (x) (a)'), series)[0], { metric: { y: 'p' }, value: 4 });
  assert.equal(evaluate(parse('a{x!="1"}'), series).length, 1);
  assert.equal(evaluate(parse('count({x="1"})'), series)[0].value, 2);
  assert.throws(() => parse('{x=~".*"}'), PromQLError);
  assert.throws(() => parse('a + b'), PromQLError);
});

test('Redfish: service root, tray system and thermal, CDU per Redfish for liquid cooling', async () => {
  const g = p => fetch(`http://127.0.0.1:${P.redfish}${p}`).then(async r => ({ status: r.status, j: await r.json() }));
  let r = await g('/redfish/v1');
  assert.equal(r.j['@odata.type'].split('.')[0], '#ServiceRoot');
  r = await g('/redfish/v1/Chassis');
  assert.equal(r.j['Members@odata.count'], 4 + 72);
  r = await g('/redfish/v1/Chassis/r01-ct03/Thermal');
  assert.equal(r.j.Temperatures.filter(t => t.PhysicalContext === 'GPU').length, 4);
  r = await g('/redfish/v1/Systems/r01-ct03/Processors/GPU_1');
  assert.equal(r.j.ProcessorType, 'GPU');
  r = await g('/redfish/v1/ThermalEquipment/CDUs/1/SecondaryCoolantConnectors/1');
  assert.ok(r.j.FlowLitersPerMinute.Reading > 100);
  r = await g('/redfish/v1/ThermalEquipment/CDUs/2/Pumps/2');
  assert.equal(r.j.Status.State, 'StandbySpare');
  r = await g('/redfish/v1/Chassis/nope');
  assert.equal(r.status, 404); assert.match(r.j.error.code, /ResourceNotFound/);
});

test('slurmrestd: jobs and nodes; the token setting', async () => {
  const g = (p, h = {}) => fetch(`http://127.0.0.1:${P.slurm}${p}`, { headers: h });
  const jobs = await (await g('/slurm/v0.0.41/jobs')).json();
  const train = jobs.jobs.find(j => j.name === 'llm-405b-pretrain');
  assert.equal(train.nodes, 'r01-ct[01-18],r02-ct[01-18],r03-ct[01-18]');
  assert.match(train.tres_alloc_str, /gres\/gpu=216/);
  const nodes = await (await g('/slurm/v0.0.41/nodes')).json();
  assert.equal(nodes.nodes.length, 72);
  ctx.sim.setSettings({ slurmRequireToken: true });
  assert.equal((await g('/slurm/v0.0.41/jobs')).status, 401);
  assert.equal((await g('/slurm/v0.0.41/jobs', { 'X-SLURM-USER-NAME': 'fuuz', 'X-SLURM-USER-TOKEN': 'x' })).status, 200);
  ctx.sim.setSettings({ slurmRequireToken: false });
  assert.equal(hostlist(['r04-ct13', 'r04-ct14', 'r04-ct16']), 'r04-ct[13-14,16]');
});

test('device faults reach every face: protocol error → 503, power off closes the ports', async () => {
  let f = await api('POST', '/api/faults', { target: 'device', type: 'protocolError', params: { rate: 1 } });
  assert.equal((await fetch(`http://127.0.0.1:${P.prom}/-/healthy`)).status, 503);
  await api('DELETE', '/api/faults/' + f.id);
  f = await api('POST', '/api/faults', { target: 'device', type: 'powerOff' });
  await sleep(200);
  const refused = port => new Promise(r => { const s = net.connect(port, '127.0.0.1'); s.on('connect', () => { s.destroy(); r(false); }); s.on('error', () => r(true)); });
  for (const p of [ctx.server.port, P.dcgm, P.prom, P.redfish, P.slurm]) { assert.equal(await refused(p), true, 'port ' + p + ' closed'); }
  await api('DELETE', '/api/faults/' + f.id);
  await sleep(300);
  assert.equal((await fetch(`http://127.0.0.1:${P.prom}/-/ready`)).status, 200);
});

for (const face of ['modbus', 'prom']) {
  test(`${face}: a port taken while the power is off is tried again until it is free`, async () => {
    const taken = net.createServer(), port = face === 'modbus' ? ctx.server.port : P.prom;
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
}

test('a port taken at the first start stops the program', async () => {
  const taken = net.createServer();
  await new Promise(r => taken.listen(0, '0.0.0.0', r));
  const env = { ...process.env, STATE_FILE: path.join(tmp, 'first.json'), UI_PORT: '0', UI_HOST: '127.0.0.1', PROTOCOL_PORT: '0', DCGM_PORT: '0', PROM_PORT: String(taken.address().port), REDFISH_PORT: '0', SLURM_PORT: '0' };
  const p = spawn(process.execPath, [fileURLToPath(new URL('../src/main.ts', import.meta.url))], { env });
  let err = '';
  p.stderr.on('data', d => { err += d; });
  const timer = setTimeout(() => p.kill(), 15000);
  const code = await new Promise(r => p.on('close', r));
  clearTimeout(timer); taken.close();
  assert.equal(code, 1, err);
  assert.match(err, /EADDRINUSE/);
});

test('Modbus: accepted sockets have keep-alive; a flood of requests is not read ahead of the answers', async () => {
  assert.equal(await keepAliveMs(ctx.server.port), 30000);
  const f = ctx.sim.injectFault({ target: 'device', type: 'latency', params: { ms: 500, jitterMs: 0 } });
  try { const n = await bytesTaken(ctx.server.port, Buffer.from([0, 1, 0, 0, 0, 6, 1, 3, 0, 0, 0, 1])); assert.ok(n < 1e6, `${n} of 4000000 bytes read`); } finally { ctx.sim.clearFault(f.id); }
});

test('HTTP: a body cut off by the client is no unhandled error; one over 1 MB is refused', async () => {
  const errors = [], note = e => errors.push(String(e));
  process.on('unhandledRejection', note);
  try {
    await new Promise(r => { const s = net.connect(P.prom, '127.0.0.1', () => { s.write('POST /api/v1/query HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\nquery='); setTimeout(() => { s.destroy(); r(); }, 200); }); });
    await sleep(300);
    assert.deepEqual(errors, []);
    const big = await fetch(`http://127.0.0.1:${P.prom}/api/v1/query`, { method: 'POST', body: 'query=' + 'x'.repeat(1.5e6) });
    assert.equal(big.status, 413);
  } finally { process.off('unhandledRejection', note); }
});
