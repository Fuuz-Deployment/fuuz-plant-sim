/*
 * Inventory management: material lookups, storage location stock and goods movement posting
 * (shared by BAPI_GOODSMVT_CREATE, the confirmation BAPI's backflush and the seed).
 */
import { msg, matnr as toMatnr, aufnr as toAufnr, alphaOut, extQty, today, nowTime, pad } from './abap.ts';
import type { Msg } from './abap.ts';
import { orderStatus, setStatus, orderObjnr } from './status.ts';
import type { StructRow, TableRow } from './ddic.ts';
import type { Luw, Store } from './store.ts';

/* a structure as a caller fills it: any of its fields (BAPI imports arrive complete, internal callers pass some) */
export type Loose<R> = { readonly [K in keyof R]?: R[K] | undefined };
export type GmItem = Loose<StructRow<'BAPI2017_GM_ITEM_CREATE'>>;
export type GmHead = Loose<StructRow<'BAPI2017_GM_HEAD_01'>>;
/* who takes enqueue locks (the system; the seed's stand-in never conflicts) */
export interface Locker { lock(conn: { user: string }, object: string, arg: string): string | null }
/* what the posting logic needs of a call: the LUW, the number ranges, the enqueue, the user and the clock */
export interface PostCtx { luw: Luw; store: Store; sys: Locker; conn: { user: string }; now: Date; testrun?: boolean | undefined }
export interface Movement { shkzg: 'S' | 'H'; codes: readonly string[]; text: string; order?: 'gr' | 'gi'; kostl?: boolean; transfer?: boolean }
export interface GmError { row: number; m: Msg; field?: string }
export interface GmResult { mblnr?: string; mjahr?: string; errors: GmError[] }

/* movement types the simulator knows: direction, goods movement codes allowed, what they need */
export const MVT: Readonly<Record<string, Movement>> = {
  101: { shkzg: 'S', codes: ['01', '02'], text: 'GR goods receipt', order: 'gr' },
  102: { shkzg: 'H', codes: ['01', '02', '06'], text: 'GR for order reversal', order: 'gr' },
  201: { shkzg: 'H', codes: ['03'], text: 'GI for cost center', kostl: true },
  202: { shkzg: 'S', codes: ['03', '06'], text: 'RE for cost center', kostl: true },
  261: { shkzg: 'H', codes: ['03'], text: 'GI for order', order: 'gi' },
  262: { shkzg: 'S', codes: ['03', '06'], text: 'RE for order', order: 'gi' },
  311: { shkzg: 'H', codes: ['04'], text: 'TF trfr within plant', transfer: true },
  312: { shkzg: 'S', codes: ['04', '06'], text: 'TF trfr within plant reversal', transfer: true },
  501: { shkzg: 'S', codes: ['05'], text: 'Receipt w/o PO' },
  502: { shkzg: 'H', codes: ['05', '06'], text: 'Receipt w/o PO reversal' },
  551: { shkzg: 'H', codes: ['03'], text: 'GI scrapping', kostl: true },
  552: { shkzg: 'S', codes: ['03', '06'], text: 'GI scrapping reversal', kostl: true },
  561: { shkzg: 'S', codes: ['05'], text: 'Initial entry of stock' },
  562: { shkzg: 'H', codes: ['05', '06'], text: 'Initial entry reversal' },
  601: { shkzg: 'H', codes: [], text: 'GD goods issue:delvy' },
  602: { shkzg: 'S', codes: [], text: 'RE goods deliv. rev.' }
};
/* the reversal movement type of each */
export const REVERSAL: Readonly<Record<string, string>> = { 101: '102', 102: '101', 201: '202', 202: '201', 261: '262', 262: '261', 311: '312', 312: '311', 501: '502', 502: '501', 551: '552', 552: '551', 561: '562', 562: '561', 601: '602', 602: '601' };

