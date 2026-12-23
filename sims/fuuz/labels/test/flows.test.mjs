/* the flows' node graphs run end to end (test/engine.mjs: real JSONata, the JS nodes without Map/Set/Date, a mock tenant) */
import test from 'node:test';
import assert from 'node:assert/strict';
import { labelsPrint, labelsOnSignal, labelsSeed, labelsDesignApi, signalFlow, allFlows, SEEDS, ID } from '../src/flows.mjs';
import { dataMappings } from '../build.mjs';
import { FORMATS, SOURCES, designInput } from '../formats/index.mjs';
import { runFlow, memoryTenant } from './engine.mjs';

const PRINTER = 'labelsZebraLine1';
function tenant(opts = {}) {
  const t = memoryTenant({ designs: SEEDS.map(s => ({ ...s, design: { ...s.design, printerDeviceId: opts.printer === false ? null : PRINTER } })), printers: [{ id: PRINTER, name: 'Zebra', deviceDriverId: 'tcpPrinter', active: true }], ...opts });
  for (const f of allFlows()) { t.flows[f.id] = f; }
  /* the native Data Mappings the labelMap flows run, as deployed */
  t.dataMappings = Object.fromEntries(dataMappings().map(m => [m.id, m.version.mapping]));
  const cheese = FORMATS.find(f => f.sample.read);
  t.deviceAnswers.plcReadTags = () => cheese.sample.read;
  return t;
}
const byId = id => FORMATS.find(f => f.id === id);

for (const f of FORMATS) {
  test(`signal: ${f.trigger.device} -> labelsSignal flow -> one label printed, recorded${f.trigger.ack ? ', acknowledged' : ''}`, async () => {
    const t = tenant();
    const s = SOURCES.find(x => x.device === f.trigger.device);
    const sig = signalFlow(s);
    const r = await runFlow({ ...sig, nodes: [{ id: 'req', type: 'request', data: { nextNodes: ['call'] } }, ...sig.nodes.filter(n => n.type !== 'deviceSubscription')] }, f.sample.message, t);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.printed, 1, JSON.stringify(r));
    const prints = t.calls.device.filter(c => c.functionId === 'printerPrintRaw');
    assert.equal(prints.length, 1);
    assert.equal(prints[0].deviceId, PRINTER);
    assert.match(prints[0].request.filename, /\.zpl$/);
    assert.match(prints[0].request.data, /^\^XA[\s\S]*\^XZ\s*$/);
    for (const want of Object.values(f.sample.expect)) { assert.ok(prints[0].request.data.includes(want.replace(/[_^~]/g, c => '_' + c.charCodeAt(0).toString(16).toUpperCase())), `ZPL holds ${want}`); }
    assert.equal(t.db.renders.length, 1);
    const rec = t.db.renders[0];
    assert.equal(rec.documentDesignId, f.id);
    assert.equal(rec.documentRenderFormatId, 'Zpl');
    assert.equal(rec.metadata.printed, true);
    assert.equal(rec.metadata.source, 'signal');
    const acks = t.calls.device.filter(c => c.functionId === f.trigger.ack?.functionId);
    assert.equal(acks.length, f.trigger.ack ? 1 : 0);
    if (f.trigger.read) { assert.equal(t.calls.device.filter(c => c.functionId === f.trigger.read.functionId).length, 1); }

    /* the same message again: nothing new (change) / counter not moved on (everyN) */
    const again = await runFlow(t.flows[ID.onSignal], { device: f.trigger.device, message: f.sample.message }, t);
    assert.equal(again.printed, 0);
    assert.equal(t.db.renders.length, 1);
  });
}

