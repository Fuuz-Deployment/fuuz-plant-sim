/*
 * printer.ts: the label printer itself (no network here): print conditions, the receive queue, the print
 * pipeline and the store of the last printed labels. src/server/index.ts feeds it formats from TCP 9100,
 * src/routes.ts serves it over REST.
 *
 * Conditions (writable bool tags, so the Tags page, scenarios, the Live View and a gateway write can set them):
 *   PaperOut, RibbonOut, HeadOpen, Paused   the printer holds formats in its receive buffer (QueueLength) and
 *                                           prints them, in order, once every condition is cleared
 *   Offline                                 the network side: new connections are refused, open ones dropped
 *                                           (formats already received still print)
 * The device's Run / Stop (or the core's notRunning fault) also pauses it; the core's power-off fault closes
 * port 9100. RibbonOut only blocks printing in thermal transfer mode (setting thermalTransfer).
 * Each condition tag carries a discrete alarm, so it shows on the Alarms page and lights the tower light.
 *
 * Status tags written here: Status, LabelsPrinted (copies included), FormatsPrinted, FormatsReceived,
 * QueueLength, LastLabelId, LastLabelAt, LastClient, LastWarnings, LastQuantity. The model state follows the
 * status (Ready, Printing, Paused, PaperOut, RibbonOut, HeadOpen, Offline); setting a state on the Device page
 * sets the matching condition (Ready clears them all).
 */
import type { Sim, StateEvent, ValueChange } from '@fuuz-sims/sdk';
import { renderZpl } from '../render.ts';
import type { RenderItem } from '../render.ts';
import { quantityOf } from './zpl.ts';

export const SETTINGS_DEFAULTS = { dpi: 203, widthIn: 4, lengthIn: 6, keepLabels: 50, maxQueue: 100, printMsPerLabel: 400, maxClients: 8, thermalTransfer: true };
/* the live settings: the defaults with the saved ones over them, as saved (validateSettings checked them) */
export type PrinterSettings = Record<keyof typeof SETTINGS_DEFAULTS, unknown> & Record<string, unknown>;
export const CONDITIONS: string[] = ['PaperOut', 'RibbonOut', 'HeadOpen', 'Paused', 'Offline'];
export type PrinterState = 'Ready' | 'Printing' | 'Paused' | 'PaperOut' | 'RibbonOut' | 'HeadOpen' | 'Offline';
const STATUS_TEXT: Record<PrinterState, string> = { Ready: 'READY', Printing: 'PRINTING', Paused: 'PAUSED', PaperOut: 'PAPER OUT', RibbonOut: 'RIBBON OUT', HeadOpen: 'HEAD OPEN', Offline: 'OFFLINE' };
const DPMM: Record<number, number> = { 152: 6, 203: 8, 300: 12, 600: 24 };
/* printable width of a 4-inch printhead, in inches */
const HEAD_IN = 4.09;

export interface LabelWarning { source: string; message: string }
export interface LabelRecord {
  id: number; receivedAt: string; printedAt: string | null; status: 'queued' | 'printed';
  client: string; remote: string; clientId: string | null; source: string;
  quantity: number; zpl: string; svg: string; widthDots: number; heightDots: number; dpi: number; dpmm: number;
  fields: number; data: string[]; warnings: LabelWarning[]
}
export interface ReceiveSource { client?: string; remote?: string; clientId?: string; source?: string }
export interface ReceiveResult { accepted: boolean; printed?: boolean; reason?: string; id?: number; held?: boolean }
export interface Conditions {
  powered: boolean; paperOut: boolean; ribbonOut: boolean; headOpen: boolean; pausedFlag: boolean; stopped: boolean; offline: boolean;
  paused: boolean; blocked: boolean; state: PrinterState
}
export interface PrinterStatus {
  state: PrinterState; status: string; ready: boolean;
  paperOut: boolean; ribbonOut: boolean; headOpen: boolean; paused: boolean; pausedByOperator: boolean; offline: boolean; powered: boolean;
  formatsQueued: number; bufferFull: boolean; labelsRemaining: number; labelLengthDots: number; thermalTransfer: boolean;
  dpi: number; dpmm: number; labelsPrinted: number; formatsPrinted: number; formatsReceived: number;
  lastLabelId: number | null; lastLabelAt: string | null; stored: number
}
export type PrinterListener = (ev: string, data: unknown) => void;
export type Printer = ReturnType<typeof createPrinter>;

