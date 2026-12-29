/*
 * coupling.ts — line coupling (profile `line.sequence` + `line.buffers`, contracts/profile.md):
 * an upstream machine that is down starves the one after it, a downstream machine that is down
 * blocks the one before it, and buffers decouple them for a while.
 *
 * A buffer's capacity is in material units (batch, heat, loaf, L, slab, parts …). The engine turns
 * it into MINUTES OF DECOUPLING using the side whose unit it names (local interpretation, reported
 * as a contract gap):
 *   unit == upstream flow rateUnit         → capacity / upstream nominal rate
 *   unit == downstream flow rateUnit       → capacity / downstream nominal rate
 *   unit is a unit-of-work word (batch, heat, lot, coil, order, or the profile's uow kind/label)
 *                                           → capacity × upstream uow cycle minutes
 *   anything else (parts, slab, bag …)     → capacity / downstream piece rate (what it consumes)
 * The level (minutes) fills while the upstream produces (a batch upstream adds one cycle's worth at
 * each batch end) and drains while the downstream produces. Empty + upstream down → downstream
 * Starved; full + downstream down → upstream Blocked. Without a buffer the coupling is tight.
 * Speeds are limited to the slower neighbour only between machines of the same process type.
 */
import type { Engine } from './engine.ts';
import type { Hold, Machine } from './machine.ts';
import type { NumOrRange } from './rng.ts';
import type { Profile, ProfileNode } from './types.ts';

export interface Buffer { capacity: number; unit: string; minutes: number; level: number; basis: string; recalc: () => void; upBatch: boolean }
export interface Line { key: string; seq: Machine[]; bufs: Array<Buffer | null> }

const UOW_WORDS = new Set(['batch', 'heat', 'lot', 'coil', 'order', 'batches', 'heats', 'lots', 'coils']);
const mean = (r: NumOrRange | undefined, d: number): number => (r && typeof r === 'object' ? (r.min + r.max) / 2 : (typeof r === 'number' ? r : d));
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/* expected minutes per unit of work */
function uowCycleMin(m: Machine): number {
  const p = m.proc;
  switch (m.ptype) {
    case 'batch': return p.phases!.reduce((a, ph) => a + mean(ph.durationMin, 10), 0) + mean(p.turnaroundMin, 0);
    case 'cyclic': return mean(p.uowCycles, 500) / Math.max(1e-6, num(m.fNominal(m.ctx)) || 1) + mean(p.setupMin, 0);
    case 'continuousFlow': return mean(p.uowDurationMin, 60);
    default: return 60 + mean(p.setupMin, 0);
  }
}
/* nominal output pieces per minute */
function pieceRate(m: Machine): number {
  const p = m.proc;
  const nom = num(m.fNominal(m.ctx));
  switch (m.ptype) {
    case 'cyclic': return Math.max(1e-6, nom * (p.partsPerCycle || 1));
    case 'continuousFlow': return Math.max(1e-6, nom);
    case 'batch': return Math.max(1e-6, mean(p.batchQty, 1) / Math.max(1e-6, uowCycleMin(m)));
    default: return Math.max(1e-6, nom / Math.max(0.1, m.ctx.cutLength || mean(p.pieceLengthM, 3)));
  }
}

