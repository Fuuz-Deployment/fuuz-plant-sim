/*
 * Allen-Bradley ControlLogix 5580 / CompactLogix 5380 over EtherNet/IP (CIP, Logix tag services).
 * See ../README.md and ../PROTOCOL.md.
 *
 * Environment (besides the core's UI_PORT, PRESET, STATE_FILE, DEVICE_NAME, SEED, TIME_FACTOR):
 *   PROTOCOL_PORT  EtherNet/IP port, TCP and UDP (default 44818)     BIND_HOST  the address it listens on (default all)
 *   NETWORK_PORT   a second TCP port, on every address, for a gateway on another computer (default none)
 *   LISTIDENTITY_PORT / ADVERTISE_IP  what ListIdentity reports      ADVERTISE_HOST / ADVERTISE_PORT  the Device page endpoint
 * main(overrides) takes overrides.env instead of process.env; src/launch.ts runs several controllers in one process.
 * The env, settings and tag addresses are decoded by Effect Schemas (src/schemas.ts).
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { startSim } from '@fuuz-sims/sdk';
import type { ApiMeta, Endpoint, EnvInput, SimConfig, SimContext, StartSimOptions, Tag } from '@fuuz-sims/sdk';
import { startServer } from './server/index.ts';
import type { LogixServer } from './server/index.ts';
import { SETTINGS_DEFAULTS } from './controller.ts';
import { LineModel, ROLES } from './line.ts';
import { buildImage, ACCESS_NAMES } from './logix/image.ts';
import { CONTROLS, TYPES, addressErrors, decodeEnv, isInternal, mergedSettings, settingsErrors } from './schemas.ts';
import type { LogixEnv } from './schemas.ts';
import { equipment } from './equipment.ts';

const pkg: { version: string } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
/* the Device page endpoints, from one controller's environment (src/launch.ts runs several in one process) */
const endpointsFor = (env: LogixEnv) => (sim: { cfg: { settings?: Record<string, unknown> | undefined } }): Endpoint[] => {
  const host = env.advertiseHost, port = env.endpointPort;
  const slot = (sim.cfg.settings && sim.cfg.settings['slot']) ?? 0;
  return [
    { label: 'EtherNet/IP', url: `${host}:${port}` },
    { label: 'Route', url: `1,${String(slot)}  (pycomm3 "${host}/${String(slot)}", Optix "${host}\\Backplane\\${String(slot)}")` }
  ];
};

export const meta: ApiMeta = {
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
  /* process.env's endpoints; main() puts in the ones of the controller it starts */
  endpoints: sim => endpointsFor(decodeEnv(process.env))(sim),
  notes: 'Logix tag services over EtherNet/IP: symbolic and instance addressing, UDTs (Protocol settings → udts / tags, as JSON), program-scoped tags, tag and template browsing. Writes to a read-only core tag are accepted and overwritten by the logic at once.'
};

export interface Validators {
  validateAddress(tag: Tag): string[];
  validateSettings(raw: unknown, cfg?: Partial<SimConfig> | null): string[];
}

/* Syntax here; the whole tag database is checked in validateSettings (it sees every tag). Each controller gets its
   own pair (validators()), because validateAddress checks a new tag against that controller's last validated config. */
export function validators(): Validators {
  let validatedCfg: Partial<SimConfig> | null = null;
  function validateAddress(tag: Tag): string[] {
    const a = tag.address || {};
    const e = addressErrors(a);
    if (e.length || isInternal(a)) { return e; }
    /* a tag added or edited on a running device: check it against the live tag database */
    if (validatedCfg && !validatedCfg.tags!.includes(tag)) {
      const others = validatedCfg.tags!.filter(t => t.id !== tag.id);
      const { errors } = buildImage([...others, tag], { ...SETTINGS_DEFAULTS, ...validatedCfg.settings });
      const mine = errors.filter(x => x.startsWith(`tag ${tag.id}:`)).map(x => x.slice(`tag ${tag.id}: `.length));
      if (mine.length) { return mine; }
    }
    return [];
  }

  function validateSettings(raw: unknown, cfg?: Partial<SimConfig> | null): string[] {
    const e = settingsErrors(raw);
    if (e.length) { return e; }
    if (cfg) {
      const { errors } = buildImage(cfg.tags || [], mergedSettings(raw));
      e.push(...errors);
      validatedCfg = cfg;
    }
    return e;
  }
  return { validateAddress, validateSettings };
}

/* the module-level pair, for callers that check one config at a time */
export const { validateAddress, validateSettings } = validators();

export type MainOverrides = Partial<StartSimOptions> & { env?: EnvInput | null | undefined; protocolHost?: string | undefined; protocolPort?: number | undefined; udp?: boolean | undefined };
export type MainContext = SimContext & { server: LogixServer; line: LineModel; close(): Promise<void> };

export async function main(overrides: MainOverrides = {}): Promise<MainContext> {
  const env = decodeEnv(overrides.env || process.env);
  const ctx = await startSim({
    app: { id: 'enip-logix', title: 'Allen-Bradley Logix simulator', protocol: 'EtherNet/IP', version: pkg.version },
    appDir: new URL('..', import.meta.url),
    defaultPreset: 'ab-1756-l83e',
    ...validators(),
    meta: { ...meta, endpoints: endpointsFor(env) },
    equipment,
    ...overrides
  });
  const line = new LineModel(ctx.sim);
  /* BIND_HOST: the address EtherNet/IP listens on (default all). The fuuz-sim app gives each controller its own fixed
     host IP on 44818, because the Fuuz ethernetIpPlc driver dials <ip>:44818 and takes no port. */
  const host = overrides.protocolHost ?? env.bindHost;
  const port = overrides.protocolPort ?? env.protocolPort;
  let server: LogixServer;
  try {
    server = await startServer(ctx.sim, {
      port, host, networkPort: env.networkPort, udp: overrides.udp ?? true,
      advertisePort: env.listIdentityPort, advertiseIp: env.advertiseIp
    });
  } catch (e) {
    line.detach(); await ctx.shutdown();
    if ((e as { code?: unknown } | null)?.code === 'EADDRNOTAVAIL') { throw new Error(`EtherNet/IP: ${host} is not an address of this computer, so ${host}:${port} cannot listen. Add it first (README.md, "The controllers' IP addresses").`); }
    throw e;
  }
  return { ...ctx, server, line, close: async () => { line.detach(); await server.close(); await ctx.shutdown(); } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e: unknown) => { console.error(e); process.exit(1); });
}
