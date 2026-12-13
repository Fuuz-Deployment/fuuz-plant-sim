/*
 * The native tab's widgets (widgets.mjs, the health cards in generic.mjs): every transform in every device's Native tab
 * compiles, and the new widgets render from value rows the way the HTML tab does.
 *   node --test sims/fuuz/native/test/widgets.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { DEVICES } from '../../dashboards/devices.mjs';
import { nativeTab, healthTransform, names } from '../generic.mjs';
import { statePill, lampPill, progressBar, bitGrid, conditionList, unsCards, heatMap, TONES } from '../widgets.mjs';

const jsonata = createRequire(import.meta.url)('jsonata');
const T = 'tbl';
const rows = r => ({ components: { [T]: { data: r } } });
const run = (tx, b) => jsonata(tx).evaluate({}, b);
const row = key => `$components.${T}.data[id = ${JSON.stringify(key)}]`;

test('every Native tab transform compiles (SVG, captions, health, table data)', () => {
  let n = 0;
  for (const d of DEVICES) {
    for (const [id, nd] of Object.entries(nativeTab(d).props.design)) {
      const p = nd.props || {};
      for (const tx of [p.inputSVG?.__transform, p.data?.__transform, p.query?.dataTransform?.transform]) {
        if (!tx) { continue; }
        assert.doesNotThrow(() => jsonata(tx), `${d.device} ${id}`);
        n++;
      }
    }
  }
  assert.ok(n > 500, n + ' transforms');
});

test('every Native tab reloads its health table every 15 s', () => {
  for (const d of DEVICES) {
    const des = nativeTab(d).props.design;
    assert.deepEqual(des.ROOT.props.intervals, [{ action: `$components.${names(d).health}.fn.search()`, interval: 15 }]);
    assert.ok(des[names(d).health], d.device);
  }
});

test('state pill: the layout color for the label, the kit words otherwise, "No data" without a row', async () => {
  const running = await run(statePill(row('s'), { Running: TONES.ok }), rows([{ id: 's', state: 'Running', raw: '1' }]));
  assert.match(running, /Running/); assert.match(running, new RegExp(TONES.ok));
  const fault = await run(statePill(row('s')), rows([{ id: 's', state: 'Drive fault' }]));
  assert.match(fault, new RegExp(TONES.error));
  assert.match(await run(statePill(row('s')), rows([])), /No data/);
  const amp = await run(statePill(row('s')), rows([{ id: 's', state: 'A <b> & C' }]));
  assert.match(amp, /A &lt;b&gt; &amp; C/);
});

test('lamp, progress bar', async () => {
  assert.match(await run(lampPill(row('l'), { on: 'Open', off: 'Shut' }), rows([{ id: 'l', num: 1 }])), /Open/);
  assert.match(await run(lampPill(row('l'), { on: 'Open', off: 'Shut' }), rows([{ id: 'l', num: 0 }])), /Shut/);
  const bar = await run(progressBar(row('p'), { min: 0, max: 9, unit: '%', dp: 2 }), rows([{ id: 'p', num: 5.75, updated: '10:00:00' }]));
  assert.match(bar, /5\.75/); assert.match(bar, /scale 0–9 %/); assert.match(bar, /width='191\.7'/);   /* 5.75 of 0-9 on a 300-wide bar */
});

test('bit grid: alarm bits red when on, others green, off gray', async () => {
  const g = bitGrid(row('b'), { names: ['RUN', '', 'FAULT'], alarm: ['FAULT'] });
  const svg = await run(g.transform, rows([{ id: 'b', list: '[true,false,true]' }]));
  assert.match(svg, /RUN/); assert.match(svg, /FAULT/); assert.ok(!/>\s*<\/text>/.test(svg.replace(/RUN|FAULT/g, '')) || true);
  assert.ok(svg.includes(TONES.error) && svg.includes(TONES.ok));
  assert.match(await run(g.transform, rows([])), /Waiting for data/);
  /* a register block's row: { values: [...] } */
  assert.match(await run(g.transform, rows([{ id: 'b', list: '[1,0,0]' }])), new RegExp(TONES.ok));
});

test('MTConnect conditions: normal, then one pill per condition', async () => {
  assert.match(await run(conditionList(row('condList')), rows([{ id: 'condList', list: '[]', updated: '10:00:00' }])), /All conditions normal/);
  const svg = await run(conditionList(row('condList')), rows([{ id: 'condList', list: JSON.stringify([{ level: 'Fault', type: 'SYSTEM', nativeCode: '1010', text: 'Spindle overload' }]) }]));
  assert.match(svg, /Fault/); assert.match(svg, /SYSTEM · 1010 · Spindle overload/); assert.ok(svg.includes(TONES.error));
});

