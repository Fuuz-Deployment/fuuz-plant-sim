/* snippets.test.mjs: the JSONata the courses tell the learner to paste, run against answers shaped like the
 * simulators' and the packages' flows, and fed to the course's own checks. If a step's code and its check drift
 * apart, this fails. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import jsonata from 'jsonata';
import { CHECKS, cfg } from '../src/checks.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const NOW = Date.parse('2026-12-03T14:05:00.000Z');
const EMPTY = { gateways: [], devices: [], subscriptions: [], flows: [], screens: [], packages: [], drivers: [], channels: [], connections: [], mappings: [], ediModels: [], ediOrders: [], ediLines: [], designs: [], renders: [], evidence: [] };

/* the fenced block of a step that contains `marker` */
function block(file, marker) {
  const md = fs.readFileSync(path.join(HERE, '..', 'paths', file), 'utf8').replace(/\r\n/g, '\n');
  const blocks = [...md.matchAll(/^( *)```[a-z]*\n([\s\S]*?)^\1```/gm)].map(m => m[2].split('\n').map(l => l.slice(m[1].length)).join('\n'));
  const hit = blocks.filter(b => b.includes(marker));
  assert.equal(hit.length, 1, `${file}: ${hit.length} blocks contain ${marker}`);
  return hit[0];
}
const plain = x => JSON.parse(JSON.stringify(x === undefined ? null : x));
async function evaluate(expr, input, { device, state, query } = {}) {
  const b = { state: state || { context: {} } };
  if (query) { b.query = async o => query(o.statement); }
  if (device) { b.executeDeviceFunction = async o => device(o.deviceId, o.functionId, o.request); }
  return plain(await jsonata(expr).evaluate(input, b));
}
/* what bootcampRecord + FACTS_TRANSFORM make of a payload the learner's flow sends */
const asEvidence = (p, at = NOW) => ({ course: p.course, kind: p.kind, key: p.key, ok: p.ok !== false, data: p.data,
  sourceTime: typeof p.sourceTime === 'string' ? Date.parse(p.sourceTime) : p.sourceTime ?? null, receivedAt: at });
async function check(id, evidence) {
  return jsonata(CHECKS[id].expr).evaluate({ f: { ...EMPTY, evidence }, p: {}, now: NOW, cfg: { gateways: cfg.gateways, maxAge: 600 } });
}

test('OEE: the calculator reads four nodes, accepts both answer shapes, and agrees with the MES', async () => {
  const expr = block('02-calculate-oee/03-build-flow.md', 'opcuaRead');
  const vals = { Availability: 87.5, Performance: 92.1, Quality: 98, OEE: 79 };
  const asList = async (dev, fn, req) => { assert.equal(fn, 'opcuaRead'); assert.equal(dev, 'simsMesOpcua'); return { response: req.map(r => ({ value: vals[r.nodeId.split('/').pop()] })) }; };
  const asObject = async (dev, fn, req) => ({ response: Object.fromEntries(req.map(r => [r.nodeId, vals[r.nodeId.split('/').pop()]])) });
  for (const device of [asList, asObject]) {
    const out = await evaluate(expr, {}, { device });
    assert.equal(out.kind, 'oeeResult');
    assert.ok(Math.abs(out.data.oee - 0.7897) < 0.001, JSON.stringify(out.data));
    assert.equal((await check('oee.firstResult', [asEvidence(out)])).status, 'pass');
    assert.equal((await check('oee.matches', [asEvidence(out)])).status, 'pass');
  }
  const offline = await evaluate(expr, {}, { device: async () => ({ error: 'device not connected' }) });
  assert.equal(offline.ok, false);
  assert.equal(offline.data.error, 'device not connected');
});

