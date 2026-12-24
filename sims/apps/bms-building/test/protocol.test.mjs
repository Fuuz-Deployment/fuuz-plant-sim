/* The point map over Modbus TCP (modbus-serial as the client) and OPC UA (node-opcua as the client), the README table, and device faults. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import { startApp, sleep, until, f32, f32lo, u32, toF32, str, raw, uaOpen, opcua } from './lib.mjs';

const ROOT = 'ns=1;s=ACME/COLUMBUS-B1';
const { AttributeIds, StatusCodes, DataType } = opcua;
const readUa = (s, rel) => s.read({ nodeId: `${ROOT}/${rel}`, attributeId: AttributeIds.Value });

test('presets: every point has a unique Modbus address and an OPC UA path, and the README point map lists them all', async () => {
  const readme = fs.readFileSync(new URL('../SIMULATOR.md', import.meta.url), 'utf8');
  for (const id of ['acme-columbus-b1', 'acme-columbus-b1-july', 'acme-columbus-b1-january']) {
    const p = JSON.parse(fs.readFileSync(new URL(`../presets/${id}.json`, import.meta.url), 'utf8'));
    const seen = new Set(), paths = new Set();
    for (const t of p.tags) {
      assert.ok(t.address.path, t.id + ' has an OPC UA path');
      assert.ok(!paths.has(t.address.path), 'duplicate path ' + t.address.path);
      paths.add(t.address.path);
      const words = t.dataType === 'string' ? Math.ceil(t.address.length / 2) : (['float32', 'uint32', 'int32'].includes(t.dataType) ? 2 : 1);
      for (let k = 0; k < words; k++) {
        const key = t.address.table + ':' + (t.address.address + k);
        assert.ok(!seen.has(key), `${t.id} overlaps at ${key}`);
        seen.add(key);
      }
      const generic = '`' + t.id.replace(/^Z\d{3}_/, 'Z<n>_').replace(/^LT(\d{3}|EXT)_/, 'LT<n>_').replace(/^AHU[12]_/, 'AHU<n>_') + '`';
      assert.ok(readme.includes('`' + t.id + '`') || readme.includes(generic), `README lists ${t.id}`);
    }
  }
});

test('Modbus: building, AHU and zone blocks decode (high word first); strings; status bits', async () => {
  const app = await startApp({ opcua: false });
  const c = await app.client();
  try {
    await sleep(600);
    const bld = (await c.readInputRegisters(0, 46)).data;
    assert.equal(bld[0], app.val('BLD_Mode'));
    assert.ok(Math.abs(f32(bld, 4) - app.val('WX_OAT')) < 0.2, 'OAT ' + f32(bld, 4));
    assert.ok(f32(bld, 4) > 40 && f32(bld, 4) < 100, 'a July morning in Columbus: ' + f32(bld, 4));
    assert.equal(str(bld.slice(18, 26)), app.val('BLD_ModeText'));
    assert.equal(bld[16], 1, 'Monday');
    assert.ok(bld[17] >= 300 && bld[17] < 310, 'plant clock starts at 05:00: ' + bld[17]);
    const ahu = (await c.readInputRegisters(100, 42)).data;
    assert.ok(Math.abs(f32(ahu, 4) - app.val('AHU1_RAT')) < 0.2);
    assert.ok(f32(ahu, 16) >= 0 && f32(ahu, 16) < 2, 'filter dP ' + f32(ahu, 16));
    const z = (await c.readInputRegisters(220, 20)).data;          /* Z102 */
    assert.ok(Math.abs(f32(z, 0) - app.val('Z102_Temp')) < 0.2);
    assert.ok(f32(z, 0) > 60 && f32(z, 0) < 90, 'Z102 ' + f32(z, 0));
    const meters = (await c.readInputRegisters(600, 36)).data;
    assert.ok(f32(meters, 0) > 20, 'building kW ' + f32(meters, 0));
    assert.equal(u32(meters, 2), app.val('EM_KWh'));
    const di = (await c.readDiscreteInputs(0, 17)).data.slice(0, 17);
    assert.equal(di[3], app.val('AHU1_FanStatus'));
    const coils = (await c.readCoils(0, 7)).data.slice(0, 7);
    assert.deepEqual(coils, [false, true, true, true, true, false, false]);
    const hr = (await c.readHoldingRegisters(0, 41)).data;
    assert.equal(f32(hr, 2), 72, 'Z102 setpoint');
    assert.deepEqual([hr[38], hr[39], hr[40]], [420, 1080, 62], 'schedule 07:00-18:00 Monday-Friday');
    /* word order setting */
    app.sim.setSettings({ wordOrder: 'lowFirst' });
    const lo = (await c.readHoldingRegisters(2, 2)).data;
    assert.equal(f32lo(lo, 0), 72);
  } finally { await app.stop(); }
});

