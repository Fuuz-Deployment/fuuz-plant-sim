/*
 * The seeded plant: plant 1000 (Toledo brake plant) of a fictional brake components maker. Master
 * data goes in directly; every transaction (opening stock, production orders, confirmations, goods
 * movements, deliveries) is posted through the same logic the BAPIs use, so the history is
 * consistent (statuses, quantities, stock, material documents, number ranges).
 *
 * Dates are relative to the day of seeding, so a fresh system always has orders due this week; src/ecc/aging.ts keeps
 * them so in a database that lives on.
 */
import { Luw } from './store.ts';
import type { KeyLike, Store } from './store.ts';
import { today, addDays, dateToJs, pad } from './abap.ts';
import { tj02tRows } from './status.ts';
import { MVT, postGoodsMovement } from './mm.ts';
import type { GmItem, GmResult, PostCtx } from './mm.ts';
import { createOrder, releaseOrder, completeTech, setDeletionFlag, confirmOperation } from './pp.ts';
import type { OrderCreate } from './pp.ts';
import type { TableName } from './ddic.ts';

export const SEED_VERSION = '1';
const M = (n: number | string): string => String(n).padStart(18, '0');
const WERKS = '1000';

type Material = [number, string, string, string, string, number, string, number, string, string, string];
const MATERIALS: readonly Material[] = [
  /* matnr, type, group, unit, description, weight kg, procurement, std price, lgpro, lgfsb, backflush */
  [100001, 'FERT', 'BRK-CAL', 'EA', 'Front caliper assembly, 2x54 mm', 4.8, 'E', 86.40, '0002', '0003', ''],
  [100002, 'FERT', 'BRK-CAL', 'EA', 'Rear caliper assembly, 1x38 mm', 3.1, 'E', 61.75, '0002', '0003', ''],
  [200001, 'HALB', 'BRK-MACH', 'EA', 'Caliper housing, machined', 2.6, 'E', 31.20, '0002', '0002', ''],
  [200002, 'HALB', 'BRK-MACH', 'EA', 'Piston 54 mm, chrome plated', 0.35, 'E', 6.85, '0002', '0002', ''],
  [200003, 'HALB', 'BRK-MACH', 'EA', 'Caliper bracket, machined', 1.1, 'E', 12.40, '0002', '0002', ''],
  [300001, 'ROH', 'RAW-CAST', 'EA', 'Casting, caliper housing, ductile iron', 3.0, 'F', 14.10, '0001', '0001', 'X'],
  [300002, 'ROH', 'RAW-STL', 'EA', 'Piston blank, steel 56 mm', 0.42, 'F', 1.95, '0001', '0001', 'X'],
  [300003, 'ROH', 'RAW-RUB', 'EA', 'Seal kit, EPDM', 0.02, 'F', 0.88, '0002', '0001', 'X'],
  [300004, 'ROH', 'RAW-FAST', 'EA', 'Bleeder screw M10x1', 0.01, 'F', 0.31, '0002', '0001', 'X'],
  [300005, 'ROH', 'RAW-FAST', 'EA', 'Guide pin set with boots', 0.09, 'F', 1.42, '0002', '0001', 'X'],
  [300006, 'ROH', 'RAW-FORG', 'EA', 'Bracket forging', 1.4, 'F', 5.60, '0001', '0001', 'X'],
  [300007, 'ROH', 'RAW-FRIC', 'EA', 'Brake pad set, front', 0.9, 'F', 9.75, '0002', '0001', 'X'],
  [300008, 'ROH', 'RAW-FRIC', 'EA', 'Brake pad set, rear', 0.6, 'F', 7.20, '0002', '0001', 'X'],
  [300009, 'VERP', 'PKG', 'EA', 'Carton, caliper, printed', 0.25, 'F', 0.64, '0002', '0001', 'X']
];
const WORK_CENTERS: readonly [number, string, string, string][] = [
  /* objid, arbpl, category, text */
  [10000001, 'MACH-01', '0001', 'CNC machining cell 1 (housings)'],
  [10000002, 'MACH-02', '0001', 'CNC machining cell 2 (pistons, bores)'],
  [10000003, 'PLAT-01', '0001', 'Chrome plating line'],
  [10000004, 'ASSY-01', '0003', 'Caliper assembly line 1'],
  [10000005, 'TEST-01', '0001', 'Pressure test bench'],
  [10000006, 'PACK-01', '0003', 'Packing station']
];
/* routings: material -> [vornr, work center objid, text, setup MIN, machine MIN per base, labour MIN per base] */
const ROUTINGS: Readonly<Record<string, readonly [string, number, string, number, number, number][]>> = {
  100001: [['0010', 10000004, 'Assemble caliper', 30, 2.5, 2.5], ['0020', 10000005, 'Pressure and leak test', 10, 1.0, 1.0], ['0030', 10000006, 'Pack and label', 5, 0.5, 0.5]],
  100002: [['0010', 10000004, 'Assemble caliper', 30, 2.0, 2.0], ['0020', 10000005, 'Pressure and leak test', 10, 0.8, 0.8], ['0030', 10000006, 'Pack and label', 5, 0.5, 0.5]],
  200001: [['0010', 10000001, 'Rough mill housing', 45, 4.0, 1.0], ['0020', 10000002, 'Finish bore and thread', 30, 3.0, 0.8]],
  200002: [['0010', 10000002, 'Turn and groove piston', 20, 1.2, 0.3], ['0020', 10000003, 'Hard chrome plate', 60, 0.3, 0.1]],
  200003: [['0010', 10000001, 'Mill bracket', 30, 2.0, 0.5]]
};
/* BOMs: material -> [component, qty per 1, backflush, issue storage location] */
const BOMS: Readonly<Record<string, readonly [number, number, string, string][]>> = {
  100001: [[200001, 1, '', '0002'], [200002, 2, '', '0002'], [200003, 1, '', '0002'], [300003, 1, 'X', '0002'], [300004, 1, 'X', '0002'], [300005, 1, 'X', '0002'], [300007, 1, 'X', '0002'], [300009, 1, 'X', '0002']],
  100002: [[200001, 1, '', '0002'], [200002, 1, '', '0002'], [200003, 1, '', '0002'], [300003, 1, 'X', '0002'], [300004, 1, 'X', '0002'], [300005, 1, 'X', '0002'], [300008, 1, 'X', '0002'], [300009, 1, 'X', '0002']],
  200001: [[300001, 1, 'X', '0001']],
  200002: [[300002, 1, 'X', '0001']],
  200003: [[300006, 1, 'X', '0001']]
};
const CUSTOMERS: readonly [string, string, string, string][] = [
  ['0000100001', 'Great Lakes Vehicle Assembly', 'Wayne', 'MI'],
  ['0000100002', 'Midwest Truck Builders', 'Fort Wayne', 'IN'],
  ['0000100003', 'Northfield Aftermarket Distribution', 'Columbus', 'OH']
];

