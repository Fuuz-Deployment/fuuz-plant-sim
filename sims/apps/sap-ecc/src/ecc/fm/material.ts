/*
 * Material master and BOM reads: BAPI_MATERIAL_GET_DETAIL, BAPI_MATERIAL_GETLIST,
 * CSAP_MAT_BOM_READ, CS_BOM_EXPL_MAT_V2.
 */
import { msg, retOld, ret2, matnr as toMatnr, alphaOut, abapException, inRanges, extDate, extQty, today } from '../abap.ts';
import { material, plantData, description, valuation } from '../mm.ts';
import { bomFor, isoUnit } from '../pp.ts';
import type { Bom } from '../pp.ts';
import { fm } from './define.ts';
import type { FunctionSpec } from './define.ts';

const FUNCTIONS: FunctionSpec[] = [
  fm({
    name: 'BAPI_MATERIAL_GET_DETAIL', text: 'Material master: general, plant and valuation data',
    params: [
      { name: 'MATERIAL', dir: 'I', type: 'C 18', text: 'Material (leading zeros optional)' },
      { name: 'PLANT', dir: 'I', type: 'C 4', optional: true },
      { name: 'VALUATIONAREA', dir: 'I', type: 'C 4', optional: true },
      { name: 'VALUATIONTYPE', dir: 'I', type: 'C 10', optional: true },
      { name: 'MATERIAL_GENERAL_DATA', dir: 'E', struct: 'BAPIMATDOA' },
      { name: 'RETURN', dir: 'E', struct: 'BAPIRETURN' },
      { name: 'MATERIALPLANTDATA', dir: 'E', struct: 'BAPIMATDOC' },
      { name: 'MATERIALVALUATIONDATA', dir: 'E', struct: 'BAPIMATDOBEW' }
    ],
    fn: ({ p, luw, conn }) => {
      const m = toMatnr(p.MATERIAL);
      const mara = material(luw, m);
      if (!mara) { return { RETURN: retOld(msg('E', 'M3', '305', 'The material &1 does not exist or is not activated', alphaOut(p.MATERIAL))) }; }
      const out: Record<string, unknown> = {
        MATERIAL_GENERAL_DATA: {
          MATL_TYPE: mara.MTART, IND_SECTOR: mara.MBRSH, MATL_GROUP: mara.MATKL, OLD_MAT_NO: mara.BISMT, BASE_UOM: mara.MEINS, BASE_UOM_ISO: isoUnit(mara.MEINS),
          MATL_DESC: description(luw, m, conn.lang), CREATED_ON: mara.ERSDA, CREATED_BY: mara.ERNAM, LAST_CHNGE: mara.LAEDA, CHANGED_BY: mara.AENAM, DEL_FLAG: mara.LVORM,
          NET_WEIGHT: mara.NTGEW, GROSS_WT: mara.BRGEW, UNIT_OF_WT: mara.GEWEI, UNIT_OF_WT_ISO: isoUnit(mara.GEWEI)
        }
      };
      if (p.PLANT) {
        const c = plantData(luw, m, p.PLANT);
        if (!c) { return { ...out, RETURN: retOld(msg('E', 'M3', '334', 'Material &1 is not maintained in plant &2', alphaOut(m), p.PLANT)) }; }
        out.MATERIALPLANTDATA = {
          PLANT: c.WERKS, DEL_FLAG: c.LVORM, PUR_GROUP: c.EKGRP, MRP_TYPE: c.DISMM, MRP_CTRLER: c.DISPO, PLND_DELRY: c.PLIFZ, GR_PR_TIME: c.WEBAZ, PROC_TYPE: c.BESKZ, SPPROCTYPE: c.SOBSL,
          INHSEPRODT: c.DZEIT, PRODUCTION_SCHEDULER: c.FEVOR, PRODPROF: c.SFCPF, ISS_ST_LOC: c.LGPRO, SLOC_EXPRC: c.LGFSB, BACKFLUSH: c.RGEKZ, SAFETY_STK: c.EISBE, REORDER_PT: c.MINBE, PLANT_STATUS: c.MMSTA
        };
      }
      const area = p.VALUATIONAREA || p.PLANT;
      if (area) {
        const b = valuation(luw, m, area);
        if (b) { out.MATERIALVALUATIONDATA = { VAL_AREA: b.BWKEY, VAL_TYPE: b.BWTAR, PRICE_CTRL: b.VPRSV, MOVING_PR: b.VERPR, STD_PRICE: b.STPRS, PRICE_UNIT: b.PEINH, VAL_CLASS: b.BKLAS, CURRENCY: b.WAERS }; } else if (p.VALUATIONAREA) {
          return { ...out, RETURN: retOld(msg('E', 'M3', '335', 'Material &1 is not maintained in valuation area &2', alphaOut(m), area)) };
        }
      }
      return { ...out, RETURN: retOld(msg('S', 'M3', '800', 'Material &1 read', alphaOut(m))) };
    }
  }),
  fm({
    name: 'BAPI_MATERIAL_GETLIST', text: 'Materials matching selection ranges',
    params: [
      { name: 'MAXROWS', dir: 'I', type: 'I 10', default: 0 },
      { name: 'MATNRSELECTION', dir: 'T', struct: 'BAPIMATRAM' },
      { name: 'MATERIALSHORTDESCSEL', dir: 'T', struct: 'BAPIMATRAS' },
      { name: 'PLANTSELECTION', dir: 'T', struct: 'BAPIMATRAW' },
      { name: 'MATNRLIST', dir: 'T', struct: 'BAPIMATLST' },
      { name: 'RETURN', dir: 'T', struct: 'BAPIRET2' }
    ],
    fn: ({ p, luw, conn }) => {
      if (!p.MATNRSELECTION.length && !p.MATERIALSHORTDESCSEL.length && !p.PLANTSELECTION.length) {
        return { RETURN: [ret2(msg('E', 'M3', '851', 'Enter at least one selection criterion'))] };
      }
      const mats = p.MATNRSELECTION.map(r => ({ ...r, MATNR_LOW: r.OPTION === 'CP' ? r.MATNR_LOW : toMatnr(r.MATNR_LOW), MATNR_HIGH: r.MATNR_HIGH ? toMatnr(r.MATNR_HIGH) : '' }));
      const descs = p.MATERIALSHORTDESCSEL.map(r => ({ ...r, DESCR_LOW: r.DESCR_LOW.toUpperCase(), DESCR_HIGH: r.DESCR_HIGH.toUpperCase() }));
      let list = luw.select('MARA', r => r.LVORM !== 'X' && inRanges(r.MATNR, mats, 'MATNR_LOW', 'MATNR_HIGH'))
        .filter(r => !descs.length || inRanges(description(luw, r.MATNR, conn.lang).toUpperCase(), descs, 'DESCR_LOW', 'DESCR_HIGH'))
        .filter(r => !p.PLANTSELECTION.length || luw.select('MARC', c => c.MATNR === r.MATNR && inRanges(c.WERKS, p.PLANTSELECTION, 'PLANT_LOW', 'PLANT_HIGH')).length);
      if (p.MAXROWS > 0) { list = list.slice(0, p.MAXROWS); }
      return { MATNRLIST: list.map(r => ({ MATERIAL: r.MATNR, MATL_DESC: description(luw, r.MATNR, conn.lang) })), RETURN: list.length ? [] : [ret2(msg('I', 'M3', '852', 'No materials found for the selection'))] };
    }
  }),
  fm({
    name: 'CSAP_MAT_BOM_READ', text: 'Material BOM: header and items (API format, external values)',
    params: [
      { name: 'MATERIAL', dir: 'I', type: 'C 18' },
      { name: 'PLANT', dir: 'I', type: 'C 4', optional: true },
      { name: 'BOM_USAGE', dir: 'I', type: 'C 1' },
      { name: 'ALTERNATIVE', dir: 'I', type: 'C 2', optional: true },
      { name: 'VALID_FROM', dir: 'I', type: 'C 10', optional: true },
      { name: 'VALID_TO', dir: 'I', type: 'C 10', optional: true },
      { name: 'CHANGE_NO', dir: 'I', type: 'C 12', optional: true },
      { name: 'REVISION_LEVEL', dir: 'I', type: 'C 2', optional: true },
      { name: 'FL_DOC_LINKS', dir: 'I', type: 'C 1', optional: true },
      { name: 'FL_DMU_TMX', dir: 'I', type: 'C 1', optional: true },
      { name: 'FL_WARNING', dir: 'E', type: 'C 1' },
      { name: 'T_STPO', dir: 'T', struct: 'STPO_API02' },
      { name: 'T_STKO', dir: 'T', struct: 'STKO_API02' }
    ],
    exceptions: ['ERROR'],
    fn: ({ p, luw }) => {
      const m = toMatnr(p.MATERIAL);
      if (!material(luw, m)) { throw abapException('ERROR', msg('E', '29', '028', 'Material &1 does not exist', alphaOut(m))); }
      const bom = bomFor(luw, m, p.PLANT, p.BOM_USAGE, p.ALTERNATIVE || '01');
      if (!bom) { throw abapException('ERROR', msg('E', '29', '010', 'Material &1 has no BOM with usage &2 in plant &3', alphaOut(m), p.BOM_USAGE, p.PLANT)); }
      const { stko, items } = bom;
      return {
        FL_WARNING: '',
        T_STKO: [{ BOM_USAGE: bom.mast.STLAN, ALT_BOM: bom.mast.STLAL, BOM_NO: stko.STLNR, BASE_QUAN: extQty(stko.BMENG), BASE_UNIT: stko.BMEIN, BOM_STATUS: stko.STLST, ALT_TEXT: stko.STKTX, VALID_FROM: extDate(stko.DATUV), CREATED_ON: extDate(stko.ANDAT), CREATED_BY: stko.ANNAM, DELETE_IND: stko.LOEKZ }],
        T_STPO: items.map(it => ({
          ITEM_NODE: it.STLKN, ITEM_COUNT: it.STPOZ, VALID_FROM: extDate(it.DATUV), ITEM_CATEG: it.POSTP, ITEM_NO: it.POSNR, COMPONENT: alphaOut(it.IDNRK), COMP_QTY: extQty(it.MENGE),
          COMP_UNIT: it.MEINS, FIXED_QTY: it.FMENG, COMP_SCRAP: it.AUSCH ? it.AUSCH.toFixed(2) : '', REL_COST: it.SANKA, BACKFLUSH: it.RGEKZ, ISSUE_LOC: it.LGORT, ITEM_TEXT1: it.POTX1, DELETE_IND: it.LKENZ
        }))
      };
    }
  }),
  fm({
    name: 'CS_BOM_EXPL_MAT_V2', text: 'BOM explosion (single or multi-level), internal material numbers',
    params: [
      { name: 'CAPID', dir: 'I', type: 'C 4', default: '', text: 'Application (PP01 production)' },
      { name: 'DATUV', dir: 'I', type: 'D 8', default: '00000000', text: 'Validity date' },
      { name: 'EHNDL', dir: 'I', type: 'C 1', optional: true },
      { name: 'EMENG', dir: 'I', type: 'P 13.3', default: 0, text: 'Required quantity' },
      { name: 'MEHRS', dir: 'I', type: 'C 1', default: '', text: 'X = multi-level' },
      { name: 'MKTLS', dir: 'I', type: 'C 1', default: 'X', text: 'X = material texts' },
      { name: 'MTNRV', dir: 'I', type: 'C 18', default: '', text: 'Material (internal format, with leading zeros)' },
      { name: 'STLAL', dir: 'I', type: 'C 2', default: '' },
      { name: 'STLAN', dir: 'I', type: 'C 1', default: '' },
      { name: 'WERKS', dir: 'I', type: 'C 4', default: '' },
      { name: 'TOPMAT', dir: 'E', struct: 'CSTMAT' },
      { name: 'DSTST', dir: 'E', type: 'C 1' },
      { name: 'STB', dir: 'T', struct: 'STPOX' },
      { name: 'MATCAT', dir: 'T', struct: 'CSCMAT' }
    ],
    exceptions: ['ALT_NOT_FOUND', 'CALL_INVALID', 'MATERIAL_NOT_FOUND', 'MISSING_AUTHORIZATION', 'NO_BOM_FOUND', 'NO_PLANT_DATA', 'NO_SUITABLE_BOM_FOUND', 'CONVERSION_ERROR'],
    fn: ({ p, luw, now }) => {
      if (!p.MTNRV || !p.CAPID) { throw abapException('CALL_INVALID'); }
      const m = p.MTNRV;          /* no conversion: '100001' is not '000000000000100001' */
      const mara = luw.get('MARA', { MATNR: m });
      if (!mara) { throw abapException('MATERIAL_NOT_FOUND', msg('E', '29', '028', 'Material &1 does not exist', m)); }
      if (p.WERKS && !plantData(luw, m, p.WERKS)) { throw abapException('NO_PLANT_DATA'); }
      const date = p.DATUV !== '00000000' ? p.DATUV : today(now);
      const stlan = p.STLAN || '1';
      const top = bomFor(luw, m, p.WERKS, stlan, p.STLAL || '01', date);
      if (!top) {
        if (p.STLAL && bomFor(luw, m, p.WERKS, stlan, '01', date)) { throw abapException('ALT_NOT_FOUND'); }
        throw abapException('NO_BOM_FOUND', msg('E', '29', '010', 'Material &1 has no BOM with usage &2 in plant &3', alphaOut(m), stlan, p.WERKS));
      }
      const emeng = +p.EMENG || top.stko.BMENG;
      const stb: Record<string, unknown>[] = [], matcat: Record<string, unknown>[] = [];
      const catIdx = new Map<string, number>();
      const cat = (mat: string, b: Bom | null): number | undefined => {
        if (!catIdx.has(mat)) { matcat.push({ INDEX: matcat.length + 1, MATNR: mat, MAKTX: p.MKTLS === 'X' ? description(luw, mat) : '', STLNR: b?.mast.STLNR || '', STLAL: b?.mast.STLAL || '' }); catIdx.set(mat, matcat.length); }
        return catIdx.get(mat);
      };
      let path = 0;
      const explode = (b: Bom, qty: number, level: number, parentPath: number, seen: ReadonlySet<string>): void => {
        cat(b.mast.MATNR, b);
        for (const it of b.items) {
          const cm = luw.get('MARA', { MATNR: it.IDNRK });
          const cc = plantData(luw, it.IDNRK, p.WERKS);
          const q = it.FMENG === 'X' ? it.MENGE : Math.round(it.MENGE * qty / (b.stko.BMENG || 1) * (1 + (it.AUSCH || 0) / 100) * 1000) / 1000;
          const sub = p.MEHRS === 'X' && !seen.has(it.IDNRK) ? bomFor(luw, it.IDNRK, p.WERKS, stlan, '01', date) : null;
          const my = ++path;
          stb.push({
            STUFE: level, WEGXX: my, TTIDX: cat(b.mast.MATNR, b), VWEGX: parentPath, POSNR: it.POSNR, POSTP: it.POSTP, IDNRK: it.IDNRK, OJTXP: p.MKTLS === 'X' ? description(luw, it.IDNRK) : '',
            MNGKO: q, MENGE: it.MENGE, MEINS: it.MEINS, MMEIN: cm?.MEINS || it.MEINS, STLNR: b.mast.STLNR, STLAL: b.mast.STLAL, STLKN: it.STLKN, WERKS: p.WERKS,
            MTART: cm?.MTART || '', BESKZ: cc?.BESKZ || '', SOBSL: cc?.SOBSL || '', XTLNR: sub ? sub.mast.STLNR : '', LGPRO: cc?.LGPRO || '', RGEKZ: it.RGEKZ, FMENG: it.FMENG, AUSCH: it.AUSCH
          });
          if (sub) { explode(sub, q, level + 1, my, new Set([...seen, it.IDNRK])); }
        }
      };
      explode(top, emeng, 1, 0, new Set([m]));
      return {
        TOPMAT: { MATNR: m, WERKS: p.WERKS, STLAN: stlan, STLNR: top.mast.STLNR, STLAL: top.mast.STLAL, MAKTX: description(luw, m), BMENG: top.stko.BMENG, BMEIN: top.stko.BMEIN, EMENG: emeng, MTART: mara.MTART },
        DSTST: '', STB: stb, MATCAT: matcat
      };
    }
  })
];
export default FUNCTIONS;
