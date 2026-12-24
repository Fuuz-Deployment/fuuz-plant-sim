/*
 * The object browser's API on the UI port (/api/ecc/...) and the KPI tags. Everything here reads
 * committed data (what another SAP user would see), never an open LUW.
 *
 *   GET  /api/ecc/summary                 system, counts, sessions, locks, recent activity
 *   GET  /api/ecc/orders · /orders/:aufnr  production orders (header list / one order in full)
 *   GET  /api/ecc/materials · /stock       material master with BOM and routing / stock per storage location
 *   GET  /api/ecc/sales · /docs            sales orders / recent material documents
 *   GET  /api/ecc/tables · /tables/:tab    the tables, and rows of one (?where=<Open SQL>&max=)
 *   GET  /api/ecc/functions                function modules with their interfaces
 *   POST /api/ecc/call                     { functionName, parameters, commit? } as the first full user, own connection
 *   POST /api/ecc/locks { object, arg, user } · DELETE /api/ecc/locks?object=&arg=   a SAP GUI user's lock
 *   POST /api/ecc/users/:user/unlock       after too many failed logons
 *   POST /api/ecc/reset                    wipe and reseed plant 1000
 */
import type { Route, Sim } from '@fuuz-sims/sdk';
import { TABLES, tableDef } from './ecc/ddic.ts';
import type { TableName } from './ecc/ddic.ts';
import { Luw } from './ecc/store.ts';
import type { Store } from './ecc/store.ts';
import { seed } from './ecc/seed.ts';
import { compileWhere } from './ecc/where.ts';
import type { Predicate } from './ecc/where.ts';
import { loadOrder, headerView, operationView, componentView, bomFor, routingFor, workCenter } from './ecc/pp.ts';
import { orderStatus } from './ecc/status.ts';
import type { StatusCode } from './ecc/status.ts';
import { description } from './ecc/mm.ts';
import { RfcError, alphaOut } from './ecc/abap.ts';
import { usersOf } from './ecc/system.ts';
import type { EccSystem } from './ecc/system.ts';
import { decodeUiCall, decodeUiLock } from './schemas.ts';

const bad = (status: number, message: string): Error & { status: number } => Object.assign(new Error(message), { status });
const TABLE_NAMES = Object.keys(TABLES) as TableName[];

