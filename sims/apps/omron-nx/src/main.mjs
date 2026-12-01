/*
 * Omron controller simulator: NX102 / NJ501 (Sysmac, built-in OPC UA server + a Modbus TCP server
 * program), NX1P2 and CP2E (Modbus TCP server program / function block only) personas running a
 * flow-wrapper cell. See ../README.md and ../PROTOCOL.md.
 *
 * Environment (plus the core's: PRESET, STATE_FILE, UI_PORT, DEVICE_NAME, SEED, TIME_FACTOR):
 *   MODBUS_PORT (502)                       ADVERTISE_HOST / ADVERTISE_MODBUS_PORT  shown on the Device page
 *   OPCUA_PORT (4840)  OPCUA_ADVERTISE_PORT  OPCUA_ALT_HOSTS  OPCUA_ADVERTISED_ENDPOINTS   PKI_DIR
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startSim } from '@plant-sim/sim-core';
import { OMRON_TYPES, defaultOmronType, parseAt } from './omron/types.mjs';
import { spanOf, AREA_DEFAULTS } from './omron/memory.mjs';
import { startModbus, modbusEnabled } from './modbus/server.mjs';
import { startOpcua, opcuaEnabled, POLICIES, ROLES } from './opcua/index.mjs';
import { FlowWrapper } from './flowwrap.mjs';

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const list = v => String(v || '').split(',').map(x => x.trim()).filter(Boolean);

export const FAMILIES = ['NX102', 'NJ501', 'NX1P2', 'CP2E'];

export const SETTINGS_DEFAULTS = {
  family: 'NX102',
  opcua: true, modbus: true,
  /* OPC UA (W588 §3-2-6, unit 1.64+ defaults) */
  securityPolicies: ['Basic256Sha256', 'Aes128Sha256RsaOaep', 'Aes256Sha256RsaPss'],
  securityModes: ['Sign', 'SignAndEncrypt'],
  anonymous: false, anonymousRole: 'Observer', users: [], clientCertificates: 'auto', expandArrays: true,
  maxSessions: 5, maxSubscriptions: 100, maxMonitoredItems: 2000,
  /* Modbus TCP server program */
  dmWords: AREA_DEFAULTS.dmWords, wrWords: AREA_DEFAULTS.wrWords,
  maxConnections: 4, unitIdPolicy: 'any', unitId: 1, inputTables: 'none', whenStopped: 'silent'
};

