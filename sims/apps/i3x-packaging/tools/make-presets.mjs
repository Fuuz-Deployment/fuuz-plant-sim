#!/usr/bin/env node
/*
 * Generates presets/*.json. Edit here, then `node tools/make-presets.mjs`.
 *
 * The i3X address space (PROTOCOL.md §3):
 *   settings.namespaces          [{ uri, displayName }]
 *   settings.objectTypes         [{ elementId, displayName, namespaceUri, sourceTypeId, version, schema, inherits? }]
 *   settings.relationshipTypes   extra graph relationship pairs [{ id, reverse, namespaceUri }] (hierarchy ones are built in)
 *   settings.objects             the non-leaf objects (enterprise … equipment, motor groups) with parentId,
 *                                isComposition and graph relationships
 *   tags                         the leaf objects: address { elementId, parentId, attribute, typeElementId }
 * A composition object's value is { <attribute>: <component value> } built from its HasComponent children.
 *
 * The plant is fictional: Riverbend Beverage Co., Columbus plant, Packaging Hall B, Line 3 (PET 500 mL water).
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/* An optional folder argument writes the preset(s) there instead of presets/ (the tests use a temp folder, so they
   never rewrite the committed files while other test files read them). */
const OUT = process.argv[2] ? pathToFileURL(path.resolve(process.argv[2]) + path.sep) : new URL('../presets/', import.meta.url);
const NS_I3X = 'https://cesmii.org/i3x';
const NS_ISA95 = 'https://isa.org/isa95';
const NS_PKG = 'urn:riverbend:packaging:1.0';

/* line states and what each machine does in them */
const RUN = "state == 'Running'";
const MODEL = {
  initial: 'Running',
  states: {
    Running:    { dwellS: { min: 600, max: 1800 }, next: { MinorStop: 5, Starved: 2, Blocked: 2, Fault: 1, Changeover: 0.5 } },
    MinorStop:  { dwellS: { min: 15, max: 90 }, next: { Running: 1 } },
    Starved:    { dwellS: { min: 30, max: 240 }, next: { Running: 1 }, alarm: 'PREFORM_STARVED' },
    Blocked:    { dwellS: { min: 30, max: 300 }, next: { Running: 1 }, alarm: 'PALLETIZER_BLOCKED' },
    Fault:      { dwellS: { min: 120, max: 600 }, next: { Running: 1 }, alarm: 'FILLER_VALVE_FAULT' },
    Changeover: { dwellS: { min: 900, max: 1800 }, next: { Running: 1 } },
    Idle:       {}
  }
};
const PACKML = { Running: 'Execute', MinorStop: 'Held', Starved: 'Suspended', Blocked: 'Suspended', Fault: 'Aborted', Changeover: 'Stopped', Idle: 'Idle' };
const machineState = (overrides = {}) => ({ type: 'state', values: { ...PACKML, ...overrides }, default: 'Idle' });

/* ── types ─────────────────────────────────────────────────────────────────────────────── */
const num = (unit, extra = {}) => ({ type: ['number', 'null'], ...(unit ? { 'x-unit': unit } : {}), ...extra });
const int = (extra = {}) => ({ type: ['integer', 'null'], minimum: 0, ...extra });
const str = (extra = {}) => ({ type: ['string', 'null'], ...extra });
const bool = () => ({ type: ['boolean', 'null'] });
const STATE_ENUM = ['Idle', 'Execute', 'Held', 'Suspended', 'Stopped', 'Aborted', null];

const obj = (properties, required = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}) });
const T = (elementId, displayName, namespaceUri, sourceTypeId, schema, o = {}) => ({ elementId, displayName, namespaceUri, sourceTypeId, version: o.version || '1.0.0', schema, ...(o.inherits ? { inherits: o.inherits } : {}) });

const MOTOR = obj({ current: num('A'), temperature: num('°C'), vibration: num('mm/s'), running: bool() });
const equipmentBase = { state: str({ enum: STATE_ENUM }), speed: num('bottles/min'), goodCount: int(), rejectCount: int() };

