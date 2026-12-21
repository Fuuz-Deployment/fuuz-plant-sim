/*
 * Sales: BAPI_SALESORDER_GETLIST (one customer's orders, one row per item).
 */
import { msg, retOld, alpha } from '../abap.ts';
import { fm } from './define.ts';
import type { FunctionSpec } from './define.ts';

const FUNCTIONS: FunctionSpec[] = [
  fm({
    name: 'BAPI_SALESORDER_GETLIST', text: 'Sales orders of a customer in a sales organization (items)',
    params: [
      { name: 'CUSTOMER_NUMBER', dir: 'I', type: 'C 10' },
      { name: 'SALES_ORGANIZATION', dir: 'I', type: 'C 4' },
      { name: 'MATERIAL', dir: 'I', type: 'C 18', optional: true },
      { name: 'DOCUMENT_DATE', dir: 'I', type: 'D 8', optional: true },
      { name: 'DOCUMENT_DATE_TO', dir: 'I', type: 'D 8', optional: true },
      { name: 'PURCHASE_ORDER', dir: 'I', type: 'C 10', optional: true },
      { name: 'TRANSACTION_GROUP', dir: 'I', type: 'C 1', default: '0' },
      { name: 'PURCHASE_ORDER_NUMBER', dir: 'I', type: 'C 20', optional: true },
      { name: 'RETURN', dir: 'E', struct: 'BAPIRETURN' },
      { name: 'SALES_ORDERS', dir: 'T', struct: 'BAPIORDERS' }
    ],
    fn: ({ p, luw }) => {
      const kunnr = alpha(p.CUSTOMER_NUMBER, 10);
      const kna1 = luw.get('KNA1', { KUNNR: kunnr });
      if (!kna1) { return { RETURN: retOld(msg('E', 'V1', '009', 'Customer &1 does not exist', p.CUSTOMER_NUMBER)) }; }
      const mat = p.MATERIAL ? alpha(p.MATERIAL, 18) : '';
      const rows = [];
      for (const k of luw.select('VBAK', r => r.KUNNR === kunnr && r.VKORG === p.SALES_ORGANIZATION && r.VBTYP === 'C')) {
        if (p.DOCUMENT_DATE !== '00000000' && k.AUDAT < p.DOCUMENT_DATE) { continue; }
        if (p.DOCUMENT_DATE_TO !== '00000000' && k.AUDAT > p.DOCUMENT_DATE_TO) { continue; }
        if (p.PURCHASE_ORDER_NUMBER && k.BSTNK !== p.PURCHASE_ORDER_NUMBER) { continue; }
        const st = luw.get('VBUK', { VBELN: k.VBELN });
        for (const i of luw.select('VBAP', r => r.VBELN === k.VBELN)) {
          if (mat && i.MATNR !== mat) { continue; }
          const delivered = luw.select('MSEG', m => m.KDAUF === k.VBELN && m.KDPOS === i.POSNR && m.BWART === '601').reduce((a, m) => a + (m.SHKZG === 'H' ? m.MENGE : -m.MENGE), 0);
          rows.push({
            SD_DOC: k.VBELN, ITM_NUMBER: i.POSNR, MATERIAL: i.MATNR, SHORT_TEXT: i.ARKTX, DOC_TYPE: k.AUART, DOC_DATE: k.AUDAT, REQ_QTY: i.KWMENG, REQ_DATE: k.VDATU,
            PURCH_NO: k.BSTNK, SOLD_TO: k.KUNNR, NAME: kna1.NAME1, DLV_QTY: delivered, BASE_UOM: i.VRKME, NET_PRICE: i.NETPR, NET_VALUE: i.NETWR, CURRENCY: i.WAERK,
            DOC_STATUS: st?.GBSTK || 'A', SALES_ORG: k.VKORG, DISTR_CHAN: k.VTWEG, DIVISION: k.SPART, PLANT: i.WERKS, STORE_LOC: i.LGORT, REASON_REJ: i.ABGRU
          });
        }
      }
      return { SALES_ORDERS: rows, RETURN: rows.length ? {} : retOld(msg('I', 'V1', '041', 'No sales orders found for customer &1', p.CUSTOMER_NUMBER)) };
    }
  })
];
export default FUNCTIONS;
