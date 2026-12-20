/*
 * System status (JEST / TJ02T). Orders are 'OR' + order number, operations 'OV' + AUFPL + APLZL.
 * The status line (BAPI SYSTEM_STATUS) lists the active statuses in a fixed order, 4 characters
 * plus a blank each, as the order header shows them.
 */
export const STATUS = {
  CRTD: { istat: 'I0001', text: 'Created' },
  REL: { istat: 'I0002', text: 'Released' },
  CNF: { istat: 'I0009', text: 'Confirmed' },
  PCNF: { istat: 'I0010', text: 'Partially confirmed' },
  DLV: { istat: 'I0012', text: 'Delivered' },
  PRC: { istat: 'I0016', text: 'Pre-costed' },
  SETC: { istat: 'I0028', text: 'Settlement rule created' },
  TECO: { istat: 'I0045', text: 'Technically completed' },
  CLSD: { istat: 'I0046', text: 'Closed' },
  PDLV: { istat: 'I0074', text: 'Partially delivered' },
  DLFL: { istat: 'I0076', text: 'Deletion flag' },
  GMPS: { istat: 'I0321', text: 'Goods movement posted' },
  MACM: { istat: 'I0340', text: 'Material committed' }
};
const ORDER = ['CRTD', 'REL', 'PCNF', 'CNF', 'PDLV', 'DLV', 'TECO', 'CLSD', 'DLFL', 'GMPS', 'MACM', 'PRC', 'SETC'];
const BY_ISTAT = Object.fromEntries(Object.entries(STATUS).map(([k, v]) => [v.istat, k]));

export const orderObjnr = aufnr => 'OR' + aufnr;
export const opObjnr = (aufpl, aplzl) => 'OV' + aufpl + aplzl;

export function orderStatus(luw, objnr) {
  return luw.select('JEST', r => r.OBJNR === objnr && r.INACT !== 'X').map(r => BY_ISTAT[r.STAT]).filter(Boolean).sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
}
export function setStatus(luw, objnr, code, on = true) {
  const istat = STATUS[code].istat;
  const cur = luw.get('JEST', { OBJNR: objnr, STAT: istat });
  if (on) {
    if (!cur) { luw.insert('JEST', { OBJNR: objnr, STAT: istat, INACT: '' }); } else if (cur.INACT === 'X') { luw.update('JEST', cur, { INACT: '' }); }
  } else if (cur && cur.INACT !== 'X') {
    luw.update('JEST', cur, { INACT: 'X' });
  }
}
export const statusLine = codes => codes.map(c => c.padEnd(4)).join(' ');
export const tj02tRows = () => Object.entries(STATUS).map(([k, v]) => ({ ISTAT: v.istat, SPRAS: 'E', TXT04: k, TXT30: v.text }));
