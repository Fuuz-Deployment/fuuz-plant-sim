/*
 * http.mjs — control/metrics API on :4852 (CONTROL_PORT).
 *   GET  /  and /health   → health()  (always 200 while the process is alive; flags inside)
 *   GET  /stats           → stats()   (schema: collector/README.md § /stats)
 *   POST /resubscribe     → re-read the tag list and resubscribe now
 */
import http from 'node:http';

export function startHttp(collector, port = 4852, host = '0.0.0.0') {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const send = (code, obj) => {
      res.writeHead(code, {
        'content-type': 'application/json', 'cache-control': 'no-store',
        'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST,OPTIONS',
        'access-control-allow-headers': 'content-type'
      });
      res.end(code === 204 ? undefined : JSON.stringify(obj));
    };
    if (req.method === 'OPTIONS') { return send(204); }
    try {
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/health')) { return send(200, collector.health()); }
      if (req.method === 'GET' && url.pathname === '/stats') { return send(200, collector.stats()); }
      if (req.method === 'POST' && url.pathname === '/resubscribe') { collector.requestResubscribe(); return send(202, { ok: true }); }
      return send(404, { error: 'no route ' + req.method + ' ' + url.pathname });
    } catch (e) {
      return send(500, { error: e.message });
    }
  });
  return new Promise(resolve => server.listen(port, host, () => resolve(server)));
}
