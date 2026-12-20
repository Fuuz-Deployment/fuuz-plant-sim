/*
 * Siemens S7 simulator: a CPU 1516-3 PN/DP, 1215C or 315-2 PN/DP persona on S7comm (ISO-on-TCP 102).
 * See ../README.md and ../PROTOCOL.md.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startSim } from '@fuuz-sims/sdk';
import { startServer } from './server/index.mjs';
import { LineModel } from './line.mjs';
import { S7_TYPES, extentOf } from './s7/types.mjs';
import { AREA_OF } from './s7/memory.mjs';
import { startOpcua, opcuaEnabled } from './opcua/index.mjs';
import { RejectLog } from './s7/rejects.mjs';

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const PROTOCOL_PORT = +(process.env.PROTOCOL_PORT || 102);
const ADVERTISE = process.env.ADVERTISE_HOST || 'localhost';
const ADVERTISE_PORT = process.env.ADVERTISE_PORT || PROTOCOL_PORT;
/* built-in OPC UA server (1500 / 1200): OPCUA_PORT, OPCUA_ADVERTISE_PORT (the port clients see, default OPCUA_PORT), OPCUA_ALT_HOSTS, OPCUA_ADVERTISED_ENDPOINTS */
const OPCUA_PORT = +(process.env.OPCUA_PORT || 4840);
const OPCUA_ADVERTISE_PORT = process.env.OPCUA_ADVERTISE_PORT || OPCUA_PORT;
const list = v => String(v || '').split(',').map(x => x.trim()).filter(Boolean);

export const SETTINGS_DEFAULTS = {
  family: '1500', putGet: true, putGetWriteError: '8104', allowedSlots: [0, 1], wrongSlot: 'dr',
  maxPdu: 960, amq: 8, maxConnections: 32, optimizedDbError: 5, szlRefuse: [], areas: { M: 1024, I: 1024, Q: 1024, T: 256, C: 256 }, dbs: []
};

const AREAS = ['DB', 'M', 'I', 'Q', 'PE', 'PA', 'T', 'C', 'SIM'];

