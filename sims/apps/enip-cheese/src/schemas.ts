/*
 * schemas.ts — Effect Schemas for everything the cheese plant itself takes in from outside the process:
 *
 *   env              PROTOCOL_PORT, ADVERTISE_HOST, ADVERTISE_PORT (read once at start), BIND_HOST, NETWORK_PORT (read by main())
 *   settings         the plant program, Protocol settings → cheese (validateSettings in main.ts adds these to the
 *                    controller checks of @fuuz-sims/enip-logix)
 *   tag addresses    the address block's shape (the Logix tag path, type and access rules stay in @fuuz-sims/enip-logix)
 *   HMI writes       the vat number written to HMI.VatHold / HMI.VatResume
 *
 * Each rule carries the message the simulator reports for it, word for word as before (the UI and tests show them),
 * and the messages come out in the same order. The per-tick plant logic stays plain TypeScript. Only this file imports
 * effect: callers get string lists, plain values or a Decoded result.
 */
import * as Result from 'effect/Result';
import * as Schema from 'effect/Schema';
import * as SchemaIssue from 'effect/SchemaIssue';

/* what the decode functions below return */
export type Decoded<A> = { ok: true; value: A } | { ok: false; error: string };
const formatter = SchemaIssue.makeFormatterStandardSchemaV1();

/* the messages of a failed decode, in schema order; [] when it decoded */
function messages<A>(r: Result.Result<A, Schema.SchemaError>): string[] {
  if (Result.isSuccess(r)) { return []; }
  return formatter(r.failure.issue).issues.map(i => i.message);
}

const msg = (message: string) => ({ message });
/* any value, checked as the old code did (+x, includes, typeof): pred sees the raw value */
const rule = (pred: (x: unknown) => boolean, message: string) => Schema.Unknown.check(Schema.makeFilter(pred, msg(message)));
const OPTIONS = { errors: 'all', onExcessProperty: 'ignore' } as const;
const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/* ── env ── */

const isPort = (s: string) => s === '' || (/^\d+$/.test(s) && +s <= 65535);
const isHost = (s: string) => !/[\s/]/.test(s);
const Env = Schema.Struct({
  PROTOCOL_PORT: Schema.optionalKey(Schema.String.check(Schema.makeFilter(isPort, msg('PROTOCOL_PORT must be a TCP port 0-65535')))),
  ADVERTISE_HOST: Schema.optionalKey(Schema.String.check(Schema.makeFilter(isHost, msg('ADVERTISE_HOST must be a host name or address')))),
  ADVERTISE_PORT: Schema.optionalKey(Schema.String.check(Schema.makeFilter(isPort, msg('ADVERTISE_PORT must be a TCP port 0-65535'))))
});
const decodeEnvResult = Schema.decodeUnknownResult(Env, OPTIONS);
const Listen = Schema.Struct({
  BIND_HOST: Schema.optionalKey(Schema.String.check(Schema.makeFilter(isHost, msg('BIND_HOST must be a host name or address')))),
  NETWORK_PORT: Schema.optionalKey(Schema.String.check(Schema.makeFilter(isPort, msg('NETWORK_PORT must be a TCP port 0-65535'))))
});
const decodeListenResult = Schema.decodeUnknownResult(Listen, OPTIONS);

function given(env: Readonly<Record<string, string | undefined>>, keys: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of keys) { const v = env[k]; if (v !== undefined) { out[k] = v; } }
  return out;
}

export interface CheeseEnv {
  protocolPort: number;
  /* what the Device page shows clients to use */
  advertiseHost: string;
  advertisePort: number;
}

/* the protocol's environment (defaults: port 44818, host localhost, advertised port = the protocol port); throws on a bad value */
export function decodeEnv(env: Readonly<Record<string, string | undefined>>): CheeseEnv {
  const r = decodeEnvResult(given(env, ['PROTOCOL_PORT', 'ADVERTISE_HOST', 'ADVERTISE_PORT']));
  if (Result.isFailure(r)) { throw new Error(messages(r).join('; ')); }
  const e = r.success;
  const protocolPort = +(e.PROTOCOL_PORT || 44818);
  return { protocolPort, advertiseHost: e.ADVERTISE_HOST || 'localhost', advertisePort: +(e.ADVERTISE_PORT || protocolPort) };
}

