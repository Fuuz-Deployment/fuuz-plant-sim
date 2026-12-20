/*
 * line.mjs — the e-coat line's published signals: the tag list of the original module (ecoat-sim.mjs), unchanged.
 *
 *   path      ENT-ACME/SITE-DETROIT/AREA-COATING/MOCK-LN-ECOAT/<unit>/<module>/<Signal>   (module omitted for unit signals)
 *   node id   ns=1;s=<path>
 *   META      per signal name: OPC UA data type, unit, expected range, the platform's signal type
 *
 * SIGNALS is the spec (what tags.json publishes) plus, per signal, the core tag id this app gives it and a
 * read(view) that takes the signal's value out of one world snapshot. The three control signals under
 * .../Sim (SimSpeed, ScenarioFilmLow, SimClock) have no read: the runtime (runtime.mjs) owns them.
 */
import { createWorld, TANKS, OVEN } from './world.mjs';

export const BASE = 'ENT-ACME/SITE-DETROIT/AREA-COATING/MOCK-LN-ECOAT';
export const DIP = 'MOCK-ECOAT-DIP';
export const OVN = 'MOCK-ECOAT-OVEN';
/* SimClock reads this instant plus the simulated time since the line started (as the original) */
export const CLOCK_EPOCH = Date.UTC(2026, 10, 11, 11, 0, 0);
export const SIM_SPEED = { min: 0.1, max: 600 };

/* ---- signal metadata: data type, unit, expected range, and the platform's signal type (verbatim from the original) */
export const META = {
  State: ['String', '', null, null, 'State'], Occupied: ['Boolean', '', null, null, 'Text'], CarrierId: ['String', '', null, null, 'Text'], DwellSeconds: ['Double', 's', 0, 600, 'Measurement'],
  Temperature: ['Double', 'degC', 0, 220, 'Measurement'], Level: ['Double', '%', 0, 100, 'Measurement'], pH: ['Double', 'pH', 0, 14, 'Measurement'], Conductivity: ['Double', 'uS/cm', 0, 8000, 'Measurement'],
  RectifierVoltage: ['Double', 'V', 0, 400, 'Measurement'], RectifierCurrent: ['Double', 'A', 0, 1500, 'Measurement'], FilmBuild: ['Double', 'um', 0, 40, 'Measurement'], SolidsPct: ['Double', '%', 0, 30, 'Measurement'],
  AnodeCellFlowLpm: ['Double', 'L/min', 0, 80, 'Measurement'], BathTurnovers: ['Double', 'turnovers/h', 0, 10, 'Measurement'], FreeAcidPoints: ['Double', 'points', 0, 3, 'Measurement'], TotalAcidPoints: ['Double', 'points', 0, 40, 'Measurement'],
  AcceleratorPoints: ['Double', 'points', 0, 6, 'Measurement'], AlkalinityPoints: ['Double', 'points', 0, 40, 'Measurement'],
  MotionState: ['String', '', null, null, 'Text'], Position: ['Double', 'm', 0, 90, 'Measurement'], LoadKg: ['Double', 'kg', 0, 6000, 'Measurement'], MovesCompleted: ['Int32', '', null, null, 'CountTotal'],
  Setpoint: ['Double', 'degC', 0, 220, 'Measurement'], BurnerOn: ['Boolean', '', null, null, 'Alarm'], FanSpeedPct: ['Double', '%', 0, 100, 'Speed'],
  CarriersInLine: ['Int32', '', null, null, 'Measurement'], CarriersCompleted: ['Int32', '', null, null, 'CountGood'], ThroughputPerHour: ['Double', 'carriers/h', 0, 20, 'Measurement'], CycleMinutes: ['Int32', 'min', null, null, 'Measurement'],
  ConveyorSpeed: ['Double', 'm/min', 0, 8, 'Speed'], CarriersInOven: ['Int32', '', null, null, 'Measurement'],
  SimSpeed: ['Double', 'x', 0.1, 600, 'Measurement'], ScenarioFilmLow: ['Boolean', '', null, null, 'Text'], SimClock: ['String', '', null, null, 'Text']
};

/* OPC UA data type (the original's) <-> core data type */
export const UA_TO_CORE = { Double: 'float64', Int32: 'int32', Boolean: 'bool', String: 'string' };
export const CORE_TO_UA = Object.fromEntries(Object.entries(UA_TO_CORE).map(([k, v]) => [v, k]));

/* core tag id for a signal: short, readable, stable. T7_RectifierCurrent, HOIST1_Position, OVEN_BAKE1_Temperature, DIP_State, SimSpeed */
export function tagIdFor(unit, module, name) {
  if (unit === 'Sim') { return name; }
  let prefix;
  if (!module) { prefix = unit === DIP ? 'DIP' : 'OVEN'; }
  else if (module.startsWith('MOCK-ECOAT-HOIST')) { prefix = module.slice('MOCK-ECOAT-'.length); }
  else if (module.startsWith(DIP + '-')) { prefix = module.slice(DIP.length + 1).split('-')[0]; }
  else if (module.startsWith(OVN + '-')) { prefix = 'OVEN_' + module.slice(OVN.length + 1).replace(/-/g, ''); }
  else { prefix = module.replace(/[^A-Za-z0-9]+/g, '_'); }
  return prefix + '_' + name;
}