export const meta = {
  addressFields: [
    { key: 'var', label: 'Global variable', type: 'text', mono: true, placeholder: 'FW_PackRate', hint: 'Published to OPC UA as ns=4;s=<name> under GlobalVars' },
    { key: 'type', label: 'Omron data type', type: 'select', options: ['', ...Object.keys(OMRON_TYPES)], hint: 'Empty = from the data type (REAL for float32 …)' },
    { key: 'at', label: 'AT address', type: 'text', mono: true, placeholder: 'D100 / W0.03', hint: 'Memory used for CJ-series Units: D n = holding register n, W w.b = coil 16·w+b. Empty = not on Modbus' },
    { key: 'publish', label: 'Network Publish', type: 'select', options: [{ value: '', label: 'Publish (Input / Output / Publish Only)' }, { value: 'false', label: 'Do not publish' }] },
    { key: 'constant', label: 'Constant', type: 'select', options: [{ value: '', label: 'Off (OPC UA read / write)' }, { value: 'true', label: 'On (OPC UA read only)' }] }
  ],
  identityFields: [
    { key: 'model', label: 'CPU Unit model', type: 'text', mono: true, hint: 'NX102-9000, NJ501-1500, NX1P2-9024DT, CP2E-N30DT-D' },
    { key: 'unitVersion', label: 'Unit version', type: 'text', mono: true, hint: 'e.g. 1.68' },
    { key: 'serial', label: 'Lot / serial number', type: 'text', mono: true },
    { key: 'ip', label: 'Built-in port 1 IP (display)', type: 'text', mono: true },
    { key: 'project', label: 'Project', type: 'text' }
  ],
  settingsFields: [
    { key: 'family', label: 'CPU family', type: 'select', options: FAMILIES.map(f => ({ value: f, label: f })) },
    { key: 'opcua', label: 'OPC UA server', type: 'bool', hint: 'NJ501 1.17+ / NX102 1.30+ only (W588 §1-2-1); NX1P2 and CP2E have none' },
    { key: 'anonymous', label: 'Anonymous login', type: 'bool', hint: 'Prohibit by default from unit 1.43' },
    { key: 'anonymousRole', label: 'Anonymous acts as', type: 'select', options: [{ value: 'Observer', label: 'Observer (read only, unit 1.62+)' }, { value: 'Administrator', label: 'Administrator (older units)' }] },
    { key: 'clientCertificates', label: 'Client certificates', type: 'select', options: [{ value: 'auto', label: 'Trust any (simulator default)' }, { value: 'trusted', label: 'Trusted list only (real CPU)' }] },
    { key: 'expandArrays', label: 'Expand nodes for array elements', type: 'bool' },
    { key: 'maxSessions', label: 'Max OPC UA sessions', type: 'number', hint: '5 on NJ501 / NX102' },
    { key: 'modbus', label: 'Modbus TCP server program', type: 'bool' },
    { key: 'maxConnections', label: 'Modbus server instances', type: 'number', hint: 'Connections beyond are refused' },
    { key: 'unitIdPolicy', label: 'Unit id', type: 'select', options: [{ value: 'any', label: 'Answer any unit id' }, { value: 'strict', label: 'Only the unit id below' }] },
    { key: 'unitId', label: 'Unit id', type: 'number' },
    { key: 'inputTables', label: 'FC02 / FC04', type: 'select', options: [{ value: 'none', label: 'Not served (exception 01)' }, { value: 'mirror', label: 'Mirror W bits / D words' }] },
    { key: 'whenStopped', label: 'Modbus in PROGRAM mode / major fault', type: 'select', options: [{ value: 'silent', label: 'No reply (program not executing)' }, { value: 'serve', label: 'Answer anyway' }] },
    { key: 'dmWords', label: 'DM Area words', type: 'number' },
    { key: 'wrWords', label: 'Work Area words', type: 'number' }
  ],
  notes: 'Omron controller with a flow-wrapper program. OPC UA (NJ/NX): opc.tcp://<ip>:4840/, global variables as ns=4;s=<Name> under Objects > DeviceSet > Configuration > Resources > <Controller> > GlobalVars; user name login (anonymous prohibited by default), Basic256Sha256 / Aes policies. Modbus TCP: holding register n = Dn, coil n = W(n/16).(n%16), 32-bit values lower word first, any unit id. PROGRAM mode and major faults stop the program: OPC UA keeps answering (DeviceStatus), Modbus stops replying.'
};

