#!/usr/bin/env node
/*
 * Generates presets/*.json (the six machines). Edit here, then `node tools/make-presets.mjs`.
 * Sources for every id, type and alarm text: ../PROTOCOL.md (§4 device models, §5 alarms).
 *   FANUC  — mtconnect/adapter reference FOCAS model (fanuc.xml ids: Xact, S1speed, execution…), served by cppagent 2.x
 *   Haas   — the real NGC probe (S27): ids rstat, mode, ncprog, m30c1, sspeed, xyzact, mcond, aalarms…, Haas element names
 *   Mori   — DMG MORI MAPPS sheet (S31) + MAPPS-style Devices.xml (S30): DMG… ids, x: extensions, schema 1.3
 * Items marked "illustrative" in their Source / description are plausible but not from a capture.
 */
import fs from 'node:fs';

const OUT = new URL('../presets/', import.meta.url);
const RUN = "state == 'Running'";

/* tag builder: id = data item id (and tag id) */
function T(id, component, category, type, o = {}) {
  const t = {
    id: o.tagId || id,
    name: o.label || o.name || id,
    description: o.desc || '',
    dataType: o.dt || (category === 'SAMPLE' ? 'float64' : 'string'),
    unit: o.unit || '',
    writable: !!o.w,
    generator: o.gen || { type: 'manual', value: o.v ?? (category === 'CONDITION' ? 'NORMAL' : '') },
    address: { component, dataItemId: id, category, type }
  };
  const a = t.address;
  for (const [k, v] of Object.entries({ name: o.name, subType: o.sub, units: o.units, nativeUnits: o.nunits, source: o.source, role: o.role, unavailable: o.unavail ? 'true' : undefined })) { if (v !== undefined) { a[k] = v; } }
  if (o.dec !== undefined) { t.decimals = o.dec; }
  if (o.arr) { t.arrayLength = o.arr; }
  if (o.group) { t.group = o.group; }
  if (o.ms) { t.updateMs = o.ms; }
  if (o.alarms) { t.alarms = o.alarms; }
  if (o.range) { t.range = o.range; }
  return t;
}

/* generator helpers */
const pos = (self, c, a, p) => ({ type: 'expr', expr: `${RUN} ? ${c} + ${a} * sin(t / ${p}) : ${self}` });
const load = (min, max, mean) => ({ type: 'state', values: { Running: { type: 'walk', min, max, mean, stepSigma: (max - min) / 40, revert: 0.05 }, Setup: 1.5 }, default: 0 });
const spindle = (rpm, ovr) => ({ type: 'expr', expr: `${RUN} ? ${rpm} * ${ovr} / 100 + gauss(0, ${Math.max(1, rpm / 500)}) : 0` });
const byState = (values, dflt) => ({ type: 'state', values, default: dflt });
const counter = (start, cycleS) => ({ type: 'counter', start, ratePerS: +(1 / cycleS).toFixed(5), when: RUN });
const lines = (n, rate = 0.8) => ({ type: 'counter', start: 1, ratePerS: rate, when: RUN, rollover: n });
const steps = (values, dwellS) => ({ type: 'steps', values, dwellS });
const manual = v => ({ type: 'manual', value: v });
const feed = (min, max) => byState({ Running: { type: 'walk', min, max, mean: (min + max) / 2, stepSigma: (max - min) / 30, revert: 0.05 } }, 0);

const MODEL = {
  initial: 'Running',
  states: {
    Running: { dwellS: { min: 900, max: 2400 }, next: { Idle: 2, FeedHold: 1, Setup: 1 } },
    Idle: { dwellS: { min: 60, max: 300 }, next: { Running: 4, Setup: 1 } },
    Setup: { dwellS: { min: 300, max: 900 }, next: { Running: 1 } },
    FeedHold: { dwellS: { min: 20, max: 90 }, next: { Running: 1 } },
    Alarm: { dwellS: { min: 60, max: 180 }, next: { Idle: 1 } }
  }
};
const GROUPS = [{ id: 'motion', name: 'Axes and spindle (500 ms)', updateMs: 500 }, { id: 'slow', name: 'Slow (5 s)', updateMs: 5000 }];
const MODE = { Running: 'AUTOMATIC', Idle: 'AUTOMATIC', Setup: 'MANUAL', FeedHold: 'AUTOMATIC', Alarm: 'AUTOMATIC' };

const scenarios = ({ servoAlarm, estopAlarm, extra = [] }) => [
  { id: 'servo-overload', name: 'Servo overload', description: 'A servo alarm stops the machine; cleared after a minute.', steps: [{ atS: 0, action: 'alarm', id: servoAlarm }, { atS: 60, action: 'clearAlarm', id: servoAlarm }] },
  { id: 'estop', name: 'E-stop and reset', description: 'Operator hits E-stop, resets after 20 s.', steps: [{ atS: 0, action: 'alarm', id: estopAlarm }, { atS: 20, action: 'clearAlarm', id: estopAlarm }] },
  { id: 'feed-hold', name: 'Feed hold', description: 'Operator holds the cycle for 45 s.', steps: [{ atS: 0, action: 'state', state: 'FeedHold' }, { atS: 45, action: 'releaseState' }, { atS: 45, action: 'state', state: 'Running' }, { atS: 46, action: 'releaseState' }] },
  { id: 'adapter-drop', name: 'Adapter link drops', description: 'The machine side of the agent drops for 30 s: every item goes UNAVAILABLE, the agent keeps answering.', steps: [{ atS: 0, action: 'fault', fault: { target: 'device', type: 'commLoss', durationS: 30 } }] },
  { id: 'power-cycle', name: 'Power cycle', description: 'Machine off for 15 s: the agent port closes; on power-up a new instanceId.', steps: [{ atS: 0, action: 'fault', fault: { target: 'device', type: 'powerOff', durationS: 15 } }] },
  { id: 'slow-agent', name: 'Slow agent', description: 'Replies take 2 s (±0.5 s) for two minutes.', steps: [{ atS: 0, action: 'fault', fault: { target: 'device', type: 'latency', params: { ms: 2000, jitterMs: 500 }, durationS: 120 } }] },
  ...extra
];