/* where EtherNet/IP listens: BIND_HOST (absent or '' = every address) and NETWORK_PORT, a second TCP port on every
   address for a gateway on another computer (absent, '' or 0 = none); throws on a bad value */
export function decodeListen(env: Readonly<Record<string, string | undefined>>): { host: string | undefined; networkPort: number | undefined } {
  const r = decodeListenResult(given(env, ['BIND_HOST', 'NETWORK_PORT']));
  if (Result.isFailure(r)) { throw new Error(messages(r).join('; ')); }
  return { host: r.success.BIND_HOST || undefined, networkPort: +(r.success.NETWORK_PORT || 0) || undefined };
}

/* ── settings: the plant program (settings.cheese) ── */

export interface Recipe {
  prefix: string;
  product: string;
  fillL: number;
  setTemp: number;
  cookTemp: number;
  ripenMin: number;
  setMin: number;
  cutMin: number;
  cookMin: number;
  stirMin: number;
  drainMin: number;
  cipMin: number;
  milkpH: number;
  ripenpH: number;
  cutpH: number;
  drainpH: number;
  /* cheddar: the curd pH the mill starts at */
  millpH?: number;
  /* mozzarella: the curd pH the stretcher starts at */
  stretchpH?: number;
  yieldPct: number;
  rennetLper1000: number;
  starterPct: number;
}

export interface CheeseConfig {
  recipes: Record<string, Recipe>;
  /* one recipe name per vat (1-6 vats) */
  vatRecipes: string[];
  tankerIntervalMin: number;
  tankerVolumeL: { min: number; max: number };
  unloadLpm: number;
  sampleMin: number;
  rinseMin: number;
  siloCapacityL: number;
  holdTubeL: number;
  htstCipAfterH: number;
  htstCipMin: number;
  cheddaringTauS: number;
  millCapacityKgph: number;
  blockKg: number;
  packIdealBpm: number;
  shipBlocksPerH: number;
  equipmentFaults: boolean;
  /* random equipment fault kind → MTBF in hours (0 = never) */
  faultMtbfH: Record<string, number>;
}

const DEFAULT_RECIPES = {
  'CHEDDAR-MILD': { prefix: 'CH', product: 'cheddar', fillL: 18000, setTemp: 31.0, cookTemp: 38.5, ripenMin: 45, setMin: 30, cutMin: 15, cookMin: 35, stirMin: 35, drainMin: 15, cipMin: 15,
    milkpH: 6.65, ripenpH: 6.58, cutpH: 6.50, drainpH: 6.20, millpH: 5.40, yieldPct: 10.2, rennetLper1000: 0.20, starterPct: 1.0 },
  'MOZZ-LMPS': { prefix: 'MZ', product: 'mozzarella', fillL: 18000, setTemp: 33.0, cookTemp: 41.0, ripenMin: 30, setMin: 25, cutMin: 10, cookMin: 25, stirMin: 30, drainMin: 15, cipMin: 15,
    milkpH: 6.65, ripenpH: 6.55, cutpH: 6.45, drainpH: 6.05, stretchpH: 5.25, yieldPct: 10.8, rennetLper1000: 0.18, starterPct: 1.2 }
} satisfies Record<string, Recipe>;

/* the plant program's defaults (settings.cheese overrides them key by key, a recipe's keys included) */
export const DEFAULTS = {
  recipes: DEFAULT_RECIPES,
  vatRecipes: ['CHEDDAR-MILD', 'CHEDDAR-MILD', 'CHEDDAR-MILD', 'CHEDDAR-MILD', 'CHEDDAR-MILD', 'MOZZ-LMPS'],
  tankerIntervalMin: 50, tankerVolumeL: { min: 21000, max: 24500 }, unloadLpm: 800, sampleMin: 8, rinseMin: 6, siloCapacityL: 120000,
  holdTubeL: 202.5, htstCipAfterH: 16, htstCipMin: 45,
  cheddaringTauS: 5000, millCapacityKgph: 4500, blockKg: 18.3, packIdealBpm: 4, shipBlocksPerH: 250,
  equipmentFaults: true,
  faultMtbfH: { VAT_AGITATOR: 300, CHED_MILL_JAM: 120, PKG_SEAL_FAULT: 60, BLOCKFORMER_VAC: 200, RCV_PUMP_FAULT: 250, STRETCHER_FAULT: 200 }
} satisfies CheeseConfig;