const OBJECT_TYPES = [
  /* ISA-95 role-based equipment hierarchy */
  T('enterprise-type', 'Enterprise', NS_ISA95, 'Enterprise', obj({ name: str() })),
  T('site-type', 'Site', NS_ISA95, 'Site', obj({ name: str() })),
  T('area-type', 'Area', NS_ISA95, 'Area', obj({ name: str() })),
  T('production-line-type', 'Production Line', NS_ISA95, 'ProductionLine', obj({
    state: str({ enum: ['Running', 'MinorStop', 'Starved', 'Blocked', 'Fault', 'Changeover', 'Idle', null] }),
    sku: str(), orderNumber: str(), plannedRate: num('bottles/min'), actualRate: num('bottles/min'),
    availability: num('%'), performance: num('%'), quality: num('%'), oee: num('%'), goodCount: int(), totalCount: int()
  })),
  T('work-cell-type', 'Work Cell', NS_ISA95, 'WorkCell', obj({ status: str() })),
  /* equipment classes (packaging namespace); every machine inherits the base */
  T('packaging-machine-type', 'Packaging Machine', NS_PKG, 'PackagingMachine', obj(equipmentBase)),
  T('filler-type', 'Rotary Filler', NS_PKG, 'Filler', obj({ ...equipmentBase, speedSetpoint: num('bottles/min'), bowlLevel: num('%'), productTemperature: num('°C'), fillVolume: num('mL'), mainDrive: MOTOR }), { inherits: ['packaging-machine-type'] }),
  T('capper-type', 'Capper', NS_PKG, 'Capper', obj({ ...equipmentBase, capTorque: num('N·m'), capChuteLow: bool(), mainDrive: MOTOR }), { inherits: ['packaging-machine-type'] }),
  T('inspector-type', 'Fill-Level Inspector', NS_PKG, 'FillLevelInspector', obj({ ...equipmentBase, fillHeight: num('mm'), lowFillRejects: int(), capMissingRejects: int() }), { inherits: ['packaging-machine-type'] }),
  T('labeler-type', 'Roll-Fed Labeler', NS_PKG, 'Labeler', obj({ ...equipmentBase, labelRollRemaining: num('%'), glueTemperature: num('°C'), mainDrive: MOTOR }), { inherits: ['packaging-machine-type'] }),
  T('case-packer-type', 'Wrap-Around Case Packer', NS_PKG, 'CasePacker', obj({ ...equipmentBase, caseRate: num('cases/min'), caseCount: int(), hotMeltTemperature: num('°C'), mainDrive: MOTOR }), { inherits: ['packaging-machine-type'] }),
  T('palletizer-type', 'Palletizer', NS_PKG, 'Palletizer', obj({ ...equipmentBase, palletCount: int(), currentLayer: int(), stretchFilmRemaining: num('%') }), { inherits: ['packaging-machine-type'] }),
  T('motor-type', 'Motor Drive', NS_PKG, 'MotorDrive', MOTOR),
  T('air-header-type', 'Compressed Air Header', NS_PKG, 'AirHeader', obj({ pressure: num('bar'), flow: num('Nm³/h') })),
  /* leaf (scalar) types */
  T('analog-value-type', 'Analog Value', NS_I3X, 'AnalogValue', { type: 'number' }),
  T('counter-type', 'Counter', NS_I3X, 'Counter', { type: 'integer', minimum: 0 }),
  T('discrete-value-type', 'Discrete Value', NS_I3X, 'DiscreteValue', { type: 'boolean' }),
  T('text-value-type', 'Text Value', NS_I3X, 'TextValue', { type: 'string' }),
  T('machine-state-type', 'Machine State', NS_PKG, 'MachineState', { type: 'string', enum: STATE_ENUM.filter(Boolean) })
];

/* ── objects ───────────────────────────────────────────────────────────────────────────── */
const O = (elementId, displayName, typeElementId, parentId, description, o = {}) => ({ elementId, displayName, typeElementId, parentId, isComposition: !!o.composition, description, ...(o.attribute ? { attribute: o.attribute } : {}), ...(o.rel ? { relationships: o.rel } : {}) });

