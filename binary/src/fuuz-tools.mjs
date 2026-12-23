/*
 * fuuz-tools.mjs: the MCP tools that touch Fuuz. They ask the running Fuuz Kōjō (its hub API on
 * localhost), which holds the tenant profiles and their API keys; no key ever reaches the assistant.
 * Each takes an optional tenant (a tenant id or name; default: the active tenant).
 */
const READ = { readOnlyHint: true, openWorldHint: true };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const TENANT = { type: 'string', description: 'Tenant id or name (list_tenants). Default: the active tenant.' };

export const FUUZ_INSTRUCTIONS = 'Fuuz tenants: the user can connect several Fuuz tenants, one of them active, and give each simulator its own tenant (its gateway lives there). list_tenants shows them; fuuz_packages shows each simulator\'s Fuuz package state, dashboard link and install URL in a tenant; set_simulator_tenant moves a simulator to a tenant. These need Fuuz Kōjō running.';

export function fuuzTools({ hub = 'http://localhost:4880', fetch = globalThis.fetch } = {}) {
  const call = async (p, init) => {
    let r;
    try { r = await fetch(hub + '/api/hub/' + p, init); } catch { throw Object.assign(new Error('Fuuz Kōjō is not running at ' + hub + ': ask the user to open it'), { code: 'NOT_RUNNING' }); }
    const b = await r.json();
    if (!r.ok) { throw Object.assign(new Error(b.error || 'HTTP ' + r.status), { code: r.status === 404 ? 'NOT_FOUND' : 'FAILED' }); }
    return b;
  };
  /* a tenant id or name to its id */
  const resolve = async t => {
    if (!t) { return null; }
    const { tenants } = await call('tenants');
    const hit = tenants.find(x => x.id === t) || tenants.find(x => x.name.toLowerCase() === String(t).toLowerCase() || x.host === String(t).toLowerCase());
    if (!hit) { throw Object.assign(new Error('no tenant ' + t + ' (list_tenants)'), { code: 'NOT_FOUND' }); }
    return hit.id;
  };
  return {
    list_tenants: {
      description: 'The Fuuz tenants connected in Fuuz Kōjō: id, name, host, gateway, whether it is the active one, its connection state, and the simulators that use it.',
      inputSchema: obj({}), annotations: READ,
      run: async () => {
        const r = await call('tenants');
        return { activeTenant: r.activeTenant, tenants: r.tenants.map(t => ({ id: t.id, name: t.name, host: t.host, gateway: t.gateway, active: t.active, hasApiKey: t.hasApiKey,
          connected: !!t.status?.connected, state: t.status?.connected ? 'connected' : t.status?.reason || 'unknown', error: t.status?.error || null, simulators: t.simulators })) };
      }
    },
    fuuz_packages: {
      description: 'Each installed simulator\'s Fuuz package in a tenant: the version the simulator ships, the state there (not-installed, installed, installing, failed with its error, update available), the dashboard link, and the install URL (Package Management > Fuuz Packages > Manual Installation > Install From URL, with Standalone clicked until its box is empty).',
      inputSchema: obj({ tenant: TENANT, simulator: { type: 'string', description: 'Only this simulator id' }, refresh: { type: 'boolean', description: 'Read the tenant again now' } }), annotations: READ,
      run: async a => {
        const id = await resolve(a.tenant);
        const q = new URLSearchParams();
        if (id) { q.set('tenant', id); }
        if (a.refresh) { q.set('refresh', '1'); }
        const r = await call('sims' + (q.size ? '?' + q : ''));
        const tid = id || r.activeTenant;
        if (!tid) { return { tenant: null, note: 'No Fuuz tenant is connected: the user adds one in Fuuz Kōjō (the tenant box at the top of the menu).' }; }
        return {
          tenant: tid, connection: r.tenants[tid] || null,
          packages: r.sims.filter(s => s.fuuz && (!a.simulator || s.id === a.simulator)).map(s => {
            const f = s.fuuz, st = f.status || {};
            return { simulator: s.id, title: s.title, running: s.state === 'running' || s.state === 'running-elsewhere', package: f.package, ships: f.packageVersion,
              state: st.state, installed: st.installed || null, updateAvailable: !!st.updateAvailable, error: st.error || null,
              dashboardUrl: f.dashboardUrl, installUrl: f.installUrl, installUrlFound: f.installUrlState === 'missing' ? false : f.installUrlState === 'ok' ? true : null };
          })
        };
      }
    },
    set_simulator_tenant: {
      description: 'Give a simulator its own Fuuz tenant (the one its gateway is in), or omit tenant to have it follow the active tenant again.',
      inputSchema: obj({ simulator: { type: 'string', description: 'Simulator id' }, tenant: { type: 'string', description: 'Tenant id or name; omit to follow the active tenant' } }, ['simulator']), annotations: WRITE,
      run: async a => call('sims/' + encodeURIComponent(a.simulator) + '/tenant', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tenant: await resolve(a.tenant) }) })
    }
  };
}