test('signal: the milk case label stops after its limit; a manual print does not restart it, a save does', async () => {
  const t = tenant();
  const f = byId('zplLabel_MilkCaseDetroit');
  const design = { ...SEEDS.find(s => s.id === f.id).design, printerDeviceId: PRINTER };
  design.trigger = { ...design.trigger, stopAfter: 3 };
  const save = () => runFlow(t.flows[ID.api], { action: 'save', id: f.id, design: { ...design, name: f.name, widthIn: 4, heightIn: 3, dpi: 203 } }, t);
  assert.equal((await save()).ok, true);
  let count = 1200;
  const signal = () => { count += 12; return runFlow(t.flows[ID.onSignal], { device: f.trigger.device, message: { ...f.sample.message, value: String(count) } }, t); };
  for (let i = 0; i < 3; i++) { assert.equal((await signal()).printed, 1); }
  assert.deepEqual(t.db.renders.map(r => r.payload.auto.n), [1, 2, 3]);
  assert.match((await signal()).skipped[0].reason, /stopped after 3 labels/);
  assert.equal((await runFlow(t.flows[ID.print], { designId: f.id, message: f.sample.message }, t)).printed, true);
  assert.equal((await signal()).printed, 0, 'a manual print is not a new start');
  assert.equal((await save()).ok, true);
  assert.equal((await signal()).printed, 1);
});

test('signal: the automatic stop counts right when messages run in parallel', async () => {
  const t = tenant();
  const f = byId('zplLabel_MilkCaseDetroit');
  const design = { ...SEEDS.find(s => s.id === f.id).design, printerDeviceId: PRINTER };
  design.trigger = { ...design.trigger, stopAfter: 20 };
  const save = () => runFlow(t.flows[ID.api], { action: 'save', id: f.id, design: { ...design, name: f.name, widthIn: 4, heightIn: 3, dpi: 203 } }, t);
  const signal = count => runFlow(t.flows[ID.onSignal], { device: f.trigger.device, message: { ...f.sample.message, value: String(count) } }, t);
  await save();
  let count = 1200;
  await signal(count);
  /* four cases at a time, the later one first: every run of a burst sees the same last label */
  const line = async bursts => { for (let b = 0; b < bursts; b++) { await Promise.all([4, 2, 3, 1].map(k => signal(count + 12 * k))); count += 48; } };
  await line(12);
  assert.equal(t.db.renders.length, 20);
  await save();
  await signal(count += 12);
  await line(12);
  assert.equal(t.db.renders.length, 40);
});

test('signal: parallel and late counter messages print each case once', async () => {
  const t = tenant();
  const f = byId('zplLabel_MilkCaseDetroit');
  const signal = count => runFlow(t.flows[ID.onSignal], { device: f.trigger.device, message: { ...f.sample.message, value: String(count) } }, t);
  /* the counts of one second, in the order a tenant ran them */
  for (const burst of [[690747, 690754, 690751, 690748, 690752, 690749], [690756, 690763, 690753, 690761, 690758, 690757], [690760, 690732, 690743, 690770]]) { await Promise.all(burst.map(signal)); }
  const prints = t.calls.device.filter(c => c.functionId === 'printerPrintRaw');
  const cases = t.db.renders.map(r => Math.floor(r.payload.event.count / 12)).sort();
  assert.deepEqual(cases, [...new Set(cases)], 'no case twice');
  assert.deepEqual(cases, [57562, 57563, 57564]);
  assert.equal(prints.length, 3);
  assert.ok(t.db.renders.every(r => r.metadata.printed === true));
});

test('signal: no printer configured -> recorded, not printed, PLC not acknowledged wrongly', async () => {
  const t = tenant({ printer: false });
  const f = byId('zplLabel_BourbonPalletBardstown');
  const r = await runFlow(t.flows[ID.onSignal], { device: f.trigger.device, message: f.sample.message }, t);
  assert.equal(r.ok, true);
  assert.equal(r.printed, 0);
  assert.equal(r.labels, 1);
  assert.equal(t.db.renders[0].metadata.printed, false);
  assert.equal(t.calls.device.filter(c => c.functionId === 'printerPrintRaw').length, 0);
  assert.equal(t.calls.device.filter(c => c.functionId === 'modbusWriteCoils').length, 1, 'recorded without a printer still releases the posting');
});

test('signal: printer error -> recorded with the error, PLC not acknowledged', async () => {
  const t = tenant();
  t.deviceAnswers.printerPrintRaw = () => ({ error: { message: 'ECONNREFUSED 10.0.0.5:9100' } });
  const f = byId('zplLabel_BourbonPalletBardstown');
  const r = await runFlow(t.flows[ID.onSignal], { device: f.trigger.device, message: f.sample.message }, t);
  assert.equal(r.ok, false);
  assert.equal(r.results[0].printError, 'ECONNREFUSED 10.0.0.5:9100');
  assert.equal(t.db.renders[0].metadata.printError, 'ECONNREFUSED 10.0.0.5:9100');
  assert.equal(t.calls.device.filter(c => c.functionId === 'modbusWriteCoils').length, 0);
});