test('ERP: pull shape, push payload and shape, the refused push', async () => {
  const shape = block('03-erp-push-pull/03-pull-flow.md', '"erpPull"');
  const orders = [1, 2, 3, 4, 5, 6].map(i => ({ order: `100000${i}`, material: 'FG-100', quantity: 100, unit: 'EA', finish: '2026-12-10', status: ['REL'] }));
  for (const answer of [{ data: { ok: true, plant: '1000', count: 6, orders } }, { ok: true, plant: '1000', count: 6, orders }]) {
    const out = await evaluate(shape, answer);
    assert.equal(out.data.orders.length, 5);
    assert.equal((await check('erp.pulled', [asEvidence(out)])).status, 'pass');
  }
  assert.deepEqual(await evaluate(block('03-erp-push-pull/03-pull-flow.md', '"plant"'), {}), { plant: '1000', status: 'REL' });

  const payload = block('03-erp-push-pull/05-push-flow.md', '"operation"');
  assert.deepEqual(await evaluate(payload, { order: 1000003, yield: '5' }), { order: '1000003', operation: '0010', yield: 5 });
  const push = block('03-erp-push-pull/05-push-flow.md', '"erpPush"');
  const okOut = await evaluate(push, { data: { ok: true, order: '1000003', operation: '0010', confirmation: '00000012', counter: '00000001' } });
  assert.equal((await check('erp.pushed', [asEvidence(okOut)])).status, 'pass');
  const bad = await evaluate(push, { data: { ok: false, status: 404, error: { code: 'CO/017', message: 'Order 9999999 does not exist' } } });
  assert.equal(bad.ok, false);
  assert.equal((await check('erp.negative', [asEvidence(bad)])).status, 'pass');
});

test('historian: trend summary and the write-back row', async () => {
  const sum = block('04-historian/03-read-flow.md', '"historianRead"');
  const out = await evaluate(sum, { data: { ok: true, tag: 'SILO01.Level', unit: '%', count: 3, points: [{ value: 41.2 }, { value: 63.8 }, { value: 50 }] } });
  assert.deepEqual([out.data.count, out.data.min, out.data.max], [3, 41.2, 63.8]);
  assert.equal((await check('historian.read', [asEvidence(out)])).status, 'pass');
  const row = block('04-historian/05-write-flow.md', 'SILO01.LevelFromFuuz');
  for (const msg of [{ topic: 'k', value: 52.3 }, { topic: 'k', value: { value: '52.3' } }, { topic: 'k', value: { tagValue: 52.3 } }]) {
    assert.deepEqual(await evaluate(row, msg), { site: 'DETROIT', tag: 'SILO01.LevelFromFuuz', value: 52.3, unit: '%' });
  }
});

test('controller: read, guarded write with read-back, reset with a momentary button', async () => {
  const plc = { 'Line.Speed': 239.4, 'Line.SpeedSP': 240, 'Line.State': 3, AlarmCode: 0, HMI_Reset: false };
  const device = async (dev, fn, req) => {
    assert.equal(dev, 'simsLogixL83e');
    if (fn === 'plcReadTags') { return { response: req.map(r => ({ tagName: r.tag, tagValue: plc[r.tag] })) }; }
    if (fn === 'plcWriteTag') {
      plc[req.tag] = req.value;
      if (req.tag === 'HMI_Reset' && req.value) { plc.AlarmCode = 0; plc.HMI_Reset = false; }
      return { response: { ok: true } };
    }
    throw new Error(fn);
  };
  const read = await evaluate(block('05-two-way-controller/03-read-flow.md', 'plcReadTags'), {}, { device });
  assert.deepEqual(read.data, { speed: 239.4, speedSetpoint: 240, state: 3, alarmCode: 0 });
  assert.equal((await check('controller.read', [asEvidence(read)])).status, 'pass');

  const guard = block('05-two-way-controller/05-write-flow.md', 'speed <= 400');
  assert.equal(await evaluate(guard, { speed: 300 }), true);
  assert.equal(await evaluate(guard, { speed: 900 }), false);
  assert.equal(await evaluate(guard, { speed: '300' }), false);
  assert.equal(await evaluate(guard, {}), false);
  const write = block('05-two-way-controller/05-write-flow.md', 'plcWriteTag');
  const w = await evaluate(write, { speed: 300 }, { device });
  assert.deepEqual(w.data, { requested: 300, readBack: 300 });
  assert.equal((await check('controller.wrote', [asEvidence(w)])).status, 'pass');
  const back = await evaluate(write, { speed: 240 }, { device });
  assert.equal((await check('controller.restored', [asEvidence(back, NOW), asEvidence(w, NOW - 1000)])).status, 'pass');

  plc.AlarmCode = 120;
  const reset = await evaluate(block('05-two-way-controller/07-alarm-reset.md', 'HMI_Reset'), {}, { device });
  assert.deepEqual(reset.data, { before: 120, after: 0 });
  assert.equal((await check('controller.reset', [asEvidence(reset)])).status, 'pass');
});

