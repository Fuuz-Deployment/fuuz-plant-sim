/*
 * resolve.ts — profile + archetypes (+ binding) → a resolved plant.
 *
 * The ONE place that decides equipment codes, OPC UA paths, node ids and the tag list. The sim
 * engine builds its address space from this, the validator checks it, the console previews it,
 * the collector and the edge flows read the same tag list. If two components disagree about a
 * path, one of them is not using this file.
 *
 * Pure and synchronous: no I/O except loadCatalog(), which only reads JSON files.
 * Shapes are documented in contracts/profile.md § Resolved plant.
 */
import fs from 'node:fs';
import path from 'node:path';
import type {
  AlarmDef, AlarmSpec, Archetype, Binding, Bound, FailureModeDef, FailureModeSpec, ModuleSpec, Params, PlantNode, ProcessDef, Profile,
  ProfileNode, ResolvedLine, ResolvedMachine, ResolvedModule, ResolvedPlant, ResolvedTag, RoofingCfg, SignalDef, TagDef, UaType
} from '../types.ts';

export const NAMESPACE_URI = 'urn:plant-sim';

/* Machine states. The Int32 published on Status/State is the index into this list. */
export const STATES = ['Idle', 'Starting', 'Running', 'Slow', 'Starved', 'Blocked', 'Changeover', 'PlannedDown', 'Fault', 'Maintenance'];

export const MACHINE_LEVELS = new Set(['WorkUnit', 'Unit', 'ProductionUnit']);
export const MODULE_LEVELS = new Set(['EquipmentModule', 'ControlModule']);
export const LINE_LEVELS = new Set(['ProductionLine', 'ProcessCell', 'WorkCenter']);

const speedUnit = (process: ProcessDef): string => (({
  continuousStrip: 'm/min', cyclic: 'cpm', batch: '', continuousFlow: (process.rateUnit || 'unit') + '/min'
} as Record<string, string>)[process.type] ?? '');

/* Tags every WorkUnit publishes regardless of archetype (contracts/namespace.md § Standard nodes). */
type MakeTag = (name: string, dataType: UaType, cls: string, extra?: Partial<TagDef>) => TagDef;
export function standardTags(machine: { process: ProcessDef; plc: { facts: boolean; commands: boolean; roofing: RoofingCfg | null } }): TagDef[] {
  const t: MakeTag = (name, dataType, cls, extra = {}) => ({ name, dataType, class: cls, unit: '', sampleMs: 1000, push: 'none', standard: true, ...extra });
  const tags = [
    t('Status/State', 'Int32', 'ENUM', { states: STATES }),
    t('Status/StateName', 'String', 'STRING'),
    t('Status/Reason', 'String', 'STRING'),
    t('Status/Mode', 'String', 'STRING'),
    t('Status/UowId', 'String', 'STRING'),
    t('Status/JobId', 'String', 'STRING'),
    t('Status/CutLineSeq', 'Int32', 'STATE'),
    t('Status/Speed', 'Double', 'PROCESS', { unit: speedUnit(machine.process), push: '5m', deadband: 0.5 }),
    t('Status/GoodCount', 'UInt32', 'COUNTER', { push: '5m' }),
    t('Status/ScrapCount', 'UInt32', 'COUNTER', { push: '5m' }),
    t('Status/RunHours', 'Double', 'COUNTER', { unit: 'h', push: '5m', deadband: 0.01 })
  ];
  if (machine.process.type === 'batch') { tags.push(t('Status/Phase', 'String', 'STRING')); }
  /* Event mailbox (contracts/data-classes.md § Event ring): local-only, feeds the QuestDB event tables. */
  tags.push(t('Events/Seq', 'UInt32', 'COUNTER'));
  tags.push(t('Events/Ring', 'String', 'STRING'));
  if (machine.plc.facts) {
    tags.push(t('PLC/Facts/Seq', 'UInt32', 'COUNTER', { subscription: 'B' }));
    tags.push(t('PLC/Facts/Ring', 'String', 'STRING', { subscription: 'B' }));
  }
  if (machine.plc.commands) {
    tags.push(t('PLC/Cmd/Request', 'String', 'STRING', { writable: true, subscription: 'none' }));
    tags.push(t('PLC/Cmd/LastSeq', 'UInt32', 'COUNTER'));
    tags.push(t('PLC/Cmd/LastResult', 'String', 'STRING'));
  }
  if (machine.plc.roofing) { tags.push(...roofingTags(t)); }
  return tags;
}

