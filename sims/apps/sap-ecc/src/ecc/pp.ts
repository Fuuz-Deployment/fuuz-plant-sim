/*
 * Production orders: BOM and routing lookup, order creation (numbers, operations, reservations,
 * scheduling), change, release, technical completion, deletion flag, confirmations with backflush,
 * and the views the GET BAPIs return. Shared by the BAPIs and the seed.
 *
 * ctx everywhere: { luw, store, sys, conn, now }
 */
import { msg, fail, matnr as toMatnr, aufnr as toAufnr, alphaOut, extQty, today, nowTime, addDays, pad, BapiError } from './abap.ts';
import type { Msg } from './abap.ts';
import { orderStatus, setStatus, orderObjnr, opObjnr, statusLine } from './status.ts';
import type { StatusCode } from './status.ts';
import { material, plantData, description, postGoodsMovement } from './mm.ts';
import type { GmItem, Loose, PostCtx } from './mm.ts';
import type { RowInput, StructRow, TableRow } from './ddic.ts';
import type { Luw } from './store.ts';

/* one production order as the BAPIs see it */
export interface OrderOp { afvc: TableRow<'AFVC'>; afvv: TableRow<'AFVV'>; status: StatusCode[] }
export interface Order {
  aufnr: string; aufk: TableRow<'AUFK'>; afko: TableRow<'AFKO'>; afpo: TableRow<'AFPO'>;
  ops: OrderOp[]; comps: TableRow<'RESB'>[]; status: StatusCode[];
}
export interface Bom { mast: TableRow<'MAST'>; stko: TableRow<'STKO'>; items: TableRow<'STPO'>[] }
export interface Routing { mapl: TableRow<'MAPL'>; plko: TableRow<'PLKO'> | null; ops: TableRow<'PLPO'>[] }
/* what scheduling reads of an operation (a routing operation or an order's AFVV) */
interface SchedOp { BMSCH: number; VGW01: number; VGE01: string; VGW02: number; VGE02: string }
export type OrderCreate = Loose<StructRow<'BAPI_PP_ORDER_CREATE'>>;
export type TimeTicket = Loose<StructRow<'BAPI_PP_TIMETICKET'>>;

const r3 = (n: number): number => Math.round(n * 1000) / 1000;
const MIN_PER_DAY = 480;   /* one 8-hour shift */
const toMin = (v: number, u: string): number => (u === 'H' ? v * 60 : u === 'S' ? v / 60 : v);

/* ── master data ──────────────────────────────────────────────────────────────────────────── */
export function bomFor(luw: Luw, m: unknown, werks: unknown, stlan = '1', stlal = '01', date: string | null = null): Bom | null {
  const mast = luw.get('MAST', { MATNR: toMatnr(m), WERKS: werks, STLAN: stlan || '1', STLAL: stlal || '01' });
  if (!mast) { return null; }
  const stko = luw.select('STKO', r => r.STLTY === 'M' && r.STLNR === mast.STLNR && r.STLAL === mast.STLAL)[0];
  if (!stko || stko.LOEKZ === 'X') { return null; }
  const items = luw.select('STPO', r => r.STLTY === 'M' && r.STLNR === mast.STLNR && r.LKENZ !== 'X' && (!date || r.DATUV <= date))
    .sort((a, b) => (a.POSNR < b.POSNR ? -1 : 1));
  return { mast, stko, items };
}
export function routingFor(luw: Luw, m: unknown, werks: unknown, group: string | undefined = '', counter: string | undefined = ''): Routing | null {
  const mapl = luw.select('MAPL', r => r.MATNR === toMatnr(m) && r.WERKS === werks && r.PLNTY === 'N' && r.LOEKZ !== 'X' && (!group || r.PLNNR === group) && (!counter || r.PLNAL === counter))[0];
  if (!mapl) { return null; }
  const plko = luw.get('PLKO', { PLNTY: 'N', PLNNR: mapl.PLNNR, PLNAL: mapl.PLNAL });
  const ops = luw.select('PLPO', r => r.PLNTY === 'N' && r.PLNNR === mapl.PLNNR && r.PLNAL === mapl.PLNAL).sort((a, b) => (a.VORNR < b.VORNR ? -1 : 1));
  return { mapl, plko, ops };
}
export const workCenter = (luw: Luw, arbid: string): TableRow<'CRHD'> | null => luw.get('CRHD', { OBJTY: 'A', OBJID: arbid });
export const workCenterByName = (luw: Luw, arbpl: string, werks: string): TableRow<'CRHD'> | null => luw.select('CRHD', r => r.ARBPL === arbpl && r.WERKS === werks)[0] || null;

/* ── reading an order ─────────────────────────────────────────────────────────────────────── */
export function loadOrder(luw: Luw, a: unknown): Order | null {
  const aufnr = toAufnr(a);
  const aufk = luw.get('AUFK', { AUFNR: aufnr });
  if (!aufk || aufk.AUTYP !== '10') { return null; }
  const afko = luw.get('AFKO', { AUFNR: aufnr })!;
  const afpo = luw.get('AFPO', { AUFNR: aufnr, POSNR: '0001' })!;
  const ops = luw.select('AFVC', r => r.AUFPL === afko.AUFPL).map(afvc => ({ afvc, afvv: luw.get('AFVV', afvc)!, status: orderStatus(luw, afvc.OBJNR) }));
  const comps = luw.select('RESB', r => r.RSNUM === afko.RSNUM);
  return { aufnr, aufk, afko, afpo, ops, comps, status: orderStatus(luw, aufk.OBJNR) };
}