/* the items of a material document that a reversal document already took back */
export const reversedItems = (luw: Luw, mblnr: string, mjahr: string): Set<string> => new Set(luw.select('MSEG', r => r.SMBLN === mblnr && r.SJAHR === mjahr).map(r => r.SMBLP));
/* the item that takes a posted one back; null for the receiving leg of a transfer, which goes with the issuing one */
export function reversalItem(l: TableRow<'MSEG'>): GmItem | null {
  if (MVT[l.BWART]?.transfer && l.SHKZG === 'S') { return null; }
  /* a 312 took stock from its receiving location back to its issuing one: the 311 that undoes it runs from there */
  const [from, to] = l.BWART === '312' ? [l.UMLGO, l.LGORT] : [l.LGORT, l.UMLGO];
  return {
    MATERIAL: l.MATNR, PLANT: l.WERKS, STGE_LOC: from, MOVE_STLOC: to, BATCH: l.CHARG, MOVE_TYPE: REVERSAL[l.BWART], ENTRY_QNT: l.MENGE, ENTRY_UOM: l.MEINS,
    ORDERID: l.AUFNR, RESERV_NO: l.RSNUM, RES_ITEM: l.RSPOS, MVT_IND: l.KZBEW, COSTCENTER: l.KOSTL, REF_DOC: l.MBLNR, REF_DOC_YR: l.MJAHR, REF_DOC_IT: l.ZEILE
  };
}
const VGART: Readonly<Record<string, string>> = { 101: 'WF', 102: 'WF', 261: 'WA', 262: 'WA', 201: 'WA', 202: 'WA', 551: 'WA', 552: 'WA', 311: 'WA', 312: 'WA', 501: 'WE', 502: 'WE', 561: 'WI', 562: 'WI', 601: 'WL', 602: 'WL' };

export const material = (luw: Luw, m: unknown): TableRow<'MARA'> | null => luw.get('MARA', { MATNR: toMatnr(m) });
export const plantData = (luw: Luw, m: unknown, werks: unknown): TableRow<'MARC'> | null => luw.get('MARC', { MATNR: toMatnr(m), WERKS: werks });
export const description = (luw: Luw, m: unknown, spras = 'E'): string => luw.get('MAKT', { MATNR: toMatnr(m), SPRAS: spras })?.MAKTX || luw.get('MAKT', { MATNR: toMatnr(m), SPRAS: 'E' })?.MAKTX || '';
export const valuation = (luw: Luw, m: unknown, werks: unknown): TableRow<'MBEW'> | null => luw.get('MBEW', { MATNR: toMatnr(m), BWKEY: werks, BWTAR: '' });
export const price = (luw: Luw, m: unknown, werks: unknown): number => { const b = valuation(luw, m, werks); if (!b) { return 0; } const p = b.VPRSV === 'S' ? b.STPRS : b.VERPR; return p / (b.PEINH || 1); };
export const stock = (luw: Luw, m: unknown, werks: unknown, lgort: unknown): TableRow<'MARD'> | null => luw.get('MARD', { MATNR: toMatnr(m), WERKS: werks, LGORT: lgort });

/* the material's lock: goods movements and order changes take it on the plant data */
const lockMaterial = (sys: Locker, conn: { user: string }, m: string, werks: string): string | null => sys.lock(conn, 'EMMARCE', `${m}${werks}`);
/* the order's lock: null, or the message when someone else holds it */
export const lockOrder = (sys: Locker, conn: { user: string }, a: string): Msg | null => {
  const holder = sys.lock(conn, 'ESORDER', a);
  return holder ? msg('E', 'CO', '469', 'Order &1 is already being processed by &2', alphaOut(a), holder) : null;
};

/*
 * Post one material document.
 *   ctx: { luw, store, sys, conn, now }
 *   head: BAPI2017_GM_HEAD_01 fields   code: '01'..'06'   items: BAPI2017_GM_ITEM_CREATE rows
 *   opts: { testrun, defaultLgort }
 * Returns { mblnr, mjahr, errors: [{ m, row, field }] }. Nothing is written when any item fails.
 */