const L = 'cbus-l3';
const OBJECTS = [
  O('riverbend', 'Riverbend Beverage Co.', 'enterprise-type', null, 'Enterprise (ISA-95 level 4).'),
  O('cbus', 'Columbus Plant', 'site-type', 'riverbend', 'Bottled water and sports drinks, 3 lines.'),
  O('cbus-hall-b', 'Packaging Hall B', 'area-type', 'cbus', 'Lines 3 and 4.'),
  O('cbus-air-b', 'Compressed Air Header B', 'air-header-type', 'cbus-hall-b', '7 bar header feeding Hall B.', { composition: true, rel: { SuppliesTo: [L] } }),
  O(L, 'Line 3 – PET 500 mL', 'production-line-type', 'cbus-hall-b', 'PET still water, 36,000 bottles/h nameplate.', { composition: true, rel: { SuppliedBy: ['cbus-air-b'] } }),
  O(`${L}-filling`, 'Filling Cell', 'work-cell-type', L, 'Filler and capper monoblock.'),
  O(`${L}-inspection`, 'Inspection & Labeling Cell', 'work-cell-type', L, 'Fill-level inspection and labeling.'),
  O(`${L}-eol`, 'End-of-Line Cell', 'work-cell-type', L, 'Case packing and palletizing.'),
  O(`${L}-filler`, 'Filler FL-301', 'filler-type', `${L}-filling`, 'Krones-style 60-valve rotary gravity filler.', { composition: true, rel: { SuppliesTo: [`${L}-capper`], MonitoredBy: [`${L}-inspector`] } }),
  O(`${L}-filler-drive`, 'FL-301 Main Drive', 'motor-type', `${L}-filler`, '22 kW main turret drive.', { composition: true, attribute: 'mainDrive' }),
  O(`${L}-capper`, 'Capper CP-301', 'capper-type', `${L}-filling`, '18-head screw capper, 28 mm PCO caps.', { composition: true, rel: { SuppliedBy: [`${L}-filler`], SuppliesTo: [`${L}-inspector`], MonitoredBy: [`${L}-inspector`] } }),
  O(`${L}-capper-drive`, 'CP-301 Main Drive', 'motor-type', `${L}-capper`, '7.5 kW capper drive.', { composition: true, attribute: 'mainDrive' }),
  O(`${L}-inspector`, 'Inspector IN-301', 'inspector-type', `${L}-inspection`, 'X-ray fill-level and cap-presence inspector with reject kicker.', { composition: true, rel: { SuppliedBy: [`${L}-capper`], SuppliesTo: [`${L}-labeler`], Monitors: [`${L}-filler`, `${L}-capper`] } }),
  O(`${L}-labeler`, 'Labeler LB-301', 'labeler-type', `${L}-inspection`, 'Roll-fed wrap-around labeler, hot-melt glue.', { composition: true, rel: { SuppliedBy: [`${L}-inspector`], SuppliesTo: [`${L}-casepacker`] } }),
  O(`${L}-labeler-drive`, 'LB-301 Vacuum Drum Drive', 'motor-type', `${L}-labeler`, '5.5 kW vacuum drum drive.', { composition: true, attribute: 'mainDrive' }),
  O(`${L}-casepacker`, 'Case Packer CS-301', 'case-packer-type', `${L}-eol`, 'Wrap-around case packer, 24-pack (4×6).', { composition: true, rel: { SuppliedBy: [`${L}-labeler`], SuppliesTo: [`${L}-palletizer`] } }),
  O(`${L}-casepacker-drive`, 'CS-301 Main Drive', 'motor-type', `${L}-casepacker`, '11 kW servo main drive.', { composition: true, attribute: 'mainDrive' }),
  O(`${L}-palletizer`, 'Palletizer PZ-301', 'palletizer-type', `${L}-eol`, 'Robotic layer palletizer with stretch wrapper, 5 layers × 15 cases.', { composition: true, rel: { SuppliedBy: [`${L}-casepacker`] } })
];

/* ── leaf tags ─────────────────────────────────────────────────────────────────────────── */
const LEAF_TYPE = { float32: 'analog-value-type', float64: 'analog-value-type', uint32: 'counter-type', int32: 'analog-value-type', bool: 'discrete-value-type', string: 'text-value-type' };
function tag(id, parentId, attribute, dataType, generator, o = {}) {
  const t = {
    id, name: o.name || `${OBJECTS.find(x => x.elementId === parentId)?.displayName || parentId} ${attribute}`,
    description: o.desc || '', dataType, unit: o.unit || '', writable: !!o.w, generator,
    address: { elementId: `${parentId}-${attribute.replace(/[A-Z]/g, c => '-' + c.toLowerCase())}`, parentId, attribute, typeElementId: o.type || LEAF_TYPE[dataType] }
  };
  if (o.dec !== undefined) { t.decimals = o.dec; }
  if (o.range) { t.range = o.range; }
  if (o.noise) { t.noise = { sigma: o.noise }; }
  if (o.alarms) { t.alarms = o.alarms; }
  if (o.group) { t.group = o.group; }
  return t;
}
const walk = (min, max, mean, s) => ({ type: 'walk', min, max, mean, stepSigma: s, revert: 0.05 });
const whenRun = (g, stopped = 0) => ({ type: 'state', values: { Running: g }, default: stopped });
const counter = (ratePerS, when = RUN, start = 0) => ({ type: 'counter', start, ratePerS, when });
const follow = (tagId, gain = 1, tauS = 3, offset = 0) => ({ type: 'follow', tag: tagId, gain, offset, tauS });
const expr = e => ({ type: 'expr', expr: e });