/* ---- the signal list, in the original's order */
export const SIGNALS = [];
const add = (unit, mod, name, read, extra) => {
  const m = META[name] || ['Double', '', null, null, 'Measurement'];
  const path = [BASE, unit, mod, name].filter(Boolean).join('/');
  SIGNALS.push(Object.assign({
    path, nodeId: 'ns=1;s=' + path, unit, module: mod || null, equipmentCode: unit === 'Sim' ? null : (mod || unit), name,
    dataType: m[0], unitText: m[1], min: m[2], max: m[3], signalType: m[4], writable: false,
    tagId: tagIdFor(unit, mod, name), read
  }, extra || {}));
};
TANKS.forEach(k => {
  ['State', 'Occupied', 'CarrierId', 'DwellSeconds', 'Temperature', 'Level', 'pH', 'Conductivity']
    .concat(k.kind === 'ecoat' ? ['RectifierVoltage', 'RectifierCurrent', 'FilmBuild', 'SolidsPct', 'AnodeCellFlowLpm', 'BathTurnovers'] : k.kind === 'phosphate' ? ['FreeAcidPoints', 'TotalAcidPoints', 'AcceleratorPoints'] : k.kind === 'clean' ? ['AlkalinityPoints'] : [])
    .forEach(n => add(DIP, k.code, n, v => v.tank(k)[n], { label: `Tank ${k.id} ${k.name}` }));
});
[0, 1].forEach(c => ['State', 'MotionState', 'Position', 'CarrierId', 'LoadKg', 'MovesCompleted'].forEach(n => add(DIP, 'MOCK-ECOAT-HOIST' + (c + 1), n, v => v.crane(c)[n], { label: `Hoist ${c + 1}` })));
['State', 'CarriersInLine', 'CarriersCompleted', 'ThroughputPerHour', 'CycleMinutes'].forEach(n => add(DIP, null, n, v => v.units().DIP[n], { label: 'Dip line' }));
OVEN.forEach((z, i) => ['State', 'Occupied', 'CarrierId', 'Setpoint', 'Temperature', 'BurnerOn', 'FanSpeedPct'].forEach(n => add(OVN, z.code, n, v => v.zone(z, i)[n], { label: `Oven ${z.key}` })));
['State', 'ConveyorSpeed', 'CarriersInOven'].forEach(n => add(OVN, null, n, v => v.units().OVEN[n], { label: 'Cure oven' }));
add('Sim', null, 'SimSpeed', null, { writable: true, label: 'Simulation' });
add('Sim', null, 'ScenarioFilmLow', null, { writable: true, label: 'Simulation' });
add('Sim', null, 'SimClock', null, { label: 'Simulation' });

export const SIGNAL_BY_PATH = new Map(SIGNALS.map(s => [s.path, s]));

/* tags.json as the original's --spec wrote it */
export const spec = () => SIGNALS.map(t => ({ nodeId: t.nodeId, path: t.path, equipmentCode: t.equipmentCode, unit: t.unit, module: t.module, name: t.name, dataType: t.dataType, unitText: t.unitText, min: t.min, max: t.max, signalType: t.signalType, writable: t.writable }));

/*
 * The process: the original world (world.mjs) and its simulated clock. `ms` is simulated milliseconds since
 * the line started; values(ms) gives every process signal at that instant, by path.
 */
export function createLine() {
  const world = createWorld();
  const view = ms => {
    const min = ms / 60000, sec = ms / 1000, round = Math.floor(min / world.cycle.period);
    const w = world.snapshot(min, sec, round);
    const memo = new Map();
    const once = (k, fn) => { if (!memo.has(k)) { memo.set(k, fn()); } return memo.get(k); };
    return {
      w, sec,
      tank: k => once('t' + k.id, () => world.tankSignals(k, w, sec)),
      crane: c => once('c' + c, () => world.craneSignals(c, w, sec)),
      zone: (z, i) => once('z' + i, () => world.ovenSignals(z, i, w, sec)),
      units: () => once('u', () => world.unitSignals(w, sec))
    };
  };
  return {
    world,
    get filmLow() { return world.state.filmLow; },
    set filmLow(v) { world.state.filmLow = !!v; },
    view,
    values(ms) {
      const v = view(ms);
      const out = new Map();
      for (const s of SIGNALS) { if (s.read) { out.set(s.path, s.read(v)); } }
      return out;
    },
    clock: ms => new Date(CLOCK_EPOCH + ms).toISOString()
  };
}
