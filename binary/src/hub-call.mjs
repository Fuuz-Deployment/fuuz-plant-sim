/* hub-call.mjs: how the MCP tools talk to the running Fuuz Kōjō (its hub API on localhost) and to the simulators' own APIs */
export const READ = { readOnlyHint: true, openWorldHint: false };
export const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
export const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
export const int = (description, minimum, maximum) => ({ type: 'integer', description, minimum, maximum });
export const fail = (code, message) => Object.assign(new Error(message), { code });
export const isUp = s => s.state === 'running' || s.state === 'running-elsewhere';

/* GET or POST a local JSON API; `gone` is what to say when nothing answers there */
export async function callJson(fetch, url, gone, { body, timeoutMs = 30000 } = {}) {
  const init = body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
  let r;
  try { r = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) }); }
  catch (e) { throw e.name === 'TimeoutError' ? fail('TIMEOUT', 'no answer in ' + timeoutMs / 1000 + ' s from ' + url) : fail('NOT_RUNNING', gone); }
  const b = await r.json().catch(() => null);
  if (!r.ok || b === null) { throw fail(r.status === 404 ? 'NOT_FOUND' : 'FAILED', b?.error || 'HTTP ' + r.status + ' from ' + url); }
  return b;
}
export const hubCall = (hub, fetch) => (path, options) => callJson(fetch, hub + '/api/hub/' + path, 'Fuuz Kōjō is not running at ' + hub + ': ask the user to open it', options);
