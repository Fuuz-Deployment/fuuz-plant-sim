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

export const VERSION = '0.1.0-spike';

const HELP = `fuuz-sim ${VERSION}: a simulated plant for Fuuz, over OPC UA

  fuuz-sim [--plant <type>] [--size S|M|L] [--seed n] [--time-factor x]
           [--port 4880] [--api-port 4851] [--opcua-port 4850] [--no-open]

Opens the console, where you pick a plant. --plant starts one straight away.
Data and settings live in ${'<home>'} (FUUZ_SIM_HOME to move it).`;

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
  const { values: o } = parseArgs({
    args: argv, allowPositionals: true, strict: true,
    options: {
      help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' }, 'no-open': { type: 'boolean' },
      plant: { type: 'string' }, size: { type: 'string' }, seed: { type: 'string' }, 'time-factor': { type: 'string' },
      port: { type: 'string' }, 'api-port': { type: 'string' }, 'opcua-port': { type: 'string' }
    }
  });
  if (o.version) { console.log(VERSION); return 0; }
  if (o.help) { console.log(HELP.replace('<home>', home)); return 0; }

  const log = (...a) => console.log(new Date().toISOString(), ...a);
  const ports = { console: Number(o.port || 4880), api: Number(o['api-port'] || 4851), opcua: Number(o['opcua-port'] || 4850) };
  fs.mkdirSync(home, { recursive: true });

  const opcua = new PlantOpcua({ port: ports.opcua, altHosts: ['localhost', '127.0.0.1', 'host.docker.internal'], log });
  try { await opcua.start(); } catch (e) { throw new Error('OPC UA did not start on ' + ports.opcua + ': ' + e.message); }
  const sim = new LiveSim({
    plantRoot: runtimeDir, stateFile: path.join(home, 'plant.json'), opcua, qdbHttp: null, log,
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
    '\n  plant        ' + (h.plant ? h.plant.type + ' ' + h.plant.size : 'none yet: pick one in the console') + '\n  data         ' + home + '\n\n  Ctrl+C stops it.\n');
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