/* a compiled Data Mapping (DataMappingVersion.mapping) run locally: the node types course 6 uses */
function runCourseMapping(mapping, payload) {
  const nodes = mapping.nodes, get = (o, p) => p.reduce((x, k) => (x == null ? undefined : x[k]), o);
  const value = id => {
    const n = nodes[id], into = n.data.mappings || [], src = m => get(value(m.sourceNode), m.sourceDataPath);
    if (n.type === 'inputSchema') { return payload; }
    if (n.type === 'constant') { return n.data.value; }
    if (n.type === 'formula') {
      assert.match(n.data.expression, /^number\((\w+)\)$/);
      const v = src(into.find(m => m.targetDataPath[1] === /^number\((\w+)\)$/.exec(n.data.expression)[1]));
      return v === undefined ? undefined : Number(v);
    }
    if (n.type === 'outputSchema') { return Object.fromEntries(into.map(m => [m.targetDataPath[0], src(m)]).filter(([, v]) => v !== undefined)); }
    throw new Error(`node type ${n.type} is not in course 6`);
  };
  return value(Object.keys(nodes).find(k => nodes[k].type === 'outputSchema'));
}

test('data mapping: decode the gateway envelope, filter, map, and the test case agrees', async () => {
  const inner = { type: 'PostProduction', posting: 'ASM01_Label', name: 'ASM-01 case label', device: 'MQTT-FACTORY', seq: 12, timestamp: '2026-12-03T14:05:00.000Z',
    context: { Quantity: 50, Cases: 5, PartNumber: 'BRK-4410-A', WorkOrder: 'WO-260412', Station: 'ASM-01', TotalCount: 600 } };
  const decode = block('06-data-mapping/05-flow.md', 'parsedValue');
  const filter = block('06-data-mapping/05-flow.md', 'PostProduction$');
  const evidence = block('06-data-mapping/05-flow.md', '"mapped"');
  /* the reference mapping as the Data Mapper built it; the step's schemas and test case are its own */
  const sol = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'solutions', 'mapping', 'bootcampPostingToProductionRecord.json'), 'utf8'));
  assert.deepEqual(JSON.parse(block('06-data-mapping/03-create-mapping.md', '"required":["topic"')), sol.mapping.inputSchema);
  assert.deepEqual(JSON.parse(block('06-data-mapping/03-create-mapping.md', '"required":["site"')), sol.mapping.outputSchema);
  assert.deepEqual(JSON.parse(block('06-data-mapping/04-test-case.md', '"topic"')), sol.testCase.payload);
  assert.deepEqual(JSON.parse(block('06-data-mapping/04-test-case.md', '"site"')), sol.testCase.result);
  assert.deepEqual(runCourseMapping(sol.mapping, sol.testCase.payload), sol.testCase.result);
  const envelopes = [
    { topic: 'routing.key', value: { topic: 'acme/detroit/assembly/line1/asm-01/PostProduction', message: JSON.stringify(inner) } },
    { topic: 'routing.key', value: { topic: 'acme/detroit/assembly/line1/asm-01/PostProduction', parsedValue: inner } },
    { topic: 'routing.key', value: JSON.stringify({ topic: 'acme/detroit/assembly/line1/asm-01/PostProduction', message: JSON.stringify(inner) }) }
  ];
  for (const env of envelopes) {
    const d = await evaluate(decode, env);
    assert.equal(await evaluate(filter, d), true);
    const rec = runCourseMapping(sol.mapping, d);
    assert.deepEqual(rec, sol.testCase.result);
    const out = await evaluate(evidence, rec);
    assert.equal((await check('mapping.mapped', [asEvidence(out)])).status, 'pass', JSON.stringify(rec));
  }
  const other = await evaluate(decode, { topic: 'k', value: { topic: 'acme/detroit/assembly/line1/asm-01/Temperature', message: '21.5' } });
  assert.equal(await evaluate(filter, other), false);
  /* a publisher that sends the quantity as text still gives a number */
  assert.equal(runCourseMapping(sol.mapping, { ...sol.testCase.payload, message: { ...sol.testCase.payload.message, context: { ...sol.testCase.payload.message.context, Quantity: '50' } } }).quantity, 50);
});