const orderLock = (ctx: PostCtx, aufnr: string): void => {
  const holder = ctx.sys.lock(ctx.conn, 'ESORDER', aufnr);
  if (holder) { throw new BapiError(msg('E', 'CO', '469', 'Order &1 is already being processed by &2', alphaOut(aufnr), holder), { locked: true }); }
};
const notIn = (o: Order, codes: readonly StatusCode[]): void => { for (const c of codes) { if (o.status.includes(c)) { fail('BS', '013', 'System status &1 is active (ORD &2)', c, alphaOut(o.aufnr)); } } };

/* ── scheduling ───────────────────────────────────────────────────────────────────────────── */
function schedule(ops: readonly SchedOp[], qty: number, start: string, end: string | null): { start: string; finish: string; dates: [string, string][] } {
  const durs = ops.map(o => {
    const base = o.BMSCH || 1;
    const min = toMin(o.VGW01, o.VGE01) + toMin(o.VGW02, o.VGE02) * qty / base;
    return Math.max(1, Math.ceil(min / MIN_PER_DAY));
  });
  const total = durs.reduce((a, b) => a + b, 0);
  let s = start;
  if (!start || start === '00000000') { s = addDays(end as string, -total); }
  const dates: [string, string][] = [];
  let d = s;
  for (const n of durs) { dates.push([d, addDays(d, n - 1)]); d = addDays(d, n); }
  return { start: s, finish: dates.length ? dates[dates.length - 1]![1] : s, dates };
}

