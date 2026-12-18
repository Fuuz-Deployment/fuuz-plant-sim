/*
 * app.mjs: fuuz-sim in one process. Bundled to app.cjs and loaded by launcher.cjs from the unpacked
 * runtime folder (or run straight from dist/runtime/app.cjs while developing).
 *
 *   OPC UA      opc.tcp://<host>:4850/UA/PlantSim   (sim/src/opcua.mjs)
 *   control API http://localhost:4851               (contracts/control-api.md)
 *   console     http://localhost:4880               (ui/ build; /api/sim/* goes to the control API)
 *
 * The Docker stack's extras (QuestDB, collector, harness, netctl) are not in the binary; their /api/*
 * paths answer 503 so the console can say so.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { PlantOpcua } from '../../sim/src/opcua.mjs';
import { LiveSim } from '../../sim/src/live.mjs';
import { createApi } from '../../sim/src/api.mjs';
import { run as runCli, COMMANDS, helpText as cliHelp } from '../../cli/src/cli.mjs';
import { serveMcp } from '../../cli/src/mcp.mjs';

export const VERSION = '0.1.0-spike';

const HELP = `fuuz-sim ${VERSION}: a simulated plant for Fuuz, over OPC UA

  fuuz-sim [serve] [--plant <type>] [--size S|M|L] [--seed n] [--time-factor x]
                   [--port 4880] [--api-port 4851] [--opcua-port 4850] [--no-open]
      Run the sim and open the console, where you pick a plant. --plant starts one straight away.

  fuuz-sim mcp [--api-port 4851]
      MCP server over stdio, for an AI assistant to build and run plants. fuuz-sim mcp-config
      prints the setup for Claude and other MCP clients.

  fuuz-sim <command> ...   the plant-sim commands (fuuz-sim help lists them), e.g.
      fuuz-sim types | fuuz-sim new plant my-dairy | fuuz-sim validate my-dairy | fuuz-sim status

Your own plants live in <plants>; data and settings in <home> (FUUZ_SIM_HOME to move both).`;

/*
 * The user's plants folder: a catalogue root of its own (profiles/<id>/profile.json,
 * profiles/_archetypes/<id>.json) read after the built-in plants. The schemas are copied next to it
 * so the files' $schema references work in an editor.
 */
export function preparePlantsDir(runtimeDir, plantsDir) {
  fs.mkdirSync(path.join(plantsDir, 'profiles', '_archetypes'), { recursive: true });
  fs.mkdirSync(path.join(plantsDir, 'contracts'), { recursive: true });
  for (const f of fs.readdirSync(path.join(runtimeDir, 'contracts')).filter(x => x.endsWith('.schema.json'))) {
    const src = fs.readFileSync(path.join(runtimeDir, 'contracts', f));
    const dst = path.join(plantsDir, 'contracts', f);
    if (!fs.existsSync(dst) || !fs.readFileSync(dst).equals(src)) { fs.writeFileSync(dst, src); }
  }
  const readme = path.join(plantsDir, 'README.txt');
  if (!fs.existsSync(readme)) {
    fs.writeFileSync(readme, 'Your own fuuz-sim plant types.\n\n  profiles/<id>/profile.json        a plant type\n  profiles/_archetypes/<id>.json    a machine or module type\n  contracts/                        the schemas (refreshed by fuuz-sim; do not edit)\n\n' +
      'Start one with: fuuz-sim new plant <id>   or ask an AI assistant connected with: fuuz-sim mcp-config\nCheck it with:  fuuz-sim validate <id>\n');
  }
}

/* how an MCP client should start this server: the exe itself, or node + app.cjs while developing */
function mcpLaunch(apiPort) {
  const dev = /app\.cjs$/.test(process.argv[1] || '');
  const args = [...(dev ? [process.argv[1]] : []), 'mcp', ...(apiPort && apiPort !== 4851 ? ['--api-port', String(apiPort)] : [])];
  return { command: process.execPath, args };
}