/* plc.roofing defaults (contracts/roll-former-hmi.md § Configuration) */
export const ROOFING_DEFAULTS: RoofingCfg = {
  watchdogSec: 30,          /* PLC/Cmd/MesWatchdog unchanged this long (wall clock) → Fuuz is gone (D6) */
  watchdogRequired: true,   /* DownloadJob refused (WATCHDOG_LOST) until the watchdog has moved */
  maxLines: 64,             /* DownloadJob TOO_MANY_LINES above this */
  minPanelMm: 300, maxPanelMm: 15000,
  bundlePieces: 50,         /* when the download carries no bundle rule */
  holdDecelMs: 3000,        /* Holding (9) → Held (10) */
  unholdMs: 3000,           /* Unholding (11) → Execute (5) */
  labels: 500,              /* tag printer roll */
  gaugeSigmaMm: 0.003,      /* thickness sensor noise */
  autostartMs: 5000         /* autostart: the simulated operator presses start this long after the permissive */
};

/* Packaging-line control states (Roll Former HMI-SPEC §1.2, B 4add42b98): Status/PackState carries the code (1-17). */
export const PACK_STATES = ['', 'Stopped', 'Starting', 'Idle', 'Suspended', 'Execute', 'Stopping', 'Aborting', 'Aborted', 'Holding', 'Held', 'Unholding', 'Suspending', 'Unsuspending', 'Resetting', 'Completing', 'Complete', 'Clearing'];
export const PACK_MODES = ['', 'Production', 'Maintenance', 'Manual'];
export const PAUSE_STATES = ['None', 'Requested', 'Holding', 'Paused', 'ResumeRequested'];

/*
 * Roofing control points (contracts/roll-former-hmi.md, HMI-SPEC §3.1). Subscription 'R' = real time with
 * store-and-forward (the brief: S&F on every new L2→L3 roofing point); PLC/Cmd/MesWatchdog is written by Fuuz.
 */
function roofingTags(t: MakeTag): TagDef[] {
  const r: MakeTag = (name, dataType, cls, extra = {}) => t(name, dataType, cls, { subscription: 'R', ...extra });
  return [
    r('Roof/ProfileCode', 'String', 'STRING'),
    r('Tooling/RollSetId', 'String', 'STRING'),
    r('Roof/PanelLengthSp', 'Double', 'SETPOINT', { unit: 'mm' }),
    r('Roof/PanelLengthAct', 'Double', 'PROCESS', { unit: 'mm' }),
    r('Bundle/Number', 'UInt32', 'STATE'),
    r('Bundle/Pieces', 'UInt32', 'STATE', { unit: 'pcs' }),
    r('Bundle/Full', 'Boolean', 'STATE'),
    r('Bundle/WeightKg', 'Double', 'PROCESS', { unit: 'kg' }),
    r('Coil/Id', 'String', 'STRING'),
    r('Coil/ColorCode', 'String', 'STRING'),
    r('Coil/Coating', 'String', 'STRING'),
    r('Coil/GaugeMm', 'Double', 'PROCESS', { unit: 'mm', sampleMs: 5000 }),
    r('Tag/PrintedSeq', 'UInt32', 'STATE'),
    r('Permissive/Granted', 'Boolean', 'STATE'),
    r('Permissive/Seq', 'UInt32', 'STATE'),
    r('Permissive/LimitRemaining', 'Int32', 'STATE', { unit: 'pcs' }),
    r('Pause/Requested', 'Boolean', 'STATE'),
    r('Pause/State', 'Int32', 'ENUM', { states: PAUSE_STATES }),
    r('Job/Id', 'String', 'STRING'),
    r('Job/Checksum', 'UInt32', 'STATE'),
    r('Status/PackState', 'Int32', 'ENUM', { states: PACK_STATES }),
    r('Status/PackMode', 'Int32', 'ENUM', { states: PACK_MODES }),
    r('PLC/Heartbeat', 'UInt32', 'COUNTER'),
    t('PLC/Cmd/MesWatchdog', 'UInt32', 'COUNTER', { writable: true, subscription: 'none' })
  ];
}