/* ── create ───────────────────────────────────────────────────────────────────────────────── */
export function createOrder(ctx: PostCtx, d: OrderCreate): { aufnr: string; auart: string; warnings: Msg[] } {
  const { luw, store, conn, now } = ctx;
  const m = toMatnr(d.MATERIAL);
  if (!m) { fail('CO', '011', 'Enter a material'); }
  const werks = d.PLANT ?? '';
  if (!werks) { fail('CO', '012', 'Enter a plant'); }
  const mara = material(luw, m);
  if (!mara) { fail('M3', '305', 'The material &1 does not exist or is not activated', alphaOut(m)); }
  const marc = plantData(luw, m, werks);
  if (!marc) { fail('CO', '016', 'Material &1 is not maintained in plant &2', alphaOut(m), werks); }
  if (marc.LVORM === 'X' || mara.LVORM === 'X') { fail('M3', '347', 'Material &1 is flagged for deletion', alphaOut(m)); }
  if (!['E', 'X'].includes(marc.BESKZ)) { fail('CO', '017', 'Material &1 is not produced in-house in plant &2', alphaOut(m), werks); }
  const auart = d.ORDER_TYPE ?? '';
  if (!auart) { fail('CO', '018', 'Enter an order type'); }
  const t003o = luw.get('T003O', { AUART: auart });
  if (!t003o || t003o.AUTYP !== '10') { fail('CO', '019', 'Order type &1 does not exist', auart); }
  const qty = +(d.QUANTITY as number);
  if (!(qty > 0)) { fail('CO', '220', 'Enter an order quantity greater than zero'); }
  if (d.QUANTITY_UOM && d.QUANTITY_UOM !== mara.MEINS) { fail('CO', '221', 'Unit &1 is not defined for material &2', d.QUANTITY_UOM, alphaOut(m)); }
  if (d.ORDER_NUMBER) { fail('CO', '030', 'External number assignment is not allowed for order type &1', auart); }
  const startDate = d.BASIC_START_DATE ?? '', endDate = d.BASIC_END_DATE ?? '';
  const hasStart = startDate && startDate !== '00000000';
  const hasEnd = endDate && endDate !== '00000000';
  if (hasStart && hasEnd && endDate < startDate) { fail('CO', '064', 'Basic finish date &1 is before the basic start date &2', endDate, startDate); }
  if (d.SALES_ORDER) {
    const vbak = luw.get('VBAK', { VBELN: d.SALES_ORDER.padStart(10, '0') });
    if (!vbak) { fail('V1', '302', 'Sales document &1 does not exist', d.SALES_ORDER); }
  }

  const routing = routingFor(luw, m, werks, d.ROUTING_GROUP, d.ROUTING_COUNTER);
  const bom = bomFor(luw, m, werks, d.BOM_USAGE || '1', d.BOM_ALTERNATIVE || '01');

  /* numbers: drawn now, kept even if the LUW is rolled back */
  const aufnr = store.nextNumber('AUFTRAG', '01');
  if (!aufnr) { fail('CO', '031', 'Number range for order type &1 is exhausted', auart); }
  const aufpl = store.nextNumber('AUFPL', '01') as string;
  const rsnum = bom && bom.items.length ? store.nextNumber('RESERVIERG', '01') : '';
  const opsSrc: readonly (SchedOp & RowInput<TableRow<'PLPO'>> & { VORNR: string; MEINH: string })[] = routing ? routing.ops : [{ VORNR: '0010', STEUS: 'PP01', ARBID: '00000000', LTXA1: 'Default operation', BMSCH: 1, MEINH: mara.MEINS, VGW01: 0, VGE01: 'MIN', VGW02: 0, VGE02: 'MIN', VGW03: 0, VGE03: 'MIN' }];
  const start = hasStart ? startDate : hasEnd ? '' : today(now);
  const sch = schedule(opsSrc, qty, start, hasEnd ? endDate : null);
  const finish = hasEnd ? endDate : sch.finish;
  const objnr = orderObjnr(aufnr);
  const user = conn.user;
  const day = today(now);

  luw.insert('AUFK', { AUFNR: aufnr, AUART: auart, AUTYP: '10', ERNAM: user, ERDAT: day, KTEXT: description(luw, m), WERKS: werks, OBJNR: objnr });
  luw.insert('AFKO', {
    AUFNR: aufnr, GSTRP: sch.start, GSUZP: d.BASIC_START_TIME || '070000', GLTRP: finish, GLUZP: d.BASIC_END_TIME || '153000',
    GSTRS: sch.start, GSUZS: '070000', GLTRS: sch.finish, GLUZS: '153000',
    GAMNG: qty, GASMG: +d.SCRAP_QUANTITY! || 0, GMEIN: mara.MEINS, PLNBEZ: m,
    PLNTY: routing ? 'N' : '', PLNNR: routing?.mapl.PLNNR || '', PLNAL: routing?.mapl.PLNAL || '',
    STLNR: bom?.mast.STLNR || '', STLAL: bom?.mast.STLAL || '', AUFPL: aufpl, RSNUM: rsnum,
    DISPO: d.MRP_CONTROLLER || marc.DISPO, FEVOR: d.PROD_SCHEDULER || marc.FEVOR, APRIO: d.PRIORITY || ''
  });
  luw.insert('AFPO', {
    AUFNR: aufnr, POSNR: '0001', MATNR: m, PSMNG: qty, PSAMG: +d.SCRAP_QUANTITY! || 0, MEINS: mara.MEINS, DWERK: werks,
    LGORT: d.STORAGE_LOCATION || marc.LGFSB || '', DAUAT: auart, WEPOS: 'X', KDAUF: d.SALES_ORDER ? d.SALES_ORDER.padStart(10, '0') : '', KDPOS: d.SALES_ORDER_ITEM || '', DGLTP: finish
  });
  setStatus(luw, objnr, 'CRTD');
  const apl: { aplzl: string; vornr: string }[] = [];
  opsSrc.forEach((o, i) => {
    const aplzl = pad(i + 1, 8);
    const rueck = store.nextNumber('RUECKMELD', '01');
    luw.insert('AFVC', { AUFPL: aufpl, APLZL: aplzl, VORNR: o.VORNR, STEUS: o.STEUS, ARBID: o.ARBID, WERKS: werks, LTXA1: o.LTXA1, RUECK: rueck, RMZHL: '0', OBJNR: opObjnr(aufpl, aplzl), AUFNR: aufnr });
    luw.insert('AFVV', {
      AUFPL: aufpl, APLZL: aplzl, MGVRG: qty, MEINH: o.MEINH || mara.MEINS, BMSCH: o.BMSCH,
      VGW01: o.VGW01, VGE01: o.VGE01, VGW02: o.VGW02, VGE02: o.VGE02, VGW03: o.VGW03, VGE03: o.VGE03,
      FSAVD: sch.dates[i]![0], FSEDD: sch.dates[i]![1]
    });
    setStatus(luw, opObjnr(aufpl, aplzl), 'CRTD');
    apl.push({ aplzl, vornr: o.VORNR });
  });
  if (bom) {
    const factor = qty / (bom.stko.BMENG || 1);
    bom.items.forEach((it, i) => {
      const cm = plantData(luw, it.IDNRK, werks);
      const req = it.FMENG === 'X' ? it.MENGE : r3(it.MENGE * factor * (1 + (it.AUSCH || 0) / 100));
      luw.insert('RESB', {
        RSNUM: rsnum, RSPOS: pad(i + 1, 4), RSART: '', MATNR: it.IDNRK, WERKS: werks, LGORT: it.LGORT || cm?.LGPRO || '',
        BDTER: sch.start, BDMNG: req, MEINS: it.MEINS, AUFNR: aufnr, AUFPL: aufpl, APLZL: apl[0]!.aplzl, VORNR: apl[0]!.vornr,
        POSNR: it.POSNR, BWART: '261', RGEKZ: it.RGEKZ || cm?.RGEKZ || ''
      });
    });
  }
  ctx.sys.lock(conn, 'ESORDER', aufnr);
  return { aufnr, auart, warnings: routing ? [] : [msg('W', 'CO', '120', 'No routing found for material &1; default operation created', alphaOut(m))] };
}

