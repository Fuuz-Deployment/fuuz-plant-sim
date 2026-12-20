/*
 * VENDORED: from model.ts of the MES app's Process Configuration screen
 * (csFuuz/fuuz-isa95-mes, fuuz/accelerators/isa95-pure-mes/screens/processConfiguration/src/model.ts, commit 6d088b1fc).
 * The code is the upstream file, with strict types added in this app (types only: esbuild of this file gives the
 * same JavaScript as esbuild of the upstream file). Do not change the logic here: change the source there, then
 *   PROCESS_CONFIG_SRC=<that src folder> npm run vendor-planner
 * reports whether this copy still matches and, if not, writes the new upstream JavaScript to port in.
 */

export interface Kind { id: string; label: string; hint: string }
export interface Tank { id: string; name: string; position: number }
export interface Step { tank: string; dwellMin: number; dwellMax: number | null }
export interface Recipe { id: string; name: string; productCode?: string; strategyCode?: string; steps: Step[] }
export interface HoistConfig { cranes: number; speed: number; pickMinutes: number; dropMinutes: number; minSeparation: number; loadPosition: number; unloadPosition: number; tanks: Tank[]; recipes: Recipe[] }
export interface BatchConfig { runsThroughBreaks: boolean; vessels: Array<{ id: string; positions: number; weight: number | null }>; programs: Array<{ program: string; positions: number; cycleMinutes: number; compatibleWith: string[] }> }
export interface FlowConfig { loopLength: number; pitch: number; speedOptions: number[]; stripMinutes: number; stations: Array<{ id: string; length: number }> }
export interface NetworkConfig {
  blocks: Array<{ id: string; name: string; equipmentId: string; parentId?: string }>;
  paths: Array<{ from: string; to: string; lagMinutes: number; maxLagMinutes: number | null }>;
  routes: Array<{ id: string; name: string; steps: Array<{ block: string; procMin: number; setupKey: string; reworkBlock?: string; reworkMin?: number }> }>;
}
export type ProcessConfig = HoistConfig | BatchConfig | FlowConfig | NetworkConfig;
export interface Preset { kind: string; label: string; code: string; name: string; notes: string; config: ProcessConfig }

/* a configuration as the screen holds it while it is edited: any field may be missing or of the wrong type */
export interface ConfigInput {
  [k: string]: unknown;
  tanks?: Array<{ id?: string; position?: unknown }>;
  recipes?: Array<{ id?: string; steps?: Array<{ tank?: string; dwellMin?: unknown; dwellMax?: unknown }> }>;
  vessels?: Array<{ id?: string; positions?: unknown }>;
  programs?: Array<{ program?: string; positions?: unknown; cycleMinutes?: unknown }>;
  speedOptions?: unknown[];
  stations?: Array<{ id?: string; length?: unknown }>;
  blocks?: Array<{ id?: string; parentId?: string }>;
  paths?: Array<{ from?: string; to?: string; lagMinutes?: unknown }>;
  routes?: Array<{ id?: string; steps?: Array<{ block?: string; procMin?: unknown; reworkBlock?: string; reworkMin?: unknown }> }>;
}
export interface HoistKpis { inLine: number; takt: number; perHour: number; limiting: string; tankTakt: number; craneTakt: number }

