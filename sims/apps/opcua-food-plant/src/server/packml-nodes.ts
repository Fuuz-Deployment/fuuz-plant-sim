/*
 * packml-nodes.ts — the OPC 30050 (PackML) face of each packaging machine.
 *
 *   Objects/PackMLObjects (ns=PackML;i=72)/<machine name>   PackMLBaseObjectType, node id ns=1;s=PackML/<name>
 *     BaseStateMachine (Aborting, Aborted, Cleared) › MachineState (Clearing, Stopped, Stopping, Running)
 *       › ExecuteState (Idle, Starting, Execute, Holding, Held …)          CurrentState / CurrentState.Id
 *     Methods: Abort, Clear (base) · Stop, Reset (machine) · Start, Hold, Unhold, Suspend, Unsuspend,
 *              ToComplete (execute) · SetUnitMode, SetMachSpeed (object) · SetParameter, SetProduct (BadNotSupported)
 *     Status: UnitModeCurrent, MachSpeed, CurMachSpeed, EquipmentBlocked, EquipmentStarved, StateRequested
 *     Admin:  ProdProcessedCount, ProdDefectiveCount (PackMLCountDataType[]), StopReason (PackMLAlarmDataType),
 *             MachDesignSpeed, AccTimeSinceReset
 * State and counts come from the PackML runtime (src/packml.ts); methods call its commands and return
 * BadInvalidState when the transition is not allowed in the current state.
 *
 * Method handlers keep node-opcua's callback form (inputs, context, callback): node-opcua picks callback vs
 * promise style by the handler's arity, so all three parameters must stay.
 */
import * as opcua from 'node-opcua';
import type { AddressSpace, CallMethodResultOptions, ISessionContext, Namespace, UAObject, UAStateMachineEx, UAVariable, Variant as VariantT } from 'node-opcua';
import type { Simulator } from '@fuuz-sims/sdk';
import { COMMANDS, nestedStates, STATES } from '../packml.ts';
import type { CommandName, PackMLMachine, PackMLRuntime } from '../packml.ts';
import { machSpeedArg } from '../schemas.ts';

const { DataType, Variant, StatusCodes, promoteToStateMachine, makeEUInformation } = opcua;
export const PACKML_URI = 'http://opcfoundation.org/UA/PackML/';

/* node-opcua's method callback (CallbackT<MethodResult>) */
type MethodCallback = (err: Error | null, result?: CallMethodResultOptions) => void;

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
const METHOD_COMMANDS: Partial<Record<string, CommandName>> = { Abort: 'Abort', Clear: 'Clear', Stop: 'Stop', Reset: 'Reset', Start: 'Start', Hold: 'Hold', Unhold: 'Unhold', Suspend: 'Suspend', Unsuspend: 'Unsuspend', ToComplete: 'Complete' };

interface MachineNodes { obj: UAObject; bsm: UAStateMachineEx; msm: UAStateMachineEx; esm: UAStateMachineEx; last: string | null }

/* a component the PackML nodeset always has (instantiate adds the mandatory parts and our OPTIONALS) */
function stateMachine(parent: UAObject, name: string): UAObject {
  const c = parent.getComponentByName(name);
  if (!c) { throw new Error(`PackML object ${parent.browseName.toString()} has no ${name}`); }
  return c as UAObject;
}

export class PackMLNodes {
  sim: Simulator;
  rt: PackMLRuntime;
  as: AddressSpace;
  ns: Namespace;
  pk: number;
  objs = new Map<string, MachineNodes>();   /* key → { obj, bsm, msm, esm } */
  onUpdate: (m: PackMLMachine) => void;
  onReload: () => void;

  constructor(sim: Simulator, runtime: PackMLRuntime, addressSpace: AddressSpace) {
    this.sim = sim;
    this.rt = runtime;
    this.as = addressSpace;
    this.ns = addressSpace.getOwnNamespace();
    this.pk = addressSpace.getNamespaceIndex(PACKML_URI);
    this.onUpdate = m => this.syncStates(m);
    this.onReload = () => this.build();
    runtime.on('update', this.onUpdate);
    runtime.on('reload', this.onReload);
  }