/* ── change ───────────────────────────────────────────────────────────────────────────────── */
export function changeOrder(ctx: PostCtx, a: string, d: StructRow<'BAPI_PP_ORDER_CHANGE'>, x: StructRow<'BAPI_PP_ORDER_CHANGEX'>): Order {
  const { luw } = ctx;
  const o = loadOrder(luw, a);
  if (!o) { fail('C6', '003', 'Order &1 does not exist', alphaOut(toAufnr(a))); }
  notIn(o, ['TECO', 'CLSD', 'DLFL']);
  orderLock(ctx, o.aufnr);
  const afko: { -readonly [K in keyof TableRow<'AFKO'>]?: TableRow<'AFKO'>[K] } = {};
  const set = <F extends keyof TableRow<'AFKO'>>(flag: keyof StructRow<'BAPI_PP_ORDER_CHANGEX'>, f: F, v: TableRow<'AFKO'>[F]): void => { if (x[flag] === 'X') { afko[f] = v; } };
  set('BASIC_START_DATE', 'GSTRP', d.BASIC_START_DATE);
  set('BASIC_START_TIME', 'GSUZP', d.BASIC_START_TIME);
  set('BASIC_END_DATE', 'GLTRP', d.BASIC_END_DATE);
  set('BASIC_END_TIME', 'GLUZP', d.BASIC_END_TIME);
  set('PRIORITY', 'APRIO', d.PRIORITY);
  set('MRP_CONTROLLER', 'DISPO', d.MRP_CONTROLLER);
  set('PROD_SCHEDULER', 'FEVOR', d.PROD_SCHEDULER);
  set('SCRAP_QUANTITY', 'GASMG', +d.SCRAP_QUANTITY);
  const start = afko.GSTRP ?? o.afko.GSTRP, end = afko.GLTRP ?? o.afko.GLTRP;
  if (end < start) { fail('CO', '064', 'Basic finish date &1 is before the basic start date &2', end, start); }
  let qty = o.afko.GAMNG;
  if (x.QUANTITY === 'X') {
    qty = +d.QUANTITY;
    if (!(qty > 0)) { fail('CO', '220', 'Enter an order quantity greater than zero'); }
    if (qty < o.afpo.WEMNG) { fail('CO', '222', 'Order quantity &1 is less than the quantity already delivered &2', extQty(qty), extQty(o.afpo.WEMNG)); }
    afko.GAMNG = qty;
    const f = qty / (o.afko.GAMNG || 1);
    luw.update('AFPO', o.afpo, { PSMNG: qty, ...(x.STORAGE_LOCATION === 'X' ? { LGORT: d.STORAGE_LOCATION } : {}) });
    for (const op of o.ops) { luw.update('AFVV', op.afvv, { MGVRG: qty }); }
    for (const c of o.comps) { luw.update('RESB', c, { BDMNG: r3(c.BDMNG * f) }); }
  } else if (x.STORAGE_LOCATION === 'X') {
    luw.update('AFPO', o.afpo, { LGORT: d.STORAGE_LOCATION });
  }
  if (x.BASIC_START_DATE === 'X' || x.BASIC_END_DATE === 'X' || x.QUANTITY === 'X') {
    const sch = schedule(o.ops.map(op => op.afvv), qty, start, null);
    afko.GSTRS = sch.start; afko.GLTRS = sch.finish;
    o.ops.forEach((op, i) => luw.update('AFVV', luw.get('AFVV', op.afvv)!, { FSAVD: sch.dates[i]![0], FSEDD: sch.dates[i]![1] }));
    luw.update('AFPO', luw.get('AFPO', o.afpo)!, { DGLTP: end });
    for (const c of o.comps) { luw.update('RESB', luw.get('RESB', c)!, { BDTER: sch.start }); }
  }
  luw.update('AFKO', o.afko, afko);
  luw.update('AUFK', o.aufk, { AENAM: ctx.conn.user, AEDAT: today(ctx.now) });
  return loadOrder(luw, o.aufnr)!;
}

/* ── status changes (one order each; the BAPIs collect the messages) ──────────────────────── */
export function releaseOrder(ctx: PostCtx, a: unknown): Msg {
  const { luw } = ctx;
  const o = loadOrder(luw, a);
  if (!o) { fail('C6', '003', 'Order &1 does not exist', alphaOut(toAufnr(a))); }
  if (o.status.includes('REL')) { return msg('W', 'CO', '094', 'Order &1 has already been released', alphaOut(o.aufnr)); }
  notIn(o, ['TECO', 'CLSD', 'DLFL']);
  orderLock(ctx, o.aufnr);
  setStatus(luw, o.aufk.OBJNR, 'CRTD', false);
  setStatus(luw, o.aufk.OBJNR, 'REL');
  setStatus(luw, o.aufk.OBJNR, 'PRC');
  setStatus(luw, o.aufk.OBJNR, 'SETC');
  for (const op of o.ops) { setStatus(luw, op.afvc.OBJNR, 'CRTD', false); setStatus(luw, op.afvc.OBJNR, 'REL'); }
  luw.update('AFKO', o.afko, { FTRMI: today(ctx.now) });
  return msg('S', 'CO', '093', 'Order &1 released', alphaOut(o.aufnr));
}
export function completeTech(ctx: PostCtx, a: unknown): Msg {
  const { luw } = ctx;
  const o = loadOrder(luw, a);
  if (!o) { fail('C6', '003', 'Order &1 does not exist', alphaOut(toAufnr(a))); }
  if (o.status.includes('TECO')) { return msg('W', 'CO', '095', 'Order &1 is already technically completed', alphaOut(o.aufnr)); }
  notIn(o, ['CLSD', 'DLFL']);
  orderLock(ctx, o.aufnr);
  setStatus(luw, o.aufk.OBJNR, 'TECO');
  luw.update('AUFK', o.aufk, { IDAT2: today(ctx.now), AENAM: ctx.conn.user, AEDAT: today(ctx.now) });
  for (const c of o.comps) { if (c.ENMNG < c.BDMNG) { luw.update('RESB', c, { KZEAR: 'X' }); } }
  return msg('S', 'CO', '096', 'Order &1 technically completed', alphaOut(o.aufnr));
}
export function revokeTech(ctx: PostCtx, a: unknown): Msg {
  const { luw } = ctx;
  const o = loadOrder(luw, a);
  if (!o) { fail('C6', '003', 'Order &1 does not exist', alphaOut(toAufnr(a))); }
  if (!o.status.includes('TECO')) { fail('CO', '097', 'Order &1 is not technically completed', alphaOut(o.aufnr)); }
  notIn(o, ['CLSD', 'DLFL']);
  orderLock(ctx, o.aufnr);
  setStatus(luw, o.aufk.OBJNR, 'TECO', false);
  luw.update('AUFK', o.aufk, { IDAT2: '00000000' });
  return msg('S', 'CO', '098', 'Technical completion of order &1 revoked', alphaOut(o.aufnr));
}
export function setDeletionFlag(ctx: PostCtx, a: unknown): Msg {
  const { luw } = ctx;
  const o = loadOrder(luw, a);
  if (!o) { fail('C6', '003', 'Order &1 does not exist', alphaOut(toAufnr(a))); }
  if (o.status.includes('DLFL')) { return msg('W', 'CO', '099', 'Order &1 is already flagged for deletion', alphaOut(o.aufnr)); }
  if (!o.status.includes('TECO') && (o.status.includes('GMPS') || o.status.includes('PCNF') || o.status.includes('CNF'))) {
    fail('CO', '100', 'Order &1 has confirmations or goods movements; complete it technically first', alphaOut(o.aufnr));
  }
  orderLock(ctx, o.aufnr);
  setStatus(luw, o.aufk.OBJNR, 'DLFL');
  luw.update('AUFK', o.aufk, { LOEKZ: 'X', AENAM: ctx.conn.user, AEDAT: today(ctx.now) });
  for (const c of o.comps) { luw.update('RESB', c, { XLOEK: 'X' }); }
  return msg('S', 'CO', '101', 'Deletion flag set for order &1', alphaOut(o.aufnr));
}

