/*
 * config.ts — the device config shape, its defaults, validation, and tag CSV.
 *
 * config = {
 *   schemaVersion: 1, preset: '<preset id>',
 *   device:  { name, description, identity: {…app}, updateMs, timeFactor, seed, run: 'run'|'stop',
 *              irregularity?: 'off'|'low'|'normal'|'high' },    (irregular.ts; absent = off, startSim sets 'normal')
 *   model:   { initial, states: {…} }                         (model.ts)
 *   groups:  [ { id, name, updateMs } ]                       (rate groups)
 *   tags:    [ tag ]
 *   alarms:  [ { id, code, text, severity, category } ]       (catalog)
 *   scenarios: [ { id, name, description, steps: [ … ] } ]    (scenarios.ts)
 *   randomFaults: [ { type, target, params, mtbfS, durationS, enabled } ]
 *   settings: { … }                                           app-defined (opts.validateSettings checks it)
 *   postings: [ { id, name, counter, everyN, fields, … } ]   production postings (postings.ts)
 *   alarmAck: { tag?, allTag? }   acknowledgment from clients: write an alarm key, id or code to `tag`
 *             (string or numeric, writable), or true to `allTag` (bool, writable); the simulator acks and resets it
 * }
 * tag = { id, name, description, dataType, arrayLength?, maxLength?, unit, range: {min,max},
 *         writable, updateMs?, group?, generator, noise: {sigma}, decimals, alarms: [], address: {} }
 *
 * The types below are what a config holds once normalizeConfig / normalizeTag have run and validateConfig /
 * validateTag found nothing; the validators themselves take whatever came in.
 */
import { DATA_TYPES, isNumericType } from './types.ts';
import { GENERATOR_TYPES, validateGenerator } from './generators.ts';
import type { GeneratorSpec, GeneratorType } from './generators.ts';
import { validateLimit } from './alarms.ts';
import type { CatalogAlarm, LimitAlarm } from './alarms.ts';
import { validateFault } from './faults.ts';
import type { FaultSpec } from './faults.ts';
import { validateSteps } from './scenarios.ts';
import type { Scenario } from './scenarios.ts';
import { validatePostings } from './postings.ts';
import type { PostingDef } from './postings.ts';
import type { ModelConfig } from './model.ts';
import { IRREGULARITY, isIrregularity } from './irregular.ts';
import type { Irregularity } from './irregular.ts';

export const TAG_ID = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const MIN_UPDATE_MS = 50;

type Num = number | string;
export interface TagAddress { [k: string]: unknown }
export interface Tag {
  id: string;
  name: string;
  description: string;
  dataType: string;
  unit: string;
  writable: boolean;
  generator: GeneratorSpec;
  address: TagAddress;
  alarms: LimitAlarm[];
  arrayLength?: number;
  maxLength?: number;
  updateMs?: number;
  group?: string;
  decimals?: number;
  noise?: { sigma?: Num };
  range?: { min?: Num | undefined; max?: Num | undefined };
  [k: string]: unknown;
}
/* a tag as it comes in (API, CSV, preset): normalizeTag fills the rest */
export type TagInput = { [K in keyof Tag]?: Tag[K] | null | undefined };

export interface Group { id: string; name?: string; updateMs: Num; [k: string]: unknown }
export interface DeviceConfig {
  name: string;
  description: string;
  identity: Record<string, unknown>;
  updateMs: number;
  timeFactor: number;
  seed: string | number;
  run: 'run' | 'stop';
  irregularity?: Irregularity;
  [k: string]: unknown;
}
export interface AlarmAck { tag?: string; allTag?: string; [k: string]: unknown }
export type Settings = Record<string, unknown>;
export interface SimConfig {
  schemaVersion: number;
  preset?: string | null;
  device: DeviceConfig;
  model: ModelConfig;
  groups: Group[];
  tags: Tag[];
  alarms: CatalogAlarm[];
  scenarios: Scenario[];
  randomFaults: FaultSpec[];
  postings: PostingDef[];
  alarmAck: AlarmAck;
  settings: Settings;
  [k: string]: unknown;
}

/* the app's own rules (opts of startSim / Simulator) */
export type ValidateAddress = (tag: Tag, ctx: { tags: Tag[]; settings: Settings }) => readonly string[] | null | undefined;
export type ValidateIdentity = (identity: Record<string, unknown>) => readonly string[] | null | undefined;
export type ValidateSettings = (settings: Settings, cfg: Partial<SimConfig>) => readonly string[] | null | undefined;
export interface ConfigError { path: string; message: string }

const isObject = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);