/* Merge an archetype with instance overrides: params override, same-name signals/failure modes/alarms replace. */
function mergeSpec(archetype: Archetype, spec: ModuleSpec): { params: Params; signals: SignalDef[]; failureModes: FailureModeSpec[]; alarms: AlarmSpec[] } {
  const byName = <T, K extends keyof T>(base: T[], extra: T[] | undefined, key: K): T[] => {
    const m = new Map(base.map(x => [x[key], x]));
    (extra || []).forEach(x => m.set(x[key], x));
    return [...m.values()];
  };
  const disabled = new Set(spec.disableSignals || []);
  const disabledModes = new Set(spec.disableFailureModes || []);
  return {
    params: { ...(archetype.params || {}), ...(spec.params || {}) },
    signals: byName(archetype.signals || [], spec.signals, 'name').filter(s => !disabled.has(s.name)),
    failureModes: byName(archetype.failureModes || [], spec.failureModes, 'id').filter(f => !disabledModes.has(f.id)),
    alarms: byName(archetype.alarms || [], spec.alarms, 'id')
  };
}

/* Node keys included by a size preset: listed keys + their ancestors + all their descendants. */
export function includedKeys(profile: Profile, size: string): Set<string> {
  const preset = profile.sizes[size];
  if (!preset) { throw new Error('profile ' + profile.id + ' has no size ' + size); }
  const all = new Set<string>();
  const parents = new Map<string, string | null>();
  const walk = (nodes: ProfileNode[], parent: string | null): void => nodes.forEach(n => { all.add(n.key); parents.set(n.key, parent); walk(n.children || [], n.key); });
  walk(profile.tree, null);
  if (preset.include === '*') { return all; }
  const out = new Set<string>();
  const addDesc = (n: ProfileNode): void => { out.add(n.key); (n.children || []).forEach(addDesc); };
  const find = (nodes: ProfileNode[], key: string): ProfileNode | null => { for (const n of nodes) { if (n.key === key) { return n; } const f = find(n.children || [], key); if (f) { return f; } } return null; };
  for (const key of preset.include) {
    const n = find(profile.tree, key);
    if (!n) { throw new Error('size ' + size + ' includes unknown node ' + key); }
    addDesc(n);
    for (let p = parents.get(key); p; p = parents.get(p)) { out.add(p); }
  }
  return out;
}

/*
 * resolvePlant({ profile, archetypes, binding?, size = 'M' })
 *   archetypes: Map(id → archetype) or plain object
 *   binding: optional; without it, codes = node keys and status = 'unbound' (picker preview)
 */
