/* checks.test.mjs: every check's JSONata compiles and answers on empty facts; the important ones pass and fail on
 * fixtures; FACTS_TRANSFORM flattens a GraphQL answer the way the checks expect. */
import test from 'node:test';
import assert from 'node:assert/strict';
import jsonata from 'jsonata';
import { CHECKS, FACTS_TRANSFORM, FACTS_QUERY, FACT_IDS, LANDING_PREREQS, cfg } from '../src/checks.mjs';

const NOW = Date.parse('2026-12-03T14:05:00.000Z');
const EMPTY = { gateways: [], devices: [], subscriptions: [], flows: [], screens: [], packages: [], drivers: [], channels: [], connections: [], mappings: [], ediModels: [], ediOrders: [], ediLines: [], designs: [], renders: [], evidence: [] };
const CFG = { gateways: cfg.gateways, maxAge: cfg.maxGatewayStatusAgeSeconds };
async function run(id, f = {}, p = {}, now = NOW) {
  const c = CHECKS[id];
  return jsonata(c.expr).evaluate({ f: { ...EMPTY, ...f }, p, now, cfg: CFG });
}
const ev = (course, kind, data, at, extra = {}) => ({ course, kind, ok: true, data, receivedAt: at, sourceTime: null, ...extra });
const flow = (id, type, more = {}) => ({ id, name: id, type, active: true, deployed: true, schedules: [], ...more });
const device = (id, more = {}) => ({ id, name: id, active: true, deviceDriverId: 'x', configuration: {}, links: [{ gateway: 'plant-sim-gateway', statusOk: true }], ...more });

test('123 checks; every auto check compiles and answers a status on empty facts', async () => {
  assert.equal(Object.keys(CHECKS).length, 123);
  for (const c of Object.values(CHECKS)) {
    assert.ok(['auto', 'attest', 'all'].includes(c.kind), c.id);
    assert.ok(c.title && c.fix, c.id);
    if (c.kind === 'auto') {
      const r = await run(c.id);
      assert.ok(['pass', 'fail', 'warn'].includes(r.status), `${c.id}: ${JSON.stringify(r)}`);
      assert.equal(typeof r.detail, 'string', c.id);
      assert.notEqual(r.status, 'pass', `${c.id} passes on an empty tenant`);
    }
    if (c.kind === 'attest') { assert.ok(c.attest, c.id); }
    if (c.kind === 'all') { assert.ok(c.members.length > 0, c.id); }
  }
  for (const id of LANDING_PREREQS) { assert.ok(CHECKS[id], id); }
});

test('gateway: registered and online by socket, by recent status, or offline', async () => {
  const g = { id: 'plant-sim-gateway', statusOk: true, statusLastUpdatedAt: '2026-12-03T14:03:00.000Z', statusSyncIntervalSeconds: 60, socketActive: false, version: '2026.9.1' };
  assert.equal((await run('gateway.registered', { gateways: [g] })).status, 'pass');
  assert.equal((await run('gateway.online', { gateways: [g] })).status, 'pass');
  assert.equal((await run('gateway.online', { gateways: [{ ...g, statusLastUpdatedAt: '2026-12-03T12:00:00.000Z' }] })).status, 'fail');
  assert.equal((await run('gateway.online', { gateways: [{ ...g, statusLastUpdatedAt: '2026-12-03T12:00:00.000Z', socketActive: true }] })).status, 'pass');
  assert.match((await run('gateway.online', { gateways: [{ ...g, statusOk: false, statusMessage: 'driver crashed' }] })).detail, /driver crashed/);
});