const BKLAS: Readonly<Record<string, string>> = { FERT: '7920', HALB: '7900', ROH: '3000', VERP: '3050' };

function masterData(day: string): Record<TableName, KeyLike[]> {
  const back = addDays(day, -400);
  const rows: Partial<Record<TableName, KeyLike[]>> & Record<'MARA' | 'MAKT' | 'MARC' | 'MBEW' | 'MAST' | 'STKO' | 'STPO' | 'CRHD' | 'CRTX' | 'MAPL' | 'PLKO' | 'PLPO' | 'KNA1', KeyLike[]> = {
    T001W: [{ WERKS, NAME1: 'Toledo Brake Plant', BWKEY: WERKS, ORT01: 'Toledo', REGIO: 'OH', LAND1: 'US' }],
    T001L: [['0001', 'Raw materials'], ['0002', 'Production supply'], ['0003', 'Finished goods'], ['0004', 'Shipping']].map(([LGORT, LGOBE]) => ({ WERKS, LGORT, LGOBE })),
    T003O: [{ AUART: 'PP01', AUTYP: '10', TXT: 'Standard production order' }, { AUART: 'PP02', AUTYP: '10', TXT: 'Rework order' }],
    T156T: Object.entries(MVT).map(([BWART, t]) => ({ BWART, SHKZG: t.shkzg, BTEXT: t.text })),
    TJ02T: tj02tRows(),
    MARA: [], MAKT: [], MARC: [], MBEW: [], MAST: [], STKO: [], STPO: [], CRHD: [], CRTX: [], MAPL: [], PLKO: [], PLPO: [], KNA1: [],
    NRIV: [
      { OBJECT: 'AUFTRAG', NRRANGENR: '01', TOYEAR: '0000', FROMNUMBER: '000001000000', TONUMBER: '000001999999', NRLEVEL: '000000000000' },
      { OBJECT: 'AUFPL', NRRANGENR: '01', TOYEAR: '0000', FROMNUMBER: '0000000001', TONUMBER: '9999999999', NRLEVEL: '0000000000' },
      { OBJECT: 'RESERVIERG', NRRANGENR: '01', TOYEAR: '0000', FROMNUMBER: '0000000001', TONUMBER: '9999999999', NRLEVEL: '0000000000' },
      { OBJECT: 'RUECKMELD', NRRANGENR: '01', TOYEAR: '0000', FROMNUMBER: '0000000001', TONUMBER: '9999999999', NRLEVEL: '0000000000' },
      { OBJECT: 'AFFW', NRRANGENR: '01', TOYEAR: '0000', FROMNUMBER: '0000000001', TONUMBER: '9999999999', NRLEVEL: '0000000000' },
      { OBJECT: 'RV_BELEG', NRRANGENR: '01', TOYEAR: '0000', FROMNUMBER: '0000012000', TONUMBER: '0000019999', NRLEVEL: '0000000000' },
      ...[-1, 0, 1].map(dy => ({ OBJECT: 'MATBELEG', NRRANGENR: '02', TOYEAR: String(+day.slice(0, 4) + dy), FROMNUMBER: '4900000000', TONUMBER: '4999999999', NRLEVEL: '0000000000' }))
    ]
  };
  for (const [n, mtart, matkl, meins, text, kg, beskz, std, lgpro, lgfsb, rgekz] of MATERIALS) {
    const MATNR = M(n);
    rows.MARA.push({ MATNR, ERSDA: back, ERNAM: 'MDM_LOAD', LAEDA: back, AENAM: 'MDM_LOAD', MTART: mtart, MBRSH: 'M', MATKL: matkl, BISMT: `NF-${n}`, MEINS: meins, BRGEW: kg * 1.05, NTGEW: kg, GEWEI: 'KG' });
    rows.MAKT.push({ MATNR, SPRAS: 'E', MAKTX: text });
    rows.MARC.push({
      MATNR, WERKS, EKGRP: beskz === 'F' ? '010' : '', DISMM: 'PD', DISPO: mtart === 'FERT' ? '101' : mtart === 'HALB' ? '102' : '103', BESKZ: beskz,
      PLIFZ: beskz === 'F' ? 10 : 0, DZEIT: beskz === 'E' ? 2 : 0, WEBAZ: 1, FEVOR: beskz === 'E' ? (mtart === 'FERT' ? '001' : '002') : '', SFCPF: beskz === 'E' ? 'PP0001' : '',
      LGPRO: lgpro, LGFSB: lgfsb, RGEKZ: rgekz, EISBE: beskz === 'F' ? 200 : 0, MINBE: beskz === 'F' ? 400 : 0
    });
    rows.MBEW.push({ MATNR, BWKEY: WERKS, BWTAR: '', VPRSV: 'S', VERPR: std, STPRS: std, PEINH: 1, BKLAS: BKLAS[mtart], WAERS: 'USD' });
  }
  for (const [id, arbpl, verwe, text] of WORK_CENTERS) {
    rows.CRHD.push({ OBJTY: 'A', OBJID: id, ARBPL: arbpl, WERKS, VERWE: verwe, VERAN: '001', PLANV: '009', STEUS: 'PP01' });
    rows.CRTX.push({ OBJTY: 'A', OBJID: id, SPRAS: 'E', KTEXT: text });
  }
  let plnnr = 50000000, plnkn = 0;
  for (const [mat, ops] of Object.entries(ROUTINGS)) {
    const PLNNR = String(++plnnr);
    rows.MAPL.push({ MATNR: M(mat), WERKS, PLNTY: 'N', PLNNR, PLNAL: '01' });
    rows.PLKO.push({ PLNTY: 'N', PLNNR, PLNAL: '01', ZAEHL: '1', DATUV: back, WERKS, VERWE: '1', STATU: '4', LOSVN: 1, LOSBS: 99999999, PLNME: 'EA', KTEXT: MATERIALS.find(x => x[0] === +mat)![4] });
    for (const [vornr, arbid, text, setup, mach, lab] of ops) {
      rows.PLPO.push({ PLNTY: 'N', PLNNR, PLNKN: ++plnkn, PLNAL: '01', VORNR: vornr, STEUS: 'PP01', ARBID: arbid, WERKS, LTXA1: text, BMSCH: 1, MEINH: 'EA', VGW01: setup, VGE01: 'MIN', VGW02: mach, VGE02: 'MIN', VGW03: lab, VGE03: 'MIN' });
    }
  }
  let stlnr = 0, stlkn = 0;
  for (const [mat, items] of Object.entries(BOMS)) {
    const STLNR = pad(++stlnr, 8);
    rows.MAST.push({ MATNR: M(mat), WERKS, STLAN: '1', STLAL: '01', STLNR });
    rows.STKO.push({ STLTY: 'M', STLNR, STLAL: '01', STKOZ: '1', DATUV: back, BMENG: 1, BMEIN: 'EA', STLST: '01', STKTX: '', ANDAT: back, ANNAM: 'MDM_LOAD' });
    items.forEach(([comp, qty, bf, lg], i) => {
      rows.STPO.push({ STLTY: 'M', STLNR, STLKN: ++stlkn, STPOZ: i + 1, DATUV: back, POSTP: 'L', POSNR: pad((i + 1) * 10, 4), IDNRK: M(comp), MENGE: qty, MEINS: 'EA', SANKA: 'X', RGEKZ: bf, LGORT: lg });
    });
  }
  for (const [KUNNR, NAME1, ORT01, REGIO] of CUSTOMERS) { rows.KNA1.push({ KUNNR, NAME1, ORT01, REGIO, LAND1: 'US' }); }
  return rows as Record<TableName, KeyLike[]>;
}

