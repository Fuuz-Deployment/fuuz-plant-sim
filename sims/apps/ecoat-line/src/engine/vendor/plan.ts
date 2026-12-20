/*
 * VENDORED: from plan.ts of the MES app's Process Configuration screen
 * (csFuuz/fuuz-isa95-mes, fuuz/accelerators/isa95-pure-mes/screens/processConfiguration/src/plan.ts, commit 6d088b1fc).
 * The code is the upstream file, with strict types added in this app (types only: esbuild of this file gives the
 * same JavaScript as esbuild of the upstream file, less its unused `at` helper). Do not change the logic here:
 * change the source there, then
 *   PROCESS_CONFIG_SRC=<that src folder> npm run vendor-planner
 * reports whether this copy still matches and, if not, writes the new upstream JavaScript to port in.
 */
import type { Recipe, Tank } from './model.ts';

/* the line as planHoist reads it (a HoistConfig; missing numbers fall back as below) */
export interface PlanConfig { cranes?: number; speed?: number; pickMinutes?: number; dropMinutes?: number; loadPosition?: number; unloadPosition?: number; tanks?: Tank[]; recipes?: Recipe[] }
export interface PlanJob { id: string; release: number; due?: number | null; recipe: string }
export interface PlanOptions { whole?: boolean; cranes?: number; sequence?: string }
export type ListedJob<J> = J & { rel: number; dueMin: number | null };
export interface Move { job: string; crane: number; k: number; from: number; to: number; fromTank: string; toTank: string; start: number; end: number }
interface Stay { tank: string; dropBegin: number; dropEnd: number; dwellMin: number }
export interface Occupancy { tank: string; a: number; b: number; dropEnd: number; pickStart: number; dwell: number; dwellMin: number }
export interface Placed<J> { job: ListedJob<J>; entry: number; exit: number; inLine: number; wait: number; late: number | null; occ: Occupancy[]; moves: Move[] }
export interface HoistPlan<J> {
  base: number;
  cranes: number;
  placed: Array<Placed<J>>;
  unplaced: Array<{ job: ListedJob<J>; why: string }>;
  makespan: number;
  kpis: { jobs: number; unplaced: number; makespan: number; late: number; totalLate: number; avgInLine: number; craneBusyPct: number[]; perHour: number };
}
/* what recipeFor / jobsFromRows look up: hoist recipes, network routes or batch programs */
export interface Plannable { id?: string; program?: string; productCode?: string }
export interface PlannableConfig { recipes?: Plannable[]; routes?: Plannable[]; programs?: Plannable[] }
/* a job order row from the MES GraphQL query */
export interface JobRow {
  id: string;
  code: string;
  quantity: number;
  startAt: string;
  endAt?: string | null;
  jobOrderMaterialRequirements?: { edges?: Array<{ node: { useId: string; jobOrderMaterialRequirementDefinitions?: { edges?: Array<{ node?: { materialDefinition?: { code: string } | null } | null }> } } }> };
}

