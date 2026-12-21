/*
 * Inventory management BAPIs: BAPI_GOODSMVT_CREATE, BAPI_GOODSMVT_CANCEL, BAPI_GOODSMVT_GETDETAIL.
 */
import { msg, ret2, alphaOut } from '../abap.ts';
import { postGoodsMovement, MVT, REVERSAL } from '../mm.ts';
import type { GmError } from '../mm.ts';
import { isoUnit } from '../pp.ts';
import { fm } from './define.ts';
import type { FunctionSpec } from './define.ts';

const errRows = (errors: readonly GmError[]) => errors.map(e => ret2(e.m, { PARAMETER: e.row ? 'GOODSMVT_ITEM' : '', ROW: e.row || 0, FIELD: e.field || '' }));

const FUNCTIONS: FunctionSpec[] = [
  fm({
    name: 'BAPI_GOODSMVT_CREATE', text: 'Post a goods movement (material document); needs BAPI_TRANSACTION_COMMIT',
    write: true,
    params: [
      { name: 'GOODSMVT_HEADER', dir: 'I', struct: 'BAPI2017_GM_HEAD_01' },
      { name: 'GOODSMVT_CODE', dir: 'I', struct: 'BAPI2017_GM_CODE' },
      { name: 'TESTRUN', dir: 'I', type: 'C 1', optional: true },
      { name: 'GOODSMVT_HEADRET', dir: 'E', struct: 'BAPI2017_GM_HEAD_RET' },
      { name: 'MATERIALDOCUMENT', dir: 'E', type: 'C 10' },
      { name: 'MATDOCUMENTYEAR', dir: 'E', type: 'N 4' },
      { name: 'GOODSMVT_ITEM', dir: 'T', struct: 'BAPI2017_GM_ITEM_CREATE' },
      { name: 'GOODSMVT_SERIALNUMBER', dir: 'T', struct: 'BAPI2017_GM_SERIALNUMBER' },
      { name: 'RETURN', dir: 'T', struct: 'BAPIRET2' }
    ],
    fn: ctx => {
      const { p } = ctx;
      const r = postGoodsMovement(ctx, p.GOODSMVT_HEADER, p.GOODSMVT_CODE.GM_CODE, p.GOODSMVT_ITEM, { testrun: p.TESTRUN === 'X' });
      if (r.errors.length) { return { RETURN: errRows(r.errors) }; }
      if (!r.mblnr) { return { RETURN: [] }; }   /* testrun: no number, no messages */
      return { MATERIALDOCUMENT: r.mblnr, MATDOCUMENTYEAR: r.mjahr, GOODSMVT_HEADRET: { MAT_DOC: r.mblnr, DOC_YEAR: r.mjahr }, RETURN: [] };
    }
  }),
  fm({
    name: 'BAPI_GOODSMVT_CANCEL', text: 'Reverse a material document',
    write: true,
    params: [
      { name: 'MATERIALDOCUMENT', dir: 'I', type: 'C 10' },
      { name: 'MATDOCUMENTYEAR', dir: 'I', type: 'N 4' },
      { name: 'GOODSMVT_PSTNG_DATE', dir: 'I', type: 'D 8', optional: true },
      { name: 'GOODSMVT_PR_UNAME', dir: 'I', type: 'C 12', optional: true },
      { name: 'GOODSMVT_HEADRET', dir: 'E', struct: 'BAPI2017_GM_HEAD_RET' },
      { name: 'RETURN', dir: 'T', struct: 'BAPIRET2' },
      { name: 'GOODSMVT_MATDOCITEM', dir: 'T', struct: 'BAPI2017_GM_ITEM_04' }
    ],
    fn: ctx => {
      const { p, luw } = ctx;
      const mkpf = luw.get('MKPF', { MBLNR: p.MATERIALDOCUMENT, MJAHR: p.MATDOCUMENTYEAR });
      if (!mkpf) { return { RETURN: [ret2(msg('E', 'M7', '060', 'Material document &1 &2 does not exist', p.MATERIALDOCUMENT, p.MATDOCUMENTYEAR))] }; }
      let lines = luw.select('MSEG', r => r.MBLNR === mkpf.MBLNR && r.MJAHR === mkpf.MJAHR);
      if (p.GOODSMVT_MATDOCITEM.length) { const want = new Set(p.GOODSMVT_MATDOCITEM.map(i => i.MATDOC_ITEM)); lines = lines.filter(l => want.has(l.ZEILE)); }
      const reversed = new Set(luw.select('MSEG', r => r.SMBLN === mkpf.MBLNR && r.SJAHR === mkpf.MJAHR).map(r => r.SMBLP));
      const errs = [];
      const items = [];
      for (const l of lines) {
        if (reversed.has(l.ZEILE)) { errs.push(ret2(msg('E', 'M7', '062', 'Item &1 of material document &2 has already been reversed', +l.ZEILE, l.MBLNR))); continue; }
        if (!REVERSAL[l.BWART]) { errs.push(ret2(msg('E', 'M7', '063', 'Movement type &1 cannot be reversed here', l.BWART))); continue; }
        if (MVT[l.BWART]!.transfer && l.SHKZG === 'S') { continue; }   /* the receiving leg reverses with the issuing one */
        items.push({ MATERIAL: l.MATNR, PLANT: l.WERKS, STGE_LOC: l.LGORT, MOVE_TYPE: REVERSAL[l.BWART], ENTRY_QNT: l.MENGE, ENTRY_UOM: l.MEINS, ORDERID: l.AUFNR, RESERV_NO: l.RSNUM, RES_ITEM: l.RSPOS, MVT_IND: l.KZBEW, COSTCENTER: l.KOSTL, MOVE_STLOC: l.UMLGO, REF_DOC: l.MBLNR, REF_DOC_YR: l.MJAHR, REF_DOC_IT: l.ZEILE });
      }
      if (errs.length) { return { RETURN: errs }; }
      const r = postGoodsMovement(ctx, { PSTNG_DATE: p.GOODSMVT_PSTNG_DATE, PR_UNAME: p.GOODSMVT_PR_UNAME, HEADER_TXT: `Reversal of ${mkpf.MBLNR}` }, '06', items, { anyCode: true });
      if (r.errors.length) { return { RETURN: errRows(r.errors) }; }
      return { GOODSMVT_HEADRET: { MAT_DOC: r.mblnr, DOC_YEAR: r.mjahr }, RETURN: [] };
    }
  }),
  fm({
    name: 'BAPI_GOODSMVT_GETDETAIL', text: 'Read a material document',
    params: [
      { name: 'MATERIALDOCUMENT', dir: 'I', type: 'C 10' },
      { name: 'MATDOCUMENTYEAR', dir: 'I', type: 'N 4' },
      { name: 'GOODSMVT_HEADER', dir: 'E', struct: 'BAPI2017_GM_HEAD_02' },
      { name: 'GOODSMVT_ITEMS', dir: 'T', struct: 'BAPI2017_GM_ITEM_SHOW' },
      { name: 'RETURN', dir: 'T', struct: 'BAPIRET2' }
    ],
    fn: ({ p, luw }) => {
      const h = luw.get('MKPF', { MBLNR: p.MATERIALDOCUMENT, MJAHR: p.MATDOCUMENTYEAR });
      if (!h) { return { RETURN: [ret2(msg('E', 'M7', '060', 'Material document &1 &2 does not exist', p.MATERIALDOCUMENT, p.MATDOCUMENTYEAR))] }; }
      const items = luw.select('MSEG', r => r.MBLNR === h.MBLNR && r.MJAHR === h.MJAHR).map(l => ({
        MAT_DOC: l.MBLNR, DOC_YEAR: l.MJAHR, MATDOC_ITEM: l.ZEILE, MATERIAL: l.MATNR, PLANT: l.WERKS, STGE_LOC: l.LGORT, BATCH: l.CHARG, MOVE_TYPE: l.BWART,
        MOVE_TYPE_TXT: luw.get('T156T', { BWART: l.BWART })?.BTEXT || '', ENTRY_QNT: l.ERFMG, ENTRY_UOM: l.ERFME, ENTRY_UOM_ISO: isoUnit(l.ERFME), ORDERID: l.AUFNR,
        RESERV_NO: l.RSNUM, RES_ITEM: l.RSPOS, COSTCENTER: l.KOSTL, MVT_IND: l.KZBEW, AMOUNT_LC: l.DMBTR, CURRENCY: l.WAERS, ITEM_TEXT: l.SGTXT
      }));
      return {
        GOODSMVT_HEADER: { MAT_DOC: h.MBLNR, DOC_YEAR: h.MJAHR, TR_EV_TYPE: h.VGART, DOC_DATE: h.BLDAT, PSTNG_DATE: h.BUDAT, ENTRY_DATE: h.CPUDT, ENTRY_TIME: h.CPUTM, USERNAME: h.USNAM, REF_DOC_NO: h.XBLNR, HEADER_TXT: h.BKTXT },
        GOODSMVT_ITEMS: items, RETURN: []
      };
    }
  })
];
export default FUNCTIONS;

export { alphaOut };