export interface ResolveInput { profile: Profile; archetypes: Map<string, Archetype> | Record<string, Archetype>; binding?: Binding | null; size?: string }
export function resolvePlant({ profile, archetypes, binding = null, size = 'M' }: ResolveInput): ResolvedPlant {
  const arch = archetypes instanceof Map ? archetypes : new Map(Object.entries(archetypes));
  const include = includedKeys(profile, size);
  const bind = (key: string): Bound => {
    if (!binding) { return { code: key, status: 'unbound' }; }
    const b = binding.nodes[key];
    if (!b) { throw new Error('binding ' + binding.plantType + ' has no entry for node ' + key); }
    return b;
  };
  const enterprise: Bound = binding ? binding.enterprise : { code: 'ENTERPRISE', status: 'unbound' };
  const site: Bound = binding ? binding.site : { code: 'SITE', status: 'unbound' };
  const root = [enterprise.code, site.code];

  const nodes: PlantNode[] = [];
  const machines: ResolvedMachine[] = [];
  const tags: ResolvedTag[] = [];
  const lineSpecs: Array<{ key: string; code: string; path: string; sequence: string[]; buffers: NonNullable<NonNullable<ProfileNode['line']>['buffers']> }> = [];

  const pushTag = (machine: ResolvedMachine, moduleRef: ResolvedModule | null, def: TagDef, relName: string): void => {
    const tagPath = [...(moduleRef ? moduleRef.pathParts : machine.pathParts), ...relName.split('/')].join('/');
    tags.push({
      path: tagPath,
      nodeId: 'ns=1;s=' + tagPath,
      site: site.code, area: machine.areaCode, line: machine.lineCode,
      workunit: machine.code, module: moduleRef ? moduleRef.code : '',
      signal: relName,
      dataType: def.dataType, unit: def.unit || '', lo: def.lo, hi: def.hi, class: def.class,
      states: def.states, decimals: def.decimals,
      sampleMs: def.sampleMs || 1000, deadband: def.deadband ?? 0,
      push: def.push || 'none',
      subscription: def.subscription || 'A',
      writable: !!def.writable,
      standard: !!def.standard
    });
  };

  interface WalkCtx { areaCode?: string; lineCode?: string; lineKey?: string; machine?: ResolvedMachine }
  const walk = (list: ProfileNode[], parentNode: PlantNode | null, ctx: WalkCtx): void => {
    for (const n of list) {
      if (!include.has(n.key)) { continue; }
      const b = bind(n.key);
      const pathParts = [...(parentNode ? parentNode.pathParts : root), b.code];
      const node: PlantNode = {
        key: n.key, code: b.code, status: b.status, level: n.level, name: n.name,
        parentKey: parentNode ? parentNode.key : null,
        parentCode: parentNode ? parentNode.code : site.code,
        path: pathParts.join('/'), pathParts, depth: pathParts.length - 2
      };
      nodes.push(node);
      const next: WalkCtx = { ...ctx };
      if (n.level === 'Area') { next.areaCode = b.code; }
      if (LINE_LEVELS.has(n.level)) { next.lineCode = b.code; next.lineKey = n.key; }
      if (n.line && (n.line.sequence || n.line.buffers)) {
        lineSpecs.push({ key: n.key, code: b.code, path: node.path, sequence: n.line.sequence || [], buffers: n.line.buffers || [] });
      }

      if (n.machine) {
        const a = arch.get(n.machine.archetype);
        if (!a) { throw new Error('node ' + n.key + ': unknown archetype ' + n.machine.archetype); }
        const merged = mergeSpec(a, n.machine);
        const m: ResolvedMachine = {
          ...node,
          archetype: a.id, archetypeName: a.name,
          siteCode: site.code, areaCode: next.areaCode || '', lineCode: next.lineCode || '', lineKey: next.lineKey || null,
          params: merged.params,
          process: n.machine.process,
          mode: n.machine.mode || 'autonomous',
          followsShifts: n.machine.followsShifts !== false,
          plc: {
            facts: n.machine.plc?.facts !== false,
            commands: !!n.machine.plc?.commands || n.machine.mode === 'mesDriven',
            countBatchPieces: n.machine.plc?.countBatchPieces ?? 10,
            countBatchSec: n.machine.plc?.countBatchSec ?? 30,
            roofing: n.machine.plc?.roofing ? { ...ROOFING_DEFAULTS, ...n.machine.plc.roofing } : null
          },
          availability: n.machine.availability || {},
          quality: n.machine.quality || {},
          signals: merged.signals,
          failureModes: merged.failureModes.map((f): FailureModeDef => ({ ...f, scopeKey: n.key, moduleKey: null, moduleCode: '' })),
          alarms: merged.alarms.map((x): AlarmDef => ({ ...x, moduleKey: null, moduleCode: '' })),
          modules: []
        };
        machines.push(m);
        next.machine = m;
        m.signals.forEach(s => pushTag(m, null, s, s.name));
        standardTags(m).forEach(s => pushTag(m, null, s, s.name));
      }
      if (n.module) {
        const m = next.machine;
        if (!m) { throw new Error('module node ' + n.key + ' is not under a machine node'); }
        const a = arch.get(n.module.archetype);
        if (!a) { throw new Error('node ' + n.key + ': unknown archetype ' + n.module.archetype); }
        const merged = mergeSpec(a, n.module);
        const mod: ResolvedModule = { ...node, archetype: a.id, archetypeName: a.name, params: merged.params, signals: merged.signals, failureModes: merged.failureModes, alarms: merged.alarms };
        m.modules.push(mod);
        m.failureModes.push(...merged.failureModes.map(f => ({ ...f, scopeKey: n.key, moduleKey: n.key, moduleCode: b.code })));
        m.alarms.push(...merged.alarms.map(x => ({ ...x, moduleKey: n.key, moduleCode: b.code })));
        mod.signals.forEach(s => pushTag(m, mod, s, s.name));
      }
      walk(n.children || [], node, next);
    }
  };
  walk(profile.tree, null, {});

  /* Line coupling with node keys mapped to codes. Machines not in the active size drop out of the
     sequence; a buffer whose `after` machine dropped out is dropped with it. */
  const codeOf = new Map(machines.map(m => [m.key, m.code]));
  const lines = lineSpecs.map((l): ResolvedLine => ({
    key: l.key, code: l.code, path: l.path,
    sequence: l.sequence.filter(k => codeOf.has(k)).map(k => codeOf.get(k)!),
    buffers: l.buffers.filter(b => codeOf.has(b.after)).map(b => ({ ...b, after: codeOf.get(b.after)!, afterKey: b.after }))
  })).filter(l => l.sequence.length > 1);

  const numeric = tags.filter(t => t.dataType !== 'String');
  const counts = {
    nodes: nodes.length,
    machines: machines.length,
    modules: machines.reduce((a, m) => a + m.modules.length, 0),
    signals: tags.filter(t => !t.standard).length,
    standard: tags.filter(t => t.standard).length,
    tags: tags.length,
    subscriptionA: tags.filter(t => t.subscription === 'A').length,
    subscriptionB: tags.filter(t => t.subscription === 'B').length,
    push5m: tags.filter(t => t.push === '5m').length,
    estSamplesPerSec: Math.round(numeric.reduce((a, t) => a + 1000 / t.sampleMs, 0)),
    proposed: nodes.filter(n => n.status === 'proposed').length
  };

  return {
    plantType: profile.id, name: profile.name, version: profile.version, size,
    namespaceUri: NAMESPACE_URI,
    enterprise, site, nodes, machines, lines, tags, counts,
    unitOfWork: profile.unitOfWork, materials: profile.materials || [], products: profile.products || [],
    shifts: profile.shifts || {}, ambient: profile.ambient || {}, reasons: profile.reasons || {},
    reasonRoles: profile.reasonRoles || {}
  };
}