export function normalizeTag(t: TagInput): Tag {
  if (!isObject(t)) { throw Object.assign(new Error('a tag must be an object'), { status: 400 }); }
  const tag: Tag = {
    id: t.id as string,                         /* validateTag refuses a missing id */
    name: (t.name ?? t.id) as string,
    description: t.description ?? '',
    dataType: t.dataType ?? 'float64',
    unit: t.unit ?? '',
    writable: !!t.writable,
    generator: t.generator ?? { type: 'manual', value: 0 },
    address: t.address ?? {},
    alarms: Array.isArray(t.alarms) ? t.alarms : []
  };
  for (const k of ['arrayLength', 'maxLength', 'updateMs', 'group', 'decimals', 'noise', 'range']) { if (t[k] !== undefined && t[k] !== null && t[k] !== '') { tag[k] = t[k]; } }
  return tag;
}

export function normalizeConfig(c: unknown): SimConfig {
  const cfg = structuredClone(c || {}) as SimConfig;
  cfg.schemaVersion = 1;
  cfg.device = { name: 'DEVICE-01', description: '', identity: {}, updateMs: 1000, timeFactor: 1, seed: '1', run: 'run', ...((cfg.device || {}) as Partial<DeviceConfig>) };
  cfg.device.identity = cfg.device.identity || {};
  cfg.model = cfg.model || { initial: 'Running', states: { Running: {} } };
  cfg.groups = Array.isArray(cfg.groups) ? cfg.groups : [];
  cfg.tags = (Array.isArray(cfg.tags) ? cfg.tags as TagInput[] : []).map(normalizeTag);
  cfg.alarms = Array.isArray(cfg.alarms) ? cfg.alarms : [];
  cfg.scenarios = Array.isArray(cfg.scenarios) ? cfg.scenarios : [];
  cfg.randomFaults = Array.isArray(cfg.randomFaults) ? cfg.randomFaults : [];
  cfg.postings = Array.isArray(cfg.postings) ? cfg.postings : [];
  cfg.alarmAck = cfg.alarmAck && typeof cfg.alarmAck === 'object' && !Array.isArray(cfg.alarmAck) ? cfg.alarmAck : {};
  cfg.settings = cfg.settings && typeof cfg.settings === 'object' && !Array.isArray(cfg.settings) ? cfg.settings : {};
  return cfg;
}

const isRate = (ms: unknown): boolean => +(ms as number) >= MIN_UPDATE_MS && +(ms as number) < Infinity;

export interface TagContext {
  tagIds?: Set<string> | undefined;
  groups?: Set<unknown> | undefined;
  validateAddress?: ValidateAddress | undefined;
  tags?: Tag[] | undefined;
  settings?: Settings | undefined;
}

/*
 * Validate one tag. `ctx` = { tagIds: Set (all ids, for follow/deviation), groups: Set,
 * validateAddress?: (tag, { tags, settings }) => string[] (the app's own address rules; `tags` are the
 * OTHER tags, for overlap checks), tags?: [], settings?: {} }.
 */
export function validateTag(tag: unknown, ctx: TagContext = {}): string[] {
  const errs: string[] = [];
  if (!tag || typeof tag !== 'object') { return ['tag must be an object']; }
  const t = tag as Tag;
  if (!TAG_ID.test(t.id || '')) { errs.push('id must match ' + TAG_ID + ' (letters, digits, _; not starting with a digit)'); }
  if (!Object.hasOwn(DATA_TYPES, t.dataType)) { errs.push('unknown dataType ' + JSON.stringify(t.dataType)); }
  if (t.arrayLength !== undefined && !(Number.isInteger(+t.arrayLength) && +t.arrayLength > 0 && +t.arrayLength <= 10000)) { errs.push('arrayLength must be 1..10000'); }
  if (t.updateMs !== undefined && !isRate(t.updateMs)) { errs.push('updateMs must be >= ' + MIN_UPDATE_MS); }
  if (t.decimals !== undefined && !(Number.isInteger(+t.decimals) && +t.decimals >= 0 && +t.decimals <= 10)) { errs.push('decimals must be a whole number from 0 to 10'); }
  if (t.group !== undefined && ctx.groups && !ctx.groups.has(t.group)) { errs.push('unknown group ' + t.group); }
  if (t.range && (+(t.range.max as number) < +(t.range.min as number))) { errs.push('range.max must be >= range.min'); }
  errs.push(...validateGenerator(t.generator, ctx.tagIds).map(e => 'generator: ' + e));
  (t.alarms || []).forEach((a, i) => errs.push(...validateLimit(a).map(e => `alarms[${i}]: ` + e)));
  if (ctx.validateAddress) { errs.push(...(ctx.validateAddress(t, { tags: (ctx.tags || []).filter(x => x.id !== t.id), settings: ctx.settings || {} }) || []).map(e => 'address: ' + e)); }
  return errs;
}