test('packages and devices: markers, gateway links, either Logix gateway', async () => {
  assert.equal((await run('pkg.historian', { devices: [device('simsHistorian')], flows: [flow('simsHistorianHistory', 'System'), flow('simsHistorianWrite', 'System')] })).status, 'pass');
  const miss = await run('pkg.historian', { devices: [device('simsHistorian')] });
  assert.equal(miss.status, 'fail');
  assert.deepEqual(miss.missing, ['simsHistorianHistory', 'simsHistorianWrite']);
  assert.equal((await run('pkg.labels', { flows: ['labelsPrint', 'labelsDesignApi', 'labelsSignalFoodPlantOpcua'].map(x => flow(x, 'System')), screens: ['plantSimLabelDesigns'] })).status, 'pass');
  assert.equal((await run('device.logix', { devices: [device('simsLogixL83e', { links: [{ gateway: 'sims-logix-gateway', statusOk: true }] })] })).status, 'pass');
  assert.equal((await run('device.mes', { devices: [device('simsMesOpcua', { links: [{ gateway: 'other-gw' }] })] })).status, 'fail');
  assert.equal((await run('device.mes', { devices: [device('simsMesOpcua', { active: false })] })).status, 'fail');
  assert.equal((await run('device.mes', { devices: [device('simsMesOpcua', { links: [{ gateway: 'plant-sim-gateway', statusOk: false, statusMessage: 'timeout' }] })] })).status, 'warn');
});

test('learner flows: missing, wrong type, not deployed, Integration not active, pass', async () => {
  assert.equal((await run('oee.flow')).status, 'fail');
  assert.match((await run('oee.flow', { flows: [flow('bootcampOeeCalculator', 'Integration')] })).detail, /must be a System flow/);
  assert.match((await run('oee.flow', { flows: [flow('bootcampOeeCalculator', 'System', { deployed: false })] })).detail, /never been deployed/);
  assert.equal((await run('oee.flow', { flows: [{ ...flow('x', 'System'), name: 'bootcampOeeCalculator' }] })).status, 'pass', 'matched by name');
  assert.match((await run('notify.flow', { flows: [flow('bootcampAlarmNotifier', 'Integration', { active: false })] })).detail, /not active/);
  assert.equal((await run('notify.flow', { flows: [flow('bootcampAlarmNotifier', 'Integration')] })).status, 'pass');
});

test('labels: printer device, driver probe, design printer, printed and signal labels', async () => {
  const P = cfg.printer;
  const good = device(P.id, { deviceDriverId: 'tcpPrinter', configuration: { host: P.host, port: P.port } });
  assert.equal((await run('labels.printerDevice', { devices: [good] })).status, 'pass');
  assert.match((await run('labels.printerDevice', { devices: [{ ...good, configuration: { host: P.host, port: '9101' } }] })).detail, /port is 9101/);
  assert.equal((await run('labels.printerDevice', { devices: [{ ...good, configuration: { host: P.host, port: '9100' } }] })).status, 'pass', 'port as text is fine');
  assert.equal((await run('labels.driver', { drivers: ['tcpPrinter'] }, { printer: { ran: true, ok: true } })).status, 'pass');
  assert.equal((await run('labels.driver', { drivers: ['tcpPrinter'] }, { printer: { ran: true, ok: false, error: 'Driver tcpPrinter not installed' } })).status, 'fail');
  assert.equal((await run('labels.driver', { drivers: ['tcpPrinter'] })).status, 'warn');
  assert.equal((await run('labels.driver', {})).status, 'fail');
  assert.equal((await run('labels.designPrinter', { devices: [good], designs: [{ id: P.design, printerDeviceId: P.id }] })).status, 'pass');
  assert.equal((await run('labels.designPrinter', { devices: [good], designs: [{ id: P.design }] })).status, 'fail');
  assert.match((await run('labels.designPrinter', { designs: [{ id: P.design, printerDeviceId: P.id }] })).detail, /printer device .* first/);
  /* made in the New Device form: a generated id, the learner's name */
  const formMade = { ...good, id: 'cmx91p4pz3acr017bbc0o4nc6', name: P.name, links: [{ gateway: cfg.gateway, statusOk: true }] };
  assert.equal((await run('labels.printerDevice', { devices: [formMade] })).status, 'pass', 'matched by name');
  assert.equal((await run('labels.designPrinter', { devices: [formMade], designs: [{ id: P.design, printerDeviceId: formMade.id }] })).status, 'pass');
  assert.equal((await run('labels.designPrinter', { devices: [formMade], designs: [{ id: P.design, printerDeviceId: P.id }] })).status, 'fail');
  assert.equal((await run('labels.printed', { devices: [formMade], renders: [{ id: 'r', designId: P.design, createdAt: '2026-12-03T14:00:00Z', printed: true, printerDeviceId: formMade.id, source: 'manual' }] })).status, 'pass');
  assert.match((await run('labels.printerDevice', { devices: [{ ...formMade, links: [] }] })).detail, /Connected Gateways/);
  const r = (printed, source, err) => ({ id: 'r', designId: P.design, createdAt: '2026-12-03T14:00:00Z', printed, printError: err, printerDeviceId: P.id, source });
  assert.equal((await run('labels.printed', { devices: [good], renders: [r(true, 'manual')] })).status, 'pass');
  assert.equal((await run('labels.printed', { renders: [r(true, 'manual')] })).status, 'fail', 'no printer device');
  assert.match((await run('labels.printed', { devices: [good], renders: [r(false, 'manual', 'ECONNREFUSED')] })).detail, /ECONNREFUSED/);
  assert.equal((await run('labels.signalPrinted', { renders: [r(true, 'manual')] })).status, 'fail');
  assert.equal((await run('labels.signalPrinted', { renders: [r(true, 'signal')] })).status, 'pass');
});

