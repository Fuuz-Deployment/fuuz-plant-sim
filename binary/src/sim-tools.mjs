/*
 * sim-tools.mjs: the MCP tools for the suite's simulators: list, start, stop, install; the live values and logs of
 * any of them; and check_connection, which follows the data from a simulator to Fuuz and says where it stops.
 *
 * They ask the running Fuuz Kōjō (its hub API), which already checks Docker, the gateway, the broker and the tenants
 * for its setup wizard, and the simulators' control API (sims/core/API.md). check_connection looks only at Kōjō's own
 * simulators, their ports on this computer, its gateway, broker, tunnel and tenants: it never scans a network.
 */
import net from 'node:net';
import { READ, obj, str, int, fail, isUp, callJson, hubCall } from './hub-call.mjs';

const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const SIM = str('Simulator id (list_simulators)');
const ENGINE = 'engine';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const mb = n => Math.round(n / 1e5) / 10;
const tail = (text, n) => String(text || '').split(/\r?\n/).filter(l => l.trim()).slice(-n);
/* the end of a log for a summary: what the last start wrote, without stack traces */
const reason = lines => lines.slice(lines.findLastIndex(l => l.startsWith('--- ')) + 1).filter(l => !/^\s+at /.test(l)).slice(-6).join(' | ').slice(0, 1200);

export const SIM_INSTRUCTIONS = 'Simulators: besides the plant engine, Fuuz Kōjō runs ready-made simulators (OPC UA, Modbus, S7, MQTT, SAP and others). list_simulators shows them; start_simulator and stop_simulator turn one on or off; install_simulator downloads one, only after the user agreed. simulator_values reads the live tags, state, faults and alarms of a running one, simulator_log its log. When data does not reach Fuuz, or the user asks why a dashboard is empty, call check_connection first: it follows the path from the simulator to the gateway and the Fuuz tenant, and says where it stops and how to fix it. Give the user the fix; do not run commands from it unless they ask.';

const connects = (host, port, ms = 800) => new Promise(res => {
  const s = net.connect({ host, port });
  const done = v => { clearTimeout(t); s.destroy(); res(v); };
  const t = setTimeout(() => done(false), ms);
  s.once('connect', () => done(true)); s.once('error', () => done(false));
});