/* ── FANUC (reference FOCAS adapter model, cppagent 2.x) ─────────────────────────────────── */

function fanuc({ lathe }) {
  const axes = lathe ? ['X', 'Z'] : ['X', 'Y', 'Z'];
  const comps = [
    { id: 'a', type: 'Axes', name: 'base' },
    ...axes.map(ax => ({ id: ax.toLowerCase(), type: 'Linear', name: ax, parent: 'a' })),
    ...(lathe ? [] : [{ id: 'ra', type: 'Rotary', name: 'A', parent: 'a' }]),
    { id: 'c', type: 'Rotary', name: 'C', nativeName: 'S', parent: 'a' },
    { id: 'cn', type: 'Controller', name: 'controller' },
    { id: 'pth', type: 'Path', name: 'path', parent: 'cn' },
    { id: 'dr', type: 'Door', name: 'door' },
    { id: 'sys', type: 'Systems', name: 'systems' },
    { id: 'cool', type: 'Coolant', name: 'coolant', parent: 'sys' },
    ...(lathe ? [{ id: 'hyd', type: 'Hydraulic', name: 'hydraulic', parent: 'sys' }] : [{ id: 'pneu', type: 'Pneumatic', name: 'pneumatic', parent: 'sys' }])
  ];
  const span = { X: lathe ? [60, 50, 7] : [0, 250, 9], Y: [0, 180, 11], Z: lathe ? [-120, 110, 13] : [-150, 120, 5] };
  const tags = [
    T('avail', 'device', 'EVENT', 'AVAILABILITY', { role: 'availability', v: 'AVAILABLE' }),
    ...axes.flatMap(ax => {
      const c = ax.toLowerCase();
      return [
        T(`${ax}act`, c, 'SAMPLE', 'POSITION', { sub: 'ACTUAL', units: 'MILLIMETER', unit: 'mm', dec: 3, group: 'motion', gen: pos(`${ax}act`, ...span[ax]) }),
        T(`${ax}load`, c, 'SAMPLE', 'LOAD', { units: 'PERCENT', unit: '%', dec: 0, group: 'motion', gen: load(8, 45, 22),
          ...(ax === 'X' ? { alarms: [{ type: 'hi', limit: 150, deadband: 10, delayS: 5, severity: 800, code: 'SV0436', text: 'SOFT THERMAL (OVC)', condition: 'Xservo', level: 'FAULT' }] } : {}) }),
        T(`${ax}travel`, c, 'CONDITION', 'POSITION'),
        T(`${ax}overheat`, c, 'CONDITION', 'TEMPERATURE'),
        T(`${ax}servo`, c, 'CONDITION', 'LOAD')
      ];
    }),
    ...(lathe ? [] : [
      T('Aact', 'ra', 'SAMPLE', 'ANGLE', { sub: 'ACTUAL', units: 'DEGREE', unit: 'deg', dec: 3, group: 'motion', gen: steps([0, 90, 180, 270], 240) }),
      T('Aload', 'ra', 'SAMPLE', 'LOAD', { units: 'PERCENT', unit: '%', dec: 0, group: 'motion', gen: load(2, 20, 8) }),
      T('Amode', 'ra', 'EVENT', 'ROTARY_MODE', { v: 'INDEX' }),
      T('Aservo', 'ra', 'CONDITION', 'LOAD')
    ]),
    T('S1speed', 'c', 'SAMPLE', 'ROTARY_VELOCITY', { sub: 'ACTUAL', units: 'REVOLUTION/MINUTE', unit: 'rpm', dec: 0, group: 'motion', gen: spindle(lathe ? 2200 : 12000, 'SspeedOvr') }),
    T('S1load', 'c', 'SAMPLE', 'LOAD', { units: 'PERCENT', unit: '%', dec: 0, group: 'motion', gen: load(10, 70, 35), alarms: [{ type: 'hi', limit: 110, deadband: 5, delayS: 3, severity: 500, code: 'SP-LOAD', text: 'SPINDLE LOAD HIGH', condition: 'S1servo', level: 'WARNING' }] }),
    T('SspeedOvr', 'c', 'EVENT', 'ROTARY_VELOCITY_OVERRIDE', { dt: 'float64', units: 'PERCENT', unit: '%', dec: 0, w: true, gen: manual(100) }),
    T('S1temp', 'c', 'SAMPLE', 'TEMPERATURE', { units: 'CELSIUS', unit: 'degC', dec: 1, unavail: true, desc: 'Not reported by this FOCAS adapter (left UNAVAILABLE, as on many real machines)', gen: manual(0) }),
    T('Smode', 'c', 'EVENT', 'ROTARY_MODE', { v: 'SPINDLE' }),
    T('S1servo', 'c', 'CONDITION', 'LOAD'),
    ...(lathe ? [T('chuck', 'c', 'EVENT', 'CHUCK_STATE', { gen: byState({ Setup: 'OPEN' }, 'CLOSED') })] : []),
    T('estop', 'cn', 'EVENT', 'EMERGENCY_STOP', { role: 'estop', v: 'ARMED' }),
    T('message', 'cn', 'EVENT', 'MESSAGE', { gen: manual('') }),
    T('servo', 'cn', 'CONDITION', 'ACTUATOR'),
    T('comms', 'cn', 'CONDITION', 'COMMUNICATIONS'),
    T('logic', 'cn', 'CONDITION', 'LOGIC_PROGRAM'),
    T('motion', 'cn', 'CONDITION', 'MOTION_PROGRAM'),
    T('system', 'cn', 'CONDITION', 'SYSTEM'),
    T('execution', 'pth', 'EVENT', 'EXECUTION', { role: 'execution', gen: byState({ Running: 'ACTIVE', Idle: 'READY', Setup: 'READY', FeedHold: 'INTERRUPTED', Alarm: 'STOPPED' }, 'READY'), desc: 'FANUC reference adapter reports hold as INTERRUPTED, not FEED_HOLD' }),
    T('mode', 'pth', 'EVENT', 'CONTROLLER_MODE', { gen: byState({ ...MODE, Setup: 'MANUAL_DATA_INPUT' }, 'AUTOMATIC') }),
    T('program', 'pth', 'EVENT', 'PROGRAM', { gen: manual(lathe ? 'O1001' : 'O2050') }),
    T('program_comment', 'pth', 'EVENT', 'PROGRAM_COMMENT', { gen: manual(lathe ? '(SHAFT 40MM OP10)' : '(BRACKET AL6061 OP20)') }),
    T('block', 'pth', 'EVENT', 'BLOCK', { gen: steps(lathe
      ? ['G00 X42.0 Z2.0', 'G71 U1.5 R0.5', 'G71 P10 Q20 U0.4 W0.1 F0.25', 'G01 Z-60.0 F0.2', 'G70 P10 Q20', 'G00 X100.0 Z100.0', 'M30']
      : ['G00 G90 G54 X0 Y0', 'G43 H12 Z50.0', 'G81 R2.0 Z-12.0 F300', 'X25.0', 'X50.0 Y25.0', 'G80 G00 Z100.0', 'M30'], 3) }),
    T('line', 'pth', 'EVENT', 'LINE_NUMBER', { sub: 'ABSOLUTE', dt: 'int32', gen: lines(lathe ? 180 : 320) }),
    T('part_count', 'pth', 'EVENT', 'PART_COUNT', { sub: 'ALL', dt: 'int32', w: true, gen: counter(lathe ? 1284 : 5520, lathe ? 95 : 48), desc: 'FANUC parameter 6711, counts on M02/M30' }),
    T('tool_id', 'pth', 'EVENT', 'TOOL_NUMBER', { dt: 'int32', gen: steps(lathe ? [101, 303, 505, 707] : [1, 4, 7, 12, 15, 21], 40) }),
    T('active_axes', 'pth', 'EVENT', 'ACTIVE_AXES', { v: lathe ? 'X Z' : 'X Y Z A' }),
    T('path_feedrate', 'pth', 'SAMPLE', 'PATH_FEEDRATE', { sub: 'ACTUAL', units: 'MILLIMETER/SECOND', unit: 'mm/s', dec: 2, group: 'motion', gen: feed(lathe ? 2 : 8, lathe ? 6 : 40) }),
    T('path_position', 'pth', 'SAMPLE', 'PATH_POSITION', { sub: 'ACTUAL', units: 'MILLIMETER_3D', unit: 'mm', dec: 3, group: 'motion', arr: 3, gen: { type: 'expr', expr: lathe ? `index == 0 ? Xact : (index == 2 ? Zact : 0)` : `index == 0 ? Xact : (index == 1 ? Yact : Zact)` } }),
    T('Fovr', 'pth', 'EVENT', 'PATH_FEEDRATE_OVERRIDE', { dt: 'float64', sub: 'PROGRAMMED', units: 'PERCENT', unit: '%', dec: 0, w: true, gen: manual(100) }),
    T('Frapidovr', 'pth', 'EVENT', 'PATH_FEEDRATE_OVERRIDE', { dt: 'float64', sub: 'RAPID', units: 'PERCENT', unit: '%', dec: 0, w: true, gen: manual(100) }),
    T('doorstate', 'dr', 'EVENT', 'DOOR_STATE', { gen: byState({ Setup: 'OPEN', Idle: 'CLOSED' }, 'CLOSED') }),
    T('coolant_cond', 'cool', 'CONDITION', 'LEVEL'),
    T('coolant_level', 'cool', 'SAMPLE', 'FILL_LEVEL', { units: 'PERCENT', unit: '%', dec: 0, group: 'slow', gen: { type: 'walk', min: 55, max: 95, mean: 80, stepSigma: 0.05, revert: 0.01 },
      alarms: [{ type: 'lo', limit: 40, deadband: 3, severity: 500, code: 'EX1000', text: 'COOLANT LEVEL LOW', condition: 'coolant_cond', level: 'WARNING' }] }),
    ...(lathe
      ? [T('hyd_pressure', 'hyd', 'SAMPLE', 'PRESSURE', { units: 'PASCAL', unit: 'Pa', dec: 0, group: 'slow', gen: { type: 'walk', min: 3.0e6, max: 3.6e6, mean: 3.3e6, stepSigma: 5000, revert: 0.05 }, desc: 'Chuck hydraulic pressure' }),
         T('hyd_cond', 'hyd', 'CONDITION', 'PRESSURE')]
      : [T('air_pressure', 'pneu', 'SAMPLE', 'PRESSURE', { units: 'PASCAL', unit: 'Pa', dec: 0, group: 'slow', gen: { type: 'walk', min: 5.5e5, max: 6.5e5, mean: 6.0e5, stepSigma: 2000, revert: 0.05 } }),
         T('air_cond', 'pneu', 'CONDITION', 'PRESSURE')])
  ];
  const alarms = [
    { id: 'ESTOP', code: 'EMG', text: 'EMERGENCY STOP', severity: 1000, category: 'safety', estop: true, condition: 'none' },
    { id: 'OT0500', code: 'OT0500', text: `OVER TRAVEL ( +${axes[0]} )`, severity: 900, category: 'overtravel', condition: `${axes[0]}travel`, level: 'FAULT' },
    { id: 'OT0501', code: 'OT0501', text: `OVER TRAVEL ( -${axes[axes.length - 1]} )`, severity: 900, category: 'overtravel', condition: `${axes[axes.length - 1]}travel`, level: 'FAULT' },
    { id: 'SV0410', code: 'SV0410', text: 'EXCESS ERROR (STOP)', severity: 900, category: 'servo', condition: 'Xservo', level: 'FAULT' },
    { id: 'SV0411', code: 'SV0411', text: 'EXCESS ERROR (MOVING)', severity: 900, category: 'servo', condition: 'Zservo', level: 'FAULT' },
    { id: 'SV0401', code: 'SV0401', text: 'IMPROPER V_READY OFF', severity: 900, category: 'servo', condition: 'servo', level: 'FAULT' },
    { id: 'SP9001', code: 'SP9001', text: 'SSPA:01 MOTOR OVERHEAT', severity: 800, category: 'spindle', condition: 'S1servo', level: 'FAULT' },
    { id: 'PS0010', code: 'PS0010', text: 'IMPROPER G-CODE', severity: 700, category: 'program', condition: 'motion', level: 'FAULT' },
    { id: 'EX1001', code: 'EX1001', text: 'LUBRICATION OIL LOW (machine builder PMC alarm, illustrative)', severity: 500, category: 'pmc', condition: 'logic', level: 'WARNING' },
    { id: 'SR0001', code: 'SR0001', text: 'OVERRUN ERROR (illustrative)', severity: 600, category: 'io', condition: 'comms', level: 'FAULT' },
    { id: 'OH0700', code: 'OH0700', text: 'OVERHEAT: CONTROL UNIT (illustrative)', severity: 800, category: 'system', condition: 'system', level: 'FAULT' }
  ];
  return { comps, tags, alarms };
}

