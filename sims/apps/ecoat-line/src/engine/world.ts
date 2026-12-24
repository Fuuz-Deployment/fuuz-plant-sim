// The e-coat line as a deterministic simulation. State at any simulated time comes from the hoist plan (the same planner the Process
// Configuration screen uses): which carrier is in which tank, where each crane is, what the rectifier is doing. Chemistry, temperatures
// and film build are layered on top. No timers: every value is a pure function of the simulated clock, so any number of OPC UA clients
// sample consistent values.
import { planHoist } from './vendor/plan.ts';
import type { ListedJob, Move } from './vendor/plan.ts';
import { PRESETS } from './vendor/model.ts';
import type { HoistConfig } from './vendor/model.ts';

const dipPreset = PRESETS.find(p => p.code === 'MOCK-ECOAT-DIP');
if (!dipPreset) { throw new Error('the vendored Process Configuration model has no MOCK-ECOAT-DIP preset'); }
const DIP = dipPreset.config as HoistConfig;
const MIX = ['F150', 'SD', 'F150', 'RANGER', 'F150', 'SD', 'F150', 'RANGER', 'SD', 'F150', 'RANGER', 'F150', 'SD', 'F150'];
const QTY: Record<string, number> = { F150: 1, SD: 1, RANGER: 1 };                    // one job = one finished frame
const AREA_A: Record<string, number> = { F150: 960, SD: 640, RANGER: 1280 };            // e-coat current at the start of the dip: depends on the frame's surface area
const OVEN_SECONDS = [3, 8, 8, 4].map(m => m * 60);   // flash, bake 1, bake 2, cool: residence of one carrier
const OVEN_START_DELAY = 3;                            // minutes from leaving the last tank to entering the oven

export type TankKind = 'clean' | 'phosphate' | 'ecoat' | 'uf' | 'di' | 'rinse';
export interface TankDef { id: string; n: number; name: string; code: string; kind: TankKind }
export interface OvenZone { key: string; sp: number; code: string }
/* one carrier of the cycle (a planned job) */
export interface CycleJob { id: string; code: string; release: number; due: number; recipe: string; qty: number }
/* a crane move with its job object (the plan's move carries only the job id) */
export type CraneMove = Omit<Move, 'job'> & { job: ListedJob<CycleJob> };
export type CraneMotion = 'Idle' | 'Travelling' | 'Lifting' | 'Lowering';
export interface CranePosition { pos: number; state: CraneMotion; carrier: string | null }
export interface CraneSnapshot extends CranePosition { moves: number }
export interface TankSnapshot { occupied: boolean; carrier: string | null; dwellS: number; qty: number; recipe: string | null }
export interface OvenSlot { occupied: boolean; carrier: string; progress: number }
/* the line at one simulated instant */
export interface Snapshot {
  t: number;
  round: number;
  tanks: Record<string, TankSnapshot>;
  cranes: CraneSnapshot[];
  oven: OvenSlot[];
  carriersInLine: number;
  carriersInOven: number;
  exited: number;
}
/* signal name → value, for one piece of equipment */
export type Signals = Record<string, string | number | boolean>;

export const slug = (s: string): string => s.toUpperCase().replace(/[^A-Z0-9]+/g, '-');
export const TANKS: TankDef[] = DIP.tanks.map((t, i) => ({ id: t.id, n: i + 1, name: t.name, code: 'MOCK-ECOAT-DIP-' + t.id + '-' + slug(t.name), kind: i === 0 ? 'clean' : i === 2 ? 'phosphate' : i === 6 ? 'ecoat' : i >= 7 ? 'uf' : i === 5 ? 'di' : 'rinse' }));
export const OVEN: OvenZone[] = [{ key: 'FLASH', sp: 110 }, { key: 'BAKE-1', sp: 180 }, { key: 'BAKE-2', sp: 180 }, { key: 'COOL', sp: 35 }].map(s => ({ ...s, code: 'MOCK-ECOAT-OVEN-' + s.key }));

// ---- the cycle: fourteen carriers released ten minutes apart, planned once, then repeated
export function buildCycle() {
  const jobs: CycleJob[] = MIX.map((r, i) => ({ id: 'C' + String(i + 1).padStart(2, '0'), code: 'C' + String(i + 1).padStart(2, '0'), release: i * 10 * 60000, due: i * 10 * 60000 + 120 * 60000, recipe: r, qty: QTY[r]! }));
  const plan = planHoist(DIP, jobs, { cranes: DIP.cranes, sequence: 'release' });
  const period = Math.ceil(plan.makespan + OVEN_START_DELAY + OVEN_SECONDS.reduce((a, b) => a + b, 0) / 60 + 15);
  const moves: CraneMove[][] = [];
  for (let c = 0; c < plan.cranes; c++) moves.push(plan.placed.flatMap(p => p.moves.filter(m => m.crane === c).map(m => ({ ...m, job: p.job }))).sort((a, b) => a.start - b.start));
  return { plan, jobs, period, moves, planned: plan.placed.length };
}
export type Cycle = ReturnType<typeof buildCycle>;

