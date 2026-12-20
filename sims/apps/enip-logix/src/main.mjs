/*
 * Allen-Bradley ControlLogix 5580 / CompactLogix 5380 over EtherNet/IP (CIP, Logix tag services).
 * See ../README.md and ../PROTOCOL.md.
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { startSim } from '@fuuz-sims/sdk';
import { startServer } from './server/index.mjs';
import { SETTINGS_DEFAULTS } from './controller.mjs';
import { LineModel, ROLES } from './line.mjs';
import { parseTagPath, buildImage, ACCESS_NAMES } from './logix/image.mjs';
import { ATOMIC } from './logix/types.mjs';

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
/* the Device page endpoints, from one controller's environment (src/launch.mjs runs several in one process) */
const endpointsFor = env => sim => {
  const host = env.ADVERTISE_HOST || 'localhost', port = +(env.ADVERTISE_PORT || env.PROTOCOL_PORT || 44818);
  const slot = (sim.cfg.settings && sim.cfg.settings.slot) ?? 0;
  return [
    { label: 'EtherNet/IP', url: `${host}:${port}` },
    { label: 'Route', url: `1,${slot}  (pycomm3 "${host}/${slot}", Optix "${host}\\Backplane\\${slot}")` }
  ];
};
const CONTROLS = ['slot', 'maxConnections', 'download'];
const TYPES = [...Object.keys(ATOMIC).filter(t => t !== 'DWORD'), 'STRING'];

export const meta = {
  addressFields: [
    { key: 'tagPath', label: 'Logix tag', type: 'text', placeholder: 'Line.Speed · Motor[3].Amps · AI_Eng[2] · HMI_Cmd.3 · Program:MainProgram.Count', hint: 'Structures and their arrays are declared in Protocol settings → tags / udts' },
    { key: 'type', label: 'Logix type', type: 'select', options: ['', ...TYPES], hint: 'For a base tag this tag creates; default from the data type' },
    { key: 'access', label: 'External access', type: 'select', options: ['', ...ACCESS_NAMES], hint: 'For a base tag this tag creates; default from Client access' },
    { key: 'role', label: 'Line role', type: 'select', options: ['', ...ROLES], hint: 'Momentary HMI commands and alarm words the line logic drives' },
    { key: 'internal', label: 'Simulator control (not in the controller)', type: 'select', options: [{ value: '', label: 'No' }, { value: 'true', label: 'Yes' }] },
    { key: 'control', label: 'Control', type: 'select', options: ['', ...CONTROLS], hint: 'With "Simulator control"' }
  ],
  identityFields: [
    { key: 'productName', label: 'Product name (catalog/series)', type: 'text', mono: true, hint: 'e.g. 1756-L83E/B, 5069-L330ER/A' },
    { key: 'productCode', label: 'Product code', type: 'number', hint: 'L81E-L85E 164-168; L306ER 196, L310ER 216, L320ER 217, L330ER 218, L340ER 219' },
    { key: 'revision', label: 'Firmware revision', type: 'text', mono: true, hint: 'major.minor, e.g. 33.11 (≥ 21 makes clients use instance ids)' },
    { key: 'serial', label: 'Serial number (hex)', type: 'text', mono: true },
    { key: 'vendorId', label: 'Vendor id', type: 'number', hint: '1 = Rockwell Automation / Allen-Bradley' },
    { key: 'deviceType', label: 'Device type', type: 'number', hint: '14 = Programmable Logic Controller' }
  ],
  settingsFields: [
    { key: 'slot', label: 'Controller slot', type: 'number', hint: 'Clients route 1,<slot> (pycomm3 ip/<slot>, Optix IP\\Backplane\\<slot>)' },
    { key: 'chassisSize', label: 'Chassis slots', type: 'number', hint: 'A route past it gets 0x01/0x0312; an empty slot 0x01/0x0204' },
    { key: 'emptySlotDelayMs', label: 'Empty-slot timeout cap (ms)', type: 'number' },
    { key: 'keyswitch', label: 'Keyswitch', type: 'select', options: ['remote', 'run', 'prog'] },
    { key: 'notRunningMode', label: '"Not running" looks like', type: 'select', options: [{ value: 'program', label: 'Remote Program (mode 7)' }, { value: 'faulted', label: 'Major fault (mode 5, bit 10)' }] },
    { key: 'minorFault', label: 'Minor fault bit (status bit 8)', type: 'bool' },
    { key: 'maxConnections', label: 'CIP connection limit', type: 'number' },
    { key: 'connLimitCode', label: 'Code at the limit', type: 'select', options: [{ value: 275, label: '0x0113 out of connections' }, { value: 282, label: '0x011A application out of connections' }] },
    { key: 'maxSessions', label: 'TCP connection limit', type: 'number' },
    { key: 'maxConnectionSize', label: 'Max Large Forward Open size', type: 'number', hint: 'Bigger requests get 0x01/0x0109 + this size' },
    { key: 'largeForwardOpen', label: 'Large Forward Open (v20+)', type: 'bool' },
    { key: 'protocolErrorStatus', label: 'Protocol-error fault status', type: 'number', hint: 'CIP general status, e.g. 2 = resource unavailable' },
    { key: 'advertiseIp', label: 'Advertised IP (ListIdentity)', type: 'text', mono: true, hint: 'The address clients reach' },
    { key: 'systemEntries', label: 'List Program: / Task: / Map: / __ entries', type: 'bool' }
  ],
  endpoints: endpointsFor(process.env),
  notes: 'Logix tag services over EtherNet/IP: symbolic and instance addressing, UDTs (Protocol settings → udts / tags, as JSON), program-scoped tags, tag and template browsing. Writes to a read-only core tag are accepted and overwritten by the logic at once.'
};

