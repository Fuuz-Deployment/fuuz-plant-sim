/*
 * Mock plant catalogue for the console.
 *
 * Every plant the mock serves goes through contracts/lib/resolve.mjs, exactly as the real sim's
 * plants do, so codes, paths, node ids, counts and the tag list have the real shapes. Nothing here
 * re-derives a path.
 *
 *   example            contracts/fixtures (profile + archetypes + binding): the contract fixture
 *   steel-processing   synthetic, 3 areas / 12 WorkUnits, bound to mesIsa95 codes (existing + proposed)
 *   plastics-molding   synthetic, unbound (no binding file yet), to show the "unbound" card
 *   food-beverage      synthetic, bound to a proposed site, to show an all-proposed binding
 *
 * MOCK_CATALOG=1 also loads the real profiles/ and hierarchy/bindings/ (agents D/E) when present, so
 * wave 2 can preview real plant types without the sim. A profile that fails to resolve is skipped
 * with a warning rather than taking the mock down.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolvePlant, loadCatalog } from '../../contracts/lib/resolve.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PLANT_SIM_ROOT = path.join(HERE, '..', '..');
const FIX = path.join(PLANT_SIM_ROOT, 'contracts', 'fixtures');
const readJson = f => JSON.parse(fs.readFileSync(f, 'utf8'));

/* ── small builders for the synthetic archetypes (only what the resolver and the mock read) ── */
const num = (name, unit, lo, hi, extra = {}) => ({
  name, dataType: 'Double', unit, lo, hi, class: 'PROCESS', decimals: 1, deadband: (hi - lo) / 400, ...extra,
  behavior: { type: 'follow', target: 'running * ' + ((lo + hi) / 2), lagSec: 5 }
});
const ctr = (name, unit) => ({ name, dataType: 'UInt32', unit, class: 'COUNTER', push: '5m', behavior: { type: 'counter', on: 'cycle' } });
const fm = (id, name, category, extra = {}) => ({ id, name, category, onsetToPHours: 120, pfHours: 72, ...extra });
const al = (id, code, severity, text, trips = false) => ({ id, code, severity, text, trips });
const arch = (id, kind, name, signals, failureModes = [], alarms = []) => ({ id, kind, name, signals, failureModes, alarms });