const hash = (s: string): number => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0) / 4294967296; };
// smooth deterministic noise in [-1, 1] for a signal key at a time in seconds
export const noise = (key: string, sec: number, period?: number): number => { const p = hash(key) * 6.28; return 0.6 * Math.sin(sec / (period || 37) + p) + 0.4 * Math.sin(sec / ((period || 37) * 0.31) + p * 1.7); };

function cranePos(ms: CraneMove[], t: number, speed: number, pick: number, drop: number, home: number): CranePosition {
  // position, state and the carrier lifted at minute t
  let prev: CraneMove | null = null;
  for (const m of ms) {
    if (t < m.start) {
      const from = prev ? prev.to : home;
      const travel = Math.abs(m.from - from) / speed;
      const leave = m.start - travel;       // empty trip begins as late as possible; before that the crane waits
      if (t >= leave && travel > 0) return { pos: from + (m.from - from) * ((t - leave) / travel), state: 'Travelling', carrier: null };
      return { pos: from, state: 'Idle', carrier: null };
    }
    if (t <= m.end) {
      if (t < m.start + pick) return { pos: m.from, state: 'Lifting', carrier: m.job.id };
      if (t > m.end - drop) return { pos: m.to, state: 'Lowering', carrier: m.job.id };
      const span = Math.max(m.end - drop - (m.start + pick), 1e-6);
      return { pos: m.from + (m.to - m.from) * ((t - m.start - pick) / span), state: 'Travelling', carrier: m.job.id };
    }
    prev = m;
  }
  return { pos: prev ? prev.to : home, state: 'Idle', carrier: null };
}

