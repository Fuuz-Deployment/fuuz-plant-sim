/*
 * The printer's own REST routes, on the UI port next to the core's control API:
 *
 *   GET  /api/printer               status (conditions, buffer, counters) and the ~HS answer as text
 *   GET  /api/labels                printed labels, newest first: ?limit=N (default 50), ?since=<id> (only newer),
 *                                   ?svg=1 to include the SVG. Each: { id, receivedAt, printedAt, client, quantity,
 *                                   widthDots, heightDots, dpi, fields, data (texts and barcode texts), warnings, zpl, svgUrl }
 *   GET  /api/labels/queue          formats received but not printed yet (held by a condition)
 *   GET  /api/labels/:id            one label (JSON, SVG included); :id may be "latest"
 *   GET  /api/labels/:id.svg        its rendering (image/svg+xml)
 *   POST /api/print                 { zpl } handled as if it arrived on port 9100 (for trainers and tests)
 *   POST /api/queue/cancel          ~JA: drop every format not yet printed
 *   POST /api/reset                 clear the labels, the buffer and the counters; { conditions: true } also clears
 *                                   PaperOut, RibbonOut, HeadOpen, Paused and Offline
 */
import { ZplStream, hostStatus } from './server/zpl.mjs';

const view = (l, svg) => {
  const { svg: s, clientId, ...rest } = l;
  return { ...rest, svgUrl: `/api/labels/${l.id}.svg`, ...(svg ? { svg: s } : {}) };
};

export function printerRoutes(route, getPrinter) {
  const p = () => {
    const x = getPrinter();
    if (!x) { throw Object.assign(new Error('printer not started'), { status: 503 }); }
    return x;
  };
  const find = id => {
    const all = p().labels();
    const l = id === 'latest' ? all[all.length - 1] : all.find(x => x.id === +id);
    if (!l) { throw Object.assign(new Error(id === 'latest' ? 'no label printed yet' : 'no label ' + id), { status: 404 }); }
    return l;
  };

  route('GET', '/api/printer', () => { const st = p().status(); return { ...st, hostStatus: hostStatus(st) }; });
  route('GET', '/api/labels', ({ q }) => {
    const since = +(q.get('since') || 0), limit = Math.max(1, +(q.get('limit') || 50)), svg = q.get('svg') === '1';
    const all = p().labels().filter(l => l.id > since).reverse().slice(0, limit);
    return { count: all.length, status: p().status(), labels: all.map(l => view(l, svg)) };
  });
  route('GET', '/api/labels/queue', () => ({ printing: p().printing() ? view(p().printing()) : null, queued: p().queued().map(l => view(l)) }));
  route('GET', '/api/labels/:id.svg', ({ params }) => [200, find(params.id).svg, 'image/svg+xml']);
  route('GET', '/api/labels/:id', ({ params }) => view(find(params.id), true));
  route('POST', '/api/print', ({ body }) => {
    if (typeof body.zpl !== 'string' || !body.zpl.trim()) { return [400, { error: 'zpl (string) is required' }]; }
    const items = new ZplStream().push(body.zpl).filter(i => i.kind === 'format');
    if (!items.length) { return [400, { error: 'no complete ^XA … ^XZ format in zpl' }]; }
    return [201, { results: items.map(i => p().receive(i.zpl, { client: 'api', remote: 'api', source: 'api' })) }];
  });
  route('POST', '/api/queue/cancel', () => ({ cancelled: p().cancelAll() }));
  route('POST', '/api/reset', ({ body }) => p().reset({ conditions: body?.conditions === true }));
}
