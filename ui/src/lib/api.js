/* The one place that knows how to reach the services. Every call is a same-origin /api/* path:
 * Vite proxies it in dev, nginx in Docker, the mock server when it serves the build. */

/* served by the Kōjō app, which has the simulator only: no historian, analytics or link control */
export const standalone = globalThis.document?.documentElement.hasAttribute('data-standalone') ?? false;

async function json(path, opts) {
  const res = await fetch(path, { headers: { 'content-type': 'application/json' }, ...opts });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { /* keep the raw text for the error */ }
  if (!res.ok) {
    const detail = (body && (body.error || body.message)) || text.slice(0, 200) || res.statusText;
    const e = new Error('HTTP ' + res.status + ': ' + detail);
    e.status = res.status;
    throw e;
  }
  return body;
}
const post = (path, body) => json(path, { method: 'POST', body: JSON.stringify(body || {}) });
const qs = params => {
  const p = new URLSearchParams();
  Object.entries(params || {}).forEach(([k, v]) => { if (v !== undefined && v !== null && v !== '') { p.set(k, v); } });
  const s = p.toString();
  return s ? '?' + s : '';
};

export const SIM = '/api/sim';

/* contracts/control-api.md */
export const sim = {
  health:      () => json(SIM + '/health'),
  host:        (opts = {}) => json(SIM + '/host', opts),
  plantTypes:  () => json(SIM + '/plant-types'),
  plantProblems: () => json(SIM + '/plant-problems'),
  preview:     (id, size, tags) => json(SIM + '/plant-types/' + encodeURIComponent(id) + '/preview' + qs({ size, tags: tags ? 1 : 0 })),
  plant:       () => json(SIM + '/plant'),
  applyPlant:  body => post(SIM + '/plant', body),
  state:       () => json(SIM + '/state'),
  machine:     code => json(SIM + '/machines/' + encodeURIComponent(code)),
  tree:        () => json(SIM + '/tree'),
  tags:        params => json(SIM + '/tags' + qs({ format: 'json', ...params })),
  tagsUrl:     params => SIM + '/tags' + qs(params),
  typeTagsUrl: (id, params) => SIM + '/plant-types/' + encodeURIComponent(id) + '/tags' + qs(params),
  events:      params => json(SIM + '/events' + qs(params)),
  facts:       params => json(SIM + '/facts' + qs(params)),
  commands:    params => json(SIM + '/commands' + qs(params)),
  streamUrl:   SIM + '/stream',
  params:      () => json(SIM + '/params'),
  setParams:   p => post(SIM + '/params', p),
  scenarios:   () => json(SIM + '/scenarios'),
  inject:      b => post(SIM + '/scenarios/inject', b),
  clear:       b => post(SIM + '/scenarios/clear', b),
  sensorFault: b => post(SIM + '/sensor-fault', b),
  setMode:     (code, mode) => post(SIM + '/machines/' + encodeURIComponent(code) + '/mode', { mode }),
  command:     (code, b) => post(SIM + '/machines/' + encodeURIComponent(code) + '/command', b),
  backfill:    b => post(SIM + '/backfill', b),
  backfillJob: id => json(SIM + '/backfill/' + encodeURIComponent(id))
};

/* contracts/harness-api.md */
export const harness = {
  health:      () => json('/api/harness/health'),
  streams:     () => json('/api/harness/streams'),
  run:         streams => post('/api/harness/run', streams ? { streams } : {}),
  healthTable: workunit => json('/api/harness/health-table' + qs({ workunit })),
  signals:     () => json('/api/harness/signals'),
  sink:        params => json('/api/harness/sink' + qs(params)),
  setOffline:  offline => post('/api/harness/sink/offline', { offline }),
  scoreLatest: () => json('/api/harness/score/latest').catch(e => { if (e.status === 404) { return null; } throw e; }),
  score:       body => post('/api/harness/score', body)
};

/* collector/README.md */
export const collector = {
  stats:  () => json('/api/collector/stats'),
  health: () => json('/api/collector/health')
};

/* netctl/README.md: the gateway's WAN cut. Only reachable when the gateway profile runs. */
export const netctl = {
  wan:    () => json('/api/netctl/wan'),
  cut:    (mode = 'drop', autoRestoreSec) => post('/api/netctl/wan', { state: 'down', mode, ...(autoRestoreSec ? { autoRestoreSec } : {}) }),
  restore: () => post('/api/netctl/wan', { state: 'up' })
};

export function describeError(e, service = 'plant-sim') {
  const m = String((e && e.message) || e);
  if (/Failed to fetch|NetworkError|ECONNREFUSED|HTTP 50[24]/i.test(m)) { return 'The ' + service + ' service is not reachable. Is its container running?'; }
  return m;
}