function motor(prefix, parent, amps, tempMean) {
  const p = `${L}-${parent}-drive`;
  return [
    tag(`${prefix}Current`, p, 'current', 'float32', whenRun(walk(amps * 0.7, amps * 1.1, amps * 0.85, amps / 60), amps * 0.05), { unit: 'A', dec: 1, range: { min: 0, max: amps * 1.5 }, alarms: [{ type: 'hi', limit: amps * 1.05, deadband: amps * 0.03, delayS: 5, text: `${parent} drive current high` }] }),
    tag(`${prefix}Temp`, p, 'temperature', 'float32', walk(tempMean - 8, tempMean + 12, tempMean, 0.08), { unit: '°C', dec: 1, range: { min: 0, max: 120 }, alarms: [{ type: 'hi', limit: tempMean + 10, deadband: 1, text: `${parent} drive temperature high` }] }),
    tag(`${prefix}Vibration`, p, 'vibration', 'float32', whenRun(walk(1.2, 4.5, 2.1, 0.05), 0.1), { unit: 'mm/s', dec: 2, range: { min: 0, max: 20 }, alarms: [{ type: 'hi', limit: 4.5, deadband: 0.2, delayS: 10, text: `${parent} drive vibration high (ISO 10816 zone C)` }] }),
    tag(`${prefix}Running`, p, 'running', 'bool', expr(RUN))
  ];
}

