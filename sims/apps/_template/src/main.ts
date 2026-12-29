/*
 * Entry point. Copy this file into a new app and change: app id/title/protocol, defaultPreset,
 * validateAddress, meta (address + identity fields the UI shows, endpoints) and the server import.
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { startSim } from '@fuuz-sims/sdk';
import type { ApiMeta, SimContext, StartSimOptions, Tag } from '@fuuz-sims/sdk';
import { startServer } from './server/index.ts';
import type { TemplateServer } from './server/index.ts';

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
const PROTOCOL_PORT = +(process.env['PROTOCOL_PORT'] || 7000);
const ADVERTISE = process.env['ADVERTISE_HOST'] || 'localhost';

export const meta: ApiMeta = {
  /* address fields shown in the tag editor; the values land in tag.address */
  addressFields: [
    { key: 'path', label: 'Path', type: 'text', placeholder: 'Area/Signal', hint: 'Where the protocol exposes the tag' }
  ],
  /* identity fields shown on the Device page; the values land in device.identity */
  identityFields: [
    { key: 'vendor', label: 'Vendor', type: 'text' },
    { key: 'model', label: 'Model', type: 'text' },
    { key: 'serial', label: 'Serial number', type: 'text', mono: true },
    { key: 'firmware', label: 'Firmware', type: 'text', mono: true }
  ],
  endpoints: () => [{ label: 'Template TCP', url: `tcp://${ADVERTISE}:${PROTOCOL_PORT}` }],
  notes: 'Template protocol: one command per line: READ <tag>, WRITE <tag> <json>, LIST, IDENT.'
};

/* The protocol's own address rules. Return a list of problems (empty = valid). */
export function validateAddress(tag: Tag): string[] {
  const p = tag.address?.['path'];
  if (p !== undefined && typeof p !== 'string') { return ['path must be a string']; }
  return [];
}

/* overrides: any startSim option (tests: env, handleSignals, clock), plus the protocol port */
export type MainOverrides = Partial<StartSimOptions> & { protocolPort?: number };

export async function main(overrides: MainOverrides = {}): Promise<SimContext & { server: TemplateServer }> {
  const ctx = await startSim({
    app: { id: 'template', title: 'Template simulator', protocol: 'Template TCP', version: pkg.version },
    appDir: new URL('..', import.meta.url),
    defaultPreset: 'example-device',
    validateAddress,
    meta,
    equipment: { unit: 'cell', kind: 'process' },   /* its kind of machine; a function of the tag when there are several (core API.md, Irregularity) */
    ...overrides
  });
  const server = await startServer(ctx.sim, { port: overrides.protocolPort ?? PROTOCOL_PORT });
  return { ...ctx, server };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error(e); process.exit(1); });
}