export function validateAddress(tag, ctx = {}) {
  const a = tag.address || {};
  const e = [];
  const type = a.type || defaultOmronType(tag.dataType);
  if (!OMRON_TYPES[type]) { return ['type must be one of ' + Object.keys(OMRON_TYPES).join(', ')]; }
  if (!OMRON_TYPES[type].core.includes(tag.dataType)) { e.push(`Omron type ${type} needs dataType ${OMRON_TYPES[type].core.join(' / ')}, not ${tag.dataType}`); }
  if (a.var !== undefined && a.var !== '' && !/^[A-Za-z_][A-Za-z0-9_]{0,126}$/.test(String(a.var))) { e.push('var must be a variable name: letters, digits, _ (not starting with a digit)'); }
  if (a.at !== undefined && a.at !== '') {
    const p = parseAt(a.at);
    if (!p) { return [...e, 'at must be D<word>, D<word>.<bit> or W<word>.<bit> (e.g. D100, W0.03)']; }
    if (type === 'STRING') { e.push('STRING variables have no AT address here (not on Modbus)'); }
    if (p.bit !== null && type !== 'BOOL') { e.push('a bit address (.bb) is for BOOL only'); }
    if (type === 'BOOL' && p.bit === null) { e.push('BOOL needs a bit address, e.g. W0.03'); }
    const s = ctx.settings || {};
    const size = { D: +s.dmWords || AREA_DEFAULTS.dmWords, W: +s.wrWords || AREA_DEFAULTS.wrWords };
    const sp = spanOf(tag);
    if (sp && sp.to >= size[sp.area]) { e.push(`${a.at} .. ${sp.area}${sp.to} is beyond ${sp.area}${size[sp.area] - 1}`); }
    if (sp && !e.length) {
      for (const o of ctx.tags || []) {
        const os = spanOf(o);
        if (!os || os.area !== sp.area) { continue; }
        if (sp.type === 'BOOL' && os.type === 'BOOL') { if (sp.bitFrom <= os.bitTo && os.bitFrom <= sp.bitTo) { e.push(`overlaps ${o.id} (same bits)`); break; } continue; }
        if (sp.type === 'BOOL' || os.type === 'BOOL') { continue; }   /* a BOOL may sit on a bit of a word variable */
        if (sp.from <= os.to && os.from <= sp.to) { e.push(`overlaps ${o.id} (${sp.area}${Math.max(sp.from, os.from)})`); break; }
      }
    }
  }
  if (a.publish !== undefined && !['', true, false, 'true', 'false'].includes(a.publish)) { e.push('publish must be true or false'); }
  if (a.constant !== undefined && !['', true, false, 'true', 'false'].includes(a.constant)) { e.push('constant must be true or false'); }
  return e;
}

export function validateSettings(raw) {
  const s = { ...SETTINGS_DEFAULTS, ...raw };
  const e = [];
  if (!FAMILIES.includes(s.family)) { e.push('family must be one of ' + FAMILIES.join(', ')); }
  if (opcuaEnabled(s) && ['NX1P2', 'CP2E'].includes(s.family)) { e.push(`an ${s.family} has no OPC UA server (W588 §1-2-1)`); }
  for (const k of ['opcua', 'modbus', 'anonymous', 'expandArrays']) { if (typeof s[k] !== 'boolean') { e.push(k + ' must be true or false'); } }
  if (!Array.isArray(s.securityPolicies) || !s.securityPolicies.every(p => POLICIES[p])) { e.push('securityPolicies: any of ' + Object.keys(POLICIES).join(', ')); }
  if (!Array.isArray(s.securityModes) || !s.securityModes.every(m => ['Sign', 'SignAndEncrypt'].includes(m))) { e.push('securityModes: Sign and / or SignAndEncrypt'); }
  if (opcuaEnabled(s) && !(s.securityPolicies || []).includes('None') && !(s.securityModes || []).length) { e.push('enable None or at least one of Sign / SignAndEncrypt'); }
  if (!['Observer', 'Administrator'].includes(s.anonymousRole)) { e.push('anonymousRole must be Observer or Administrator'); }
  if (!['auto', 'trusted'].includes(s.clientCertificates)) { e.push('clientCertificates must be auto or trusted'); }
  if (!Array.isArray(s.users) || s.users.length > 20) { e.push('users: a list of up to 20 (W588 p.3-27)'); } else {
    for (const u of s.users) {
      if (!/^[0-9A-Za-z]{4,32}$/.test(String(u?.name || ''))) { e.push(`user "${u?.name}": 4-32 characters 0-9 a-z A-Z`); }
      if (['Administrator', 'Designer', 'Maintainer', 'Operator', 'Observer', 'Anonymous'].includes(u?.name)) { e.push(`user name ${u.name} is reserved`); }
      if (!/^[\x21-\x7E]{8,32}$/.test(String(u?.password || ''))) { e.push(`user "${u?.name}": password 8-32 characters`); }
      if (!ROLES[u?.role]) { e.push(`user "${u?.name}": role must be one of ${Object.keys(ROLES).join(', ')}`); }
    }
  }
  for (const [k, lo, hi] of [['maxSessions', 1, 50], ['maxSubscriptions', 1, 1000], ['maxMonitoredItems', 1, 100000], ['maxConnections', 1, 16], ['dmWords', 1, 32768], ['wrWords', 1, 512], ['unitId', 0, 255]]) {
    if (!(Number.isInteger(+s[k]) && +s[k] >= lo && +s[k] <= hi)) { e.push(`${k} must be ${lo}..${hi}`); }
  }
  if (!['any', 'strict'].includes(s.unitIdPolicy)) { e.push('unitIdPolicy must be any or strict'); }
  if (s.serverFb != null && !['CP2E003', 'program'].includes(s.serverFb)) { e.push('serverFb must be CP2E003 or program'); }
  if (!['none', 'mirror'].includes(s.inputTables)) { e.push('inputTables must be none or mirror'); }
  if (!['silent', 'serve'].includes(s.whenStopped)) { e.push('whenStopped must be silent or serve'); }
  return e;
}