export function buildLines(engine: Engine, profile: Profile | null | undefined): Line[] {
  if (!profile) { return []; }
  const uowWords = new Set(UOW_WORDS);
  for (const w of [engine.plant.unitOfWork?.kind, engine.plant.unitOfWork?.label]) { if (w) { uowWords.add(String(w).toLowerCase()); } }
  const lines: Line[] = [];
  const visit = (nodes: ProfileNode[] | undefined): void => {
    for (const n of nodes || []) {
      if (n.line && n.line.sequence && n.line.sequence.length > 1) {
        const seq = n.line.sequence.map(k => engine.machineByKey.get(k)).filter((m): m is Machine => !!m);
        if (seq.length > 1) {
          const line = n.line;
          const bufs = seq.slice(0, -1).map((u, k): Buffer | null => {
            const b = (line.buffers || []).find(x => x.after === u.key);
            if (!b) { return null; }
            const d = seq[k + 1]!;
            const unit = String(b.unit || '').toLowerCase();
            const buf: Buffer = { capacity: b.capacity, unit: b.unit || '', minutes: 0, level: 0, basis: '', recalc: () => {}, upBatch: false };
            buf.recalc = () => {
              if (u.ptype === 'continuousFlow' && unit && unit === String(u.proc.rateUnit || '').toLowerCase()) { buf.basis = 'upstream rate'; buf.minutes = b.capacity / pieceRate(u); }
              else if (d.ptype === 'continuousFlow' && unit && unit === String(d.proc.rateUnit || '').toLowerCase()) { buf.basis = 'downstream rate'; buf.minutes = b.capacity / pieceRate(d); }
              else if (uowWords.has(unit)) { buf.basis = 'upstream uow cycle'; buf.minutes = b.capacity * uowCycleMin(u); }
              else { buf.basis = 'downstream consumption'; buf.minutes = b.capacity / pieceRate(d); }
              if (!(buf.minutes > 0) || !Number.isFinite(buf.minutes)) { buf.minutes = 0; }
            };
            buf.recalc();
            buf.level = buf.minutes / 2;
            buf.upBatch = u.ptype === 'batch';
            return buf;
          });
          lines.push({ key: n.key, seq, bufs });
          /* a batch upstream fills its buffer by one cycle's worth when a batch completes */
          seq.forEach((u, k) => {
            const buf = bufs[k];
            if (buf && buf.upBatch) { (u.onUowEnd || (u.onUowEnd = [])).push(() => { buf.level = Math.min(buf.minutes, buf.level + uowCycleMin(u)); }); }
          });
        }
      }
      visit(n.children);
    }
  };
  visit(profile.tree);
  return lines;
}

/* speedLimit: the neighbour's target speed. paceLimit: the neighbour's own pace (irregular.mjs), kept apart from its limited
   speed, or two machines with no buffer between them would hold each other at the slowest moment either ever had. */
export function couplingBefore(lines: Line[], stepIdx: number): void {
  for (const l of lines) { for (const m of l.seq) { m.coupling = null; m.speedLimit = Infinity; m.paceLimit = Infinity; } }
  for (const l of lines) {
    for (let k = 0; k < l.seq.length - 1; k++) {
      const u = l.seq[k]!, d = l.seq[k + 1]!, buf = l.bufs[k];
      if (buf && stepIdx % 60 === 0) { const f = buf.minutes ? buf.level / buf.minutes : 0.5; buf.recalc(); buf.level = f * buf.minutes; }
      const uDown = !u.producing && (!u.heldByCoupling || u.stateName === 'Starved');
      const dDown = !d.producing && (!d.heldByCoupling || d.stateName === 'Blocked');
      const empty = !buf || buf.level <= 0;
      const full = !buf || buf.level >= buf.minutes;
      if (uDown && empty) { d.coupling = d._starvedHold || (d._starvedHold = { state: 'Starved', reason: d.reasonFor('upstream') } as Hold); }
      if (dDown && full && !u.coupling) { u.coupling = u._blockedHold || (u._blockedHold = { state: 'Blocked', reason: d.reasonFor('downstream') } as Hold); }
      if (u.ptype === d.ptype && u.producing && d.producing) {
        if (empty && u.targetSpeed > 0) { d.speedLimit = Math.min(d.speedLimit, u.targetSpeed); d.paceLimit = Math.min(d.paceLimit, u.paceLimit, u.pace.runRate); }
        if (full && d.targetSpeed > 0) { u.speedLimit = Math.min(u.speedLimit, d.targetSpeed); u.paceLimit = Math.min(u.paceLimit, d.pace.runRate); }
      }
    }
  }
}

const flowFrac = (m: Machine): number => ((m.stateName === 'Running' || m.stateName === 'Slow') ? Math.max(0, Math.min(1.2, m.ctx.speedPct || 0)) : 0);

export function buffersAfter(lines: Line[], dt: number): void {
  for (const l of lines) {
    for (const m of l.seq) { m.heldByCoupling = !!m.coupling && m.stateName === m.coupling.state; }
    for (let k = 0; k < l.seq.length - 1; k++) {
      const b = l.bufs[k];
      if (!b) { continue; }
      const u = l.seq[k]!, d = l.seq[k + 1]!;
      const fill = b.upBatch ? 0 : flowFrac(u);
      b.level += (fill - flowFrac(d)) * dt / 60;
      if (b.level < 0) { b.level = 0; } else if (b.level > b.minutes) { b.level = b.minutes; }
    }
  }
}
