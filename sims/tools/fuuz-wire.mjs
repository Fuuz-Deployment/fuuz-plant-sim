#!/usr/bin/env node
/*
 * fuuz-wire.mjs: connect the equipment simulators to the paired plant-sim Fuuz gateway, for acceptance.
 *
 *   node tools/fuuz-wire.mjs                     DRY RUN: checks the sims and the plan (no tenant needed)
 *   node tools/fuuz-wire.mjs --apply             devices (active) → gateway links → subscriptions
 *   node tools/fuuz-wire.mjs --teardown [--apply] remove exactly what this tool creates (ids starting sims.)
 *   node tools/fuuz-wire.mjs --emit <dir>       write the create mutations + variables as files, for a GraphQL
 *                                               console such as Fuuz's API Explorer (no tenant credentials needed)
 *   options: --only <device id[,id…]> --gateway <id> (default sims-gateway)
 *
 * Five devices, the ones the gateway has drivers for (it has no S7 or MTConnect driver):
 *   simsFoodPlantOpcua (opcuaClient)  simsMesOpcua (opcuaClient)  simsLogixL83e (ethernetIpPlc)
 *   simsRobotModbus (modbusTCP)       simsMqttFactory (mqttClient)
 * Each gets a representative set of subscriptions (not every tag: the gateway opens one OPC UA session
 * per data point), chosen from the running sim's own tag list (GET /api/tags on its UI port).
 *
 * Tenant: FUUZ_API_URL + FUUZ_API_KEY from the environment or ../docker/.env (gitignored). The key is
 * never printed. Same safety rules as tools/fuuz-connect.mjs (edge/PHASE0-PROBES.md): subscriptions are
 * only CREATED, never upserted; every topic is checked in the create response and a null-topic row is
 * deleted at once and the run stops; devices are created active before any subscription; re-runs keep
 * existing ids. Manifest: ../edge/state/sims-wire-<gateway>.json (gitignored).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { factoryDevices } from './fuuz-wire-factories.mjs';
import { extraDevices } from './fuuz-wire-extra.mjs';
import { amrDevices } from './fuuz-wire-amr.mjs';
import { omronDevices } from './fuuz-wire-omron.mjs';
import { bmsDevices } from './fuuz-wire-bms.mjs';
import { lineDevices } from './fuuz-wire-lines.mjs';
import { engineDevices } from './fuuz-wire-engine.mjs';
import { modbusDevice, MODBUS_BLOCKS, modbusSubscription } from '../apps/ai-datacenter/fuuz/build.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SIMS = path.resolve(HERE, '..');
const REPO = path.resolve(SIMS, '..');
const argv = process.argv.slice(2);
const has = f => argv.includes(f);
const opt = (f, d) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : d);
const APPLY = has('--apply');
const TEARDOWN = has('--teardown');
const ONLY = opt('--only', null);
const EMIT = opt('--emit', null);
const GATEWAY = opt('--gateway', 'sims-gateway');
const PREFIX = 'sims.';

/* ── the plan ──────────────────────────────────────────────────────────────────────────────── */

const ui = port => `http://localhost:${port}`;
const getJson = async url => { const r = await fetch(url, { signal: AbortSignal.timeout(15000) }); if (!r.ok) { throw new Error(url + ' → HTTP ' + r.status); } return r.json(); };
const pick = (tags, patterns) => {
  const out = [];
  for (const rx of patterns) { const t = tags.find(x => rx.test(x.id) && !x.arrayLength && !out.includes(x)); if (t) { out.push(t); } }
  return out;
};
const LOGIX_TYPE = { bool: 'BOOL', int8: 'SINT', int16: 'INT', int32: 'DINT', int64: 'LINT', uint16: 'UINT', float32: 'REAL', float64: 'REAL', string: 'STRING' };
const sub = (device, key, name, type, configuration, description) => ({
  id: `${PREFIX}${device}.${key}`.replace(/[^A-Za-z0-9._-]/g, '_'), name, description,
  deviceGatewayDeviceId: `${GATEWAY}.${device}`, deviceSubscriptionTypeId: type,
  updateFrequencySeconds: 1, publishLocalOnly: false, configuration
});