const SYNTH_ARCHETYPES = [
  arch('ctlLine', 'machine', 'Cut-to-length line', [
    num('LineSpeed', 'm/min', 0, 90, { push: '5m' }), num('FeedError', 'mm', -2, 2, { decimals: 2 }),
    num('ServoTorque', '%', 0, 120), ctr('StackCount', 'pcs')
  ], [fm('servoFeedBacklash', 'Servo feed backlash', 'mechanical')], [al('feedErr', 'FEED_ERROR', 4, 'Feed length error high', true)]),
  arch('leveler', 'module', 'Precision leveler', [num('RollGap', 'mm', 0, 10, { decimals: 2 }), num('LevelingForce', 'kN', 0, 800)],
    [fm('levelerRollWear', 'Leveler work-roll wear', 'wear')]),
  arch('slitter', 'machine', 'Slitting line', [
    num('LineSpeed', 'm/min', 0, 300, { push: '5m' }), num('TensionKn', 'kN', 0, 60), ctr('Mults', 'mults')
  ], [fm('recoilerBearingWear', 'Recoiler bearing wear', 'bearing')], [al('tensionLoss', 'TENSION_LOSS', 4, 'Strip tension lost', true)]),
  arch('slitterHead', 'module', 'Slitter head', [num('ArborLoad', '%', 0, 120), num('KnifeCutKm', 'km', 0, 2000, { class: 'COUNTER' })],
    [fm('knifeWear', 'Slitter knife wear', 'tooling', { usageDriven: true })]),
  arch('recoiler', 'module', 'Recoiler', [num('Tension', 'kN', 0, 60), num('GearboxVibration', 'mm/s', 0, 20, { decimals: 2 }), num('BearingTemp', 'degC', 10, 110)],
    [fm('gearboxBearingWear', 'Gearbox bearing wear', 'bearing')]),
  arch('blankingPress', 'machine', 'Blanking press', [
    num('Spm', 'spm', 0, 60, { push: '5m' }), num('TonnageLF', 't', 0, 200), num('TonnageRF', 't', 0, 200),
    num('TonnageLR', 't', 0, 200), num('TonnageRR', 't', 0, 200), num('BrakeStopMs', 'ms', 0, 400), ctr('Strokes', 'strokes')
  ], [fm('brakeFade', 'Press brake fade', 'safety'), fm('dieWearImbalance', 'Die wear tonnage imbalance', 'tooling', { usageDriven: true })],
  [al('brakeTrip', 'BRAKE_TIME', 5, 'Brake stopping time over limit', true), al('tonnageHigh', 'TONNAGE_HIGH', 4, 'Corner tonnage high', true)]),
  arch('pressBrake', 'machine', 'CNC press brake', [num('Force', 't', 0, 220), num('RamPosition', 'mm', 0, 300), ctr('Bends', 'bends')],
    [fm('hydraulicPumpWear', 'Hydraulic pump wear', 'hydraulic')], [al('oilTemp', 'OIL_TEMP_HIGH', 3, 'Hydraulic oil temperature high')]),
  arch('compressor', 'machine', 'Rotary screw compressor', [
    num('DischargePressure', 'bar', 0, 12, { decimals: 2 }), num('Flow', 'm3/min', 0, 30), num('MotorKw', 'kW', 0, 160), num('OilTemp', 'degC', 10, 110)
  ], [fm('airEndBearingWear', 'Air-end bearing wear', 'bearing'), fm('filterLoading', 'Inlet filter loading', 'filter')], [al('highTemp', 'HIGH_TEMP', 4, 'Discharge temperature high', true)]),
  arch('hpu', 'machine', 'Hydraulic power unit', [
    num('Pressure', 'bar', 0, 250), num('OilTemp', 'degC', 10, 90), num('FilterDp', 'bar', 0, 5, { decimals: 2 }), num('CaseDrain', 'L/min', 0, 10, { decimals: 2 })
  ], [fm('hpuPumpWear', 'HPU pump wear', 'hydraulic'), fm('hpuFilterLoading', 'HPU filter loading', 'filter')], [al('lowLevel', 'OIL_LEVEL_LOW', 4, 'Reservoir level low', true)]),
  arch('powerMeter', 'machine', 'Main power meter', [num('Kw', 'kW', 0, 4000), num('PowerFactor', '', 0.5, 1, { decimals: 3 }), ctr('Kwh', 'kWh')]),
  arch('injectionMolder', 'machine', 'Injection moulding machine', [
    num('InjectionPressure', 'bar', 0, 2200), num('Cushion', 'mm', 0, 20, { decimals: 2 }), num('CycleTime', 's', 0, 90), num('ClampTonnage', 't', 0, 500), ctr('Shots', 'shots')
  ], [fm('checkRingWear', 'Check ring wear', 'wear'), fm('heaterBandFailure', 'Heater band failure', 'thermal')], [al('cushionLow', 'CUSHION_LOW', 4, 'Cushion below limit', true)]),
  arch('barrel', 'module', 'Barrel heating zones', [num('Zone1Temp', 'degC', 0, 320), num('Zone2Temp', 'degC', 0, 320), num('Zone3Temp', 'degC', 0, 320)]),
  arch('dryer', 'machine', 'Desiccant dryer', [num('DewPoint', 'degC', -60, 0), num('ProcessTemp', 'degC', 20, 140)], [fm('desiccantSaturation', 'Desiccant saturation', 'filter')]),
  arch('htst', 'machine', 'HTST pasteuriser', [num('HoldTemp', 'degC', 60, 80, { decimals: 2 }), num('FlowRate', 'L/min', 0, 400), { name: 'DivertValve', dataType: 'Boolean', class: 'STATE', behavior: { type: 'expr', expr: '0' } }],
    [fm('plateFouling', 'Plate heat-exchanger fouling', 'thermal')], [al('divert', 'DIVERT', 5, 'Flow diverted: hold temp below legal minimum', true)]),
  arch('filler', 'machine', 'Rotary filler', [num('FillWeight', 'g', 480, 520, { decimals: 1 }), num('Speed', 'cpm', 0, 400), ctr('Containers', 'pcs')],
    [fm('valveSealWear', 'Fill valve seal wear', 'wear')], [al('underfill', 'UNDERFILL', 4, 'Underfill rate high')]),
  arch('oven', 'machine', 'Tunnel oven', [num('Zone1Temp', 'degC', 0, 280), num('Zone2Temp', 'degC', 0, 280), num('BeltSpeed', 'm/min', 0, 6, { decimals: 2 })],
    [fm('burnerDegradation', 'Burner degradation', 'thermal')])
];