const KINDS: Kind[] = [
  { id: "hoist", label: "Hoist / tanks", hint: "Dip lines where a crane moves carriers through tanks: e-coat, anodize, plating." },
  { id: "batch", label: "Batch vessels", hint: "Ovens, autoclaves, reactors: loads grouped by program, with a cycle time." },
  { id: "flow", label: "Flow line", hint: "Conveyor loops with a pitch, line speeds and stations: paint, cure oven." },
  { id: "network", label: "Network", hint: "Blocks in series with a lag between them: body, paint, assembly." }
];
const num = (v: unknown): v is number => typeof v === "number" && isFinite(v);
const L = <T>(x: T[] | null | undefined): T[] => Array.isArray(x) ? x : [];
const r1 = (n: number) => Math.round(n * 10) / 10;
function blank(kind: string): ProcessConfig {
  if (kind === "hoist") return { cranes: 1, speed: 30, pickMinutes: 0.5, dropMinutes: 0.5, minSeparation: 0, loadPosition: 0, unloadPosition: 20, tanks: [{ id: "T1", name: "Tank 1", position: 10 }], recipes: [{ id: "R1", name: "Recipe 1", steps: [{ tank: "T1", dwellMin: 5, dwellMax: 8 }] }] };
  if (kind === "batch") return { runsThroughBreaks: false, vessels: [{ id: "V1", positions: 10, weight: null }], programs: [{ program: "P1", positions: 5, cycleMinutes: 60, compatibleWith: [] }] };
  if (kind === "flow") return { loopLength: 100, pitch: 5, speedOptions: [2, 3], stripMinutes: 0, stations: [{ id: "S1", length: 20 }] };
  return { blocks: [{ id: "B1", name: "Block 1", equipmentId: "" }, { id: "B2", name: "Block 2", equipmentId: "" }], paths: [{ from: "B1", to: "B2", lagMinutes: 10, maxLagMinutes: null }], routes: [{ id: "R1", name: "Route 1", steps: [{ block: "B1", procMin: 30, setupKey: "" }, { block: "B2", procMin: 30, setupKey: "" }] }] };
}
const ECOAT_TANKS: Tank[] = ([
  ["T1", "Alkaline clean"],
  ["T2", "Rinse 1"],
  ["T3", "Phosphate"],
  ["T4", "Rinse 2"],
  ["T5", "Seal"],
  ["T6", "DI rinse"],
  ["T7", "E-coat"],
  ["T8", "UF rinse 1"],
  ["T9", "UF rinse 2"]
] as Array<[string, string]>).map((t, i) => ({ id: t[0], name: t[1], position: 8 + i * 8 }));
const step = (tank: string, dwellMin: number, dwellMax: number | null): Step => ({ tank, dwellMin, dwellMax });
const recipe = (id: string, name: string, d: Array<[number, number | null]>): Recipe => ({ id, name, productCode: "MOCK-FRAME-" + id, strategyCode: "MOCK-RCP-" + id, steps: d.map((x, i) => step("T" + (i + 1), x[0], x[1])) });
const PRESETS: Preset[] = [
  {
    kind: "hoist",
    label: "E-coat dip line (truck frames)",
    code: "MOCK-ECOAT-DIP",
    name: "E-coat dip line",
    notes: "Truck frame e-coat: 9 tanks, 2 cranes. Dwell windows are demo values; the phosphate and e-coat tanks carry the tight maximums.",
    config: {
      cranes: 2,
      speed: 30,
      pickMinutes: 0.5,
      dropMinutes: 0.5,
      minSeparation: 8,
      loadPosition: 0,
      unloadPosition: 80,
      tanks: ECOAT_TANKS,
      recipes: [
        recipe("F150", "F-150 frame", [[5, 7], [1, 2], [3, 5], [1, 2], [1, 2], [1, 2], [3, 4], [1, 3], [1, 3]]),
        recipe("SD", "Super Duty F-250/350 frame", [[6, 8], [2, 3], [4, 6], [2, 3], [2, 3], [2, 3], [4, 5], [1, 3], [1, 3]]),
        recipe("RANGER", "Ranger frame", [[4, 6], [1, 2], [3, 4], [1, 2], [1, 2], [1, 2], [3, 4], [1, 3], [1, 3]])
      ]
    }
  },
  {
    kind: "flow",
    label: "Cure oven conveyor",
    code: "MOCK-ECOAT-OVEN",
    name: "E-coat cure oven",
    notes: "Hanger conveyor through flash-off, two bake zones and cool-down.",
    config: { loopLength: 160, pitch: 4, speedOptions: [2.5, 3, 3.5], stripMinutes: 0, stations: [{ id: "FLASH", length: 20 }, { id: "BAKE-1", length: 30 }, { id: "BAKE-2", length: 30 }, { id: "COOL", length: 40 }] }
  }
];
function problems(kind: string, c: ConfigInput | null | undefined): string[] {
  const p: string[] = [];
  const pos = (x: unknown): x is number => num(x) && x > 0, nn = (x: unknown): x is number => num(x) && x >= 0;
  const dup = <T>(ids: T[]) => ids.filter((x, i) => ids.indexOf(x) !== i);
  if (!c) return ["No configuration."];
  if (kind === "hoist") {
    if (!pos(c.cranes)) p.push("Cranes must be 1 or more.");
    if (!pos(c.speed)) p.push("Crane speed must be above 0.");
    ["pickMinutes", "dropMinutes", "minSeparation", "loadPosition", "unloadPosition"].forEach((k) => {
      if (!nn(c[k])) p.push(k + " must be 0 or more.");
    });
    const ids = L(c.tanks).map((t) => t.id);
    if (!ids.length) p.push("Add at least one tank.");
    if (L(c.tanks).some((t) => !t.id || !nn(t.position))) p.push("Every tank needs an id and a position.");
    dup(ids).forEach((d) => p.push("Tank id " + d + " is used twice."));
    if (!L(c.recipes).length) p.push("Add at least one recipe.");
    L(c.recipes).forEach((r) => {
      if (!r.id) p.push("A recipe needs an id.");
      if (!L(r.steps).length) p.push("Recipe " + r.id + " has no steps.");
      L(r.steps).forEach((s, i) => {
        const w = "Recipe " + r.id + " step " + (i + 1);
        if (ids.indexOf(s.tank) < 0) p.push(w + ": tank " + (s.tank || "?") + " is not defined.");
        if (!pos(s.dwellMin)) p.push(w + ": minimum dwell must be above 0.");
        if (s.dwellMax !== null && s.dwellMax !== void 0 && (!num(s.dwellMax) || s.dwellMax < (s.dwellMin as number))) p.push(w + ": maximum dwell is below the minimum.");
      });
    });
  } else if (kind === "batch") {
    if (!L(c.vessels).length) p.push("Add at least one vessel.");
    L(c.vessels).forEach((v) => {
      if (!v.id || !pos(v.positions)) p.push("Every vessel needs an id and positive capacity.");
    });
    dup(L(c.vessels).map((v) => v.id)).forEach((d) => p.push("Vessel id " + d + " is used twice."));
    L(c.programs).forEach((g) => {
      if (!g.program || !pos(g.positions) || !pos(g.cycleMinutes)) p.push("Program " + (g.program || "?") + " needs a name, a load and a cycle time.");
    });
  } else if (kind === "flow") {
    if (!pos(c.loopLength)) p.push("Loop length must be above 0.");
    if (!pos(c.pitch)) p.push("Pitch must be above 0.");
    if (!L(c.speedOptions).length || !L(c.speedOptions).every(pos)) p.push("Add at least one line speed above 0.");
    if (!nn(c.stripMinutes)) p.push("Strip minutes must be 0 or more.");
    if (L(c.stations).some((s) => !s.id || !pos(s.length))) p.push("Every station needs an id and a length.");
    const used = L(c.stations).reduce((a, s) => a + (num(s.length) ? s.length : 0), 0);
    if (pos(c.loopLength) && used > (c.loopLength as number)) p.push("Stations (" + used + ") are longer than the loop (" + c.loopLength + ").");
  } else if (kind === "network") {
    const ids = L(c.blocks).map((b) => b.id);
    if (!ids.length) p.push("Add at least one block.");
    if (L(c.blocks).some((b) => !b.id)) p.push("Every block needs an id.");
    dup(ids).forEach((d) => p.push("Block id " + d + " is used twice."));
    L(c.paths).forEach((a) => {
      if (ids.indexOf(a.from) < 0 || ids.indexOf(a.to) < 0 || !nn(a.lagMinutes)) p.push("Every path needs two known blocks and a lag of 0 or more.");
    });
    L(c.blocks).forEach((b) => {
      if (b.parentId && (ids.indexOf(b.parentId) < 0 || b.parentId === b.id || (L(c.blocks).find((x) => x.id === b.parentId) || ({} as { parentId?: string })).parentId)) p.push("Sub-block " + b.id + " must hang off a main block.");
    });
    L(c.routes).forEach((r) => L(r.steps).forEach((s) => {
      if (ids.indexOf(s.block) < 0 || !pos(s.procMin)) p.push("Route " + r.id + " has a step with an unknown block or no process time.");
      if (s.reworkBlock) {
        const rb = L(c.blocks).find((x) => x.id === s.reworkBlock);
        if (!rb || rb.parentId !== s.block) p.push("Route " + r.id + ": the rework block " + s.reworkBlock + " is not a sub-block of " + s.block + ".");
        else if (!pos(s.reworkMin)) p.push("Route " + r.id + ": give the rework at " + s.reworkBlock + " a time in minutes.");
      }
    }));
  }
  return p;
}
function hoistKpis(c: Partial<HoistConfig>, rec: Partial<Recipe> | null | undefined): HoistKpis | null {
  const steps = L(rec && rec.steps).filter((s) => num(s.dwellMin));
  if (!steps.length || !num(c.speed) || !num(c.cranes)) return null;
  const move = (c.pickMinutes || 0) + (c.dropMinutes || 0);
  const inLine = steps.reduce((a, s) => a + s.dwellMin, 0) + (steps.length + 1) * move;
  let worst = steps[0]!;
  steps.forEach((s) => {
    if (s.dwellMin > worst.dwellMin) worst = s;
  });
  const tankTakt = worst.dwellMin + move;
  const craneTakt = ((steps.length + 1) * move + 2 * Math.abs((c.unloadPosition || 0) - (c.loadPosition || 0)) / c.speed) / c.cranes;
  const takt = Math.max(tankTakt, craneTakt);
  const tank = L(c.tanks).find((t) => t.id === worst.tank);
  return { inLine: r1(inLine), takt: r1(takt), perHour: r1(60 / takt), limiting: craneTakt > tankTakt ? "cranes" : "tank " + (tank && tank.name ? tank.name : worst.tank), tankTakt: r1(tankTakt), craneTakt: r1(craneTakt) };
}
export {
  KINDS,
  PRESETS,
  blank,
  hoistKpis,
  problems
};
