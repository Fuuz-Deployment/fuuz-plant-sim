/*
 * sim-tools.mjs: the MCP tools for the suite's simulators: list, start, stop, install; the live values and logs of
 * any of them; and check_connection, which follows the data from a simulator to Fuuz and says where it stops.
 *
 * They ask the running Fuuz Kōjō (its hub API), which already checks Docker, the gateway, the broker and the tenants
 * for its setup wizard, and the simulators' control API (sims/core/API.md). check_connection looks only at Kōjō's own
 * simulators, their ports on this computer, its gateway, broker, tunnel and tenants: it never scans a network.
 */
import { canConnect } from './hub.mjs';
import { READ, WRITE, obj, str, int, fail, isUp, matcher, callJson, hubCall } from './hub-call.mjs';

const SIM = str('Simulator id (list_simulators)');
const ENGINE = 'engine';
/* the device faults (sims/core/src/faults.ts) that end all data; the others only slow it down or break some of it */
const STOPPING_FAULTS = ['powerOff', 'commLoss', 'refuse', 'notRunning'];
/* protocols whose clients stay connected. The rest (HTTP, labels, the scale) connect for each request, so no connection now says nothing */
const STAYS_CONNECTED = /OPC UA|Modbus|S7comm|EtherNet|Open Protocol/;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const mb = n => Math.round(n / 1e5) / 10;

export const SIM_INSTRUCTIONS = 'Simulators: besides the plant engine, Fuuz Kōjō runs ready-made simulators (OPC UA, Modbus, S7, MQTT, SAP and others), see list_simulators. Install one only after the user agreed. When data does not reach Fuuz, or a dashboard is empty, call check_connection first: it says where the data stops and how to fix it. Give the user the fix; do not run commands from it unless they ask.';

const step = (name, status, detail, fix) => ({ step: name, status, detail, ...(fix ? { fix } : {}) });
const needText = n => (n.kind === 'broker' ? 'the MQTT broker on port ' + n.port : 'the address ' + n.ip + ' on this computer') + ' (add it: ' + needFix(n) + ')';
/* joined with ; so that a network that exists already does not stop the rest, and Windows PowerShell 5 takes it */
const needFix = n => (n.up || n.add).replaceAll('\n', ' ; ') + (n.up && n.file ? ', in the folder with ' + n.file + ' (Setup in Fuuz Kōjō has the file)' : '');

/* the gateway on this computer, from the setup wizard's check */
function gatewayStep({ gateway: g, gatewayInfo: info, commands: cmd }, { readers = 0, tunnel = false } = {}) {
  const stopped = (detail, fix) => step('gateway', 'broken', detail, fix + '. If your gateway runs on another computer, check it there');
  if (g.ui.up) { return step('gateway', 'ok', 'the gateway answers at ' + info.uiUrl + ', where you see whether it is paired with the right tenant'); }
  if (g.container?.running) { return step('gateway', 'warning', 'the gateway container runs, but its page ' + info.uiUrl + ' does not answer: it may still be starting', 'wait a minute; then look at its log: ' + cmd.logs); }
  if (readers) { return step('gateway', 'unknown', 'no gateway answers on this computer, but something reads the simulator'); }
  if (tunnel) { return step('gateway', 'unknown', 'no gateway answers on this computer; the cloud tunnel needs none'); }
  if (!g.docker.installed) { return stopped('Docker is not installed, so the gateway cannot run here', 'install Docker Desktop (Docker Engine on Linux) and follow Setup in Fuuz Kōjō, or use the cloud tunnel'); }
  if (/permission denied/i.test(g.docker.error)) { return stopped('no gateway answers at ' + info.uiUrl + ', and Fuuz Kōjō may not ask Docker why (permission denied)', 'add this user to the docker group, sign in again, and start Fuuz Kōjō again'); }
  if (!g.docker.running) { return stopped('Docker is not running, so the gateway is not either', 'start Docker and wait until it is running'); }
  if (!g.network) { return stopped('the Docker network ' + info.network + ' does not exist', cmd.network + ' ; ' + cmd.up); }
  if (g.container.status === 'missing') { return stopped('the gateway is not set up on this computer', 'in the folder with its docker-compose.yml (Setup in Fuuz Kōjō has the file): ' + cmd.up); }
  return stopped('the gateway is ' + g.container.status, info.inDocker ? 'docker compose -f kojo.compose.yml up -d' : cmd.up + ' ; its log says why it stopped: ' + cmd.logs);
}