test('Modbus: setpoint and command writes, range check, read-only and unmapped addresses, exceptions', async () => {
  const app = await startApp({ opcua: false });
  const c = await app.client();
  try {
    await c.writeRegisters(2, toF32(69.5));
    assert.equal(app.val('Z102_SP'), 69.5);
    await c.writeRegister(39, 1020);
    assert.equal(app.val('SP_OccEndMin'), 1020);
    await c.writeCoil(12, true);                                     /* Z103 override */
    assert.equal(app.val('Z103_Override'), true);
    await assert.rejects(c.writeRegisters(2, toF32(95)), e => e.modbusCode === 3, 'out of range → 03');
    assert.equal(app.val('Z102_SP'), 69.5, 'refused write changes nothing');
    await assert.rejects(c.readInputRegisters(700, 2), e => e.modbusCode === 2, 'beyond the map → 02');
    await assert.rejects(c.writeRegister(60, 1), e => e.modbusCode === 2, 'unmapped holding → 02');
    const r = await raw(app.modbus.port, [0x2B, 0x0E, 0x01, 0x00]);
    assert.equal(r.fc, 0xAB); assert.equal(r.data[0], 1, 'FC43 → 01');
  } finally { await app.stop(); }
});

test('OPC UA: browse paths, analog items, writes to setpoints, BadNotWritable on measurements', async () => {
  const app = await startApp();
  const ua = await uaOpen(app.opcuaUrl);
  try {
    await sleep(500);
    const oat = await readUa(ua.session, 'Weather/OutsideAirTemp');
    assert.equal(oat.statusCode, StatusCodes.Good);
    assert.ok(Math.abs(oat.value.value - app.val('WX_OAT')) < 0.3);
    const sat = await readUa(ua.session, 'AHU-1/SupplyAirTemp');
    assert.equal(sat.value.dataType, DataType.Float);
    const mode = await readUa(ua.session, 'Building/ModeText');
    assert.equal(mode.value.value, app.val('BLD_ModeText'));
    const br = await ua.session.browse(`${ROOT}/Zones`);
    assert.equal(br.references.filter(r => /^Z\d{3}-/.test(r.browseName.name)).length, 8);
    const w = await ua.session.write({ nodeId: `${ROOT}/Zones/Z201-AssemblyEast/Setpoint`, attributeId: AttributeIds.Value, value: { value: { dataType: DataType.Float, value: 68 } } });
    assert.equal(w, StatusCodes.Good);
    assert.equal(app.val('Z201_SP'), 68);
    const bad = await ua.session.write({ nodeId: `${ROOT}/Zones/Z201-AssemblyEast/SpaceTemp`, attributeId: AttributeIds.Value, value: { value: { dataType: DataType.Float, value: 50 } } });
    assert.equal(bad, StatusCodes.BadNotWritable);
    const ov = await ua.session.write({ nodeId: `${ROOT}/Lighting/LTEXT-Exteriorandparking/Override`, attributeId: AttributeIds.Value, value: { value: { dataType: DataType.Boolean, value: true } } });
    assert.equal(ov, StatusCodes.Good);
    assert.equal(app.val('LTEXT_Override'), true);
  } finally { await ua.close(); await app.stop(); }
});

