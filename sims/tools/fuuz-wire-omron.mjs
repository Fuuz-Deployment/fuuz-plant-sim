/*
 * fuuz-wire-omron.mjs: Fuuz devices and subscriptions for the Omron controller simulator (apps/omron-nx), appended to
 * fuuz-wire.mjs's DEVICES (same shape as fuuz-wire-extra.mjs). Subscription ids are sims.<device>.<key>; the Modbus keys
 * are the ones fuuz/dashboards/extra.mjs (OMRON) decodes. Generated only: nothing here talks to a tenant by itself.
 *
 *   simsOmronNx102Modbus  modbusTCP    host.docker.internal:5545  the flow wrapper's DM / W blocks (holding = D, coils = W bits)
 *   simsOmronNx102Opcua   opcuaClient  opc.tcp://host.docker.internal:4945/ Basic256Sha256 SignAndEncrypt + user name, as a real
 *                                      NX102 at unit 1.68 requires (anonymous prohibited, None off)
 *   simsOmronCp2eModbus   modbusTCP    host.docker.internal:5546  the CP2E persona (Modbus server FB, same map)
 *
 * The NX102's OPC UA server allows 5 sessions and the gateway opens one per subscription, so the OPC UA
 * device gets 4 subscriptions; the process values come over Modbus in three block reads.
 */

/* the preset's Operator test user (a simulator credential, not a secret; change both together) */

/* [key, registerType, address, length, description] — README "Connecting Fuuz" */
export const OMRON_BLOCKS = [
  ['STATUS', 'Holding Register', 0, 56, 'D0-D55: state, alarm code, rates, temperatures, checkweigher, counters, OEE, alarm words, energy (REAL / UDINT lower word first)'],
  ['SETPOINTS', 'Holding Register', 100, 18, 'D100-D117: pack rate, jaw / fin seal temperature, cut length, target weight, reject limits, recipe, batch (writable)'],
  ['BITS', 'Coil', 0, 48, 'W0-W2: commands W0.00-W0.03, status bits W1.00-W1.08, reject enable W2.00']
];
export const OMRON_NODES = [
  ['alarmText', 'ns=4;s=FW_AlarmText', 'Highest-severity active alarm text (String)'],
  ['alarmCode', 'ns=4;s=FW_AlarmCode', 'Highest-severity active alarm code (UInt16, 0 = none)'],
  ['mode', 'ns=4;s=FlowWrap1/DeviceStatus/Mode', 'Controller mode RUN / PROGRAM'],
  ['errorStatus', 'ns=4;s=FlowWrap1/DeviceStatus/ErrorStatus', 'NoError / MajorFault / ContinuousError']
];

const modbusSubs = (sub, device, label) => OMRON_BLOCKS.map(([key, registerType, address, length, d]) => ({ t: { id: key },
  row: sub(device, key, `${label} ${registerType} ${address}+${length}`, 'modbusValues', { address, length, registerType, swapEndianness: false, storeAndForward: false, continuousValues: true }, `${label} ${d}`) }));

export const omronDevices = sub => [
  {
    id: 'simsOmronNx102Modbus', name: 'sims: Omron NX102-9000 flow wrapper (Modbus TCP server program)', driver: 'modbusTCP', uiPort: 7045,
    description: 'Omron NX102-9000 flow wrapper simulator (sims/apps/omron-nx, host.docker.internal:5545), its Modbus TCP server program: holding registers = DM words D0-D117, coils = Work bits W0-W2; REAL and UDINT values lower word first.',
    configuration: { host: 'host.docker.internal', port: 5545, scanRateSeconds: 1 },
    async subscriptions() { return modbusSubs(sub, this.id, 'NX102'); }
  },
  {
    id: 'simsOmronNx102Opcua', name: 'sims: Omron NX102-9000 flow wrapper (built-in OPC UA server)', driver: 'opcuaClient', uiPort: 7045,
    description: 'The same NX102-9000 (sims/apps/omron-nx) through the CPU’s built-in OPC UA server, opc.tcp://host.docker.internal:4945/, Basic256Sha256 SignAndEncrypt with anonymous login: the alarm text and code, the controller mode and its error status.',
    configuration: {
      endpoint: 'opc.tcp://host.docker.internal:4945/', applicationName: 'FuuzDeviceGateway', securityMode: 'SignAndEncrypt', securityPolicy: 'Basic256Sha256',
      userTokenType: 'Anonymous' /* no password in Fuuz: the plant-sim NX102 permits anonymous login (its OPCUA_ANONYMOUS setting) */
    },
    async subscriptions() {
      return OMRON_NODES.map(([key, nodeId, d]) => ({ t: { id: key },
        row: sub(this.id, key, nodeId.replace(/^ns=4;s=/, ''), 'nodeValues', { nodes: [nodeId], storeAndForward: false, continuousValues: true }, `NX102 ${d}`) }));
    }
  },
  {
    id: 'simsOmronCp2eModbus', name: 'sims: Omron CP2E-N30DT-D flow wrapper (Modbus TCP server FB)', driver: 'modbusTCP', uiPort: 7046,
    description: 'Omron CP2E-N30DT-D flow wrapper simulator (sims/apps/omron-nx, host.docker.internal:5546), its Modbus TCP server function block: the same DM / Work map as the NX102.',
    configuration: { host: 'host.docker.internal', port: 5546, scanRateSeconds: 1 },
    async subscriptions() { return modbusSubs(sub, this.id, 'CP2E'); }
  }
];
