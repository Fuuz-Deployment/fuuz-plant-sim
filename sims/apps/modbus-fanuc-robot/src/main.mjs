/*
 * FANUC R-30iB Plus robot controller over Modbus TCP (the HMI-device / R800 MODBUS TCP server).
 * See ../README.md and ../PROTOCOL.md.
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { startSim } from '@fuuz-sims/sdk';
import { startServer } from './server/index.mjs';
import { RobotModel, SETTINGS_DEFAULTS } from './robot.mjs';
import { FORMATS } from './fanuc.mjs';
import { parseVarName } from './map.mjs';

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const PROTOCOL_PORT = +(process.env.PROTOCOL_PORT || 502);
const ADVERTISE = process.env.ADVERTISE_HOST || 'localhost';
const ADVERTISE_PORT = process.env.ADVERTISE_PORT || PROTOCOL_PORT;

const TABLES = ['coil', 'discreteInput', 'inputRegister', 'holdingRegister', 'variable', 'internal'];

export const meta = {
  addressFields: [
    { key: 'table', label: 'Table', type: 'select', options: TABLES.map(t => ({ value: t, label: { coil: 'Coil (0x, FC1/5/15)', discreteInput: 'Discrete input (1x, FC2)', inputRegister: 'Input register (3x, FC4)', holdingRegister: 'Holding register (4x, FC3/6/16)', variable: 'Robot variable ($SNPX_ASG)', internal: 'Display only' }[t] })), hint: 'FANUC fixed tables, or a variable the $SNPX_ASG table maps' },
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

export function validateAddress(tag) {
  const a = tag.address || {};
  const e = [];
  if (!TABLES.includes(a.table)) { return ['table must be one of ' + TABLES.join(', ')]; }
  if (a.table === 'internal') { return e; }
  if (a.table === 'variable') { if (!a.varName) { e.push('varName is required for table "variable"'); } return e; }
  const n = tag.arrayLength || 1;
  if (!Number.isInteger(+a.address) || +a.address < 0) { e.push('address must be an integer >= 0'); return e; }
  if (a.table === 'coil' || a.table === 'discreteInput') {
    if (tag.dataType !== 'bool') { e.push(a.table + ' tags must be bool'); }
    if (+a.address + n - 1 > 65535) { e.push('address range ends beyond 65535'); }
    return e;
  }
  const fmt = a.format || (tag.dataType === 'string' ? 'string' : 'int16');
  if (fmt !== 'string' && !FORMATS[fmt]) { e.push('format must be int16, uint16, int32, uint32, float32 or string'); }
  if (fmt === 'string' && !(+a.words > 0)) { e.push('string format needs words > 0'); }
  const w = fmt === 'string' ? +a.words || 1 : FORMATS[fmt] || 1;
  if (+a.address + n * w - 1 > 65535) { e.push('address range ends beyond 65535'); }
  if (a.scale !== undefined && !(+a.scale > 0)) { e.push('scale must be > 0'); }
  return e;
}

export function validateSettings(raw) {
  const s = { ...SETTINGS_DEFAULTS, ...raw };
  const e = [];
  if (!['lowFirst', 'highFirst'].includes(s.wordOrder)) { e.push('wordOrder must be lowFirst or highFirst'); }
  if (!['any', 'strict'].includes(s.unitIdPolicy)) { e.push('unitIdPolicy must be any or strict'); }
  if (!(Number.isInteger(+s.unitId) && +s.unitId >= 0 && +s.unitId <= 255)) { e.push('unitId must be 0..255'); }
  if (!(Number.isInteger(+s.numModbus) && +s.numModbus >= 1 && +s.numModbus <= 8)) { e.push('numModbus must be 1..8'); }
  if (!(+s.idleTimeoutS >= 0)) { e.push('idleTimeoutS must be >= 0'); }
  if (!['zero', 'exception'].includes(s.unmapped)) { e.push('unmapped must be zero or exception'); }
  if (!['merge', 'exception'].includes(s.partialWrite)) { e.push('partialWrite must be merge or exception'); }
  if (!['flags', 'dout', 'none'].includes(s.uopSource)) { e.push('uopSource must be flags, dout or none'); }
  if (s.doutMap && (typeof s.doutMap !== 'object' || Object.entries(s.doutMap).some(([k, v]) => !(+k >= 1 && +k <= 18 && +v >= 1 && +v <= 10000)))) { e.push('doutMap must map UI numbers 1..18 to DO numbers'); }
  if (!(+s.minPulseMs >= 0)) { e.push('minPulseMs must be >= 0'); }
  if (!['AUTO', 'T1', 'T2'].includes(s.mode)) { e.push('mode must be AUTO, T1 or T2'); }
  if (!(+s.cycleTimeS > 0)) { e.push('cycleTimeS must be > 0'); }
  if (!(+s.rejectRate >= 0 && +s.rejectRate <= 1)) { e.push('rejectRate must be 0..1'); }
  if (!Array.isArray(s.snpxAsg)) { e.push('snpxAsg must be an array'); }
  else {
    s.snpxAsg.forEach((a, i) => {
      if (!(Number.isInteger(+a.address) && +a.address >= 1 && +a.address <= 16384)) { e.push(`snpxAsg[${i}].address must be 1..16384 (document address)`); }
      if (!(Number.isInteger(+a.size) && +a.size >= 1 && +a.address + +a.size - 1 <= 16384)) { e.push(`snpxAsg[${i}].size must keep the entry inside 1..16384`); }
      if (!a.varName) { e.push(`snpxAsg[${i}].varName is required`); } else { parseVarName(a.varName); }
    });
    const sorted = [...s.snpxAsg].sort((x, y) => x.address - y.address);
    for (let i = 1; i < sorted.length; i++) { if (+sorted[i].address < +sorted[i - 1].address + +sorted[i - 1].size) { e.push(`snpxAsg entries at ${sorted[i - 1].address} and ${sorted[i].address} overlap`); } }
  }
  return e;
}

export async function main(overrides = {}) {
  const ctx = await startSim({
    app: { id: 'modbus-fanuc-robot', title: 'FANUC robot (Modbus TCP) simulator', protocol: 'Modbus TCP', version: pkg.version },
    appDir: new URL('..', import.meta.url),
    defaultPreset: 'fanuc-r30ib-plus',
    validateAddress,
    validateSettings,
    modelFactory: (cfg, rng, sim) => new RobotModel(sim, rng),
    meta,
    ...overrides
  });
  const server = await startServer(ctx.sim, { port: overrides.protocolPort ?? PROTOCOL_PORT, host: overrides.protocolHost });
  return { ...ctx, server };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error(e); process.exit(1); });
}