export function eccRoutes(route: Route, _sim: Sim, sys: EccSystem, store: Store): void {
  const ro = (): Luw => new Luw(store);
  const activity: Record<string, unknown>[] = [];
  const note = (a: Record<string, unknown>): void => { activity.unshift({ at: Date.now(), ...a }); if (activity.length > 200) { activity.length = 200; } };
  sys.on('call', e => note({ kind: 'call', user: e.conn.user, conn: e.conn.id, name: e.name, ok: e.ok, error: e.error?.key, ret: e.ok ? firstMsg(e.result) : null }));
  sys.on('update', e => note({ kind: e.ok ? 'commit' : 'update-failed', user: e.conn.user, conn: e.conn.id, rows: e.rows }));
  sys.on('rollback', e => note({ kind: 'rollback', user: e.conn.user, conn: e.conn.id, rows: e.rows }));
  sys.on('close', e => { if (e.lost) { note({ kind: 'lost', user: e.conn.user, conn: e.conn.id, rows: e.lost }); } });
  sys.on('logon', e => { if (!e.ok) { note({ kind: 'logon-failed', user: e.user, message: e.message }); } });

  route('GET', '/api/ecc/summary', () => {
    const c = sys.cfg();
    const counts = Object.fromEntries(TABLE_NAMES.map(t => [t, store.count(t)]));
    return {
      sid: c.sid, client: c.client, sysnr: c.sysnr, seededAt: store.meta('seededAt'), db: store.file, counts,
      stats: sys.stats,
      sessions: [...sys.connections.values()].map(x => ({ id: x.id, user: x.user, remote: x.remote, calls: x.calls, last: x.last, openRows: x.luw.dirty, locks: x.locks.size, openedAt: x.openedAt })),
      locks: [...sys.locks.values()].map(l => ({ object: l.object, arg: l.arg, user: l.user, conn: l.conn, at: l.at })),
      lockedUsers: [...sys.lockedUsers],
      activity: activity.slice(0, 60)
    };
  });

  route('GET', '/api/ecc/orders', () => {
    const luw = ro();
    return luw.select('AUFK', r => r.AUTYP === '10').map(a => { const o = loadOrder(luw, a.AUFNR)!; const h = headerView(luw, o); delete h._mara; return { ...h, status: o.status, opsDone: o.ops.filter(op => op.status.includes('CNF')).length, ops: o.ops.length }; }).reverse();
  });
  route('GET', '/api/ecc/orders/:aufnr', ({ params }) => {
    const luw = ro();
    const o = loadOrder(luw, params['aufnr']);
    if (!o) { throw bad(404, 'no order ' + params['aufnr']); }
    const h = headerView(luw, o); delete h._mara;
    const confs = luw.select('AFRU', r => r.AUFNR === o.aufnr);
    const docs = luw.select('MSEG', r => r.AUFNR === o.aufnr);
    const locked = sys.locks.get(`ESORDER|${o.aufnr}`) || null;
    return { header: h, status: o.status, operations: o.ops.map(op => ({ ...operationView(luw, o, op), status: op.status })), components: o.comps.map(c => componentView(luw, o, c)), confirmations: confs, goodsMovements: docs, failedMovements: luw.select('AFFW', r => r.AUFNR === o.aufnr), lock: locked && { user: locked.user, conn: locked.conn } };
  });
  route('GET', '/api/ecc/materials', () => {
    const luw = ro();
    return luw.select('MARA').map(m => {
      const marc = luw.select('MARC', r => r.MATNR === m.MATNR);
      const werks = marc[0]?.WERKS || '1000';
      const bom = bomFor(luw, m.MATNR, werks);
      const rt = routingFor(luw, m.MATNR, werks);
      const stock = luw.select('MARD', r => r.MATNR === m.MATNR);
      return {
        MATNR: m.MATNR, display: alphaOut(m.MATNR), MAKTX: description(luw, m.MATNR), MTART: m.MTART, MATKL: m.MATKL, MEINS: m.MEINS, plants: marc,
        stock: stock.map(s => ({ LGORT: s.LGORT, LABST: s.LABST })), total: stock.reduce((a, s) => a + s.LABST, 0),
        bom: bom ? { STLNR: bom.mast.STLNR, BMENG: bom.stko.BMENG, items: bom.items.map(i => ({ POSNR: i.POSNR, IDNRK: i.IDNRK, display: alphaOut(i.IDNRK), MAKTX: description(luw, i.IDNRK), MENGE: i.MENGE, MEINS: i.MEINS, RGEKZ: i.RGEKZ, LGORT: i.LGORT })) } : null,
        routing: rt ? { PLNNR: rt.mapl.PLNNR, ops: rt.ops.map(o => ({ VORNR: o.VORNR, ARBPL: workCenter(luw, o.ARBID)?.ARBPL || '', LTXA1: o.LTXA1, VGW01: o.VGW01, VGW02: o.VGW02, VGE02: o.VGE02 })) } : null
      };
    });
  });
  route('GET', '/api/ecc/stock', () => { const luw = ro(); return luw.select('MARD').map(s => ({ ...s, display: alphaOut(s.MATNR), MAKTX: description(luw, s.MATNR) })); });
  route('GET', '/api/ecc/sales', () => {
    const luw = ro();
    return luw.select('VBAK').reverse().map(k => ({ ...k, customer: luw.get('KNA1', { KUNNR: k.KUNNR })?.NAME1 || '', status: luw.get('VBUK', { VBELN: k.VBELN }), items: luw.select('VBAP', i => i.VBELN === k.VBELN).map(i => ({ ...i, display: alphaOut(i.MATNR) })) }));
  });
  route('GET', '/api/ecc/docs', ({ q }) => {
    const luw = ro();
    const max = Math.min(500, +(q.get('max') || 50));
    const heads = luw.select('MKPF').sort((a, b) => (a.CPUDT + a.CPUTM + a.MBLNR < b.CPUDT + b.CPUTM + b.MBLNR ? 1 : -1)).slice(0, max);
    return heads.map(h => ({ ...h, items: luw.select('MSEG', r => r.MBLNR === h.MBLNR && r.MJAHR === h.MJAHR).map(i => ({ ...i, display: alphaOut(i.MATNR), MAKTX: description(luw, i.MATNR) })) }));
  });
  route('GET', '/api/ecc/tables', () => TABLE_NAMES.map(name => [name, TABLES[name]] as const).map(([name, d]) => ({ name, text: d.text, key: d.key, rows: store.count(name), fields: d.fields.map(f => ({ name: f.name, type: f.type, len: f.len, dec: f.dec, text: f.text })) })));
  route('GET', '/api/ecc/tables/:tab', ({ params, q }) => {
    const tab = (params['tab'] ?? '').toUpperCase();
    const def = tableDef(tab);
    if (!def) { throw bad(404, 'no table ' + tab); }
    let pred: Predicate;
    try { pred = compileWhere(q.get('where') || '', def.fields); } catch (e) { throw bad(400, 'WHERE: ' + (e as Error).message); }
    const max = Math.min(5000, +(q.get('max') || 500));
    const rows = ro().select(tab as TableName, pred);
    return { table: tab, total: rows.length, rows: rows.slice(0, max) };
  });
  route('GET', '/api/ecc/functions', () => Object.keys(sys.functions).sort().map(n => sys.describe(n)));
  route('POST', '/api/ecc/call', ({ body: raw }) => {
    const d = decodeUiCall(raw);
    if (!d.ok) { throw bad(400, d.error); }
    const body = d.value;
    const u = usersOf(sys.cfg()).find(x => (x.role || 'full') === 'full');
    if (!u) { throw bad(409, 'no full-access RFC user configured'); }
    const conn = sys.open({ user: u.user, passwd: u.password, client: sys.cfg().client, lang: 'EN', remote: 'config UI' });
    try {
      const result = sys.call(conn, body.functionName, body.parameters);
      let commit = null;
      if (body.commit) { commit = sys.call(conn, 'BAPI_TRANSACTION_COMMIT', { WAIT: 'X' }); }
      return { result, commit, rolledBackRows: conn.luw.dirty };
    } catch (e) {
      if (e instanceof RfcError) { return [e.http || 500, { error: e.rfc }]; }
      throw e;
    } finally { sys.close(conn); }
  });
  route('POST', '/api/ecc/locks', ({ body }) => {
    const l = decodeUiLock(body);
    if (!l.ok) { throw bad(400, l.error); }
    sys.foreignLock(l.value.object, l.value.arg, l.value.user);
    return { locked: true };
  });
  route('DELETE', '/api/ecc/locks', ({ q }) => { sys.dropLock(q.get('object'), q.get('arg')); return { released: true }; });
  route('POST', '/api/ecc/users/:user/unlock', ({ params }) => { const user = params['user'] ?? ''; sys.unlockUser(user); return { unlocked: user.toUpperCase() }; });
  route('POST', '/api/ecc/reset', () => {
    for (const c of [...sys.connections.values()]) { sys.close(c); }
    sys.locks.clear();
    const r = seed(store, { now: new Date() });
    note({ kind: 'reset', ...r });
    sys.emit('locks');
    return r;
  });
}

