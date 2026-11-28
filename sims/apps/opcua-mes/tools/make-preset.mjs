#!/usr/bin/env node
/*
 * Generates presets/mes-plant.json (the default MES): 4 work centers, 20 job order slots, the
 * dispatch block, shift and info variables, the MES master data in settings, alarms and scenarios.
 * Run after changing the layout:  node tools/make-preset.mjs
 */
import fs from 'node:fs';

const WCS = [
  { id: 'WC-MIX01', key: 'MIX01', name: 'Batch mixing', kind: 'batch', idealRatePerMin: 40, scrapRate: 0.01, mtbfMin: 90, mttrMin: 6, items: ['SAUCE-TOM-5L', 'SAUCE-BBQ-5L'] },
  { id: 'WC-FILL01', key: 'FILL01', name: 'Filling line 1', kind: 'line', idealRatePerMin: 120, scrapRate: 0.015, mtbfMin: 45, mttrMin: 4, items: ['JAR-TOM-500G', 'JAR-BBQ-500G'] },
  { id: 'WC-PACK01', key: 'PACK01', name: 'Case packing', kind: 'line', idealRatePerMin: 20, scrapRate: 0.005, mtbfMin: 60, mttrMin: 3, items: ['CASE-TOM-12', 'CASE-BBQ-12'] },
  { id: 'WC-ASSY01', key: 'ASSY01', name: 'Gift-box assembly', kind: 'cell', idealRatePerMin: 8, scrapRate: 0.02, mtbfMin: 120, mttrMin: 8, items: ['GIFT-DUO'] }
];
const ITEMS = [
  { id: 'SAUCE-TOM-5L', description: 'Tomato sauce bulk, 5 L', uom: 'L', materialClass: 'Intermediate', workMaster: 'WM-MIX-TOM r3' },
  { id: 'SAUCE-BBQ-5L', description: 'BBQ sauce bulk, 5 L', uom: 'L', materialClass: 'Intermediate', workMaster: 'WM-MIX-BBQ r2' },
  { id: 'JAR-TOM-500G', description: 'Tomato sauce jar 500 g', uom: 'ea', materialClass: 'FinishedGood', workMaster: 'WM-FILL-500G r5' },
  { id: 'JAR-BBQ-500G', description: 'BBQ sauce jar 500 g', uom: 'ea', materialClass: 'FinishedGood', workMaster: 'WM-FILL-500G r5' },
  { id: 'CASE-TOM-12', description: 'Case of 12 tomato jars', uom: 'case', materialClass: 'FinishedGood', workMaster: 'WM-PACK-12 r1' },
  { id: 'CASE-BBQ-12', description: 'Case of 12 BBQ jars', uom: 'case', materialClass: 'FinishedGood', workMaster: 'WM-PACK-12 r1' },
  { id: 'GIFT-DUO', description: 'Gift box, tomato + BBQ', uom: 'ea', materialClass: 'FinishedGood', workMaster: 'WM-GIFT r1' }
];
const MATERIALS = {
  'SAUCE-TOM-5L': [{ materialDefinitionID: 'RM-TOMATO-PASTE', perUnit: 0.62, uom: 'kg' }, { materialDefinitionID: 'RM-SUGAR', perUnit: 0.05, uom: 'kg' }],
  'SAUCE-BBQ-5L': [{ materialDefinitionID: 'RM-TOMATO-PASTE', perUnit: 0.4, uom: 'kg' }, { materialDefinitionID: 'RM-MOLASSES', perUnit: 0.12, uom: 'kg' }],
  'JAR-TOM-500G': [{ materialDefinitionID: 'SAUCE-TOM-5L', perUnit: 0.1, uom: 'L' }, { materialDefinitionID: 'PK-JAR-500', perUnit: 1, uom: 'ea' }, { materialDefinitionID: 'PK-LID-63', perUnit: 1, uom: 'ea' }],
  'JAR-BBQ-500G': [{ materialDefinitionID: 'SAUCE-BBQ-5L', perUnit: 0.1, uom: 'L' }, { materialDefinitionID: 'PK-JAR-500', perUnit: 1, uom: 'ea' }, { materialDefinitionID: 'PK-LID-63', perUnit: 1, uom: 'ea' }],
  'CASE-TOM-12': [{ materialDefinitionID: 'JAR-TOM-500G', perUnit: 12, uom: 'ea' }, { materialDefinitionID: 'PK-CASE-12', perUnit: 1, uom: 'ea' }],
  'CASE-BBQ-12': [{ materialDefinitionID: 'JAR-BBQ-500G', perUnit: 12, uom: 'ea' }, { materialDefinitionID: 'PK-CASE-12', perUnit: 1, uom: 'ea' }],
  'GIFT-DUO': [{ materialDefinitionID: 'JAR-TOM-500G', perUnit: 1, uom: 'ea' }, { materialDefinitionID: 'JAR-BBQ-500G', perUnit: 1, uom: 'ea' }, { materialDefinitionID: 'PK-GIFTBOX', perUnit: 1, uom: 'ea' }]
};
const OPERATORS = ['OP-1001 A. Garcia', 'OP-1002 B. Chen', 'OP-1003 C. Okafor', 'OP-1004 D. Novak', 'OP-1005 E. Silva', 'OP-1006 F. Haddad', 'OP-1007 G. Muller', 'OP-1008 H. Tanaka'];
const SLOTS = 20;