function mcpConfigText(apiPort) {
  const { command, args } = mcpLaunch(apiPort);
  const q = s => (/[\s"]/.test(s) ? JSON.stringify(s) : s);
  return [
    'Connect an AI assistant to fuuz-sim (it starts "fuuz-sim mcp" itself; keep fuuz-sim running for the live tools).',
    '',
    'Claude Code:',
    '  claude mcp add fuuz-sim -- ' + [command, ...args].map(q).join(' '),
    '',
    'Claude Desktop (Settings > Developer > Edit Config, then restart it), and most other MCP clients:',
    JSON.stringify({ mcpServers: { 'fuuz-sim': { command, args } } }, null, 2).split('\n').map(l => '  ' + l).join('\n'),
    '',
    'Then ask it, for example: "Build me a dairy with two HTST pasteurisers and a CIP skid, and show me a bearing failure."'
  ].join('\n');
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.woff2': 'font/woff2', '.woff': 'font/woff', '.txt': 'text/plain' };

/* the console: static files, SPA fallback, /api/sim/* handed to the control API in-process */
export function consoleServer({ uiDir, api }) {
  const index = path.join(uiDir, 'index.html');
  return http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/api/sim' || url.pathname.startsWith('/api/sim/')) {
      req.url = (url.pathname.slice('/api/sim'.length) || '/') + url.search;
      api.emit('request', req, res);
      return;
    }
    if (url.pathname.startsWith('/api/')) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not part of the fuuz-sim binary: ' + url.pathname.split('/')[2] + ' runs in the Docker stack' }));
      return;
    }
    let f = path.join(uiDir, path.normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, ''));
    if (!f.startsWith(uiDir) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { f = index; }
    res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream', 'cache-control': f === index ? 'no-cache' : 'max-age=31536000, immutable' });
    fs.createReadStream(f).pipe(res);
  });
}

const listen = (srv, port, what) => new Promise((resolve, reject) => {
  srv.once('error', e => reject(new Error(e.code === 'EADDRINUSE' ? what + ' port ' + port + ' is in use (another fuuz-sim or the Docker stack?). Pick another with --' + (what === 'console' ? 'port' : what + '-port') : e.message)));
  srv.listen(port, resolve);
});