export const DEVICES = [
  {
    id: 'simsFoodPlantOpcua', name: 'sims: OPC UA food plant', driver: 'opcuaClient', uiPort: 7011, opcuaPort: 4841,
    configuration: { endpoint: 'opc.tcp://host.docker.internal:4841/UA/FoodPlant', applicationName: 'FuuzDeviceGateway', securityMode: 'None', securityPolicy: 'None' },
    async subscriptions(tags, settings) {
      const ent = settings.enterprise || settings.enterpriseCode || 'ENT-ACME';
      const site = settings.site || settings.siteCode || 'SITE-DETROIT';
      const chosen = pick(tags, [/^HTST_HoldTemp/i, /^HTST_.*Flow/i, /^HTST_.*Divert/i, /^CIP_.*Phase/i, /^CIP_.*Conduct/i, /^FIL.*StateCurrent/i, /^FIL.*ProdProcessed/i, /^CW.*Weight/i, /^MD.*Reject/i, /^COLD.*Temp/i, /^SILO1.*Level|^SIL.*Level/i, /^RCV_MilkTemp/]);
      return chosen.map(t => ({ t, row: sub(this.id, t.id, t.address.path, 'nodeValues', { nodes: [`ns=1;s=${ent}/${site}/${t.address.path}`], storeAndForward: false, continuousValues: true }, `food plant ${t.id} (${t.dataType}${t.unit ? ', ' + t.unit : ''})`) }));
    }
  },
  {
    id: 'simsMesOpcua', name: 'sims: OPC UA MES', driver: 'opcuaClient', uiPort: 7012, opcuaPort: 4842,
    configuration: { endpoint: 'opc.tcp://host.docker.internal:4842/UA/MES', applicationName: 'FuuzDeviceGateway', securityMode: 'None', securityPolicy: 'None' },
    async subscriptions(tags) {
      const chosen = pick(tags, [/^Info_DatabaseOnline/, /^Info_JobOrderCount/, /^Info_MesTime/, /^MIX01_State/, /^MIX01_JobOrderID|^MIX01_Job/, /^MIX01_QtyGood/, /^MIX01_QtyScrap/, /^MIX01_OEE/, /^FILL01_QtyGood/, /^FILL01_OEE/, /^Shift_Name|^Shift_/, /^Job01_State/, /^Job01_WorkCenter/]);
      return chosen.map(t => ({ t, row: sub(this.id, t.id, t.address.path, 'nodeValues', { nodes: [`ns=1;s=${t.address.path}`], storeAndForward: false, continuousValues: true }, `MES ${t.id} (${t.dataType})`) }));
    }
  },
  {
    id: 'simsLogixL83e', name: 'sims: ControlLogix 1756-L83E', driver: 'ethernetIpPlc', uiPort: 7031,
    configuration: { ip: '198.18.0.31', slot: 0, scanRateSeconds: 1 },  /* the L83E's own fixed address on this computer (the driver takes no port and dials 44818; see fuuz/README.md) */
    async subscriptions(tags) {
      const ok = tags.filter(t => LOGIX_TYPE[t.dataType] && !t.arrayLength && t.address?.tagPath && !/\[/.test(t.address.tagPath));
      /* the fast scan group (1 s); the set point and recipe are on simsLogixL83eSlow (10 s) */
      const chosen = pick(ok, [/^Line_State$/, /^Line_Speed$/, /^Line_.*Count/, /^Line_StateText/, /Motor.*Amps|^M\d.*Amps/i, /Motor.*Running|^M\d.*Run/i, /^AlarmCode/i, /^HMI_Start/i, /^Program_|^Prog/i, /^AI_Eng/]);
      return chosen.map(t => {
        const m = /^Program:([^.]+)\.(.+)$/.exec(t.address.tagPath);
        const configuration = { tag: m ? m[2] : t.address.tagPath, type: LOGIX_TYPE[t.dataType], storeAndForward: false, continuousValues: true };
        if (m) { configuration.scope = m[1]; }
        return { t, row: sub(this.id, t.id, t.address.tagPath, 'tagValues', configuration, `Logix ${t.address.tagPath} (${LOGIX_TYPE[t.dataType]})`) };
      });
    }
  },
  {
    /* The same PLC as a second device. The driver reads every tag of a device as one group at the device's scanRateSeconds
       and publishes only changes, so a separate device is how tags get a different scan rate. */
    id: 'simsLogixL83eSlow', name: 'sims: ControlLogix 1756-L83E (slow scan)', driver: 'ethernetIpPlc', uiPort: 7031,
    configuration: { ip: '198.18.0.31', slot: 0, scanRateSeconds: 10 },
    async subscriptions(tags) {
      const chosen = pick(tags.filter(t => LOGIX_TYPE[t.dataType] && !t.arrayLength && t.address?.tagPath), [/^Line_SpeedSP$/, /^Recipe_Name$/]);
      /* subscription names are unique in a tenant, and the fast device may already have these tags: the name says which group */
      return chosen.map(t => ({ t, row: { ...sub(this.id, t.id, `${t.address.tagPath} (slow scan)`, 'tagValues', { tag: t.address.tagPath, type: LOGIX_TYPE[t.dataType], storeAndForward: false, continuousValues: true }, `Logix ${t.address.tagPath} (${LOGIX_TYPE[t.dataType]}), slow scan group`), updateFrequencySeconds: 10 } }));
    }
  },
  {
    id: 'simsRobotModbus', name: 'sims: FANUC R-30iB Plus (Modbus TCP)', driver: 'modbusTCP', uiPort: 7061,
    configuration: { host: 'host.docker.internal', port: 5502, scanRateSeconds: 1 },
    async subscriptions() {
      /* blocks, as an integrator would read them (FANUC fixed tables, 0-based wire addresses) */
      const blocks = [
        ['UO', 'Discrete Input', 21000, 20, 'UO[1..20] robot status (CMDENBL, SYSRDY, PROGRUN, PAUSED, HELD, FAULT …)'],
        ['UI', 'Discrete Input', 20000, 18, 'UI[1..18] remote inputs as the robot sees them'],
        ['R_int', 'Holding Register', 0, 10, 'R[1..10] as int16 ($SNPX_ASG 1): cycle count, cycle time, good, rejected …'],
        ['R_float', 'Holding Register', 100, 20, 'R[1..10] as float32, low word first ($SNPX_ASG 2)'],
        ['GI', 'Input Register', 0, 4, 'GI[1..4] group inputs'],
        ['ALM1', 'Holding Register', 3000, 20, 'ALM[1] active alarm record, first 20 words (facility, number, severity …)']
      ];
      return blocks.map(([key, registerType, address, length, d]) => ({ t: { id: key }, row: sub(this.id, key, `${registerType} ${address}+${length}`, 'modbusValues', { address, length, registerType, swapEndianness: false, storeAndForward: false, continuousValues: true }, d) }));
    }
  },
  {
    id: 'simsMqttFactory', name: 'sims: MQTT factory (UNS + Sparkplug)', driver: 'mqttClient', uiPort: 7051,
    configuration: { brokerUrl: 'mqtt://mqtt-broker:1883' },
    async subscriptions() {
      return [
        { t: { id: 'uns' }, row: sub(this.id, 'uns', 'acme/detroit/#', 'mqttTopics', { topics: ['acme/detroit/#'], storeAndForward: false, continuousValues: false, payloadEncoding: 'json' }, 'UNS JSON: every metric of every device, ~100 messages per 10 s') },
        { t: { id: 'sparkplug' }, row: sub(this.id, 'sparkplug', 'spBv1.0/#', 'mqttTopics', { topics: ['spBv1.0/#'], storeAndForward: false, continuousValues: false }, 'Sparkplug B, raw (Fuuz mqttClient passes the protobuf payload as base64)') }
      ];
    }
  }
];

/* AI data center pod (apps/ai-datacenter): the EPMS / BMS gateway over Modbus TCP, unit 1, 9 register blocks. Defined in its
   package build (apps/ai-datacenter/fuuz/build.mjs), which also holds the HTTP side (Prometheus poll flow, ingest server). */
DEVICES.push({ ...modbusDevice(), uiPort: 7081, async subscriptions() { return MODBUS_BLOCKS.map(b => ({ t: { id: b.key }, row: modbusSubscription(b) })); } });

/* the four factory simulators (tools/fuuz-wire-factories.mjs) */
DEVICES.push(...factoryDevices(sub));

/* the energy simulator (tools/fuuz-wire-extra.mjs) */
DEVICES.push(...extraDevices(sub));

/* the AMR fleet (tools/fuuz-wire-amr.mjs) */
DEVICES.push(...amrDevices(sub));
/* the Omron controller simulator (tools/fuuz-wire-omron.mjs) */
DEVICES.push(...omronDevices(sub));
/* the building management system simulator (tools/fuuz-wire-bms.mjs) */
DEVICES.push(...bmsDevices(sub));
/* the coil processing plant and the e-coat line (tools/fuuz-wire-lines.mjs) */
DEVICES.push(...lineDevices(sub));
/* the plant-sim engine on this computer, one device per shipped plant type (fuuz-wire-engine.mjs) */
DEVICES.push(...engineDevices(sub));

/* dry-run checks against the running sims (host ports) */
async function checkOpcua(port, nodeIds, resourcePath) {
  /* only these live checks need an OPC UA client, so it is not a dependency of sims/: npm i --no-save node-opcua */
  const { OPCUAClient, AttributeIds } = await import('node-opcua').catch(() => { throw new Error('node-opcua is not installed: npm i --no-save node-opcua (from sims/)'); });
  const c = OPCUAClient.create({ endpointMustExist: false, connectionStrategy: { maxRetry: 1 } });
  const url = `opc.tcp://localhost:${port}`;
  await c.connect(url + (resourcePath || (port === 4841 ? '/UA/FoodPlant' : '/UA/MES')));
  const s = await c.createSession();
  const res = await s.read(nodeIds.map(nodeId => ({ nodeId, attributeId: AttributeIds.Value })));
  await s.close(); await c.disconnect();
  return res.map(r => r.statusCode.name);
}

/* ── tenant ─────────────────────────────────────────────────────────────────────────────────── */

function tenant() {
  let url = process.env.FUUZ_API_URL, key = process.env.FUUZ_API_KEY;
  const envFile = path.join(REPO, 'docker', '.env');
  if ((!url || !key) && fs.existsSync(envFile)) {
    for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
      const m = /^\s*(FUUZ_API_URL|FUUZ_API_KEY)\s*=\s*(.*)\s*$/.exec(line);
      if (m && m[1] === 'FUUZ_API_URL' && !url) { url = m[2].replace(/^["']|["']$/g, ''); }
      if (m && m[1] === 'FUUZ_API_KEY' && !key) { key = m[2].replace(/^["']|["']$/g, ''); }
    }
  }
  if (!url || !key) { return null; }
  return { base: url.replace(/\/$/, ''), auth: 'Bearer ' + key.replace(/^Bearer\s+/i, '') };
}
let T = null;
async function gql(query, variables = {}) {
  const r = await fetch(T.base + '/application', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: T.auth }, body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(60000) });
  const text = await r.text();
  let j; try { j = JSON.parse(text); } catch { throw new Error('HTTP ' + r.status + ' ' + text.slice(0, 200)); }
  if (j.errors) { throw new Error(JSON.stringify(j.errors).slice(0, 600)); }
  return j.data;
}
const createRows = (M, rows, fields = 'id') => gql(`mutation($p:[${M}CreatePayloadInput!]!){ create${M}(payload:$p){ ${fields} } }`, { p: rows.map(create => ({ create })) }).then(d => d['create' + M]);
const deleteIds = (M, ids) => (ids.length ? gql(`mutation($p:[${M}DeletePayloadInput!]!){ delete${M}(payload:$p){ id } }`, { p: ids.map(id => ({ where: { id } })) }).then(d => d['delete' + M]) : []);

/* ── main ───────────────────────────────────────────────────────────────────────────────────── */

async function main() {
  const log = (...a) => console.log(...a);
  const devices = DEVICES.filter(d => !ONLY || ONLY.split(',').includes(d.id));
  T = tenant();

  /* 1. plan from the running sims, with checks */
  const plan = [];
  for (const d of devices) {
    const tags = d.uiPort ? await getJson(ui(d.uiPort) + '/api/tags').catch(e => { log(`${d.id}: sim not reachable on :${d.uiPort} (${e.message})`); return null; }) : [];
    if (tags === null) { process.exit(2); }
    const settings = d.uiPort ? await getJson(ui(d.uiPort) + '/api/settings').catch(() => ({})) : {};
    const subs = await d.subscriptions(tags, settings);
    let check = '';
    if (d.opcuaPort) {
      const st = await checkOpcua(d.opcuaPort, subs.map(s => s.row.configuration.nodes[0]), d.opcuaPath);
      const bad = subs.filter((s, i) => st[i] !== 'Good').map((s, i) => s.row.configuration.nodes[0] + '=' + st[i]);
      check = bad.length ? `  !! ${bad.length} node(s) not Good: ${bad.join(', ')}` : '  (every node read Good from the sim)';
      if (bad.length) { process.exitCode = 4; }
    }
    plan.push({ d, subs });
    log(`${d.id} (${d.driver}) ${JSON.stringify(d.configuration)}\n  ${subs.length} subscriptions: ${subs.map(s => s.row.name).join(' | ')}${check}`);
  }
  const total = plan.reduce((n, p) => n + p.subs.length, 0);
  log(`\nplan: ${plan.length} devices, ${plan.length} gateway links, ${total} subscriptions on gateway ${GATEWAY}`);
  if (process.exitCode === 4) { log('stopping: fix the node ids first.'); return; }

  if (EMIT) {
    /* step 1: devices + gateway links (one document, executed in order); then one document per device's subscriptions */
    fs.mkdirSync(EMIT, { recursive: true });
    const deviceRows = plan.map(({ d }) => ({ create: { id: d.id, name: d.name, deviceDriverId: d.driver, active: true, statusSyncIntervalSeconds: 60, description: d.description || `Equipment simulator (sims/, ${d.driver}); created by sims/tools/fuuz-wire.mjs for acceptance.`, configuration: d.configuration } }));
    const linkRows = plan.map(({ d }) => ({ create: { id: `${GATEWAY}.${d.id}`, deviceGatewayId: GATEWAY, deviceId: d.id } }));
    const write = (name, doc, vars) => { fs.writeFileSync(path.join(EMIT, name + '.graphql'), doc + '\n'); fs.writeFileSync(path.join(EMIT, name + '.json'), JSON.stringify(vars) + '\n'); };
    write('01-devices-and-links', 'mutation($d:[DeviceCreatePayloadInput!]!,$l:[DeviceGatewayDeviceCreatePayloadInput!]!){ createDevice(payload:$d){ id } createDeviceGatewayDevice(payload:$l){ id } }', { d: deviceRows, l: linkRows });
    plan.forEach(({ d, subs }, i) => write(`${String(i + 2).padStart(2, '0')}-subscriptions-${d.id}`, 'mutation($p:[DeviceSubscriptionCreatePayloadInput!]!){ createDeviceSubscription(payload:$p){ id fullyQualifiedTopicName } }', { p: subs.map(x => ({ create: x.row })) }));
    log(`\nwrote ${plan.length + 1} mutation documents to ${EMIT} (run them in order; check every fullyQualifiedTopicName in the subscription results)`);
    return;
  }

  if (!T) { log('\nno tenant credentials (FUUZ_API_URL + FUUZ_API_KEY in the environment or docker/.env): dry run only.'); return; }

  /* 2. gateway health and existing rows */
  const gw = (await gql(`{ deviceGateway(where:{id:{_eq:"${GATEWAY}"}}, first:1){ edges { node { id applicationVersion statusOk statusLastUpdatedAt socketActive } } } }`)).deviceGateway.edges[0]?.node;
  if (!gw) { log(`gateway ${GATEWAY} is not paired on this tenant.`); process.exit(2); }
  log(`gateway ${gw.id} ${gw.applicationVersion}: statusOk ${gw.statusOk}, socketActive ${gw.socketActive}, last status ${gw.statusLastUpdatedAt}`);
  const ids = devices.map(d => d.id);
  const ex = await gql(`query($d:[ID!],$l:[ID!]){ device(where:{id:{_in:$d}}, first:100){ edges { node { id active } } }
    deviceGatewayDevice(where:{id:{_in:$l}}, first:100){ edges { node { id } } }
    deviceSubscription(where:{deviceGatewayDeviceId:{_in:$l}}, first:1000){ edges { node { id fullyQualifiedTopicName } } } }`, { d: ids, l: ids.map(i => `${GATEWAY}.${i}`) });
  const exDevices = new Map(ex.device.edges.map(e => [e.node.id, e.node]));
  const exLinks = new Set(ex.deviceGatewayDevice.edges.map(e => e.node.id));
  const exSubs = new Map(ex.deviceSubscription.edges.map(e => [e.node.id, e.node]));
  log(`existing: ${exDevices.size} devices, ${exLinks.size} links, ${exSubs.size} subscriptions`);

  if (TEARDOWN) {
    const subIds = [...exSubs.keys()].filter(i => i.startsWith(PREFIX));
    log(`teardown: ${subIds.length} subscriptions, ${exLinks.size} links, ${exDevices.size} devices`);
    if (!APPLY) { log('[DRY RUN] add --apply to remove them.'); return; }
    for (let i = 0; i < subIds.length; i += 25) { await deleteIds('DeviceSubscription', subIds.slice(i, i + 25)); }
    await deleteIds('DeviceGatewayDevice', [...exLinks]);
    await deleteIds('Device', [...exDevices.keys()]);
    log('teardown done.');
    return;
  }

  const nullTopic = [...exSubs.values()].filter(s => !s.fullyQualifiedTopicName).map(s => s.id);
  if (!APPLY) { log(`\n[DRY RUN] would create ${ids.filter(i => !exDevices.has(i)).length} devices, ${ids.filter(i => !exLinks.has(GATEWAY + '.' + i)).length} links, ${plan.flatMap(p => p.subs).filter(s => !exSubs.has(s.row.id)).length} subscriptions${nullTopic.length ? `, delete ${nullTopic.length} null-topic rows` : ''}. --apply to write.`); return; }

  /* 3. apply */
  if (nullTopic.length) { await deleteIds('DeviceSubscription', nullTopic); log('deleted pre-existing null-topic rows:', nullTopic.join(', ')); }
  const manifest = [];
  for (const { d, subs } of plan) {
    if (!exDevices.has(d.id)) { await createRows('Device', [{ id: d.id, name: d.name, deviceDriverId: d.driver, active: true, statusSyncIntervalSeconds: 60, description: d.description || `Equipment simulator (sims/, ${d.driver}); created by sims/tools/fuuz-wire.mjs for acceptance.`, configuration: d.configuration }]); log('created device', d.id); }
    const link = `${GATEWAY}.${d.id}`;
    if (!exLinks.has(link)) { await createRows('DeviceGatewayDevice', [{ id: link, deviceGatewayId: GATEWAY, deviceId: d.id }]); log('created link', link); }
    const todo = subs.map(s => s.row).filter(r => !exSubs.has(r.id));
    if (!todo.length) { continue; }
    const out = await createRows('DeviceSubscription', todo, 'id fullyQualifiedTopicName');
    const bad = out.filter(o => !o.fullyQualifiedTopicName).map(o => o.id);
    if (bad.length) { await deleteIds('DeviceSubscription', bad); log(`STOP: ${bad.length} subscription(s) came back with NO topic and were deleted at once: ${bad.join(', ')}`); process.exit(3); }
    manifest.push(...out.map(o => ({ ...o, device: d.id })));
    log(`${d.id}: created ${out.length} subscriptions, all with topics`);
  }
  const dir = path.join(REPO, 'edge', 'state');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `sims-wire-${GATEWAY}.json`);
  fs.writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), gateway: GATEWAY, devices: ids, subscriptions: manifest }, null, 1));
  log(`done: ${manifest.length} subscriptions created; manifest ${path.relative(process.cwd(), file)}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch(e => { console.error('ERROR', e.message); process.exit(1); });
}
