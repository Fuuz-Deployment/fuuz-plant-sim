/*
 * modbus-distillery: ACME Distilling, Bardstown KY (bourbon), one AutomationDirect
 * Productivity2000-style PLC answering Modbus TCP. See ../README.md and ../PROTOCOL.md.
 *
 * Environment (plus the core's: PRESET, STATE_FILE, UI_PORT, DEVICE_NAME, SEED, TIME_FACTOR):
 *   PROTOCOL_PORT    Modbus TCP port (default 502)
 *   ADVERTISE_HOST / ADVERTISE_PORT   what the Device page shows clients to use
 * (decoded by src/schemas.ts: a bad value stops the start with a message)
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { startSim } from '@fuuz-sims/sdk';
import type { SimContext, StartSimOptions } from '@fuuz-sims/sdk';
import { startServer } from './server/index.ts';
import type { ModbusServer } from './server/index.ts';
import { DistilleryModel } from './distillery.ts';
import { validateAddress, TABLES } from './map.ts';
import { REGISTER_TYPES } from './encoding.ts';
import { decodeEnv, settingsErrors } from './schemas.ts';
import { equipment } from './equipment.ts';

const pkg: { version: string } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const { protocolPort: PROTOCOL_PORT, advertiseHost: ADVERTISE, advertisePort: ADVERTISE_PORT } = decodeEnv(process.env);
const TABLE_LABELS = { coil: 'Coil (0x, FC1/5/15)', discrete: 'Discrete input (1x, FC2)', input: 'Input register (3x, FC4)', holding: 'Holding register (4x, FC3/6/16)' };

export { validateAddress };

export const meta = {
  addressFields: [
    { key: 'table', label: 'Table', type: 'select', options: TABLES.map(t => ({ value: t, label: TABLE_LABELS[t] })) },
    { key: 'address', label: 'Wire address (0-based)', type: 'number', hint: 'Productivity Suite / Kepware / Ignition show 1-based (+1), e.g. input 0 = 300001' },
    { key: 'type', label: 'Register type', type: 'select', options: ['', 'bool', ...REGISTER_TYPES], hint: 'Empty = from the data type. 32-bit types use two registers' },
    { key: 'length', label: 'String length (chars)', type: 'number', hint: 'type string: 2 characters per register, first in the high byte' },
    { key: 'wordOrder', label: '32-bit word order', type: 'select', options: [{ value: '', label: 'Device setting' }, { value: 'lowFirst', label: 'Low word first (CDAB)' }, { value: 'highFirst', label: 'High word first (ABCD)' }] },
    { key: 'scale', label: 'Scale', type: 'number', hint: 'Integer types: value × scale on the wire' }
  ],
  identityFields: [
    { key: 'vendor', label: 'Vendor', type: 'text' },
    { key: 'model', label: 'CPU', type: 'text' },
    { key: 'serial', label: 'Serial number', type: 'text', mono: true },
    { key: 'firmware', label: 'Firmware', type: 'text', mono: true },
    { key: 'project', label: 'Project', type: 'text', mono: true }
  ],
  settingsFields: [
    { key: 'wordOrder', label: '32-bit word order', type: 'select', options: [{ value: 'lowFirst', label: 'Low word first (CDAB, default)' }, { value: 'highFirst', label: 'High word first (ABCD)' }], hint: 'Fuuz modbusTCP: swapEndianness false, decode arr[i] = low word' },
    { key: 'unitIdPolicy', label: 'Unit id', type: 'select', options: [{ value: 'any', label: 'Answer any unit id (Productivity behavior)' }, { value: 'strict', label: 'Only the unit id below (others get no reply)' }] },
    { key: 'unitId', label: 'Unit id', type: 'number' },
    { key: 'unmapped', label: 'Unmapped addresses', type: 'select', options: [{ value: 'range', label: 'Gaps read 0, beyond the map exception 02' }, { value: 'zero', label: 'Read 0, writes ignored' }, { value: 'exception', label: 'Always exception 02' }] },
    { key: 'partialWrite', label: 'Write to part of a multi-register value', type: 'select', options: [{ value: 'merge', label: 'Merge with the current words' }, { value: 'exception', label: 'Exception 02' }] },
    { key: 'maxConnections', label: 'Max connections', type: 'number', hint: 'When full, the oldest connection is closed' },
    { key: 'idleTimeoutS', label: 'Idle timeout (s)', type: 'number', hint: '0 = none' },
    { key: 'angelsSharePctYr', label: "Angel's share (%/year at 14 °C)", type: 'number' },
    { key: 'dumpBarrelsPerDay', label: 'Barrels dumped for bottling per day', type: 'number', hint: 'The bottling schedule; below the fill rate the house grows' },
    { key: 'bottlingMtbfMin', label: 'Bottling micro-stop MTBF (sim min)', type: 'number' },
    { key: 'autoFaults', label: 'Random equipment faults', type: 'bool' },
    { key: 'doublerChargeL', label: 'Doubler charge (L low wines)', type: 'number' },
    { key: 'utcOffsetH', label: 'Plant clock UTC offset (h)', type: 'number', hint: 'Shifts and "today" counters' }
  ],
  endpoints: () => [{ label: 'Modbus TCP', url: `${ADVERTISE}:${ADVERTISE_PORT}  (unit 1)` }],
  notes: 'Bourbon distillery PLC. Wire addresses are 0-based. Area summaries: input registers 0 cook, 100 fermentation, 200 stills, 300 spirit receiver, 400 filling + warehouse, 500 bottling, 600 plant; fermenter detail 1100+30·(n-1); setpoints holding 0+; status bits discrete 0+; commands coils 0+. 32-bit values low word first by default.'
};

/* the settings errors ([] when valid): the saved settings over the defaults, each value checked */
export function validateSettings(raw: Record<string, unknown> | null | undefined): string[] { return settingsErrors(raw); }

export type MainOverrides = Partial<StartSimOptions> & { protocolPort?: number; protocolHost?: string };
export type MainContext = SimContext & { server: ModbusServer };

export async function main(overrides: MainOverrides = {}): Promise<MainContext> {
  const ctx = await startSim({
    app: { id: 'modbus-distillery', title: 'Bourbon distillery (Modbus TCP) simulator', protocol: 'Modbus TCP', version: pkg.version },
    appDir: new URL('..', import.meta.url),
    defaultPreset: 'acme-bardstown',
    validateAddress,
    validateSettings,
    modelFactory: (cfg, rng, sim) => new DistilleryModel(cfg, rng, sim),
    meta,
    equipment,
    ...overrides
  });
  const server = await startServer(ctx.sim, { port: overrides.protocolPort ?? PROTOCOL_PORT, host: overrides.protocolHost });
  return { ...ctx, server };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e: unknown) => { console.error(e); process.exit(1); });
}