/* a recipe with its missing keys from the default of its name, else the default of its product */
const fullRecipe = (name: string, r: Partial<Recipe>): Recipe =>
  ({ ...((DEFAULTS.recipes as Record<string, Recipe>)[name] ?? DEFAULTS.recipes[r.product === 'mozzarella' ? 'MOZZ-LMPS' : 'CHEDDAR-MILD']), ...r });

/* the live plant program: the defaults with settings.cheese over them (validateSettings has checked it) */
export function cheeseConfigOf(settings: Record<string, unknown> | null | undefined): CheeseConfig {
  const c = (settings?.['cheese'] || {}) as Partial<CheeseConfig>;
  const own = Object.fromEntries(Object.entries(c.recipes || {}).map(([n, r]) => [n, fullRecipe(n, r)]));
  return { ...DEFAULTS, ...c, recipes: { ...DEFAULTS.recipes, ...own }, faultMtbfH: { ...DEFAULTS.faultMtbfH, ...(c.faultMtbfH || {}) } };
}

const CheeseObject = rule(isObject, 'cheese must be an object');
const decodeCheeseObjectResult = Schema.decodeUnknownResult(CheeseObject, OPTIONS);

/* cheese.vatRecipes: 1-6 names, each a recipe (the defaults' or settings.cheese.recipes'); `known` is that merged map */
const VAT_RECIPES = 'cheese.vatRecipes must list 1-6 recipe names (one per vat)';
const vatRecipesErrors = (v: unknown, known: Record<string, unknown>): string[] => messages(Schema.decodeUnknownResult(
  Schema.Unknown.check(
    Schema.makeFilter((x: unknown) => Array.isArray(x) && x.length >= 1 && x.length <= 6, msg(VAT_RECIPES), true),
    Schema.makeFilter((x: unknown) => (x as unknown[]).filter(n => !known[String(n)]).map(n => `cheese.vatRecipes: unknown recipe ${String(n)}`))
  ), OPTIONS)(v));

/* one recipe: an object, then the numbers that must be positive (in this order), Vat.Volume's range, cook above set, the product */
const RECIPE_NUMBERS = ['fillL', 'setTemp', 'cookTemp', 'ripenMin', 'setMin', 'cutMin', 'cookMin', 'stirMin', 'drainMin', 'cipMin', 'milkpH', 'ripenpH', 'cutpH', 'drainpH', 'yieldPct', 'millpH', 'stretchpH'] as const;
/* a real number, not a string of one: the plant adds and compares these */
const inRange = (x: unknown, lo: number, hi: number) => typeof x === 'number' && x >= lo && x <= hi;
const positive = (x: unknown) => x === undefined || (Number.isFinite(x) && (x as number) > 0);
const PRODUCTS: readonly unknown[] = ['cheddar', 'mozzarella'];
type Check = (r: unknown) => string[];
function recipeChecks(n: string): Check[] {
  const p = `cheese.recipes.${n}`;
  const numbers = Schema.Struct(Object.fromEntries(RECIPE_NUMBERS.map(k => [k, Schema.optionalKey(rule(positive, `${p}.${k} must be a positive number`))])));
  const fill = Schema.Struct({ fillL: Schema.optionalKey(rule(x => x === undefined || !(Number(x) < 1000 || Number(x) > 20000), `${p}.fillL must be 1000..20000 L (Vat.Volume range)`)) });
  const cook = rule(r => { const o = fullRecipe(n, r as Partial<Recipe>); return !(o.cookTemp < o.setTemp); }, `${p}: cookTemp below setTemp`);
  const product = Schema.Struct({ product: Schema.optionalKey(rule(x => x === undefined || PRODUCTS.includes(x), `${p}.product must be cheddar or mozzarella`)) });
  const shape = Schema.decodeUnknownResult(rule(isObject, `${p} must be an object`), OPTIONS);
  const rest = [numbers, fill, cook, product].map(s => Schema.decodeUnknownResult(s, OPTIONS));
  return [r => messages(shape(r)), r => rest.flatMap(d => messages(d(r)))];
}
const recipeCheckCache = new Map<string, Check[]>();
function recipeErrors(n: string, r: unknown): string[] {
  let checks = recipeCheckCache.get(n);
  if (!checks) { checks = recipeChecks(n); if (recipeCheckCache.size < 256) { recipeCheckCache.set(n, checks); } }
  const [shape, rest] = checks as [Check, Check];
  const bad = shape(r);
  return bad.length ? bad : rest(r);
}

