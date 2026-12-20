/*
 * Siemens S7 simulator: a CPU 1516-3 PN/DP, 1215C or 315-2 PN/DP persona on S7comm (ISO-on-TCP 102).
 * See ../README.md and ../PROTOCOL.md.
 *
 * Environment (besides the core's UI_PORT, PRESET, STATE_FILE, DEVICE_NAME, SEED, TIME_FACTOR):
 *   PROTOCOL_PORT  S7comm port (default 102)          ADVERTISE_HOST / ADVERTISE_PORT  the Device page endpoint
 *   built-in OPC UA server (1500 / 1200): OPCUA_PORT (default 4840), OPCUA_ADVERTISE_PORT (the port clients see,
 *   default OPCUA_PORT), OPCUA_ALT_HOSTS, OPCUA_ADVERTISED_ENDPOINTS, PKI_DIR
 * main(overrides) takes overrides.env instead of process.env; src/launch.ts runs several PLCs in one process.
 * The env, settings and tag addresses are decoded by Effect Schemas (src/schemas.ts).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startSim } from '@fuuz-sims/sdk';
import type { ApiMeta, Endpoint, EnvInput, SimConfig, SimContext, Simulator, StartSimOptions, Tag } from '@fuuz-sims/sdk';
import { startServer } from './server/index.ts';
import type { S7Server } from './server/index.ts';
import { LineModel } from './line.ts';
import { S7_TYPES, extentOf, s7Type } from './s7/types.ts';
import type { Extent, S7Tag } from './s7/types.ts';
import { areaOf } from './s7/memory.ts';
import { startOpcua, opcuaEnabled } from './opcua/index.ts';
import type { S7OpcuaServer } from './opcua/index.ts';
import { RejectLog } from './s7/rejects.ts';
import { AREAS, SETTINGS_DEFAULTS, addressErrors, decodeEnv, settingsErrors } from './schemas.ts';
import type { S7Env } from './schemas.ts';

export { SETTINGS_DEFAULTS };

const pkg: { version: string } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const AREA_LABEL: Record<(typeof AREAS)[number], string> = { DB: 'DB (data block)', M: 'M (bit memory)', I: 'I (inputs)', Q: 'Q (outputs)', PE: 'PE (peripheral inputs)', PA: 'PA (peripheral outputs)', T: 'T (timers, S7-300)', C: 'C (counters, S7-300)', SIM: 'Simulator only (not on the wire)' };

/* the Device page endpoints of one PLC's environment */
const endpointsFor = (env: S7Env) => (sim: Simulator): Endpoint[] => {
  const s = sim.cfg.settings as { allowedSlots?: unknown[] };
  return [
    { label: 'S7comm (ISO-on-TCP)', url: `${env.advertiseHost}:${env.advertisePort}  rack 0, slot ${(s.allowedSlots || [1]).join(' or ')}` },
    ...(opcuaEnabled(sim.cfg.settings) ? [{ label: 'OPC UA (CPU server, ns=3)', url: `opc.tcp://${env.advertiseHost}:${env.opcuaAdvertisePort}` }] : [])
  ];
};