const atDay = (day: string, hh = 9): Date => { const d = dateToJs(day); d.setHours(hh, 0, 0, 0); return d; };

export function seed(store: Store, { now = new Date() }: { now?: Date } = {}): { orders: number; salesOrders: number } {
  store.wipe();
  const day = today(now);
  store.bulk(masterData(day));
  const luw = new Luw(store);
  const sys = { lock: (): null => null };
  const ctx = (d: string, user = 'PLANNER01'): PostCtx => ({ luw, store, sys, conn: { user }, now: atDay(d) });
  const D = (n: number): string => addDays(day, n);
  const gm = (d: string, code: string, items: GmItem[], user = 'WHSE01'): GmResult => { const r = postGoodsMovement(ctx(d, user), { PSTNG_DATE: d }, code, items, { anyCode: true }); if (r.errors.length) { throw new Error('seed: ' + r.errors[0]!.m.text); } return r; };

  /* opening stock (initial entry, 561) */
  const open: [number, string, number][] = [
    [300001, '0001', 2400], [300002, '0001', 6000], [300006, '0001', 2000],
    [300003, '0002', 3200], [300004, '0002', 3500], [300005, '0002', 3000], [300007, '0002', 1600], [300008, '0002', 1400], [300009, '0002', 3500],
    [300003, '0001', 4000], [300004, '0001', 5000], [300005, '0001', 4000], [300007, '0001', 2400], [300008, '0001', 2000], [300009, '0001', 5000],
    [200001, '0002', 520], [200002, '0002', 900], [200003, '0002', 700],
    [100001, '0003', 160], [100002, '0003', 90]
  ];
  gm(D(-60), '05', open.map(([m, l, q]) => ({ MATERIAL: M(m), PLANT: WERKS, STGE_LOC: l, MOVE_TYPE: '561', ENTRY_QNT: q, ENTRY_UOM: 'EA' })));

  /* production orders */
  const order = (created: string, mat: number, qty: number, start: string, user = 'PLANNER01', extra: OrderCreate = {}): string => createOrder(ctx(created, user), { MATERIAL: M(mat), PLANT: WERKS, ORDER_TYPE: 'PP01', QUANTITY: qty, BASIC_START_DATE: start, ...extra }).aufnr;
  const release = (d: string, a: string) => releaseOrder(ctx(d), a);
  const confirm = (d: string, a: string, vornr: string, yld: number, fin: boolean, scrap = 0, user = 'OPER07') => confirmOperation(ctx(d, user), { ORDERID: a, OPERATION: vornr, YIELD: yld, SCRAP: scrap, FIN_CONF: fin ? 'X' : '', POSTG_DATE: d, EXEC_START_DATE: d, EXEC_FIN_DATE: d, CONF_ACTIVITY1: 0, CONF_ACTIVITY2: 0, CONF_ACTIVITY3: 0, EXEC_START_TIME: '070000', EXEC_FIN_TIME: '153000' });
  const receipt = (d: string, a: string, mat: number, qty: number, lgort: string) => gm(d, '02', [{ MATERIAL: M(mat), PLANT: WERKS, STGE_LOC: lgort, MOVE_TYPE: '101', MVT_IND: 'F', ORDERID: a, ENTRY_QNT: qty, ENTRY_UOM: 'EA' }]);
  const issueHalb = (d: string, a: string, items: [number, number, { RESERV_NO: string; RES_ITEM: string }][]) => gm(d, '03', items.map(([m, q, rspos]) => ({ MATERIAL: M(m), PLANT: WERKS, STGE_LOC: '0002', MOVE_TYPE: '261', ORDERID: a, ENTRY_QNT: q, ENTRY_UOM: 'EA', ...rspos })));
  const resOf = (a: string, m: number): { RESERV_NO: string; RES_ITEM: string } => { const afko = luw.get('AFKO', { AUFNR: a })!; const r = luw.select('RESB', x => x.RSNUM === afko.RSNUM && x.MATNR === M(m))[0]!; return { RESERV_NO: r.RSNUM, RES_ITEM: r.RSPOS }; };
  const halbIssue = (d: string, a: string, fg: number, qty: number) => issueHalb(d, a, BOMS[fg]!.filter(([, , bf]) => !bf).map(([m, q]): [number, number, { RESERV_NO: string; RES_ITEM: string }] => [m, q * qty, resOf(a, m)]));

  /* sales orders (VBAK / VBAP / VBUK), created directly */
  const so: string[] = [];
  const salesOrder = (created: string, kunnr: string, items: [number, number, number][], reqDays: number, po: string): string => {
    const vbeln = store.nextNumber('RV_BELEG', '01') as string;
    let net = 0;
    items.forEach(([m, q, price], i) => {
      net += q * price;
      luw.insert('VBAP', { VBELN: vbeln, POSNR: (i + 1) * 10, MATNR: M(m), ARKTX: MATERIALS.find(x => x[0] === m)![4], PSTYV: 'TAN', KWMENG: q, VRKME: 'EA', NETPR: price, NETWR: q * price, WAERK: 'USD', WERKS, LGORT: '0003', ERDAT: created });
    });
    luw.insert('VBAK', { VBELN: vbeln, ERDAT: created, ERZET: '101500', ERNAM: 'CSR02', AUDAT: created, VBTYP: 'C', AUART: 'TA', VKORG: '1000', VTWEG: '10', SPART: '00', KUNNR: kunnr, BSTNK: po, VDATU: D(reqDays), NETWR: net, WAERK: 'USD' });
    luw.insert('VBUK', { VBELN: vbeln, GBSTK: 'A', LFSTK: 'A', LFGSK: 'A' });
    so.push(vbeln);
    return vbeln;
  };
  const deliver = (d: string, vbeln: string, posnr: number, mat: number, qty: number): void => {
    gm(d, '03', [{ MATERIAL: M(mat), PLANT: WERKS, STGE_LOC: '0003', MOVE_TYPE: '601', ENTRY_QNT: qty, ENTRY_UOM: 'EA', SALES_ORD: vbeln, S_ORD_ITEM: pad(posnr, 6) }], 'SHIP03');
  };

  /* 1: front calipers, done and TECO */
  const o1 = order(D(-21), 100001, 200, D(-20));
  release(D(-20), o1);
  halbIssue(D(-19), o1, 100001, 200);
  confirm(D(-18), o1, '0010', 200, true);
  confirm(D(-17), o1, '0020', 198, true, 2);
  confirm(D(-17), o1, '0030', 198, true);
  receipt(D(-17), o1, 100001, 198, '0003');
  completeTech(ctx(D(-10)), o1);
  /* 2: rear calipers, partly confirmed and received */
  const o2 = order(D(-13), 100002, 150, D(-12));
  release(D(-12), o2);
  halbIssue(D(-11), o2, 100002, 150);
  confirm(D(-10), o2, '0010', 150, true);
  confirm(D(-9), o2, '0020', 150, true);
  confirm(D(-8), o2, '0030', 100, false);
  receipt(D(-8), o2, 100002, 100, '0003');
  /* 3: front calipers, first operation running */
  const o3 = order(D(-6), 100001, 250, D(-4));
  release(D(-4), o3);
  halbIssue(D(-4), o3, 100001, 130);
  confirm(D(-3), o3, '0010', 120, false);
  confirm(D(-1), o3, '0010', 10, false, 1);
  /* 4: released, waiting */
  const o4 = order(D(-3), 100001, 300, D(1));
  release(D(-1), o4);
  /* 5, 6: created, not released (one for a sales order) */
  const s1 = salesOrder(D(-9), '0000100001', [[100001, 400, 118.0], [100002, 200, 84.5]], 12, 'GLVA-PO-77120');
  order(D(-1), 100002, 100, D(2));
  order(D(-1), 100001, 180, D(5), 'PLANNER02', { SALES_ORDER: s1, SALES_ORDER_ITEM: '000010' });
  /* 7: housings, first op done, second running */
  const o7 = order(D(-8), 200001, 400, D(-7), 'PLANNER02');
  release(D(-7), o7);
  confirm(D(-6), o7, '0010', 400, true);
  confirm(D(-3), o7, '0020', 250, false, 4);
  receipt(D(-3), o7, 200001, 250, '0002');
  /* 8: pistons, done and TECO */
  const o8 = order(D(-16), 200002, 800, D(-15), 'PLANNER02');
  release(D(-15), o8);
  confirm(D(-14), o8, '0010', 800, true);
  confirm(D(-13), o8, '0020', 796, true, 4);
  receipt(D(-13), o8, 200002, 796, '0002');
  completeTech(ctx(D(-12)), o8);
  /* 9: brackets, released */
  const o9 = order(D(-2), 200003, 300, D(0), 'PLANNER02');
  release(D(-1), o9);
  /* 10: created by mistake, flagged for deletion */
  const o10 = order(D(-5), 100002, 50, D(-4));
  setDeletionFlag(ctx(D(-5)), o10);
  /* 11: short-closed: 120 planned, 110 made, TECO */
  const o11 = order(D(-30), 100002, 120, D(-29));
  release(D(-29), o11);
  halbIssue(D(-29), o11, 100002, 110);
  confirm(D(-28), o11, '0010', 110, true);
  confirm(D(-28), o11, '0020', 110, true);
  confirm(D(-27), o11, '0030', 110, true);
  receipt(D(-27), o11, 100002, 110, '0003');
  completeTech(ctx(D(-25)), o11);

  /* more sales orders and deliveries */
  const s2 = salesOrder(D(-25), '0000100002', [[100002, 120, 86.0]], -12, 'MTB-4471');
  deliver(D(-14), s2, 10, 100002, 120);
  luw.update('VBUK', luw.get('VBUK', { VBELN: s2 })!, { GBSTK: 'C', LFSTK: 'C', LFGSK: 'C' });
  const s3 = salesOrder(D(-15), '0000100003', [[100001, 150, 129.0], [100002, 80, 92.0]], -2, 'NAD-2026-0915');
  deliver(D(-7), s3, 10, 100001, 150);
  luw.update('VBUK', luw.get('VBUK', { VBELN: s3 })!, { GBSTK: 'B', LFSTK: 'B', LFGSK: 'B' });
  salesOrder(D(-4), '0000100002', [[100002, 300, 85.0]], 20, 'MTB-4502');
  salesOrder(D(-2), '0000100001', [[100001, 500, 117.5]], 26, 'GLVA-PO-77388');
  salesOrder(D(-1), '0000100003', [[100001, 60, 131.0], [100002, 60, 93.5]], 9, 'NAD-2026-1102');

  luw.commit();
  store.meta('seedVersion', SEED_VERSION);
  store.meta('seededAt', now.toISOString());
  store.meta('agedTo', today(now));   /* the dates are current as of today (src/ecc/aging.ts) */
  return { orders: luw.store.count('AUFK'), salesOrders: so.length };
}
