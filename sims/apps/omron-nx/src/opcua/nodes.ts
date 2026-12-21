/*
 * nodes.ts — the simulated NJ/NX controller's address space (PROTOCOL.md §2.3):
 *
 *   Objects
 *     DeviceSet                                   ns=4;s=DeviceSet
 *       Configuration > Resources                 ns=4;s=Configuration, ns=4;s=Resources
 *         SupportedTypes > NxControllerType
 *         <Controller name>                       ns=4;s=<Controller>       (also organized under Objects)
 *           DeviceStatus                          ns=4;s=<Controller>/DeviceStatus
 *             ErrorStatus  String  NoError | MajorFault | ContinuousError
 *             Mode         String  RUN | PROGRAM
 *             UnpublishedVariablesStatus UInt16
 *           GlobalVars                            ns=4;s=<Controller>/GlobalVars
 *             <every published global variable>   ns=4;s=<VarName>   (array elements <VarName>[i])
 *           NumOfValues / NumOfVars   UInt32
 *           Programs                              (no published POUs in this persona)
 *
 * The namespace URI, its index and the string NodeIds are the simulator's choice. Clients should
 * resolve the index from NamespaceArray.
 *
 * Variables: DisplayName = BrowseName = the variable name; Constant → CurrentRead, otherwise
 * CurrentRead|CurrentWrite; data types from types.ts; arrays one node, plus element nodes when
 * settings.expandArrays is set. Writes: Operator role or above; Observer and anonymous (unless
 * settings.anonymousRole says otherwise) can only browse and read.
 */
import * as opcua from 'node-opcua';
import type { AddVariableOptions, AddressSpace, BaseNode, Namespace, UAObject, UAVariable } from 'node-opcua';
import type { Quality, Simulator, Tag } from '@fuuz-sims/sdk';
import { OMRON_TYPES, omronTypeOf } from '../omron/types.ts';
import type { OmronSettings } from '../schemas.ts';

const { DataType, DataValue, Variant, VariantArrayType, StatusCodes, makeEUInformation, WellKnownRoles, PermissionType, makeRoles } = opcua;
type StatusCode = opcua.StatusCode;

const QUALITY: Record<Quality, StatusCode> = { good: StatusCodes.Good, uncertain: StatusCodes.Uncertain, bad: StatusCodes.Bad };
const P = PermissionType;
const READ = P.Browse | P.Read | P.ReadRolePermissions | P.ReceiveEvents;
const WRITE = READ | P.Write;

/* DeviceStatus as the program reports it */
export interface ControllerStatus { mode: string; errorStatus: string }

export const published = (t: Tag): boolean => !!t.address?.['var'] && t.address?.['publish'] !== false && t.address?.['publish'] !== 'false';
export const varName = (t: Tag): string => String(t.address?.['var'] || '').trim();
export const omronType = omronTypeOf;

/* role permissions of a published variable: Operator, Supervisor (Maintainer), Engineer (Designer), admins write */
export function rolePermissions(anonymousWrites: boolean): opcua.RolePermissionTypeOptions[] {
  const role = (r: opcua.WellKnownRoles) => makeRoles([r])[0] as opcua.NodeId;
  return [
    { roleId: role(WellKnownRoles.Anonymous), permissions: anonymousWrites ? WRITE : READ },
    { roleId: role(WellKnownRoles.AuthenticatedUser), permissions: READ },
    { roleId: role(WellKnownRoles.Observer), permissions: READ },
    ...[WellKnownRoles.Operator, WellKnownRoles.Supervisor, WellKnownRoles.Engineer, WellKnownRoles.ConfigureAdmin, WellKnownRoles.SecurityAdmin]
      .map(r => ({ roleId: role(r), permissions: WRITE }))
  ];
}

type WriteResultKind = 'applied' | 'ignored';
type SetCallback = (err: Error | null, statusCode?: StatusCode) => void;
export interface NxNodesOptions {
  ns: Namespace;
  controller: () => ControllerStatus;
  settings: () => OmronSettings;
  onWrite?: (t: Tag, err: Error | null, r?: WriteResultKind) => void;
}

export class NxNodes {
  sim: Simulator;
  as: AddressSpace;
  ns: Namespace;
  controller: () => ControllerStatus;
  settings: () => OmronSettings;
  onWrite: NxNodesOptions['onWrite'];
  vars = new Map<string, UAVariable>();
  ids = new Map<string, string>();
  unpublished = 0;

  constructor(sim: Simulator, addressSpace: AddressSpace, { ns, controller, settings, onWrite }: NxNodesOptions) {
    this.sim = sim;
    this.as = addressSpace;
    this.ns = ns;
    this.controller = controller;
    this.settings = settings;
    this.onWrite = onWrite;
  }

