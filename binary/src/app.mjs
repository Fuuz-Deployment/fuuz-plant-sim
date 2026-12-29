/*
 * app.mjs: fuuz-sim in one process. Bundled to app.cjs and loaded by launcher.cjs from the unpacked
 * runtime folder (or run straight from dist/runtime/app.cjs while developing).
 *
 *   OPC UA      opc.tcp://<host>:4850/UA/PlantSim   (sim/src/opcua.mjs)
 *   control API http://localhost:4851               (contracts/control-api.md)
 *   dashboard   http://localhost:4880               (hub.html: the engine and the suite's simulators)
 *   console     http://localhost:4880/console       (ui/ build; /api/sim/* goes to the control API)
 *
 * The Docker stack's extras (QuestDB, collector, harness, netctl) are not in the binary; their /api/*
 * paths answer 503 so the console can say so.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { PlantOpcua } from '../../sim/src/opcua.mjs';
import { LiveSim } from '../../sim/src/live.mjs';
import { plantProblems } from '../../sim/src/plant.mjs';
import { createApi } from '../../sim/src/api.mjs';
import { run as runCli, COMMANDS, helpText as cliHelp } from '../../cli/src/cli.mjs';
import { serveMcp, TOOLS, loadSkills, DEFAULT_SKILLS, PROTOCOL_VERSIONS, MODERN_VERSIONS, SKILLS_EXTENSION } from '../../cli/src/mcp.mjs';
import { SimManager, hubSettings, hubApi } from './hub.mjs';
import { releaseInstaller, recoverInstalls, defaultReleaseSource } from './release.mjs';
import { tenantStatus, urlChecker } from './fuuz.mjs';
import { listenLocal, IN_DOCKER } from './local.mjs';
import { trimLog } from './files.mjs';
import { cloudManager } from './cloud.mjs';
import CLOUD_PAGE_HTML from './cloud-page.html';
import { cloudSteps } from './cloud-guide.mjs';
import { fuuzTools, FUUZ_INSTRUCTIONS } from './fuuz-tools.mjs';
import { scenarioTools, SCENARIO_INSTRUCTIONS } from './scenario-tools.mjs';
import { simTools, SIM_INSTRUCTIONS } from './sim-tools.mjs';
import { historianTools, HISTORIAN_INSTRUCTIONS } from './historian-tools.mjs';
import { scenarioStore, ScenarioRunner, scenarioApi } from './scenarios.mjs';
import { GATEWAY, gatewayPage, COMMANDS as GATEWAY_COMMANDS, releasedGateway, gatewayCheck, cachedCheck, simFuuzStatus } from './setup.mjs';
import GATEWAY_COMPOSE from '../../sims/gateway/install/docker-compose.yml';
import BROKER_COMPOSE from '../../sims/broker/install/docker-compose.yml';
import { APP_NAME, APP_SHORT, APP_MEANING, TAGLINE } from './brand.mjs';
import { installShortcuts, uninstallShortcuts, shortcutsOnStart } from './shortcuts.mjs';
import { png } from './icon.mjs';
import HUB_HTML from './hub.html';
import FUUZ_LOGO from './fuuz-logo.svg';

/* the release's version: `build.mjs pack --version x.y.z` writes it into the bundle; any other build is 0.0.0-dev */
export const VERSION = process.env.FUUZ_SIM_BUILD_VERSION || '0.0.0-dev';