function fanucPreset(file, o) {
  const { comps, tags, alarms } = fanuc(o);
  return {
    file,
    title: o.title, description: o.description,
    device: { name: o.name, description: o.deviceDescription, identity: { deviceId: o.deviceId, uuid: o.uuid, manufacturer: 'FANUC', model: o.model, serialNumber: o.serial, station: o.station }, updateMs: 1000, timeFactor: 1, seed: o.seed, run: 'run' },
    model: MODEL, groups: GROUPS, tags, alarms,
    scenarios: scenarios({ servoAlarm: 'SV0410', estopAlarm: 'ESTOP', extra: [
      { id: 'overtravel', name: 'Over travel', description: 'Axis hits a soft limit: OT0500 on the travel condition until reset.', steps: [{ atS: 0, action: 'alarm', id: 'OT0500' }, { atS: 30, action: 'clearAlarm', id: 'OT0500' }] },
      { id: 'spindle-overload', name: 'Spindle overload', description: 'Spindle load climbs past 110 % (warning) for a minute.', steps: [{ atS: 0, action: 'fault', fault: { target: 'S1load', type: 'offset', params: { value: 90 }, durationS: 60 } }] }
    ] }),
    randomFaults: [{ target: 'device', type: 'commLoss', params: {}, mtbfS: 14400, durationS: { min: 10, max: 60 }, enabled: false }],
    settings: {
      agentBackend: 'cppagent', port: 5000, schemaVersion: '2.0', sender: o.sender, bufferSize: 131072, streaming: 'allow', disableAgentDevice: false,
      nativeCodeFormat: 'bareNumber', defaultCondition: 'system', alarmTextIdle: '', alarmState: 'Alarm', recoverState: 'Idle', executionWhenStopped: 'STOPPED',
      components: comps
    }
  };
}