/* never broken: a gateway may read the simulator without the tunnel */
function tunnelStep({ listener, provider: p, base, totals }) {
  const page = 'if Fuuz should read it through the tunnel, see the Cloud page of Fuuz Kōjō';
  if (!listener.running) { return step('cloud tunnel', 'warning', 'the simulator is exposed, but the tunnel listener does not run', page); }
  if (!p.public || !p.connected || !base) { return step('cloud tunnel', 'warning', 'the simulator is exposed, but Fuuz cloud cannot reach it: ' + (p.error || p.note || (base ? 'the tunnel is ' + p.state : 'it has no public address')), page); }
  return step('cloud tunnel', 'ok', 'the tunnel is connected at ' + base + ' (' + totals.ok + ' requests answered, ' + totals.refused + ' refused)');
}

/* Kōjō uses the API key only to look at the tenant; a paired gateway sends data without it, so nothing here is broken */
function tenantStep(t) {
  if (!t) { return step('Fuuz tenant', 'warning', 'no Fuuz tenant is connected in Fuuz Kōjō, so the package cannot be checked', 'add the tenant in Fuuz Kōjō (Tenants), with an API key'); }
  if (t.status.connected) { return step('Fuuz tenant', 'ok', t.name + ' (' + t.host + ') answers'); }
  if (t.status.error) { return step('Fuuz tenant', 'warning', t.status.error + '. Only Fuuz Kōjō\'s package check needs this; a paired gateway sends data without it', 'check the API key, the host and the API URL on the Tenants page'); }
  if (t.hasApiKey) { return step('Fuuz tenant', 'unknown', t.name + ' has not answered yet: check again'); }
  return step('Fuuz tenant', 'unknown', 'no API key for ' + t.name + ', so Fuuz Kōjō cannot check its packages', 'optional: save an API key on the Tenants page');
}

function packageStep({ package: name, packageVersion, installUrl, packageManagementUrl, status: p }, tenant) {
  const what = name + ' ' + packageVersion, how = 'install it from ' + installUrl + ' in ' + (packageManagementUrl || 'Package Management') + ', then restart the gateway';
  if (p.state === 'failed') { return step('Fuuz package', 'broken', 'the last installation of ' + what + ' failed: ' + p.error, 'see Package Management in Fuuz, fix it and install again'); }
  if (p.state === 'not-installed') { return step('Fuuz package', 'broken', what + ' is not installed in ' + tenant.name, how); }
  if (p.state === 'installing') { return step('Fuuz package', 'warning', what + ' is being installed', 'wait until it is done, then restart the gateway'); }
  if (p.updateAvailable) { return step('Fuuz package', 'warning', name + ' ' + p.installed + ' is installed; the simulator ships ' + p.expected, how); }
  if (p.state === 'installed') { return step('Fuuz package', 'ok', name + ' ' + p.installed + ' is installed'); }
  return step('Fuuz package', 'unknown', 'cannot see whether ' + what + ' is installed');
}

/* pages: one per instance, { id, clients, failed, protocol }; who reads each of them now */
function readingStep(pages, { readers, publisher, tunnel, portsMoved, restart }) {
  const unread = pages.filter(p => !p.clients).map(p => p.id);
  if (readers && unread.length) { return step('reading', 'warning', 'nothing reads ' + unread.join(', ') + ' now; ' + pages.filter(p => p.clients).map(p => p.id).join(', ') + ' is read', 'if Fuuz should read all of them, check their devices in Fuuz'); }
  if (readers) { return step('reading', 'ok', readers + ' connection' + (readers === 1 ? ' reads' : 's read') + ' it now (the gateway, or another client)'); }
  if (publisher) { return step('reading', 'unknown', 'it publishes to the MQTT broker, and Fuuz reads it there, so the simulator cannot see who reads it'); }
  if (pages.every(p => p.failed)) { return step('reading', 'unknown', 'it does not report who reads it'); }
  if (tunnel || !pages.some(p => STAYS_CONNECTED.test(p.protocol))) { return step('reading', 'unknown', 'no connection at this moment; its clients connect only while they ask'); }
  if (portsMoved.length) { return step('reading', 'broken', 'nothing reads it now, and Fuuz Kōjō moved ' + portsMoved.map(m => 'port ' + m.from + ' to ' + m.to).join(', '), 'set the new port on its device in Fuuz, then restart the gateway (' + restart + ')'); }
  return step('reading', 'broken', 'nothing reads it now', 'restart the gateway, which loads new devices only when it starts (' + restart + '). If that does not help: is the gateway paired with this tenant, is the simulator\'s device in Fuuz enabled and on this gateway, and does this computer\'s firewall allow the simulator\'s port?');
}