  /* objects; under Objects (a folder) they are organized, elsewhere components */
  obj(id: string, name: string, parent: BaseNode, organized = false): UAObject {
    return this.ns.addObject({ nodeId: 's=' + id, browseName: name, displayName: name, ...(organized ? { organizedBy: parent } : { componentOf: parent }) });
  }

  prop(parent: BaseNode, id: string, name: string, dataType: opcua.DataType, get: () => unknown): UAVariable {
    return this.ns.addVariable({
      componentOf: parent, nodeId: 's=' + id, browseName: name, displayName: name, dataType, valueRank: -1,
      accessLevel: 'CurrentRead', userAccessLevel: 'CurrentRead', minimumSamplingInterval: 50,
      value: { get: () => new Variant({ dataType, value: get() }) }
    });
  }

  build(name: string): void {
    const s = this.settings();
    const objects = this.as.rootFolder.objects;
    this.unpublished = 0;
    const deviceSet = this.obj('DeviceSet', 'DeviceSet', objects, true);
    const conf = this.obj('Configuration', 'Configuration', deviceSet);
    const res = this.obj('Resources', 'Resources', conf);
    const types = this.obj('SupportedTypes', 'SupportedTypes', res);
    this.obj('NxControllerType', 'NxControllerType', types);
    const ctrl = this.obj(name, name, res);
    objects.addReference({ referenceType: 'Organizes', nodeId: ctrl.nodeId });
    this.obj('DeviceFeatures', 'DeviceFeatures', objects, true);

    const ds = this.obj(`${name}/DeviceStatus`, 'DeviceStatus', ctrl);
    this.prop(ds, `${name}/DeviceStatus/ErrorStatus`, 'ErrorStatus', DataType.String, () => this.controller().errorStatus);
    this.prop(ds, `${name}/DeviceStatus/Mode`, 'Mode', DataType.String, () => this.controller().mode);
    this.prop(ds, `${name}/DeviceStatus/UnpublishedVariablesStatus`, 'UnpublishedVariablesStatus', DataType.UInt16, () => this.unpublished);
    const gv = this.obj(`${name}/GlobalVars`, 'GlobalVars', ctrl);
    this.obj(`${name}/Programs`, 'Programs', ctrl);

    const perms = rolePermissions(s.anonymousRole === 'Administrator');
    const seen = new Set<string>();
    let values = 0;
    for (const t of this.sim.tags()) {
      if (!published(t)) { continue; }
      const v = varName(t);
      if (seen.has(v)) { continue; }
      if (!OMRON_TYPES[omronType(t)]) { this.unpublished |= 8; continue; }   /* bit 03: unsupported data type */
      seen.add(v);
      this.addVar(t, v, gv, perms, s.expandArrays !== false);
      values += 1 + (t.arrayLength && s.expandArrays !== false ? t.arrayLength : 0);
    }
    this.prop(ctrl, `${name}/NumOfValues`, 'NumOfValues', DataType.UInt32, () => values);
    this.prop(ctrl, `${name}/NumOfVars`, 'NumOfVars', DataType.UInt32, () => seen.size);
  }

  uaType(t: Tag): opcua.DataType { return DataType[(OMRON_TYPES[omronType(t)] as { ua: keyof typeof DataType }).ua]; }

  /* core value → UA value */
  toUa(t: Tag, v: unknown): unknown {
    const type = omronType(t);
    const one = (x: unknown): unknown => {
      if (type === 'DATE_AND_TIME' || type === 'DATE' || type === 'TIME_OF_DAY') { return new Date(typeof x === 'string' ? Date.parse(x) : x as number); }
      if (type === 'LINT' || type === 'ULINT' || type === 'LWORD') { const b = BigInt(Math.round(Number(x) || 0)); return [Number((b >> 32n) & 0xFFFFFFFFn), Number(b & 0xFFFFFFFFn)]; }
      if (type === 'BOOL') { return !!x; }
      if (type === 'STRING') { return String(x ?? ''); }
      return Number(x) || 0;
    };
    return Array.isArray(v) ? v.map(one) : one(v);
  }

  fromUa(t: Tag, v: unknown): unknown {
    const type = omronType(t);
    const one = (x: unknown): unknown => {
      if (x instanceof Date) { return x.getTime(); }
      if (Array.isArray(x) && (type === 'LINT' || type === 'ULINT' || type === 'LWORD')) { return Number((BigInt((x[0] as number) >>> 0) << 32n) | BigInt((x[1] as number) >>> 0)); }
      return x;
    };
    if (v && typeof v === 'object' && !Array.isArray(v) && typeof (v as { length?: unknown }).length === 'number' && !(v instanceof Date)) { v = Array.from(v as ArrayLike<unknown>); }   /* typed arrays */
    const int64Scalar = !t.arrayLength && ['LINT', 'ULINT', 'LWORD'].includes(type);
    return Array.isArray(v) && !int64Scalar ? v.map(one) : one(v);
  }