/* recompute order / operation confirmation statuses from the quantities */
function refreshConfStatus(luw: Luw, aufnr: string): void {
  const o = loadOrder(luw, aufnr)!;
  let all = o.ops.length > 0, any = false;
  for (const op of o.ops) {
    const confs = luw.select('AFRU', r => r.RUECK === op.afvc.RUECK && r.STOKZ !== 'X');
    const cancelled = new Set(luw.select('AFRU', r => r.RUECK === op.afvc.RUECK && r.STOKZ === 'X').map(r => r.STZHL));
    const live = confs.filter(r => !cancelled.has(r.RMZHL));
    const fin = live.some(r => r.AUERU === 'X');
    const has = live.length > 0;
    setStatus(luw, op.afvc.OBJNR, 'CNF', fin);
    setStatus(luw, op.afvc.OBJNR, 'PCNF', has && !fin);
    if (!fin) { all = false; }
    if (has) { any = true; }
  }
  setStatus(luw, o.aufk.OBJNR, 'CNF', all);
  setStatus(luw, o.aufk.OBJNR, 'PCNF', any && !all);
  const last = o.ops[o.ops.length - 1];
  if (last) {
    const lv = luw.get('AFVV', last.afvv)!;
    luw.update('AFKO', luw.get('AFKO', o.afko)!, { IGMNG: lv.LMNGA, IASMG: lv.XMNGA, GETRI: all ? (lv.IEDD || '00000000') : '00000000' });
  }
}

/*
 * One time ticket (BAPI_PP_TIMETICKET). Returns { rueck, rmzhl, mblnr, warnings }.
 * goodsMovements: extra BAPI2017_GM_ITEM_CREATE rows linked to this ticket.
 */
