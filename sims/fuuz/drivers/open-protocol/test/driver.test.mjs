/*
 * The Open Protocol driver against the real simulator, with a stand-in for the gateway's Device base class (the same
 * hooks the driver uses: resume / pause, setStatusInternal, publishToDeviceSubscription, _subscriptionSetupInternal).
 *   node --test sims/fuuz/drivers/open-protocol/test/driver.test.mjs
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { main } from '../../../../apps/openprotocol-torque/src/main.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opdrv-'));
let sim, Driver, published = [];

before(async () => {
  /* a drivers folder: an "official" bundle with a Device base class, and ours next to it */
  const drivers = path.join(tmp, 'drivers');
  fs.mkdirSync(path.join(drivers, 'fakeOfficial-1'), { recursive: true });
  fs.writeFileSync(path.join(drivers, 'fakeOfficial-1', 'manifest.json'), JSON.stringify({ driverId: 'fakeOfficial', bundle: 'index.js', version: '1.0.0' }));
  fs.writeFileSync(path.join(drivers, 'fakeOfficial-1', 'index.js'), `
    class Device {
      constructor({ id, name, configuration, services }) { this.id = id; this.name = name; this.configuration = configuration; this.services = services; this.log = { info() {}, warn() {} }; }
      async resume() {} async pause() {}
      setStatusInternal(s) { this.lastStatus = s; }
      publishToDeviceSubscription(p) { this.services.published.push(p); }
      async _subscriptionSetupInternal(s) { return this.subscriptionSetup(s); }
    }
    class PlcDevice extends Device {}
    class SomePlc extends PlcDevice {}
    SomePlc.DRIVER_ID = 'fakeOfficial';
    module.exports = { default: SomePlc };`);
  /* the official TCP Socket driver (package TCPClient, DRIVER_ID tcpSocket): ours must leave its devices alone */
  fs.mkdirSync(path.join(drivers, 'TCPClient-1'), { recursive: true });
  fs.writeFileSync(path.join(drivers, 'TCPClient-1', 'manifest.json'), JSON.stringify({ driverId: 'TCPClient', bundle: 'index.js', version: '1.0.0' }));
  fs.writeFileSync(path.join(drivers, 'TCPClient-1', 'index.js'), `
    const Base = require('../fakeOfficial-1/index.js').default;
    let Device = Base; while (!Object.prototype.hasOwnProperty.call(Device.prototype, '_subscriptionSetupInternal')) { Device = Object.getPrototypeOf(Device); }
    class TCPSocket extends Device {
      async resume() { this.officialResumed = true; }
      async write() { return { response: 'official write' }; }
      async status() { return { ok: true, message: 'official', info: {} }; }
      async subscriptionSetup() { return {}; }
    }
    TCPSocket.DRIVER_ID = 'tcpSocket'; TCPSocket.DRIVER_LABEL = 'TCP Socket';
    TCPSocket.DRIVER_CONFIGURATION_SCHEMA = { type: 'object', properties: { host: { type: 'string' }, port: { type: 'number' }, writeOnConnect: { type: 'boolean' } }, required: ['host', 'port', 'writeOnConnect'] };
    TCPSocket.DRIVER_FUNCTION_SCHEMAS = { write: {}, status: {} };
    module.exports = { default: TCPSocket };`);
  fs.cpSync(path.join(HERE, '..'), path.join(drivers, 'tcpSocket-1'), { recursive: true, filter: s => !s.includes(path.sep + 'test') });
  Driver = require(path.join(drivers, 'tcpSocket-1', 'index.js')).default;
  sim = await main({ env: { STATE_FILE: path.join(tmp, 'c.json'), UI_PORT: '0', UI_HOST: '127.0.0.1' }, handleSignals: false, protocolPort: 0 });
});
after(async () => { await sim.server.close(); await sim.shutdown(); fs.rmSync(tmp, { recursive: true, force: true }); });

const until = async (fn, ms = 5000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) { return v; } await new Promise(r => setTimeout(r, 50)); } return null; };

test('static description matches the tenant catalog: tcpSocket, type tcp, functions write / status', () => {
  assert.equal(Driver.DRIVER_ID, 'tcpSocket');
  assert.equal(Driver.DRIVER_TYPE, 'tcp');
  assert.deepEqual(Object.keys(Driver.DRIVER_FUNCTION_SCHEMAS).sort(), ['status', 'write']);
  assert.deepEqual(Driver.DRIVER_CONFIGURATION_SCHEMA.required, ['host', 'port', 'writeOnConnect']);
});

test('connects, starts, subscribes, publishes each tightening and acknowledges it', async () => {
  const dev = new Driver({ id: 'simsTorqueSt10', name: 'ST-10', configuration: { host: '127.0.0.1', port: sim.server.port, writeOnConnect: false, protocol: 'openProtocol', keepAliveSeconds: 1 }, services: { published } });
  assert.equal(typeof dev.publishAll, 'function');            /* built on the official base */
  await dev._subscriptionSetupInternal({ id: 'sims.simsTorqueSt10.results' });
  await dev.resume();
  assert.ok(await until(() => dev.op.subscribed));
  sim.server.tighten();
  const msg = await until(() => published.find(p => p.data.mid === '0061'));
  assert.equal(msg.deviceSubscriptionId, 'sims.simsTorqueSt10.results');
  assert.equal(msg.data.controllerName, 'TQ-ST10');
  assert.equal(msg.data.tighteningId, 1);
  assert.ok(['OK', 'NOK'].includes(msg.data.status));
  const st = await dev.status();
  assert.equal(st.ok, true);
  assert.equal(st.info.results, 1);
  const w = await dev.write({ data: '0042' });
  assert.equal(w.response, 'Sent MID 0042');
  assert.ok(await until(async () => (await (await fetch(`http://127.0.0.1:${sim.port}/api/tags`)).json()).find(t => t.id === 'ToolEnabled').value === false));
  await dev.write({ data: '0043' });
  await new Promise(r => setTimeout(r, 2500));                /* keep-alives keep the session open past the controller's timeout */
  await sim.sim.updateSettings?.({ keepAliveTimeoutS: 2 });
  assert.equal(dev.op.connected, true);
  await dev.pause();
  assert.equal(dev.op.socket, null);
});

test('a TCP Socket device without protocol: openProtocol runs the official driver unchanged', async () => {
  const dev = new Driver({ id: 'plainTcp', name: 'plain', configuration: { host: '127.0.0.1', port: 1, writeOnConnect: false }, services: { published } });
  await dev.resume();
  assert.equal(dev.officialResumed, true);
  assert.equal(dev.op.socket, null);
  assert.deepEqual(await dev.write({ data: 'x' }), { response: 'official write' });
  assert.equal((await dev.status()).message, 'official');
});