function verdict(title, steps, readers) {
  const at = steps.find(x => x.status === 'broken');
  if (at) { return { works: false, stopsAt: at.step, summary: title + ': ' + at.detail, fix: at.fix }; }
  const warning = steps.find(x => x.status === 'warning');
  const summary = readers ? 'something reads it, and nothing Fuuz Kōjō can see is broken. If a dashboard is still empty, check the Plant Simulators role and that the gateway is paired with this tenant'
    : 'nothing Fuuz Kōjō can see is broken, but it cannot see whether the data arrives: look at the dashboard in Fuuz';
  return { works: readers ? true : null, stopsAt: null, summary: title + ': ' + summary + (warning ? '. Note: ' + warning.detail : ''), fix: warning?.fix || null };
}

export function simTools({ hub = 'http://localhost:4880', fetch = globalThis.fetch, connect = canConnect, pollMs = 1000, waitMs = 45000 } = {}) {
  const call = hubCall(hub, fetch), enc = encodeURIComponent;
  /* the defaults are for an app that still runs the version before an update */
  const sims = async (query = '') => (await call('sims' + query)).sims.map(s => ({ hosts: ['127.0.0.1'], instances: [], ...s }));
  const find = (list, id) => { const s = list.find(x => x.id === id); if (!s) { throw fail('NOT_FOUND', 'no simulator ' + id + ' is installed (list_simulators)'); } return s; };
  const logLines = async id => (await call('sims/' + enc(id) + '/log')).text.split(/\r?\n/).filter(l => l.trim());
  /* the end of what the last start wrote, without stack traces, for a message */
  async function logEnd(id) {
    const lines = await logLines(id).catch(() => []);
    const end = lines.slice(lines.findLastIndex(l => l.startsWith('--- ')) + 1).filter(l => !/^\s+at /.test(l)).slice(-6).join(' | ').slice(0, 1200);
    return end ? '. Its log ends with: ' + end : '';
  }
  /* look(late) until it returns something; late: the time is up, so it must */
  async function poll(look) {
    for (const end = Date.now() + waitMs; ;) {
      const r = await look(Date.now() > end);
      if (r) { return r; }
      await sleep(pollMs);
    }
  }
  /* its ports that something listens on (open), or nothing does */
  async function portsWhere(s, open) {
    const up = await Promise.all(s.ports.map(async p => (await Promise.all(s.hosts.map(h => connect(h, p)))).some(Boolean)));
    return s.ports.filter((_, i) => up[i] === open);
  }

  /* a running simulator's control API: (path) → JSON */
  function simApi(s, instance) {
    if (!isUp(s)) { throw fail('NOT_RUNNING', s.title + ' is ' + s.state + ': start it with start_simulator'); }
    const one = s.instances.find(i => i.id === instance);
    if (instance && !one) { throw fail('NOT_FOUND', s.id + (s.instances.length ? ' has the instances ' + s.instances.map(i => i.id).join(', ') : ' has no instances') + ', not ' + instance); }
    const base = 'http://127.0.0.1:' + (one || s).ui;
    return p => callJson(fetch, base + p, s.title + ' does not answer at ' + base, { timeoutMs: 8000 });
  }

  const missing = s => s.setupNeeds.filter(n => !n.ok);
  const brief = s => ({
    id: s.id, title: s.title, state: s.state, version: s.version || undefined, page: s.ui ? s.uiUrl : undefined, ports: s.ports, ...(s.instances.length ? { instances: s.instances.map(i => i.id) } : {}),
    ...(s.error ? { error: s.error } : {}), ...(s.clashes.length ? { sharesPorts: s.clashes.map(c => c.port + ' with ' + c.with.join(', ')) } : {}),
    ...(missing(s).length ? { needsFirst: missing(s).map(needText) } : {}), tenant: s.tenant?.name
  });

  /* ── check_connection ── */

  async function stoppedStep(s) {
    const start = 'start_simulator ' + s.id, needs = missing(s).map(needText).join(' and ');
    if (s.state === 'starting' || s.state === 'preparing') { return step('simulator', 'warning', 'it is ' + s.state, 'wait a minute and check again'); }
    if (s.error) { return step('simulator', 'broken', s.error, 'do what the message says, or install it again (install_simulator)'); }
    const taken = await portsWhere(s, true), others = s.clashes.filter(c => taken.includes(c.port)).flatMap(c => c.with);
    if (taken.length) { return step('simulator', 'broken', 'it is ' + s.state + ', and another program uses its port ' + taken.join(', ') + (others.length ? ' (possibly ' + [...new Set(others)].join(', ') + ')' : ''), 'stop that program, then ' + start); }
    const why = s.state === 'failed' ? 'it stopped with an error' + await logEnd(s.id) : 'it is stopped';
    return step('simulator', 'broken', why, s.privileged?.message || (needs ? 'it needs ' + needs + '; then ' : s.state === 'failed' ? 'fix what the log says, then ' : '') + start);
  }

  /* what one instance says of itself; failed: it does not answer like a simulator */
  async function readPage(s, id) {
    const api = simApi(s, id), soft = p => api(p).catch(() => null);
    const [status, device, faults, meta] = await Promise.all(['/api/fuuz/status', '/api/device', '/api/faults', '/api/meta'].map(soft));
    return { id: id || s.id, clients: status?.clients || 0, publisher: !!status?.publisher, failed: !status, device: typeof device?.running === 'boolean' ? device : null, faults: faults?.active?.filter(f => f.target === 'device') || [], protocol: meta?.app?.protocol };
  }

  function simulationStep(s, pages) {
    if (pages.every(p => !p.device)) {
      if (s.state === 'running') { return step('simulation', 'unknown', 'it does not report its state'); }
      return step('simulation', 'warning', 'something answers on its page port, but not like a simulator: another program may have the port');
    }
    const at = p => (pages.length > 1 ? p.id + ': ' : ''), name = f => 'the fault ' + f.type + ' is active on the device';
    const stops = pages.flatMap(p => {
      const faults = p.faults.filter(f => STOPPING_FAULTS.includes(f.type));
      if (faults.length) { return faults.map(f => at(p) + name(f)); }
      return p.device?.running === false ? [at(p) + 'the controller is stopped'] : [];
    });
    const slows = pages.flatMap(p => p.faults.map(f => at(p) + name(f)));
    const fix = 'clear it or set it to run on the simulator\'s page ' + s.uiUrl + ', or stop the scenario that caused it (scenario_runs, stop_scenario)';
    if (stops.length) { return step('simulation', 'broken', stops.join('; '), fix); }
    if (slows.length) { return step('simulation', 'warning', slows.join('; ') + ', which disturbs the data but does not stop it', fix); }
    return step('simulation', 'ok', 'it produces data and no device fault is active');
  }

  async function runningSteps(s, pages, readers) {
    const steps = [step('simulator', 'ok', 'it runs (' + s.uiUrl + ')')], needs = missing(s);
    if (needs.length) { steps.push(step('needs', 'broken', 'it needs ' + needs.map(needText).join(' and '), needs.map(needFix).join(' ; '))); }
    steps.push(simulationStep(s, pages));
    if (readers) { return steps; } /* a connected client shows that the ports work; some devices take one client only, so leave them alone */
    let shut = await portsWhere(s, false);
    if (shut.length) { await sleep(3 * pollMs); shut = await portsWhere(s, false); } /* its page answers a moment before its other ports */
    if (shut.length) { steps.push(step('ports', 'broken', 'nothing listens on port ' + shut.join(', '), 'if it has just started, wait a minute and check again. Otherwise look at simulator_log ' + s.id + ', then stop_simulator and start_simulator')); }
    else { steps.push(step('ports', 'ok', 'it listens on ' + s.ports.join(', '))); }
    return steps;
  }

  async function checkSim(s, { setup, tenants, cloud }) {
    const up = isUp(s), tenant = tenants.find(t => t.id === s.tenant?.id), tunnel = !!cloud?.sims.find(x => x.id === s.id)?.exposed;
    const pages = up ? await Promise.all((s.instances.length ? s.instances : [{}]).map(i => readPage(s, i.id))) : [];
    const readers = pages.reduce((n, p) => n + p.clients, 0), publisher = s.needs.includes('broker') || pages.some(p => p.publisher);
    const steps = [
      ...(up ? await runningSteps(s, pages, readers) : [await stoppedStep(s)]),
      gatewayStep(setup, { readers, tunnel }), ...(tunnel ? [tunnelStep(cloud)] : []),
      tenantStep(tenant), ...(tenant && s.fuuz?.package ? [packageStep(s.fuuz, tenant)] : []),
      ...(up ? [readingStep(pages, { readers, publisher, tunnel, portsMoved: s.portsMoved, restart: setup.commands.restart })] : [])
    ];
    return { simulator: s.id, ...verdict(s.title, steps, readers), steps };
  }

  function engineSteps(e) {
    if (!e.running) { return [step('plant engine', 'broken', 'it does not run: ' + e.error, 'another program may use its port; start Fuuz Kōjō again, with --opcua-port or --api-port to move it')]; }
    if (!e.plant) { return [step('plant engine', 'broken', 'it runs, but no plant is started', 'start_plant')]; }
    return [step('plant engine', 'ok', 'it runs ' + e.plant.type + ' (size ' + e.plant.size + ')')];
  }
  async function checkEngine({ engine: e }, { setup }) {
    const steps = engineSteps(e), o = e.plant ? await callJson(fetch, e.api + '/opcua', '').catch(() => null) : null, readers = o?.sessions || 0;
    if (e.plant) { steps.push(o?.listening ? step('ports', 'ok', 'OPC UA listens at ' + e.opcua) : step('ports', 'broken', 'its OPC UA server does not listen', 'start Fuuz Kōjō again')); }
    steps.push(gatewayStep(setup, { readers }));
    if (e.plant) { steps.push(readers ? step('reading', 'ok', readers + ' OPC UA client' + (readers === 1 ? ' is' : 's are') + ' connected') : step('reading', 'broken', 'no OPC UA client is connected', 'point an OPC UA connection of the gateway at ' + e.opcua + ' (from a gateway in Docker: host.docker.internal instead of the host name)')); }
    return { simulator: ENGINE, ...verdict('Plant engine', steps, readers), steps };
  }

  /* ── the tools ── */
  return {
    check_connection: {
      description: 'Why does data not arrive in Fuuz? Follows a simulator\'s data step by step to the gateway and the Fuuz tenant, and says where it stops and how to fix it. Without simulator: a short answer for everything that runs or failed. Checks only Fuuz Kōjō\'s own connections and changes nothing.',
      inputSchema: obj({ simulator: str('Simulator id (list_simulators), or engine for the plant engine') }), annotations: { ...READ, openWorldHint: true },
      run: async a => {
        /* refresh: what the user just changed counts, not an answer of a minute ago */
        const [list, setup, cloud, info] = await Promise.all([sims('?refresh=1'), call('setup?refresh=1'), call('cloud').catch(() => null), call('info')]);
        const { tenants } = await call('tenants'); /* after the refresh, which read them again */
        const all = { setup, tenants, cloud };
        if (a.simulator === ENGINE) { return checkEngine(info, all); }
        if (a.simulator) { return checkSim(find(list, a.simulator), all); }
        const picked = list.filter(s => s.state !== 'stopped');
        const results = await Promise.all([...picked.map(s => checkSim(s, all)), ...(info.engine.plant || !info.engine.running ? [checkEngine(info, all)] : [])]);
        const out = { stopped: list.length - picked.length, checked: results.map(({ steps, ...r }) => r) };
        return results.length ? { ...out, more: 'check_connection with a simulator shows every step' }
          : { ...out, note: 'No simulator and no plant runs, so there is no data to send: start_simulator or start_plant.', gateway: gatewayStep(setup) };
      }
    },
    list_simulators: {
      description: 'The simulators in Fuuz Kōjō: id, title, state (running, stopped, starting, failed, running-elsewhere), page, ports, instances, and what one needs before it can work. With available: also the ones that can be installed or updated from the release.',
      inputSchema: obj({ available: { type: 'boolean', description: 'Also list what can be installed or updated (asks the release page)' } }), annotations: READ,
      run: async a => {
        const out = { installed: (await sims()).map(brief) };
        if (!a.available) { return out; }
        const r = await call('release');
        return { ...out, release: r.suite, ...(r.error ? { releaseError: r.error } : {}),
          available: r.sims.filter(e => !e.installed).map(e => ({ id: e.id, title: e.title, version: e.version, downloadMB: mb(e.size) })),
          updates: r.sims.filter(e => e.update).map(e => ({ id: e.id, from: e.installed.version, to: e.version, downloadMB: mb(e.size) })) };
      }
    },
    start_simulator: {
      description: 'Turn on an installed simulator and wait until it runs. When it does not start, the answer has the end of its log.',
      inputSchema: obj({ simulator: SIM }, ['simulator']), annotations: { ...WRITE, idempotentHint: true },
      run: async a => {
        const before = find(await sims(), a.simulator);
        if (isUp(before)) { return { ...brief(before), note: 'it was already running' }; }
        const r = await call('sims/' + enc(a.simulator) + '/start', { body: {}, timeoutMs: 60000 });
        return poll(async late => {
          const s = find(await sims(), a.simulator), now = brief(s);
          if (isUp(s)) { return now; }
          /* a checkout that is being prepared is stopped for a moment before it starts */
          if (s.state === 'failed' || (s.state === 'stopped' && !r.preparing)) { throw fail('FAILED', s.title + ' did not start' + (now.needsFirst ? '. It needs ' + now.needsFirst.join(' and ') : '') + await logEnd(s.id)); }
          return late && { ...now, note: r.preparing ? 'Fuuz Kōjō prepares it first (' + r.needs.join(', ') + '), which takes some minutes: look again with list_simulators' : 'it is still starting: look again with list_simulators' };
        });
      }
    },
    stop_simulator: {
      description: 'Turn off a running simulator. Fuuz gets no more data from it, and a scenario that uses it fails, so do it only when the user asked for it. Its settings are kept.',
      inputSchema: obj({ simulator: SIM }, ['simulator']), annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
      run: async a => {
        const s = find(await sims(), a.simulator);
        if (s.state === 'running-elsewhere') { throw fail('FAILED', s.title + ' was started outside Fuuz Kōjō, so it cannot be stopped here: stop it where it was started'); }
        const r = await call('sims/' + enc(a.simulator) + '/stop', { body: {} });
        return { id: s.id, title: s.title, state: 'stopped', ...(r.stopped ? {} : { note: 'it was not running' }) };
      }
    },
    install_simulator: {
      description: 'Install a simulator from the release, or update it. Always ask the user first: without confirmed it installs nothing and returns what it would download, to show the user. Set confirmed only after the user said yes to this simulator.',
      inputSchema: obj({ simulator: str('Simulator id (list_simulators with available)'), confirmed: { type: 'boolean', description: 'The user agreed to install this simulator' } }, ['simulator']), annotations: { ...WRITE, idempotentHint: true, openWorldHint: true },
      run: async a => {
        const entry = async () => {
          const r = await call('release'), e = r.sims.find(x => x.id === a.simulator);
          if (!e) { throw fail(r.error ? 'FAILED' : 'NOT_FOUND', r.error || 'the release has no simulator ' + a.simulator + ' (list_simulators with available)'); }
          return { ...e, source: r.source.label };
        };
        const e = await entry(), broken = !!(await sims()).find(s => s.id === e.id)?.error;
        if (e.job?.active) { return { installed: false, id: e.id, stage: e.job.stage, note: 'it is being installed: look again with list_simulators' }; }
        if (e.installed?.from === 'suite') { return { installed: true, id: e.id, note: 'it runs from a source checkout' }; }
        if (e.installed && !e.update && !broken) { return { installed: true, id: e.id, version: e.installed.version, note: 'the newest version is installed already' }; }
        const what = { id: e.id, title: e.title, version: e.version, downloadMB: mb(e.size), source: e.source, ...(e.installed ? { replaces: e.installed.version } : {}), ...(e.needs.length ? { needs: e.needs } : {}) };
        if (!a.confirmed) { return { installed: false, askTheUser: 'Nothing is installed yet. Ask the user whether to ' + (e.installed ? 'replace the installed version of this simulator (it restarts if it runs)' : 'install this simulator') + ', then call again with confirmed.', would: what }; }
        await call('release/' + enc(e.id) + '/install', { body: {} });
        return poll(async late => {
          const { job } = await entry();
          if (job && !job.active) {
            if (job.error) { throw fail('FAILED', e.title + ': ' + job.error); }
            return { installed: true, ...what, next: 'start_simulator' };
          }
          return late && { installed: false, ...what, stage: job?.stage, note: 'it goes on in the background: look again with list_simulators' };
        });
      }
    },
    simulator_values: {
      description: 'The live values of a running simulator, whatever its protocol: its state, active faults and alarms, and its tags with value, unit and quality. For the plant engine use sim_status and get_machine; for the historian the historian tools.',
      inputSchema: obj({ simulator: SIM, instance: str('One controller of a simulator that runs several (instances in list_simulators); default the first'), search: str('Words that must all be in the tag id, name or description'), limit: int('At most this many tags (default 60)', 1, 1000) }, ['simulator']), annotations: READ,
      run: async a => {
        const s = find(await sims(), a.simulator);
        if (s.id === 'historian') { throw fail('USAGE', 'the historian has no live tags of its own: use historian_latest or historian_history'); }
        const api = simApi(s, a.instance);
        const [device, tags, faults, alarms] = await Promise.all([api('/api/device'), api('/api/tags'), api('/api/faults'), api('/api/alarms')]);
        const has = matcher(a.search), limit = a.limit || 60, hits = tags.filter(t => has(t.id, t.name, t.description));
        const short = v => (typeof v === 'string' && v.length > 200 ? v.slice(0, 200) + '…' : Array.isArray(v) && v.length > 20 ? [...v.slice(0, 20), '…'] : v);
        return {
          simulator: s.id, ...(s.instances.length ? { instance: a.instance || s.instances[0].id, instances: s.instances.map(i => i.id) } : {}),
          device: device.name, state: device.state, running: device.running, reachable: device.link?.up,
          faults: faults.active, alarms: alarms.active.slice(0, 50), tags: tags.length, matching: hits.length,
          values: hits.slice(0, limit).map(t => ({ id: t.id, ...(t.name && t.name !== t.id ? { name: t.name } : {}), value: short(t.value), ...(t.unit ? { unit: t.unit } : {}), ...(t.quality === 'good' ? {} : { quality: t.quality }), ...(t.writable ? { writable: true } : {}) })),
          ...(hits.length > limit ? { note: 'only the first ' + limit + ': use search or a higher limit' } : {})
        };
      }
    },
    simulator_log: {
      description: 'The log of a simulator, newest last: what its program wrote (also after it stopped or failed), or with protocol the messages it exchanged with its clients. Without simulator: Fuuz Kōjō\'s own log.',
      inputSchema: obj({ simulator: str('Simulator id; leave out for Fuuz Kōjō\'s own log'), instance: str('With protocol: one controller of a simulator that runs several'), protocol: { type: 'boolean', description: 'The decoded protocol messages instead (it must run)' }, search: str('Only lines with this text'), lines: int('How many (default 50)', 1, 500) }), annotations: READ,
      run: async a => {
        const n = a.lines || 50, has = l => !a.search || l.toLowerCase().includes(a.search.toLowerCase());
        if (!a.simulator) { return { log: 'Fuuz Kōjō', lines: (await call('log')).lines.filter(has).slice(-n) }; }
        const s = find(await sims(), a.simulator);
        if (a.protocol) {
          const log = await simApi(s, a.instance)('/api/log');
          return { simulator: s.id, state: s.state, lines: log.map(x => new Date(x.at).toISOString() + ' ' + [x.dir, x.client, x.summary].filter(Boolean).join(' ')).filter(has).slice(-n) };
        }
        return { simulator: s.id, state: s.state, ...(s.lastExit ? { lastExit: s.lastExit } : {}), lines: (await logLines(s.id)).filter(has).slice(-n) };
      }
    }
  };
}
