/*
 * mini.mjs — tiny in-memory plants for unit tests, resolved through contracts/lib/resolve.mjs
 * (unbound: codes = node keys). One area, one line, machines with optional modules.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolvePlant, loadCatalog } from '../../../contracts/lib/resolve.mjs';
import { Engine } from '../../src/engine.mjs';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const FIXTURES = path.resolve(HERE, '..', '..', '..', 'contracts', 'fixtures');
export const T0 = Date.UTC(2026, 9, 4, 12, 0, 0);   /* 08:00 America/Detroit */

const STRIP = { type: 'continuousStrip', nominalSpeed: 60, threadSpeed: 10, accelSec: 10, pieceLengthM: { min: 3, max: 3 }, piecesPerCutLine: { min: 50, max: 50 }, uowWeightKg: { min: 4000, max: 4000 } };

/*
 * machines: [{ key, signals?, modules?: [{ key, signals?, failureModes? }], failureModes?, alarms?, process?, mode?, plc?, availability?, quality?, params? }]
 * opts: { shifts, line: {sequence, buffers}, products, materials, reasons }
 */
export function miniProfile(machines, opts = {}) {
  const archetypes = {};
  const children = machines.map(m => {
    const aid = 'm' + m.key.replace(/[^A-Za-z0-9]/g, '');
    archetypes[aid] = { id: aid, kind: 'machine', name: 'Test machine ' + m.key, params: m.params || {}, signals: m.signals || [], failureModes: m.failureModes || [], alarms: m.alarms || [] };
    return {
      key: m.key, level: 'WorkUnit', name: 'Machine ' + m.key,
      machine: { archetype: aid, process: m.process || STRIP, mode: m.mode || 'autonomous', ...(m.followsShifts === false ? { followsShifts: false } : {}), plc: m.plc || { commands: m.mode === 'mesDriven' }, availability: m.availability || {}, quality: m.quality || {} },
      children: (m.modules || []).map(mod => {
        const mid = 'x' + mod.key.replace(/[^A-Za-z0-9]/g, '');
        archetypes[mid] = { id: mid, kind: 'module', name: 'Test module ' + mod.key, params: mod.params || {}, signals: mod.signals || [], failureModes: mod.failureModes || [], alarms: mod.alarms || [] };
        return { key: mod.key, level: 'EquipmentModule', name: 'Module ' + mod.key, module: { archetype: mid } };
      })
    };
  });
  const profile = {
    id: 'mini', name: 'Mini', version: '1.0.0',
    unitOfWork: { kind: 'coil', label: 'Coil', idPrefix: 'C-', attributes: [{ name: 'thicknessMm', type: 'number' }, { name: 'widthMm', type: 'number' }, { name: 'weightKg', type: 'number' }] },
    materials: opts.materials || [{ code: 'MAT-A', attributes: { thicknessMm: 0.5, widthMm: 1000 } }],
    products: opts.products || [],
    shifts: opts.shifts || {},
    ambient: opts.ambient || { meanC: 20, dailySwingC: 0 },
    reasons: opts.reasons || {},
    ...(opts.reasonRoles ? { reasonRoles: opts.reasonRoles } : {}),
    sizes: { S: { include: '*' }, M: { include: '*' } },
    tree: [{ key: 'AREA', level: 'Area', name: 'Area', children: [{ key: 'LINE', level: 'ProductionLine', name: 'Line', ...(opts.line ? { line: opts.line } : {}), children }] }]
  };
  return { profile, archetypes };
}

export function miniEngine(machines, opts = {}, engineOpts = {}) {
  const { profile, archetypes } = miniProfile(machines, opts);
  const plant = resolvePlant({ profile, archetypes, size: 'M' });
  const engine = new Engine(plant, { seed: 1, startMs: T0, profile, randomSensorFaults: false, faultRate: 0, ...engineOpts });
  return { engine, plant, profile };
}

export function fixtureEngine(engineOpts = {}) {
  const cat = loadCatalog(FIXTURES);
  const profile = cat.profiles.get('example');
  const plant = resolvePlant({ profile, archetypes: cat.archetypes, binding: cat.bindings.get('example'), size: 'M' });
  const engine = new Engine(plant, { seed: 42, startMs: T0, profile, ...engineOpts });
  return { engine, plant, profile };
}

/* value of a tag by path suffix (e.g. 'RF01/Status/GoodCount') */
export function tagVal(engine, suffix) {
  const i = engine.tags.findIndex(t => t.path.endsWith('/' + suffix) || t.path === suffix);
  if (i < 0) { throw new Error('no tag ' + suffix); }
  return engine.val[i];
}
export function tagQ(engine, suffix) {
  const i = engine.tags.findIndex(t => t.path.endsWith('/' + suffix));
  return engine.q[i] >>> 0;
}
export const sig = (name, behavior, extra = {}) => ({ name, dataType: 'Double', class: 'PROCESS', unit: 'u', lo: -1000, hi: 1000, ...extra, behavior });

/* run until pred() or the sim-time limit; returns true if pred became true */
export function runUntil(engine, pred, limitMs) {
  const end = engine.now + limitMs;
  while (engine.now < end) { engine.step(); if (pred()) { return true; } }
  return false;
}