  dataValue(t: Tag, element?: number): opcua.DataValue {
    const now = new Date();
    const cur = this.sim.get(t.id);
    if (!cur) { return new DataValue({ statusCode: StatusCodes.BadNodeIdUnknown }); }
    const l = this.sim.link();
    if (!l.up || l.error) { return new DataValue({ statusCode: StatusCodes.BadCommunicationError, serverTimestamp: now, sourceTimestamp: now }); }
    const st = QUALITY[cur.quality] || StatusCodes.Good;
    if (st === StatusCodes.Bad) { return new DataValue({ statusCode: st, serverTimestamp: now, sourceTimestamp: now }); }
    let value = this.toUa(t, cur.value);
    const arr = t.arrayLength && element === undefined;
    if (element !== undefined) { value = Array.isArray(value) ? value[element] : value; }
    return new DataValue({
      value: new Variant({ dataType: this.uaType(t), arrayType: arr ? VariantArrayType.Array : VariantArrayType.Scalar, value }),
      statusCode: st, sourceTimestamp: new Date(cur.ts), serverTimestamp: now
    });
  }

  write(t: Tag, uaValue: unknown, element?: number): WriteResultKind {
    let v = this.fromUa(t, uaValue);
    if (element !== undefined) {
      const all = [...(this.sim.get(t.id)!.value as unknown[])];
      all[element] = Array.isArray(v) ? v[0] : v;
      v = all;
    }
    if (!t.writable) { return 'ignored'; }   /* a program output: the next scan overwrites it */
    this.sim.write(t.id, v, 'client');
    return 'applied';
  }

  addVar(t: Tag, name: string, parent: UAObject, rolePerms: opcua.RolePermissionTypeOptions[], expand: boolean): UAVariable {
    const dataType = this.uaType(t);
    const constant = t.address?.['constant'] === true || t.address?.['constant'] === 'true';
    const access = constant ? 'CurrentRead' : 'CurrentRead | CurrentWrite';
    /* keep both parameters: node-opcua takes a two-argument timestamped_set as callback style */
    const setter = (element: number | undefined) => (constant ? undefined : (dataValue: opcua.DataValue, callback: SetCallback) => {
      try {
        if (!this.sim.link().up) { callback(null, StatusCodes.BadCommunicationError); return; }
        const r = this.write(t, dataValue.value.value, element);
        this.onWrite?.(t, null, r);
        callback(null, StatusCodes.Good);
      } catch (err) {
        const e = err as Error & { status?: number };
        this.onWrite?.(t, e);
        callback(null, e.status === 403 ? StatusCodes.BadNotWritable : StatusCodes.BadTypeMismatch);
      }
    });
    const set = setter(undefined);
    const base: AddVariableOptions = {
      componentOf: parent, nodeId: 's=' + name, browseName: name, displayName: name,
      description: [t.description, t.unit ? `[${t.unit}]` : ''].filter(Boolean).join(' ') || name,
      dataType, valueRank: t.arrayLength ? 1 : -1, ...(t.arrayLength ? { arrayDimensions: [t.arrayLength] } : {}),
      accessLevel: access, userAccessLevel: access, minimumSamplingInterval: 50, rolePermissions: rolePerms,
      value: { timestamped_get: () => this.dataValue(t), ...(set ? { timestamped_set: set } : {}) }
    };
    const numeric = ![DataType.Boolean, DataType.String, DataType.DateTime].includes(dataType);
    const node = numeric && !t.arrayLength && t.unit
      ? this.ns.addAnalogDataItem({ ...base, engineeringUnitsRange: { low: Number(t.range?.min ?? 0), high: Number(t.range?.max ?? 100) }, engineeringUnits: makeEUInformation(t.unit, t.unit, t.unit) })
      : this.ns.addVariable({ ...base, typeDefinition: 'BaseDataVariableType' });
    this.vars.set(t.id, node);
    this.ids.set(t.id, name);
    if (expand) {
      for (let i = 0; i < (t.arrayLength || 0); i++) {
        const setI = setter(i);
        this.ns.addVariable({
          componentOf: node, nodeId: `s=${name}[${i}]`, browseName: `${name}[${i}]`, displayName: `${name}[${i}]`,
          dataType, valueRank: -1, accessLevel: access, userAccessLevel: access, minimumSamplingInterval: 50, typeDefinition: 'BaseDataVariableType', rolePermissions: rolePerms,
          value: { timestamped_get: () => this.dataValue(t, i), ...(setI ? { timestamped_set: setI } : {}) }
        });
      }
    }
    return node;
  }
}
