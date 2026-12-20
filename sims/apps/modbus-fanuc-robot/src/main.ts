/*
 * FANUC R-30iB Plus robot controller over Modbus TCP (the HMI-device / R800 MODBUS TCP server).
 * See ../README.md and ../PROTOCOL.md.
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { startSim } from '@fuuz-sims/sdk';
import type { SimContext, StartSimOptions, Tag } from '@fuuz-sims/sdk';
import { startServer } from './server/index.ts';
import type { RobotServer } from './server/index.ts';
import { RobotModel } from './robot.ts';
import { addressErrors, decodeEnv, settingsErrors, TABLES } from './schemas.ts';

const pkg: { version: string } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const { protocolPort: PROTOCOL_PORT, advertiseHost: ADVERTISE, advertisePort: ADVERTISE_PORT } = decodeEnv(process.env);
const TABLE_LABELS: Readonly<Record<string, string>> = { coil: 'Coil (0x, FC1/5/15)', discreteInput: 'Discrete input (1x, FC2)', inputRegister: 'Input register (3x, FC4)', holdingRegister: 'Holding register (4x, FC3/6/16)', variable: 'Robot variable ($SNPX_ASG)', internal: 'Display only' };

export const meta = {
  addressFields: [
    { key: 'table', label: 'Table', type: 'select', options: TABLES.map(t => ({ value: t, label: TABLE_LABELS[t] ?? t })), hint: 'FANUC fixed tables, or a variable the $SNPX_ASG table maps' },
    { key: 'address', label: 'Wire address (0-based)', type: 'number', hint: '0-based; FANUC, Kepware and Ignition number from 1 (+1)' },
    { key: 'format', label: 'Register format', type: 'select', options: ['', 'int16', 'uint16', 'int32', 'uint32', 'float32', 'string'], hint: 'Registers only; 32-bit word order is a setting' },
    { key: 'varName', label: 'Variable name', type: 'text', placeholder: "R · POS[0].X · PR[1] · PRG[1].name · $MCR.$GENOVERRIDE", hint: 'Table "variable" only' },
    { key: 'words', label: 'String words', type: 'number', hint: 'format string: 2 chars per word' },
    { key: 'scale', label: 'Scale', type: 'number', hint: 'Integer registers: value × scale on the wire' }
  ],
  identityFields: [
    { key: 'controller', label: 'Controller', type: 'text' },
    { key: 'robotModel', label: 'Robot model', type: 'text' },
    { key: 'serial', label: 'Controller serial', type: 'text', mono: true },
    { key: 'software', label: 'Software version', type: 'text', mono: true },
    { key: 'options', label: 'Options', type: 'text', mono: true }
  ],
  settingsFields: [
    { key: 'wordOrder', label: '32-bit word order', type: 'select', options: [{ value: 'lowFirst', label: 'Low word first (FANUC, CDAB)' }, { value: 'highFirst', label: 'High word first (ABCD)' }], hint: 'Kepware default = low first; Ignition needs "Reverse Word Order"' },
    { key: 'unitIdPolicy', label: 'Unit id', type: 'select', options: [{ value: 'any', label: 'Answer any unit id' }, { value: 'strict', label: 'Only the unit id below (others get no reply)' }] },
    { key: 'unitId', label: 'Unit id ($MODBUS_ADR)', type: 'number' },
    { key: 'numModbus', label: 'Connections ($NUM_MODBUS)', type: 'number', hint: 'When full, the oldest connection is closed' },
    { key: 'idleTimeoutS', label: 'Idle timeout (s)', type: 'number', hint: '0 = none' },
    { key: 'unmapped', label: 'Unmapped addresses', type: 'select', options: [{ value: 'zero', label: 'Read 0, writes ignored' }, { value: 'exception', label: 'Exception 02' }] },
    { key: 'partialWrite', label: 'Write to part of a 32-bit value', type: 'select', options: [{ value: 'merge', label: 'Merge with the current words' }, { value: 'exception', label: 'Exception 02' }] },
    { key: 'uopSource', label: 'UOP inputs (UI) come from', type: 'select', options: [{ value: 'flags', label: 'F[1..18] coils 20000+ (UI on Rack 34)' }, { value: 'dout', label: 'DO coils (UI on Rack 0 memory I/O)' }, { value: 'none', label: 'Simulator UI only' }] },
    { key: 'minPulseMs', label: 'Minimum UOP pulse (ms)', type: 'number', hint: '0 = any; real cells pulse 200-250 ms' },
    { key: 'remote', label: 'Remote (SOP REMOTE)', type: 'bool' },
    { key: 'mode', label: 'Mode', type: 'select', options: ['AUTO', 'T1', 'T2'] },
    { key: 'tpEnabled', label: 'Teach pendant enabled', type: 'bool' },
    { key: 'startForContinueOnly', label: 'START for CONTINUE only', type: 'bool' },
    { key: 'autoRun', label: 'Start PNS0001 at power-up', type: 'bool', hint: 'So the robot moves without a PLC' },
    { key: 'cycleTimeS', label: 'Cycle time at 100 % (s)', type: 'number' },
    { key: 'rejectRate', label: 'Reject rate (0..1)', type: 'number' }
  ],
  endpoints: () => [{ label: 'Modbus TCP', url: `${ADVERTISE}:${ADVERTISE_PORT}  (unit 1)` }],
  notes: 'FANUC HMI-device Modbus map: discrete inputs DI 0+, RI 10000+, UI 20000+, UO 21000+, SI 22000+, SO 23000+; coils DO 0+, RO 10000+, F 20000+; input registers GI 0+, GO 1000+, AI 2000+, AO 3000+; holding registers by $SNPX_ASG (Protocol settings → JSON). Addresses are 0-based on the wire.'
};

export function validateAddress(tag: Tag): string[] { return addressErrors(tag); }
export function validateSettings(raw: Record<string, unknown>): string[] { return settingsErrors(raw); }

export type MainOverrides = Partial<StartSimOptions> & { protocolPort?: number; protocolHost?: string };
export type MainContext = SimContext & { server: RobotServer };

export async function main(overrides: MainOverrides = {}): Promise<MainContext> {
  const ctx = await startSim({
    app: { id: 'modbus-fanuc-robot', title: 'FANUC robot (Modbus TCP) simulator', protocol: 'Modbus TCP', version: pkg.version },
    appDir: new URL('..', import.meta.url),
    defaultPreset: 'fanuc-r30ib-plus',
    validateAddress,
    validateSettings,
    modelFactory: (_cfg, rng, sim) => new RobotModel(sim, rng),
    meta,
    ...overrides
  });
  const server = await startServer(ctx.sim, { port: overrides.protocolPort ?? PROTOCOL_PORT, host: overrides.protocolHost });
  return { ...ctx, server };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e: unknown) => { console.error(e); process.exit(1); });
}