/* ── synthetic profiles ── */
const wu = (key, name, archetype, process, extra = {}, children = []) =>
  ({ key, level: 'WorkUnit', name, machine: { archetype, process, ...extra }, children });
const mod = (key, name, archetype) => ({ key, level: 'EquipmentModule', name, module: { archetype } });
const cell = (key, name, children) => ({ key, level: 'WorkCell', name, children });
const line = (key, name, children, level = 'ProductionLine') => ({ key, level, name, children });
const area = (key, name, children) => ({ key, level: 'Area', name, children });

const strip = (nominal, extra = {}) => ({ type: 'continuousStrip', nominalSpeed: nominal, pieceLengthM: { min: 2.4, max: 7.2 }, ...extra });
const cyclic = cpm => ({ type: 'cyclic', nominalCpm: cpm, partsPerCycle: 1 });
const flow = (rate, rateUnit) => ({ type: 'continuousFlow', nominalRate: rate, rateUnit });
const batch = () => ({ type: 'batch', phases: [{ name: 'Fill' }, { name: 'Heat', producing: true }, { name: 'Hold', producing: true }, { name: 'Cool' }] });
const mes = { mode: 'mesDriven', plc: { commands: true, countBatchPieces: 10, countBatchSec: 30 } };

const steelProfile = {
  id: 'steel-processing', name: 'Steel processing', version: '0.0.0-mock',
  description: 'MOCK. Coil processing: roll forming, cut-to-length, slitting, blanking and press brakes, with plant utilities. Coil lines are MES-driven.',
  card: { tagline: 'Coil lines driven by the MES, plus blanking, press brakes and utilities', icon: 'coil' },
  unitOfWork: { kind: 'coil', label: 'Coil', idPrefix: 'C-' },
  sizes: {
    S: { include: ['RF01', 'RF02', 'CTL01'], description: 'The 3 existing coil lines' },
    M: { include: '*', description: 'All 3 areas, 12 WorkUnits' }
  },
  tree: [
    area('ROLLFORM', 'Roll forming', [
      line('LINE-RF', 'Roll forming line', [
        cell('WC-RF01', 'RF01 cell', [wu('RF01', 'Roll former 1', 'rollFormer', strip(60), mes, [mod('RF01-STANDS', 'Forming stands', 'formingStands'), mod('RF01-SHEAR', 'Flying shear', 'flyingShear')])]),
        cell('WC-RF02', 'RF02 cell', [wu('RF02', 'Roll former 2', 'rollFormer', strip(55), mes, [mod('RF02-STANDS', 'Forming stands', 'formingStands'), mod('RF02-SHEAR', 'Flying shear', 'flyingShear')])])
      ]),
      line('LINE-CTL', 'Cut-to-length line', [
        cell('WC-CTL01', 'CTL01 cell', [wu('CTL01', 'Cut-to-length 1', 'ctlLine', strip(80, { pieceLengthM: { min: 1.2, max: 4 } }), mes, [mod('CTL01-LEVELER', 'Leveler', 'leveler'), mod('CTL01-SHEAR', 'Shear', 'flyingShear')])])
      ]),
      line('LINE-SLIT', 'Slitting line', [
        cell('WC-SL01', 'SL01 cell', [wu('SL01', 'Slitter 1', 'slitter', strip(240), {}, [mod('SL01-HEAD', 'Slitter head', 'slitterHead'), mod('SL01-RECOILER', 'Recoiler', 'recoiler'), mod('SL01-LEVELER', 'Leveler', 'leveler')])])
      ])
    ]),
    area('PRESS', 'Press shop', [
      line('LINE-BL', 'Blanking line', [
        cell('WC-BL01', 'BL01 cell', [wu('BL01', 'Blanking press 1', 'blankingPress', cyclic(40))]),
        cell('WC-BL02', 'BL02 cell', [wu('BL02', 'Blanking press 2', 'blankingPress', cyclic(36))])
      ]),
      line('LINE-PB', 'Press brake cell', [
        cell('WC-PB01', 'Brake cell', [wu('PB01', 'Press brake 1', 'pressBrake', cyclic(6)), wu('PB02', 'Press brake 2', 'pressBrake', cyclic(6))])
      ])
    ]),
    area('UTIL', 'Utilities', [
      line('UTIL-AIR', 'Compressed air', [wu('COMP-01', 'Compressor 1', 'compressor', flow(24, 'm3')), wu('COMP-02', 'Compressor 2', 'compressor', flow(24, 'm3'))], 'ProcessCell'),
      line('UTIL-HYD', 'Central hydraulics', [wu('HPU-01', 'Hydraulic power unit', 'hpu', flow(180, 'L'))], 'ProcessCell'),
      line('UTIL-PWR', 'Main power', [wu('PWR-MAIN', 'Main power meter', 'powerMeter', flow(40, 'kWh'))], 'ProcessCell')
    ])
  ]
};