test('oee: first result, comparison with the MES, every minute, schedule', async () => {
  const res = (oee, mes, at) => ev('oee', 'oeeResult', { availability: 0.875, performance: 0.921, quality: 0.98, oee, mesOee: mes }, at);
  assert.equal((await run('oee.firstResult', { evidence: [res(0.79, 79, NOW)] })).status, 'pass');
  assert.equal((await run('oee.firstResult', { evidence: [res(79, 79, NOW)] })).status, 'fail', 'percent instead of ratio');
  assert.equal((await run('oee.matches', { evidence: [res(0.7897, 79, NOW)] })).status, 'pass');
  assert.equal((await run('oee.matches', { evidence: [res(0.75, 79, NOW)] })).status, 'warn');
  assert.equal((await run('oee.matches', { evidence: [res(0.5, 79, NOW)] })).status, 'fail');
  const three = [0, 1, 2].map(i => res(0.79, 79, NOW - i * 60000));
  assert.equal((await run('oee.running', { evidence: three })).status, 'pass');
  assert.equal((await run('oee.running', { evidence: three.map(e => ({ ...e, receivedAt: e.receivedAt - 3600000 })) })).status, 'fail');
  const f = flow('bootcampOeeCalculator', 'System', { schedules: [{ name: 'bootcampOeeEveryMinute', active: true }] });
  assert.equal((await run('oee.schedule', { flows: [f] })).status, 'pass');
  assert.equal((await run('oee.schedule', { flows: [{ ...f, schedules: [{ name: 'other', active: true }] }] })).status, 'warn');
});

test('erp: pulled, pushed and the refused push', async () => {
  assert.equal((await run('erp.pulled', { evidence: [ev('erp', 'erpPull', { count: 4, orders: [{ order: '1000003' }] }, NOW)] })).status, 'pass');
  assert.equal((await run('erp.pulled', { evidence: [ev('erp', 'erpPull', { count: 0, orders: [] }, NOW)] })).status, 'fail');
  assert.equal((await run('erp.pushed', { evidence: [ev('erp', 'erpPush', { ok: true, order: '1000003', confirmation: '00000012', counter: '00000001' }, NOW)] })).status, 'pass');
  const refused = ev('erp', 'erpPush', { ok: false, error: { code: 'CO/017', message: 'Order 9999999 does not exist' } }, NOW, { ok: false });
  assert.equal((await run('erp.pushed', { evidence: [refused] })).status, 'fail');
  assert.match((await run('erp.negative', { evidence: [refused] })).detail, /does not exist/);
  assert.equal((await run('erp.reachable', {}, { sapS4: { ran: true, ok: true, status: 200 } })).status, 'pass');
  assert.equal((await run('erp.reachable', {}, { sapS4: { ran: true, ok: false, status: 401 } })).status, 'fail');
});

test('historian: read evidence and the written count probe', async () => {
  assert.equal((await run('historian.read', { evidence: [ev('historian', 'historianRead', { tag: 'SILO01.Level', count: 360, min: 41.2, max: 63.8 }, NOW)] })).status, 'pass');
  const body = JSON.stringify({ query: 'x', columns: [], dataset: [[57, '2026-12-03T14:04:59.000000Z']], count: 1 });
  assert.equal((await run('historian.written', {}, { historianWritten: { ran: true, ok: true, status: 200, body } })).status, 'pass');
  assert.equal((await run('historian.written', {}, { historianWritten: { ran: true, ok: true, status: 200, body: { dataset: [[0, null]] } } })).status, 'fail');
  assert.equal((await run('historian.written', {}, { historianWritten: { ran: false, ok: false } })).status, 'warn');
});