test('web APIs: the weather shape and the MES status over HTTPRequest', async () => {
  const pathExpr = block('07-web-apis/04-weather-flow.md', '/v1/forecast');
  assert.match(await evaluate(pathExpr, {}), /^\/v1\/forecast\?latitude=37\.81&longitude=-85\.47&current=temperature_2m,relative_humidity_2m$/);
  const shape = block('07-web-apis/04-weather-flow.md', '"webWeather"');
  const body = { latitude: 37.8, longitude: -85.5, current: { time: '2026-12-03T14:00', interval: 900, temperature_2m: 4.2, relative_humidity_2m: 81 } };
  for (const answer of [body, { statusCode: 200, body }, { body: JSON.stringify(body) }]) {
    const out = await evaluate(shape, answer);
    assert.deepEqual(out.data, { temperatureC: 4.2, humidity: 81, observedAt: '2026-12-03T14:00' });
    assert.equal((await check('webApi.weather', [asEvidence(out)])).status, 'pass');
  }
  const status = block('07-web-apis/07-sim-flow.md', 'HTTPRequest');
  const device = async (dev, fn, req) => {
    assert.deepEqual([dev, fn, req.path], ['cmxgeneratedid0000000001', 'HTTPRequest', '/api/device']);
    return { response: { statusCode: 200, body: JSON.stringify({ name: 'MES-SIM', state: 'Running', running: true, uptimeS: 5231.4 }) } };
  };
  const REST = cfg.probes.find(p => p.id === 'mesRest');
  const query = async statement => {
    assert.ok(statement.includes(`name: { _eq: "${REST.deviceName}" }`), statement);
    return { device: { edges: [{ node: { id: 'cmxgeneratedid0000000001' } }] } };
  };
  const out = await evaluate(status, {}, { device, query });
  assert.deepEqual(out.data, { state: 'Running', running: true, uptimeS: 5231, name: 'MES-SIM' });
  assert.equal((await check('webApi.simStatus', [asEvidence(out)])).status, 'pass');
  assert.equal(cfg.probes.find(p => p.id === 'mesRest').device, 'bootcampMesRestApi');
});

test('notifications: alarm text to active / all clear, subject line, evidence', async () => {
  const alarm = block('08-notifications/04-flow.md', 'No active alarms');
  const on = await evaluate(alarm, { topic: 'k', value: 'Receiving pump fault' });
  assert.deepEqual(on, { alarm: 'Receiving pump fault', active: true });
  assert.deepEqual(await evaluate(alarm, { topic: 'k', value: { value: 'No active alarms' } }), { alarm: 'No active alarms', active: false });
  assert.deepEqual(await evaluate(alarm, { topic: 'k', value: { tagValue: '' } }), { alarm: '', active: false });
  const subject = block('08-notifications/04-flow.md', 'Cheese plant: all clear');
  assert.equal(await evaluate(subject, {}, { state: { context: { alarm: on } } }), 'Cheese plant alarm: Receiving pump fault');
  const rec = block('08-notifications/04-flow.md', '"alarmNotified"');
  const evOn = await evaluate(rec, {}, { state: { context: { alarm: on } } });
  const evOff = await evaluate(rec, {}, { state: { context: { alarm: { alarm: 'No active alarms', active: false } } } });
  assert.equal((await check('notify.sent', [asEvidence(evOn)])).status, 'pass');
  assert.equal((await check('notify.cleared', [asEvidence(evOff, NOW), asEvidence(evOn, NOW - 30000)])).status, 'pass');
});