/* the plant's scalar knobs and their ranges, in the order they are reported */
const RANGES: ReadonlyArray<readonly [string, number, number]> = [
  ['tankerIntervalMin', 1, 1440], ['unloadLpm', 50, 3000], ['sampleMin', 0.1, 60], ['rinseMin', 0.1, 60], ['siloCapacityL', 10000, 500000],
  ['holdTubeL', 10, 2000], ['htstCipAfterH', 0.1, 72], ['htstCipMin', 1, 240], ['cheddaringTauS', 100, 100000],
  ['millCapacityKgph', 100, 20000], ['blockKg', 1, 300], ['packIdealBpm', 0.5, 60], ['shipBlocksPerH', 0, 10000]
];
const Ranges = Schema.Struct(Object.fromEntries(RANGES.map(([k, lo, hi]) =>
  [k, Schema.optionalKey(rule(x => x === undefined || inRange(x, lo, hi), `cheese.${k} must be ${lo}..${hi}`))])));
const decodeRangesResult = Schema.decodeUnknownResult(Ranges, OPTIONS);

const TankerVolume = Schema.Struct({
  tankerVolumeL: Schema.optionalKey(rule(x => x === undefined || (isObject(x) && inRange(x['min'], 1000, 60000) && inRange(x['max'], x['min'] as number, 60000)),
    'cheese.tankerVolumeL must be { min, max } in litres, 1000..60000'))
});
const decodeTankerVolumeResult = Schema.decodeUnknownResult(TankerVolume, OPTIONS);

const FaultMtbf = Schema.Struct({
  faultMtbfH: Schema.optionalKey(rule(x => x === undefined || (isObject(x) && Object.values(x).every(v => inRange(v, 0, Number.MAX_VALUE))),
    'cheese.faultMtbfH must be { KIND: hours ≥ 0 }'))
});
const decodeFaultMtbfResult = Schema.decodeUnknownResult(FaultMtbf, OPTIONS);

/* the errors of settings.cheese ([] when valid or absent), in the order the simulator always reported them */
export function cheeseErrors(c: unknown): string[] {
  if (c === undefined) { return []; }
  const head = messages(decodeCheeseObjectResult(c));
  if (head.length) { return head; }
  const o = c as Record<string, unknown>;
  const recipes: Record<string, unknown> = { ...DEFAULTS.recipes, ...(o['recipes'] || {}) as Record<string, unknown> };
  return [
    ...(o['vatRecipes'] !== undefined ? vatRecipesErrors(o['vatRecipes'], recipes) : []),
    ...Object.entries(o['recipes'] || {}).flatMap(([n, r]) => recipeErrors(n, r)),
    ...messages(decodeRangesResult(o)),
    ...messages(decodeTankerVolumeResult(o)),
    ...messages(decodeFaultMtbfResult(o))
  ];
}

/* ── tag addresses ── */

const ADDRESS = 'address must be an object { tagPath, type?, access?, … }';
const decodeAddressResult = Schema.decodeUnknownResult(rule(a => a === undefined || a === null || isObject(a), ADDRESS), OPTIONS);
/* the address block is an object (absent = {}); its Logix rules are @fuuz-sims/enip-logix's validateAddress */
export function addressErrors(a: unknown): string[] { return messages(decodeAddressResult(a)); }

/* ── HMI.VatHold / HMI.VatResume: the vat number written ── */

const vatNumberCache = new Map<number, (v: unknown) => Result.Result<unknown, Schema.SchemaError>>();
/* a vat number 1..vats → its index (0-based); anything else is not a vat (the command is still reset) */
export function decodeVatNumber(v: unknown, vats: number): Decoded<number> {
  let d = vatNumberCache.get(vats);
  if (!d) {
    d = Schema.decodeUnknownResult(rule(x => Number.isInteger(Number(x)) && Number(x) >= 1 && Number(x) <= vats, `vat number must be 1..${vats}`), OPTIONS);
    vatNumberCache.set(vats, d);
  }
  const r = d(v);
  return Result.isSuccess(r) ? { ok: true, value: Number(v) - 1 } : { ok: false, error: messages(r)[0] ?? `vat number must be 1..${vats}` };
}