test('controller: read, write and read back, reset, restored', async () => {
  assert.equal((await run('controller.read', { evidence: [ev('controller', 'plcRead', { speed: 239.4, speedSetpoint: 240, state: 3, alarmCode: 0 }, NOW)] })).status, 'pass');
  const w = (requested, readBack, at) => ev('controller', 'plcWrite', { requested, readBack }, at);
  assert.equal((await run('controller.wrote', { evidence: [w(300, 300, NOW)] })).status, 'pass');
  assert.equal((await run('controller.wrote', { evidence: [w(300, 240, NOW)] })).status, 'fail');
  assert.equal((await run('controller.wrote', { evidence: [w(240, 240, NOW)] })).status, 'fail', '240 is not a change');
  assert.equal((await run('controller.restored', { evidence: [w(240, 240, NOW), w(300, 300, NOW - 1000)] })).status, 'pass');
  assert.equal((await run('controller.restored', { evidence: [w(300, 300, NOW)] })).status, 'fail');
  const r = (before, after) => ev('controller', 'plcReset', { before, after }, NOW);
  assert.equal((await run('controller.reset', { evidence: [r(120, 0)] })).status, 'pass');
  assert.match((await run('controller.reset', { evidence: [r(0, 0)] })).detail, /no alarm was active/);
  assert.match((await run('controller.reset', { evidence: [r(1, 1)] })).detail, /safety/);
});

test('mapping: created, deployed with a test case, mapped record types', async () => {
  const m = { id: 'bootcampPostingToProductionRecord', name: 'bootcampPostingToProductionRecord', active: true, deployed: true, testCases: 1 };
  assert.equal((await run('mapping.deployed', { mappings: [m] })).status, 'pass');
  assert.equal((await run('mapping.deployed', { mappings: [{ ...m, testCases: 0 }] })).status, 'warn');
  assert.equal((await run('mapping.deployed', { mappings: [{ ...m, deployed: false }] })).status, 'fail');
  const rec = { site: 'DETROIT', workOrder: 'WO-260412', partNumber: 'BRK-4410-A', quantity: 50, station: 'ASM-01', postedAt: '2026-12-03T14:05:00.000Z' };
  assert.equal((await run('mapping.mapped', { evidence: [ev('mapping', 'mapped', rec, NOW)] })).status, 'pass');
  const bad = await run('mapping.mapped', { evidence: [ev('mapping', 'mapped', { ...rec, quantity: '50' }, NOW)] });
  assert.match(bad.detail, /quantity/);
});

test('web APIs: connection, device with the REST probe, weather and status evidence', async () => {
  const c = { id: 'bootcampOpenMeteo', name: 'bootcampOpenMeteo', url: 'https://api.open-meteo.com', active: true };
  assert.equal((await run('webApi.connection', { connections: [c] })).status, 'pass');
  assert.equal((await run('webApi.connection', { connections: [{ ...c, url: 'https://example.com' }] })).status, 'fail');
  const d = device('bootcampMesRestApi', { deviceDriverId: 'HTTPClient', configuration: { baseUrl: 'http://172.30.0.12:8080' } });
  assert.equal((await run('webApi.device', { devices: [d] }, { mesRest: { ran: true, ok: true, status: 200 } })).status, 'pass');
  assert.equal((await run('webApi.device', { devices: [d] }, { mesRest: { ran: true, ok: false, error: 'ECONNREFUSED' } })).status, 'warn');
  assert.equal((await run('webApi.device', { devices: [{ ...d, configuration: { baseUrl: 'http://localhost:7012' } }] })).status, 'fail');
  assert.equal((await run('webApi.weather', { evidence: [ev('webApi', 'webWeather', { temperatureC: 4.2, humidity: 81, observedAt: '2026-12-03T14:00' }, NOW)] })).status, 'pass');
  assert.equal((await run('webApi.simStatus', { evidence: [ev('webApi', 'webSim', { state: 'Running', running: true, uptimeS: 5231 }, NOW)] })).status, 'pass');
});