const F = `${L}-filler`, C = `${L}-capper`, I = `${L}-inspector`, B = `${L}-labeler`, K = `${L}-casepacker`, P = `${L}-palletizer`;
const TAGS = [
  /* line */
  tag('LineState', L, 'state', 'string', expr('state'), { name: 'Line 3 state' }),
  tag('LineSku', L, 'sku', 'string', { type: 'steps', values: ['RB-W500-24', 'RB-W500-24', 'RB-SPARK500-24', 'RB-W500-12'], dwellS: 14400 }, { name: 'Line 3 SKU' }),
  tag('LineOrder', L, 'orderNumber', 'string', { type: 'steps', values: ['PO-2611-0412', 'PO-2611-0413', 'PO-2611-0414', 'PO-2611-0415'], dwellS: 14400 }, { name: 'Line 3 order' }),
  tag('LinePlannedRate', L, 'plannedRate', 'float32', { type: 'constant', value: 580 }, { unit: 'bottles/min', name: 'Line 3 planned rate' }),
  tag('LineActualRate', L, 'actualRate', 'float32', follow('FillerSpeed', 1, 20), { unit: 'bottles/min', dec: 1, name: 'Line 3 actual rate' }),
  tag('LineAvailability', L, 'availability', 'float32', walk(82, 96, 90, 0.05), { unit: '%', dec: 1, name: 'Line 3 availability' }),
  tag('LinePerformance', L, 'performance', 'float32', expr('clamp(LineActualRate / LinePlannedRate * 100, 0, 110)'), { unit: '%', dec: 1, name: 'Line 3 performance' }),
  tag('LineQuality', L, 'quality', 'float32', expr('InspectorGood > 0 ? InspectorGood / (InspectorGood + InspectorReject + CapperReject + FillerReject) * 100 : 100'), { unit: '%', dec: 2, name: 'Line 3 quality' }),
  tag('LineOee', L, 'oee', 'float32', expr('LineAvailability * LinePerformance * LineQuality / 10000'), { unit: '%', dec: 1, name: 'Line 3 OEE', alarms: [{ type: 'lo', limit: 60, deadband: 2, delayS: 120, text: 'Line 3 OEE below 60 %' }] }),
  tag('LineGood', L, 'goodCount', 'uint32', expr('InspectorGood'), { name: 'Line 3 good bottles' }),
  tag('LineTotal', L, 'totalCount', 'uint32', expr('FillerGood + FillerReject'), { name: 'Line 3 total bottles' }),

  /* filler */
  tag('FillerState', F, 'state', 'string', machineState({ Starved: 'Suspended' }), { type: 'machine-state-type' }),
  tag('FillerSpeedSP', F, 'speedSetpoint', 'float32', { type: 'manual', value: 600 }, { unit: 'bottles/min', w: true, range: { min: 0, max: 660 }, desc: 'Writable through PUT /objects/value' }),
  tag('FillerSpeed', F, 'speed', 'float32', expr(`${RUN} ? FillerSpeedSP : 0`), { unit: 'bottles/min', dec: 1, noise: 2.5, range: { min: 0, max: 700 } }),
  tag('FillerGood', F, 'goodCount', 'uint32', counter(9.9)),
  tag('FillerReject', F, 'rejectCount', 'uint32', counter(0.02)),
  tag('FillerBowlLevel', F, 'bowlLevel', 'float32', walk(55, 75, 65, 0.3), { unit: '%', dec: 1, range: { min: 0, max: 100 }, alarms: [{ type: 'lo', limit: 45, deadband: 2, text: 'Filler bowl level low' }] }),
  tag('FillerProductTemp', F, 'productTemperature', 'float32', walk(13, 17, 15, 0.02), { unit: '°C', dec: 2, range: { min: 0, max: 40 } }),
  tag('FillerFillVolume', F, 'fillVolume', 'float32', whenRun(walk(499.2, 502.8, 501, 0.08), 0), { unit: 'mL', dec: 2, range: { min: 0, max: 520 }, alarms: [{ type: 'lo', limit: 499.5, deadband: 0.2, delayS: 30, text: 'Average fill volume below label claim' }] }),
  ...motor('FillerDrive', 'filler', 38, 58),

  /* capper */
  tag('CapperState', C, 'state', 'string', machineState(), { type: 'machine-state-type' }),
  tag('CapperSpeed', C, 'speed', 'float32', follow('FillerSpeed', 1, 1), { unit: 'bottles/min', dec: 1 }),
  tag('CapperGood', C, 'goodCount', 'uint32', counter(9.88)),
  tag('CapperReject', C, 'rejectCount', 'uint32', counter(0.015)),
  tag('CapperTorque', C, 'capTorque', 'float32', whenRun(walk(1.5, 2.3, 1.9, 0.01), 0), { unit: 'N·m', dec: 2, range: { min: 0, max: 4 }, alarms: [{ type: 'lo', limit: 1.6, deadband: 0.05, delayS: 20, text: 'Cap application torque low' }] }),
  tag('CapperChuteLow', C, 'capChuteLow', 'bool', { type: 'square', low: false, high: true, periodS: 2700, duty: 0.04 }),
  ...motor('CapperDrive', 'capper', 14, 52),

  /* inspector */
  tag('InspectorState', I, 'state', 'string', machineState(), { type: 'machine-state-type' }),
  tag('InspectorSpeed', I, 'speed', 'float32', follow('CapperSpeed', 1, 1), { unit: 'bottles/min', dec: 1 }),
  tag('InspectorGood', I, 'goodCount', 'uint32', counter(9.84)),
  tag('InspectorReject', I, 'rejectCount', 'uint32', expr('InspectorLowFill + InspectorCapMissing')),
  tag('InspectorFillHeight', I, 'fillHeight', 'float32', whenRun(walk(184.2, 186.4, 185.3, 0.04), 0), { unit: 'mm', dec: 2 }),
  tag('InspectorLowFill', I, 'lowFillRejects', 'uint32', counter(0.035)),
  tag('InspectorCapMissing', I, 'capMissingRejects', 'uint32', counter(0.006)),

  /* labeler */
  tag('LabelerState', B, 'state', 'string', machineState(), { type: 'machine-state-type' }),
  tag('LabelerSpeed', B, 'speed', 'float32', follow('InspectorSpeed', 1, 1.5), { unit: 'bottles/min', dec: 1 }),
  tag('LabelerGood', B, 'goodCount', 'uint32', counter(9.82)),
  tag('LabelerReject', B, 'rejectCount', 'uint32', counter(0.01)),
  tag('LabelerRollRemaining', B, 'labelRollRemaining', 'float32', expr('100 - (t % 3000) / 30'), { unit: '%', dec: 1, alarms: [{ type: 'lo', limit: 8, text: 'Label roll nearly empty: splice soon' }] }),
  tag('LabelerGlueTemp', B, 'glueTemperature', 'float32', walk(160, 172, 165, 0.1), { unit: '°C', dec: 1, alarms: [{ type: 'lo', limit: 155, deadband: 1, text: 'Labeler glue temperature low' }] }),
  ...motor('LabelerDrive', 'labeler', 11, 47),

  /* case packer: 24 bottles a case */
  tag('CasePackerState', K, 'state', 'string', machineState(), { type: 'machine-state-type' }),
  tag('CasePackerSpeed', K, 'speed', 'float32', follow('LabelerSpeed', 1, 3), { unit: 'bottles/min', dec: 1 }),
  tag('CasePackerRate', K, 'caseRate', 'float32', expr('CasePackerSpeed / 24'), { unit: 'cases/min', dec: 2 }),
  tag('CasePackerGood', K, 'goodCount', 'uint32', counter(9.8)),
  tag('CasePackerReject', K, 'rejectCount', 'uint32', counter(0.004)),
  tag('CasePackerCases', K, 'caseCount', 'uint32', counter(9.8 / 24)),
  tag('CasePackerHotMelt', K, 'hotMeltTemperature', 'float32', walk(170, 182, 176, 0.1), { unit: '°C', dec: 1 }),
  ...motor('CasePackerDrive', 'casepacker', 22, 50),

  /* palletizer: 75 cases a pallet */
  tag('PalletizerState', P, 'state', 'string', machineState({ Blocked: 'Held' }), { type: 'machine-state-type' }),
  tag('PalletizerSpeed', P, 'speed', 'float32', follow('CasePackerSpeed', 1, 5), { unit: 'bottles/min', dec: 1 }),
  tag('PalletizerGood', P, 'goodCount', 'uint32', expr('CasePackerCases'), { desc: 'Cases palletized' }),
  tag('PalletizerReject', P, 'rejectCount', 'uint32', { type: 'constant', value: 0 }),
  tag('PalletizerPallets', P, 'palletCount', 'uint32', expr('floor(CasePackerCases / 75)')),
  tag('PalletizerLayer', P, 'currentLayer', 'uint32', expr('floor((CasePackerCases % 75) / 15) + 1')),
  tag('PalletizerFilm', P, 'stretchFilmRemaining', 'float32', expr('100 - (t % 21600) / 216'), { unit: '%', dec: 1, alarms: [{ type: 'lo', limit: 5, text: 'Stretch film roll nearly empty' }] }),

  /* utilities */
  tag('AirPressure', 'cbus-air-b', 'pressure', 'float32', walk(6.4, 7.3, 6.9, 0.01), { unit: 'bar', dec: 2, alarms: [{ type: 'lo', limit: 6.2, deadband: 0.1, delayS: 10, text: 'Hall B air header pressure low' }] }),
  tag('AirFlow', 'cbus-air-b', 'flow', 'float32', expr(`${RUN} ? 410 + gauss(0, 8) : 160 + gauss(0, 5)`), { unit: 'Nm³/h', dec: 1 })
];