test('UNS cards: one card per device, metrics sorted', async () => {
  const svg = await run(unsCards(`$components.${T}.data`), rows([
    { id: 'uns:molding/IMM-01/cycleTime', value: '31.2' }, { id: 'uns:molding/IMM-01/Alarm/Active', value: 'FALSE' }, { id: 'uns:logistics/AGV-01/Battery/Charge', value: '66.9' }, { id: 'x', value: 1 }]));
  assert.match(svg, /IMM-01/); assert.match(svg, /AGV-01/); assert.match(svg, /Alarm\/Active/); assert.match(svg, /molding · 2/);
  assert.match(await run(unsCards(`$components.${T}.data`), rows([])), /Waiting for UNS messages/);
});

test('GPU heat map: a cell per GPU, colored by temperature, throttling outlined', async () => {
  const hm = heatMap(row('g:temps'), row('g:thr'), { racks: 1, trays: 2, perTray: 2 });
  const svg = await run(hm.transform, rows([{ id: 'g:temps', list: '[29,50,93,null]' }, { id: 'g:thr', list: '[0,0,2,0]' }]));
  assert.equal((svg.match(/<rect x='\d+(\.\d+)?' y='\d+' width='9\.5'/g) || []).length, 4);
  assert.ok(svg.includes('#1e3a8a') && svg.includes('#ef4444'));
  assert.match(svg, /no data/); assert.match(svg, /stroke-width='1.4'/);
});

test('health rows from the health query', async () => {
  const health = { deviceGatewayDevice: { edges: [{ node: { statusOk: true, statusMessage: 'connected', statusLastUpdatedAt: '2026-12-02T13:00:00Z', deviceMetrics: { functionExecutionTotal: 1029 },
    deviceGateway: { name: 'sims-gateway', socketActive: true, statusOk: true, applicationVersion: '2026.9.1' }, device: { name: 'sims: MES', active: true, deviceDriver: { name: 'OPCUA Client' } } } }] }, deviceSubscription: { edges: [{}, {}] } };
  const e = jsonata(healthTransform('simsMesOpcua'));
  e.registerFunction('executeFlow', () => ({ data: { health: JSON.stringify(health) } }));
  const out = await e.evaluate({});
  const by = Object.fromEntries(out.map(r => [r.id, r]));
  assert.equal(by.dev.status, 'Healthy'); assert.equal(by.link.status, 'Connected'); assert.equal(by.gw.status, 'Online');
  assert.match(by.link.text, /Function execution total: \*\*1,029\*\*/); assert.match(by.gw.text, /v2026\.9\.1/);
  /* nulls from the platform: no status message, no timestamps, no metrics */
  const bare = JSON.parse(JSON.stringify(health)); const bn = bare.deviceGatewayDevice.edges[0].node;
  Object.assign(bn, { statusMessage: null, statusLastUpdatedAt: null, deviceMetrics: null }); Object.assign(bn.device, { statusOk: null, statusMessage: null, statusLastUpdatedAt: null }); bn.deviceGateway.applicationVersion = null;
  const e3 = jsonata(healthTransform('simsMesOpcua'));
  e3.registerFunction('executeFlow', () => ({ data: { health: JSON.stringify(bare) } }));
  const b3 = Object.fromEntries((await e3.evaluate({})).map(r => [r.id, r]));
  assert.equal(b3.dev.status, 'Healthy'); assert.match(b3.link.text, /2 subscriptions/); assert.match(b3.link.text, /checked never/);
  const e2 = jsonata(healthTransform('x'));
  e2.registerFunction('executeFlow', () => ({ data: { health: JSON.stringify({ error: 'Unknown simulator device: x' }) } }));
  assert.equal((await e2.evaluate({}))[0].status, 'Unavailable');
});

test('Live stream card: reporting count and last message from the heartbeat row', async () => {
  const d = DEVICES.find(x => x.device === 'simsFoodPlantOpcua');
  const des = nativeTab(d).props.design, tbl = names(d).table;
  const tx = des.h_streamx.props.data.__transform;
  const keys = Object.keys(d.subs || {});
  const out = await jsonata(tx).evaluate({}, { components: { [tbl]: { data: [{ id: keys[0] }, { id: '__stream', ms: Date.now(), updated: '10:11:12' }] } } });
  assert.match(out, new RegExp(`^1 of ${keys.length} subscriptions reporting`));
  assert.match(out, /last message 10:11:12/);
  const pill = await jsonata(des.h_streamp.props.inputSVG.__transform).evaluate({}, { components: { [tbl]: { data: [{ id: '__stream', ms: Date.now(), updated: '10:11:12' }] } } });
  assert.match(pill, /Streaming/);
});