interface Line {
  it: GmItem; row: number; bwart: string; t: Movement; m: string; mara: TableRow<'MARA'>; werks: string; lgort: string; to: string | null; qty: number;
  order: { aufk: TableRow<'AUFK'>; afpo: TableRow<'AFPO'> } | null; resb: TableRow<'RESB'> | null; legs: [string, number][];
}
export interface PostOptions { testrun?: boolean; anyCode?: boolean; defaultLgort?: (m: string, werks: string) => string }
export function postGoodsMovement(ctx: PostCtx, head: GmHead, code: string, items: readonly GmItem[], opts: PostOptions = {}): GmResult {
  const { luw, sys, conn } = ctx;
  const errors: GmError[] = [];
  const lines: Line[] = [];
  const pending = new Map<string, number>();   /* stock key -> delta in this document */
  const err = (row: number, m: Msg, field = ''): number => errors.push({ row, m, field });
  const werksOk = (w: string): boolean => !!luw.get('T001W', { WERKS: w });
  const lgortOk = (w: string, l: string): boolean => !!luw.get('T001L', { WERKS: w, LGORT: l });
  const postDate = head.PSTNG_DATE && head.PSTNG_DATE !== '00000000' ? head.PSTNG_DATE : today(ctx.now);

  if (!/^0[1-7]$/.test(code || '')) { err(0, msg('E', 'M7', '128', 'Goods movement code &1 is not supported', code)); return { errors }; }
  if (!items.length) { err(0, msg('E', 'M7', '001', 'Enter at least one item')); return { errors }; }

  items.forEach((it, idx) => {
    const row = idx + 1;
    const bwart = it.MOVE_TYPE as string;
    const t = MVT[bwart];
    if (!t) { return err(row, msg('E', 'M7', '091', 'Movement type &1 is not defined', bwart), 'MOVE_TYPE'); }
    if (!opts.anyCode && !t.codes.includes(code)) { return err(row, msg('E', 'M7', '128', 'Movement type &1 is not allowed with goods movement code &2', bwart, code), 'MOVE_TYPE'); }
    const m = toMatnr(it.MATERIAL);
    const mara = material(luw, m);
    if (!m || !mara) { return err(row, msg('E', 'M3', '305', 'The material &1 does not exist or is not activated', alphaOut(it.MATERIAL)), 'MATERIAL'); }
    if (mara.LVORM === 'X') { return err(row, msg('E', 'M3', '347', 'Material &1 is flagged for deletion', alphaOut(m)), 'MATERIAL'); }
    const werks = it.PLANT as string;
    if (!werksOk(werks)) { return err(row, msg('E', 'M7', '053', 'Plant &1 does not exist', werks), 'PLANT'); }
    if (!plantData(luw, m, werks)) { return err(row, msg('E', 'M7', '052', 'Material &1 is not maintained in plant &2', alphaOut(m), werks), 'PLANT'); }
    const lgort = it.STGE_LOC || opts.defaultLgort?.(m, werks) || '';
    if (!lgort) { return err(row, msg('E', 'M7', '018', 'Enter storage location'), 'STGE_LOC'); }
    if (!lgortOk(werks, lgort)) { return err(row, msg('E', 'M7', '054', 'Storage location &1 &2 does not exist', werks, lgort), 'STGE_LOC'); }
    const qty = +(it.ENTRY_QNT as number);
    if (!(qty > 0)) { return err(row, msg('E', 'M7', '076', 'Enter a quantity'), 'ENTRY_QNT'); }
    if (it.ENTRY_UOM && it.ENTRY_UOM !== mara.MEINS) { return err(row, msg('E', 'M7', '022', 'Unit &1 is not defined for material &2', it.ENTRY_UOM, alphaOut(m)), 'ENTRY_UOM'); }
    if (t.kostl && !it.COSTCENTER) { return err(row, msg('E', 'KI', '235', 'Account &1 requires an assignment to a CO object', bwart), 'COSTCENTER'); }

    /* order references */
    let order: Line['order'] = null;
    if (t.order) {
      const a = toAufnr(it.ORDERID);
      if (!a) { return err(row, msg('E', 'M7', '102', 'Enter an order for movement type &1', bwart), 'ORDERID'); }
      if (t.order === 'gr' && it.MVT_IND !== 'F') { return err(row, msg('E', 'M7', '146', 'Movement indicator F is required for a goods receipt for order'), 'MVT_IND'); }
      const aufk = luw.get('AUFK', { AUFNR: a }), afpo = luw.get('AFPO', { AUFNR: a, POSNR: '0001' });
      if (!aufk) { return err(row, msg('E', 'C6', '003', 'Order &1 does not exist', alphaOut(a)), 'ORDERID'); }
      order = { aufk, afpo: afpo! };
      const st = orderStatus(luw, order.aufk.OBJNR);
      for (const bad of ['CRTD', 'DLFL', 'CLSD']) {
        if ((st as readonly string[]).includes(bad)) { return err(row, msg('E', 'BS', '013', 'System status &1 is active (ORD &2)', bad, alphaOut(a)), 'ORDERID'); }
      }
      if (order.aufk.WERKS !== werks) { return err(row, msg('E', 'M7', '107', 'Order &1 belongs to plant &2', alphaOut(a), order.aufk.WERKS), 'PLANT'); }
      if (t.order === 'gr' && order.afpo.MATNR !== m) { return err(row, msg('E', 'M7', '108', 'Material &1 is not the material of order &2', alphaOut(m), alphaOut(a)), 'MATERIAL'); }
      if (bwart === '102' && order.afpo.WEMNG < qty) { return err(row, msg('E', 'M7', '141', 'Quantity &1 exceeds the quantity received for order &2', extQty(qty), alphaOut(a)), 'ENTRY_QNT'); }
    }
    let resb: TableRow<'RESB'> | null = null;
    if (t.order === 'gi' && it.RESERV_NO && !/^0+$/.test(it.RESERV_NO)) {
      resb = luw.get('RESB', { RSNUM: it.RESERV_NO, RSPOS: it.RES_ITEM });
      if (!resb) { return err(row, msg('E', 'M7', '120', 'Reservation &1 &2 does not exist', it.RESERV_NO, it.RES_ITEM), 'RESERV_NO'); }
      if (resb.MATNR !== m) { return err(row, msg('E', 'M7', '121', 'Material &1 does not match reservation &2', alphaOut(m), it.RESERV_NO), 'MATERIAL'); }
    }
    /* transfers */
    let to: string | null = null;
    if (t.transfer) {
      const tl = it.MOVE_STLOC;
      if (!tl) { return err(row, msg('E', 'M7', '018', 'Enter receiving storage location'), 'MOVE_STLOC'); }
      if (!lgortOk(werks, tl)) { return err(row, msg('E', 'M7', '054', 'Storage location &1 &2 does not exist', werks, tl), 'MOVE_STLOC'); }
      if (tl === lgort) { return err(row, msg('E', 'M7', '070', 'Issuing and receiving storage locations are the same'), 'MOVE_STLOC'); }
      to = tl;
    }
    /* enqueue */
    const busy = order && lockOrder(sys, conn, order.aufk.AUFNR);
    if (busy) { return err(row, busy, 'ORDERID'); }
    const holder = lockMaterial(sys, conn, m, werks);
    if (holder) { return err(row, msg('E', 'M3', '897', 'The plant data of the material &1 is locked by the user &2', alphaOut(m), holder), 'MATERIAL'); }
    /* stock */
    const delta = t.shkzg === 'S' ? qty : -qty;
    const legs: [string, number][] = to ? [[lgort, -Math.abs(delta) * (bwart === '312' ? -1 : 1)], [to, Math.abs(delta) * (bwart === '312' ? -1 : 1)]] : [[lgort, delta]];
    for (const [l, d] of legs) {
      if (d >= 0) { continue; }
      const k = `${m}|${werks}|${l}`;
      const have = (stock(luw, m, werks, l)?.LABST || 0) + (pending.get(k) || 0);
      if (have + d < -1e-9) {
        return err(row, msg('E', 'M7', '021', 'Deficit of SL Unrestricted-use &1 &2 : &3 &4 &5', extQty(-d - Math.max(have, 0)), mara.MEINS, alphaOut(m), werks, l), 'ENTRY_QNT');
      }
    }
    for (const [l, d] of legs) { const k = `${m}|${werks}|${l}`; pending.set(k, (pending.get(k) || 0) + d); }
    lines.push({ it, row, bwart, t, m, mara, werks, lgort, to, qty, order, resb, legs });
  });

  if (errors.length || opts.testrun || ctx.testrun) { return { errors }; }

  /* post */
  const year = postDate.slice(0, 4);
  const mblnr = ctx.store.nextNumber('MATBELEG', '02', '', year);
  const first = lines[0]!;
  if (!mblnr) { return { errors: [{ row: 0, m: msg('E', 'M7', '064', 'No number range interval for material documents in &1', year) }] }; }
  luw.insert('MKPF', {
    MBLNR: mblnr, MJAHR: year, VGART: VGART[first.bwart] || 'WA', BLART: first.t.shkzg === 'S' ? 'WE' : 'WA',
    BLDAT: head.DOC_DATE && head.DOC_DATE !== '00000000' ? head.DOC_DATE : postDate, BUDAT: postDate, CPUDT: today(ctx.now), CPUTM: nowTime(ctx.now),
    USNAM: head.PR_UNAME || conn.user, XBLNR: head.REF_DOC_NO || '', BKTXT: head.HEADER_TXT || ''
  });
  let zeile = 0;
  for (const L of lines) {
    const p = price(luw, L.m, L.werks);
    for (const [l, d] of L.legs) {
      zeile++;
      luw.insert('MSEG', {
        MBLNR: mblnr, MJAHR: year, ZEILE: pad(zeile, 4), BWART: L.bwart, MATNR: L.m, WERKS: L.werks, LGORT: l, CHARG: L.it.BATCH || '',
        SHKZG: d >= 0 ? 'S' : 'H', MENGE: L.qty, MEINS: L.mara.MEINS, ERFMG: L.qty, ERFME: L.it.ENTRY_UOM || L.mara.MEINS,
        DMBTR: Math.round(L.qty * p * 100) / 100, WAERS: valuation(luw, L.m, L.werks)?.WAERS || 'USD',
        AUFNR: L.order ? L.order.aufk.AUFNR : '', RSNUM: L.resb?.RSNUM || '', RSPOS: L.resb?.RSPOS || '',
        KZBEW: L.it.MVT_IND || '', ELIKZ: L.it.NO_MORE_GR || '', KOSTL: L.it.COSTCENTER || '',
        KDAUF: L.it.SALES_ORD || '', KDPOS: L.it.S_ORD_ITEM || '', UMWRK: L.to ? L.werks : '', UMLGO: L.to ? (l === L.lgort ? L.to : L.lgort) : '',
        SMBLN: L.it.REF_DOC || '', SJAHR: L.it.REF_DOC_YR || '', SMBLP: L.it.REF_DOC_IT || '', SGTXT: L.it.ITEM_TEXT || ''
      });
      const cur = stock(luw, L.m, L.werks, l);
      if (cur) { luw.update('MARD', cur, { LABST: Math.round((cur.LABST + d) * 1000) / 1000 }); } else { luw.insert('MARD', { MATNR: L.m, WERKS: L.werks, LGORT: l, LABST: d }); }
    }
    /* order effects */
    if (L.order) {
      const a = L.order.aufk.AUFNR;
      const objnr = L.order.aufk.OBJNR;
      if (L.t.order === 'gr') {
        const afpo = luw.get('AFPO', { AUFNR: a, POSNR: '0001' })!;
        const wemng = Math.round((afpo.WEMNG + (L.t.shkzg === 'S' ? L.qty : -L.qty)) * 1000) / 1000;
        const done = L.it.NO_MORE_GR === 'X' || wemng >= afpo.PSMNG - 1e-9;
        luw.update('AFPO', afpo, { WEMNG: wemng, ELIKZ: done ? 'X' : '', LTRMI: wemng > 0 ? postDate : '00000000' });
        setStatus(luw, objnr, 'DLV', done);
        setStatus(luw, objnr, 'PDLV', !done && wemng > 0);
      } else {
        if (L.resb) {
          const r = luw.get('RESB', L.resb)!;
          luw.update('RESB', r, { ENMNG: Math.max(0, Math.round((r.ENMNG + (L.t.shkzg === 'H' ? L.qty : -L.qty)) * 1000) / 1000), KZEAR: L.it.WITHDRAWN === 'X' ? 'X' : r.KZEAR });
        }
      }
      setStatus(luw, objnr, 'GMPS', true);
    }
  }
  return { mblnr, mjahr: year, errors: [] };
}

export { orderObjnr };