export function confirmOperation(ctx: PostCtx, tt: TimeTicket, goodsMovements: readonly GmItem[] = [], { postWrongEntries = '' }: { postWrongEntries?: string } = {}): { rueck: string; rmzhl: string; mblnr: string; aufnr: string; warnings: Msg[] } {
  const { luw, now } = ctx;
  let afvc: TableRow<'AFVC'> | undefined;
  if (tt.CONF_NO && !/^0+$/.test(tt.CONF_NO)) {
    const confNo = tt.CONF_NO;
    afvc = luw.select('AFVC', r => r.RUECK === confNo)[0];
    if (!afvc) { fail('RU', '017', 'Confirmation number &1 does not exist', alphaOut(tt.CONF_NO)); }
  } else {
    if (!tt.ORDERID) { fail('RU', '018', 'Enter an order or a confirmation number'); }
    const a = toAufnr(tt.ORDERID);
    const afko = luw.get('AFKO', { AUFNR: a });
    if (!afko) { fail('C6', '003', 'Order &1 does not exist', alphaOut(a)); }
    const vornr = String(tt.OPERATION || '').padStart(4, '0');
    const aufpl = afko.AUFPL;
    afvc = luw.select('AFVC', r => r.AUFPL === aufpl && r.VORNR === vornr)[0];
    if (!afvc) { fail('RU', '019', 'Operation &1 does not exist in order &2', vornr, alphaOut(a)); }
  }
  const op0 = afvc;
  const o = loadOrder(luw, op0.AUFNR)!;
  notIn(o, ['CRTD', 'CLSD', 'DLFL']);
  if (!o.status.includes('REL')) { fail('BS', '013', 'System status &1 is active (ORD &2)', 'CRTD', alphaOut(o.aufnr)); }
  orderLock(ctx, o.aufnr);
  const afvv = luw.get('AFVV', op0)!;
  if (tt.CONF_QUAN_UNIT && tt.CONF_QUAN_UNIT !== afvv.MEINH) { fail('RU', '303', 'Unit &1 is not the operation unit &2', tt.CONF_QUAN_UNIT, afvv.MEINH); }
  const yld = +(tt.YIELD as number) || 0, scrap = +(tt.SCRAP as number) || 0, rework = +(tt.REWORK as number) || 0;
  if (yld < 0 || scrap < 0 || rework < 0) { fail('RU', '301', 'Quantities must not be negative'); }
  const acts: [number, number, number] = [+(tt.CONF_ACTIVITY1 as number) || 0, +(tt.CONF_ACTIVITY2 as number) || 0, +(tt.CONF_ACTIVITY3 as number) || 0];
  if (!yld && !scrap && !rework && !acts.some(Boolean) && tt.FIN_CONF !== 'X') { fail('RU', '300', 'Enter a quantity or an activity to confirm'); }
  const warnings: Msg[] = [];
  const op = o.ops.find(x => x.afvc.APLZL === op0.APLZL)!;
  if (op.status.includes('CNF')) { warnings.push(msg('W', 'RU', '150', 'Operation &1 of order &2 is already finally confirmed', afvc.VORNR, alphaOut(o.aufnr))); }
  const totYield = r3(afvv.LMNGA + yld);
  if (totYield + afvv.XMNGA + scrap > afvv.MGVRG * 1.1 + 1e-9) { warnings.push(msg('W', 'RU', '151', 'Confirmed quantity exceeds the operation quantity by more than 10%')); }
  const final = tt.FIN_CONF === 'X' || (tt.FIN_CONF === '1' && totYield + afvv.XMNGA + scrap >= afvv.MGVRG - 1e-9);
  const rmzhl = pad(+afvc.RMZHL + 1, 8);
  const day = today(now);
  const postDate = tt.POSTG_DATE && tt.POSTG_DATE !== '00000000' ? tt.POSTG_DATE : day;

  /* goods movements: backflush the components allocated to this operation, plus any linked rows */
  const gm: GmItem[] = [];
  const qtyDone = yld + scrap;
  for (const c of o.comps) {
    if (c.RGEKZ !== 'X' || c.APLZL !== op0.APLZL || c.XLOEK === 'X' || !qtyDone) { continue; }
    const q = r3(c.BDMNG * qtyDone / (o.afko.GAMNG || 1));
    if (q > 0) { gm.push({ MATERIAL: c.MATNR, PLANT: c.WERKS, STGE_LOC: c.LGORT, MOVE_TYPE: '261', ENTRY_QNT: q, ENTRY_UOM: c.MEINS, ORDERID: o.aufnr, RESERV_NO: c.RSNUM, RES_ITEM: c.RSPOS, WITHDRAWN: final && tt.CLEAR_RES === 'X' ? 'X' : '' }); }
  }
  gm.push(...goodsMovements);
  let mblnr = '', mjahr = '';
  if (gm.length) {
    const r = postGoodsMovement(ctx, { PSTNG_DATE: postDate, HEADER_TXT: `Conf ${alphaOut(afvc.RUECK)}/${+rmzhl}` }, '03', gm.map(g => ({ ...g })), { anyCode: true });
    if (r.errors.length) {
      if (postWrongEntries === '1') {
        const weblnr = ctx.store.nextNumber('AFFW', '01');
        r.errors.forEach((e, i) => {
          const g = (gm[(e.row || 1) - 1] || gm[0])!;
          luw.insert('AFFW', { WEBLNR: weblnr, WEBLPOS: pad(i + 1, 4), MATNR: g.MATERIAL, WERKS: g.PLANT, LGORT: g.STGE_LOC, BWART: g.MOVE_TYPE, ERFMG: g.ENTRY_QNT, ERFME: g.ENTRY_UOM, AUFNR: o.aufnr, RSNUM: g.RESERV_NO || '', RSPOS: g.RES_ITEM || '', RUECK: afvc.RUECK, RMZHL: rmzhl, MSGID: e.m.id, MSGNO: e.m.number, MSGV1: e.m.v[0] || '', MSGV2: e.m.v[1] || '', MSGV3: e.m.v[2] || '', MSGV4: e.m.v[3] || '', ERSDA: day });
        });
        warnings.push(msg('W', 'RU', '505', '&1 goods movements failed and were saved for postprocessing (COGI)', r.errors.length));
      } else {
        throw new BapiError(r.errors[0]!.m);
      }
    } else {
      mblnr = r.mblnr ?? ''; mjahr = r.mjahr ?? '';
    }
  }

  luw.insert('AFRU', {
    RUECK: afvc.RUECK, RMZHL: rmzhl, ERSDA: day, ERZET: nowTime(now), ERNAM: tt.EX_CREATED_BY || ctx.conn.user, BUDAT: postDate,
    AUFNR: o.aufnr, AUFPL: afvc.AUFPL, APLZL: afvc.APLZL, VORNR: afvc.VORNR, ARBID: afvc.ARBID, WERKS: afvc.WERKS,
    LMNGA: yld, XMNGA: scrap, RMNGA: rework, MEINH: afvv.MEINH, AUERU: final ? 'X' : '', AUSOR: tt.CLEAR_RES || '',
    ISM01: acts[0], ILE01: tt.CONF_ACTI_UNIT1 || afvv.VGE01, ISM02: acts[1], ILE02: tt.CONF_ACTI_UNIT2 || afvv.VGE02, ISM03: acts[2], ILE03: tt.CONF_ACTI_UNIT3 || afvv.VGE03,
    ISDD: tt.EXEC_START_DATE !== '00000000' ? tt.EXEC_START_DATE : postDate, ISDZ: tt.EXEC_START_TIME, IEDD: tt.EXEC_FIN_DATE !== '00000000' ? tt.EXEC_FIN_DATE : postDate, IEDZ: tt.EXEC_FIN_TIME,
    GRUND: tt.DEV_REASON || '', LTXA1: tt.CONF_TEXT || '', WABLNR: mblnr, MJAHR: mjahr
  });
  luw.update('AFVC', afvc, { RMZHL: rmzhl });
  luw.update('AFVV', afvv, {
    LMNGA: totYield, XMNGA: r3(afvv.XMNGA + scrap), RMNGA: r3(afvv.RMNGA + rework),
    ISM01: r3(afvv.ISM01 + acts[0]), ISM02: r3(afvv.ISM02 + acts[1]), ISM03: r3(afvv.ISM03 + acts[2]),
    ISDD: afvv.ISDD !== '00000000' ? afvv.ISDD : postDate, IEDD: final ? postDate : afvv.IEDD
  });
  if (o.afko.GSTRI === '00000000') { luw.update('AFKO', luw.get('AFKO', o.afko)!, { GSTRI: postDate }); }
  if (final && tt.CLEAR_RES === 'X') {
    for (const c of o.comps) { if (c.APLZL === op0.APLZL) { const cur = luw.get('RESB', c)!; luw.update('RESB', cur, { KZEAR: 'X' }); } }
  }
  refreshConfStatus(luw, o.aufnr);
  return { rueck: afvc.RUECK, rmzhl, mblnr, aufnr: o.aufnr, warnings };
}