const ALARMS = [
  { id: 'FILLER_VALVE_FAULT', code: 'FL301-E117', text: 'Filler FL-301: fill valve 23 not closing', severity: 800, category: 'equipment' },
  { id: 'PREFORM_STARVED', code: 'L3-W201', text: 'Line 3 starved: no bottles from the blow molder', severity: 500, category: 'process' },
  { id: 'PALLETIZER_BLOCKED', code: 'PZ301-W310', text: 'Palletizer PZ-301 blocked: pallet outfeed full', severity: 500, category: 'process' },
  { id: 'CAPPER_JAM', code: 'CP301-E042', text: 'Capper CP-301: cap chute jam', severity: 700, category: 'equipment' },
  { id: 'LABEL_SPLICE', code: 'LB301-W088', text: 'Labeler LB-301: label splice failed', severity: 600, category: 'equipment' },
  { id: 'ESTOP', code: 'L3-E001', text: 'Line 3 emergency stop pressed', severity: 1000, category: 'safety' }
];

const SCENARIOS = [
  { id: 'filler-fault', name: 'Filler valve fault', description: 'The filler aborts for 4 minutes; the whole line stops behind it.',
    steps: [{ atS: 0, action: 'state', state: 'Fault' }, { atS: 240, action: 'state', state: 'Running' }, { atS: 241, action: 'releaseState' }] },
  { id: 'capper-torque-drift', name: 'Capper torque drifts low', description: 'Cap torque drifts down over two minutes (worn chuck), then recovers.',
    steps: [{ atS: 0, action: 'fault', fault: { target: 'CapperTorque', type: 'drift', params: { ratePerS: -0.004 }, durationS: 120 } }] },
  { id: 'drive-bearing', name: 'Filler drive bearing wear', description: 'Filler main drive vibration and temperature climb for five minutes.',
    steps: [
      { atS: 0, action: 'fault', fault: { target: 'FillerDriveVibration', type: 'drift', params: { ratePerS: 0.01 }, durationS: 300 } },
      { atS: 0, action: 'fault', fault: { target: 'FillerDriveTemp', type: 'drift', params: { ratePerS: 0.04 }, durationS: 300 } }] },
  { id: 'estop', name: 'E-stop and recovery', description: 'E-stop, line stopped, reset after 60 s.',
    steps: [{ atS: 0, action: 'alarm', id: 'ESTOP' }, { atS: 0, action: 'stop' }, { atS: 60, action: 'clearAlarm', id: 'ESTOP' }, { atS: 65, action: 'run' }] },
  { id: 'source-offline', name: 'Line PLC offline', description: 'The i3X server loses its line PLC for 90 s: every leaf value goes Bad (null) while the API keeps answering.',
    steps: [{ atS: 0, action: 'fault', fault: { target: 'device', type: 'commLoss', durationS: 90 } }] },
  { id: 'slow-server', name: 'Slow server', description: 'Two minutes of 800 ms replies with jitter.',
    steps: [{ atS: 0, action: 'fault', fault: { target: 'device', type: 'latency', params: { ms: 800, jitterMs: 300 }, durationS: 120 } }] }
];