export function createPrinter(sim: Sim) {
  const settings = (): PrinterSettings => ({ ...SETTINGS_DEFAULTS, ...(sim.cfg.settings || {}) });
  const val = (id: string, d: unknown): unknown => { const v = sim.get(id); return v && v.value !== undefined && v.value !== null ? v.value : d; };
  const flag = (id: string) => val(id, false) === true;
  const set = (id: string, v: unknown) => { if (val(id, undefined) === v) { return; } try { sim.write(id, v, 'device'); } catch { /* tag removed by the user */ } };

  const labels: LabelRecord[] = [];          /* printed, oldest first */
  const queue: LabelRecord[] = [];           /* received, not yet printed */
  let printing: LabelRecord | null = null, timer: ReturnType<typeof setTimeout> | null = null, seq = 0, selfState = false;
  const listeners = new Set<PrinterListener>();

  const conditions = (): Conditions => {
    const link = sim.link();
    const tt = settings().thermalTransfer !== false;
    const base = {
      powered: link.powered,
      paperOut: flag('PaperOut'), ribbonOut: tt && flag('RibbonOut'), headOpen: flag('HeadOpen'),
      pausedFlag: flag('Paused'), stopped: !sim.isRunning(),
      offline: flag('Offline') || !link.up || !link.accept
    };
    const paused = base.pausedFlag || base.stopped || base.paperOut || base.ribbonOut || base.headOpen;
    const blocked = !base.powered || paused;
    const state: PrinterState = flag('Offline') || !link.powered ? 'Offline' : base.headOpen ? 'HeadOpen' : base.paperOut ? 'PaperOut' : base.ribbonOut ? 'RibbonOut'
      : base.pausedFlag || base.stopped ? 'Paused' : printing ? 'Printing' : 'Ready';
    return { ...base, paused, blocked, state };
  };

  const stock = () => {
    const st = settings();
    const dpi = DPMM[Number(st.dpi)] ? Number(st.dpi) : 203;
    return { dpi, dpmm: DPMM[dpi]!, widthDots: Math.round(Number(st.widthIn) * dpi), heightDots: Math.round(Number(st.lengthIn) * dpi), headDots: Math.round(HEAD_IN * dpi) };
  };

  /* write the status tags and the model state from the conditions */
  const refresh = () => {
    const c = conditions();
    set('Status', STATUS_TEXT[c.state]);
    set('QueueLength', queue.length + (printing ? 1 : 0));
    if (sim.deviceView().state !== c.state && sim.model.states().includes(c.state)) {
      selfState = true;
      try { sim.setState(c.state, false); } catch { /* the user removed the state from the model */ } finally { selfState = false; }
    }
    return c;
  };

  const emit = (ev: string, data: unknown) => { for (const fn of listeners) { try { fn(ev, data); } catch { /* listener error */ } } };

  const pump = () => {
    const c = refresh();
    if (printing || !queue.length || c.blocked) { return; }
    const next = queue.shift()!;
    printing = next;
    refresh();
    const ms = Math.min(15000, Math.max(0, Number(settings().printMsPerLabel)) * next.quantity);
    const done = () => { timer = null; finish(); };
    timer = ms > 0 ? setTimeout(done, ms) : setTimeout(done, 0);
  };

  const finish = () => {
    const rec = printing;
    if (!rec) { return; }
    printing = null;
    rec.printedAt = new Date().toISOString();
    rec.status = 'printed';
    labels.push(rec);
    const keep = Math.max(1, Number(settings().keepLabels) || 50);
    if (labels.length > keep) { labels.splice(0, labels.length - keep); }
    set('LabelsPrinted', Number(val('LabelsPrinted', 0)) + rec.quantity);
    set('FormatsPrinted', Number(val('FormatsPrinted', 0)) + 1);
    set('LastLabelId', rec.id);
    set('LastLabelAt', rec.printedAt);
    set('LastClient', rec.client || '');
    set('LastWarnings', rec.warnings.length);
    set('LastQuantity', rec.quantity);
    if (sim.log.on) { sim.log.add({ dir: 'out', client: rec.clientId, summary: `printed label #${rec.id}${rec.quantity > 1 ? ' x' + rec.quantity : ''} (${rec.widthDots} x ${rec.heightDots} dots${rec.warnings.length ? ', ' + rec.warnings.length + ' warning' + (rec.warnings.length > 1 ? 's' : '') : ''})` }); }
    emit('printed', rec);
    pump();
  };

  /*
   * One complete ^XA…^XZ format from a client. Returns { accepted, id?, reason? }.
   * A format without any field (only settings such as ^MN, ^PR, ^JU) is applied, not printed.
   */
  const receive = (zpl: string, src: ReceiveSource = {}): ReceiveResult => {
    const sk = stock();
    const r = renderZpl(zpl, { widthDots: sk.widthDots, heightDots: sk.heightDots, dpmm: sk.dpmm });
    if (!r.items.length) {
      if (sim.log.on) { sim.log.add({ dir: 'in', client: src.clientId, summary: 'settings format (no fields): applied, nothing printed', detail: zpl }); }
      return { accepted: true, printed: false, reason: 'no fields' };
    }
    if (queue.length >= Math.max(1, Number(settings().maxQueue) || 100)) {
      if (sim.log.on) { sim.log.add({ dir: 'error', client: src.clientId, summary: `receive buffer full (${queue.length} formats): format discarded`, detail: zpl }); }
      emit('discarded', { reason: 'buffer full' });
      return { accepted: false, reason: 'buffer full' };
    }
    const warnings: LabelWarning[] = r.diagnostics.map(d => ({ source: 'renderer', message: d.message }));
    if (r.widthDots > sk.headDots) { warnings.push({ source: 'printer', message: `^PW ${r.widthDots} is wider than this ${sk.dpi} dpi printhead (${sk.headDots} dots): the format was probably designed for another resolution` }); }
    const data = r.items.filter((i): i is Exclude<RenderItem, { kind: 'box' }> => i.kind !== 'box').map(i => i.text);
    const rec: LabelRecord = {
      id: ++seq, receivedAt: new Date().toISOString(), printedAt: null, status: 'queued',
      client: src.client || '', remote: src.remote || '', clientId: src.clientId || null, source: src.source || 'tcp',
      quantity: quantityOf(zpl), zpl, svg: r.svg, widthDots: r.widthDots, heightDots: r.heightDots, dpi: sk.dpi, dpmm: sk.dpmm,
      fields: r.items.length, data, warnings
    };
    queue.push(rec);
    set('FormatsReceived', Number(val('FormatsReceived', 0)) + 1);
    if (sim.log.on) {
      const c = conditions();
      sim.log.add({ dir: 'in', client: src.clientId, summary: `format #${rec.id}${rec.quantity > 1 ? ' ^PQ' + rec.quantity : ''}, ${rec.fields} fields${c.blocked ? ` (held: ${STATUS_TEXT[c.state].toLowerCase()})` : ''}`, detail: zpl });
    }
    emit('received', rec);
    pump();
    return { accepted: true, printed: true, id: rec.id, held: conditions().blocked };
  };

  /* ~JA: cancel every format not yet printed */
  const cancelAll = (): number => { const n = queue.length; queue.length = 0; refresh(); return n; };

  const reset = ({ conditions: alsoConditions = false }: { conditions?: boolean } = {}): PrinterStatus => {
    if (timer) { clearTimeout(timer); } timer = null;
    queue.length = 0; printing = null; labels.length = 0; seq = 0;
    for (const [id, v] of [['LabelsPrinted', 0], ['FormatsPrinted', 0], ['FormatsReceived', 0], ['LastLabelId', 0], ['LastLabelAt', ''], ['LastClient', ''], ['LastWarnings', 0], ['LastQuantity', 0]] as Array<[string, unknown]>) { set(id, v); }
    if (alsoConditions) { for (const id of CONDITIONS) { set(id, false); } }
    refresh();
    emit('reset', {});
    return status();
  };

  /* what ~HS / ~HQES / the REST API report */
  const status = (): PrinterStatus => {
    const c = conditions(), sk = stock();
    return {
      state: c.state, status: STATUS_TEXT[c.state], ready: !c.blocked && !c.offline,
      paperOut: c.paperOut, ribbonOut: c.ribbonOut, headOpen: c.headOpen, paused: c.paused, pausedByOperator: c.pausedFlag || c.stopped, offline: c.offline, powered: c.powered,
      formatsQueued: queue.length + (printing ? 1 : 0), bufferFull: queue.length >= Math.max(1, Number(settings().maxQueue) || 100),
      labelsRemaining: printing ? printing.quantity : 0, labelLengthDots: sk.heightDots, thermalTransfer: settings().thermalTransfer !== false,
      dpi: sk.dpi, dpmm: sk.dpmm, labelsPrinted: Number(val('LabelsPrinted', 0)), formatsPrinted: Number(val('FormatsPrinted', 0)), formatsReceived: Number(val('FormatsReceived', 0)),
      lastLabelId: Number(val('LastLabelId', 0)) || null, lastLabelAt: (val('LastLabelAt', '') || null) as string | null, stored: labels.length
    };
  };

  /* a state chosen on the Device page sets the matching condition */
  const onState = (e: StateEvent) => {
    if (selfState) { return; }
    if (e.state === 'Ready') { for (const id of CONDITIONS) { set(id, false); } }
    else if (CONDITIONS.includes(e.state)) { set(e.state, true); }
    setImmediate(pump);
  };
  const onValues = (batch: ValueChange[]) => { if (batch.some(v => CONDITIONS.includes(v.id))) { setImmediate(pump); } };
  const onAny = () => setImmediate(pump);
  sim.on('state', onState);
  sim.on('values', onValues);
  sim.on('run', onAny);
  sim.on('link', onAny);
  sim.on('fault', onAny);
  sim.on('settings', onAny);
  const poll = setInterval(pump, 500);
  refresh();

  return {
    settings, conditions, status, receive, cancelAll, reset, pump,
    labels: () => labels.slice(),
    label: (id: number) => labels.find(l => l.id === id) || null,
    queued: () => queue.slice(),
    printing: (): LabelRecord | null => printing,
    on: (fn: PrinterListener) => { listeners.add(fn); return () => listeners.delete(fn); },
    close: () => {
      clearInterval(poll); if (timer) { clearTimeout(timer); }
      sim.off('state', onState); sim.off('values', onValues); sim.off('run', onAny); sim.off('link', onAny); sim.off('fault', onAny); sim.off('settings', onAny);
    }
  };
}
