/* The one place that knows how to reach the services. Every call is a same-origin /api/* path:
 * Vite proxies it in dev, nginx in Docker, the mock server when it serves the build. */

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
  plantTypes:  () => json(SIM + '/plant-types'),
  preview:     (id, size, tags) => json(SIM + '/plant-types/' + encodeURIComponent(id) + '/preview' + qs({ size, tags: tags ? 1 : 0 })),
  plant:       () => json(SIM + '/plant'),
  applyPlant:  body => post(SIM + '/plant', body),
  state:       () => json(SIM + '/state'),
  machine:     code => json(SIM + '/machines/' + encodeURIComponent(code)),
  tree:        () => json(SIM + '/tree'),
  tags:        params => json(SIM + '/tags' + qs({ format: 'json', ...params })),
  tagsUrl:     params => SIM + '/tags' + qs(params),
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

export function describeError(e) {
  const m = String((e && e.message) || e);
  if (/Failed to fetch|NetworkError|ECONNREFUSED|HTTP 50[24]/i.test(m)) { return 'The simulator is not reachable. Is the plant-sim container running?'; }
  return m;
}