export function simTools({ hub = 'http://localhost:4880', fetch = globalThis.fetch, connect = connects, pollMs = 1000, waitMs = 45000 } = {}) {
  const call = hubCall(hub, fetch);
  const sims = async () => (await call('sims')).sims;
  const find = (list, id) => list.find(s => s.id === id) || (() => { throw fail('NOT_FOUND', 'no simulator ' + id + ' is installed (list_simulators)'); })();
  const enc = encodeURIComponent;
  const logTail = async (id, n) => tail((await call('sims/' + enc(id) + '/log')).text, n);

  /* a running simulator's control API: (path) → JSON */
  const simApi = (s, instance) => {
    if (!isUp(s)) { throw fail('NOT_RUNNING', s.title + ' is ' + s.state + ': start it with start_simulator'); }
    const many = s.instances || [], one = instance && many.find(i => i.id === instance);
    if (instance && !one) { throw fail('NOT_FOUND', s.id + (many.length ? ' has the instances ' + many.map(i => i.id).join(', ') : ' has no instances') + ', not ' + instance); }
    const base = 'http://127.0.0.1:' + (one ? one.ui : s.ui);
    return p => callJson(fetch, base + p, s.title + ' does not answer at ' + base, { timeoutMs: 8000 });
  };

  const brief = s => ({
    id: s.id, title: s.title, state: s.state, version: s.version || undefined, page: s.uiUrl, ports: s.ports, ...(s.instances?.length ? { instances: s.instances.map(i => i.id) } : {}),
    ...(s.error ? { error: s.error } : {}), ...(s.clashes?.length ? { sharesPorts: s.clashes.map(c => c.port + ' with ' + c.with.join(', ')) } : {}),
    ...(s.setupNeeds?.some(n => !n.ok) ? { needsFirst: s.setupNeeds.filter(n => !n.ok).map(needText) } : {}), tenant: s.tenant?.name
  });
  const needText = n => (n.kind === 'broker' ? 'the MQTT broker on port ' + n.port + ' (start it: ' + n.up.replace('\n', ' && ') + ')' : n.kind === 'loopback' ? 'the address ' + n.ip + ' on this computer (add it: ' + n.add + ')' : n.kind);

  /* ── check_connection ── */

  const step = (name, status, detail, fix) => ({ step: name, status, detail, ...(fix ? { fix } : {}) });

  /* the gateway on this computer, from the setup wizard's check */
  function gatewayStep(setup, tenant, { readers, tunnel }) {
    const g = setup.gateway, info = setup.gatewayInfo, cmd = setup.commands || {};
    const other = tenant?.gateway && tenant.gateway !== info?.name;
    if (!g) { return step('gateway', 'unknown', 'Fuuz Kōjō could not check the gateway'); }
    const up = g.container?.running;
    if (up && g.ui?.up !== false) { return step('gateway', 'ok', 'the gateway ' + info.name + ' is running' + (g.container.health ? ' (' + g.container.health + ')' : '') + '. Whether it is paired with the right tenant shows only on its page: ' + info.uiUrl); }
    if (up) { return step('gateway', 'warning', 'the gateway container runs, but its page ' + info.uiUrl + ' does not answer: it may still be starting', 'wait a minute; then look at its log: ' + cmd.logs); }
    if (tunnel) { return step('gateway', 'unknown', 'no gateway runs on this computer; the simulator is exposed through the cloud tunnel, which needs none'); }
    if (other) { return step('gateway', 'unknown', 'the tenant uses the gateway ' + tenant.gateway + ', which is not the one Fuuz Kōjō can check on this computer'); }
    if (readers) { return step('gateway', 'unknown', 'the gateway Fuuz Kōjō knows does not run on this computer, but something else reads the simulator'); }
    const [detail, fix] = !g.docker.installed ? ['Docker is not installed, so the gateway cannot run here', 'install Docker Desktop (Docker Engine on Linux), then follow Setup in Fuuz Kōjō; or use a gateway on another computer, or the cloud tunnel']
      : !g.docker.running ? ['Docker is not running, so the gateway is not either' + (g.docker.error ? ' (' + g.docker.error + ')' : ''), 'start Docker Desktop and wait until it says it is running']
        : g.network === false ? ['the Docker network ' + info.network + ' does not exist', cmd.network + ' and then ' + cmd.up]
          : g.container?.status === 'missing' ? ['the gateway is not set up on this computer', 'in the folder with its docker-compose.yml: ' + cmd.up + ' (Setup in Fuuz Kōjō has the file)']
            : ['the gateway is ' + (g.container?.status || 'not running'), info.inDocker ? 'docker compose -f kojo.compose.yml up -d' : cmd.up + ' ; its log says why it stopped: ' + cmd.logs];
    return step('gateway', 'broken', detail, fix);
  }

  function tunnelStep(cloud) {
    if (!cloud.listener?.running) { return step('cloud tunnel', 'broken', 'the simulator is exposed, but the tunnel listener does not run', 'turn it off and on again on the Cloud page of Fuuz Kōjō'); }
    const p = cloud.provider || {};
    if (!p.public) { return step('cloud tunnel', 'warning', 'the simulator is exposed, but the tunnel is ' + (p.state || 'off') + ' and not public, so Fuuz cloud cannot reach it' + (p.note ? ': ' + p.note : ''), 'only if a Fuuz cloud connector should read it: set the tunnel up on the Cloud page of Fuuz Kōjō'); }
    return step('cloud tunnel', 'ok', 'the tunnel answers at ' + (p.url || cloud.base) + ' (' + cloud.totals.ok + ' requests answered, ' + cloud.totals.refused + ' refused)');
  }

  /* the tenant and the simulator's package in it. Kōjō uses the API key only to look; the gateway does not need it */
  function tenantSteps(s, tenant) {
    if (!tenant) { return [step('Fuuz tenant', 'warning', 'no Fuuz tenant is connected in Fuuz Kōjō, so the package cannot be checked', 'add the tenant in Fuuz Kōjō (Tenants), with an API key')]; }
    const st = tenant.status || {}, out = [];
    if (st.connected) { out.push(step('Fuuz tenant', 'ok', tenant.name + ' (' + tenant.host + ') answers')); }
    else if (st.error) { out.push(step('Fuuz tenant', 'warning', st.error + '. Fuuz Kōjō uses this key only to check packages: a paired gateway sends data without it', /refused the API key/.test(st.error) ? 'make a new API key in Fuuz and save it on the Tenants page' : 'check the host, the API URL and the internet connection on the Tenants page')); }
    else { out.push(step('Fuuz tenant', 'unknown', tenant.name + ': ' + (tenant.hasApiKey ? 'not read yet, ask again' : 'no API key, so Fuuz Kōjō cannot check its packages'), tenant.hasApiKey ? undefined : 'optional: save an API key on the Tenants page')); }
    const f = s.fuuz, p = f?.status || {};
    if (!f?.package) { return out; }
    const name = f.package + ' ' + (f.packageVersion || ''), how = 'install it from ' + f.installUrl + ' in ' + (f.packageManagementUrl || 'Package Management') + ', then restart the gateway';
    out.push(p.state === 'installed' ? (p.updateAvailable ? step('Fuuz package', 'warning', f.package + ' ' + p.installed + ' is installed; the simulator ships ' + p.expected, how) : step('Fuuz package', 'ok', f.package + ' ' + p.installed + ' is installed'))
      : p.state === 'failed' ? step('Fuuz package', 'broken', 'the last installation of ' + name + ' failed: ' + p.error, 'see Package Management in Fuuz, fix it and install again')
        : p.state === 'installing' ? step('Fuuz package', 'warning', name + ' is being installed', 'wait until it is done, then restart the gateway')
          : p.state === 'not-installed' ? step('Fuuz package', 'broken', name + ' is not installed in ' + tenant.name, how)
            : step('Fuuz package', 'unknown', 'cannot see whether ' + name + ' is installed in ' + tenant.name));
    return out;
  }

  const verdict = (title, steps, readers) => {
    const at = steps.find(x => x.status === 'broken'), warn = steps.filter(x => x.status === 'warning');
    return at ? { works: false, stopsAt: at.step, summary: title + ': ' + at.detail, fix: at.fix || null }
      : { works: readers ? true : null, stopsAt: null, summary: title + ': ' + (readers ? 'something reads it, and nothing Fuuz Kōjō can see is broken. If a dashboard is still empty, check the Plant Simulators role and that the gateway is paired with this tenant' : 'nothing Fuuz Kōjō can see is broken, but it cannot see whether the data arrives: look at the dashboard in Fuuz'), fix: warn.find(x => x.fix)?.fix || null };
  };

  const readingStep = (readers, publisher, setup) => {
    if (readers) { return step('reading', 'ok', readers + ' connection' + (readers === 1 ? ' reads' : 's read') + ' it now (the gateway, or another client)'); }
    if (publisher) { return step('reading', 'unknown', 'it publishes to the MQTT broker, and Fuuz reads it there, so the simulator cannot see who reads it'); }
    return step('reading', 'broken', 'nothing reads it now', 'restart the gateway, which loads new devices only when it starts (' + (setup.commands?.restart || 'restart its container') + '). If that does not help: is the gateway paired with this tenant, is the simulator\'s device in Fuuz enabled and on this gateway, and does this computer\'s firewall allow the simulator\'s port?');
  };

  async function checkSim(s, { setup, tenants, cloud }) {
    const steps = [], tenant = tenants.find(t => t.id === s.tenant?.id) || null;
    const tunnel = !!cloud?.sims?.find(x => x.id === s.id)?.exposed;
    const missing = (s.setupNeeds || []).filter(n => !n.ok);
    let readers = 0, publisher = (s.needs || []).includes('broker'), blind = false;
    if (!isUp(s)) {
      const hosts = s.hosts || ['127.0.0.1'], taken = [];
      if (s.state === 'stopped' || s.state === 'failed') { for (const p of s.ports) { if ((await Promise.all(hosts.map(h => connect(h, p)))).some(Boolean)) { taken.push(p); } } }
      const why = s.state === 'failed' ? reason(await logTail(s.id, 40).catch(() => [])) : '';
      const shares = (s.clashes || []).filter(c => taken.includes(c.port)).flatMap(c => c.with);
      steps.push(taken.length ? step('simulator', 'broken', 'it is ' + s.state + ', and another program uses its port ' + taken.join(', ') + (shares.length ? ' (possibly ' + [...new Set(shares)].join(', ') + ')' : ''), 'stop that program, then start_simulator ' + s.id)
        : step('simulator', s.state === 'starting' || s.state === 'preparing' ? 'warning' : 'broken', s.error || (s.state === 'failed' ? 'it stopped with an error' : 'it is ' + s.state) + (why ? '. Its log ends with: ' + why : ''),
          s.privileged?.message || (missing.length ? 'it needs ' + missing.map(needText).join(' and ') + '; then start_simulator ' + s.id : s.state === 'failed' ? 'fix what the log says, then start_simulator ' + s.id : s.error ? 'install it again (install_simulator)' : /ing$/.test(s.state) ? 'wait a minute and check again' : 'start_simulator ' + s.id)));
    } else {
      steps.push(step('simulator', 'ok', 'it runs (' + s.uiUrl + ')'));
      if (missing.length) { steps.push(step('needs', 'broken', 'it needs ' + missing.map(needText).join(' and '), missing.map(n => n.up || n.add).filter(Boolean).join('\n'))); }
      const pages = s.instances?.length ? s.instances : [{ id: null, ui: s.ui }];
      const seen = await Promise.all(pages.map(async i => {
        const api = simApi(s, i.id), at = i.id ? i.id + ': ' : '', soft = p => api(p).catch(e => ({ failed: e.message }));
        const [status, device, faults] = await Promise.all([soft('/api/fuuz/status'), soft('/api/device'), soft('/api/faults')]);
        return { at, status, device, faults };
      }));
      readers = seen.reduce((n, x) => n + (Number(x.status.clients) || 0), 0);
      publisher ||= seen.some(x => x.status.publisher);
      blind = seen.every(x => x.status.failed);
      const bad = seen.flatMap(({ at, device, faults }) => [
        ...(faults.active || []).filter(f => f.target === 'device').map(f => at + 'the fault ' + f.type + ' is active on the device'),
        ...(device.running === false ? [at + 'the controller is stopped (state ' + device.state + ')'] : [])
      ]);
      steps.push(bad.length ? step('simulation', 'broken', bad.join('; '), 'clear the fault or set it to run on the simulator\'s page ' + s.uiUrl + ', or stop the scenario that caused it (scenario_runs, stop_scenario)')
        : seen.every(x => x.device.failed) ? step('simulation', 'unknown', 'it does not report its state') : step('simulation', 'ok', 'it produces data and no device fault is active'));
      /* a client that is connected shows that the ports work; some devices take one client only, so they are not disturbed */
      if (!readers) {
        const shut = (await Promise.all(s.ports.map(async p => ((await Promise.all((s.hosts || ['127.0.0.1']).map(h => connect(h, p)))).some(Boolean) ? null : p)))).filter(Boolean);
        steps.push(shut.length ? step('ports', 'broken', 'nothing listens on port ' + shut.join(', '), 'look at simulator_log ' + s.id + ', then stop_simulator and start_simulator') : step('ports', 'ok', 'it listens on ' + s.ports.join(', ')));
      }
    }
    steps.push(gatewayStep(setup, tenant, { readers, tunnel }));
    if (tunnel) { steps.push(tunnelStep(cloud)); }
    steps.push(...tenantSteps(s, tenant));
    if (isUp(s)) { steps.push(tunnel && !readers ? step('reading', 'unknown', 'nothing is connected now; a cloud connector connects only while it asks') : blind ? step('reading', 'unknown', 'this simulator does not report who reads it') : readingStep(readers, publisher, setup)); }
    return { simulator: s.id, ...verdict(s.title, steps, readers), steps };
  }

  async function checkEngine(info, { setup, tenants }) {
    const e = info.engine || {}, steps = [];
    let sessions = 0;
    if (!e.running) { steps.push(step('plant engine', 'broken', 'it does not run: ' + e.error, 'another program may use its port; start Fuuz Kōjō again, with --opcua-port or --api-port to move it')); }
    else if (!e.plant) { steps.push(step('plant engine', 'broken', 'it runs, but no plant is started', 'start_plant')); }
    else {
      const o = await callJson(fetch, e.api + '/opcua', 'the engine\'s API does not answer');
      sessions = o.sessions || 0;
      steps.push(step('plant engine', 'ok', 'it runs ' + e.plant.type + ' (size ' + e.plant.size + ')'), o.listening ? step('ports', 'ok', 'OPC UA listens at ' + e.opcua) : step('ports', 'broken', 'its OPC UA server does not listen', 'start Fuuz Kōjō again'));
    }
    steps.push(gatewayStep(setup, tenants.find(t => t.active) || null, { readers: sessions }));
    if (e.plant) { steps.push(sessions ? readingStep(sessions, false, setup) : step('reading', 'broken', 'no OPC UA client is connected', 'point an OPC UA connection of the gateway at ' + e.opcua + ' (from a gateway in Docker: host.docker.internal instead of the host name)')); }
    return { simulator: ENGINE, ...verdict('Plant engine', steps, sessions), steps };
  }

  /* ── the tools ── */
  return {
    check_connection: {
      description: 'Why does data not arrive in Fuuz? Follows the path of a simulator\'s data and says where it stops and how to fix it: the simulator runs, what it needs (MQTT broker, addresses), no fault stops it, its ports listen, the gateway and Docker run, the cloud tunnel if it uses one, the Fuuz tenant answers, its package is installed, something reads it. Without simulator: a short answer for everything that runs or failed. Checks only Fuuz Kōjō\'s own connections and changes nothing.',
      inputSchema: obj({ simulator: str('Simulator id (list_simulators), or engine for the plant engine') }), annotations: { ...READ, openWorldHint: true },
      run: async a => {
        /* refresh: what the user just changed counts, not an answer of a minute ago */
        const [{ sims: list }, setup, cloud, info] = await Promise.all([call('sims?refresh=1'), call('setup?refresh=1'), call('cloud').catch(() => null), call('info')]);
        const { tenants } = await call('tenants'); /* after the refresh, which read them again */
        const all = { setup, tenants, cloud };
        if (a.simulator === ENGINE) { return checkEngine(info, all); }
        if (a.simulator) { return checkSim(find(list, a.simulator), all); }
        const picked = list.filter(s => s.state !== 'stopped');
        const results = await Promise.all([...picked.map(s => checkSim(s, all)), ...(info.engine?.plant || !info.engine?.running ? [checkEngine(info, all)] : [])]);
        const steps = [gatewayStep(setup, tenants.find(t => t.active) || null, {})];
        return {
          gateway: steps[0], stopped: list.length - picked.length,
          ...(results.length ? {} : { note: 'No simulator and no plant runs, so there is no data to send: start_simulator or start_plant.' }),
          checked: results.map(({ steps: _, ...r }) => r), more: 'check_connection with a simulator shows every step'
        };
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
        for (const end = Date.now() + waitMs; ;) {
          const s = find(await sims(), a.simulator);
          if (isUp(s)) { return brief(s); }
          if (s.state === 'failed' || s.state === 'stopped') { throw fail('FAILED', s.title + ' did not start' + (brief(s).needsFirst ? '. It needs ' + brief(s).needsFirst.join(' and ') : '') + '. Its log ends with: ' + reason(await logTail(a.simulator, 40).catch(() => []))); }
          if (Date.now() > end) { return { ...brief(s), note: r.preparing ? 'Fuuz Kōjō prepares it first (' + r.needs.join(', ') + '), which takes some minutes: look again with list_simulators' : 'it is still starting: look again with list_simulators' }; }
          await sleep(pollMs);
        }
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
          return { e, r };
        };
        const { e, r } = await entry();
        if (e.job?.active) { return { installing: e.id, stage: e.job.stage, note: 'look again with list_simulators' }; }
        if (e.installed && !e.update) { return { installed: true, id: e.id, version: e.installed.version, note: e.installed.from === 'suite' ? 'it runs from a source checkout' : 'the newest version is installed already' }; }
        const what = { id: e.id, title: e.title, version: e.version, downloadMB: mb(e.size), source: r.source?.label, ...(e.installed ? { updates: e.installed.version } : {}), ...(e.needs?.length ? { needs: e.needs } : {}) };
        if (!a.confirmed) { return { installed: false, askTheUser: 'Nothing is installed yet. Ask the user whether to ' + (e.installed ? 'update' : 'install') + ' this simulator' + (e.installed ? ' (it restarts if it runs)' : '') + ', then call again with confirmed.', would: what }; }
        await call('release/' + enc(e.id) + '/install', { body: {} });
        for (const end = Date.now() + waitMs; ;) {
          const { job } = (await entry()).e;
          if (job && !job.active) {
            if (job.stage !== 'done' || job.error) { throw fail('FAILED', e.title + ': ' + (job.error || 'not installed')); }
            return { installed: true, ...what, next: 'start_simulator' };
          }
          if (Date.now() > end) { return { installed: false, ...what, stage: job?.stage || 'starting', note: 'it goes on in the background: look again with list_simulators' }; }
          await sleep(pollMs);
        }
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
        const words = (a.search || '').toLowerCase().split(/\s+/).filter(Boolean), limit = a.limit || 60;
        const hits = tags.filter(t => words.every(w => [t.id, t.name, t.description].join(' ').toLowerCase().includes(w)));
        const short = v => (typeof v === 'string' && v.length > 200 ? v.slice(0, 200) + '…' : Array.isArray(v) && v.length > 20 ? [...v.slice(0, 20), '…'] : v);
        return {
          simulator: s.id, ...(s.instances?.length ? { instance: a.instance || s.instances[0].id, instances: s.instances.map(i => i.id) } : {}),
          device: device.name, state: device.state, running: device.running, reachable: device.link?.up,
          faults: faults.active, alarms: (alarms.active || []).slice(0, 50), tags: tags.length, matching: hits.length,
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
          return { simulator: s.id, state: s.state, lines: (Array.isArray(log) ? log : log.entries || []).map(x => new Date(x.at).toISOString() + ' ' + [x.dir, x.client, x.summary].filter(Boolean).join(' ')).filter(has).slice(-n) };
        }
        return { simulator: s.id, state: s.state, ...(s.lastExit ? { lastExit: s.lastExit } : {}), lines: tail((await call('sims/' + enc(s.id) + '/log')).text, Infinity).filter(has).slice(-n) };
      }
    }
  };
}