/* Binding: codes and existing/proposed per mesIsa95's snapshot (hierarchy/mesIsa95.equipment.json). */
function bindAll(profile, enterprise, site, existingCodes, rename = {}) {
  const nodes = {};
  const walk = list => list.forEach(n => {
    const code = rename[n.key] || n.key;
    nodes[n.key] = { code, status: existingCodes.has(code) ? 'existing' : 'proposed' };
    walk(n.children || []);
  });
  walk(profile.tree);
  return { plantType: profile.id, tenant: 'mesIsa95', enterprise, site, nodes };
}

const plasticsProfile = {
  id: 'plastics-molding', name: 'Plastics molding', version: '0.0.0-mock',
  description: 'MOCK. Injection moulding cell with dryers. No binding yet, so every code is the profile key.',
  card: { tagline: 'Injection presses, barrel zones and resin dryers', icon: 'molding' },
  unitOfWork: { kind: 'lot', label: 'Lot', idPrefix: 'L-' },
  sizes: { S: { include: ['IMM-01', 'IMM-02'] }, M: { include: '*' } },
  tree: [area('MOLDING', 'Moulding', [
    line('LINE-IMM', 'Press line', [1, 2, 3, 4, 5, 6].map(i => wu('IMM-0' + i, 'Injection press ' + i, 'injectionMolder', cyclic(2.5), {}, [mod('IMM-0' + i + '-BARREL', 'Barrel', 'barrel')]))),
    line('LINE-DRY', 'Resin drying', [wu('DRY-01', 'Dryer 1', 'dryer', flow(60, 'kg')), wu('DRY-02', 'Dryer 2', 'dryer', flow(60, 'kg'))], 'ProcessCell')
  ])]
};

