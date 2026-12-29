/* hub-call.mjs: what the MCP tool modules share: their schemas, and how they ask the running Fuuz Kōjō (its hub API on localhost) and the simulators' own APIs */
export const READ = { readOnlyHint: true, openWorldHint: false };
export const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
export const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
export const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
export const int = (description, minimum, maximum) => ({ type: 'integer', description, minimum, maximum });
export const fail = (code, message) => Object.assign(new Error(message), { code });
export const isUp = s => s.state === 'running' || s.state === 'running-elsewhere';

/* a value short enough for an answer */
export const short = v => (typeof v === 'string' && v.length > 200 ? v.slice(0, 200) + '…' : Array.isArray(v) && v.length > 20 ? [...v.slice(0, 20), '…'] : v);

/* search text → does a thing described by these fields have every word of it */
export function matcher(search = '') {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  return (...fields) => { const text = fields.join(' ').toLowerCase(); return words.every(w => text.includes(w)); };
}

/* GET, or POST with a body, a local JSON API; gone: what to say when nothing answers there */
export async function callJson(fetch, url, gone, { body, timeoutMs = 30000 } = {}) {
  const init = body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
  let r;
  try { r = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) }); }
  catch (e) { throw e.name === 'TimeoutError' ? fail('TIMEOUT', 'no answer in ' + timeoutMs / 1000 + ' s from ' + url) : fail('NOT_RUNNING', gone); }
  const b = await r.json().catch(() => null);
  if (r.ok && b !== null) { return b; }
  const more = b?.details && !b.error?.includes(b.details[0]) ? ': ' + b.details.join('; ') : '';
  throw fail(r.status === 404 ? 'NOT_FOUND' : 'FAILED', (b?.error || 'HTTP ' + r.status + ' from ' + url) + more);
}
export const hubCall = (hub, fetch) => (path, options) => callJson(fetch, hub + '/api/hub/' + path, 'Fuuz Kōjō is not running at ' + hub + ': ask the user to open it', options);