test('notifications: channel, recipients, alarm then all-clear in that order', async () => {
  const ch = { id: 'bootcampCheeseAlarms', name: 'Bootcamp Cheese Plant Alarms', recipients: 1 };
  assert.equal((await run('notify.channel', { channels: [ch] })).status, 'pass');
  assert.equal((await run('notify.recipient', { channels: [{ ...ch, recipients: 0 }] })).status, 'fail');
  const on = ev('notify', 'alarmNotified', { alarm: 'Receiving pump fault', active: true }, NOW - 42000);
  const off = ev('notify', 'alarmNotified', { alarm: 'No active alarms', active: false }, NOW);
  assert.equal((await run('notify.sent', { evidence: [on] })).status, 'pass');
  assert.equal((await run('notify.cleared', { evidence: [off, on] })).status, 'pass');
  assert.equal((await run('notify.cleared', { evidence: [on, { ...off, receivedAt: NOW - 60000 }] })).status, 'fail', 'an all-clear before the alarm does not count');
});

test('cut the cord: subscription, baseline, cut length, nothing lost', async () => {
  const s = { id: 'bootcamp.simsMesOpcua.MesTimeBuffered', name: 'bootcampMesTimeBuffered', device: 'simsMesOpcua', updateFrequencySeconds: 1,
    configuration: { nodes: ['ns=1;s=MES/Info/MesTime'], storeAndForward: true, continuousValues: true } };
  assert.equal((await run('cord.subscription', { subscriptions: [s] })).status, 'pass');
  assert.match((await run('cord.subscription', { subscriptions: [{ ...s, configuration: { ...s.configuration, storeAndForward: false } }] })).detail, /store and forward is off/);

  const tick = (src, recv) => ev('cord', 'tick', { mesTime: src }, recv, { sourceTime: src });
  const base = Array.from({ length: 120 }, (_, i) => tick(NOW - 120000 + i * 1000, NOW - 120000 + i * 1000 + 300));
  assert.equal((await run('cord.baseline', { evidence: base })).status, 'pass');
  assert.equal((await run('cord.baseline', { evidence: base.filter((_, i) => i < 50 || i > 60) })).status, 'warn');

  /* a 180 s cut: values from inside the cut arrive after the restore (stored and forwarded) */
  const start = NOW - 400000, end = start + 180000;
  const marks = [ev('cord', 'cutStart', {}, start), ev('cord', 'cutEnd', {}, end)];
  const ticks = [];
  for (let t = start - 60000; t <= end + 60000; t += 1000) { ticks.push(tick(t, t > start + 2000 && t < end ? end + 5000 + (t - start) / 100 : t + 300)); }
  assert.equal((await run('cord.cut', { evidence: marks })).status, 'pass');
  assert.equal((await run('cord.cut', { evidence: [ev('cord', 'cutStart', {}, start), ev('cord', 'cutEnd', {}, start + 30000)] })).status, 'fail');
  const ok = await run('cord.noLoss', { evidence: [...marks, ...ticks] });
  assert.equal(ok.status, 'pass', ok.detail);
  const lost = await run('cord.noLoss', { evidence: [...marks, ...ticks.filter(x => x.sourceTime < start + 30000 || x.sourceTime > start + 90000)] });
  assert.equal(lost.status, 'fail');
  assert.match(lost.detail, /lost/);
  const onTime = await run('cord.noLoss', { evidence: [...marks, ...ticks.map(x => ({ ...x, receivedAt: x.sourceTime + 300 }))] });
  assert.equal(onTime.status, 'warn', 'nothing arrived late: the link was not really cut');
});

test('connect Claude: the saved script bootcampCourseTimes must be saved, active and deployed', async () => {
  const t = (more = {}) => ({ transforms: [{ id: 'bootcampCourseTimes', name: 'bootcampCourseTimes', active: true, deployed: true, ...more }] });
  assert.equal((await run('claude.transform')).status, 'fail');
  assert.match((await run('claude.transform', t({ active: false }))).detail, /not active/);
  assert.match((await run('claude.transform', t({ deployed: false }))).detail, /never been deployed/);
  assert.equal((await run('claude.transform', t())).status, 'pass');
  assert.equal((await run('claude.transform', { transforms: [{ id: 'x1', name: 'bootcampCourseTimes', active: true, deployed: true }] })).status, 'pass', 'matched by name');
  assert.ok(CHECKS['claude.all'].members.every(m => CHECKS[m].kind === 'attest' || m === 'claude.transform'));
});