/* Read every archetype, profile and binding under the plant-sim root. */
export interface Catalog { archetypes: Map<string, Archetype>; profiles: Map<string, Profile>; bindings: Map<string, Binding>; snapshot: unknown }
export function loadCatalog(root: string): Catalog {
  /* the simulator's own JSON files (plant/), read as they are */
  const readJson = <T>(f: string): T => JSON.parse(fs.readFileSync(f, 'utf8')) as T;
  const archetypes = new Map<string, Archetype>();
  const aDir = path.join(root, 'profiles', '_archetypes');
  if (fs.existsSync(aDir)) {
    for (const f of fs.readdirSync(aDir).filter(x => x.endsWith('.json')).sort()) {
      const a = readJson<Archetype>(path.join(aDir, f));
      archetypes.set(a.id, { ...a, _file: path.join(aDir, f) });
    }
  }
  const profiles = new Map<string, Profile>();
  const pDir = path.join(root, 'profiles');
  for (const d of fs.readdirSync(pDir).filter(x => !x.startsWith('_')).sort()) {
    const f = path.join(pDir, d, 'profile.json');
    if (fs.existsSync(f)) { profiles.set(readJson<Profile>(f).id, { ...readJson<Profile>(f), _file: f, _dir: d }); }
  }
  const bindings = new Map<string, Binding>();
  const bDir = path.join(root, 'hierarchy', 'bindings');
  if (fs.existsSync(bDir)) {
    for (const f of fs.readdirSync(bDir).filter(x => x.endsWith('.json')).sort()) {
      const b = readJson<Binding>(path.join(bDir, f));
      bindings.set(b.plantType, { ...b, _file: path.join(bDir, f) });
    }
  }
  const snapFile = path.join(root, 'hierarchy', 'mesIsa95.equipment.json');
  const snapshot = fs.existsSync(snapFile) ? readJson<unknown>(snapFile) : null;
  return { archetypes, profiles, bindings, snapshot };
}
