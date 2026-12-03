/*
 * ZPL label printer simulator: a 4-inch thermal transfer line printer on raw TCP 9100. It prints (renders)
 * every ^XA…^XZ format it receives, keeps the last labels with their ZPL and SVG, answers ~HS / ~HI / ~HQES,
 * and can be put into paper out, ribbon out, head open, paused or offline. See src/server/*.mjs.
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { startSim } from '@plant-sim/sim-core';
import { startServer } from './server/index.mjs';
import { createPrinter, SETTINGS_DEFAULTS as D } from './server/printer.mjs';
import { printerRoutes } from './routes.mjs';

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const PROTOCOL_PORT = +(process.env.PROTOCOL_PORT || 9100);
const ADVERTISE = process.env.ADVERTISE_HOST || 'localhost';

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

export function validateAddress(tag) {
  const a = tag.address || {};
  if (a.hs !== undefined && a.hs !== '' && !/^[123]\.[a-y]$/.test(String(a.hs))) { return ['hs must be line.field, e.g. 1.b']; }
  return [];
}

export async function main(overrides = {}) {
  let printer = null;
  const ctx = await startSim({
    app: { id: 'zpl-printer', title: 'ZPL label printer simulator', protocol: 'ZPL (raw TCP 9100)', version: pkg.version },
    appDir: new URL('..', import.meta.url),
    defaultPreset: 'line-printer',
    validateAddress,
    meta,
    routes: route => printerRoutes(route, () => printer),
    ...overrides
  });
  printer = createPrinter(ctx.sim);
  const server = await startServer(ctx.sim, printer, { port: overrides.protocolPort ?? PROTOCOL_PORT });
  const shutdown = ctx.shutdown;
  return { ...ctx, printer, server, shutdown: async () => { printer.close(); await shutdown(); } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error(e); process.exit(1); });
}