test('enterprise meets plant floor: models, flows then evidence, completion then confirmation', async () => {
  const m = (name, more = {}) => ({ id: name[0].toLowerCase() + name.slice(1), name, moduleId: 'bootcamp301', deployed: true, ...more });
  assert.deepEqual((await run('floor.models')).missing, ['BootcampOrderTracker', 'BootcampProductionCount']);
  assert.match((await run('floor.models', { models: [m('BootcampOrderTracker'), m('BootcampProductionCount', { deployed: false })] })).detail, /Not deployed yet: BootcampProductionCount/);
  assert.equal((await run('floor.models', { models: [m('BootcampOrderTracker'), m('BootcampProductionCount', { moduleId: 'other' })] })).status, 'warn');
  assert.equal((await run('floor.models', { models: [m('BootcampOrderTracker'), m('BootcampProductionCount')] })).status, 'pass');

  /* the run checks report the flow first */
  const pull = ev('floor', 'orderPull', { count: 4, orders: ['1000003', '1000004'] }, NOW - 1000);
  assert.match((await run('floor.pulled', { evidence: [pull] })).detail, /no data flow named bootcampFloorOrderPull/);
  assert.match((await run('floor.pulled', { flows: [flow('bootcampFloorOrderPull', 'Integration')], evidence: [pull] })).detail, /must be a System flow/);
  const pf = { flows: [flow('bootcampFloorOrderPull', 'System')] };
  assert.match((await run('floor.pulled', pf)).detail, /No pull recorded/);
  assert.match((await run('floor.pulled', { ...pf, evidence: [{ ...pull, ok: false, data: { count: 0, error: 'logon failed' } }] })).detail, /logon failed/);
  assert.match((await run('floor.pulled', { ...pf, evidence: [pull] })).detail, /Pulled 4 .*first: 1000003/);
  const sf = { flows: [flow('bootcampFloorOrderStart', 'System')] };
  assert.equal((await run('floor.started', { evidence: [ev('floor', 'orderStart', { order: '1000003', target: 30 }, NOW)] })).status, 'fail');
  assert.match((await run('floor.started', { ...sf, evidence: [ev('floor', 'orderStart', { order: '1000003', target: 30 }, NOW)] })).detail, /1000003 is on the line, target 30/);
  assert.match((await run('floor.countFlow', { flows: [flow('bootcampFloorCount', 'Integration', { active: false })] })).detail, /not active/);
  assert.equal((await run('floor.confirmFlow', { flows: [flow('bootcampFloorAutoConfirm', 'Integration')] })).status, 'pass');

  const done = ev('floor', 'orderComplete', { order: '1000003', produced: 31, target: 30 }, NOW - 5000);
  const conf = ev('floor', 'autoConfirm', { order: '1000003', yield: 31, confirmation: '0000000014' }, NOW - 4000);
  assert.match((await run('floor.confirmed', { evidence: [conf] })).detail, /No order completed/);
  assert.match((await run('floor.confirmed', { evidence: [{ ...done, data: { order: '1000003', produced: 12, target: 30 } }] })).detail, /completion test/);
  assert.match((await run('floor.confirmed', { evidence: [done] })).detail, /No automatic confirmation/);
  assert.match((await run('floor.confirmed', { evidence: [{ ...conf, ok: false, data: { order: '1000003', error: { message: 'Order 1000003 is not released' } } }, done] })).detail, /not released/);
  assert.match((await run('floor.confirmed', { evidence: [conf, done] })).detail, /SAP confirmation 0000000014 for order 1000003 \(yield 31\)/);
});

