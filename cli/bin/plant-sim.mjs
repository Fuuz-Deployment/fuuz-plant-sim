#!/usr/bin/env node
/* plant-sim — see cli/README.md. `plant-sim mcp` serves the same commands as MCP tools over stdio. */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../src/cli.mjs';

const argv = process.argv.slice(2);
if (argv[0] === 'mcp') {
  const { serveMcp } = await import('../src/mcp.mjs');
  const repo = path.resolve(process.env.PLANT_SIM_ROOT || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..'));
  const api = (process.env.PLANT_SIM_API || 'http://localhost:4851').replace(/\/+$/, '');
  await serveMcp({ base: { roots: [repo], writeRoot: repo, api, fetch: globalThis.fetch, prog: 'plant-sim' }, info: { name: 'plant-sim', version: '0.1.0' } });
} else {
  process.exitCode = await run(argv);
}
