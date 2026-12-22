/*
 * cloud-guide.mjs: the Cloud page's Get started checklist, worked out from live state. One function,
 * self-contained (no imports, nothing from outside it): app.mjs puts its source into the page
 * (cloud-page.html), and the tests call it here.
 *
 * cloudSteps(d, o) → { sim, local, base, faces, key, keys, fuuz, test, steps, current }
 *   d: GET /api/hub/cloud. o: { sim (the simulator picked, ?sim=), key ({ key, record } issued in
 *   this page and still in memory), test (the last tunnel test, with its sim), made (the user said
 *   the Fuuz connection exists: true, or { <sim id>: true }), now, run ({ <sim id>: { state, canStart } }
 *   from the hub's simulator list: a simulator that is exposed but not running cannot answer Fuuz) }.
 *   steps: [{ id, title, state, done, summary, next }] in order tunnel, expose, key, connection, test.
 *   state: y (done), w (done, with a caveat), n (to do), u (needs you: Kōjō cannot see it).
 *   current: the first step that is not done (steps.length when all are).
 */
export function cloudSteps(d, o = {}) {
  d = d || {};
  const now = o.now ?? Date.now();
  const sims = d.sims || [];
  const p = d.provider || {}, st = d.settings || {};
  const local = (st.provider || p.provider || 'local') !== 'cloudflared';
  const base = d.base || null;
  const sim = sims.find(s => s.id === o.sim) || sims.find(s => s.exposed) || null;
  const live = k => !k.revoked && Date.parse(k.expires) > now && !(k.retireAt && Date.parse(k.retireAt) <= now);
  const keys = sim ? (d.keys || []).filter(k => live(k) && (k.sims || []).includes(sim.id)) : [];
  const key = o.key && sim && o.key.record && (o.key.record.sims || []).includes(sim.id) && keys.some(k => k.id === o.key.record.id) ? o.key : null;
  const watch = key ? [key.record.id] : keys.map(k => k.id);
  const fuuz = sim ? (d.log || []).find(e => e.sim === sim.id && e.status >= 200 && e.status < 400 && !e.selfTest && watch.includes(e.keyId)) || null : null;
  const test = o.test && sim && o.test.sim === sim.id ? o.test : null;
  const run = sim && o.run ? o.run[sim.id] || null : null;
  /* the simulator's own protocol faces first (MTConnect, OData), the shared control API (api) last */
  const faces = sim && sim.exposable ? (sim.faces || []).slice().sort((a, b) => (a.name === 'api') - (b.name === 'api')).map(f => ({ name: f.name, example: f.example || '',
    connection: 'kojo-' + sim.id + ((sim.faces || []).length > 1 ? '-' + f.name : ''), baseUrl: base ? base + '/s/' + sim.id + '/' + f.name + '/' : null })) : [];
  /* a w step is done, except a passed test still waiting for Fuuz */
  const step = (id, title, state, summary, next = '') => ({ id, title, state, done: state === 'y' || (state === 'w' && id !== 'test'), summary, next });
  const steps = [];

  /* 1. the tunnel */
  if (local) {
    steps.push(step('tunnel', 'Tunnel', 'w', 'Local only: ' + (base || 'http://127.0.0.1') + ', on this computer. Fuuz cloud cannot reach it.',
      'To reach Kōjō from Fuuz cloud, choose cloudflared on the Tunnel tab, with your own Cloudflare tunnel token and public hostname. The Fuuz tunnel service that will hand these out is not available yet.'));
  } else {
    const needs = (p.needs || []).slice();
    if (!st.hostname) { needs.push('the tunnel\'s public hostname'); }
    if (needs.length) {
      steps.push(step('tunnel', 'Tunnel', 'n', 'cloudflared is not set up yet.', 'On the Tunnel tab, give ' + needs.join('; ') + '. Today these come from your own Cloudflare account (Zero Trust › Networks › Tunnels: create a tunnel, copy its token, add a public hostname pointing at http://127.0.0.1:' + (st.port || 4895) + ').'));
    } else if (p.state === 'failed' || (p.error && p.state !== 'running')) {
      steps.push(step('tunnel', 'Tunnel', 'n', 'cloudflared: ' + (p.state || 'stopped') + '.', (p.error || 'It stopped') + '. Check the binary and the token on the Tunnel tab, and cloud/cloudflared.log.'));
    } else if (p.state === 'running') {
      steps.push(step('tunnel', 'Tunnel', 'y', 'cloudflared is running at ' + base + (p.connected ? ' (connected)' : '') + '.'));
    } else {
      steps.push(step('tunnel', 'Tunnel', 'y', 'cloudflared is set up for ' + base + '. It starts when you expose a simulator.'));
    }
  }

  /* 2. expose a simulator */
  const exposable = sims.filter(s => s.exposable);
  if (!sim) {
    steps.push(step('expose', 'Expose a simulator', 'n', 'Nothing picked.', exposable.length ? 'Pick a simulator and switch on Expose to Fuuz cloud.' : 'No simulator here can be exposed: install one with an HTTP interface (All simulators › Install and update).'));
  } else if (!sim.exposable) {
    steps.push(step('expose', 'Expose a simulator', 'n', sim.title + ' cannot be exposed.', 'It cannot be: ' + sim.why + '. Pick another simulator.'));
  } else if (sim.exposed && run && run.state && !/^running/.test(run.state)) {
    steps.push({ ...step('expose', 'Expose a simulator', 'n', sim.title + ' is exposed, but it is ' + (run.state === 'failed' ? 'failed' : 'not running') + '.', 'Start ' + sim.title + ': until it runs, Fuuz and the tunnel test get 502.'), start: run.canStart ? sim.id : null });
  } else if (sim.exposed) {
    steps.push(step('expose', 'Expose a simulator', 'y', sim.title + ' is exposed (read routes only).'));
  } else {
    steps.push(step('expose', 'Expose a simulator', 'n', sim.title + ' is not exposed.', 'Switch on Expose to Fuuz cloud for ' + sim.title + '.'));
  }

  /* 3. a key */
  if (key) {
    steps.push(step('key', 'Generate a key', 'y', 'Key ' + key.record.hint + ' (' + key.record.label + ') issued. Copy it now: it is shown once.'));
  } else if (keys.length) {
    steps.push(step('key', 'Generate a key', 'y', keys.length + ' active key' + (keys.length > 1 ? 's' : '') + ' for ' + sim.title + ' (' + keys.map(k => k.label).join(', ') + '). If you no longer have yours, issue another.'));
  } else {
    steps.push(step('key', 'Generate a key', 'n', 'No key for ' + (sim ? sim.title : 'this simulator') + ' yet.', sim && sim.exposed ? 'Generate a key for your Fuuz tenant and copy it.' : 'Expose a simulator first (step 2).'));
  }

  /* 4. the Fuuz connection: Kōjō cannot see it, so the user says, or Fuuz's first request shows it */
  const made = o.made === true || !!(o.made && sim && o.made[sim.id]);
  if (fuuz || made) {
    steps.push(step('connection', 'Create the Fuuz connection', 'y', fuuz ? 'Fuuz is calling with the key.' : 'You created the HTTP connection in Fuuz.'));
  } else {
    steps.push(step('connection', 'Create the Fuuz connection', 'u', 'In Fuuz: an HTTP connection with the base URL and the key.', sim && sim.exposed && faces.length ? 'Create it with the values below.' : 'Expose a simulator first.'));
  }

  /* 5. test */
  if (fuuz) {
    steps.push(step('test', 'Test', 'y', 'Fuuz got through: ' + fuuz.method + ' ' + fuuz.path + ' → ' + fuuz.status + ' at ' + new Date(fuuz.at).toLocaleTimeString() + '.'));
  } else if (test && test.ok) {
    steps.push(step('test', 'Test', 'w', 'The tunnel test passed (' + test.status + ', ' + test.ms + ' ms). Waiting for the first request from Fuuz…', 'Run the Fuuz flow or test the connection in Fuuz. This turns green when its first request gets through.'));
  } else if (test) {
    steps.push(step('test', 'Test', 'n', 'The tunnel test failed' + (test.status ? ' (' + test.status + ')' : '') + '.', test.text || 'See the answer below.'));
  } else {
    steps.push(step('test', 'Test', 'u', 'Not tested yet.', sim && sim.exposed ? 'Test through the tunnel, then call it from Fuuz.' : 'Expose a simulator and issue a key first.'));
  }

  const current = steps.findIndex(s => !s.done);
  return { sim, local, base, faces, key, keys, fuuz, test, steps, current: current < 0 ? steps.length : current };
}