test('cut the cord: the tick carries the MES time as its source time', async () => {
  const tick = block('09-cut-the-cord/04-recorder-flow.md', '"tick"');
  for (const msg of [{ topic: 'k', value: '2026-12-03T14:04:59.000Z' }, { topic: 'k', value: { value: '2026-12-03T14:04:59.000Z' } }]) {
    const out = await evaluate(tick, msg);
    assert.equal(out.sourceTime, '2026-12-03T14:04:59.000Z');
    assert.equal(asEvidence(out).sourceTime, Date.parse('2026-12-03T14:04:59.000Z'));
  }
  const cfgJson = JSON.parse(cfg.learner.find(l => l.course === 'cord' && l.field === 'Configuration').value);
  assert.deepEqual(cfgJson, { nodes: ['ns=1;s=MES/Info/MesTime'], storeAndForward: true, continuousValues: true });
});

test('netctl commands in the cut and restore steps are well-formed JSON', () => {
  for (const [file, state] of [['09-cut-the-cord/06-cut.md', 'down'], ['09-cut-the-cord/07-restore.md', 'up']]) {
    const md = fs.readFileSync(path.join(HERE, '..', 'paths', file), 'utf8');
    const bodies = [...md.matchAll(/(?:-Body|-d) '([^']+)'/g)].map(m => JSON.parse(m[1]));
    assert.equal(bodies.length, 1, file); /* the terminal tip; the page's buttons send the same bodies */
    for (const b of bodies) { assert.equal(b.state, state); }
  }
});

test('connect Claude: the reference bootcampCourseTimes script works out minutes per course', async () => {
  const expr = block('10-connect-claude/08-save-transform.md', '$isDone');
  const courses = [{ id: 'oee', title: 'Calculate OEE', minutes: 40, stepCount: 3 }, { id: 'erp', title: 'ERP push and pull', minutes: 42, stepCount: 2 }, { id: 'cord', title: 'Cut the cord', minutes: 30, stepCount: 2 }];
  const row = (courseId, status, createdAt, checkedAt) => ({ courseId, status, createdAt, checkedAt });
  const progress = [
    row('oee', 'pass', '2026-12-03T16:00:00Z', '2026-12-03T16:10:00Z'),
    row('oee', 'attested', '2026-12-03T16:05:00Z', '2026-12-03T16:30:00Z'),
    row('oee', 'fail', '2026-12-03T16:20:00Z', '2026-12-03T16:50:00Z'),
    row('erp', 'fail', '2026-12-03T17:00:00Z', '2026-12-03T17:05:00Z')
  ];
  const out = await evaluate(expr, { courses, progress });
  assert.deepEqual(out.map(c => [c.course, c.stepsDone, c.minutes, c.complete]), [['oee', 2, 30, false], ['erp', 0, null, false], ['cord', 0, null, false]]);
  assert.equal(out[0].estimateMinutes, 40);
  const one = await evaluate(expr, { courses: courses.slice(1, 2), progress: [row('erp', 'pass', '2026-12-03T17:00:00Z', '2026-12-03T17:12:00Z'), row('erp', 'pass', '2026-12-03T17:01:00Z', '2026-12-03T17:20:00Z')] });
  assert.deepEqual(one.map(c => [c.minutes, c.complete]), [[20, true]]);
});

test('enterprise meets plant floor: the evidence each step shows passes its check', async () => {
  const json = (file, marker) => JSON.parse(block(file, marker));
  const flows = ['bootcampFloorOrderPull', 'bootcampFloorOrderStart'].map(id => ({ id, name: id, type: 'System', active: true, deployed: true, schedules: [] }));
  const run = (id, evidence) => jsonata(CHECKS[id].expr).evaluate({ f: { ...EMPTY, flows, evidence }, p: {}, now: NOW, cfg: { gateways: cfg.gateways, maxAge: 600 } });
  const pull = json('11-enterprise-meets-floor/03-pull-flow.md', '"count": 4');
  assert.equal((await run('floor.pulled', [asEvidence(pull)])).status, 'pass');
  const start = JSON.parse(block('11-enterprise-meets-floor/04-start-flow.md', '"target": 30'));
  assert.equal((await run('floor.started', [asEvidence({ course: 'floor', kind: 'orderStart', ok: true, data: start })])).status, 'pass');
  const done = json('11-enterprise-meets-floor/05-count-flow.md', '"produced": 31');
  const conf = json('11-enterprise-meets-floor/06-confirm-flow.md', '"confirmation": "0000000014"');
  for (const p of [pull, done, conf]) { assert.equal(p.course, 'floor'); }
  const r = await run('floor.confirmed', [asEvidence(conf, NOW), asEvidence(done, NOW - 1000)]);
  assert.equal(r.status, 'pass', r.detail);
  assert.equal(r.detail, 'SAP confirmation 0000000014 for order 1000003 (yield 31), posted when the floor finished it.');
});