/* BAPI_PRODORDCONF_CANCEL */
export function cancelConfirmation(ctx: PostCtx, rueck: string, rmzhl: string, { postDate = '', text = '' }: { postDate?: string; text?: string } = {}): { rueck: string; rmzhl: string } {
  const { luw, now } = ctx;
  const conf = luw.get('AFRU', { RUECK: rueck, RMZHL: rmzhl });
  if (!conf) { fail('RU', '017', 'Confirmation &1 counter &2 does not exist', alphaOut(rueck), +rmzhl); }
  if (conf.STOKZ === 'X') { fail('RU', '125', 'Confirmation &1/&2 is itself a cancellation', alphaOut(rueck), +rmzhl); }
  if (luw.select('AFRU', r => r.RUECK === rueck && r.STOKZ === 'X' && r.STZHL === rmzhl).length) { fail('RU', '126', 'Confirmation &1/&2 has already been cancelled', alphaOut(rueck), +rmzhl); }
  const o = loadOrder(luw, conf.AUFNR)!;
  notIn(o, ['CLSD', 'DLFL']);
  orderLock(ctx, o.aufnr);
  const afvc = luw.get('AFVC', { AUFPL: conf.AUFPL, APLZL: conf.APLZL })!;
  const afvv = luw.get('AFVV', afvc)!;
  const day = today(now);
  const pd = postDate && postDate !== '00000000' ? postDate : day;
  /* reverse the goods movements of the confirmation */
  let mblnr = '', mjahr = '';
  if (conf.WABLNR) {
    const lines = luw.select('MSEG', r => r.MBLNR === conf.WABLNR && r.MJAHR === conf.MJAHR);
    const rev: Readonly<Record<string, string>> = { 101: '102', 261: '262', 102: '101', 262: '261' };
    const items = lines.map(l => ({ MATERIAL: l.MATNR, PLANT: l.WERKS, STGE_LOC: l.LGORT, MOVE_TYPE: rev[l.BWART] || l.BWART, ENTRY_QNT: l.MENGE, ENTRY_UOM: l.MEINS, ORDERID: l.AUFNR, RESERV_NO: l.RSNUM, RES_ITEM: l.RSPOS, MVT_IND: l.KZBEW, REF_DOC: l.MBLNR, REF_DOC_YR: l.MJAHR, REF_DOC_IT: l.ZEILE }));
    const r = postGoodsMovement(ctx, { PSTNG_DATE: pd, HEADER_TXT: `Cancel conf ${alphaOut(rueck)}/${+rmzhl}` }, '06', items, { anyCode: true });
    if (r.errors.length) { throw new BapiError(r.errors[0]!.m); }
    mblnr = r.mblnr ?? ''; mjahr = r.mjahr ?? '';
  }
  const newCnt = pad(+afvc.RMZHL + 1, 8);
  luw.insert('AFRU', { ...conf, RMZHL: newCnt, ERSDA: day, ERZET: nowTime(now), ERNAM: ctx.conn.user, BUDAT: pd, STOKZ: 'X', STZHL: rmzhl, LTXA1: text || conf.LTXA1, WABLNR: mblnr, MJAHR: mjahr });
  luw.update('AFVC', afvc, { RMZHL: newCnt });
  luw.update('AFVV', afvv, {
    LMNGA: r3(afvv.LMNGA - conf.LMNGA), XMNGA: r3(afvv.XMNGA - conf.XMNGA), RMNGA: r3(afvv.RMNGA - conf.RMNGA),
    ISM01: r3(afvv.ISM01 - conf.ISM01), ISM02: r3(afvv.ISM02 - conf.ISM02), ISM03: r3(afvv.ISM03 - conf.ISM03),
    IEDD: conf.AUERU === 'X' ? '00000000' : afvv.IEDD
  });
  refreshConfStatus(luw, o.aufnr);
  return { rueck, rmzhl: newCnt };
}

