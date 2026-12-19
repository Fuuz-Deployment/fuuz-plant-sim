/*
 * fuuz-wire-extra.mjs: Fuuz devices and subscriptions for the energy simulator (apps/modbus-energy) and the Siemens S7
 * simulator over its built-in OPC UA server (apps/s7-siemens), appended to
 * fuuz-wire.mjs's DEVICES (same shape as fuuz-wire-factories.mjs). Subscription ids are sims.<device>.<key>; the
 * keys are the ones fuuz/dashboards/extra.mjs decodes.
 *
 * The gateway's modbusTCP driver has no unit-id setting (not on the device, the subscription or the read
 * functions), so through the Link150 it reaches the gateway's default unit: unit 1, the MSB-1 main incomer.
 * The Line 3 feeder, compressor and chiller meters (units 2-4) need a driver with a unit id.
 */
import fs from 'node:fs';
import { handshakeDeviceConfig } from '../fuuz/drivers/open-protocol/flows.mjs';

const holding = (sub, device, blocks) => blocks.map(([key, address, length, d]) => ({ t: { id: key },
  row: sub(device, key, `Holding Register ${address}+${length}`, 'modbusValues', { address, length, registerType: 'Holding Register', swapEndianness: false, storeAndForward: false, continuousValues: true }, d) }));

/* S7 (apps/s7-siemens): the gateway has no S7comm driver, so Fuuz reads the CPU's built-in OPC UA server (as on a real
   S7-1500, TIA-style node ids in ns=3). One OPC UA session per data point on the gateway, so a representative 24 of the
   63 nodes in apps/s7-siemens/fuuz/opcua-nodes.json. */
const S7_NODES = JSON.parse(fs.readFileSync(new URL('../apps/s7-siemens/fuuz/opcua-nodes.json', import.meta.url), 'utf8'));
export const S7_KEYS = ['lineRunning', 'lineFaulted', 'lineState', 'lineSpeed', 'lineSpeedSetpoint', 'goodCount', 'rejectCount', 'totalCount',
  'oee', 'availability', 'performance', 'quality', 'activePower', 'energyTotal', 'tankLevel', 'tankTemperature', 'pressure', 'flow', 'vibration',
  'm1Current', 'm2Current', 'm3Current', 'm4Current', 'alarmWord0'];

export const extraDevices = sub => [
  /* Open Protocol torque controller (apps/openprotocol-torque) on the standard TCP Socket driver: the device names the Edge
     flow that answers the session (fuuz/drivers/open-protocol/flows.mjs); the results arrive as base64 chunks */
  {
    id: 'simsTorqueSt10', name: 'sims: Torque controller ST-10 (Open Protocol)', driver: 'tcpSocket', uiPort: 7101,
    description: 'Open Protocol torque controller simulator TQ-ST10 (sims/apps/openprotocol-torque, host.docker.internal:4545) on the standard TCP Socket driver. The Edge flow simsTorqueOpenProtocol answers the session (start, subscribe to results, acknowledge each one), simsTorqueKeepAlive writes every 10 s, and simsTorqueCommand sends commands (disable / enable the tool, select a parameter set, set a batch size). The results subscription carries every chunk as base64.',
    configuration: handshakeDeviceConfig('host.docker.internal'),
    async subscriptions() {
      return [{ t: { id: 'results' }, row: sub(this.id, 'results', 'Tightening results', 'tcpSocketReceiveData', { storeAndForward: false, continuousValues: true },
        'Every chunk the controller sends (base64): MID 0061 tightening results, plus the session replies the dashboards skip') }];
    }
  },
  {
    id: 'simsS7Opcua', name: 'sims: Siemens S7-1516 line PLC (built-in OPC UA server)', driver: 'opcuaClient', uiPort: 7041,
    configuration: { endpoint: 'opc.tcp://host.docker.internal:4941', applicationName: 'FuuzDeviceGateway', securityMode: 'None', securityPolicy: 'None' },
    async subscriptions() {
      return S7_KEYS.map(key => S7_NODES.find(n => n.key === key)).map(n => ({ t: { id: n.key },
        /* name: the TIA symbol, e.g. "Line"."OEE"."OEE" (the dashboard tree splits it on '.') */
        row: sub(this.id, n.key, n.nodeId.replace(/^ns=3;s=/, ''), 'nodeValues', { nodes: [n.nodeId], storeAndForward: false, continuousValues: true }, `S7-1516 ${n.label} (${n.type}${n.unit ? ', ' + n.unit : ''})`) }));
    }
  },
  {
    id: 'simsEnergyMsb1', name: 'sims: MSB-1 main incomer (Schneider Link150 + PowerLogic PM5560, Modbus TCP)', driver: 'modbusTCP', uiPort: 7065,
    configuration: { host: 'host.docker.internal', port: 5565, scanRateSeconds: 2 },   /* 2 s: the meters share a 19200-baud bus */
    async subscriptions() {
      /* PM5560 register blocks (README "The meters"), wire address = register - 1, float32 high word first */
      return holding(sub, this.id, [
        ['I', 2999, 12, 'PM5560 currents: A, B, C, N, average (float32, 3000-3011)'],
        ['V', 3019, 18, 'PM5560 voltages: L-L A-B, B-C, C-A, average; L-N A, B, C, average (float32, 3020-3037)'],
        ['P', 3053, 32, 'PM5560 power: kW A/B/C/total, kvar total, kVA total, power factor total (float32, 3054-3085)'],
        ['HZ', 3109, 2, 'PM5560 frequency (float32, 3110)'],
        ['E', 2699, 18, 'PM5560 energy: kWh delivered / received, kvarh, kVAh delivered (float32, 2700-2717)'],
        ['DEM', 3765, 6, 'PM5560 demand: kW present, kW peak (float32, 3766-3771)'],
        ['THD', 21299, 32, 'PM5560 THD: current A and voltage A-N (float32, 21300 and 21330)']
      ]);
    }
  },
  {
    id: 'simsEnergyDrive', name: 'sims: Line 3 filler drive (ABB ACS880 + FENA-21, Modbus TCP)', driver: 'modbusTCP', uiPort: 7066,
    configuration: { host: 'host.docker.internal', port: 5566, scanRateSeconds: 1 },
    async subscriptions() {
      /* FENA-21, ABB Drives Enhanced profile (README "The drive"): FC3 only; keep reads on mapped registers */
      return holding(sub, this.id, [
        ['CTRL', 0, 3, 'Control word, REF1 speed reference, REF2 (writable)'],
        ['STAT', 50, 6, 'Status word, ACT1 speed, ACT2 torque, DATA IN 1-3 (power, current, DC voltage)'],
        ['OUT', 105, 2, 'Parameters 01.06 output frequency, 01.07 motor current'],
        ['KWH', 117, 3, 'Parameters 01.18-01.20 energy counter: GWh, MWh, kWh'],
        ['FAULT', 400, 1, 'Parameter 04.01 tripping fault code'],
        ['TEMP', 509, 2, 'Parameters 05.10 control board temperature, 05.11 inverter temperature %']
      ]);
    }
  }
];