export const meta = {
  addressFields: [
    { key: 'area', label: 'Area', type: 'select', options: AREAS.map(a => ({ value: a, label: { DB: 'DB (data block)', M: 'M (bit memory)', I: 'I (inputs)', Q: 'Q (outputs)', PE: 'PE (peripheral inputs)', PA: 'PA (peripheral outputs)', T: 'T (timers, S7-300)', C: 'C (counters, S7-300)', SIM: 'Simulator only (not on the wire)' }[a] })) },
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
  endpoints: () => [{ label: 'S7comm (ISO-on-TCP)', url: `${ADVERTISE}:${ADVERTISE_PORT}  rack 0, slot ${''}` }],
  notes: 'Classic S7comm with absolute addresses (DB1.DBD4, M0.0, IW64). PUT/GET must be on and DBs non-optimized, as on a real S7-1200/1500. DB layout and properties (optimized, write-protected) and accepted slots are in Protocol settings → JSON. S7comm-Plus (symbolic, TIA Portal) is not simulated. 1500 / 1200: the CPU OPC UA server on 4840 (security None, anonymous), node ids ns=3;s="Line"."Speed" under Objects > <device> > DataBlocksGlobal.'
};

/*
 * ctx (optional): { tags: () => [tags], family: () => '1500' }. Overlap and family checks need the running
 * sim; the core only passes the tag, so main() binds a per-instance ctx.
 */
export function validateAddress(tag, ctx = {}) {
  const a = tag.address || {};
  const e = [];
  if (!AREAS.includes(a.area)) { return ['area must be one of ' + AREAS.join(', ')]; }
  if (a.area === 'SIM') { return e; }
  const t = S7_TYPES[a.type];
  if (!t) { return ['type must be one of ' + Object.keys(S7_TYPES).join(', ')]; }
  if (!t.core.includes(tag.dataType)) { e.push(`S7 type ${a.type} needs core dataType ${t.core.slice(0, 4).join(' / ')}…, not ${tag.dataType}`); }
  if (a.area === 'DB' && !(Number.isInteger(+a.db) && +a.db >= 1 && +a.db <= 65535)) { e.push('db must be 1..65535'); }
  if (!(Number.isInteger(+a.offset) && +a.offset >= 0)) { e.push('offset must be an integer >= 0'); }
  if (a.type === 'BOOL' && !(Number.isInteger(+(a.bit ?? 0)) && +(a.bit ?? 0) >= 0 && +(a.bit ?? 0) <= 7)) { e.push('bit must be 0..7'); }
  if (a.type !== 'BOOL' && a.bit !== undefined && a.bit !== null && a.bit !== '') { e.push('bit is only for BOOL'); }
  if ((a.type === 'STRING' || a.type === 'WSTRING') && !(+a.length >= 1 && +a.length <= 254)) { e.push('length must be 1..254'); }
  if ((a.area === 'T') !== (a.type === 'TIMER')) { e.push('area T needs type TIMER (and TIMER needs area T)'); }
  if ((a.area === 'C') !== (a.type === 'COUNTER')) { e.push('area C needs type COUNTER (and COUNTER needs area C)'); }
  if (e.length) { return e; }
  const fam = ctx.family?.();
  if (t.only && fam && !t.only.includes(fam)) { e.push(`${a.type} is not available on an S7-${fam}`); }
  const mine = extentOf(tag);
  for (const o of ctx.tags?.() || []) {
    if (o.id === tag.id) { continue; }
    const clash = overlaps(tag, mine, o);
    if (clash) { e.push(`overlaps ${o.id} (${clash})`); break; }
  }
  return e;
}

function overlaps(tag, mine, o) {
  const a = tag.address, b = o.address || {};
  if (!AREA_OF[b.area] || AREA_OF[a.area] !== AREA_OF[b.area] || (AREA_OF[a.area] === 'DB' && +a.db !== +b.db)) { return null; }
  const theirs = extentOf(o);
  if (a.type === 'BOOL' && b.type === 'BOOL') { return mine.bitStart < theirs.bitEnd && theirs.bitStart < mine.bitEnd ? 'same bits' : null; }
  return mine.start < theirs.end && theirs.start < mine.end ? `bytes ${Math.max(mine.start, theirs.start)}..${Math.min(mine.end, theirs.end) - 1}` : null;
}

export function validateSettings(raw, cfg) {
  const s = { ...SETTINGS_DEFAULTS, ...raw };
  const e = [];
  if (!['1500', '1200', '300'].includes(String(s.family))) { e.push('family must be 1500, 1200 or 300'); }
  if (s.opcua !== undefined && s.opcua !== null && typeof s.opcua !== 'boolean') { e.push('opcua must be true or false'); }
  if (s.writeRangeCheck !== undefined && s.writeRangeCheck !== null && typeof s.writeRangeCheck !== 'boolean') { e.push('writeRangeCheck must be true or false'); }
  if (!['8104', '8304'].includes(String(s.putGetWriteError))) { e.push('putGetWriteError must be 8104 or 8304'); }
  if (!['dr', 'close', 'accept'].includes(s.wrongSlot)) { e.push('wrongSlot must be dr, close or accept'); }
  if (!(Array.isArray(s.allowedSlots) && s.allowedSlots.every(x => Number.isInteger(+x) && +x >= 0 && +x <= 31))) { e.push('allowedSlots must be a list of slot numbers 0..31'); }
  if (!(+s.maxPdu >= 240 && +s.maxPdu <= 960)) { e.push('maxPdu must be 240..960'); }
  if (!(Number.isInteger(+s.amq) && +s.amq >= 1 && +s.amq <= 16)) { e.push('amq must be 1..16'); }
  if (!(Number.isInteger(+s.maxConnections) && +s.maxConnections >= 1 && +s.maxConnections <= 256)) { e.push('maxConnections must be 1..256'); }
  if (![5, 10].includes(+s.optimizedDbError)) { e.push('optimizedDbError must be 5 or 10'); }
  if (!Array.isArray(s.dbs)) { e.push('dbs must be a list'); } else {
    const seen = new Set();
    for (const d of s.dbs) {
      if (!(Number.isInteger(+d.number) && +d.number >= 1)) { e.push('dbs: number must be >= 1'); }
      if (seen.has(+d.number)) { e.push('dbs: DB' + d.number + ' listed twice'); }
      seen.add(+d.number);
      if (d.size !== undefined && !(+d.size >= 2 && +d.size <= 65536)) { e.push(`dbs: DB${d.number} size must be 2..65536`); }
    }
  }
  /* whole-table overlap check (validateAddress catches single edits; this catches imports) */
  if (cfg?.tags) {
    const wire = cfg.tags.filter(t => AREA_OF[t.address?.area] && S7_TYPES[t.address?.type]);
    for (let i = 0; i < wire.length && e.length < 5; i++) {
      for (let j = i + 1; j < wire.length; j++) {
        const c = overlaps(wire[i], extentOf(wire[i]), wire[j]);
        if (c) { e.push(`tags ${wire[i].id} and ${wire[j].id} overlap (${c})`); break; }
      }
    }
  }
  return e;
}

export async function main(overrides = {}) {
  /* the environment of this PLC: process.env, or the launcher's per-instance env (src/launch.mjs) */
  const env = overrides.env || process.env;
  const protocolPort = +(env.PROTOCOL_PORT || PROTOCOL_PORT);
  const advertise = env.ADVERTISE_HOST || ADVERTISE;
  const advertisePort = env.ADVERTISE_PORT || env.PROTOCOL_PORT || ADVERTISE_PORT;
  const opcuaAdvertisePort = env.OPCUA_ADVERTISE_PORT || env.OPCUA_PORT || OPCUA_ADVERTISE_PORT;
  let simRef = null;
  let server = null, opcua = null;
  const rejects = new RejectLog();
  const vctx = { tags: () => (simRef ? simRef.tags() : []), family: () => (simRef ? String(simRef.cfg.settings.family || '1500') : null) };
  const ctx = await startSim({
    app: { id: 's7-siemens', title: 'Siemens S7 simulator', protocol: 'S7comm', version: pkg.version },
    appDir: new URL('..', import.meta.url),
    defaultPreset: 'siemens-1516-3pn',
    validateAddress: tag => validateAddress(tag, vctx),
    validateSettings,
    meta: {
      ...meta,
      endpoints: sim => [
        { label: 'S7comm (ISO-on-TCP)', url: `${advertise}:${advertisePort}  rack 0, slot ${(sim.cfg.settings.allowedSlots || [1]).join(' or ')}` },
        ...(opcuaEnabled(sim.cfg.settings) ? [{ label: 'OPC UA (CPU server, ns=3)', url: `opc.tcp://${advertise}:${opcuaAdvertisePort}` }] : [])
      ]
    },
    /* GET /api/s7/status: refused writes per address, malformed / oversize request counts, per-connection queues */
    routes: route => {
      route('GET', '/api/s7/status', () => ({ ...(server ? server.status() : { rejectedWrites: rejects.status() }), opcua: { running: !!opcua?.running, endpoint: opcua?.endpointUrl || null } }));
    },
    ...overrides
  });
  simRef = ctx.sim;
  const line = new LineModel(ctx.sim);
  server = await startServer(ctx.sim, { port: overrides.protocolPort ?? protocolPort, host: overrides.protocolHost, rejects });
  opcua = await startOpcua(ctx.sim, server.memory, {
    rejects,
    port: overrides.opcuaPort ?? +(env.OPCUA_PORT || OPCUA_PORT), host: overrides.protocolHost, version: pkg.version,
    altHosts: [...new Set([os.hostname(), 'localhost', '127.0.0.1', 'host.docker.internal', ...list(env.OPCUA_ALT_HOSTS)])],
    advertised: [...new Set(list(env.OPCUA_ADVERTISED_ENDPOINTS))],
    pkiDir: env.PKI_DIR || path.join(path.dirname(ctx.store.file), 'pki')
  });
  const shutdown = async () => { await opcua.close(); await ctx.shutdown(); };
  return { ...ctx, server, line, opcua, shutdown };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error(e); process.exit(1); });
}