/* ── views for the GET BAPIs ──────────────────────────────────────────────────────────────── */
export function headerView(luw: Luw, o: Order): Record<string, unknown> & { _mara?: TableRow<'MARA'> | null } {
  const { afko, afpo, aufk } = o;
  const mara = material(luw, afpo.MATNR);
  return {
    ORDER_NUMBER: o.aufnr, PRODUCTION_PLANT: aufk.WERKS, MRP_CONTROLLER: afko.DISPO, PRODUCTION_SCHEDULER: afko.FEVOR,
    MATERIAL: afpo.MATNR, MATERIAL_TEXT: description(luw, afpo.MATNR), ORDER_TYPE: aufk.AUART, PRIORITY: afko.APRIO,
    ROUTING_NO: afko.AUFPL, RESERVATION_NUMBER: afko.RSNUM,
    START_DATE: afko.GSTRP, START_TIME: afko.GSUZP, FINISH_DATE: afko.GLTRP, FINISH_TIME: afko.GLUZP,
    PRODUCTION_START_DATE: afko.GSTRS, PRODUCTION_START_TIME: afko.GSUZS, PRODUCTION_FINISH_DATE: afko.GLTRS, PRODUCTION_FINISH_TIME: afko.GLUZS,
    ACTUAL_RELEASE_DATE: afko.FTRMI, ACTUAL_START_DATE: afko.GSTRI, ACTUAL_FINISH_DATE: afko.GETRI,
    TARGET_QUANTITY: afko.GAMNG, SCRAP: afko.GASMG, CONFIRMED_QUANTITY: afko.IGMNG, CONFIRMED_SCRAP: afko.IASMG, DELIVERED_QUANTITY: afpo.WEMNG,
    UNIT: afko.GMEIN, UNIT_ISO: isoUnit(afko.GMEIN), ENTERED_BY: aufk.ERNAM, ENTER_DATE: aufk.ERDAT, DELETION_FLAG: aufk.LOEKZ,
    SYSTEM_STATUS: statusLine(o.status), SALES_ORDER: afpo.KDAUF, SALES_ORDER_ITEM: afpo.KDPOS, INT_OBJ_NO: aufk.OBJNR,
    _mara: mara
  };
}
const ISO_UNITS: Readonly<Record<string, string>> = { EA: 'EA', PC: 'PCE', KG: 'KGM', G: 'GRM', L: 'LTR', M: 'MTR', H: 'HUR', MIN: 'MIN', CAR: 'CT', ST: 'PCE' };
export const isoUnit = (u: string): string => ISO_UNITS[u] || u;
export function itemView(luw: Luw, o: Order): Record<string, unknown> {
  const p = o.afpo;
  return { ORDER_NUMBER: o.aufnr, ORDER_ITEM_NUMBER: p.POSNR, MATERIAL: p.MATNR, MATERIAL_TEXT: description(luw, p.MATNR), QUANTITY: p.PSMNG, SCRAP: p.PSAMG, DELIVERED_QUANTITY: p.WEMNG, BASE_UNIT: p.MEINS, BASE_UNIT_ISO: isoUnit(p.MEINS), PLANT: p.DWERK, STORAGE_LOCATION: p.LGORT, DELIVERY_COMPL: p.ELIKZ, SALES_ORDER: p.KDAUF, SALES_ORDER_ITEM: p.KDPOS, FINISH_DATE: p.DGLTP };
}
export function operationView(luw: Luw, o: Order, op: OrderOp): Record<string, unknown> {
  const { afvc, afvv } = op;
  const wc = workCenter(luw, afvc.ARBID);
  return {
    ROUTING_NO: afvc.AUFPL, COUNTER: afvc.APLZL, SEQUENCE_NO: '000000', OPERATION_NUMBER: afvc.VORNR, CONTROL_KEY: afvc.STEUS, WORK_CENTER: wc?.ARBPL || '', PLANT: afvc.WERKS,
    DESCRIPTION: afvc.LTXA1, QUANTITY: afvv.MGVRG, UNIT: afvv.MEINH, BASE_QUANTITY: afvv.BMSCH,
    STANDARD_VALUE_01: afvv.VGW01, STANDARD_VALUE_01_UNIT: afvv.VGE01, STANDARD_VALUE_02: afvv.VGW02, STANDARD_VALUE_02_UNIT: afvv.VGE02, STANDARD_VALUE_03: afvv.VGW03, STANDARD_VALUE_03_UNIT: afvv.VGE03,
    CONFIRMED_YIELD: afvv.LMNGA, CONFIRMED_SCRAP: afvv.XMNGA, CONFIRMED_REWORK: afvv.RMNGA,
    EARL_SCHED_START_DATE: afvv.FSAVD, EARL_SCHED_FINISH_DATE: afvv.FSEDD, ACTUAL_START_DATE: afvv.ISDD, ACTUAL_FINISH_DATE: afvv.IEDD,
    CONF_NO: afvc.RUECK, CONF_CNT: afvc.RMZHL, SYSTEM_STATUS: statusLine(op.status)
  };
}
export function componentView(luw: Luw, o: Order, c: TableRow<'RESB'>): Record<string, unknown> {
  return {
    RESERVATION_NUMBER: c.RSNUM, RESERVATION_ITEM: c.RSPOS, RESERVATION_TYPE: c.RSART, DELETION_INDICATOR: c.XLOEK, MATERIAL: c.MATNR, MATERIAL_DESCRIPTION: description(luw, c.MATNR),
    PLANT: c.WERKS, STORAGE_LOCATION: c.LGORT, REQ_DATE: c.BDTER, REQ_QUAN: c.BDMNG, WITHDRAWN_QUANTITY: c.ENMNG, BASE_UOM: c.MEINS, BASE_UOM_ISO: isoUnit(c.MEINS),
    ITEM_NUMBER: c.POSNR, OPERATION: c.VORNR, ROUTING_NO: c.AUFPL, MOVEMENT_TYPE: c.BWART, BACKFLUSH: c.RGEKZ, FINAL_ISSUE: c.KZEAR, ORDER_NUMBER: o.aufnr
  };
}