  build(): void {
    this.clear();
    if (this.pk < 0) { return; }
    const T = this.as.findObjectType('PackMLBaseObjectType', this.pk);
    const folder = this.as.findNode(`ns=${this.pk};i=72`);
    const countType = this.as.findDataType('PackMLCountDataType', this.pk);
    const alarmType = this.as.findDataType('PackMLAlarmDataType', this.pk);
    if (!T || !countType || !alarmType) { throw new Error('the PackML nodeset has no PackMLBaseObjectType / PackMLCountDataType / PackMLAlarmDataType'); }
    for (const m of this.rt.machines.values()) {
      const obj = T.instantiate({ browseName: m.def.name, nodeId: `s=PackML/${m.def.name}`, ...(folder ? { organizedBy: folder } : {}), optionals: OPTIONALS, description: `${m.def.key} (PackML, OPC 30050)` });
      const b = stateMachine(obj, 'BaseStateMachine');
      const ms = stateMachine(b, 'MachineState');
      const es = stateMachine(ms, 'ExecuteState');
      const [bsm, msm, esm] = [b, ms, es].map(s => promoteToStateMachine(s)) as [UAStateMachineEx, UAStateMachineEx, UAStateMachineEx];
      const entry: MachineNodes = { obj, bsm, msm, esm, last: null };
      this.objs.set(m.key, entry);

      /* methods */
      for (const sm of [bsm, msm, esm]) {
        for (const c of sm.getMethods()) {
          const cmd = METHOD_COMMANDS[c.browseName.name ?? ''];
          if (cmd) {
            c.bindMethod((_inputs: VariantT[], _context: ISessionContext, callback: MethodCallback) => {
              const err = m.command(cmd, 'OPC UA method');
              callback(null, { statusCode: err ? StatusCodes.BadInvalidState : StatusCodes.Good });
            });
          }
        }
      }
      obj.getMethodByName('SetUnitMode')?.bindMethod((inputs: VariantT[], _context: ISessionContext, callback: MethodCallback) => {
        const err = m.setUnitMode(inputs[0]?.value);
        callback(null, { statusCode: err ? StatusCodes.BadInvalidState : StatusCodes.Good });
      });
      obj.getMethodByName('SetMachSpeed')?.bindMethod((inputs: VariantT[], _context: ISessionContext, callback: MethodCallback) => {
        const v = machSpeedArg(inputs[0]?.value);
        if (v === null) { return callback(null, { statusCode: StatusCodes.BadOutOfRange }); }
        try { this.sim.write(m.tag('MachSpeed'), v, 'model'); } catch { return callback(null, { statusCode: StatusCodes.BadInternalError }); }
        callback(null, { statusCode: StatusCodes.Good });
      });
      for (const name of ['SetParameter', 'SetProduct']) { obj.getMethodByName(name)?.bindMethod((_inputs: VariantT[], _context: ISessionContext, callback: MethodCallback) => callback(null, { statusCode: StatusCodes.BadNotSupported })); }

      /* status and admin variables, read live from the runtime */
      const status = obj.getComponentByName('Status');
      const admin = obj.getComponentByName('Admin');
      const bind = (parent: UAObject | UAVariable | null, name: string, dataType: opcua.DataType, get: () => unknown) => {
        const n = parent?.getComponentByName(name) as UAVariable | null | undefined;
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
      bind(admin, 'AccTimeSinceReset', DataType.Int32, () => Math.round(this.sim.simT - m.resetAt));
      const eu = makeEUInformation(m.def.unit || 'Units', m.def.unit || 'Units', m.def.unit || 'Units');
      const counts = (n: number, acc: number) => [this.as.constructExtensionObject(countType, { ID: 1, name: m.def.unit || 'Units', unit: eu, count: n, accCount: acc })];
      const countVar = (name: string) => admin?.getComponentByName(name) as UAVariable | null | undefined;
      countVar('ProdProcessedCount')?.bindVariable({ get: () => new Variant({ dataType: DataType.ExtensionObject, arrayType: opcua.VariantArrayType.Array, value: counts(m.processed, m.accProcessed) }) }, true);
      countVar('ProdDefectiveCount')?.bindVariable({ get: () => new Variant({ dataType: DataType.ExtensionObject, arrayType: opcua.VariantArrayType.Array, value: counts(m.defective, m.accDefective) }) }, true);
      countVar('StopReason')?.bindVariable({ get: () => new Variant({ dataType: DataType.ExtensionObject, value: this.as.constructExtensionObject(alarmType, {
        ID: m.stopReason.id, value: m.stopReason.id, message: m.stopReason.message, category: m.stopReason.id ? 1 : 0,
        dateTime: m.stopReason.at ? new Date(m.stopReason.at) : new Date(0), ackDateTime: new Date(0), trigger: !!m.stopReason.id }) }) }, true);
      this.syncStates(m);
    }
  }

  syncStates(m: PackMLMachine): void {
    const e = this.objs.get(m.key);
    if (!e || e.last === m.state) { return; }
    e.last = m.state;
    const n = nestedStates(m.state);
    try {
      e.bsm.setState(n.base);
      e.msm.setState(n.machine);
      e.esm.setState(n.execute);
    } catch (err) {
      this.sim.log.add({ dir: 'error', summary: `PackML ${m.def.name}: cannot show state ${m.state}: ${(err as Error).message}` });
    }
  }

  clear(): void {
    for (const e of this.objs.values()) { try { this.ns.deleteNode(e.obj); } catch { /* gone */ } }
    this.objs.clear();
  }

  dispose(): void { this.rt.off('update', this.onUpdate); this.rt.off('reload', this.onReload); }
}

export { COMMANDS, STATES };