export function createWorld() {
  const cycle = buildCycle();
  const speed = DIP.speed, pick = DIP.pickMinutes, drop = DIP.dropMinutes;
  const state = { filmLow: false };
  const lastMoveEnd = Math.max.apply(null, cycle.plan.placed.map(p => p.exit));

  // snapshot at simulated minute m (within the cycle) and the absolute simulated second for noise
  function snapshot(simMin: number, _simSec: number, round: number): Snapshot {
    const t = simMin % cycle.period;
    const w: Snapshot = { t, round, tanks: {}, cranes: [], oven: [], carriersInLine: 0, carriersInOven: 0, exited: 0 };
    TANKS.forEach(k => { w.tanks[k.id] = { occupied: false, carrier: null, dwellS: 0, qty: 0, recipe: null }; });
    cycle.plan.placed.forEach(p => {
      if (t >= p.entry && t < p.exit) w.carriersInLine++;
      if (t >= p.exit) w.exited++;
      p.occ.forEach(o => {
        if (t >= o.a && t < o.b) { const q = w.tanks[o.tank]!; q.occupied = true; q.carrier = p.job.id; q.dwellS = Math.max(0, (t - o.dropEnd) * 60); q.qty = p.job.qty; q.recipe = p.job.recipe; }
      });
      // oven residence
      const eIn = p.exit + OVEN_START_DELAY;
      let at = eIn * 60;
      OVEN_SECONDS.forEach((d, i) => { if (t * 60 >= at && t * 60 < at + d) { w.oven[i] = { occupied: true, carrier: p.job.id, progress: (t * 60 - at) / d }; w.carriersInOven++; } at += d; });
    });
    for (let c = 0; c < cycle.moves.length; c++) { const ms = cycle.moves[c]!; w.cranes.push(Object.assign({ moves: round * ms.length + ms.filter(m => m.end < t).length }, cranePos(ms, t, speed, pick, drop, c === 0 ? 0 : DIP.unloadPosition))); }
    return w;
  }

  // ---- signal functions, per equipment kind. Each takes (w, tank/zone, simSec) and returns a value
  const baseT: Record<TankKind, number> = { clean: 55, phosphate: 48, ecoat: 32, uf: 28, di: 24, rinse: 25 };
  const basePH: Record<TankKind, number> = { clean: 11.2, phosphate: 3.2, ecoat: 5.85, uf: 6.1, di: 6.8, rinse: 7.0 };
  const baseC: Record<TankKind, number> = { clean: 4200, phosphate: 5200, ecoat: 1450, uf: 420, di: 11, rinse: 180 };
  const tankSignals = (k: TankDef, w: Snapshot, s: number): Signals => {
    const q = w.tanks[k.id]!, key = k.code;
    const out: Signals = {
      State: q.occupied ? 'Productive' : 'Idle', Occupied: q.occupied, CarrierId: q.carrier || '', DwellSeconds: q.dwellS,
      Temperature: baseT[k.kind] + 0.35 * noise(key + 'T', s, 90) - (q.occupied ? Math.min(1.5, q.dwellS / 120) : 0) * 0.4,
      Level: 91 + 1.5 * noise(key + 'L', s, 140) - (q.occupied ? 0.4 : 0),
      pH: basePH[k.kind] + (k.kind === 'ecoat' ? 0.06 : 0.03) * noise(key + 'P', s, 210),
      Conductivity: baseC[k.kind] * (1 + 0.02 * noise(key + 'C', s, 260))
    };
    if (k.kind === 'ecoat') {
      const d = q.dwellS, on = q.occupied;
      const volts = on ? 250 * Math.min(1, d / 25) : 0;
      const amps = on ? (AREA_A[q.recipe ?? ''] || 960) * Math.exp(-d / 75) * (volts / 250) : 0;
      // film grows with charge: asymptote 21 um, 18 um when the low-film scenario is on (drum B)
      const asym = state.filmLow ? 17.4 : 21.4;
      out['RectifierVoltage'] = volts + (on ? 1.2 * noise(key + 'V', s, 5) : 0);
      out['RectifierCurrent'] = Math.max(0, amps + (on ? 6 * noise(key + 'A', s, 4) : 0));
      out['FilmBuild'] = on ? asym * (1 - Math.exp(-d / 62)) : 0;
      out['SolidsPct'] = 19.2 + 0.25 * noise(key + 'S', s, 400) - (state.filmLow ? 1.4 : 0);
      out['AnodeCellFlowLpm'] = 38 + 1.2 * noise(key + 'F', s, 60);
      out['BathTurnovers'] = 4.1;
    }
    if (k.kind === 'phosphate') { out['FreeAcidPoints'] = 0.9 + 0.05 * noise(key + 'F', s, 300); out['TotalAcidPoints'] = 24 + 0.4 * noise(key + 'TA', s, 330); out['AcceleratorPoints'] = 3.1 + 0.1 * noise(key + 'AC', s, 280); }
    if (k.kind === 'clean') out['AlkalinityPoints'] = 21 + 0.5 * noise(key + 'AL', s, 320);
    return out;
  };
  const craneSignals = (c: number, w: Snapshot, _s: number): Signals => { const x: CraneSnapshot = w.cranes[c] || { pos: 0, state: 'Idle', carrier: null, moves: 0 }; return { State: x.state === 'Idle' ? 'Idle' : 'Productive', MotionState: x.state, Position: x.pos, CarrierId: x.carrier || '', LoadKg: x.carrier ? (QTY[cycle.jobs.find(j => j.id === x.carrier)?.recipe ?? ''] || 4) * 520 + 900 : 0, MovesCompleted: x.moves }; };
  const ovenSignals = (z: OvenZone, i: number, w: Snapshot, s: number): Signals => {
    const occ = w.oven[i];
    const dip = occ ? (occ.progress < 0.15 ? -7 * (1 - occ.progress / 0.15) : 0) : 0;
    return { State: occ ? 'Productive' : 'Idle', Occupied: !!occ, CarrierId: occ ? occ.carrier : '', Setpoint: z.sp, Temperature: z.sp + dip + (z.sp > 100 ? 0.9 : 0.4) * noise(z.code + 'T', s, 50), BurnerOn: z.key !== 'COOL' && (noise(z.code + 'B', s, 25) > -0.2), FanSpeedPct: z.key === 'COOL' ? 80 + 4 * noise(z.code + 'F', s, 70) : 62 + 3 * noise(z.code + 'F', s, 70) };
  };
  const unitSignals = (w: Snapshot, s: number): { DIP: Signals; OVEN: Signals } => ({ DIP: { State: w.carriersInLine > 0 ? 'Productive' : 'Idle', CarriersInLine: w.carriersInLine, CarriersCompleted: w.exited + (w.round || 0) * cycle.planned, ThroughputPerHour: Math.round((cycle.planned / (cycle.plan.makespan / 60)) * 10) / 10, CycleMinutes: Math.round(cycle.period) },
    OVEN: { State: w.carriersInOven > 0 ? 'Productive' : 'Idle', ConveyorSpeed: 3.0 + 0.02 * noise('conv', s, 80), CarriersInOven: w.carriersInOven } });
  return { cycle, state, snapshot, tankSignals, craneSignals, ovenSignals, unitSignals, lastMoveEnd };
}
export type World = ReturnType<typeof createWorld>;