export const meta: ApiMeta = {
  addressFields: [
    { key: 'area', label: 'Area', type: 'select', options: AREAS.map(a => ({ value: a, label: AREA_LABEL[a] })) },
    { key: 'db', label: 'DB number', type: 'number', hint: 'Area DB only' },
    { key: 'offset', label: 'Byte offset', type: 'number', hint: 'Timer / counter number for T / C' },
    { key: 'bit', label: 'Bit', type: 'number', hint: 'BOOL only, 0-7' },
    { key: 'type', label: 'S7 type', type: 'select', options: Object.keys(S7_TYPES).filter(t => !['DATE_AND_TIME', 'TIME_OF_DAY'].includes(t)) },
    { key: 'length', label: 'String length', type: 'number', hint: 'STRING[n] / WSTRING[n]' }
  ],
  identityFields: [
    { key: 'orderNumber', label: 'Order number (MLFB)', type: 'text', mono: true, hint: 'SZL 0x0011, e.g. 6ES7 516-3AN02-0AB0' },
    { key: 'firmware', label: 'Firmware', type: 'text', mono: true, hint: 'V2.9.2' },
    { key: 'hwVersion', label: 'Hardware version', type: 'number' },
    { key: 'serial', label: 'Serial number', type: 'text', mono: true, hint: 'SZL 0x001C index 5' },
    { key: 'asName', label: 'Station (AS) name', type: 'text', hint: 'SZL 0x001C index 1; the device name is the module name (index 2)' },
    { key: 'moduleTypeName', label: 'Module type name', type: 'text', hint: 'SZL 0x001C index 7' },
    { key: 'plantId', label: 'Plant designation', type: 'text' },
    { key: 'copyright', label: 'Copyright', type: 'text' },
    { key: 'bootLoader', label: 'Boot loader', type: 'text', mono: true, hint: 'S7-1500 / 300: SZL 0x0011 record 0x0081' },
    { key: 'memoryCard', label: 'Memory card MLFB', type: 'text', mono: true, hint: 'S7-1500: record 0x0080' },
    { key: 'memoryCardSerial', label: 'Memory card serial', type: 'text', mono: true }
  ],
  settingsFields: [
    { key: 'family', label: 'CPU family', type: 'select', options: [{ value: '1500', label: 'S7-1500' }, { value: '1200', label: 'S7-1200' }, { value: '300', label: 'S7-300' }], hint: 'Which services and types the CPU offers' },
    { key: 'opcua', label: 'OPC UA server', type: 'bool', hint: 'Built-in CPU OPC UA server on OPCUA_PORT (4840), node ids ns=3;s="DB"."Tag". Default on for 1500 / 1200, off for 300' },
    { key: 'putGet', label: 'Permit PUT/GET access', type: 'bool', hint: 'Off: every read / write gets header error 0x8104' },
    { key: 'putGetWriteError', label: 'PUT/GET-off write error', type: 'select', options: [{ value: '8104', label: '0x8104 (as reads)' }, { value: '8304', label: '0x8304 (one PLC4X report)' }] },
    { key: 'wrongSlot', label: 'Wrong rack / slot', type: 'select', options: [{ value: 'dr', label: 'COTP disconnect (DR)' }, { value: 'close', label: 'Close the TCP connection' }, { value: 'accept', label: 'Accept any slot (Snap7-like)' }] },
    { key: 'maxPdu', label: 'Max PDU', type: 'number', hint: 'Negotiated = min(request, this): 1500 960, 1200 240 (FW ≤ 3) / 480, 300 240' },
    { key: 'amq', label: 'Max parallel jobs (AmQ)', type: 'number' },
    { key: 'maxConnections', label: 'Max connections', type: 'number' },
    { key: 'writeRangeCheck', label: 'Refuse out-of-range writes', type: 'bool', hint: 'Off (as a real CPU): any value the S7 type holds is taken. On: a client write outside the tag range is refused (S7comm item 0x03, OPC UA BadOutOfRange)' },
    { key: 'optimizedDbError', label: 'Optimized DB item error', type: 'select', options: [{ value: 5, label: '0x05 address out of range' }, { value: 10, label: '0x0A object does not exist' }], hint: 'Unconfirmed on real CPUs' }
  ],
  /* process.env's endpoint, as before (main() puts in the ones of the PLC it starts) */
  endpoints: () => { const e = decodeEnv(process.env); return [{ label: 'S7comm (ISO-on-TCP)', url: `${e.advertiseHost}:${e.advertisePort}  rack 0, slot ${''}` }]; },
  notes: 'Classic S7comm with absolute addresses (DB1.DBD4, M0.0, IW64). PUT/GET must be on and DBs non-optimized, as on a real S7-1200/1500. DB layout and properties (optimized, write-protected) and accepted slots are in Protocol settings → JSON. S7comm-Plus (symbolic, TIA Portal) is not simulated. 1500 / 1200: the CPU OPC UA server on 4840 (security None, anonymous), node ids ns=3;s="Line"."Speed" under Objects > <device> > DataBlocksGlobal.'
};

/* the running PLC, for the checks that need it */
export interface AddressContext { tags?: () => Tag[]; family?: () => string | null }

/*
 * ctx (optional): { tags: () => [tags], family: () => '1500' }. Overlap and family checks need the running
 * sim; the core only passes the tag, so main() binds a per-instance ctx.
 */
export function validateAddress(tag: Tag, ctx: AddressContext = {}): string[] {
  const e = addressErrors(tag);
  if (e.length || (tag.address || {})['area'] === 'SIM') { return e; }
  const me = tag as S7Tag;
  const a = me.address;
  const t = s7Type(a.type)!;
  const fam = ctx.family?.();
  if (t.only && fam && !t.only.includes(fam)) { e.push(`${a.type} is not available on an S7-${fam}`); }
  const mine = extentOf(me);
  for (const o of ctx.tags?.() || []) {
    if (o.id === tag.id) { continue; }
    const clash = overlaps(me, mine, o);
    if (clash) { e.push(`overlaps ${o.id} (${clash})`); break; }
  }
  return e;
}

