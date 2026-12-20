/*
 * ACME Creamery cheese plant on an Allen-Bradley ControlLogix 1756-L85E (CHEESE_PLANT), over
 * EtherNet/IP + CIP Logix tag services. See ../README.md and ../PROTOCOL.md.
 *
 * The EtherNet/IP server, the CIP Logix tag image (UDTs, program tags, browsing), the controller
 * identity / status word and the simulator-control tags come from @plant-sim/enip-logix (deep
 * imports). This app adds the plant program (src/plant.mjs) and its preset.
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { startSim } from '@fuuz-sims/sdk';
import { startServer } from '@plant-sim/enip-logix/src/server/index.mjs';
import { meta as logixMeta, validateAddress as logixValidateAddress, validateSettings as logixValidateSettings } from '@plant-sim/enip-logix/src/main.mjs';
import { CheesePlant, DEFAULTS } from './plant.mjs';

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const PROTOCOL_PORT = +(process.env.PROTOCOL_PORT || 44818);
const ADVERTISE = process.env.ADVERTISE_HOST || 'localhost';
const ADVERTISE_PORT = +(process.env.ADVERTISE_PORT || PROTOCOL_PORT);

export const meta = {
  ...logixMeta,
  addressFields: logixMeta.addressFields.filter(f => f.key !== 'role'),
  /* the plant program's own settings (recipes, vatRecipes, tanker interval, MTBFs …) are the
     `cheese` object in Protocol settings → JSON, checked by validateSettings below */
  settingsFields: logixMeta.settingsFields,
  endpoints: sim => {
    const slot = (sim.cfg.settings && sim.cfg.settings.slot) ?? 0;
    return [
      { label: 'EtherNet/IP', url: `${ADVERTISE}:${ADVERTISE_PORT}` },
      { label: 'Route', url: `1,${slot}  (pycomm3 "${ADVERTISE}/${slot}", Optix "${ADVERTISE}\\Backplane\\${slot}")` }
    ];
  },
  notes: 'CHEESE_PLANT (1756-L85E): milk reception, HTST, six cheese vats, cheddaring, mozzarella brine, ripening rooms, packaging. Controller tags Bay1-2, Silo1-4, HTST, Vat1-6, Cheddar, Mozz, Brine, Room1-3, Pkg, Plant, HMI (UDTs), programs Reception / Vats / Packaging. The plant program lives in Protocol settings → cheese.'
};

export const validateAddress = tag => logixValidateAddress(tag);

export function validateSettings(raw, cfg) {
  const e = logixValidateSettings(raw, cfg);
  const c = raw?.cheese;
  if (c === undefined) { return e; }
  if (typeof c !== 'object' || Array.isArray(c) || c === null) { return [...e, 'cheese must be an object']; }
  const recipes = { ...DEFAULTS.recipes, ...(c.recipes || {}) };
  if (c.vatRecipes !== undefined) {
    if (!Array.isArray(c.vatRecipes) || c.vatRecipes.length < 1 || c.vatRecipes.length > 6) { e.push('cheese.vatRecipes must list 1-6 recipe names (one per vat)'); }
    else { for (const n of c.vatRecipes) { if (!recipes[n]) { e.push(`cheese.vatRecipes: unknown recipe ${n}`); } } }
  }
  for (const [n, r] of Object.entries(c.recipes || {})) {
    for (const k of ['fillL', 'setTemp', 'cookTemp', 'ripenMin', 'setMin', 'cutMin', 'cookMin', 'stirMin', 'drainMin', 'cipMin', 'milkpH', 'ripenpH', 'cutpH', 'drainpH', 'yieldPct']) {
      if (r[k] !== undefined && !(Number.isFinite(+r[k]) && +r[k] > 0)) { e.push(`cheese.recipes.${n}.${k} must be a positive number`); }
    }
    if (r.fillL !== undefined && (+r.fillL < 1000 || +r.fillL > 20000)) { e.push(`cheese.recipes.${n}.fillL must be 1000..20000 L (Vat.Volume range)`); }
    if (r.cookTemp !== undefined && r.setTemp !== undefined && +r.cookTemp < +r.setTemp) { e.push(`cheese.recipes.${n}: cookTemp below setTemp`); }
    if (r.product !== undefined && !['cheddar', 'mozzarella'].includes(r.product)) { e.push(`cheese.recipes.${n}.product must be cheddar or mozzarella`); }
  }
  const pos = (k, lo, hi) => { if (c[k] !== undefined && !(Number.isFinite(+c[k]) && +c[k] >= lo && +c[k] <= hi)) { e.push(`cheese.${k} must be ${lo}..${hi}`); } };
  pos('tankerIntervalMin', 1, 1440); pos('unloadLpm', 50, 3000); pos('sampleMin', 0.1, 60); pos('rinseMin', 0.1, 60); pos('siloCapacityL', 10000, 500000);
  pos('holdTubeL', 10, 2000); pos('htstCipAfterH', 0.1, 72); pos('htstCipMin', 1, 240); pos('cheddaringTauS', 100, 100000);
  pos('millCapacityKgph', 100, 20000); pos('blockKg', 1, 300); pos('packIdealBpm', 0.5, 60); pos('shipBlocksPerH', 0, 10000);
  if (c.faultMtbfH !== undefined && (typeof c.faultMtbfH !== 'object' || Object.values(c.faultMtbfH).some(v => !(Number.isFinite(+v) && +v >= 0)))) { e.push('cheese.faultMtbfH must be { KIND: hours ≥ 0 }'); }
  return e;
}

export async function main(overrides = {}) {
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
  /* BIND_HOST: the address EtherNet/IP listens on (default all). The fuuz-sim app gives the controller its own fixed
     host IP on 44818, because the Fuuz ethernetIpPlc driver dials <ip>:44818 and takes no port. */
  const host = overrides.protocolHost ?? ((overrides.env || process.env).BIND_HOST || undefined);
  const port = overrides.protocolPort ?? PROTOCOL_PORT;
  let server;
  try {
    server = await startServer(ctx.sim, { port, host, udp: overrides.udp ?? true });
  } catch (e) {
    plant.stop(); await ctx.shutdown();
    if (e.code === 'EADDRNOTAVAIL') { throw new Error(`EtherNet/IP: ${host} is not an address of this computer, so ${host}:${port} cannot listen. Add it first (README.md, "The controller's IP address").`); }
    throw e;
  }
  return { ...ctx, server, plant, close: async () => { plant.stop(); await server.close(); await ctx.shutdown(); } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error(e); process.exit(1); });
}
