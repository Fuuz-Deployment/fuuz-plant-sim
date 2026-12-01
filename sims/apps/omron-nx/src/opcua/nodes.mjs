/*
 * nodes.mjs — the NJ/NX controller's address space (W588-E1-13 §6-2-1, figure p.6-3/6-4):
 *
 *   Objects
 *     DeviceSet                                   ns=4;s=DeviceSet
 *       Configuration > Resources                 ns=4;s=Configuration, ns=4;s=Resources
 *         SupportedTypes > NxControllerType
 *         <Controller name>                       ns=4;s=<Controller>       (also organized under Objects)
 *           DeviceStatus                          ns=4;s=<Controller>/DeviceStatus
 *             ErrorStatus  String  NoError | MajorFault | ContinuousError
 *             Mode         String  RUN | PROGRAM
 *             UnpublishedVariablesStatus UInt16 (bit 0-3, W588 p.6-5)
 *           GlobalVars                            ns=4;s=<Controller>/GlobalVars
 *             <every published global variable>   ns=4;s=<VarName>   (array elements <VarName>[i])
 *           NumOfValues / NumOfVars   UInt32
 *           Programs                              (no published POUs in this persona)
 *
 * W588 does not state the namespace URI, the namespace index or the NodeId form; the vendor namespace
 * 'urn:OMRON:NxOpcUaServer:FactoryAutomation' at index 4 and string ids equal to the variable name are
 * ASSUMED (PROTOCOL.md §3.3). Clients should resolve the index from NamespaceArray.
 *
 * Variable rules from W588 §6-2-2: DisplayName = BrowseName = the variable name (p.6-9); Constant
 * ON → CurrentRead, otherwise CurrentRead|CurrentWrite, whatever the Network Publish attribute (p.6-9);
 * data types from the p.6-6 table (types.mjs); arrays one node, plus element nodes when "Expand nodes
 * for array elements" is set (p.6-6/6-7, settings.expandArrays). Writes: Operator role or above
 * (W588 §5-1-3); Observer and (from unit 1.62 / 1.63 / 1.34) Anonymous can only browse and read.
 */
import * as opcua from 'node-opcua';
import { OMRON_TYPES, defaultOmronType } from '../omron/types.mjs';

const { DataType, DataValue, Variant, VariantArrayType, StatusCodes, makeEUInformation, WellKnownRoles, PermissionType, makeRoles } = opcua;

const QUALITY = { good: StatusCodes.Good, uncertain: StatusCodes.Uncertain, bad: StatusCodes.Bad };
const P = PermissionType;
const READ = P.Browse | P.Read | P.ReadRolePermissions | P.ReceiveEvents;
const WRITE = READ | P.Write;

export const published = t => t.address?.var && t.address?.publish !== false && t.address?.publish !== 'false';
export const varName = t => String(t.address?.var || '').trim();
export const omronType = t => t.address?.type || defaultOmronType(t.dataType);

/* role permissions of a published variable: Operator, Supervisor (Maintainer), Engineer (Designer), admins write */
export function rolePermissions(anonymousWrites) {
  return [
    { roleId: makeRoles([WellKnownRoles.Anonymous])[0], permissions: anonymousWrites ? WRITE : READ },
    { roleId: makeRoles([WellKnownRoles.AuthenticatedUser])[0], permissions: READ },
    { roleId: makeRoles([WellKnownRoles.Observer])[0], permissions: READ },
    ...[WellKnownRoles.Operator, WellKnownRoles.Supervisor, WellKnownRoles.Engineer, WellKnownRoles.ConfigureAdmin, WellKnownRoles.SecurityAdmin]
      .map(r => ({ roleId: makeRoles([r])[0], permissions: WRITE }))
  ];
}

export class NxNodes {
  constructor(sim, addressSpace, { ns, controller, settings, onWrite } = {}) {
    Object.assign(this, { sim, as: addressSpace, ns, controller, settings, onWrite });
    this.vars = new Map();
    this.ids = new Map();
  }

  /* objects; under Objects (a folder) they are organized, elsewhere components */
  obj(id, name, parent, organized = false) {
    return this.ns.addObject({ nodeId: 's=' + id, browseName: name, displayName: name, ...(organized ? { organizedBy: parent } : { componentOf: parent }) });
  }

  prop(parent, id, name, dataType, get) {
    return this.ns.addVariable({
      componentOf: parent, nodeId: 's=' + id, browseName: name, displayName: name, dataType, valueRank: -1,
      accessLevel: 'CurrentRead', userAccessLevel: 'CurrentRead', minimumSamplingInterval: 50,
      value: { get: () => new Variant({ dataType, value: get() }) }
    });
  }