function openBrowser(url) {
  const cmd = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try { spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore' }).unref(); } catch { /* no browser: the URL is printed */ }
}

export async function main({ home, runtimeDir, argv = [] }) {
  const plantsDir = path.join(home, 'plants');
  fs.mkdirSync(home, { recursive: true });
  preparePlantsDir(runtimeDir, plantsDir);
  const roots = [runtimeDir, plantsDir];
  const sub = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'serve';
  const hint = '(start fuuz-sim, or pass --api <url>)';

  if (sub === 'mcp' || sub === 'mcp-config') {
    const { values: m } = parseArgs({ args: argv.slice(1), options: { 'api-port': { type: 'string' }, help: { type: 'boolean', short: 'h' } }, strict: true });
    const apiPort = Number(m['api-port'] || 4851);
    if (sub === 'mcp-config' || m.help) { console.log(mcpConfigText(apiPort)); return 0; }
    /* stdout is the protocol from here on */
    console.log = console.info = (...a) => process.stderr.write(a.join(' ') + '\n');
    await serveMcp({ base: { roots, writeRoot: plantsDir, api: 'http://localhost:' + apiPort, fetch: globalThis.fetch, prog: 'fuuz-sim', hint }, info: { name: 'fuuz-sim', version: VERSION } });
    return 0;
  }
  if (sub === 'help') { console.log(cliHelp('fuuz-sim')); return 0; }
  if (sub !== 'serve') {
    if (!COMMANDS[sub]) { console.error('fuuz-sim: unknown command ' + sub + ' (fuuz-sim --help)'); return 2; }
    return runCli(argv, { roots, writeRoot: plantsDir, prog: 'fuuz-sim', hint });
  }
  return serve({ home, runtimeDir, roots, plantsDir, argv: argv[0] === 'serve' ? argv.slice(1) : argv });
}

async function serve({ home, runtimeDir, roots, plantsDir, argv }) {
  const { values: o } = parseArgs({
    args: argv, allowPositionals: true, strict: true,
    options: {
      help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' }, 'no-open': { type: 'boolean' },
      plant: { type: 'string' }, size: { type: 'string' }, seed: { type: 'string' }, 'time-factor': { type: 'string' },
      port: { type: 'string' }, 'api-port': { type: 'string' }, 'opcua-port': { type: 'string' }
    }
  });
  if (o.version) { console.log(VERSION); return 0; }
  if (o.help) { console.log(HELP.replace('<home>', home).replace('<plants>', plantsDir)); return 0; }

  const log = (...a) => console.log(new Date().toISOString(), ...a);
  const ports = { console: Number(o.port || 4880), api: Number(o['api-port'] || 4851), opcua: Number(o['opcua-port'] || 4850) };

  const opcua = new PlantOpcua({ port: ports.opcua, altHosts: ['localhost', '127.0.0.1', 'host.docker.internal'], log });
  try { await opcua.start(); } catch (e) { throw new Error('OPC UA did not start on ' + ports.opcua + ': ' + e.message); }
  const sim = new LiveSim({
    plantRoot: roots, stateFile: path.join(home, 'plant.json'), opcua, qdbHttp: null, log,
    defaults: { type: o.plant || null, size: (o.size || 'S').toUpperCase(), seed: o.seed ?? 20261004, timeFactor: o['time-factor'] || 1 }
  });
  await sim.startup();
  sim.start();
  /* --plant on a home that already has a saved selection: apply it anyway */
  if (o.plant && sim.health().plant?.type !== o.plant) { await sim.apply({ type: o.plant, size: (o.size || 'S').toUpperCase(), ...(o.seed ? { seed: Number(o.seed) } : {}) }); }

  const api = createApi(sim);
  await listen(api, ports.api, 'api');
  const ui = consoleServer({ uiDir: path.join(runtimeDir, 'ui'), api });
  await listen(ui, ports.console, 'console');

  const consoleUrl = 'http://localhost:' + ports.console;
  const h = sim.health();
  console.log('\n  fuuz-sim ' + VERSION + '\n  console      ' + consoleUrl + '\n  OPC UA       ' + opcua.endpointUrl + '\n  control API  http://localhost:' + ports.api +
    '\n  plant        ' + (h.plant ? h.plant.type + ' ' + h.plant.size : 'none yet: pick one in the console') + '\n  your plants  ' + plantsDir + '\n  data         ' + home + '\n  AI assistant fuuz-sim mcp-config\n\n  Ctrl+C stops it.\n');
  if (!o['no-open']) { openBrowser(consoleUrl); }

  return new Promise(resolve => {
    let stopping = false;
    const stop = async sig => {
      if (stopping) { return; }
      stopping = true;
      log('[fuuz-sim] ' + sig + ': saving and stopping');
      try { await sim.shutdown(); } catch (e) { log('[fuuz-sim] ' + e.message); }
      ui.close(); api.close(); api.closeAllConnections?.(); ui.closeAllConnections?.();
      try { await opcua.stop(); } catch { /* exiting */ }
      resolve(0);
      setTimeout(() => process.exit(0), 500).unref();
    };
    process.on('SIGINT', () => stop('SIGINT'));
    process.on('SIGTERM', () => stop('SIGTERM'));
    process.on('uncaughtException', e => log('[fuuz-sim] uncaught: ' + (e.stack || e.message)));
    process.on('unhandledRejection', e => log('[fuuz-sim] unhandled rejection: ' + (e?.stack || e)));
  });
}

/* `node dist/runtime/app.cjs` while developing: the runtime folder is this file's folder */
if (typeof require !== 'undefined' && require.main === module) {
  const home = process.env.FUUZ_SIM_HOME || path.join(__dirname, '..', 'home');
  main({ home, runtimeDir: __dirname, argv: process.argv.slice(2) }).then(c => { process.exitCode = c; }, e => { console.error(e.message); process.exit(1); });
}