const STEP_FINE = 0.25;
function planHoist<J extends PlanJob>(cfg: PlanConfig, jobs: J[], opts?: PlanOptions | null): HoistPlan<J> {
  const o = opts || {};
  const STEP = o.whole ? 1 : STEP_FINE;
  const cranes = Math.max(1, Math.round(o.cranes || cfg.cranes || 1));
  const speed = (cfg.speed as number) > 0 ? cfg.speed as number : 30, pick = cfg.pickMinutes || 0, drop = cfg.dropMinutes || 0;
  const pos: Record<string, number> = {};
  (cfg.tanks || []).forEach((t) => {
    pos[t.id] = t.position;
  });
  const trip = (d: number) => o.whole ? Math.ceil(Math.abs(d) / speed - 1e-9) : Math.abs(d) / speed;
  const load = cfg.loadPosition || 0, unload = cfg.unloadPosition || 0;
  const recipes: Record<string, Recipe> = {};
  (cfg.recipes || []).forEach((r) => {
    recipes[r.id] = r;
  });
  const base = jobs.length ? Math.min.apply(null, jobs.map((j) => j.release)) : 0;
  const list: Array<ListedJob<J>> = jobs.map((j) => ({ ...j, rel: (j.release - base) / 6e4, dueMin: j.due == null ? null : (j.due - base) / 6e4 }));
  if (o.sequence === "due") list.sort((a, b) => (a.dueMin == null ? 1e9 : a.dueMin) - (b.dueMin == null ? 1e9 : b.dueMin) || a.rel - b.rel);
  else list.sort((a, b) => a.rel - b.rel);
  const craneMoves: Move[][] = [];
  for (let c = 0; c < cranes; c++) craneMoves.push([]);
  const tankRes: Record<string, Array<{ a: number; b: number; job: string }>> = {};
  const free = (tank: string, a: number, b: number) => !(tankRes[tank] || []).some((r) => a < r.b && r.a < b);
  const placed: Array<Placed<J>> = [], unplaced: Array<{ job: ListedJob<J>; why: string }> = [];
  const craneOk = (c: number, s: number, dur: number, x: number, y: number) => {
    const ms = craneMoves[c]!;
    for (let i = 0; i < ms.length; i++) {
      const m = ms[i]!;
      if (m.end <= s) {
        if (m.end + trip(m.to - x) > s + 1e-9) return false;
      } else if (m.start >= s + dur) {
        if (s + dur + trip(y - m.from) > m.start + 1e-9) return false;
      } else return false;
    }
    return true;
  };
  list.forEach((job) => {
    const rec = recipes[job.recipe];
    if (!rec || !(rec.steps || []).length) {
      unplaced.push({ job, why: "No recipe " + job.recipe });
      return;
    }
    const steps = rec.steps;
    for (let delay = 0; delay < 900; delay += STEP) {
      const entry = job.rel + delay;
      const moves: Move[] = [], stays: Stay[] = [];
      let ready = entry, okAll = true;
      for (let k = 0; k <= steps.length && okAll; k++) {
        const from = k === 0 ? load : pos[steps[k - 1]!.tank]!, to = k === steps.length ? unload : pos[steps[k]!.tank]!;
        const dur = pick + trip(to - from) + drop;
        let found = false;
        for (let s = ready; s < ready + 120 && !found; s += STEP) {
          const dropBegin = s + pick + trip(to - from);
          if (k < steps.length && !free(steps[k]!.tank, dropBegin, dropBegin + steps[k]!.dwellMin + pick)) continue;
          for (let c = 0; c < cranes; c++) {
            if (!craneOk(c, s, dur, from, to)) continue;
            if (k > 0) {
              const prev = stays[k - 1]!, waited = s - prev.dropEnd;
              const max = steps[k - 1]!.dwellMax;
              if (typeof max === "number" && waited > max + 1e-9) continue;
              if (!free(prev.tank, prev.dropBegin, s + pick)) continue;
            }
            const mv: Move = { job: job.id, crane: c, k, from, to, fromTank: k === 0 ? "LOAD" : steps[k - 1]!.tank, toTank: k === steps.length ? "UNLOAD" : steps[k]!.tank, start: s, end: s + dur };
            moves.push(mv);
            if (k < steps.length) {
              stays.push({ tank: steps[k]!.tank, dropBegin, dropEnd: s + dur, dwellMin: steps[k]!.dwellMin });
              ready = s + dur + steps[k]!.dwellMin;
            }
            found = true;
            break;
          }
        }
        if (!found) okAll = false;
      }
      if (!okAll) continue;
      const occ: Occupancy[] = stays.map((st, i) => ({ tank: st.tank, a: st.dropBegin, b: moves[i + 1]!.start + pick, dropEnd: st.dropEnd, pickStart: moves[i + 1]!.start, dwell: moves[i + 1]!.start - st.dropEnd, dwellMin: st.dwellMin }));
      if (occ.some((x) => !free(x.tank, x.a, x.b))) continue;
      occ.forEach((x) => {
        (tankRes[x.tank] = tankRes[x.tank] || []).push({ a: x.a, b: x.b, job: job.id });
      });
      moves.forEach((m) => craneMoves[m.crane]!.push(m));
      const exit = moves[moves.length - 1]!.end;
      placed.push({ job, entry: moves[0]!.start, exit, inLine: exit - moves[0]!.start, wait: moves[0]!.start - job.rel, late: job.dueMin == null ? null : Math.max(0, exit - job.dueMin), occ, moves });
      return;
    }
    unplaced.push({ job, why: "No feasible slot within 15 hours" });
  });
  const makespan = placed.reduce((a, p) => Math.max(a, p.exit), 0);
  const craneBusy = craneMoves.map((ms) => ms.reduce((a, m) => a + (m.end - m.start), 0));
  const lateJobs = placed.filter((p) => p.late !== null && p.late > 0.01);
  return {
    base,
    cranes,
    placed,
    unplaced,
    makespan,
    kpis: {
      jobs: placed.length,
      unplaced: unplaced.length,
      makespan: Math.round(makespan),
      late: lateJobs.length,
      totalLate: Math.round(lateJobs.reduce((a, p) => a + p.late!, 0)),
      avgInLine: placed.length ? Math.round(placed.reduce((a, p) => a + p.inLine, 0) / placed.length * 10) / 10 : 0,
      craneBusyPct: makespan ? craneBusy.map((b) => Math.round(100 * b / makespan)) : [],
      perHour: makespan ? Math.round(placed.length / (makespan / 60) * 10) / 10 : 0
    }
  };
}
function recipeFor(cfg: PlannableConfig | null | undefined, productCode: string | null | undefined): { item: Plannable | null; by: "product" | "name" | null } {
  const list = cfg && (cfg.recipes || cfg.routes || cfg.programs) || [];
  const idOf = (r: Plannable) => r.id !== void 0 ? r.id : r.program;
  const hit = list.find((r) => r.productCode && r.productCode === productCode);
  if (hit) return { item: hit, by: "product" };
  const tail = String(productCode || "").split("-").pop();
  const guess = list.find((r) => idOf(r) === tail);
  return guess ? { item: guess, by: "name" } : { item: null, by: null };
}
function jobsFromRows(rows: JobRow[] | null | undefined, cfg?: PlannableConfig | null) {
  return (rows || []).map((j) => {
    const mr = ((j.jobOrderMaterialRequirements || ({} as NonNullable<JobRow["jobOrderMaterialRequirements"]>)).edges || []).map((e) => e.node).find((n) => n.useId === "Produced");
    const def = mr ? ((mr.jobOrderMaterialRequirementDefinitions || ({} as NonNullable<typeof mr.jobOrderMaterialRequirementDefinitions>)).edges || [])[0] : null;
    const code = def && def.node && def.node.materialDefinition ? def.node.materialDefinition.code : "";
    const r = recipeFor(cfg, code);
    return { id: j.id, code: j.code, qty: j.quantity, release: Date.parse(j.startAt), due: j.endAt ? Date.parse(j.endAt) : null, product: code, recipe: r.item ? r.item.id !== void 0 ? r.item.id : r.item.program : code.split("-").pop(), matchedBy: r.by };
  }).filter((j) => isFinite(j.release));
}
export {
  jobsFromRows,
  planHoist,
  recipeFor
};