function overlaps(tag: S7Tag, mine: Extent, o: Tag): string | null {
  const a = tag.address, b = (o.address || {}) as Partial<S7Tag['address']>;
  const ab = areaOf(b.area);
  if (!ab || areaOf(a.area) !== ab || (ab === 'DB' && Number(a.db) !== Number(b.db))) { return null; }
  const theirs = extentOf(o as S7Tag);
  if (a.type === 'BOOL' && b.type === 'BOOL') { return mine.bitStart! < theirs.bitEnd! && theirs.bitStart! < mine.bitEnd! ? 'same bits' : null; }
  return mine.start < theirs.end && theirs.start < mine.end ? `bytes ${Math.max(mine.start, theirs.start)}..${Math.min(mine.end, theirs.end) - 1}` : null;
}

export function validateSettings(raw: unknown, cfg?: Partial<SimConfig> | null): string[] {
  const e = settingsErrors(raw);
  /* whole-table overlap check (validateAddress catches single edits; this catches imports) */
  if (cfg?.tags) {
    const wire = cfg.tags.filter(t => areaOf(t.address?.['area']) && s7Type(t.address?.['type'])) as S7Tag[];
    for (let i = 0; i < wire.length && e.length < 5; i++) {
      for (let j = i + 1; j < wire.length; j++) {
        const c = overlaps(wire[i]!, extentOf(wire[i]!), wire[j]!);
        if (c) { e.push(`tags ${wire[i]!.id} and ${wire[j]!.id} overlap (${c})`); break; }
      }
    }
  }
  return e;
}

export type MainOverrides = Partial<StartSimOptions> & { env?: EnvInput | null | undefined; protocolHost?: string | undefined; protocolPort?: number | undefined; opcuaPort?: number | undefined };
export type MainContext = SimContext & { server: S7Server; line: LineModel; opcua: S7OpcuaServer };

export async function main(overrides: MainOverrides = {}): Promise<MainContext> {
  /* the environment of this PLC: process.env, or the launcher's per-instance env (src/launch.ts) */
  const env = overrides.env || process.env;
  const e = decodeEnv(env);
  let simRef: Simulator | null = null;
  let server: S7Server | null = null, opcua: S7OpcuaServer | null = null;
  const rejects = new RejectLog();
  const vctx: AddressContext = { tags: () => (simRef ? simRef.tags() : []), family: () => (simRef ? String(simRef.cfg.settings['family'] || '1500') : null) };
  const ctx = await startSim({
    app: { id: 's7-siemens', title: 'Siemens S7 simulator', protocol: 'S7comm', version: pkg.version },
    appDir: new URL('..', import.meta.url),
    defaultPreset: 'siemens-1516-3pn',
    validateAddress: tag => validateAddress(tag, vctx),
    validateSettings,
    meta: { ...meta, endpoints: endpointsFor(e) },
    /* GET /api/s7/status: refused writes per address, malformed / oversize request counts, per-connection queues */
    routes: route => {
      route('GET', '/api/s7/status', () => ({ ...(server ? server.status() : { rejectedWrites: rejects.status() }), opcua: { running: !!opcua?.running, endpoint: opcua?.endpointUrl || null } }));
    },
    ...overrides
  });
  simRef = ctx.sim;
  const line = new LineModel(ctx.sim);
  const s7 = await startServer(ctx.sim, { port: overrides.protocolPort ?? e.protocolPort, host: overrides.protocolHost, rejects });
  server = s7;
  const ua = await startOpcua(ctx.sim, s7.memory, {
    rejects,
    port: overrides.opcuaPort ?? e.opcuaPort, host: overrides.protocolHost, version: pkg.version,
    altHosts: [...new Set([os.hostname(), 'localhost', '127.0.0.1', 'host.docker.internal', ...e.altHosts])],
    advertised: e.advertised,
    pkiDir: e.pkiDir || path.join(path.dirname(ctx.store.file), 'pki')
  });
  opcua = ua;
  const shutdown = async (): Promise<void> => { await ua.close(); await ctx.shutdown(); };
  return { ...ctx, server: s7, line, opcua: ua, shutdown };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err: unknown) => { console.error(err); process.exit(1); });
}