export async function main(overrides = {}) {
  const env = overrides.env || process.env;
  const MODBUS_PORT = +(env.MODBUS_PORT || 502);
  const OPCUA_PORT = +(env.OPCUA_PORT || 4840);
  const ADVERTISE = env.ADVERTISE_HOST || 'localhost';
  let simRef = null;
  const settings = () => ({ ...SETTINGS_DEFAULTS, ...(simRef?.cfg.settings || {}) });
  const ctx = await startSim({
    app: { id: 'omron-nx', title: 'Omron NJ/NX / CP2E simulator', protocol: 'OPC UA + Modbus TCP', version: pkg.version },
    appDir: new URL('..', import.meta.url),
    defaultPreset: 'omron-nx102-9000',
    validateAddress,
    validateSettings,
    meta: {
      ...meta,
      endpoints: sim => {
        const s = { ...SETTINGS_DEFAULTS, ...sim.cfg.settings };
        return [
          ...(opcuaEnabled(s) ? [{ label: `OPC UA (${s.securityPolicies.join(', ')}; ${s.anonymous ? 'anonymous or user' : 'user name'})`, url: `opc.tcp://${ADVERTISE}:${env.OPCUA_ADVERTISE_PORT || OPCUA_PORT}/` }] : []),
          ...(modbusEnabled(s) ? [{ label: 'Modbus TCP (holding = D, coils = W bits)', url: `${ADVERTISE}:${env.ADVERTISE_MODBUS_PORT || MODBUS_PORT}  (any unit id)` }] : [])
        ];
      }
    },
    ...overrides
  });
  simRef = ctx.sim;
  /* Sysmac Studio "Anonymous login: Permit" (W588 §3-2-6), set by the deployment: OPCUA_ANONYMOUS=true|false.
     The role stays what the unit version gives (Observer from NJ501 1.62 / NX102 1.63, §5-1-3) unless OPCUA_ANONYMOUS_ROLE says otherwise. */
  if (opcuaEnabled(ctx.sim.cfg.settings) && /^(true|false)$/.test(env.OPCUA_ANONYMOUS || '')) {
    ctx.sim.setSettings({ anonymous: env.OPCUA_ANONYMOUS === 'true', ...(env.OPCUA_ANONYMOUS_ROLE ? { anonymousRole: env.OPCUA_ANONYMOUS_ROLE } : {}) });
  }
  const program = new FlowWrapper(ctx.sim);
  const modbus = await startModbus(ctx.sim, settings, { port: overrides.modbusPort ?? MODBUS_PORT, host: overrides.protocolHost });
  const opcua = await startOpcua(ctx.sim, {
    port: overrides.opcuaPort ?? OPCUA_PORT, host: overrides.protocolHost, version: pkg.version, settings,
    controller: () => program.status(),
    altHosts: [...new Set([os.hostname(), 'localhost', '127.0.0.1', 'host.docker.internal', ...list(env.OPCUA_ALT_HOSTS)])],
    advertised: [...new Set(list(env.OPCUA_ADVERTISED_ENDPOINTS))],
    pkiDir: env.PKI_DIR || path.join(path.dirname(ctx.store.file), 'pki')
  });
  const shutdown = async () => { program.close(); await opcua.close(); await modbus.close(); await ctx.shutdown(); };
  return { ...ctx, program, modbus, opcua, server: modbus, shutdown };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error(e); process.exit(1); });
}