const foodProfile = {
  id: 'food-beverage', name: 'Food & beverage', version: '0.0.0-mock',
  description: 'MOCK. Dairy pasteurising, filling and baking on a proposed site.',
  card: { tagline: 'HTST pasteuriser, fillers and a tunnel oven', icon: 'food' },
  unitOfWork: { kind: 'batch', label: 'Batch', idPrefix: 'B-' },
  sizes: { S: { include: ['HTST-01', 'FILL-01'] }, M: { include: '*' }, L: { include: '*' } },
  tree: [
    area('DAIRY', 'Dairy', [line('LINE-DAIRY', 'Dairy line', [wu('HTST-01', 'HTST pasteuriser', 'htst', batch()), wu('FILL-01', 'Filler 1', 'filler', cyclic(300)), wu('FILL-02', 'Filler 2', 'filler', cyclic(300))])]),
    area('BAKERY', 'Bakery', [line('LINE-BAKE', 'Bake line', [wu('OVEN-01', 'Tunnel oven', 'oven', flow(40, 'kg'))])])
  ]
};

/* ── catalogue ── */
export function buildCatalog({ includeReal = process.env.MOCK_CATALOG === '1' } = {}) {
  const snapshot = readJson(path.join(PLANT_SIM_ROOT, 'hierarchy', 'mesIsa95.equipment.json'));
  const existing = new Set(snapshot.equipment.map(e => e.code));

  const fixtureArchetypes = new Map();
  const aDir = path.join(FIX, 'profiles', '_archetypes');
  for (const f of fs.readdirSync(aDir).filter(x => x.endsWith('.json'))) { const a = readJson(path.join(aDir, f)); fixtureArchetypes.set(a.id, a); }
  const archetypes = new Map([...fixtureArchetypes, ...SYNTH_ARCHETYPES.map(a => [a.id, a])]);

  const types = new Map();
  const add = (profile, binding, arches = archetypes, source = 'mock') => types.set(profile.id, { profile, binding, archetypes: arches, source });

  add(readJson(path.join(FIX, 'profiles', 'example', 'profile.json')), readJson(path.join(FIX, 'hierarchy', 'bindings', 'example.json')), archetypes, 'fixture');
  add(steelProfile, bindAll(steelProfile, { code: 'ENT-ACME', status: 'existing' }, { code: 'SITE-DETROIT', status: 'existing' }, existing,
    { ROLLFORM: 'AREA-ROLLFORM', PRESS: 'AREA-PRESS', UTIL: 'AREA-UTIL' }));
  add(plasticsProfile, null);
  add(foodProfile, bindAll(foodProfile, { code: 'ENT-ACME', status: 'existing' }, { code: 'SITE-FOODS', status: 'proposed' }, existing,
    { DAIRY: 'AREA-DAIRY', BAKERY: 'AREA-BAKERY' }));

  if (includeReal) {
    try {
      const real = loadCatalog(PLANT_SIM_ROOT);
      for (const [id, profile] of real.profiles) {
        try {
          const binding = real.bindings.get(id) || null;
          resolvePlant({ profile, archetypes: real.archetypes, binding, size: Object.keys(profile.sizes)[0] });
          add(profile, binding, real.archetypes, 'profiles/');
        } catch (e) { console.warn('[mock] skipping real profile ' + id + ': ' + e.message); }
      }
    } catch (e) { console.warn('[mock] MOCK_CATALOG=1 but profiles/ could not be read: ' + e.message); }
  }

  const cache = new Map();
  const resolve = (id, size) => {
    const t = types.get(id);
    if (!t) { return null; }
    if (!t.profile.sizes[size]) { return undefined; }
    const k = id + '|' + size;
    if (!cache.has(k)) { cache.set(k, resolvePlant({ profile: t.profile, archetypes: t.archetypes, binding: t.binding, size })); }
    return cache.get(k);
  };
  return { types, resolve, snapshot };
}