/* Syntax here; the whole tag database is checked in validateSettings (it sees every tag). Each controller gets its
   own pair (validators()), because validateAddress checks a new tag against that controller's last validated config. */
export function validators() {
  let validatedCfg = null;
  function validateAddress(tag) {
    const a = tag.address || {};
    if (a.internal === true || a.internal === 'true') {
      if (a.control && !CONTROLS.includes(a.control)) { return ['control must be one of ' + CONTROLS.join(', ')]; }
      return [];
    }
    const e = [];
    try { parseTagPath(a.tagPath); } catch (err) { return ['tagPath: ' + err.message]; }
    if (a.type && !TYPES.includes(String(a.type).toUpperCase()) && !/^[A-Za-z_]\w*$/.test(a.type)) { e.push('type must be a Logix type'); }
    if (a.access && !ACCESS_NAMES.includes(a.access)) { e.push('access must be ' + ACCESS_NAMES.join(', ')); }
    if (a.role && !ROLES.includes(a.role)) { e.push('role must be one of ' + ROLES.join(', ')); }
    if (e.length) { return e; }
    /* a tag added or edited on a running device: check it against the live tag database */
    if (validatedCfg && !validatedCfg.tags.includes(tag)) {
      const others = validatedCfg.tags.filter(t => t.id !== tag.id);
      const { errors } = buildImage([...others, tag], { ...SETTINGS_DEFAULTS, ...validatedCfg.settings });
      const mine = errors.filter(x => x.startsWith(`tag ${tag.id}:`)).map(x => x.slice(`tag ${tag.id}: `.length));
      if (mine.length) { return mine; }
    }
    return [];
  }

  function validateSettings(raw, cfg) {
    const s = { ...SETTINGS_DEFAULTS, ...raw };
    const e = [];
    const int = (k, lo, hi) => { if (!(Number.isInteger(+s[k]) && +s[k] >= lo && +s[k] <= hi)) { e.push(`${k} must be an integer ${lo}..${hi}`); } };
    int('slot', 0, 255); int('chassisSize', 1, 256); int('emptySlotDelayMs', 0, 60000); int('maxConnectionSize', 500, 65535);
    int('maxConnections', 0, 4096); int('maxSessions', 1, 4096); int('protocolErrorStatus', 1, 255);
    if (![0x0113, 0x011A].includes(+s.connLimitCode)) { e.push('connLimitCode must be 275 (0x0113) or 282 (0x011A)'); }
    if (!['remote', 'run', 'prog'].includes(s.keyswitch)) { e.push('keyswitch must be remote, run or prog'); }
    if (!['program', 'faulted'].includes(s.notRunningMode)) { e.push('notRunningMode must be program or faulted'); }
    if (s.advertiseIp && !/^\d{1,3}(\.\d{1,3}){3}$/.test(s.advertiseIp)) { e.push('advertiseIp must be an IPv4 address'); }
    if (!Array.isArray(s.programs) || s.programs.some(p => !/^[A-Za-z_]\w{0,39}$/.test(p))) { e.push('programs must be a list of Logix names'); }
    if (typeof s.udts !== 'object' || Array.isArray(s.udts)) { e.push('udts must be an object { NAME: { members: [...] } }'); }
    if (typeof s.tags !== 'object' || Array.isArray(s.tags)) { e.push('tags must be an object { "Base": { type, dims?, access? } }'); }
    if (e.length) { return e; }
    if (cfg) {
      const { errors } = buildImage(cfg.tags || [], s);
      e.push(...errors);
      validatedCfg = cfg;
    }
    return e;
  }
  return { validateAddress, validateSettings };
}

/* the module-level pair, for callers that check one config at a time */
export const { validateAddress, validateSettings } = validators();

export async function main(overrides = {}) {
  const env = overrides.env || process.env;
  const ctx = await startSim({
    app: { id: 'enip-logix', title: 'Allen-Bradley Logix simulator', protocol: 'EtherNet/IP', version: pkg.version },
    appDir: new URL('..', import.meta.url),
    defaultPreset: 'ab-1756-l83e',
    ...validators(),
    meta: { ...meta, endpoints: endpointsFor(env) },
    ...overrides
  });
  const line = new LineModel(ctx.sim);
  /* BIND_HOST: the address EtherNet/IP listens on (default all). The fuuz-sim app gives each controller its own fixed
     host IP on 44818, because the Fuuz ethernetIpPlc driver dials <ip>:44818 and takes no port. */
  const host = overrides.protocolHost ?? (env.BIND_HOST || undefined);
  const port = overrides.protocolPort ?? +(env.PROTOCOL_PORT || 44818);
  let server;
  try {
    server = await startServer(ctx.sim, {
      port, host, udp: overrides.udp ?? true,
      advertisePort: +(env.LISTIDENTITY_PORT || 44818), advertiseIp: env.ADVERTISE_IP
    });
  } catch (e) {
    line.detach(); await ctx.shutdown();
    if (e.code === 'EADDRNOTAVAIL') { throw new Error(`EtherNet/IP: ${host} is not an address of this computer, so ${host}:${port} cannot listen. Add it first (README.md, "The controllers' IP addresses").`); }
    throw e;
  }
  return { ...ctx, server, line, close: async () => { line.detach(); await server.close(); await ctx.shutdown(); } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error(e); process.exit(1); });
}