export interface ConfigRules { validateAddress?: ValidateAddress | undefined; validateIdentity?: ValidateIdentity | undefined; validateSettings?: ValidateSettings | undefined }

/* Returns [{ path, message }]; empty = valid. */
export function validateConfig(cfg: Partial<SimConfig>, { validateAddress, validateIdentity, validateSettings }: ConfigRules = {}): ConfigError[] {
  const errs: ConfigError[] = [];
  const add = (path: string, list: readonly string[]) => list.forEach(message => errs.push({ path, message }));
  /* the entries of a list that are objects; anything else is reported */
  const each = <T>(path: string, list: readonly T[] | undefined, fn: (x: T, i: number) => void) => (list || []).forEach((x, i) => { if (isObject(x)) { fn(x, i); } else { add(`${path}[${i}]`, ['must be an object']); } });
  const d: Partial<DeviceConfig> = cfg.device || {};
  if (!d.name || typeof d.name !== 'string') { add('device.name', ['name is required']); }
  if (!isRate(d.updateMs)) { add('device.updateMs', ['updateMs must be >= ' + MIN_UPDATE_MS]); }
  if (!(+(d.timeFactor as number) > 0 && +(d.timeFactor as number) < Infinity)) { add('device.timeFactor', ['timeFactor must be > 0']); }
  if (!['run', 'stop'].includes(d.run as string)) { add('device.run', ['run must be "run" or "stop"']); }
  if (d.irregularity !== undefined && !isIrregularity(d.irregularity)) { add('device.irregularity', ['irregularity must be one of ' + Object.keys(IRREGULARITY).join(', ')]); }
  if (validateIdentity) { add('device.identity', validateIdentity(d.identity || {}) || []); }
  if (validateSettings) { add('settings', validateSettings(cfg.settings || {}, cfg) || []); }

  const groups = new Set<unknown>();
  each('groups', cfg.groups, (g, i) => {
    if (!g.id) { add(`groups[${i}]`, ['id is required']); }
    if (groups.has(g.id)) { add(`groups[${i}]`, ['duplicate group ' + g.id]); }
    if (!isRate(g.updateMs)) { add(`groups[${i}]`, ['updateMs must be >= ' + MIN_UPDATE_MS]); }
    groups.add(g.id);
  });

  const tagIds = new Set<string>();
  for (const t of cfg.tags || []) { if (tagIds.has(t.id)) { add('tags.' + t.id, ['duplicate tag id']); } tagIds.add(t.id); }
  for (const t of cfg.tags || []) { add('tags.' + (t.id || '?'), validateTag(t, { tagIds, groups, validateAddress, tags: cfg.tags || [], settings: cfg.settings || {} })); }

  const alarmIds = new Set<unknown>();
  each('alarms', cfg.alarms, (a, i) => {
    if (!a.id) { add(`alarms[${i}]`, ['id is required']); }
    if (alarmIds.has(a.id)) { add(`alarms[${i}]`, ['duplicate alarm id ' + a.id]); }
    alarmIds.add(a.id);
  });

  const states = new Set(Object.keys(cfg.model?.states || {}));
  for (const [s, def] of Object.entries(cfg.model?.states || {})) {
    if (!isObject(def)) { add('model.states.' + s, ['must be an object']); continue; }
    for (const n of Object.keys(def.next || {})) { if (!states.has(n)) { add('model.states.' + s, ['next: unknown state ' + n]); } }
    if (def.alarm && !alarmIds.has(def.alarm)) { add('model.states.' + s, ['unknown alarm ' + def.alarm]); }
  }
  if (cfg.model?.initial && !states.has(cfg.model.initial)) { add('model.initial', ['unknown state ' + cfg.model.initial]); }

  each('scenarios', cfg.scenarios, (s, i) => {
    if (!s.id) { add(`scenarios[${i}]`, ['id is required']); }
    add('scenarios.' + (s.id || i), validateSteps(s.steps, { tagIds, alarmIds, states }));
  });
  (cfg.randomFaults || []).forEach((f, i) => add(`randomFaults[${i}]`, validateFault(f, tagIds)));
  errs.push(...validatePostings(cfg.postings || [], new Map((cfg.tags || []).map(t => [t.id, t]))));
  add('alarmAck', validateAlarmAck(cfg.alarmAck, new Map((cfg.tags || []).map(t => [t.id, t]))));
  return errs;
}

