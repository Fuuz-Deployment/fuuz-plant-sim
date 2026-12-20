/*
 * packml-nodes.mjs — the OPC 30050 (PackML) face of each packaging machine.
 *
 *   Objects/PackMLObjects (ns=PackML;i=72)/<machine name>   PackMLBaseObjectType, node id ns=1;s=PackML/<name>
 *     BaseStateMachine (Aborting, Aborted, Cleared) › MachineState (Clearing, Stopped, Stopping, Running)
 *       › ExecuteState (Idle, Starting, Execute, Holding, Held …)          CurrentState / CurrentState.Id
 *     Methods: Abort, Clear (base) · Stop, Reset (machine) · Start, Hold, Unhold, Suspend, Unsuspend,
 *              ToComplete (execute) · SetUnitMode, SetMachSpeed (object) · SetParameter, SetProduct (accepted, ignored)
 *     Status: UnitModeCurrent, MachSpeed, CurMachSpeed, EquipmentBlocked, EquipmentStarved, StateRequested
 *     Admin:  ProdProcessedCount, ProdDefectiveCount (PackMLCountDataType[]), StopReason (PackMLAlarmDataType),
 *             MachDesignSpeed, AccTimeSinceReset
 * State and counts come from the PackML runtime (src/packml.mjs); methods call its commands and return
 * BadInvalidState when the transition is not allowed in the current state.
 */
import * as opcua from 'node-opcua';
import { COMMANDS, nestedStates, STATES } from '../packml.mjs';

const { DataType, Variant, StatusCodes, promoteToStateMachine, makeEUInformation } = opcua;
export const PACKML_URI = 'http://opcfoundation.org/UA/PackML/';

const OPTIONALS = [
  'BaseStateMachine.Abort', 'BaseStateMachine.Clear', 'BaseStateMachine.Cleared',
  'BaseStateMachine.MachineState.Stop', 'BaseStateMachine.MachineState.Reset',
  'BaseStateMachine.MachineState.ExecuteState.Start', 'BaseStateMachine.MachineState.ExecuteState.Hold',
  'BaseStateMachine.MachineState.ExecuteState.Unhold', 'BaseStateMachine.MachineState.ExecuteState.Suspend',
  'BaseStateMachine.MachineState.ExecuteState.Unsuspend', 'BaseStateMachine.MachineState.ExecuteState.ToComplete',
  'Admin.ProdProcessedCount', 'Admin.ProdDefectiveCount', 'Admin.StopReason', 'Admin.MachDesignSpeed', 'Admin.AccTimeSinceReset',
  'Status.StateRequested', 'Status.UnitModeChangeInProcess', 'Status.StateChangeInProcess'
];

/* method browse name → runtime command */
const METHOD_COMMANDS = { Abort: 'Abort', Clear: 'Clear', Stop: 'Stop', Reset: 'Reset', Start: 'Start', Hold: 'Hold', Unhold: 'Unhold', Suspend: 'Suspend', Unsuspend: 'Unsuspend', ToComplete: 'Complete' };

export class PackMLNodes {
  constructor(sim, runtime, addressSpace) {
    this.sim = sim;
    this.rt = runtime;
    this.as = addressSpace;
    this.ns = addressSpace.getOwnNamespace();
    this.pk = addressSpace.getNamespaceIndex(PACKML_URI);
    this.objs = new Map();   /* key → { obj, bsm, msm, esm } */
    this.onUpdate = m => this.syncStates(m);
    this.onReload = () => this.build();
    runtime.on('update', this.onUpdate);
    runtime.on('reload', this.onReload);
  }