const tags = [];
const t = (id, path, dataType, extra = {}) => tags.push({ id, name: path.replace(/^MES\//, '').replace(/\//g, '.'), dataType, generator: { type: 'manual', value: dataType === 'string' ? '' : (dataType === 'bool' ? false : 0) }, address: { path }, ...extra });

/* info and shift (stay readable while the database is offline) */
t('Info_SystemName', 'MES/Info/SystemName', 'string', { description: 'MES instance name (the device name)', address: { path: 'MES/Info/SystemName', dbBacked: false } });
t('Info_DatabaseOnline', 'MES/Info/DatabaseOnline', 'bool', { address: { path: 'MES/Info/DatabaseOnline', dbBacked: false } });
t('Info_MesTime', 'MES/Info/MesTime', 'datetime', { description: 'MES clock (real time at time factor 1)', address: { path: 'MES/Info/MesTime', dbBacked: false } });
t('Info_JobOrderCount', 'MES/Info/JobOrderCount', 'uint16');
t('Info_RunningJobs', 'MES/Info/RunningJobs', 'uint16');
t('Shift_Name', 'MES/Shift/Name', 'string');
t('Shift_Crew', 'MES/Shift/Crew', 'string');
t('Shift_StartedAt', 'MES/Shift/StartedAt', 'datetime');

/* variable dispatch path (for clients that cannot call methods with structures) */
const D = (id, field, dataType, extra = {}) => t('Dispatch_' + id, 'MES/Dispatch/' + field, dataType, { ...extra, address: { path: 'MES/Dispatch/' + field, dbBacked: false } });
D('Request', 'Request', 'string', { writable: true, description: 'Write JSON: {"command":"StoreAndStart","jobOrder":{"jobOrderID":"WO-1","item":"JAR-TOM-500G","quantity":600,"workCenter":"WC-FILL01","priority":5}} or {"command":"Abort","jobOrderID":"WO-1"}' });
D('StartJobOrderID', 'StartJobOrderID', 'string', { writable: true, description: 'Write a job order id: Start (release) it' });
D('StopJobOrderID', 'StopJobOrderID', 'string', { writable: true, description: 'Write a job order id: Stop it' });
D('CancelJobOrderID', 'CancelJobOrderID', 'string', { writable: true, description: 'Write a job order id: Cancel it (not started yet)' });
D('ReturnStatus', 'ReturnStatus', 'uint64', { description: 'ISA-95 ReturnStatus bitmap of the last dispatch (1 = OK)' });
D('ResultText', 'ResultText', 'string');
D('LastJobOrderID', 'LastJobOrderID', 'string');
D('Seq', 'Seq', 'uint32', { description: 'Counts handled dispatch writes' });

/* work centers */
for (const w of WCS) {
  const p = `MES/WorkCenters/${w.id}/`;
  const W = (field, dataType, extra = {}) => t(`${w.key}_${field}`, p + field, dataType, extra);
  W('Name', 'string', { generator: { type: 'constant', value: w.name } });
  W('State', 'string', { description: 'Idle | Running | Down' });
  W('Running', 'bool');
  W('CurrentJobOrderID', 'string');
  W('CurrentItem', 'string');
  W('CurrentLot', 'string');
  W('CurrentOperator', 'string');
  W('QtyPlanned', 'uint32', { unit: w.id === 'WC-MIX01' ? 'L' : 'ea' });
  W('QtyGood', 'uint32', { unit: w.id === 'WC-MIX01' ? 'L' : 'ea' });
  W('QtyScrap', 'uint32', { unit: w.id === 'WC-MIX01' ? 'L' : 'ea' });
  W('IdealRate', 'float32', { unit: 'per min', generator: { type: 'constant', value: w.idealRatePerMin } });
  W('RunTime', 'float64', { unit: 's', decimals: 0 });
  W('DownTime', 'float64', { unit: 's', decimals: 0 });
  W('Availability', 'float32', { unit: '%', range: { min: 0, max: 100 }, decimals: 1 });
  W('Performance', 'float32', { unit: '%', range: { min: 0, max: 100 }, decimals: 1 });
  W('Quality', 'float32', { unit: '%', range: { min: 0, max: 100 }, decimals: 1 });
  W('OEE', 'float32', { unit: '%', range: { min: 0, max: 100 }, decimals: 1, alarms: [{ type: 'lo', limit: 55, deadband: 3, delayS: 300, severity: 400, text: `${w.id} OEE below 55 %`, code: `OEE_LO_${w.key}` }] });
}

/* job order slots: a job keeps its slot until it is cleared, cancelled or archived */
for (let i = 1; i <= SLOTS; i++) {
  const n = String(i).padStart(2, '0');
  const p = `MES/JobOrders/Slot${n}/`;
  const J = (field, dataType, extra = {}) => t(`Job${n}_${field}`, p + field, dataType, extra);
  J('JobOrderID', 'string');
  J('ItemID', 'string');
  J('Description', 'string');
  J('WorkCenter', 'string');
  J('State', 'string', { description: 'NotAllowedToStart | AllowedToStart | Running | Interrupted.Held | Interrupted.Suspended | Ended.Completed | Ended.Closed | Aborted (empty = free slot)' });
  J('StateNumber', 'uint32', { description: 'ISA-95 top state number 1..6 (0 = free slot)' });
  J('Priority', 'int16');
  J('QtyPlanned', 'uint32');
  J('QtyGood', 'uint32');
  J('QtyScrap', 'uint32');
  J('Progress', 'float32', { unit: '%', range: { min: 0, max: 100 }, decimals: 1 });
  J('ScheduledStart', 'datetime');
  J('ScheduledEnd', 'datetime');
  J('ActualStart', 'datetime');
  J('ActualEnd', 'datetime');
  J('LotID', 'string');
}

const alarms = [
  { id: 'DB_OFFLINE', code: 'MES-DB-001', text: 'MES database offline (variables BadResourceUnavailable, methods refuse)', severity: 900, category: 'system' },
  ...WCS.map(w => ({ id: `MATERIAL_SHORTAGE_${w.key}`, code: `MES-MAT-${w.key}`, text: `Material shortage at ${w.id} (running job held, starts refused)`, severity: 600, category: 'material' })),
  ...WCS.map(w => ({ id: `WC_DOWN_${w.key}`, code: `MES-WC-${w.key}`, text: `${w.id} down (unplanned stop)`, severity: 500, category: 'equipment' }))
];

const preset = {
  title: 'On-premise MES (ISA-95 Job Control)',
  description: 'An MES with 4 work centers and a rolling schedule of about 20 job orders, exposing OPC 10031-4 Job Control in the Machinery Job Management layout, plus plain variables and a variable dispatch path.',
  device: {
    name: 'MES-DETROIT-01', description: 'Plant MES application server',
    identity: { manufacturer: 'plant-sims', productName: 'Plant MES', productUri: 'urn:plant-sims:mes', softwareVersion: '9.2.1', buildNumber: '9.2.1.4410' },
    updateMs: 1000, timeFactor: 1, seed: '20261128', run: 'run'
  },
  model: { initial: 'Online', states: { Online: {} } },
  groups: [],
  tags,
  alarms,
  scenarios: [
    { id: 'database-outage', name: 'Database outage (2 min)', description: 'Every MES variable reads BadResourceUnavailable and every method answers "Unable to accept" + bit 35, then it recovers.',
      steps: [{ atS: 0, action: 'alarm', id: 'DB_OFFLINE' }, { atS: 120, action: 'clearAlarm', id: 'DB_OFFLINE' }] },
    { id: 'material-shortage-fill', name: 'Material shortage on the filling line', description: 'The running job on WC-FILL01 goes Interrupted.Held for 5 simulated minutes; Resume is refused meanwhile.',
      steps: [{ atS: 0, action: 'alarm', id: 'MATERIAL_SHORTAGE_FILL01' }, { atS: 300, action: 'clearAlarm', id: 'MATERIAL_SHORTAGE_FILL01' }] },
    { id: 'rush-order', name: 'Rush order through the dispatch path', description: 'Writes a StoreAndStart request for a priority-9 job on WC-PACK01.',
      steps: [{ atS: 0, action: 'write', tag: 'Dispatch_Request', value: '{"command":"StoreAndStart","jobOrder":{"jobOrderID":"WO-RUSH-001","item":"CASE-TOM-12","quantity":120,"workCenter":"WC-PACK01","priority":9,"description":"Rush order for key account"}}' }] },
    { id: 'slow-mes', name: 'Slow MES (3 s replies, 2 min)', description: 'Every service request is delayed by about 3 s.',
      steps: [{ atS: 0, action: 'fault', fault: { target: 'device', type: 'latency', params: { ms: 3000, jitterMs: 500 }, durationS: 120 } }] },
    { id: 'network-flap', name: 'Network flap (2 min)', description: '10 s up / 5 s down: sessions drop and clients must reconnect.',
      steps: [{ atS: 0, action: 'fault', fault: { target: 'device', type: 'flap', params: { upS: 10, downS: 5 }, durationS: 120 } }] }
  ],
  randomFaults: [],
  settings: {
    resourcePath: '/UA/MES', security: 'none', allowAnonymous: true, username: '', password: '',
    maxJobOrders: SLOTS, autoStart: true, autoSchedule: true, methodDelayMs: 0,
    workCenters: WCS.map(({ key, ...w }) => w), items: ITEMS, materials: MATERIALS, operators: OPERATORS,
    shifts: [{ name: 'Day', startHour: 6, crew: 'A' }, { name: 'Swing', startHour: 14, crew: 'B' }, { name: 'Night', startHour: 22, crew: 'C' }]
  }
};

fs.writeFileSync(new URL('../presets/mes-plant.json', import.meta.url), JSON.stringify(preset, null, 2) + '\n');
console.log(`presets/mes-plant.json: ${tags.length} tags, ${alarms.length} alarms, ${preset.scenarios.length} scenarios`);
