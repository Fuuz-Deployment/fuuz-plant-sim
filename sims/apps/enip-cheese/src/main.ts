/*
 * ACME Creamery cheese plant on an Allen-Bradley ControlLogix 1756-L85E (CHEESE_PLANT), over
 * EtherNet/IP + CIP Logix tag services. See ../README.md and ../PROTOCOL.md.
 *
 * The EtherNet/IP server, the CIP Logix tag image (UDTs, program tags, browsing), the controller
 * identity / status word and the simulator-control tags come from the enip-logix app in this
 * workspace (@fuuz-sims/enip-logix, deep imports). This app adds the plant program (src/plant.ts) and its preset.
 *
 * Environment (plus the core's: PRESET, STATE_FILE, UI_PORT, DEVICE_NAME, SEED, TIME_FACTOR):
 *   PROTOCOL_PORT    EtherNet/IP port (default 44818)
 *   BIND_HOST        the address EtherNet/IP listens on (default every address)
 *   NETWORK_PORT     a second TCP port, on every address, for a gateway on another computer (default none)
 *   ADVERTISE_HOST / ADVERTISE_PORT   what the Device page shows clients to use
 * (decoded by src/schemas.ts: a bad value stops the start with a message)
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { startSim } from '@fuuz-sims/sdk';
import type { Settings, Sim, SimConfig, SimContext, StartSimOptions, Tag } from '@fuuz-sims/sdk';
import { startServer } from '@fuuz-sims/enip-logix/src/server/index.ts';
import type { LogixServer } from '@fuuz-sims/enip-logix/src/server/index.ts';
import { meta as logixMeta, validateAddress as logixValidateAddress, validateSettings as logixValidateSettings } from '@fuuz-sims/enip-logix/src/main.ts';
import { CheesePlant } from './plant.ts';
import { addressErrors, cheeseErrors, decodeEnv, decodeListen } from './schemas.ts';

const pkg: { version: string } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const { protocolPort: PROTOCOL_PORT, advertiseHost: ADVERTISE, advertisePort: ADVERTISE_PORT } = decodeEnv(process.env);

export const meta = {
  ...logixMeta,
  /* the controller's meta is an ApiMeta (optional fields); enip-logix sets both lists */
  addressFields: (logixMeta.addressFields ?? []).filter(f => f.key !== 'role'),
  /* the plant program's own settings (recipes, vatRecipes, tanker interval, MTBFs …) are the
     `cheese` object in Protocol settings → JSON, checked by validateSettings below */
  settingsFields: logixMeta.settingsFields ?? [],
  endpoints: (sim: Sim) => {
    const slot = (sim.cfg.settings && sim.cfg.settings['slot']) ?? 0;
    return [
      { label: 'EtherNet/IP', url: `${ADVERTISE}:${ADVERTISE_PORT}` },
      { label: 'Route', url: `1,${slot}  (pycomm3 "${ADVERTISE}/${slot}", Optix "${ADVERTISE}\\Backplane\\${slot}")` }
    ];
  },
  notes: 'CHEESE_PLANT (1756-L85E): milk reception, HTST, six cheese vats, cheddaring, mozzarella brine, ripening rooms, packaging. Controller tags Bay1-2, Silo1-4, HTST, Vat1-6, Cheddar, Mozz, Brine, Room1-3, Pkg, Plant, HMI (UDTs), programs Reception / Vats / Packaging. The plant program lives in Protocol settings → cheese.'
};

/* the address block is an object; the Logix tag path, type and access are checked by @fuuz-sims/enip-logix */
export function validateAddress(tag: Tag): string[] {
  const e = addressErrors(tag.address);
  return e.length ? e : logixValidateAddress(tag);
}

/* the controller's settings (@fuuz-sims/enip-logix), then the plant program's (settings.cheese) */
export function validateSettings(raw: Settings, cfg?: Partial<SimConfig>): string[] {
  return [...logixValidateSettings(raw, cfg), ...cheeseErrors(raw?.['cheese'])];
}

export type MainOverrides = Partial<StartSimOptions> & { protocolPort?: number; protocolHost?: string; udp?: boolean };
export type MainContext = SimContext & { server: LogixServer; plant: CheesePlant; close(): Promise<void> };

export async function main(overrides: MainOverrides = {}): Promise<MainContext> {
  /* BIND_HOST: the address EtherNet/IP listens on (default all). The fuuz-sim app gives the controller its own fixed
     host IP on 44818, because the Fuuz ethernetIpPlc driver dials <ip>:44818 and takes no port. */
  const listen = decodeListen(overrides.env || process.env);
  const host = overrides.protocolHost ?? listen.host;
  const ctx = await startSim({
    app: { id: 'enip-cheese', title: 'Cheese plant (ControlLogix) simulator', protocol: 'EtherNet/IP', version: pkg.version },
    appDir: new URL('..', import.meta.url),
    defaultPreset: 'ab-1756-l85e-cheese',
    validateAddress,
    validateSettings,
    meta,
    ...overrides
  });
  const plant = new CheesePlant(ctx.sim).start();
  const port = overrides.protocolPort ?? PROTOCOL_PORT;
  let server: LogixServer;
  try {
    server = await startServer(ctx.sim, { port, host, networkPort: listen.networkPort, udp: overrides.udp ?? true });
  } catch (e) {
    plant.stop(); await ctx.shutdown();
    if ((e as { code?: unknown } | null)?.code === 'EADDRNOTAVAIL') { throw new Error(`EtherNet/IP: ${host} is not an address of this computer, so ${host}:${port} cannot listen. Add it first (README.md, "The controller's IP address").`); }
    throw e;
  }
  return { ...ctx, server, plant, close: async () => { plant.stop(); await server.close(); await ctx.shutdown(); } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e: unknown) => { console.error(e); process.exit(1); });
}