/* ── Haas NGC (Haas-style Node agent, schema 1.2) ─────────────────────────────────────────── */

function haasPreset(file, o) {
  const lathe = o.lathe;
  const comps = [
    { id: 'cont1', type: 'Controller', name: 'MachineController' },
    { id: 'cc1', type: 'Contourcontrol', name: 'ContourControl', parent: 'cont1' },
    { id: 'axes1', type: 'Axes', name: 'Axes' },
    { id: 'lr1', type: 'Linearrotary', name: 'LinearRotary', parent: 'axes1' },
    { id: 'spdl1', type: 'Spindles', name: 'Spindles' },
    { id: 'pp1', type: 'Pathposition', name: 'PathPosition' },
    { id: 'ti1', type: 'Toolinformation', name: 'ToolInformation' },
    { id: 'ac1', type: 'Activecodes', name: 'ActiveCodes' },
    { id: 'wo1', type: 'Workoffset', name: 'WorkOffset' },
    { id: 'go1', type: 'Gcodeoffset', name: 'GcodeOffset', parent: 'wo1' },
    { id: 'set1', type: 'Settings', name: 'Settings' },
    { id: 'set2', type: 'Setting', name: 'Setting', parent: 'set1' },
    { id: 'gen1', type: 'General', name: 'General', parent: 'set2' },
    { id: 'cap1', type: 'Capability', name: 'Capability' }
  ];
  const msg = (id, comp, name, source, gen) => T(id, comp, 'EVENT', 'MESSAGE', { name, source, gen: gen || manual('') });
  const offsets = ['g54', 'g55', 'g56', 'g57', 'g58', 'g59'].map((g, i) => T(g, 'go1', 'EVENT', 'WORK_OFFSET', { name: g.toUpperCase(), units: 'MILLIMETER', source: `${g.toUpperCase()} Work Offset`, dt: 'float64', arr: 3, dec: 4,
    gen: manual(i === 0 ? (lathe ? [0, 0, -312.5] : [-412.375, -203.11, -356.2]) : [0, 0, 0]) }));
  const tags = [
    T('avail', 'device', 'EVENT', 'AVAILABILITY', { name: 'Availability', role: 'availability', v: 'AVAILABLE', source: 'Machine Availability' }),
    T('mcond', 'cont1', 'CONDITION', 'SYSTEM', { name: 'MachineCondition', source: 'Any Non Operational Condition' }),
    T('aalarms', 'cont1', 'EVENT', 'MESSAGE', { name: 'ActiveAlarms', role: 'alarmText', v: 'OK', source: 'List Of All Active Alarms' }),
    msg('elog', 'cont1', 'EventLog', 'Last 10 Events', steps(['PROGRAM START', 'CYCLE START', 'M30 PROGRAM END', 'DOOR OPENED', 'DOOR CLOSED'], 300)),
    T('mode', 'cont1', 'EVENT', 'CONTROLLER_MODE', { name: 'Mode', source: 'Control Mode', gen: byState({ ...MODE, Setup: 'MANUAL' }, 'AUTOMATIC') }),
    T('rstat', 'cont1', 'EVENT', 'EXECUTION', { name: 'RunStatus', role: 'execution', source: 'Run Status', gen: byState({ Running: 'ACTIVE', Idle: 'READY', Setup: 'READY', FeedHold: 'FEED_HOLD', Alarm: 'STOPPED' }, 'READY'), desc: 'Haas value vocabulary not captured yet (standard EXECUTION values used)' }),
    T('ncprog', 'cont1', 'EVENT', 'PROGRAM', { name: 'Program', source: 'Active Program O-number and Filename', gen: manual(lathe ? 'O00012 SHAFT-OP10.nc' : 'O01234 BRACKET-OP20.nc') }),
    T('estop', 'cont1', 'EVENT', 'EMERGENCY_STOP', { name: 'EmergencyStop', role: 'estop', v: 'ARMED', source: 'Emergency Stop' }),
    msg('m30c1', 'cont1', 'M30Counter1', 'M30 Parts Counter #1', counter(lathe ? 418 : 2213, lathe ? 120 : 75)),
    msg('m30c2', 'cont1', 'M30Counter2', 'M30 Parts Counter #2', counter(lathe ? 1418 : 9813, lathe ? 120 : 75)),
    msg('lpremain', 'cont1', 'LoopsRemaining', 'Loops Remaining', manual('0')),
    msg('macdsp1', 'cont1', 'MacroDispl1', 'Macro Display Variable #1', manual('0.')),
    msg('macdsp2', 'cont1', 'MacroDispl2', 'Macro Display Variable #2', manual('0.')),
    T('tcycle', 'cont1', 'SAMPLE', 'ACCUMULATED_TIME', { name: 'ThisCycle', units: 'SECOND', dec: 0, unit: 's', source: 'This Cycle Time', gen: { type: 'expr', expr: `${RUN} ? floor(t) % ${lathe ? 120 : 75} : tcycle` } }),
    T('lcycle', 'cont1', 'SAMPLE', 'ACCUMULATED_TIME', { name: 'LastCycle', units: 'SECOND', dec: 0, unit: 's', source: 'Last Cycle Time', gen: manual(lathe ? 118 : 74) }),
    T('cyremtim', 'cont1', 'SAMPLE', 'ACCUMULATED_TIME', { name: 'CycleRemainingTime', units: 'SECOND', dec: 0, unit: 's', source: 'Cycle Remaining Time', gen: { type: 'expr', expr: `${RUN} ? ${lathe ? 120 : 75} - floor(t) % ${lathe ? 120 : 75} : cyremtim` } }),
    T('machineruntime', 'cont1', 'SAMPLE', 'ACCUMULATED_TIME', { name: 'MachineRunTime', units: 'SECOND', dec: 0, unit: 's', source: 'Total Machine Run Time (id from field reports; type unconfirmed)', gen: { type: 'counter', start: 8.1e6, ratePerS: 1 } }),
    T('spindletime', 'cont1', 'SAMPLE', 'ACCUMULATED_TIME', { name: 'SpindleTime', units: 'SECOND', dec: 0, unit: 's', source: 'Total Spindle Run Time (id from field reports; type unconfirmed)', gen: { type: 'counter', start: 5.4e6, ratePerS: 1, when: RUN } }),
    T('fdovrd', 'cont1', 'SAMPLE', 'PATH_FEEDRATE', { name: 'FeedrateOverride', sub: 'OVERRIDE', units: 'PERCENT', unit: '%', dec: 0, w: true, source: 'Feedrate Override', gen: manual(100) }),
    T('rovrd', 'cont1', 'SAMPLE', 'AXIS_FEEDRATE', { name: 'RapidOverride', sub: 'OVERRIDE', units: 'PERCENT', unit: '%', dec: 0, w: true, source: 'Rapid Override', gen: manual(100) }),
    T('mfdrate', 'cc1', 'EVENT', 'PATH_FEEDRATE', { name: 'MaxFeedrate', units: 'MILLIMETER/SECOND', source: 'Maximum Feedrate', gen: manual(lathe ? '400.' : '833.') }),
    msg('smooth', 'cc1', 'Smoothness', 'Machining Smoothness (Setting 191)', manual('DEFAULT')),
    T('xyzabc', 'lr1', 'EVENT', 'ACTIVE_AXES', { name: 'XYZABC', source: 'Axes Present', gen: manual(lathe ? 'X Z' : 'X Y Z') }),
    T('sspeed', 'spdl1', 'SAMPLE', 'SPINDLE_SPEED', { name: 'SpindleSpeed', sub: 'ACTUAL', units: 'REVOLUTION/MINUTE', unit: 'rpm', dec: 0, group: 'motion', source: 'Spindle Speed', gen: spindle(lathe ? 1800 : 8100, 'ssovrd') }),
    T('ssovrd', 'spdl1', 'SAMPLE', 'SPINDLE_SPEED', { name: 'SpindleSpeedOverride', sub: 'OVERRIDE', units: 'PERCENT', unit: '%', dec: 0, w: true, source: 'Spindle Speed Override', gen: manual(100) }),
    T('xyzact', 'pp1', 'SAMPLE', 'PATH_POSITION', { name: 'XYZActual', sub: 'ACTUAL', units: 'MILLIMETER_3D', unit: 'mm', dec: 4, arr: 3, group: 'motion', source: 'XYZ Actual Position',
      gen: { type: 'expr', expr: lathe ? `${RUN} ? (index == 0 ? 30 + 20 * sin(t / 7) : (index == 2 ? -80 + 70 * sin(t / 11) : 0)) : 0` : `${RUN} ? (index == 0 ? 200 * sin(t / 9) : (index == 1 ? 120 * sin(t / 13) : -60 + 50 * sin(t / 5))) : 0` } }),
    lathe
      ? T('toolidlathe', 'ti1', 'EVENT', 'MESSAGE', { name: 'ToolNumberLathe', source: 'Active Tool Number (lathe)', gen: steps(['T0101', 'T0303', 'T0505', 'T0707'], 40) })
      : T('toolid', 'ti1', 'EVENT', 'MESSAGE', { name: 'ToolNumber', source: 'Active Tool Number', gen: steps(['1', '4', '7', '12', '15', '20'], 40) }),
    T('pockets', 'ti1', 'EVENT', 'STATION', { name: 'Pockets', source: 'Number of Tool Pockets', gen: manual(lathe ? '12' : '20') }),
    msg('gcodes', 'ac1', 'Gcodes', 'Active G-codes', manual(lathe ? 'G00 G18 G40 G54 G80 G97 G99' : 'G00 G17 G40 G49 G54 G80 G90 G94')),
    msg('addresscodes', 'ac1', 'AddressCodes', 'Active Address Codes', manual(lathe ? 'F0.25 S1800 T0101' : 'F1200. S8100 T1 D1 H1')),
    msg('dhmtcodes', 'ac1', 'DHMTCodes', 'Active D H M T Codes', manual(lathe ? 'M03 M08' : 'M03 M08 H01 D01')),
    ...offsets,
    T('workmaterial', 'gen1', 'EVENT', 'MATERIAL', { name: 'WorkMaterial', source: 'Work Material', gen: manual(lathe ? 'STEEL' : 'ALUMINUM') }),
    T('dprint', 'gen1', 'EVENT', 'DPRINT', { name: 'Dprint', source: 'DPRNT Output', gen: manual('') }),
    msg('tsc', 'gen1', 'TscEnabled', 'Through Spindle Coolant Enabled', manual(lathe ? 'NO' : 'YES')),
    msg('maxrpm', 'cap1', 'MaxSpindleRpm', 'Maximum Spindle Speed (illustrative id)', manual(lathe ? '4000' : '8100')),
    msg('travels', 'cap1', 'Travels', 'Axis Travels mm (illustrative id)', manual(lathe ? 'X 210 Z 533' : 'X 762 Y 406 Z 508'))
  ];
  const axisNames = lathe ? [['1', 'X'], ['3', 'Z']] : [['1', 'X'], ['2', 'Y'], ['3', 'Z']];
  const alarms = [
    { id: 'A107', code: '107', text: 'EMERGENCY OFF', severity: 1000, category: 'safety', estop: true, level: 'FAULT' },
    ...axisNames.map(([n, ax]) => ({ id: `A${n}_108`, code: `${n}.108`, text: `${ax} AXIS SERVO OVERLOAD`, severity: 900, category: 'servo', level: 'FAULT' })),
    ...(lathe ? [] : [{ id: 'A11_108', code: '11.108', text: 'TA AXIS SERVO OVERLOAD', severity: 900, category: 'servo', level: 'FAULT' }])
  ];
  return {
    file, title: o.title, description: o.description,
    device: { name: o.name, description: o.deviceDescription,
      identity: { deviceId: 'dev1', uuid: '000', manufacturer: 'Haas', model: o.name, serialNumber: o.serial, softwareVersion: 'REL-100.24.000.1200', netshareHostname: 'HaasCNC' + o.serial, machineType: lathe ? 'LATHE' : 'MILL', sampleInterval: 1000 },
      updateMs: 1000, timeFactor: 1, seed: o.seed, run: 'run' },
    model: MODEL, groups: GROUPS, tags, alarms,
    scenarios: scenarios({ servoAlarm: 'A1_108', estopAlarm: 'A107' }),
    randomFaults: [{ target: 'device', type: 'commLoss', params: {}, mtbfS: 14400, durationS: { min: 10, max: 60 }, enabled: false }],
    settings: {
      agentBackend: 'node', port: 8082, schemaVersion: '1.2', sender: 'NGC', headerVersion: '1.2.0.1.2', bufferSize: 333, assetBufferSize: 0, streaming: 'allow',
      nativeCodeFormat: 'asIs', defaultCondition: 'mcond', alarmTextIdle: 'OK', alarmState: 'Alarm', recoverState: 'Idle', executionWhenStopped: 'STOPPED',
      components: comps
    }
  };
}