test('signal: inactive design does not print; unknown device answers nothing listens', async () => {
  const t = tenant();
  const f = byId('zplLabel_VinTagSpartanburg');
  t.db.designs.get(f.id).active = false;
  const r = await runFlow(t.flows[ID.onSignal], { device: f.trigger.device, message: f.sample.message }, t);
  assert.equal(r.printed, 0);
  assert.match(r.reason, /No active label design/);
  const r2 = await runFlow(t.flows[ID.onSignal], { device: 'simsOther', message: { topic: 'x.y', value: 1 } }, t);
  assert.equal(r2.printed, 0);
});

test('labelsPrint: dry run of an unsaved design (screen preview) prints and records nothing', async () => {
  const t = tenant();
  const f = byId('zplLabel_CheddarPalletSscc');
  const r = await runFlow(t.flows[ID.print], { designId: '__unsaved__', design: SEEDS.find(s => s.id === f.id).design, message: f.sample.message, read: f.sample.read, dryRun: true }, t);
  assert.equal(r.ok, true);
  assert.equal(r.dryRun, true);
  assert.deepEqual(r.missing, []);
  assert.match(r.zpl, /006141410000000128/);
  assert.equal(t.calls.device.length, 0);
  assert.equal(t.db.renders.length, 0);
});

test('labelsPrint: values missing -> refused, unless allowMissing', async () => {
  const t = tenant();
  const vin = SEEDS.find(s => s.id === 'zplLabel_VinTagSpartanburg').design;
  const given = Object.fromEntries(vin.bindings.filter(b => b.name !== 'vin').map(b => [b.name, b.sample]));
  const r = await runFlow(t.flows[ID.print], { designId: 'zplLabel_VinTagSpartanburg', values: given }, t);
  assert.equal(r.ok, false);
  assert.equal(r.stage, 'values');
  assert.deepEqual(r.missing, ['vin']);
  assert.match(r.mappingError || '', /./, 'no event: the Data Mapping cannot run, and the answer says why');
  const r2 = await runFlow(t.flows[ID.print], { designId: 'zplLabel_VinTagSpartanburg', values: given, allowMissing: true }, t);
  assert.equal(r2.ok, true);
  assert.equal(r2.printed, true);
});

test('labelsDesignApi: seed (idempotent), list, get, save new (1.0.0) and again (1.0.1), setActive, print now', async () => {
  const t = memoryTenant({ printers: [{ id: PRINTER, name: 'Zebra', deviceDriverId: 'tcpPrinter', active: true }] });
  for (const f of allFlows()) { t.flows[f.id] = f; }
  t.dataMappings = Object.fromEntries(dataMappings().map(m => [m.id, m.version.mapping]));
  t.db.formats.clear();
  t.customFieldsMissing = true;
  const api = (action, x = {}) => runFlow(t.flows[ID.api], { action, ...x }, t);

  const s1 = await api('seed');
  assert.equal(s1.created.length, 5);
  assert.ok(t.db.formats.has('Zpl'), 'the Zpl render format was created');
  assert.match(s1.warnings.join(' '), /custom fields of the sample designs were not written/);
  const s2 = await api('seed');
  assert.equal(s2.created.length, 0);
  assert.equal(s2.existing.length, 5);

  t.customFieldsMissing = false;
  const list = await api('list');
  assert.equal(list.rows.length, 5);
  assert.ok(list.rows.every(r => r.deployed && r.site && r.stock && r.source));
  assert.equal((await api('list', { search: 'Cheddar' })).rows.length, 1);

  const input = { ...designInput(byId('zplLabel_AsmCaseLabel') || FORMATS[4]), name: 'Detroit case label B', active: true };
  const saved = await api('save', { id: null, design: input });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.equal(saved.created, true);
  assert.equal(saved.number, '1.0.0');
  assert.match(saved.id, /^zplLabel_Detroit_case_label_B/);
  assert.equal(t.db.designs.get(saved.id).customFields.labelSourceDevice, 'simsMqttFactory');
  const again = await api('save', { id: saved.id, design: { ...input, notes: 'bigger part number' } });
  assert.equal(again.number, '1.0.1');

  const bad = await api('save', { id: null, design: { name: '', template: 'x' } });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.length > 0);

  const off = await api('setActive', { id: saved.id, active: false });
  assert.equal(off.active, false);

  const pr = await api('print', { designId: 'zplLabel_VinTagSpartanburg', message: byId('zplLabel_VinTagSpartanburg').sample.message, printerDeviceId: PRINTER });
  assert.equal(pr.ok, true, JSON.stringify(pr));
  assert.equal(pr.printed, true);
  const got = await api('get', { id: 'zplLabel_VinTagSpartanburg' });
  assert.equal(got.ok, true);
  assert.equal(got.renders.length, 1);
  assert.equal(got.renders[0].source, 'manual');
  assert.match(got.renders[0].zpl, /5ACR5S2A8VS104233/);
  assert.equal(got.renders[0].event.value, '5ACR5S2A8VS104233');
  assert.equal(got.versions[0].live, true);

  const lk = await api('lookups');
  assert.equal(lk.printers[0].id, PRINTER);
  assert.equal((await api('nope')).ok, false);
});