const HELP = `${APP_NAME} (fuuz-sim ${VERSION}): simulated plants for Fuuz, over OPC UA

  fuuz-sim [serve] [--plant <type>] [--size S|M|L] [--seed n] [--time-factor x]
                   [--port 4880] [--api-port 4851] [--opcua-port 4850] [--no-open]
                   [--sims-dir <folder>]... [--suite <fuuz-plant-sim checkout>]... [--no-shortcuts]
                   [--cloud-port 4895]
      Run the sim and open the dashboard: the plant engine and the Factory Simulation Suite
      simulators installed here (<home>/sims, and each --sims-dir). --plant starts a plant straight
      away. The first start makes the ${APP_NAME} shortcuts, unless --no-shortcuts.
      --cloud-port: the cloud tunnel's own listener (127.0.0.1), only while a simulator is exposed.

  fuuz-sim open [--port 4880] [--page <route>]
      Open the home page, starting fuuz-sim first when it is not running (what the shortcuts run).
      --page opens one page, e.g. sims/coil-line/fuuz, fuuz/packages, agents/mcp/skills.

  fuuz-sim install-shortcuts [--desktop | --no-desktop]
  fuuz-sim uninstall-shortcuts
      The ${APP_NAME} app shortcut: ~/Applications on macOS, the Start Menu (and the Desktop) on
      Windows, the applications menu on Linux. --desktop adds a Desktop one on macOS and Linux.

  fuuz-sim mcp [--api-port 4851] [--hub-port 4880]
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
function mcpLaunch(apiPort, hubPort) {
  const dev = /app\.cjs$/.test(process.argv[1] || '');
  const args = [...(dev ? [process.argv[1]] : []), 'mcp', ...(apiPort && apiPort !== 4851 ? ['--api-port', String(apiPort)] : []), ...(hubPort && hubPort !== 4880 ? ['--hub-port', String(hubPort)] : [])];
  /* the client starts it without this shell's environment: without the home it would write plants the running app never reads */
  if (IN_DOCKER) { return { command: 'docker', args: ['exec', '-i', 'fuuz-kojo', 'fuuz-sim', ...args] }; } /* container_name in kojo.compose.yml */
  const home = process.env.FUUZ_SIM_HOME;
  return { command: process.execPath, args, ...(home ? { env: { FUUZ_SIM_HOME: path.resolve(home) } } : {}) };
}

const EXAMPLE = '"Build me a dairy with two HTST pasteurisers and a CIP skid, and show me a bearing failure."';
const q = s => (/[\s"]/.test(s) ? JSON.stringify(s) : s);

/* the same setup as `fuuz-sim mcp-config`, for the home page's "Connect an AI assistant" section */
export function mcpSetup({ command, args, env }, platform = process.platform) {
  return {
    command, args, ...(env ? { env } : {}), example: EXAMPLE,
    claudeCode: 'claude mcp add fuuz-sim ' + Object.entries(env || {}).map(([k, v]) => '--env ' + q(k + '=' + v) + ' ').join('') + '-- ' + [command, ...args].map(q).join(' '),
    desktopJson: JSON.stringify({ mcpServers: { 'fuuz-sim': { command, args, ...(env ? { env } : {}) } } }, null, 2),
    desktopConfigPath: platform === 'win32' ? '%APPDATA%\\Claude\\claude_desktop_config.json' : platform === 'darwin' ? '~/Library/Application Support/Claude/claude_desktop_config.json' : '~/.config/Claude/claude_desktop_config.json'
  };
}

function mcpConfigText(apiPort, hubPort) {
  const s = mcpSetup(mcpLaunch(apiPort, hubPort));
  const indent = t => t.split('\n').map(l => '  ' + l).join('\n');
  return [
    'Connect an AI assistant to fuuz-sim (it starts "fuuz-sim mcp" itself; keep fuuz-sim running for the live tools).',
    '',
    'Claude Code:',
    indent(s.claudeCode),
    '',
    'Claude Desktop (Settings > Developer > Edit Config, then restart it), and most other MCP clients:',
    indent(s.desktopJson),
    '',
    'Then ask it, for example: ' + s.example
  ].join('\n');
}

/* the home page with the name and the Fuuz wordmark; the top bar shows the wordmark then only the
   name after "Fuuz" (Kōjō), so Fuuz is not said twice */
const htmlEsc = t => t.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
/* the Cloud page, with the Get started checklist's logic (cloud-guide.mjs) put in */
const CLOUD_PAGE = CLOUD_PAGE_HTML.replace('/*{{CLOUD_STEPS}}*/null', () => cloudSteps.toString());
export function hubPage() {
  const logo = FUUZ_LOGO.replace(/<\?xml[^>]*>\s*/, '').replace(/fill="#FFFFFF"/gi, 'fill="currentColor"').replace(/<svg\b/, '<svg class="logo" role="img" aria-label="Fuuz"');
  const [first, ...rest] = APP_NAME.split(' ');
  return HUB_HTML.replace('</body>', CLOUD_PAGE + '\n</body>').replaceAll('{{APP_NAME_JSON}}', JSON.stringify(APP_NAME).replace(/</g, '\\u003c')).replaceAll('{{APP_NAME_HTML}}', rest.length ? '<b>' + htmlEsc(rest.join(' ')) + '</b>' : htmlEsc(first))
    .replaceAll('{{APP_NAME}}', htmlEsc(APP_NAME)).replaceAll('{{TAGLINE_JSON}}', JSON.stringify(TAGLINE).replace(/</g, '\\u003c')).replaceAll('{{TAGLINE}}', htmlEsc(TAGLINE))
    .replaceAll('{{APP_SHORT_JSON}}', JSON.stringify(APP_SHORT)).replaceAll('{{APP_MEANING_JSON}}', JSON.stringify(APP_MEANING)).replaceAll('{{APP_MEANING}}', htmlEsc(APP_MEANING)).replace('{{FUUZ_LOGO}}', logo);
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.woff2': 'font/woff2', '.woff': 'font/woff', '.txt': 'text/plain' };

/* the console: static files, SPA fallback, /api/sim/* handed to the control API in-process */
export function consoleServer({ uiDir, api, hub = null, licences = null }) {
  const index = path.join(uiDir, 'index.html');
  return http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (hub && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-cache' });
      res.end(hub.html);
      return;
    }
    if (hub && url.pathname === '/hub/icon.png') { res.writeHead(200, { 'content-type': MIME['.png'], 'cache-control': 'max-age=86400' }); res.end(hub.icon()); return; }
    if (licences?.[url.pathname]) { res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-cache' }); fs.createReadStream(licences[url.pathname]).pipe(res); return; }
    if (hub && url.pathname.startsWith('/api/hub/')) { hub.api(req, res, url.pathname); return; }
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
    if (f === index) {
      /* the console leaves out what only the Docker stack has: the historian and the analytics (ui/src/lib/api.js) */
      res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-cache' });
      res.end(fs.readFileSync(index, 'utf8').replace('<html ', '<html data-standalone '));
      return;
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream', 'cache-control': 'max-age=31536000, immutable' });
    fs.createReadStream(f).pipe(res);
  });
}

const listen = (srv, port, what, options) => listenLocal(srv, port, options).catch(e => {
  throw new Error(e.code === 'EADDRINUSE' ? what + ' port ' + port + ' is in use (another fuuz-sim or the Docker stack?). Pick another with --' + (what === 'console' ? 'port' : what + '-port') : e.message);
});

export function openBrowser(url) {
  const cmd = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  /* no browser, or no xdg-open (a server): the URL is printed */
  try { spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref(); } catch { /* as above */ }
}

/* how to start this fuuz-sim again (shortcuts, `open`): the executable, or node + app.cjs while developing */
function selfLaunch(exe) {
  if (exe) { return { command: exe, args: [] }; }
  return { command: process.execPath, args: [path.resolve(process.argv[1])] };
}

/* `fuuz-sim <file.js|.mjs|.cjs|.ts|.mts> [args]`: run a Node script, so the simulators (and their child
   processes, which start process.execPath) need no Node installed */
/* .ts / .mts too: the suite's simulators start as `node src/main.ts` (Node 22.18+ strips the types) */
const isScript = a => /\.(m|c)?(js|ts)$/i.test(a || '') && fs.existsSync(a);
async function runScript(argv) {
  /* the real path, as the ESM loader gives import.meta.url: `import.meta.url === pathToFileURL(argv[1])` main checks then hold under links too */
  const file = fs.realpathSync(path.resolve(argv[0]));
  process.argv = [process.execPath, file, ...argv.slice(1)];
  await import(pathToFileURL(file).href);
}

/* is a fuuz-sim dashboard on this port? true, false, or 'starting' */
async function hubUp(port) {
  try {
    const r = await fetch('http://localhost:' + port + '/api/hub/info', { signal: AbortSignal.timeout(1500) });
    const j = await r.json();
    return j.app === 'fuuz-sim' && (r.ok || (j.starting ? 'starting' : false));
  } catch { return false; }
}

/* `fuuz-sim open`: the dashboard; fuuz-sim is started first when it is not running */
async function openDashboard({ home, launch, argv }) {
  const { values: o } = parseArgs({ args: argv, options: { port: { type: 'string' }, page: { type: 'string' } }, strict: true });
  const port = portOption(o, 'port', 4880);
  /* --page sims/coil-line/fuuz: open that page (the home page's routes, #/<page>) */
  const url = 'http://localhost:' + port + (o.page ? '/#/' + o.page.replace(/^[#/]+/, '') : '');
  if (await hubUp(port) === true) { openBrowser(url); console.log('fuuz-sim is running: opened ' + url); return 0; }
  const args = [...launch.args, 'serve', ...(o.port ? ['--port', String(port)] : []), ...(o.page ? ['--page', o.page] : [])];
  const logFile = path.join(home, 'fuuz-sim.log');
  let child;
  if (process.platform === 'win32') {
    /* its own console window: the log, and closing it stops fuuz-sim */
    const q = s => '"' + s + '"';
    child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'start "' + APP_NAME + '" ' + [launch.command, ...args].map(q).join(' ')], { windowsVerbatimArguments: true, windowsHide: true, stdio: 'ignore', cwd: home });
  } else {
    const out = fs.openSync(logFile, 'a');
    child = spawn(launch.command, args, { detached: true, stdio: ['ignore', out, out], cwd: home });
    fs.closeSync(out);
  }
  child.on('error', () => {});
  child.unref();
  console.log('starting fuuz-sim' + (process.platform === 'win32' ? '' : ' (log: ' + logFile + ')'));
  for (let i = 0; i < 120; i++) {
    if (await hubUp(port) === true) { console.log('fuuz-sim is up: ' + url); return 0; }
    await new Promise(r => setTimeout(r, 500));
  }
  console.error('fuuz-sim did not answer on ' + url + ' in 60 s' + (process.platform === 'win32' ? ': see its window' : ':\n' + (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').slice(-2000) : '')));
  return 1;
}

/* a port option's number, or the default when it is not given */
function portOption(options, name, dflt) {
  const v = options[name];
  if (v === undefined) { return dflt; }
  if (!/^\d{1,5}$/.test(v) || +v < 1 || +v > 65535) { throw Object.assign(new Error('--' + name + ' must be a port from 1 to 65535: ' + v), { code: 'USAGE' }); }
  return Number(v);
}

export async function main(options) {
  try { return await command(options); } catch (e) {
    if (e.code !== 'USAGE' && !String(e.code).startsWith('ERR_PARSE_ARGS')) { throw e; }
    console.error('fuuz-sim: ' + e.message + ' (fuuz-sim --help)');
    return 2;
  }
}

async function command({ home, runtimeDir, argv = [], exe = null }) {
  if (isScript(argv[0])) { await runScript(argv); return undefined; }
  const launch = selfLaunch(exe);
  if (argv[0] === 'open') { return openDashboard({ home, launch, argv: argv.slice(1) }); }
  if (argv[0] === 'install-shortcuts' || argv[0] === 'uninstall-shortcuts') {
    const { values: s } = parseArgs({ args: argv.slice(1), options: { desktop: { type: 'boolean' }, 'no-desktop': { type: 'boolean' } }, strict: true });
    fs.mkdirSync(home, { recursive: true });
    if (argv[0] === 'uninstall-shortcuts') {
      const r = uninstallShortcuts({ home, launch });
      console.log(r.removed.length ? 'removed:\n  ' + r.removed.join('\n  ') : 'no ' + APP_NAME + ' shortcuts to remove');
      return 0;
    }
    const r = installShortcuts({ home, launch, ...(s.desktop ? { desktop: true } : s['no-desktop'] ? { desktop: false } : {}) });
    console.log(APP_NAME + ' shortcuts (' + (r.made.length ? r.made.length + ' made or updated' : 'already up to date') + '):\n  ' + r.paths.filter(p => !/[\\/]icons$/.test(p)).join('\n  ') + '\nThey run: ' + [launch.command, ...launch.args, 'open'].join(' '));
    return 0;
  }
  const plantsDir = path.join(home, 'plants');
  fs.mkdirSync(home, { recursive: true });
  preparePlantsDir(runtimeDir, plantsDir);
  const roots = [runtimeDir, plantsDir];
  const sub = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'serve';
  const hint = '(start fuuz-sim, or pass --api <url>)';

  if (sub === 'mcp' || sub === 'mcp-config') {
    const { values: m } = parseArgs({ args: argv.slice(1), options: { 'api-port': { type: 'string' }, 'hub-port': { type: 'string' }, help: { type: 'boolean', short: 'h' } }, strict: true });
    const apiPort = portOption(m, 'api-port', 4851), hubPort = portOption(m, 'hub-port', 4880);
    if (sub === 'mcp-config' || m.help) { console.log(mcpConfigText(apiPort, hubPort)); return 0; }
    const hub = 'http://localhost:' + hubPort;
    /* stdout is the protocol from here on */
    console.log = console.info = console.debug = (...a) => process.stderr.write(a.join(' ') + '\n');
    await serveMcp({ base: { roots, writeRoot: plantsDir, api: 'http://localhost:' + apiPort, fetch: globalThis.fetch, prog: 'fuuz-sim', hint }, extraTools: { ...simTools({ hub }), ...fuuzTools({ hub }), ...scenarioTools({ hub }), ...historianTools({ hub }) }, extraInstructions: [SIM_INSTRUCTIONS, FUUZ_INSTRUCTIONS, SCENARIO_INSTRUCTIONS, HISTORIAN_INSTRUCTIONS].join('\n\n'), info: { name: 'fuuz-sim', title: APP_NAME, version: VERSION, description: TAGLINE + ': build, run and break simulated plants (OPC UA) for Fuuz' } });
    return 0;
  }
  if (sub === 'help') { console.log(cliHelp('fuuz-sim')); return 0; }
  if (sub !== 'serve') {
    if (!Object.hasOwn(COMMANDS, sub)) { console.error('fuuz-sim: unknown command ' + sub + ' (fuuz-sim --help)'); return 2; }
    return runCli(argv, { roots, writeRoot: plantsDir, prog: 'fuuz-sim', hint });
  }
  return serve({ home, runtimeDir, roots, plantsDir, exe, launch, argv: argv[0] === 'serve' ? argv.slice(1) : argv });
}

async function serve({ home, runtimeDir, roots, plantsDir, exe, launch, argv }) {
  const { values: o } = parseArgs({
    args: argv, allowPositionals: true, strict: true,
    options: {
      help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' }, 'no-open': { type: 'boolean' },
      plant: { type: 'string' }, size: { type: 'string' }, seed: { type: 'string' }, 'time-factor': { type: 'string' },
      port: { type: 'string' }, 'api-port': { type: 'string' }, 'opcua-port': { type: 'string' },
      'sims-dir': { type: 'string', multiple: true }, suite: { type: 'string', multiple: true }, 'no-shortcuts': { type: 'boolean' }, page: { type: 'string' }, 'cloud-port': { type: 'string' }
    }
  });
  if (o.version) { console.log(VERSION); return 0; }
  if (o.help) { console.log(HELP.replaceAll('<home>', home).replaceAll('<plants>', plantsDir)); return 0; }

  /* the log: stdout, and the last lines for the home page's Logs */
  const ring = [];
  const log = (...a) => { const line = new Date().toISOString() + ' ' + a.join(' '); console.log(line); ring.push(line); if (ring.length > 500) { ring.shift(); } };
  const ports = { console: portOption(o, 'port', 4880), api: portOption(o, 'api-port', 4851), opcua: portOption(o, 'opcua-port', 4850), cloud: portOption(o, 'cloud-port', null) };

  /* the dashboard's port first: when a Fuuz Kōjō already has it, show that one instead of starting half of a second */
  let ui = null, remote = () => null;
  const front = http.createServer((q, r) => {
    if (ui) { ui.emit('request', q, r); return; }
    r.writeHead(503, { 'content-type': 'application/json', 'retry-after': '1' }); r.end(JSON.stringify({ app: 'fuuz-sim', starting: true, error: APP_NAME + ' is starting' }));
  });
  const uiFront = await listen(front, ports.console, 'console', { remote: () => remote() }).catch(async e => {
    let up = await hubUp(ports.console);
    for (let i = 0; i < 60 && up === 'starting'; i++) { await new Promise(r => setTimeout(r, 500)); up = await hubUp(ports.console); }
    if (up !== true || o['no-open']) { throw e; }
    return null;
  });
  if (!uiFront) {
    const url = 'http://localhost:' + ports.console;
    console.log(APP_NAME + ' is already running: ' + url);
    openBrowser(url + (o.page ? '/#/' + o.page.replace(/^[#/]+/, '') : ''));
    return 0;
  }

  /* the plant engine: OPC UA, the sim, the control API. When it cannot start (a port in use), the
     dashboard still comes up and says why, so the shortcut always lands somewhere useful. */
  let opcua = null, sim = null, api = null, apiFront = null, engineError = null;
  try {
    opcua = new PlantOpcua({ port: ports.opcua, altHosts: ['localhost', '127.0.0.1', 'host.docker.internal'], log });
    try { await opcua.start(); } catch (e) { throw new Error('OPC UA did not start on port ' + ports.opcua + ': ' + e.message + ' (another program uses it? start fuuz-sim with --opcua-port)'); }
    sim = new LiveSim({
      plantRoot: roots, stateFile: path.join(home, 'plant.json'), opcua, qdbHttp: null, log,
      defaults: { type: o.plant || null, size: (o.size || 'S').toUpperCase(), seed: o.seed ?? 20261004, timeFactor: o['time-factor'] || 1 }
    });
    await sim.startup();
    sim.start();
    /* --plant on a home that already has a saved selection: apply it anyway */
    if (o.plant && sim.health().plant?.type !== o.plant) { await sim.apply({ type: o.plant, size: (o.size || 'S').toUpperCase(), ...(o.seed ? { seed: Number(o.seed) } : {}) }); }
    api = createApi(sim);
    apiFront = await listen(api, ports.api, 'api');
  } catch (e) {
    engineError = e.message;
    log('[fuuz-sim] the plant engine is not running: ' + engineError);
    try { await sim?.shutdown(); } catch { /* not started */ }
    try { await opcua?.stop(); } catch { /* not started */ }
    sim = null; opcua = null;
    api = http.createServer((q, r) => { r.writeHead(503, { 'content-type': 'application/json' }); r.end(JSON.stringify({ error: 'the plant engine is not running: ' + engineError })); });
  }

  /* the dashboard: the engine and the suite's simulators */
  const simsDirs = [path.join(home, 'sims'), ...(o['sims-dir'] || []), ...(process.env.FUUZ_SIM_SIMS_DIRS || '').split(path.delimiter)].filter(Boolean).map(d => path.resolve(d));
  fs.mkdirSync(simsDirs[0], { recursive: true });
  const runtime = process.env.FUUZ_SIM_NODE ? { command: process.env.FUUZ_SIM_NODE, args: [] } : { command: exe || process.execPath, args: [] };
  /* a fuuz-plant-sim checkout whose sims/apps run in place of the installed releases: --suite, FUUZ_SIM_SUITE, or Settings */
  const suites = () => [...(o.suite || []), ...(process.env.FUUZ_SIM_SUITE || '').split(path.delimiter), settings.get().suiteDir].filter(Boolean).map(d => path.resolve(d));
  const manager = new SimManager({ home, roots: [...new Set(simsDirs)], suites, runtime, enginePorts: { 'OPC UA': ports.opcua, 'control API': ports.api, dashboard: ports.console }, log, portMap: id => settings.simPorts(id), remember: IN_DOCKER });
  /* the Scenarios page: built-in and imported scenarios, run against the simulators' and the engine's control APIs */
  const scenarioRunner = new ScenarioRunner({ store: scenarioStore({ home }), manager, engine: { base: 'http://127.0.0.1:' + ports.api, up: () => !!sim }, log });
  let stop = () => {};
  let iconPng = null;
  const settings = hubSettings(home, { log });
  remote = () => settings.get().tailscaleName;
  /* the cloud tunnel: its own listener on 127.0.0.1, only while a simulator is exposed (cloud.mjs) */
  const cloud = cloudManager({ home, sims: () => manager.sims(), log, runtime, port: ports.cloud });
  const { compose: gatewayCompose, ...gatewayLink } = releasedGateway(GATEWAY_COMPOSE, VERSION);
  /* a container's own host name is a random id that nothing else can look up */
  const endpointUrl = () => (IN_DOCKER ? opcua.endpointUrl.replace(/\/\/[^:/]+/, '//localhost') : opcua.endpointUrl);
  const hub = {
    html: hubPage(),
    icon: () => (iconPng ??= png(64, { markOnly: true })), /* the browser tab's icon: the Fuuz mark */
    api: hubApi({
      release: releaseInstaller({ home, manager, source: () => settings.get().releaseSource || defaultReleaseSource(VERSION), version: VERSION, log }),
      manager, settings, cloud, tenant: tenantStatus({ home }), scenarios: scenarioApi({ store: scenarioRunner.store, runner: scenarioRunner }),
      setup: { check: cachedCheck(() => gatewayCheck()), simStatus: sim => simFuuzStatus(sim), compose: gatewayCompose, brokerCompose: BROKER_COMPOSE, info: { gatewayInfo: { ...GATEWAY, ...gatewayLink, uiUrl: gatewayPage(), download: '/api/hub/gateway/docker-compose.yml' }, commands: GATEWAY_COMMANDS } }, urls: urlChecker(), version: VERSION, appName: APP_NAME, quit: () => stop('quit from the dashboard'),
      mcp: () => ({ ...mcpSetup(mcpLaunch(ports.api, ports.console)), protocolVersions: [...MODERN_VERSIONS, ...PROTOCOL_VERSIONS], extensions: [SKILLS_EXTENSION],
        tools: Object.entries({ ...TOOLS, ...simTools(), ...fuuzTools(), ...scenarioTools(), ...historianTools() }).map(([name, t]) => ({ name, description: t.description, readOnly: !!t.annotations?.readOnlyHint })),
        skills: loadSkills(DEFAULT_SKILLS).map(k => ({ name: k.name, uri: k.uri, description: k.frontmatter.description, body: k.body })) }),
      logs: () => ring.slice(),
      about: () => ({ home, plantsDir, exe: exe || null, node: process.version, platform: process.platform + '-' + process.arch, ports, log: process.platform === 'win32' ? null : path.join(home, 'fuuz-sim.log') }),
      engine: () => (sim ? { running: true, plant: sim.health().plant, plantError: sim.plantError, problems: plantProblems(roots), opcua: endpointUrl(), api: 'http://localhost:' + ports.api, console: 'http://localhost:' + ports.console + '/console' }
        : { running: false, error: engineError, ports })
    })
  };
  /* from here on a stop signal ends everything in order */
  let ended;
  const end = new Promise(r => { ended = r; });
  let stopping = false;
  stop = async sig => {
    if (stopping) { return; }
    stopping = true;
    log('[fuuz-sim] ' + sig + ': saving and stopping');
    clearInterval(trimmer);
    try { await scenarioRunner.stopAll(); } catch (e) { log('[fuuz-sim] ' + e.message); }
    try { await cloud.shutdown(); } catch (e) { log('[fuuz-sim] ' + e.message); }
    try { await manager.stopAll(); } catch (e) { log('[fuuz-sim] ' + e.message); }
    try { await sim?.shutdown(); } catch (e) { log('[fuuz-sim] ' + e.message); }
    uiFront.close(); apiFront?.close();
    try { await opcua?.stop(); } catch { /* exiting */ }
    ended(0);
    setTimeout(() => process.exit(0), 500).unref();
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
  /* Windows: the console window closed */
  process.on('SIGHUP', () => stop('SIGHUP'));
  /* output nobody reads any more (EPIPE): unhandled, logging it would write, and fail, again for ever */
  for (const out of [process.stdout, process.stderr]) { out.on('error', () => {}); }
  process.on('uncaughtException', e => log('[fuuz-sim] uncaught: ' + (e.stack || e.message)));
  process.on('unhandledRejection', e => log('[fuuz-sim] unhandled rejection: ' + (e?.stack || e)));
  /* logs stay small while everything runs for days */
  const trimmer = setInterval(() => { manager.trimLogs(); trimLog(path.join(home, 'fuuz-sim.log')); trimLog(cloud.logFile); }, 60000);
  trimmer.unref();

  /* what a crash left: a half-done install, simulators still running */
  await recoverInstalls({ home, log });
  try { manager.adopt(); } catch (e) { log('[fuuz-sim] could not check for simulators still running: ' + e.message); }
  ui = consoleServer({ uiDir: path.join(runtimeDir, 'ui'), api, hub, licences: { '/license.txt': path.join(runtimeDir, 'LICENSE.txt'), '/third-party-notices.txt': path.join(runtimeDir, 'THIRD_PARTY_NOTICES.txt') } });
  /* simulators kept exposed (Keep after quit) start again, so their Fuuz connections keep working */
  for (const id of await cloud.init()) {
    manager.start(id).then(r => { if (r?.started !== false) { log('[cloud] started ' + id + ': it is kept exposed to Fuuz cloud'); } }).catch(e => log('[cloud] could not start ' + id + ' (kept exposed): ' + e.message));
  }
  /* in Docker the container restarts by itself (a reboot, an update): the simulators that were on come back with it */
  manager.startRemembered().catch(e => log('[hub] could not start the simulators that were on: ' + e.message));

  if (exe && !o['no-shortcuts'] && !process.env.FUUZ_SIM_NO_SHORTCUTS) {
    try {
      const r = shortcutsOnStart({ home, launch });
      if (r) { log('[fuuz-sim] made the ' + APP_NAME + ' shortcuts: ' + r.paths.filter(p => !/[\\/]icons$/.test(p)).join(', ') + ' (fuuz-sim uninstall-shortcuts removes them)'); }
    } catch (e) { log('[fuuz-sim] could not make the shortcuts: ' + e.message); }
  }

  const consoleUrl = 'http://localhost:' + ports.console;
  const h = sim ? sim.health() : {};
  console.log('\n  ' + APP_NAME + ' (fuuz-sim ' + VERSION + ')\n  dashboard    ' + consoleUrl + '\n  console      ' + consoleUrl + '/console\n  OPC UA       ' + (opcua ? endpointUrl() : 'NOT RUNNING: ' + engineError) + '\n  control API  http://localhost:' + ports.api +
    '\n  plant        ' + (h.plant ? h.plant.type + ' ' + h.plant.size : 'none yet: pick one in the console') + '\n  your plants  ' + plantsDir + '\n  data         ' + home + '\n  AI assistant fuuz-sim mcp-config\n\n  Ctrl+C stops it.\n');
  if (!o['no-open']) { openBrowser(consoleUrl + (o.page ? '/#/' + o.page.replace(/^[#/]+/, '') : '')); }

  return end;
}

/* `node dist/runtime/app.cjs` while developing: the runtime folder is this file's folder */
if (typeof require !== 'undefined' && require.main === module) {
  const home = process.env.FUUZ_SIM_HOME || path.join(__dirname, '..', 'home');
  main({ home, runtimeDir: __dirname, argv: process.argv.slice(2) }).then(c => { process.exitCode = c; }, e => { console.error(e.message); process.exit(1); });
}
