#!/usr/bin/env node
/* plant-sim — see cli/README.md. `plant-sim mcp` serves the same commands as MCP tools over stdio. */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { run, helpText, EXIT } from '../src/cli.mjs';

const argv = process.argv.slice(2);
if (argv[0] === 'mcp') { process.exitCode = await mcp(argv.slice(1)); } else { process.exitCode = await run(argv); }

async function mcp(args) {
  let o;
  try { o = parseArgs({ args, options: { root: { type: 'string' }, api: { type: 'string' }, help: { type: 'boolean', short: 'h' } }, strict: true }).values; }
  catch (e) { process.stderr.write('plant-sim: ' + e.message + '\n'); return EXIT.USAGE; }
  if (o.help) { console.log(helpText()); return EXIT.OK; }
  /* stdout is the protocol from here on */
  console.log = console.info = console.debug = (...a) => process.stderr.write(a.join(' ') + '\n');
  const { serveMcp } = await import('../src/mcp.mjs');
  const repo = path.resolve(o.root || process.env.PLANT_SIM_ROOT || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..'));
  const api = (o.api || process.env.PLANT_SIM_API || 'http://localhost:4851').replace(/\/+$/, '');
  await serveMcp({ base: { roots: [repo], writeRoot: repo, api, fetch: globalThis.fetch, prog: 'plant-sim' }, info: { name: 'plant-sim', version: '0.1.0' } });
  return EXIT.OK;
}