test('labelsDesignApi preview: the server result for the last event from the history', async () => {
  const t = tenant();
  const f = byId('zplLabel_MilkCaseDetroit');
  await runFlow(t.flows[ID.onSignal], { device: f.trigger.device, message: f.sample.message }, t);
  const got = await runFlow(t.flows[ID.api], { action: 'get', id: f.id }, t);
  const pv = await runFlow(t.flows[ID.api], { action: 'preview', designId: f.id, design: got.design, event: got.renders[0].event }, t);
  assert.equal(pv.ok, true);
  assert.equal(pv.dryRun, true);
  for (const want of Object.values(f.sample.expect)) { assert.ok(pv.zpl.includes(want)); }
});

test('labelsSeed: creates only the missing custom fields, once, and leaves existing ones alone', async () => {
  const seedTenant = () => { const t = memoryTenant(); for (const f of allFlows()) { t.flows[f.id] = f; } return t; };
  const seed = t => runFlow(t.flows[ID.seed], {}, t);

  const t = seedTenant();
  const theirs = { id: 'mes1', dataModelName: 'DocumentDesign', apiFieldName: 'pageWidth', label: 'Their own width' };
  t.db.fields.push({ ...theirs }, { id: 'x', dataModelName: 'Product', apiFieldName: 'labelSite', label: 'Another model' });
  const s1 = await seed(t);
  assert.deepEqual(s1.warnings, []);
  assert.equal(s1.fieldsCreated.length, 12);
  assert.equal(t.db.fields.length, 14, 'one record per field');
  assert.ok(!s1.fieldsCreated.includes('pageWidth'));
  assert.ok(s1.fieldsCreated.includes('labelSite'), 'the same name on another model does not count');
  assert.deepEqual(t.db.fields.find(f => f.id === 'mes1'), theirs);
  assert.ok([...t.db.designs.values()].every(d => d.customFields.documentEngine === 'zpl-handlebars'));
  const s2 = await seed(t);
  assert.deepEqual([s2.fieldsCreated, s2.created, s2.warnings], [[], [], []]);

  /* designs from an older install, no fields yet: the fields are added, the designs stay as they are */
  const old = seedTenant();
  SEEDS.forEach(old.addDesign);
  const s3 = await seed(old);
  assert.equal(s3.fieldsCreated.length, 13);
  assert.deepEqual(s3.created, []);

  /* one missing field is still sent as a list */
  old.db.fields.pop();
  assert.equal((await seed(old)).fieldsCreated.length, 1);

  /* not allowed to create fields: the designs are created anyway, with a warning */
  const no = seedTenant();
  no.fieldsRefused = true;
  const s4 = await seed(no);
  assert.equal(s4.ok, true);
  assert.equal(s4.created.length, 5);
  assert.match(s4.warnings.join(' '), /Not authorized/);
});
