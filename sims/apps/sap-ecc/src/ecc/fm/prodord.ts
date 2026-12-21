/*
 * Production orders: BAPI_PRODORD_GET_LIST, _GET_DETAIL, _CREATE, _CHANGE, _RELEASE,
 * _COMPLETE_TECH, _SET_DELETION_FLAG; confirmations: BAPI_PRODORDCONF_CREATE_TT, _CANCEL.
 */
import { msg, ret1, ret2, BapiError, inRanges, alphaOut, aufnr as toAufnr } from '../abap.ts';
import { loadOrder, headerView, itemView, operationView, componentView, createOrder, changeOrder, releaseOrder, completeTech, setDeletionFlag, confirmOperation, cancelConfirmation } from '../pp.ts';
import { orderStatus, statusLine } from '../status.ts';
import { fm } from './define.ts';
import type { FunctionSpec, ParamSpec } from './define.ts';
import type { Msg } from '../abap.ts';
import type { PostCtx } from '../mm.ts';

const strip = (h: Record<string, unknown> & { _mara?: unknown }): Record<string, unknown> => { const { _mara, ...rest } = h; return rest; };
const catchBapi = <R>(fn: () => R, onErr: (e: BapiError) => R): R => { try { return fn(); } catch (e) { if (e instanceof BapiError) { return onErr(e); } throw e; } };

/* the mass status BAPIs share one shape: ORDERS in, DETAIL_RETURN per order, RETURN overall */
const massStatus = (name: string, text: string, action: (ctx: PostCtx, order: string) => Msg, extra: readonly ParamSpec[] = []): FunctionSpec => fm({
  name, text, write: true, commits: true,
  params: [
    ...extra,
    { name: 'WORK_PROCESS_GROUP', dir: 'I', type: 'C 20', optional: true },
    { name: 'WORK_PROCESS_MAX', dir: 'I', type: 'I 10', optional: true },
    { name: 'RETURN', dir: 'E', struct: 'BAPIRET2' },
    { name: 'ORDERS', dir: 'T', struct: 'BAPI_ORDER_KEY' },
    { name: 'DETAIL_RETURN', dir: 'T', struct: 'BAPI_ORDER_RETURN' },
    { name: 'APPLICATION_LOG', dir: 'T', struct: 'BAPI_ORDER_APPLICATION_LOG' }
  ],
  fn: ctx => {
    const det = [], log = [];
    let bad = 0;
    if (!ctx.p.ORDERS.length) { return { RETURN: ret2(msg('E', 'CO', '102', 'No orders were transferred')) }; }
    for (const { ORDER_NUMBER } of ctx.p.ORDERS) {
      const m = catchBapi(() => action(ctx, ORDER_NUMBER), e => e.m);
      if (m.type === 'E' || m.type === 'A') { bad++; }
      det.push({ ORDER_NUMBER, ...ret1(m) });
      log.push({ ORDER_NUMBER, MSGTY: m.type, MSGID: m.id, MSGNO: m.number, MESSAGE: m.text });
    }
    const RETURN = bad ? ret2(msg('E', 'CO', '103', '&1 of &2 orders could not be processed', bad, ctx.p.ORDERS.length)) : {};
    return { RETURN, DETAIL_RETURN: det, APPLICATION_LOG: log };
  }
});