test('EDI: the read interchange, the mappings, Order and lines, the upsert, the acknowledgement, and the course checks', async () => {
  const D = '12-edi-mapping/';
  const SOL = path.join(HERE, '..', 'solutions', 'edi');
  const sol = n => JSON.parse(fs.readFileSync(path.join(SOL, n + '.json'), 'utf8'));
  const file = n => fs.readFileSync(path.join(SOL, n), 'utf8').replace(/\r\n/g, '\n');
  /* what the EDI Translation node (action Read) returned for each sample file, captured on a tenant */
  const read = { x12: sol('acme-850.read'), edifact: sol('acme-orders.read') };
  const format = block(D + '06-x12-flow.md', '"ISA"');
  const pick = block(D + '06-x12-flow.md', 'did not read cleanly');
  const shape = block(D + '06-x12-flow.md', '$state.context.edi');
  const saveVars = block(D + '06-x12-flow.md', '$noId');
  const response = block(D + '06-x12-flow.md', '"orderId": $o.id');
  const ackIn = block(D + '05-ack-flow.md', '"now": $now()');
  const ackDoc = block(D + '05-ack-flow.md', '"AK9"');
  const keepAck = block(D + '05-ack-flow.md', '\\uFEFF');
  const ackVars = block(D + '05-ack-flow.md', '"Acknowledged"');
  const NOWS = '2026-12-03T14:06:00.000Z';
  const ev2 = async (expr, input, context) => plain(await jsonata(expr).evaluate(input, { state: { context }, now: () => NOWS }));
  /* the step 2 files are the sample files, and the run payloads carry them */
  assert.ok(block(D + '02-read-edi.md', 'BEG*00*SA*4500012345').trim() === file('acme-850.x12').trim());
  assert.ok(block(D + '02-read-edi.md', 'BGM+220+4500012346').trim() === file('acme-orders.edi').trim());
  assert.equal(JSON.parse(block(D + '07-send-x12.md', '"file"')).file.trim(), file('acme-850.x12').trim());
  assert.equal(JSON.parse(block(D + '10-send-edifact.md', '"file"')).file.trim(), file('acme-orders.edi').trim());
  /* the read fixtures are of the sample files: valid, one transaction each */
  for (const [x, sample] of [['x12', 'acme-850.x12'], ['edifact', 'acme-orders.edi']]) {
    assert.equal(await ev2(format, { file: file(sample) }), x);
    assert.equal(read[x].length, 1);
    assert.equal(read[x][0].Result.Status, 'success');
  }
  assert.equal(read.x12[0].ISA.InterchangeControlNumber_13, file('acme-850.x12').match(/U\*00401\*(\d{9})\*/)[1]);
  assert.equal(read.edifact[0].Groups[0].Transactions[0].UNT.NumberofSegmentsinaMessage_01,
    String(file('acme-orders.edi').trim().split('\n').filter(s => !/^UN[ABZ]/.test(s)).length), 'UNT counts UNH to UNT');
  assert.deepEqual(JSON.parse(block(D + '02-read-edi.md', '"PurchaseOrderNumber_03"')), read.x12[0].Groups[0].Transactions[0]);
  /* The order stops on a bad read and on more than one transaction */
  await assert.rejects(ev2(pick, [{ ...read.x12[0], Result: { Status: 'error', Details: ['SE01'] } }]), e => /did not read cleanly/.test(e.message));
  const two = { ...read.x12[0], Groups: [{ ...read.x12[0].Groups[0], Transactions: [read.x12[0].Groups[0].Transactions[0], read.x12[0].Groups[0].Transactions[0]] }] };
  await assert.rejects(ev2(pick, [two]), e => /one transaction per file/.test(e.message));

  const db = { orders: {}, lines: {} };
  for (const [name, x] of [['bootcampEdiX12850ToOrder', 'x12'], ['bootcampEdiOrdersToOrder', 'edifact']]) {
    const m = sol(name);
    /* The order gives the mapping's test case input; the steps' test cases are the solution's */
    const tx = await ev2(pick, read[x]);
    assert.deepEqual(tx, m.testCase.payload, name);
    const step = x === 'x12' ? '03-x12-mapping.md' : '08-edifact-mapping.md';
    assert.deepEqual(JSON.parse(block(D + step, x === 'x12' ? '"ST": {"TransactionSetIdentifierCode_01"' : '"UNH": {"MessageReferenceNumber_01"')), m.testCase.payload);
    assert.deepEqual(JSON.parse(block(D + step, '"lineNo":1')), m.testCase.result);
    if (x === 'x12') { assert.deepEqual(JSON.parse(block(D + step, '"PO1Loop":{"type":"array"')), m.mapping.inputSchema); }
    /* every input field the compiled mapping reads is in the transaction */
    for (const n of Object.values(m.mapping.nodes)) {
      for (const e of n.data.mappings || []) {
        if (m.mapping.nodes[e.sourceNode].type !== 'inputSchema') { continue; }
        const at = e.sourceDataPath.reduce((o, k) => (o === undefined ? o : Array.isArray(o) ? o[0][k] : o[k]), tx);
        assert.notEqual(at, undefined, `${name}: ${e.sourceDataPath.join('.')}`);
      }
    }
    /* the Data Mapping node may wrap its answer in { output } */
    for (const rows of [m.testCase.result, { output: m.testCase.result }]) {
      const saved = await ev2(shape, rows, { edi: read[x][0] });
      assert.equal(saved.order.id, x === 'x12' ? 'x12_ACMEBUYER_4500012345' : 'edifact_ACMEBUYER_4500012346');
      assert.equal(saved.lines.length, 2);
      assert.equal(saved.order.messageType, x === 'x12' ? '850' : 'ORDERS:D:96A:UN');
      assert.equal(saved.order.interchangeControl, x === 'x12' ? '000000905' : '000000906');
      const vars = await ev2(saveVars, {}, { saved });
      assert.ok(!('id' in vars.o[0].update));
      assert.deepEqual(vars.l.map(l => l.where.id), saved.lines.map(l => l.id));
      db.orders[saved.order.id] = { ...vars.o[0].create };
      for (const l of vars.l) { db.lines[l.where.id] = l.create; }
    }
  }
  /* the ack flow on each stored order: the ack document for the Write action, then the text it wrote (the step 7 and 10 answers, captured on a tenant) */
  const am = sol('bootcampEdiOrderToAck');
  assert.deepEqual(JSON.parse(block(D + '04-ack-mapping.md', '"now":"')), am.testCase.payload);
  const written = { X12: block(D + '07-send-x12.md', 'AK1*PO*905').trim(), EDIFACT: block(D + '10-send-edifact.md', 'UCI+').trim() };
  for (const o of Object.values(db.orders)) {
    const input = await ev2(ackIn, { data: { bootcampEdiOrder: { edges: [{ node: o }] } } }, { input: { orderId: o.id } });
    assert.equal(input.order.id, o.id);
    assert.equal(input.now, NOWS);
    const fields = { ...am.testCase.result, standard: o.standard, ackType: o.standard === 'X12' ? '997' : 'CONTRL', from: o.receiverId, to: o.senderId,
      ackedInterchange: o.interchangeControl, ackedGroup: o.groupControl, ackedMessage: o.messageControl, ackedType: o.messageType };
    const doc = await ev2(ackDoc, { output: fields });
    assert.deepEqual(await ev2(ackDoc, fields), doc);
    assert.equal(doc.control.length, 9);
    if (o.standard === 'X12') {
      const t = doc.document.Groups[0].Transactions[0];
      assert.equal(doc.document.ISA.InterchangeSenderID_6.length, 15);
      assert.equal(doc.document.ISA.InterchangeSenderID_6.trim(), 'ACMEDETROIT');
      assert.deepEqual([t.ST.TransactionSetIdentifierCode_01, t.AK1.GroupControlNumber_02, t.AK2Loop1[0].AK2.TransactionSetControlNumber_02], ['997', '905', '0001']);
    } else {
      const t = doc.document.Groups[0].Transactions[0];
      assert.equal(t.UCI.Interchangecontrolreference_01, '000000906');
      assert.deepEqual(t.UCMLoop[0].UCM.MESSAGEIDENTIFIER_02, { MessageType_01: 'ORDERS', MessageVersionNumber_02: 'D', MessageReleaseNumber_03: '96A', ControllingAgencyCoded_04: 'UN' });
    }
    /* Write EDI answers { response } with a byte order mark; Keep the ack drops it */
    const kept = await ev2(keepAck, { response: '\uFEFF' + written[o.standard] }, { doc });
    const ack = kept.ack;
    assert.equal(ack.ack, written[o.standard]);
    assert.deepEqual([ack.standard, ack.type, ack.control], [doc.standard, doc.type, doc.control]);
    const upd = await ev2(ackVars, {}, { input: { orderId: o.id }, ack });
    Object.assign(db.orders[o.id], upd.p[0].update);
    const res = await ev2(response, ack, { saved: { order: o } });
    assert.equal(res.ack, ack.ack);
    if (o.standard === 'X12') { assert.equal(ack.ack.indexOf('~GS'), 105, 'ISA is 106 characters'); }
  }
  const f = { ...EMPTY, ediOrders: Object.values(db.orders), ediLines: Object.values(db.lines) };
  const run = id => jsonata(CHECKS[id].expr).evaluate({ f, p: {}, now: NOW, cfg: { gateways: cfg.gateways, maxAge: 600 } });
  const x12 = await run('edi.x12Order');
  assert.equal(x12.status, 'pass', x12.detail);
  assert.equal(x12.detail, 'PO 4500012345: 2 lines (120 EA BRK-4410-A, 48 CS BRK-5520-C), total 6828, 997 sent for group 905.');
  const ed = await run('edi.edifactOrder');
  assert.equal(ed.status, 'pass', ed.detail);
  assert.equal(ed.detail, 'PO 4500012346: 2 lines (60 EA BRK-4410-A, 24 CS BRK-5520-C), total 3414, CONTRL sent for interchange 000000906.');
  /* what goes wrong: no ack, the release character ignored, a missing line */
  const noAck = { ...f, ediOrders: f.ediOrders.map(o => ({ ...o, ack: null })) };
  assert.match((await jsonata(CHECKS['edi.x12Order'].expr).evaluate({ f: noAck, p: {}, now: NOW, cfg: {} })).detail, /no acknowledgement/);
  const raw = { ...f, ediLines: f.ediLines.map(l => (l.description === 'BRAKE PAD SET + SHIMS' ? { ...l, description: 'BRAKE PAD SET ?' } : l)) };
  assert.match((await jsonata(CHECKS['edi.edifactOrder'].expr).evaluate({ f: raw, p: {}, now: NOW, cfg: {} })).detail, /release character/);
  const one = { ...f, ediLines: f.ediLines.filter(l => l.lineNo === 1) };
  assert.match((await jsonata(CHECKS['edi.x12Order'].expr).evaluate({ f: one, p: {}, now: NOW, cfg: {} })).detail, /1 line\(s\)/);
  /* the models check */
  const models = await jsonata(CHECKS['edi.models'].expr).evaluate({ f: { ...EMPTY, ediModels: [{ id: 'bootcampEdiOrder', deployed: true }] }, p: {}, now: NOW, cfg: {} });
  assert.equal(models.status, 'fail');
  assert.match(models.detail, /bootcampEdiOrderLine/);
  assert.match(models.detail, /is not deployed/);
  const both = await jsonata(CHECKS['edi.models'].expr).evaluate({ f: { ...EMPTY, ediModels: [{ id: 'bootcampEdiOrder', deployed: true }, { id: 'bootcampEdiOrderLine', deployed: true }] }, p: {}, now: NOW, cfg: {} });
  assert.equal(both.status, 'pass', both.detail);
  const none = await jsonata(CHECKS['edi.models'].expr).evaluate({ f: { ...EMPTY }, p: {}, now: NOW, cfg: {} });
  assert.equal(none.detail, 'bootcampEdiOrder and bootcampEdiOrderLine are not deployed.');
});