type MsgRow = { TYPE?: unknown; MESSAGE?: unknown };
function firstMsg(r: Readonly<Record<string, unknown>> | undefined): string | null {
  if (!r) { return null; }
  const det = r['DETAIL_RETURN'];
  const rows = ([r['RETURN'], ...(Array.isArray(det) ? det : [])].flat() as (MsgRow | null | undefined)[]).filter((x): x is MsgRow => !!x && !!x.TYPE);
  const m = rows.find(x => x.TYPE === 'E' || x.TYPE === 'A') || rows[0];
  return m ? `${m.TYPE}: ${m.MESSAGE}` : (r['ORDER_NUMBER'] ? `order ${r['ORDER_NUMBER']}` : r['MATERIALDOCUMENT'] ? `doc ${r['MATERIALDOCUMENT']}` : null);
}

/* KPI tags: written from the database every 2 s and shortly after commits and lock changes (a burst of them once) */
export function kpis(sim: Sim, sys: EccSystem, store: Store): () => void {
  const set = (id: string, v: unknown): void => { if (sim.tag(id)) { try { sim.write(id, v, 'sim'); } catch { /* tag type changed by the user */ } } };
  const update = () => {
    const luw = new Luw(store);
    const orders = luw.select('AUFK', r => r.AUTYP === '10');
    const status = orders.map(o => orderStatus(luw, o.OBJNR));
    const count = (is: StatusCode, ...not: StatusCode[]): number => status.filter(s => s.includes(is) && !not.some(n => s.includes(n))).length;
    set('OrdersCreated', count('CRTD', 'DLFL'));
    set('OrdersReleased', count('REL', 'TECO', 'DLFL'));
    set('OrdersTeco', count('TECO'));
    set('OpenConnections', sys.connections.size);
    set('OpenLuwRows', [...sys.connections.values()].reduce((a, c) => a + c.luw.dirty, 0));
    set('EnqueueLocks', sys.locks.size);
    set('RfcCalls', sys.stats.calls);
    set('RfcErrors', sys.stats.errors);
    set('Commits', sys.stats.commits);
    set('Rollbacks', sys.stats.rollbacks);
    const last = luw.select('MKPF').reduce<{ MBLNR: string; MJAHR: string } | null>((a, h) => (!a || h.MJAHR + h.MBLNR > a.MJAHR + a.MBLNR ? h : a), null);
    set('LastMaterialDocument', last ? last.MBLNR : '');
    set('LastOrderNumber', orders.length ? orders[orders.length - 1]!.AUFNR : '');
    set('FinishedGoodsStock', luw.select('MARD', r => r.LGORT === '0003').reduce((a, r) => a + r.LABST, 0));
  };
  update();
  const t = setInterval(update, 2000);
  t.unref?.();
  let soon: NodeJS.Timeout | null = null;
  const onUpd = () => { soon ??= setTimeout(() => { soon = null; update(); }, 100); };
  sys.on('update', onUpd);
  sys.on('locks', onUpd);
  return () => { clearInterval(t); if (soon) { clearTimeout(soon); } sys.off('update', onUpd); sys.off('locks', onUpd); };
}