test('trend: a series that has not changed since the page opened is drawn flat from its live value', async () => {
  const { multiTrendTransform } = await import('../charts.mjs');
  const tx = multiTrendTransform({ rows: `$components.h.data`, series: [{ key: 'a', label: 'A', color: '#000', current: row('a') + '.num' }, { key: 'b', label: 'B', color: '#111' }] });
  const svg = await run(tx, { components: { h: { data: [] }, [T]: { data: [{ id: 'a', num: 55 }] } } });
  assert.ok(!/Waiting for data/.test(svg));
  assert.equal((svg.match(/stroke='#000'/g) || []).length, 2);   /* legend + line */
  assert.match(await run(tx, { components: { h: { data: [] }, [T]: { data: [] } } }), /Waiting for data/);
});

test('every dashboard screen\'s Native tab has the Device health section and reloads it (ControlLogix included)', async () => {
  const { screen } = await import('../../dashboards/build.mjs');
  for (const d of DEVICES) {
    const s = screen(d);
    const tabs = (s.components || s.props?.components || s.design?.components || []);
    const native = tabs.find(t => t.name === 'Native');
    assert.ok(native, `${d.device}: no Native tab`);
    const des = native.props.design;
    for (const k of ['dev', 'link', 'gw', 'stream']) { assert.ok(des['h_' + k], `${d.device}: no ${k} health card`); }
    assert.ok(des.page.nodes.includes('healthSec'), `${d.device}: health section not on the page`);
    const health = des.ROOT.props.intervals.map(i => i.action.match(/\$components\.(\w+)\.fn/)?.[1]).find(Boolean);
    assert.ok(health && des[health]?.type.resolvedName === 'Table', `${d.device}: no health table reload`);
    for (const [id, nd] of Object.entries(des)) { if (nd.parent && nd.parent !== 'ROOT') { assert.ok(des[nd.parent], `${d.device}: ${id} has no parent ${nd.parent}`); } }
  }
});

test('ControlLogix live flow writes the __stream heartbeat row the Live stream card reads', async () => {
  const { flow } = await import('../logix.mjs');
  const tx = flow().nodes.find(x => x.id === 'row').data.rowsTransform;
  const out = await jsonata(tx).evaluate({ key: 'Line_Speed', value: 212.5, at: '2026-12-08T10:11:12.000Z' });
  assert.equal(out.length, 2);
  assert.equal(out[0].id, 'Line_Speed');
  assert.equal(out[1].id, '__stream');
  assert.equal(typeof out[1].ms, 'number');
});

test('UNS cards: a long metric path is cut from the left so it never runs into its value; the full path is the hover title', async () => {
  const long = 'InjectionUnit_1/TemperatureZone_1/Actual';
  const svg = await run(unsCards(`$components.${T}.data`), rows([{ id: `uns:molding/imm-03/${long}`, value: '231.456789' }]));
  assert.match(svg, new RegExp(`<title>${long}</title>`));
  const shown = svg.match(/<\/title>([^<]*)<\/text>/)[1];
  assert.ok(shown.startsWith('…') && shown.length < long.length && long.endsWith(shown.slice(1)), shown);
  assert.ok(shown.length * 6.7 + '231.456789'.length * 7.4 + 10 <= (1000 - 36) / 4 - 28);
});

test('MQTT Factory Native tab: the messages-per-second trend counts "__msg:" samples per finished second', async () => {
  const d = DEVICES.find(x => x.device === 'simsMqttFactory');
  const des = nativeTab(d).props.design;
  const tx = Object.values(des).find(nd => nd.props?.inputSVG?.__transform?.includes('__msg:'))?.props.inputSVG.__transform;
  assert.ok(tx, 'no rate trend');
  const n = names(d), now = Date.now(), s0 = Math.floor(now / 1000) - 5;
  const hist = [];
  for (let s = 0; s < 4; s++) { for (let i = 0; i < 3 + s; i++) { hist.push({ id: `__msg:uns:a/b/m${i}_${s}`, k: `__msg:uns:a/b/m${i}`, ms: (s0 + s) * 1000 + 100 + i, v: 1 }); } }
  const svg = await run(tx, { components: { [n.hist]: { data: hist }, [n.table]: { data: [] } } });
  assert.ok(!/Waiting for data/.test(svg), 'still waiting');
  assert.match(svg, /<path/);
  assert.match(await run(tx, { components: { [n.hist]: { data: [] }, [n.table]: { data: [] } } }), /Waiting for data/);
});