  build() {
    this.clear();
    if (this.pk < 0) { return; }
    const T = this.as.findObjectType('PackMLBaseObjectType', this.pk);
    const folder = this.as.findNode(`ns=${this.pk};i=72`);
    const countType = this.as.findDataType('PackMLCountDataType', this.pk);
    const alarmType = this.as.findDataType('PackMLAlarmDataType', this.pk);
    for (const m of this.rt.machines.values()) {
      const obj = T.instantiate({ browseName: m.def.name, nodeId: `s=PackML/${m.def.name}`, organizedBy: folder, optionals: OPTIONALS, description: `${m.def.key} (PackML, OPC 30050)` });
      const bsm = obj.getComponentByName('BaseStateMachine');
      const msm = bsm.getComponentByName('MachineState');
      const esm = msm.getComponentByName('ExecuteState');
      for (const s of [bsm, msm, esm]) { promoteToStateMachine(s); }
      const entry = { obj, bsm, msm, esm, last: null };
      this.objs.set(m.key, entry);

      /* methods */
      for (const sm of [bsm, msm, esm]) {
        for (const c of sm.getMethods()) {
          const cmd = METHOD_COMMANDS[c.browseName.name];
          if (cmd) {
            c.bindMethod((inputs, context, callback) => {
              const err = m.command(cmd, 'OPC UA method');
              callback(null, { statusCode: err ? StatusCodes.BadInvalidState : StatusCodes.Good });
            });
          }
        }
      }
      obj.getMethodByName('SetUnitMode')?.bindMethod((inputs, context, callback) => {
        const err = m.setUnitMode(inputs[0]?.value);
        callback(null, { statusCode: err ? StatusCodes.BadInvalidState : StatusCodes.Good });
      });
      obj.getMethodByName('SetMachSpeed')?.bindMethod((inputs, context, callback) => {
        const v = +inputs[0]?.value;
        if (!(v >= 0)) { return callback(null, { statusCode: StatusCodes.BadOutOfRange }); }
        try { this.sim.write(m.tag('MachSpeed'), v, 'model'); } catch { return callback(null, { statusCode: StatusCodes.BadInternalError }); }
        callback(null, { statusCode: StatusCodes.Good });
      });
      for (const name of ['SetParameter', 'SetProduct']) { obj.getMethodByName(name)?.bindMethod((inputs, context, callback) => callback(null, { statusCode: StatusCodes.Good })); }

      /* status and admin variables, read live from the runtime */
      const status = obj.getComponentByName('Status');
      const admin = obj.getComponentByName('Admin');
      const bind = (parent, name, dataType, get) => {
        const n = parent?.getComponentByName(name);
        if (n) { n.bindVariable({ get: () => new Variant({ dataType, value: get() }) }, true); }
      };
      bind(status, 'UnitModeCurrent', DataType.Int32, () => m.unitMode);
      bind(status, 'MachSpeed', DataType.Float, () => m.speedSetpoint);
      bind(status, 'CurMachSpeed', DataType.Float, () => m.curSpeed);
      bind(status, 'EquipmentBlocked', DataType.Boolean, () => false);
      bind(status, 'EquipmentStarved', DataType.Boolean, () => m.state === 'Suspended' || m.state === 'Suspending');
      bind(status, 'StateRequested', DataType.Int32, () => m.stateRequested);
      bind(status, 'StateChangeInProcess', DataType.Boolean, () => /ing$/.test(m.state));
      bind(status, 'UnitModeChangeInProcess', DataType.Boolean, () => false);
      bind(admin, 'MachDesignSpeed', DataType.Float, () => m.def.designSpeed);
      bind(admin, 'AccTimeSinceReset', DataType.Int32, () => Math.round(this.sim.simT));
      const eu = makeEUInformation(m.def.unit || 'Units', m.def.unit || 'Units', m.def.unit || 'Units');
      const counts = (n, acc) => [this.as.constructExtensionObject(countType, { ID: 1, name: m.def.unit || 'Units', unit: eu, count: n, accCount: acc })];
      const countVar = name => admin?.getComponentByName(name);
      countVar('ProdProcessedCount')?.bindVariable({ get: () => new Variant({ dataType: DataType.ExtensionObject, arrayType: opcua.VariantArrayType.Array, value: counts(m.processed, m.accProcessed) }) }, true);
      countVar('ProdDefectiveCount')?.bindVariable({ get: () => new Variant({ dataType: DataType.ExtensionObject, arrayType: opcua.VariantArrayType.Array, value: counts(m.defective, m.accDefective) }) }, true);
      countVar('StopReason')?.bindVariable({ get: () => new Variant({ dataType: DataType.ExtensionObject, value: this.as.constructExtensionObject(alarmType, {
        ID: m.stopReason.id, value: m.stopReason.id, message: m.stopReason.message, category: m.stopReason.id ? 1 : 0,
        dateTime: m.stopReason.at ? new Date(m.stopReason.at) : new Date(0), ackDateTime: new Date(0), trigger: !!m.stopReason.id }) }) }, true);
      this.syncStates(m);
    }
  }

  syncStates(m) {
    const e = this.objs.get(m.key);
    if (!e || e.last === m.state) { return; }
    e.last = m.state;
    const n = nestedStates(m.state);
    try {
      e.bsm.setState(n.base);
      e.msm.setState(n.machine);
      e.esm.setState(n.execute);
    } catch (err) {
      this.sim.log.add({ dir: 'error', summary: `PackML ${m.def.name}: cannot show state ${m.state}: ${err.message}` });
    }
  }

  clear() {
    for (const e of this.objs.values()) { try { this.ns.deleteNode(e.obj); } catch { /* gone */ } }
    this.objs.clear();
  }

  dispose() { this.rt.off('update', this.onUpdate); this.rt.off('reload', this.onReload); }
}

export { COMMANDS, STATES };
