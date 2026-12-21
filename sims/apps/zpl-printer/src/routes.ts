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
import type { Route } from '@fuuz-sims/sdk';
import { ZplStream, hostStatus } from './server/zpl.ts';
import type { ZplItem } from './server/zpl.ts';
import type { LabelRecord, Printer } from './server/printer.ts';
import { decodeLabelsQuery, decodePrintBody, decodeResetBody } from './server/schemas.ts';

const view = (l: LabelRecord, svg?: boolean) => {
  const { svg: s, clientId: _clientId, ...rest } = l;
  return { ...rest, svgUrl: `/api/labels/${l.id}.svg`, ...(svg ? { svg: s } : {}) };
};

export function printerRoutes(route: Route, getPrinter: () => Printer | null): void {
  const p = (): Printer => {
    const x = getPrinter();
    if (!x) { throw Object.assign(new Error('printer not started'), { status: 503 }); }
    return x;
  };
  const find = (id: string): LabelRecord => {
    const all = p().labels();
    const l = id === 'latest' ? all[all.length - 1] : all.find(x => x.id === +id);
    if (!l) { throw Object.assign(new Error(id === 'latest' ? 'no label printed yet' : 'no label ' + id), { status: 404 }); }
    return l;
  };

  route('GET', '/api/printer', () => { const st = p().status(); return { ...st, hostStatus: hostStatus(st) }; });
  route('GET', '/api/labels', ({ q }) => {
    const d = decodeLabelsQuery(q);
    if (!d.ok) { return [400, { error: d.error }]; }
    const { since, limit, svg } = d.value;
    const all = p().labels().filter(l => l.id > since).reverse().slice(0, limit);
    return { count: all.length, status: p().status(), labels: all.map(l => view(l, svg)) };
  });
  route('GET', '/api/labels/queue', () => { const now = p().printing(); return { printing: now ? view(now) : null, queued: p().queued().map(l => view(l)) }; });
  route('GET', '/api/labels/:id.svg', ({ params }) => [200, find(params['id']!).svg, 'image/svg+xml']);
  route('GET', '/api/labels/:id', ({ params }) => view(find(params['id']!), true));
  route('POST', '/api/print', ({ body }) => {
    const b = decodePrintBody(body);
    if (!b.ok) { return [400, { error: b.error }]; }
    const items = new ZplStream().push(b.value.zpl).filter((i): i is Extract<ZplItem, { kind: 'format' }> => i.kind === 'format');
    if (!items.length) { return [400, { error: 'no complete ^XA … ^XZ format in zpl' }]; }
    return [201, { results: items.map(i => p().receive(i.zpl, { client: 'api', remote: 'api', source: 'api' })) }];
  });
  route('POST', '/api/queue/cancel', () => ({ cancelled: p().cancelAll() }));
  route('POST', '/api/reset', ({ body }) => p().reset(decodeResetBody(body)));
}