/* ── DMG MORI / Mori Seiki MAPPS (cppagent, schema 1.3, x: extensions) ────────────────────── */

function moriPreset(file, o) {
  const lathe = o.lathe;
  const axes = lathe ? ['X', 'Z'] : ['X', 'Y', 'Z'];
  const spindles = lathe ? ['5', '6'] : ['5'];
  const comps = [
    { id: 'ax1', type: 'Axes', name: 'Axes' },
    ...axes.map(a => ({ id: `ax${a}`, type: 'Linear', name: a, parent: 'ax1' })),
    ...(lathe ? [] : [{ id: 'axB', type: 'Rotary', name: 'B', parent: 'ax1' }]),
    ...spindles.map(n => ({ id: `axC${n}`, type: 'Rotary', name: `C${n}`, parent: 'ax1' })),
    { id: 'ctl1', type: 'Controller', name: 'Controller' },
    { id: 'path1', type: 'Path', name: 'path1', parent: 'ctl1' }
  ];
  const span = { X: lathe ? [60, 50, 7] : [0, 350, 9], Y: [350, 300, 13], Z: lathe ? [-150, 140, 11] : [400, 300, 5] };
  const tags = [
    T('DMGavail', 'device', 'EVENT', 'AVAILABILITY', { role: 'availability', v: 'AVAILABLE' }),
    T('DMGestop', 'device', 'EVENT', 'EMERGENCY_STOP', { role: 'estop', v: 'ARMED' }),
    T('DMGcoolant', 'device', 'EVENT', 'x:COOLANT', { gen: byState({ Running: 'ON' }, 'OFF') }),
    T('DMGcutting1', 'device', 'EVENT', 'x:CUTTING_STATUS', { gen: byState({ Running: 'ON' }, 'OFF') }),
    ...axes.flatMap(a => [
      T(`DMG${a}act`, `ax${a}`, 'SAMPLE', 'POSITION', { sub: 'ACTUAL', units: 'MILLIMETER', unit: 'mm', dec: 3, group: 'motion', gen: pos(`DMG${a}act`, ...span[a]) }),
      T(`DMG${a}load`, `ax${a}`, 'SAMPLE', 'LOAD', { units: 'PERCENT', unit: '%', dec: 0, group: 'motion', gen: load(5, 40, 18) })
    ]),
    ...(lathe ? [] : [
      T('DMGBact', 'axB', 'SAMPLE', 'ANGLE', { sub: 'ACTUAL', units: 'DEGREE', unit: 'deg', dec: 3, group: 'motion', gen: steps([0, 90, 180, 270], 300), desc: 'Pallet index table' }),
      T('DMGBload', 'axB', 'SAMPLE', 'LOAD', { units: 'PERCENT', unit: '%', dec: 0, group: 'motion', gen: load(2, 15, 6) })
    ]),
    ...spindles.flatMap((n, i) => [
      T(`DMGC${n}speed`, `axC${n}`, 'SAMPLE', 'ROTARY_VELOCITY', { sub: 'ACTUAL', units: 'REVOLUTION/MINUTE', unit: 'rpm', dec: 0, group: 'motion', gen: spindle(i === 0 ? (lathe ? 2500 : 10000) : 3000, `DMGspindleoverride${n}`) }),
      T(`DMGC${n}load`, `axC${n}`, 'SAMPLE', 'LOAD', { units: 'PERCENT', unit: '%', dec: 0, group: 'motion', gen: load(8, 60, 30) }),
      T(`DMGC${n}mode`, `axC${n}`, 'EVENT', 'ROTARY_MODE', { v: 'SPINDLE' }),
      T(`DMGspindleoverride${n}`, `axC${n}`, 'SAMPLE', 'ROTARY_VELOCITY', { sub: 'OVERRIDE', units: 'PERCENT', unit: '%', dec: 0, w: true, gen: manual(100) }),
      T(`DMGspindlerotating${n}`, `axC${n}`, 'EVENT', 'x:SPINDLE_ROTATING', { gen: byState({ Running: 'ON' }, 'OFF') })
    ]),
    T('DMGmode1', 'ctl1', 'EVENT', 'CONTROLLER_MODE', { gen: byState({ ...MODE, Setup: 'MANUAL_DATA_INPUT' }, 'AUTOMATIC') }),
    T('DMGoperationmode1', 'ctl1', 'EVENT', 'x:OPERATION_MODE', { gen: byState({ Running: 'MEMORY', Setup: 'MDI', Idle: 'MEMORY' }, 'MEMORY') }),
    T('DMGexecution1', 'ctl1', 'EVENT', 'EXECUTION', { role: 'execution', gen: byState({ Running: 'ACTIVE', Idle: 'READY', Setup: 'READY', FeedHold: 'INTERRUPTED', Alarm: 'STOPPED' }, 'READY'), desc: 'MAPPS: READY, ACTIVE, INTERRUPTED, STOPPED only (no FEED_HOLD)' }),
    T('DMGprogram1', 'ctl1', 'EVENT', 'PROGRAM', { gen: manual(lathe ? 'O3100' : 'O8840') }),
    T('DMGmainprogram1', 'ctl1', 'EVENT', 'PROGRAM', { sub: 'MAIN', gen: manual(lathe ? 'O3100' : 'O8800') }),
    T('DMGpart_count1', 'ctl1', 'EVENT', 'PART_COUNT', { dt: 'int32', w: true, gen: counter(lathe ? 702 : 331, lathe ? 110 : 420) }),
    T('DMGtoolnumber1', 'ctl1', 'EVENT', 'TOOL_NUMBER', { dt: 'int32', gen: steps(lathe ? [1, 3, 5, 8, 11] : [2, 6, 14, 22, 37, 41], lathe ? 45 : 90) }),
    T('DMGreset1', 'ctl1', 'EVENT', 'x:RESET', { v: 'OFF' }),
    T('DMGoptionalstop1', 'ctl1', 'EVENT', 'x:OPTIONAL_STOP', { v: 'OFF' }),
    T('DMGdryrun1', 'ctl1', 'EVENT', 'x:DRY_RUN', { v: 'OFF', desc: 'MAPPS custom-schema item (S31); CONTROLLER_MODE_OVERRIDE / DRY_RUN only exists from MTConnect 1.4' }),
    T('DMGblockdelete1', 'ctl1', 'EVENT', 'x:BLOCK_DELETE', { v: 'OFF' }),
    T('DMGjogoverride1', 'ctl1', 'EVENT', 'x:JOG_OVERRIDE', { v: '100' }),
    T('DMGrapidoverride1', 'ctl1', 'EVENT', 'x:RAPID_OVERRIDE', { v: '100', w: true }),
    ...[1, 2, 3, 4].map(n => T(`DMGlogic${n}`, 'ctl1', 'CONDITION', 'LOGIC_PROGRAM')),
    ...[1, 2, 3, 4].map(n => T(`DMGmotion${n}`, 'ctl1', 'CONDITION', 'MOTION_PROGRAM')),
    T('DMGpath_feedrate1', 'path1', 'SAMPLE', 'PATH_FEEDRATE', { sub: 'ACTUAL', units: 'MILLIMETER/SECOND', unit: 'mm/s', dec: 2, group: 'motion', gen: feed(lathe ? 2 : 10, lathe ? 8 : 60) }),
    T('DMGblock1', 'path1', 'EVENT', 'BLOCK', { gen: steps(lathe ? ['G00X52.Z2.', 'G71U2.R.5', 'G01Z-45.F.25', 'G00X150.Z150.'] : ['G00G90G54X0Y0', 'G43H14Z100.', 'G01Z-5.F800', 'G02X50.Y0R25.', 'G00Z200.'], 3) }),
    T('DMGline1', 'path1', 'EVENT', 'LINE', { gen: steps(['N10', 'N20', 'N30', 'N40', 'N50', 'N60', 'N70', 'N80'], 3), desc: 'MAPPS program line (N number); LINE is the 1.3 type (LINE_LABEL replaces it from 1.4)' })
  ];
  const alarms = [
    { id: 'EMG', code: 'EMG', text: 'EMERGENCY STOP', severity: 1000, category: 'safety', estop: true, condition: 'none' },
    { id: 'M01_0035', code: 'M01 0035', text: 'Operation error', severity: 500, category: 'nc', condition: 'DMGmotion1', level: 'WARNING' },
    { id: 'M01_0001', code: 'M01 0001', text: 'Dog overrun', severity: 700, category: 'nc', condition: 'DMGmotion1', level: 'FAULT' },
    { id: 'S01_0052', code: 'S01 0052', text: 'Servo alarm: PR (illustrative detail number)', severity: 900, category: 'servo', condition: 'DMGmotion2', level: 'FAULT' },
    { id: 'S52_0096', code: 'S52 0096', text: 'Servo warning (illustrative detail number)', severity: 500, category: 'servo', condition: 'DMGmotion2', level: 'WARNING' },
    { id: 'PLC_LUBE', code: '2001', text: 'LUBRICATION OIL LOW (ladder message, illustrative)', severity: 500, category: 'plc', condition: 'DMGlogic1', level: 'WARNING' },
    { id: 'PLC_COOLANT', code: '2014', text: 'COOLANT TANK LEVEL LOW (ladder message, illustrative)', severity: 500, category: 'plc', condition: 'DMGlogic1', level: 'WARNING' },
    { id: 'PLC_ATC', code: '2105', text: 'ATC ARM POSITION ERROR (ladder message, illustrative)', severity: 800, category: 'plc', condition: 'DMGlogic2', level: 'FAULT' }
  ];
  return {
    file, title: o.title, description: o.description,
    device: { name: o.name, description: o.deviceDescription, identity: { deviceId: 'd1', uuid: o.uuid, manufacturer: 'DMG MORI', model: o.model, serialNumber: o.serial }, updateMs: 1000, timeFactor: 1, seed: o.seed, run: 'run' },
    model: MODEL, groups: GROUPS, tags, alarms,
    scenarios: scenarios({ servoAlarm: 'S01_0052', estopAlarm: 'EMG', extra: [
      { id: 'atc-error', name: 'ATC arm error', description: 'PLC alarm on the tool changer; the cell stops for two minutes.', steps: [{ atS: 0, action: 'alarm', id: 'PLC_ATC' }, { atS: 120, action: 'clearAlarm', id: 'PLC_ATC' }] }
    ] }),
    randomFaults: [{ target: 'device', type: 'commLoss', params: {}, mtbfS: 14400, durationS: { min: 10, max: 60 }, enabled: false }],
    settings: {
      agentBackend: 'cppagent', port: 5000, schemaVersion: '1.3', sender: 'MAPPS', bufferSize: 131072, streaming: 'allow', disableAgentDevice: true,
      extensionNamespace: 'urn:dmgmori.com:MTConnectDevices:1.3',
      nativeCodeFormat: 'asIs', defaultCondition: 'DMGmotion1', alarmTextIdle: '', alarmState: 'Alarm', recoverState: 'Idle', executionWhenStopped: 'STOPPED',
      components: comps
    }
  };
}