  build(name) {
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
    const seen = new Set();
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

  uaType(t) { return DataType[OMRON_TYPES[omronType(t)].ua]; }

  /* core value → UA value */
  toUa(t, v) {
    const type = omronType(t);
    const one = x => {
      if (type === 'DATE_AND_TIME' || type === 'DATE' || type === 'TIME_OF_DAY') { return new Date(typeof x === 'string' ? Date.parse(x) : x); }
      if (type === 'LINT' || type === 'ULINT' || type === 'LWORD') { const b = BigInt(Math.round(Number(x) || 0)); return [Number((b >> 32n) & 0xFFFFFFFFn), Number(b & 0xFFFFFFFFn)]; }
      if (type === 'BOOL') { return !!x; }
      if (type === 'STRING') { return String(x ?? ''); }
      return Number(x) || 0;
    };
    return Array.isArray(v) ? v.map(one) : one(v);
  }

  fromUa(t, v) {
    const type = omronType(t);
    const one = x => {
      if (x instanceof Date) { return x.getTime(); }
      if (Array.isArray(x) && (type === 'LINT' || type === 'ULINT' || type === 'LWORD')) { return Number((BigInt(x[0] >>> 0) << 32n) | BigInt(x[1] >>> 0)); }
      return x;
    };
    if (v && typeof v === 'object' && !Array.isArray(v) && typeof v.length === 'number' && !(v instanceof Date)) { v = Array.from(v); }
    const int64Scalar = !t.arrayLength && ['LINT', 'ULINT', 'LWORD'].includes(type);
    return Array.isArray(v) && !int64Scalar ? v.map(one) : one(v);
  }

  dataValue(t, element) {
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

  write(t, uaValue, element) {
    let v = this.fromUa(t, uaValue);
    if (element !== undefined) {
      const all = [...this.sim.get(t.id).value];
      all[element] = Array.isArray(v) ? v[0] : v;
      v = all;
    }
    if (!t.writable) { return 'ignored'; }   /* a program output: the next scan overwrites it */
    this.sim.write(t.id, v, 'client');
    return 'applied';
  }

  addVar(t, name, parent, rolePerms, expand) {
    const dataType = this.uaType(t);
    const constant = t.address?.constant === true || t.address?.constant === 'true';
    const access = constant ? 'CurrentRead' : 'CurrentRead | CurrentWrite';
    const setter = element => (constant ? undefined : (dataValue, callback) => {
      try {
        if (!this.sim.link().up) { callback(null, StatusCodes.BadCommunicationError); return; }
        const r = this.write(t, dataValue.value.value, element);
        this.onWrite?.(t, null, r);
        callback(null, StatusCodes.Good);
      } catch (e) {
        this.onWrite?.(t, e);
        callback(null, e.status === 403 ? StatusCodes.BadNotWritable : StatusCodes.BadTypeMismatch);
      }
    });
    const base = {
      componentOf: parent, nodeId: 's=' + name, browseName: name, displayName: name,
      description: [t.description, t.unit ? `[${t.unit}]` : ''].filter(Boolean).join(' ') || name,
      dataType, valueRank: t.arrayLength ? 1 : -1, arrayDimensions: t.arrayLength ? [t.arrayLength] : undefined,
      accessLevel: access, userAccessLevel: access, minimumSamplingInterval: 50, rolePermissions: rolePerms,
      value: { timestamped_get: () => this.dataValue(t), timestamped_set: setter(undefined) }
    };
    const numeric = ![DataType.Boolean, DataType.String, DataType.DateTime].includes(dataType);
    const node = numeric && !t.arrayLength && t.unit
      ? this.ns.addAnalogDataItem({ ...base, engineeringUnitsRange: { low: t.range?.min ?? 0, high: t.range?.max ?? 100 }, engineeringUnits: makeEUInformation(t.unit, t.unit, t.unit) })
      : this.ns.addVariable({ ...base, typeDefinition: 'BaseDataVariableType' });
    this.vars.set(t.id, node);
    this.ids.set(t.id, name);
    if (expand) {
      for (let i = 0; i < (t.arrayLength || 0); i++) {
        this.ns.addVariable({
          componentOf: node, nodeId: `s=${name}[${i}]`, browseName: `${name}[${i}]`, displayName: `${name}[${i}]`,
          dataType, valueRank: -1, accessLevel: access, userAccessLevel: access, minimumSamplingInterval: 50, typeDefinition: 'BaseDataVariableType', rolePermissions: rolePerms,
          value: { timestamped_get: () => this.dataValue(t, i), timestamped_set: setter(i) }
        });
      }
    }
    return node;
  }
}
