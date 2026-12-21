/*
 * ZPL label printer simulator: a 4-inch thermal transfer line printer on raw TCP 9100. It prints (renders)
 * every ^XA…^XZ format it receives, keeps the last labels with their ZPL and SVG, answers ~HS / ~HI / ~HQES,
 * and can be put into paper out, ribbon out, head open, paused or offline. See src/server/*.ts.
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { startSim } from '@fuuz-sims/sdk';
import type { SimContext, StartSimOptions, Tag } from '@fuuz-sims/sdk';
import { startServer } from './server/index.ts';
import type { PrinterServer } from './server/index.ts';
import { createPrinter, SETTINGS_DEFAULTS as D } from './server/printer.ts';
import type { Printer } from './server/printer.ts';
import { printerRoutes } from './routes.ts';
import { addressErrors, decodeEnv, settingsErrors } from './server/schemas.ts';

const pkg: { version: string } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const { protocolPort: PROTOCOL_PORT, advertiseHost: ADVERTISE } = decodeEnv(process.env);

export const meta = {
  addressFields: [
    { key: 'hs', label: '~HS field', type: 'text', mono: true, placeholder: '1.b', hint: 'Where the value appears in the ~HS answer: line.field (1.b paper out, 1.c pause, 1.e formats in buffer, 2.o head up, 2.p ribbon out)' }
  ],
  identityFields: [
    { key: 'vendor', label: 'Vendor', type: 'text' },
    { key: 'model', label: 'Model (~HI)', type: 'text', mono: true },
    { key: 'serial', label: 'Serial number (~HQSN)', type: 'text', mono: true },
    { key: 'firmware', label: 'Firmware (~HI)', type: 'text', mono: true }
  ],
  settingsFields: [
    { key: 'dpi', label: 'Resolution (dpi)', type: 'select', options: [152, 203, 300, 600], hint: `Printhead density. A format wider than the printhead gets a warning. Default ${D.dpi}` },
    { key: 'widthIn', label: 'Label width (in)', type: 'number', hint: `Used when a format has no ^PW. Default ${D.widthIn}` },
    { key: 'lengthIn', label: 'Label length (in)', type: 'number', hint: `Used when a format has no ^LL; also ~HS label length. Default ${D.lengthIn}` },
    { key: 'printMsPerLabel', label: 'Print time per label (ms)', type: 'number', hint: `How long each label takes to come out (0 = instant). Default ${D.printMsPerLabel}` },
    { key: 'keepLabels', label: 'Labels kept', type: 'number', hint: `Printed labels kept in memory for the Live View and /api/labels. Default ${D.keepLabels}` },
    { key: 'maxQueue', label: 'Receive buffer (formats)', type: 'number', hint: `Formats held while paused or faulted; more are discarded. Default ${D.maxQueue}` },
    { key: 'maxClients', label: 'Max connections', type: 'number', hint: `Default ${D.maxClients}` },
    { key: 'thermalTransfer', label: 'Thermal transfer (ribbon)', type: 'bool', hint: 'Off = direct thermal: Ribbon out does not stop printing' }
  ],
  endpoints: () => [{ label: 'ZPL raw TCP', url: `tcp://${ADVERTISE}:${PROTOCOL_PORT}` }],
  notes: 'Raw TCP 9100, ZPL II. Send ^XA … ^XZ formats (any number per connection; ^PQ copies). ~HS, ~HI and ~HQES answer with the printer status. Paper out, ribbon out, head open and paused hold formats in the receive buffer until cleared; offline refuses connections. Labels: GET /api/labels, /api/labels/<id>.svg.'
};

export function validateAddress(tag: Tag): string[] { return addressErrors(tag.address); }
export function validateSettings(s: Record<string, unknown>): string[] { return settingsErrors(s); }

export type MainOverrides = Partial<StartSimOptions> & { protocolPort?: number };
export type MainContext = SimContext & { printer: Printer; server: PrinterServer };

export async function main(overrides: MainOverrides = {}): Promise<MainContext> {
  let printer: Printer | null = null;
  const ctx = await startSim({
    app: { id: 'zpl-printer', title: 'ZPL label printer simulator', protocol: 'ZPL (raw TCP 9100)', version: pkg.version },
    appDir: new URL('..', import.meta.url),
    defaultPreset: 'line-printer',
    validateAddress,
    validateSettings,
    meta,
    routes: route => printerRoutes(route, () => printer),
    ...overrides
  });
  const pr = createPrinter(ctx.sim);
  printer = pr;
  const server = await startServer(ctx.sim, pr, { port: overrides.protocolPort ?? PROTOCOL_PORT });
  const shutdown = ctx.shutdown;
  return { ...ctx, printer: pr, server, shutdown: async () => { pr.close(); await shutdown(); } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e: unknown) => { console.error(e); process.exit(1); });
}