const presets = [
  fanucPreset('fanuc-0i-tf-lathe', { lathe: true, title: 'FANUC 0i-TF Plus lathe', description: '2-axis turning center on a FANUC 0i-TF Plus, read through a FOCAS adapter + cppagent 2.8 (the reference adapter model). Port 5000.', name: 'LATHE-01', deviceDescription: '2-axis CNC lathe', deviceId: 'lathe01', uuid: 'fanuc-0itf-lathe-01', model: 'Series 0i-TF Plus', serial: 'E09A12345', station: 'CELL-A', sender: 'fanuc-mtc-pc', seed: '0i-tf-1' }),
  fanucPreset('fanuc-robodrill-31i', { lathe: false, title: 'FANUC ROBODRILL (31i-B)', description: 'Vertical drill / tap center with an A-axis index table, FANUC 31i-B, through FOCAS adapter + cppagent 2.8. Port 5000.', name: 'ROBODRILL-01', deviceDescription: 'ROBODRILL α-D21MiB5 style drill / tap center', deviceId: 'rd01', uuid: 'fanuc-robodrill-01', model: 'ROBODRILL α-D21MiB5 / Series 31i-B', serial: 'P21B04711', station: 'CELL-B', sender: 'fanuc-mtc-pc', seed: 'robodrill-1' }),
  haasPreset('haas-vf2-ngc', { lathe: false, title: 'Haas VF-2 (NGC)', description: 'Vertical mill on a Haas Next Generation Control, built-in agent on port 8082. Shape copied from a real NGC probe: schema 1.2, sender NGC, buffer 333, uuid 000.', name: 'VF-2', deviceDescription: 'Haas vertical machining center', serial: '1234567', seed: 'vf2-1' }),
  haasPreset('haas-st20-ngc', { lathe: true, title: 'Haas ST-20 (NGC)', description: 'Turning center on a Haas NGC, built-in agent on port 8082, same real-probe shape as the VF (toolidlathe, machineType LATHE).', name: 'ST-20', deviceDescription: 'Haas turning center', serial: '3456789', seed: 'st20-1' }),
  moriPreset('mori-nhx5000', { lathe: false, title: 'Mori Seiki NHX 5000 (MAPPS)', description: 'Horizontal machining center with a pallet index table, MAPPS (Mitsubishi backend), MTConnect 1.3 per DMG MORI\'s data-item sheet, DMG… ids and x: extensions. cppagent on 5000.', name: 'NHX5000', deviceDescription: 'Horizontal machining center', uuid: 'DMG_MORI-NHX5000-0001', model: 'NHX 5000', serial: 'NHX50171001', seed: 'nhx-1' }),
  moriPreset('mori-nlx2500', { lathe: true, title: 'Mori Seiki NLX 2500 (MAPPS)', description: 'Turning center with main spindle C5 and a turret milling drive C6, MAPPS (Mitsubishi backend), MTConnect 1.3, no chuck state (MAPPS does not publish it). cppagent on 5000.', name: 'NLX2500', deviceDescription: 'CNC turning center', uuid: 'DMG_MORI-NLX2500-0001', model: 'NLX 2500', serial: 'NLX25182044', seed: 'nlx-1' })
];

fs.mkdirSync(OUT, { recursive: true });
for (const p of presets) {
  const { file, ...cfg } = p;
  fs.writeFileSync(new URL(file + '.json', OUT), JSON.stringify(cfg, null, 2) + '\n');
  console.log(`${file}: ${cfg.tags.length} data items, ${cfg.alarms.length} alarms, ${cfg.scenarios.length} scenarios`);
}