const FUNCTIONS: FunctionSpec[] = [
  fm({
    name: 'BAPI_PRODORD_GET_LIST', text: 'Production orders matching selection ranges (headers)',
    params: [
      { name: 'COLLECTIVE_ORDER', dir: 'I', type: 'C 1', optional: true },
      { name: 'RETURN', dir: 'E', struct: 'BAPIRET2' },
      { name: 'ORDER_NUMBER_RANGE', dir: 'T', struct: 'BAPI_ORDER_NUMBER_RANGE' },
      { name: 'MATERIAL_RANGE', dir: 'T', struct: 'BAPI_ORDER_MATERIAL_RANGE' },
      { name: 'PRODUCTION_PLANT_RANGE', dir: 'T', struct: 'BAPI_ORDER_PLANT_RANGE' },
      { name: 'ORDER_TYPE_RANGE', dir: 'T', struct: 'BAPI_ORDER_TYPE_RANGE' },
      { name: 'MRP_CONTROLLER_RANGE', dir: 'T', struct: 'BAPI_ORDER_MRP_RANGE' },
      { name: 'PROD_SCHED_RANGE', dir: 'T', struct: 'BAPI_ORDER_SCHED_RANGE' },
      { name: 'ORDER_HEADER', dir: 'T', struct: 'BAPI_ORDER_HEADER1' }
    ],
    fn: ({ p, luw }) => {
      const out = [];
      for (const aufk of luw.select('AUFK', r => r.AUTYP === '10')) {
        const afko = luw.get('AFKO', { AUFNR: aufk.AUFNR })!;
        if (!inRanges(aufk.AUFNR, p.ORDER_NUMBER_RANGE) || !inRanges(afko.PLNBEZ, p.MATERIAL_RANGE) || !inRanges(aufk.WERKS, p.PRODUCTION_PLANT_RANGE)
          || !inRanges(aufk.AUART, p.ORDER_TYPE_RANGE) || !inRanges(afko.DISPO, p.MRP_CONTROLLER_RANGE) || !inRanges(afko.FEVOR, p.PROD_SCHED_RANGE)) { continue; }
        out.push(strip(headerView(luw, loadOrder(luw, aufk.AUFNR)!)));
      }
      return { ORDER_HEADER: out, RETURN: out.length ? {} : ret2(msg('I', 'CO', '104', 'No orders found for the selection')) };
    }
  }),
  fm({
    name: 'BAPI_PRODORD_GET_DETAIL', text: 'One production order; ORDER_OBJECTS says which tables to fill',
    params: [
      { name: 'NUMBER', dir: 'I', type: 'C 12', text: 'Order (internal format, 12 digits)' },
      { name: 'COLLECTIVE_ORDER', dir: 'I', type: 'C 1', optional: true },
      { name: 'ORDER_OBJECTS', dir: 'I', struct: 'BAPI_PP_ORDER_OBJECTS', optional: true },
      { name: 'RETURN', dir: 'E', struct: 'BAPIRET2' },
      { name: 'HEADER', dir: 'T', struct: 'BAPI_ORDER_HEADER1' },
      { name: 'POSITION', dir: 'T', struct: 'BAPI_ORDER_ITEM' },
      { name: 'SEQUENCE', dir: 'T', struct: 'BAPI_ORDER_SEQUENCE' },
      { name: 'OPERATION', dir: 'T', struct: 'BAPI_ORDER_OPERATION1' },
      { name: 'TRIGGER_POINT', dir: 'T', struct: 'BAPI_ORDER_TRIGGER_POINT' },
      { name: 'COMPONENT', dir: 'T', struct: 'BAPI_ORDER_COMPONENT' },
      { name: 'PROD_REL_TOOL', dir: 'T', struct: 'BAPI_ORDER_PROD_REL_TOOLS' },
      { name: 'SUBOPERATION', dir: 'T', struct: 'BAPI_ORDER_SUBOPERATION' }
    ],
    fn: ({ p, luw }) => {
      const o = loadOrder(luw, p.NUMBER);   /* NUMBER is used as given: '1000001' does not find 000001000001 */
      if (!o || o.aufnr !== p.NUMBER) { return { RETURN: ret2(msg('E', 'C6', '003', 'Order &1 does not exist', p.NUMBER)) }; }
      const want = p.ORDER_OBJECTS || {};
      const out: Record<string, unknown> = { RETURN: {} };
      if (want.HEADER === 'X') { out.HEADER = [strip(headerView(luw, o))]; }
      if (want.POSITIONS === 'X') { out.POSITION = [itemView(luw, o)]; }
      if (want.SEQUENCES === 'X') { out.SEQUENCE = [{ ROUTING_NO: o.afko.AUFPL, COUNTER: '00000000', SEQUENCE_NO: '000000', SEQUENCE_CATEGORY: '0', TEXT: 'Standard sequence' }]; }
      if (want.OPERATIONS === 'X') { out.OPERATION = o.ops.map(op => operationView(luw, o, op)); }
      if (want.COMPONENTS === 'X') { out.COMPONENT = o.comps.map(c => componentView(luw, o, c)); }
      return out;
    }
  }),
  fm({
    name: 'BAPI_PRODORD_CREATE', text: 'Create a production order (BOM and routing exploded); commits itself',
    write: true, commits: true,
    params: [
      { name: 'ORDERDATA', dir: 'I', struct: 'BAPI_PP_ORDER_CREATE' },
      { name: 'RETURN', dir: 'E', struct: 'BAPIRET2' },
      { name: 'ORDER_NUMBER', dir: 'E', type: 'C 12' },
      { name: 'ORDER_TYPE', dir: 'E', type: 'C 4' }
    ],
    fn: ctx => catchBapi(() => {
      const r = createOrder(ctx, ctx.p.ORDERDATA);
      return { ORDER_NUMBER: r.aufnr, ORDER_TYPE: r.auart, RETURN: r.warnings[0] ? ret2(r.warnings[0]) : {} };
    }, e => ({ RETURN: ret2(e.m, { PARAMETER: 'ORDERDATA' }) }))
  }),
  fm({
    name: 'BAPI_PRODORD_CHANGE', text: 'Change dates, quantity, priority of a production order (fields flagged in ORDERDATAX); commits itself',
    write: true, commits: true,
    params: [
      { name: 'NUMBER', dir: 'I', type: 'C 12' },
      { name: 'ORDERDATA', dir: 'I', struct: 'BAPI_PP_ORDER_CHANGE' },
      { name: 'ORDERDATAX', dir: 'I', struct: 'BAPI_PP_ORDER_CHANGEX' },
      { name: 'RETURN', dir: 'E', struct: 'BAPIRET2' },
      { name: 'ORDER_TYPE', dir: 'E', type: 'C 4' },
      { name: 'ORDER_STATUS', dir: 'E', type: 'C 40' }
    ],
    fn: ctx => catchBapi(() => {
      if (ctx.p.NUMBER !== toAufnr(ctx.p.NUMBER) || !loadOrder(ctx.luw, ctx.p.NUMBER)) { return { RETURN: ret2(msg('E', 'C6', '003', 'Order &1 does not exist', ctx.p.NUMBER)) }; }
      const o = changeOrder(ctx, ctx.p.NUMBER, ctx.p.ORDERDATA, ctx.p.ORDERDATAX);
      return { ORDER_TYPE: o.aufk.AUART, ORDER_STATUS: statusLine(o.status), RETURN: ret2(msg('S', 'CO', '100', 'Order &1 changed', alphaOut(o.aufnr))) };
    }, e => ({ RETURN: ret2(e.m) }))
  }),
  massStatus('BAPI_PRODORD_RELEASE', 'Release production orders (CRTD -> REL); commits itself', releaseOrder, [{ name: 'RELEASE_CONTROL', dir: 'I', type: 'C 1', optional: true }]),
  massStatus('BAPI_PRODORD_COMPLETE_TECH', 'Technically complete production orders (TECO); commits itself', completeTech, [{ name: 'SCOPE_COMPL_TECH', dir: 'I', type: 'C 1', optional: true }]),
  massStatus('BAPI_PRODORD_SET_DELETION_FLAG', 'Set the deletion flag (DLFL) on production orders; commits itself', setDeletionFlag),
  fm({
    name: 'BAPI_PRODORDCONF_CREATE_TT', text: 'Operation confirmations (time tickets) with backflush and linked goods movements',
    write: true,
    params: [
      { name: 'POST_WRONG_ENTRIES', dir: 'I', type: 'C 1', default: '0', text: '0 = reject the ticket if a goods movement fails, 1 = save failed movements for postprocessing' },
      { name: 'TESTRUN', dir: 'I', type: 'C 1', optional: true },
      { name: 'RETURN', dir: 'E', struct: 'BAPIRET1' },
      { name: 'TIMETICKETS', dir: 'T', struct: 'BAPI_PP_TIMETICKET' },
      { name: 'GOODSMOVEMENTS', dir: 'T', struct: 'BAPI2017_GM_ITEM_CREATE' },
      { name: 'LINK_CONF_GOODSMOV', dir: 'T', struct: 'BAPI_LINK_CONF_GOODSMOV' },
      { name: 'DETAIL_RETURN', dir: 'T', struct: 'BAPI_CORU_RETURN' }
    ],
    fn: ctx => {
      const { p, luw } = ctx;
      if (!p.TIMETICKETS.length) { return { RETURN: ret1(msg('E', 'RU', '010', 'No confirmations were transferred')) }; }
      const start = luw.savepoint();
      const det: Record<string, unknown>[] = [];
      let bad = 0;
      const sub = { ...ctx, testrun: p.TESTRUN === 'X' };
      p.TIMETICKETS.forEach((tt, i) => {
        const row = i + 1;
        const linked = p.LINK_CONF_GOODSMOV.filter(l => l.INDEX_CONFIRM === row).map(l => p.GOODSMOVEMENTS[l.INDEX_GOODSMOV - 1]).filter(g => g !== undefined);
        const sp = luw.savepoint();
        try {
          const r = confirmOperation(sub, tt, linked, { postWrongEntries: p.POST_WRONG_ENTRIES });
          for (const w of r.warnings) { det.push({ ...ret1(w), ROW: row, CONF_NO: r.rueck, CONF_CNT: r.rmzhl }); }
          det.push({ ...ret1(msg('I', 'RU', '100', 'Confirmation of order &1 saved', alphaOut(r.aufnr))), ROW: row, CONF_NO: r.rueck, CONF_CNT: r.rmzhl });
        } catch (e) {
          if (!(e instanceof BapiError)) { throw e; }
          luw.restore(sp);
          bad++;
          det.push({ ...ret1(e.m), ROW: row, PARAMETER: 'TIMETICKETS', FLG_LOCKED: e.extra.locked ? 'X' : '' });
        }
      });
      if (p.TESTRUN === 'X') { luw.restore(start); }
      return { DETAIL_RETURN: det, RETURN: bad ? ret1(msg('E', 'RU', '011', '&1 of &2 confirmations could not be saved', bad, p.TIMETICKETS.length)) : {} };
    }
  }),
  fm({
    name: 'BAPI_PRODORDCONF_CANCEL', text: 'Cancel an order confirmation (and reverse its goods movements)',
    write: true,
    params: [
      { name: 'CONFIRMATION', dir: 'I', type: 'N 10' },
      { name: 'CONFIRMATIONCOUNTER', dir: 'I', type: 'N 8' },
      { name: 'POSTG_DATE', dir: 'I', type: 'D 8', optional: true },
      { name: 'CONF_TEXT', dir: 'I', type: 'C 40', optional: true },
      { name: 'RETURN', dir: 'E', struct: 'BAPIRET1' },
      { name: 'LOCKED', dir: 'E', type: 'C 1' },
      { name: 'CREATED_CONF_NO', dir: 'E', type: 'N 10' },
      { name: 'CREATED_CONF_COUNT', dir: 'E', type: 'N 8' }
    ],
    fn: ctx => catchBapi<Record<string, unknown>>(() => {
      const r = cancelConfirmation(ctx, ctx.p.CONFIRMATION, ctx.p.CONFIRMATIONCOUNTER, { postDate: ctx.p.POSTG_DATE, text: ctx.p.CONF_TEXT });
      return { CREATED_CONF_NO: r.rueck, CREATED_CONF_COUNT: r.rmzhl, RETURN: ret1(msg('S', 'RU', '101', 'Confirmation &1 cancelled', alphaOut(r.rueck))) };
    }, e => ({ RETURN: ret1(e.m), LOCKED: e.extra.locked ? 'X' : '' }))
  })
];
export default FUNCTIONS;

export { orderStatus };