test('FACTS_TRANSFORM flattens the GraphQL answer; FACTS_QUERY names every id list', async () => {
  const raw = {
    gateways: { edges: [{ node: { id: 'plant-sim-gateway', statusOk: true, statusLastUpdatedAt: '2026-12-03T14:04:00.000Z', applicationVersion: '2026.9.1' } }] },
    devices: { edges: [{ node: { id: 'labelsZebraLine1', active: true, deviceDriverId: 'tcpPrinter', configuration: '{"host":"172.30.0.126","port":9100}',
      deviceGatewayDevices: { edges: [{ node: { deviceGatewayId: 'plant-sim-gateway', statusOk: true } }] } } }] },
    flows: { edges: [{ node: { id: 'bootcampOeeCalculator', name: 'bootcampOeeCalculator', active: true, dataFlowTypeId: 'System', effectiveDeploymentId: 'd1',
      schedules: { edges: [{ node: { name: 'bootcampOeeEveryMinute', active: true } }] } } }] },
    designs: { edges: [{ node: { id: 'zplLabel_MilkCaseDetroit', active: true, effectiveDeployment: { design: '{"printerDeviceId":"labelsZebraLine1"}' } } }] },
    renders: { edges: [{ node: { id: 'r1', documentDesignId: 'zplLabel_MilkCaseDetroit', createdAt: '2026-12-03T14:00:00Z', metadata: { printed: true, printerDeviceId: 'labelsZebraLine1', source: 'signal' } } }] },
    channels: { edges: [{ node: { id: 'bootcampCheeseAlarms', name: 'x', recipients: { edges: [{ node: { id: 'r' } }] } } }] },
    models: { edges: [{ node: { id: 'bootcampOrderTracker', name: 'BootcampOrderTracker', moduleId: 'bootcamp301', currentDataModelDeploymentId: 'm1' } }, { node: { id: 'bootcampProductionCount', name: 'BootcampProductionCount', moduleId: 'bootcamp301', currentDataModelDeploymentId: null } }] },
    transforms: { edges: [{ node: { id: 'bootcampCourseTimes', name: 'bootcampCourseTimes', active: true, effectiveDeploymentId: 't1' } }] },
    evidence: { edges: [{ node: { course: 'oee', kind: 'oeeResult', ok: null, data: '{"oee":0.79}', receivedAt: '2026-12-03T14:04:00.000Z' } }] },
    ticks: { edges: [{ node: { course: 'cord', kind: 'tick', ok: true, data: {}, sourceTime: '2026-12-03T14:03:59.000Z', receivedAt: '2026-12-03T14:04:00.000Z' } }] }
  };
  const { f } = await jsonata(FACTS_TRANSFORM).evaluate(raw);
  assert.equal(f.devices[0].configuration.port, 9100);
  assert.equal(f.devices[0].links[0].gateway, 'plant-sim-gateway');
  assert.equal(f.flows[0].deployed, true);
  assert.equal(f.flows[0].schedules[0].name, 'bootcampOeeEveryMinute');
  assert.equal(f.designs[0].printerDeviceId, 'labelsZebraLine1');
  assert.equal(f.renders[0].printed, true);
  assert.equal(f.channels[0].recipients, 1);
  assert.equal(f.evidence.length, 2);
  assert.equal(f.evidence[0].ok, true, 'ok null counts as ok');
  assert.equal(f.evidence[0].data.oee, 0.79);
  assert.equal(f.evidence[0].receivedAt, Date.parse('2026-12-03T14:04:00.000Z'));
  assert.equal(f.evidence[1].sourceTime, Date.parse('2026-12-03T14:03:59.000Z'));
  assert.deepEqual(f.models.map(m => m.deployed), [true, false]);
  assert.equal(f.transforms[0].deployed, true);
  for (const v of ['$gw', '$dev', '$fl', '$sc', '$sub', '$subn', '$pk', '$drv', '$ch', '$cn', '$mp', '$md', '$st']) { assert.ok(FACTS_QUERY.includes(v + ':'), v); }
  for (const id of ['bootcampOeeCalculator', 'bootcampCordRecorder', 'bootcampAlarmNotifier', 'labelsSignalFoodPlantOpcua', 'simsSapS4OrderList',
    'bootcampFloorOrderPull', 'bootcampFloorOrderStart', 'bootcampFloorCount', 'bootcampFloorAutoConfirm']) { assert.ok(FACT_IDS.flows.includes(id), id); }
});