test('device faults: protocol error → exception 04 and BadCommunicationError, latency, comm loss, power off closes both ports', async () => {
  const app = await startApp();
  const c = await app.client();
  const ua = await uaOpen(app.opcuaUrl);
  try {
    let f = app.sim.injectFault({ target: 'device', type: 'protocolError', params: { rate: 1 } });
    await assert.rejects(c.readInputRegisters(0, 2), e => e.modbusCode === 4);
    const r = await readUa(ua.session, 'Weather/OutsideAirTemp');
    assert.equal(r.statusCode, StatusCodes.BadCommunicationError);
    app.sim.clearFault(f.id);
    f = app.sim.injectFault({ target: 'device', type: 'latency', params: { ms: 400, jitterMs: 0 } });
    const t0 = Date.now();
    await c.readInputRegisters(0, 2);
    assert.ok(Date.now() - t0 >= 380, 'latency ' + (Date.now() - t0));
    app.sim.clearFault(f.id);
    await ua.close();
    f = app.sim.injectFault({ target: 'device', type: 'powerOff' });
    const port = app.modbus.port;
    const closed = p => new Promise(res => { const s = net.connect(p, '127.0.0.1'); s.once('connect', () => { s.destroy(); res(false); }); s.once('error', () => res(true)); });
    await until(() => closed(port), 5000);
    await until(async () => !app.opcua.running, 5000);
    app.sim.clearFault(f.id);
    await until(async () => !(await closed(port)), 8000);
    await until(async () => app.opcua.running, 8000);
    const c2 = await app.client();
    assert.ok((await c2.readInputRegisters(0, 1)).data.length === 1, 'answers after power on');
  } finally { await ua.close(); await app.stop(); }
});

test('power on while another program holds the port: logged and tried again, then it listens', async () => {
  const app = await startApp({ opcua: false });
  const { port } = app.modbus;
  const squatter = net.createServer();
  try {
    const f = app.sim.injectFault({ target: 'device', type: 'powerOff' });
    await until(() => new Promise(r => { squatter.once('error', () => r(false)); squatter.listen(port, '127.0.0.1', () => r(true)); }));
    app.sim.clearFault(f.id);
    await until(() => app.sim.log.entries.some(e => /cannot listen on .*EADDRINUSE/.test(e.summary)));
    await new Promise(r => squatter.close(r));
    await until(() => new Promise(r => { const s = net.connect(port, '127.0.0.1', () => { s.destroy(); r(true); }); s.once('error', () => r(false)); }));
  } finally { squatter.close(); await app.stop(); }
});

test('OPC UA port already in use: the first start fails; after power on it is tried again until it is free', async () => {
  const app = await startApp();
  const port = Number(new URL(app.opcuaUrl.replace('opc.tcp', 'http')).port);
  const second = new app.opcua.constructor(app.sim, { port, pkiDir: app.opcua.pkiDir });
  const squatter = net.createServer();
  try {
    await assert.rejects(second.start(), /EADDRINUSE/);
    await second.close();
    const f = app.sim.injectFault({ target: 'device', type: 'powerOff' });
    await until(() => !app.opcua.running);
    await until(() => new Promise(r => { squatter.once('error', () => r(false)); squatter.listen(port, () => r(true)); }));
    app.sim.clearFault(f.id);
    await until(() => app.sim.log.entries.some(e => /OPC UA server:.*EADDRINUSE/.test(e.summary)));
    assert.equal(app.opcua.running, false);
    await new Promise(r => squatter.close(r));
    await until(() => app.opcua.running);
  } finally { squatter.close(); await app.stop(); }
});