export const generatorTypes = (): Record<string, GeneratorType> => GENERATOR_TYPES;

/* ── CSV (tags only; nested fields as JSON cells) ─────────────────────────────────────────── */

const CSV_COLS = ['id', 'name', 'description', 'dataType', 'arrayLength', 'maxLength', 'unit', 'min', 'max', 'writable', 'updateMs', 'group', 'decimals', 'noise', 'generator', 'alarms', 'address'];

const cell = (v: unknown): string => {
  if (v === undefined || v === null) { return ''; }
  const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};

export function tagsToCsv(tags: readonly Tag[]): string {
  const rows = [CSV_COLS.join(',')];
  for (const t of tags) {
    rows.push(CSV_COLS.map(c => cell(c === 'min' ? t.range?.min : c === 'max' ? t.range?.max : c === 'noise' ? t.noise?.sigma : c === 'alarms' ? (t.alarms?.length ? t.alarms : '') : c === 'address' ? (Object.keys(t.address || {}).length ? t.address : '') : t[c])).join(','));
  }
  return rows.join('\r\n') + '\r\n';
}

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], f = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else { q = false; } } else { f += ch; }
    } else if (ch === '"') { q = true; }
    else if (ch === ',') { row.push(f); f = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') { i++; } row.push(f); f = ''; if (row.some(x => x !== '')) { rows.push(row); } row = []; }
    else { f += ch; }
  }
  row.push(f); if (row.some(x => x !== '')) { rows.push(row); }
  return rows;
}

export function csvToTags(text: string): Tag[] {
  const rows = parseCsv(text);
  if (!rows.length) { return []; }
  const head = rows[0]!.map(h => h.trim());
  const json = (s: string | undefined, d: unknown): unknown => { if (s === '' || s === undefined) { return d; } try { return JSON.parse(s); } catch { throw Object.assign(new Error('bad JSON cell: ' + s.slice(0, 60)), { status: 400 }); } };
  return rows.slice(1).map(r => {
    const o: Record<string, string> = Object.fromEntries(head.map((h, i) => [h, r[i] ?? '']));
    const t: TagInput = { id: o['id'], name: o['name'] || o['id'], description: o['description'], dataType: o['dataType'] || 'float64', unit: o['unit'], writable: /^(1|true|yes)$/i.test(o['writable'] || '') };
    if (o['arrayLength']) { t.arrayLength = +o['arrayLength']; }
    if (o['maxLength']) { t.maxLength = +o['maxLength']; }
    if (o['noise']) { t.noise = { sigma: +o['noise'] }; }
    if (o['updateMs']) { t.updateMs = +o['updateMs']; }
    if (o['group']) { t.group = o['group']; }
    if (o['decimals'] !== '' && o['decimals'] !== undefined) { t.decimals = +o['decimals']; }
    if (o['min'] || o['max']) { t.range = { min: o['min'] ? +o['min'] : undefined, max: o['max'] ? +o['max'] : undefined }; }
    t.generator = json(o['generator'], { type: 'manual', value: 0 }) as GeneratorSpec;
    t.alarms = json(o['alarms'], []) as LimitAlarm[];
    t.address = json(o['address'], {}) as TagAddress;
    return normalizeTag(t);
  });
}

/* alarmAck: the tags a client writes to acknowledge alarms (see the config comment at the top). */
export const alarmAckTags = (a: AlarmAck | null | undefined): string[] => [a?.tag, a?.allTag].filter(Boolean) as string[];
export function validateAlarmAck(a: AlarmAck | null | undefined, tags: Map<string, Tag>): string[] {
  const errs: string[] = [];
  if (!a) { return errs; }
  const check = (k: 'tag' | 'allTag', ok: (dt: string) => boolean, what: string) => {
    const id = a[k];
    if (!id) { return; }
    const t = tags.get(id);
    if (!t) { errs.push(k + ': no tag ' + id); return; }
    if ((t.arrayLength as number) > 1 || !ok(t.dataType)) { errs.push(k + ': ' + id + ' must be ' + what); }
    if (!t.writable) { errs.push(k + ': ' + id + ' must be writable by clients (Client access: read / write)'); }
  };
  check('tag', dt => dt === 'string' || isNumericType(dt), 'a string or numeric scalar tag');
  check('allTag', dt => dt === 'bool', 'a bool tag');
  if (a.tag && a.tag === a.allTag) { errs.push('tag and allTag must be different tags'); }
  return errs;
}