const preset = {
  title: 'Packaging line 3 (i3X)',
  description: 'Riverbend Beverage Co., Columbus plant, Line 3: PET water line with filler, capper, inspector, labeler, case packer and palletizer, served as a CESMII i3X 1.0 server with ISA-95 hierarchy, compositions and graph relationships.',
  device: {
    name: 'RIVERBEND-I3X',
    description: 'i3X server over Line 3',
    identity: { vendor: 'Riverbend Beverage Co.', product: 'Plant information server', serverName: 'Riverbend Columbus i3X', serverVersion: '0.1.0' },
    updateMs: 1000, timeFactor: 1, seed: '20261129', run: 'run'
  },
  settings: {
    port: 8000,
    basePath: '/v1',
    historyMinutes: 120,
    historyMaxPoints: 7200,
    queueLimit: 1000,
    subscriptionTtlS: 300,
    stream: 'allow',
    writeMode: 'override',
    historyWrites: 'on',
    authToken: '',
    namespaces: [
      { uri: NS_I3X, displayName: 'I3X' },
      { uri: NS_ISA95, displayName: 'ISA-95' },
      { uri: NS_PKG, displayName: 'Riverbend Packaging Equipment' }
    ],
    relationshipTypes: [
      { id: 'SuppliesTo', reverse: 'SuppliedBy', namespaceUri: NS_PKG },
      { id: 'Monitors', reverse: 'MonitoredBy', namespaceUri: NS_PKG }
    ],
    objectTypes: OBJECT_TYPES,
    objects: OBJECTS
  },
  model: MODEL,
  groups: [],
  tags: TAGS,
  alarms: ALARMS,
  scenarios: SCENARIOS,
  randomFaults: [
    { target: 'AirPressure', type: 'spike', params: { probability: 0.2, magnitude: -0.6 }, mtbfS: 3600, durationS: { min: 10, max: 40 }, enabled: false }
  ]
};

fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(new URL('packaging-line-3.json', OUT), JSON.stringify(preset, null, 2) + '\n');
console.log(`presets/packaging-line-3.json: ${OBJECTS.length} objects, ${TAGS.length} leaf tags, ${OBJECT_TYPES.length} types`);
