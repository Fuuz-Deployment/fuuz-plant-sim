/*
 * roofing.ts: the roofing roll-former PLC (contracts/roll-former-hmi.md; Roll Former HMI-SPEC §1.2-§5 and §12.4,
 * B 4add42b98). One RoofingPlc per WorkUnit with plc.roofing (RF01).
 *
 * Fuuz decides WHETHER the line may run; the machine decides WHEN:
 *   - DownloadJob stores the job and publishes the PLC's own cut-list checksum (Job/Id, Job/Checksum) for Fuuz to compare;
 *   - PermissiveGrant {limitPieces} lets the start button work (limit 1 = the first-panel permissive, -1 = no limit);
 *   - the start button and the e-stop stay on the machine (control API: machine.roof.scenario);
 *   - holds are controlled (Holding -> Held, never an abort): bundle full, a Fuuz pause, the permissive limit reached,
 *     a revoke. A hold clears into Unholding -> Execute by itself once its cause is gone (no new start press);
 *   - the bundle counter resets only on BundleAck (Fuuz confirms first);
 *   - D6: when the Fuuz watchdog stops, the current cut line runs on, the permissive then drops, and no new job is accepted.
 * Autonomous mode (no Fuuz) runs as PackMode 3 Manual: no permissive, bundles strap and clear by themselves.
 */
import { iso } from './util.ts';
import { PACK_STATES, PAUSE_STATES } from './contracts/resolve.ts';
import type { Engine } from './engine.ts';
import type { Activity, CmdPayload, CmdResult, Hold, Machine, RoofCtx, WriteResult } from './machine.ts';
import type { Rng } from './rng.ts';
import type { Material, RoofingCfg } from './types.ts';

export interface CutListLine { sequence: number; lengthMm: number; quantity: number }
interface RoofJob {
  workOrderNumber: string; profileCode: string; lines: CutListLine[]; checksum: number; payloadChecksum: number | null;
  bundle: { pieces: number | null; maxKg: number | null }; coil: unknown; seq: number;
}
interface Pause { state: number; requested: boolean; reason: string | null; checkCode: unknown; atPieces: number | null; since: number | null }
interface Bundle { number: number; pieces: number; kg: number; lengthM: number; full: boolean; cutLineSeqs: number[] }
/* the control API's machine-side actions (POST /machines/:code/roof) */
export interface RoofAction { action?: unknown; value?: unknown }

/* ── the shared checksum (HMI-SPEC §2 group 1; the same function as C's _logic.mjs cutListChecksum) ──
 * FNV-1a 32-bit over the UTF-8 string "<workOrderNumber>|<profileCode>|" + lines by sequence as "seq:lengthMm:qty" joined
 * with ";". Integer millimetres, so no float formatting can differ. Test vectors: contracts/fixtures/rollFormer-checksum.json. */
export function cutListChecksum(workOrderNumber: unknown, profileCode: unknown, lines: readonly CutListLine[]): number {
  const body = [...lines].sort((a, b) => a.sequence - b.sequence).map(l => l.sequence + ':' + l.lengthMm + ':' + l.quantity).join(';');
  let h = 0x811c9dc5;
  for (const b of Buffer.from(String(workOrderNumber) + '|' + String(profileCode) + '|' + body, 'utf8')) { h ^= b; h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
}
export const hex8 = (n: number): string => '0x' + (n >>> 0).toString(16).padStart(8, '0');
/* a checksum as sent: a number, "0x1a2b3c4d" or a decimal string */
export function parseChecksum(v: unknown): number | null {
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 0xffffffff) { return v >>> 0; }
  if (typeof v === 'string') {
    const s = v.trim();
    if (/^0x[0-9a-f]{1,8}$/i.test(s)) { return parseInt(s.slice(2), 16) >>> 0; }
    if (/^\d{1,10}$/.test(s) && Number(s) <= 0xffffffff) { return Number(s) >>> 0; }
  }
  return null;
}

export const PACK = Object.fromEntries(PACK_STATES.map((s, i): [string, number] => [s, i]).filter(([s]) => s)) as Record<'Stopped' | 'Starting' | 'Idle' | 'Suspended' | 'Execute' | 'Stopping' | 'Aborting' | 'Aborted' | 'Holding' | 'Held' | 'Unholding' | 'Suspending' | 'Unsuspending' | 'Resetting' | 'Completing' | 'Complete' | 'Clearing', number>;
export const PACK_MODE = { Production: 1, Maintenance: 2, Manual: 3 };
export const PAUSE = Object.fromEntries(PAUSE_STATES.map((s, i) => [s, i])) as Record<'None' | 'Requested' | 'Holding' | 'Paused' | 'ResumeRequested', number>;
export const PRINTER: Record<string, number> = { Ready: 0, Printing: 1, OutOfLabels: 2, RibbonOut: 3, Fault: 4, Offline: 5 };
const BUNDLER = { Idle: 0, Strapping: 1, Done: 2, Fault: 3 };
const STRAP_MS = 20000, STRAP_DONE_MS = 5000, PRINT_MS = 2000;
const PAUSE_REASON: Record<string, string> = { QualityCheck: 'QC_PAUSE', Operator: 'OPERATOR', Smartcut: 'SMARTCUT' };
const isInt = (v: unknown): v is number => Number.isInteger(v);

export class RoofingPlc {
  m: Machine;
  e: Engine;
  cfg: RoofingCfg;
  ctx: RoofCtx;
  tag: Record<'ProfileCode' | 'RollSetId' | 'PanelSp' | 'PanelAct' | 'BundleNumber' | 'BundlePieces' | 'BundleFull' | 'BundleKg' | 'CoilId' | 'CoilColor' |
    'CoilCoating' | 'CoilGauge' | 'PrintedSeq' | 'Granted' | 'PermSeq' | 'Limit' | 'PauseReq' | 'PauseState' | 'JobId' | 'Checksum' | 'PackState' | 'PackMode' |
    'Heartbeat' | 'Watchdog', number>;
  rng: Rng;
  job: RoofJob | null;
  complete: boolean;
  done: { pieces: number; scrap: number; lengthM: number; weightKg: number };
  granted: boolean; permSeq: number; limit: number; firstGrantDone: boolean;
  started: boolean; startAt: number | null;
  autostart: boolean;
  estop: boolean; manualKey: boolean; maintenanceKey: boolean;
  pause: Pause;
  hold: { reason: string | null; since: number } | null;
  unholdSince: number | null;
  bundle: Bundle;
  bundler: { state: number; until: number | null };
  printedSeq: number; labels: number; printer: { override: number | null; printingUntil: number | null };
  rollSetOverride: string | undefined; coilTagOverride: string | undefined;
  panelAct: number; gauge: number;
  wallStart: number;
  watchdog: { value: number | null; lastChange: number | null };
  packState: number; packStateSince: number;
  auto: { next: number | null; qcEvery: number; nextQcAt: number | null; lines: Array<CutListLine & { sent: boolean }> | null; wd?: number };
  constructor(machine: Machine, cfg: RoofingCfg) {
    this.m = machine;
    this.e = machine.engine;
    this.cfg = cfg;
    this.ctx = machine.roofCtx;                       /* shared with every module context as `roof` */
    const tag = (n: string): number => this.e.tagIndex.get(machine.path + '/' + n) as number;
    this.tag = {
      ProfileCode: tag('Roof/ProfileCode'), RollSetId: tag('Tooling/RollSetId'), PanelSp: tag('Roof/PanelLengthSp'), PanelAct: tag('Roof/PanelLengthAct'),
      BundleNumber: tag('Bundle/Number'), BundlePieces: tag('Bundle/Pieces'), BundleFull: tag('Bundle/Full'), BundleKg: tag('Bundle/WeightKg'),
      CoilId: tag('Coil/Id'), CoilColor: tag('Coil/ColorCode'), CoilCoating: tag('Coil/Coating'), CoilGauge: tag('Coil/GaugeMm'),
      PrintedSeq: tag('Tag/PrintedSeq'), Granted: tag('Permissive/Granted'), PermSeq: tag('Permissive/Seq'), Limit: tag('Permissive/LimitRemaining'),
      PauseReq: tag('Pause/Requested'), PauseState: tag('Pause/State'), JobId: tag('Job/Id'), Checksum: tag('Job/Checksum'),
      PackState: tag('Status/PackState'), PackMode: tag('Status/PackMode'), Heartbeat: tag('PLC/Heartbeat'), Watchdog: tag('PLC/Cmd/MesWatchdog')
    };
    for (const [k, v] of Object.entries(this.tag)) { if (v === undefined) { throw new Error(machine.code + ': roofing tag missing: ' + k); } }
    this.rng = machine.rng.fork('roofing');
    this.job = null;                /* { workOrderNumber, profileCode, lines, checksum, payloadChecksum, bundle:{pieces,maxKg}, coil, seq } */
    this.complete = false;
    this.done = { pieces: 0, scrap: 0, lengthM: 0, weightKg: 0 };
    this.granted = false; this.permSeq = 0; this.limit = -1; this.firstGrantDone = false;
    this.started = false; this.startAt = null;
    this.autostart = !!this.e.autoMes;
    this.estop = false; this.manualKey = false; this.maintenanceKey = false;
    this.pause = { state: PAUSE.None, requested: false, reason: null, checkCode: null, atPieces: null, since: null };
    this.hold = null;               /* { reason, since } while a hold is engaged */
    this.unholdSince = null;
    this.bundle = { number: 1, pieces: 0, kg: 0, lengthM: 0, full: false, cutLineSeqs: [] };
    this.bundler = { state: BUNDLER.Idle, until: null };
    this.printedSeq = 0; this.labels = cfg.labels; this.printer = { override: null, printingUntil: null };
    this.rollSetOverride = undefined; this.coilTagOverride = undefined;
    this.panelAct = 0; this.gauge = 0;
    this.wallStart = this._wall();
    this.watchdog = { value: null, lastChange: null };
    this.packState = PACK.Stopped; this.packStateSince = machine.engine.now;
    this.auto = { next: null, qcEvery: 30, nextQcAt: null, lines: null };
    this._syncCtx();
  }

  _wall(): number { return this.e.wallNow ? this.e.wallNow() : this.e.now; }
  get mesDriven(): boolean { return this.m.mode === 'mesDriven'; }
  packMode(): number { if (this.maintenanceKey) { return PACK_MODE.Maintenance; } return !this.mesDriven || this.manualKey ? PACK_MODE.Manual : PACK_MODE.Production; }
  get production(): boolean { return this.packMode() === PACK_MODE.Production; }
  watchdogLost(): boolean {
    if (this.watchdog.lastChange === null) { return true; }
    return this._wall() - this.watchdog.lastChange > this.cfg.watchdogSec * 1000;
  }
  rollSetId(): string {
    if (this.rollSetOverride !== undefined) { return this.rollSetOverride; }
    const a = this.m.activity;
    if (a && a.type === 'timer' && a.state === 'Changeover' && this.m.pendingTooling) { return ''; }   /* sets being swapped: nothing to read */
    return this.m.tooling || '';
  }
  coilId(): string { return this.coilTagOverride !== undefined ? this.coilTagOverride : (this.m.uow?.id ?? ''); }
  printerStatus(t: number): number {
    if (this.printer.override !== null) { return this.printer.override; }
    if (this.labels <= 0) { return PRINTER['OutOfLabels']!; }
    return this.printer.printingUntil !== null && t < this.printer.printingUntil ? PRINTER['Printing']! : PRINTER['Ready']!;
  }
  bundleTarget(): number { return this.job?.bundle?.pieces || this.cfg.bundlePieces; }

  /* ───────── writes from Fuuz ───────── */
  writeWatchdog(value: unknown): { ok: boolean; error?: string } {
    const v = Number(value);
    if (!Number.isFinite(v)) { return { ok: false, error: 'watchdog must be a number' }; }
    if (v !== this.watchdog.value) { this.watchdog.value = v; this.watchdog.lastChange = this._wall(); }
    return { ok: true };
  }

  /* the roofing command types; returns null for a type this module does not own */
  command(type: string, p: CmdPayload, t: number, seq: number): CmdResult | null {
    switch (type) {
      case 'DownloadJob': return this._download(p, t, seq);
      case 'PermissiveGrant': return this._grant(p, t, seq);
      case 'PermissiveRevoke': return this._revoke(p, t, seq, (p?.['reason'] || 'REVOKED') as string);
      case 'PauseRequest': return this._pauseRequest(p, t);
      case 'PauseRelease': return this._pauseRelease(p, t);
      case 'BundleAck': return this._bundleAck(p, t);
      case 'TagPrintedAck': return this._tagPrinted(p, t);
      default: return null;
    }
  }
  nack(reasonCode: string, message: string): CmdResult { return { ok: false, reasonCode, message: reasonCode + ': ' + message }; }

  _download(p: CmdPayload, t: number, seq: number): CmdResult {
    if (!this.production) { return this.nack('NOT_IN_PRODUCTION_MODE', 'PackMode is ' + ['', 'Production', 'Maintenance', 'Manual'][this.packMode()]); }
    if (this.cfg.watchdogRequired && this.watchdogLost()) { return this.nack('WATCHDOG_LOST', 'no Fuuz watchdog for ' + this.cfg.watchdogSec + ' s: no new job until PLC/Cmd/MesWatchdog moves'); }
    const wo = typeof p.workOrderNumber === 'string' ? p.workOrderNumber.trim() : '';
    const profile = typeof p.profileCode === 'string' ? p.profileCode.trim() : '';
    if (!wo || !profile) { return this.nack('BAD_PAYLOAD', 'workOrderNumber and profileCode are required'); }
    const pl: unknown = p.lines;
    if (!Array.isArray(pl) || !pl.length) { return this.nack('BAD_PAYLOAD', 'lines must be a non-empty array'); }
    const given: Array<Partial<Record<keyof CutListLine, unknown>> | null> = pl;
    if (given.length > this.cfg.maxLines) { return this.nack('TOO_MANY_LINES', given.length + ' lines; the PLC holds ' + this.cfg.maxLines); }
    const seen = new Set<number>();
    for (const l of given) {
      if (!l || !isInt(l.sequence) || !isInt(l.lengthMm) || !isInt(l.quantity)) { return this.nack('BAD_PAYLOAD', 'every line needs integer sequence, lengthMm and quantity'); }
      if (l.quantity < 1) { return this.nack('BAD_PAYLOAD', 'line ' + l.sequence + ': quantity < 1'); }
      if (l.lengthMm < this.cfg.minPanelMm || l.lengthMm > this.cfg.maxPanelMm) { return this.nack('BAD_PAYLOAD', 'line ' + l.sequence + ': ' + l.lengthMm + ' mm outside ' + this.cfg.minPanelMm + '-' + this.cfg.maxPanelMm + ' mm'); }
      if (seen.has(l.sequence)) { return this.nack('BAD_PAYLOAD', 'duplicate sequence ' + l.sequence); }
      seen.add(l.sequence);
    }
    const pb = p.bundle as { pieces?: unknown; maxKg?: unknown } | null | undefined;
    const bp = pb?.pieces, bk = pb?.maxKg;
    if (bp !== undefined && bp !== null && !(isInt(bp) && bp >= 1)) { return this.nack('BAD_PAYLOAD', 'bundle.pieces must be an integer >= 1'); }
    if (bk !== undefined && bk !== null && !(typeof bk === 'number' && bk > 0)) { return this.nack('BAD_PAYLOAD', 'bundle.maxKg must be > 0'); }
    if (!this.m.products.some(x => x.code === profile)) { return this.nack('PROFILE_UNKNOWN', 'profile ' + profile + ' is not in the ' + this.m.code + ' profile library (' + this.m.products.map(x => x.code).join(', ') + ')'); }
    const cl = this.m.cutLine;
    const running = cl && !cl.finished && !cl.auto;
    if (this.job && !this.complete && (this.job.workOrderNumber !== wo || running)) {
      return this.nack('JOB_ACTIVE', 'job ' + this.job.workOrderNumber + (running ? ' is running cut line ' + cl.sequence : ' is loaded and not complete'));
    }
    /* every line was checked above: integer sequence, lengthMm and quantity */
    const lines = (given as CutListLine[]).map(l => ({ sequence: l.sequence, lengthMm: l.lengthMm, quantity: l.quantity })).sort((a, b) => a.sequence - b.sequence);
    const checksum = cutListChecksum(wo, profile, lines);
    const payloadChecksum = parseChecksum(p.checksum);
    const sameJob = this.job && this.job.workOrderNumber === wo;
    this.job = { workOrderNumber: wo, profileCode: profile, lines, checksum, payloadChecksum, bundle: { pieces: (bp ?? null) as number | null, maxKg: (bk ?? null) as number | null }, coil: p.coil || null, seq };
    this.complete = false;
    if (!sameJob) {
      this.done = { pieces: 0, scrap: 0, lengthM: 0, weightKg: 0 };
      this.bundle = { number: 1, pieces: 0, kg: 0, lengthM: 0, full: false, cutLineSeqs: [] };
      this.printedSeq = 0;                                   /* bundle numbers (and so Tag/PrintedSeq) are per job */
      this.firstGrantDone = false;
    }
    this._dropPermissive(t, 'DOWNLOAD');
    this.started = false; this.startAt = null;
    /* the PLC job context (as LoadJob): Status/JobId, product.* for the expressions, jobStart */
    if (!this.m.job || this.m.job.workOrderNumber !== wo) {
      this.m.job = { workOrderNumber: wo, productCode: profile, productionExecutionCode: p.productionExecutionCode ?? null };
      this.m._ctxSet('job', { workOrderNumber: wo, productCode: profile });
      this.m._setProductCtx();
      this.m._fire('jobStart', 1);
    }
    this.m._fact(t, 'JobLoaded', { workOrderNumber: wo, checksum, checksumHex: hex8(checksum), profileCode: profile });
    const match = payloadChecksum === null ? 'no checksum sent' : (payloadChecksum === checksum ? 'matches the sent checksum' : 'DIFFERS from the sent ' + hex8(payloadChecksum));
    return { ok: true, message: 'job ' + wo + ' stored: ' + lines.length + ' line(s), ' + lines.reduce((a, l) => a + l.quantity, 0) + ' panels; checksum ' + hex8(checksum) + ' (' + match + ')' };
  }

  _grant(p: CmdPayload, t: number, seq: number): CmdResult {
    if (!this.production) { return this.nack('NOT_IN_PRODUCTION_MODE', 'PackMode is not Production'); }
    if (this.estop || this.m.stateName === 'Fault') { return this.nack('FAULT_ACTIVE', this.estop ? 'e-stop is pressed' : 'the line is in Fault (' + (this.m.reason || '') + ')'); }
    const sum = parseChecksum(p.checksum);
    if (!this.job || this.complete || p.workOrderNumber !== this.job.workOrderNumber || sum !== this.job.checksum) {
      return this.nack('JOB_MISMATCH', 'the PLC holds ' + (this.job && !this.complete ? this.job.workOrderNumber + ' ' + hex8(this.job.checksum) : 'no job') + ', the grant names ' + String(p.workOrderNumber) + ' ' + (sum === null ? '(no checksum)' : hex8(sum)));
    }
    if (this.pause.state >= PAUSE.Requested && this.pause.state <= PAUSE.Paused) { return this.nack('PAUSE_ACTIVE', 'a pause is ' + PAUSE_STATES[this.pause.state] + ': release it first'); }
    if (this.bundle.full) { return this.nack('BUNDLE_FULL', 'bundle ' + this.bundle.number + ' is full: BundleAck first'); }
    const lim = p.limitPieces === undefined || p.limitPieces === null ? -1 : p.limitPieces;
    if (!(isInt(lim) && (lim === -1 || lim >= 1))) { return this.nack('BAD_PAYLOAD', 'limitPieces must be -1 (no limit) or an integer >= 1'); }
    this.granted = true; this.permSeq = seq; this.limit = lim; this.firstGrantDone = true;
    if (this.autostart && !this.started) { this.startAt = t + this.cfg.autostartMs; }
    this.m._fact(t, 'PermissiveChanged', { granted: true, seq, limitRemaining: lim });
    return { ok: true, message: 'permissive granted' + (lim === -1 ? ' (no limit)' : ' for ' + lim + ' panel(s)') };
  }

  _revoke(_p: CmdPayload, t: number, seq: number, reason: string): CmdResult {
    const was = this.granted;
    this.granted = false; this.permSeq = seq;
    if (!this._inRun()) { this.started = false; this.startAt = null; }
    if (was) { this.m._fact(t, 'PermissiveChanged', { granted: false, seq, limitRemaining: this.limit, reason }); }
    return { ok: true, message: was ? 'permissive revoked (' + reason + ')' : 'permissive already off' };
  }

  /* a permissive drop the PLC decides itself (download, e-stop, watchdog): Permissive/Seq is unchanged */
  _dropPermissive(t: number, reason: string): void {
    if (!this.granted) { return; }
    this.granted = false;
    this.m._fact(t, 'PermissiveChanged', { granted: false, seq: this.permSeq, limitRemaining: this.limit, reason });
  }

  _pauseRequest(p: CmdPayload, t: number): CmdResult {
    if (this.pause.state === PAUSE.Paused) { return { ok: true, message: 'ALREADY_STOPPED: held by pause ' + String(this.pause.checkCode || '') }; }
    if (this.pause.state !== PAUSE.None && this.pause.state !== PAUSE.ResumeRequested) { return { ok: true, message: 'pause already ' + PAUSE_STATES[this.pause.state] }; }
    if (!this.job || this.complete || !this.started) { return this.nack('NOT_RUNNING', 'the line is not running a job'); }
    const reason = PAUSE_REASON[p.reason as string] ? p.reason as string : 'QualityCheck';
    const at = isInt(p.atPieces) && p.atPieces > this.done.pieces ? p.atPieces : null;
    this.pause = { state: PAUSE.Requested, requested: true, reason, checkCode: p.checkCode ?? null, atPieces: at, since: t };
    this._pauseFact(t);
    /* not cutting (suspended, waiting for a cut line): nothing to finish, hold now */
    if (!this._inRun() && at === null) { this._pauseHolding(t); }
    return { ok: true, message: 'pause latched (' + reason + (at !== null ? ', at panel ' + at : ', at the next cut') + ')' };
  }

  _pauseRelease(p: CmdPayload, t: number): CmdResult {
    if (this.pause.state !== PAUSE.Paused && this.pause.state !== PAUSE.Holding) { return this.nack('NOT_PAUSED', 'pause state is ' + PAUSE_STATES[this.pause.state]); }
    this.pause.state = PAUSE.ResumeRequested; this.pause.requested = false; this.pause.since = t;
    this._pauseFact(t);
    return { ok: true, message: 'pause released' + (p.checkCode ? ' (check ' + String(p.checkCode) + ')' : '') };
  }

  _pauseHolding(t: number): void { this.pause.state = PAUSE.Holding; this.pause.since = t; this._pauseFact(t); }
  _pauseFact(t: number): void { this.m._fact(t, 'PauseStateChanged', { state: this.pause.state, stateName: PAUSE_STATES[this.pause.state], checkCode: this.pause.checkCode, reason: this.pause.reason }); }

  _bundleAck(p: CmdPayload, t: number): CmdResult {
    if (!this.bundle.full) { return this.nack('NOT_FULL', 'bundle ' + this.bundle.number + ' is not full (' + this.bundle.pieces + ' of ' + this.bundleTarget() + ')'); }
    if (p.bundleNumber !== this.bundle.number) { return this.nack('BUNDLE_MISMATCH', 'the full bundle is ' + this.bundle.number + ', the ack names ' + String(p.bundleNumber)); }
    this._clearBundle(t);
    return { ok: true, message: 'bundle ' + String(p.bundleNumber) + (p.bundleCode ? ' (' + String(p.bundleCode) + ')' : '') + ' released; counter reset' };
  }

  _clearBundle(t: number): void {
    this.bundle = { number: this.bundle.number + 1, pieces: 0, kg: 0, lengthM: 0, full: false, cutLineSeqs: [] };
    this.bundler = { state: BUNDLER.Strapping, until: t + STRAP_MS };
    this.m._fire('bundle', 1);
  }

  _tagPrinted(p: CmdPayload, t: number): CmdResult {
    const n = p.bundleNumber;
    const ok = isInt(n) && (n === this.bundle.number - 1 || (n === this.bundle.number && this.bundle.full));
    if (!ok) { return this.nack('BUNDLE_MISMATCH', 'no full or just-released bundle ' + String(n) + ' (open bundle ' + this.bundle.number + (this.bundle.full ? ', full' : '') + ')'); }
    this.printedSeq = Math.max(this.printedSeq, n);
    if (this.labels > 0) { this.labels--; }
    this.printer.printingUntil = t + PRINT_MS;
    this.m._fact(t, 'TagPrinted', { bundleNumber: n, bundleCode: p.bundleCode ?? null });
    return { ok: true, message: 'tag for bundle ' + n + ' confirmed' };
  }

  /* ───────── existing commands touching the roofing state ───────── */
  /* LoadCutLine on a downloaded job: the line must be one the PLC holds (same length and quantity) */
  checkCutLine(p: CmdPayload): CmdResult | null {
    if (!this.job || this.complete || this.job.workOrderNumber !== String(p.workOrderNumber)) { return null; }
    const l = this.job.lines.find(x => x.sequence === Number(p.sequence));
    const mm = Math.round(Number(p.lengthM) * 1000);
    if (!l) { return this.nack('CUTLINE_MISMATCH', 'cut line ' + String(p.sequence) + ' is not in the downloaded job'); }
    if (Math.abs(l.lengthMm - mm) > 1 || l.quantity !== Math.round(Number(p.quantity))) { return this.nack('CUTLINE_MISMATCH', 'cut line ' + String(p.sequence) + ' is ' + mm + ' mm x ' + String(p.quantity) + '; the downloaded job has ' + l.lengthMm + ' mm x ' + l.quantity + ': download again'); }
    return null;
  }
  onJobComplete(t: number): void {
    this.complete = true;
    this._dropPermissive(t, 'JOB_COMPLETE');
    this.started = false; this.startAt = null;
    this.pause = { state: PAUSE.None, requested: false, reason: null, checkCode: null, atPieces: null, since: null };
  }
  onCoilMount(t: number): void {
    const u = this.m.uow;
    this.m._fact(t, 'CoilRead', { coilId: this.coilId(), colorCode: u?.attrs.colourCode ?? '', coating: u?.attrs.coatingClass ?? '', gaugeMm: u?.attrs.thicknessMm ?? null });
  }

  /* ───────── production hooks (machine.ts) ───────── */
  _inRun(): boolean { const a = this.m.activity; return !!a && (a.type === 'run' || a.type === 'thread'); }

  /* gate before the line threads / runs a cut line (MES-driven); null = may run */
  runGate(t: number): Activity | null {
    if (!this.mesDriven) { return null; }
    if (this.estop) { return { type: 'wait', state: 'Fault', reason: 'ESTOP' }; }
    if (this.packMode() === PACK_MODE.Maintenance) { return { type: 'wait', state: 'Idle', reason: 'MAINTENANCE_MODE' }; }
    if (this.packMode() === PACK_MODE.Production) {
      if (!this.granted) { return { type: 'wait', state: 'Idle', reason: 'NO_PERMISSIVE' }; }
      if (this.limit === 0) { return { type: 'wait', state: 'Idle', reason: 'FIRST_ARTICLE' }; }
      if (this.pause.state >= PAUSE.Holding && this.pause.state <= PAUSE.Paused) { return { type: 'wait', state: 'Idle', reason: PAUSE_REASON[this.pause.reason as string] || 'QC_PAUSE' }; }
    }
    if (this.bundle.full) { return { type: 'wait', state: 'Blocked', reason: 'BUNDLE_FULL' }; }
    if (!this.started) {
      if (this.autostart && this.startAt === null) { this.startAt = t + this.cfg.autostartMs; }
      if (this.startAt !== null && t >= this.startAt) { this.started = true; this.startAt = null; return null; }
      return { type: 'wait', state: 'Idle', reason: 'WAIT_START' };
    }
    return null;
  }

  /* a hold over a running line (controlled stop at the panel boundary); null = no hold */
  holdFor(t: number): Hold | null {
    if (this.estop) { return { state: 'Fault', reason: 'ESTOP' }; }
    if (!this._inRun() && !this.hold) { return null; }
    let h: Hold | null = null;
    if (this.bundle.full && (this.mesDriven || this.packMode() === PACK_MODE.Manual && this.manualKey)) { h = { state: 'Blocked', reason: 'BUNDLE_FULL' }; }
    else if (this.mesDriven && this.production) {
      if (this.pause.state === PAUSE.Holding || this.pause.state === PAUSE.Paused) { h = { state: 'Idle', reason: PAUSE_REASON[this.pause.reason as string] || 'QC_PAUSE' }; }
      else if (this.limit === 0) { h = { state: 'Idle', reason: 'FIRST_ARTICLE' }; }
      else if (!this.granted) { h = { state: 'Idle', reason: 'PERMISSIVE_REVOKED' }; }
    }
    if (this.mesDriven && !this.started) { h = h || { state: 'Idle', reason: 'OPERATOR_STOP' }; }
    if (h && !this.hold) { this.hold = { reason: h.reason, since: t }; this.unholdSince = null; }
    else if (!h && this.hold) { this.hold = null; this.unholdSince = t; }
    else if (h) { this.hold!.reason = h.reason; }
    return h;
  }

  /* every good / scrap panel cut (from _produce): bundle, limit, pause trigger, job counters */
  onPieces(good: number, bad: number, t: number, lengthM: number | null): void {
    const u = this.m.uow;
    const kgEach = lengthM && u?.kgPerM ? lengthM * u.kgPerM : 0;
    const mmSp = Math.round((lengthM || 0) * 1000);
    const shear = this.m.signalByScopeName.get((this.m.key + '-SHEAR') + '|CutLength');
    this.panelAct = shear && typeof shear.out === 'number' && shear.out > 0 ? shear.out : mmSp;
    this.done.pieces += good; this.done.scrap += bad; this.done.lengthM += good * (lengthM || 0); this.done.weightKg += good * kgEach;
    if (good > 0) {
      const b = this.bundle;
      b.pieces += good; b.kg += good * kgEach; b.lengthM += good * (lengthM || 0);
      const seq = this.m.cutLine?.sequence;
      if (seq !== undefined && seq !== null && !b.cutLineSeqs.includes(seq)) { b.cutLineSeqs.push(seq); }
      const maxKg = this.job?.bundle?.maxKg;
      if (!b.full && (b.pieces >= this.bundleTarget() || (maxKg && b.kg + kgEach > maxKg))) {
        b.full = true;
        this.m._fact(t, 'BundleFull', { bundleNumber: b.number, pieces: b.pieces, lengthM: r3(b.lengthM), weightKg: r1(b.kg), workOrderNumber: this.job?.workOrderNumber ?? null, cutLineSeqs: [...b.cutLineSeqs] });
        if (!this.mesDriven) { this._clearBundle(t); }           /* autonomous: the line straps and clears by itself */
      }
      if (this.mesDriven && this.limit > 0) {
        this.limit = Math.max(0, this.limit - good);
        if (this.limit === 0) { this.m._fact(t, 'PermissiveChanged', { granted: this.granted, seq: this.permSeq, limitRemaining: 0, reason: 'LIMIT_REACHED' }); }
      }
    }
    if (this.pause.state === PAUSE.Requested && (this.pause.atPieces === null || this.done.pieces >= this.pause.atPieces)) { this._pauseHolding(t); }
  }

  onCutLineDone(t: number): void {
    /* D6: with Fuuz gone the current cut line was allowed to finish; now the permissive drops */
    if (this.granted && this.mesDriven && this.cfg.watchdogRequired && this.watchdogLost()) { this._dropPermissive(t, 'WATCHDOG'); }
  }

  /* every engine step */
  tick(t: number): void {
    /* timers: bundler, printer */
    if (this.bundler.until !== null && t >= this.bundler.until) {
      if (this.bundler.state === BUNDLER.Strapping) { this.bundler = { state: BUNDLER.Done, until: t + STRAP_DONE_MS }; }
      else { this.bundler = { state: BUNDLER.Idle, until: null }; }
    }
    if (this.printer.printingUntil !== null && t >= this.printer.printingUntil) { this.printer.printingUntil = null; }
    /* pause: Holding → Paused together with PackState Holding → Held (the same hold clock), or at once when nothing ran */
    /* (pause.since null counts as 0, as before) */
    const held = this.hold ? t - this.hold.since >= this.cfg.holdDecelMs : t - (this.pause.since as number) >= this.cfg.holdDecelMs;
    if (this.pause.state === PAUSE.Holding && held && !PRODUCING.has(this.m.stateName)) {
      this.pause.state = PAUSE.Paused; this.pause.since = t; this._pauseFact(t);
    }
    /* released while nothing is left to resume (the cut line ended at the pause panel): the pause is simply over */
    if (this.pause.state === PAUSE.ResumeRequested && !this.hold && !this._inRun()) { this.pause.state = PAUSE.None; this.pause.since = t; this._pauseFact(t); }
    /* D6 on a Held line: the permissive drops once Fuuz is gone and the line is stopped */
    if (this.granted && this.mesDriven && this.cfg.watchdogRequired && this.hold && this.watchdogLost()) { this._dropPermissive(t, 'WATCHDOG'); }
    /* PackState */
    const ps = this._packState(t);
    if (ps !== this.packState) {
      if (ps === PACK.Execute && this.pause.state === PAUSE.ResumeRequested) { this.pause.state = PAUSE.None; this.pause.since = t; this._pauseFact(t); }
      this.packState = ps; this.packStateSince = t;
    }
    this._syncCtx(t);
  }

  _packState(t: number): number {
    const m = this.m;
    const st = m.stateName;
    if (this.estop || st === 'Fault') { return PACK.Aborted; }
    if (this.packMode() === PACK_MODE.Maintenance || st === 'Changeover' || st === 'Maintenance' || st === 'PlannedDown') { return PACK.Stopped; }
    if (this.hold) { return t - this.hold.since < this.cfg.holdDecelMs ? PACK.Holding : PACK.Held; }
    if (st === 'Running' || st === 'Slow') { return this.unholdSince !== null && t - this.unholdSince < this.cfg.unholdMs ? PACK.Unholding : PACK.Execute; }
    if (st === 'Starting') { return PACK.Starting; }
    if ((st === 'Starved' || st === 'Blocked') && (this.started || !this.mesDriven)) { return PACK.Suspended; }
    if (this.complete) { return PACK.Complete; }
    if (this.job || !this.mesDriven && m.uow) { return PACK.Idle; }
    return PACK.Stopped;
  }

  _syncCtx(t: number = this.e.now): void {
    const c = this.ctx;
    c.bundlePieces = this.bundle.pieces; c.bundleFull = this.bundle.full ? 1 : 0; c.bundleKg = r1(this.bundle.kg);
    c.bundlerState = this.bundler.state; c.printerStatus = this.printerStatus(t); c.labelsRemaining = this.labels; c.printedSeq = this.printedSeq;
  }

  /* the standard roofing tags (one sample, from machine.publishStd) */
  publish(t: number): void {
    const e = this.e, g = this.tag, u = this.m.uow;
    if (u) { this.gauge = Math.round(((u.attrs.thicknessMm ?? 0) + this.rng.normal() * this.cfg.gaugeSigmaMm) * 10000) / 10000; }
    else { this.gauge = 0; }
    e.setStd(g.ProfileCode, this.job && !this.complete ? this.job.profileCode : (this.m.product?.code ?? ''), t);
    e.setStd(g.RollSetId, this.rollSetId(), t);
    e.setStd(g.PanelSp, Math.round((this.m.ctx.cutLength || 0) * 1000), t);
    e.setStd(g.PanelAct, Math.round(this.panelAct * 10) / 10, t);
    e.setStd(g.BundleNumber, this.bundle.number, t);
    e.setStd(g.BundlePieces, this.bundle.pieces, t);
    e.setStd(g.BundleFull, this.bundle.full, t);
    e.setStd(g.BundleKg, r1(this.bundle.kg), t);
    e.setStd(g.CoilId, this.coilId(), t);
    e.setStd(g.CoilColor, u?.attrs.colourCode ?? '', t);
    e.setStd(g.CoilCoating, u?.attrs.coatingClass ?? '', t);
    e.setStd(g.CoilGauge, this.gauge, t);
    e.setStd(g.PrintedSeq, this.printedSeq, t);
    e.setStd(g.Granted, this.granted, t);
    e.setStd(g.PermSeq, this.permSeq, t);
    e.setStd(g.Limit, this.limit, t);
    e.setStd(g.PauseReq, this.pause.requested, t);
    e.setStd(g.PauseState, this.pause.state, t);
    e.setStd(g.JobId, this.job && !this.complete ? this.job.workOrderNumber : '', t);
    e.setStd(g.Checksum, this.job && !this.complete ? this.job.checksum : 0, t);
    e.setStd(g.PackState, this.packState, t);
    e.setStd(g.PackMode, this.packMode(), t);
    e.setStd(g.Heartbeat, Math.floor((this._wall() - this.wallStart) / 1000) >>> 0, t);
    e.setStd(g.Watchdog, this.watchdog.value ?? 0, t);
  }

  /* ───────── the machine side (control API): start / stop buttons, e-stop, key switches, scenarios ───────── */
  scenario(body: RoofAction = {}, t: number): CmdResult {
    const a = String(body.action || '');
    const v = body.value;
    switch (a) {
      case 'start': {
        if (this.estop) { return { ok: false, message: 'e-stop is pressed: reset first' }; }
        if (this.mesDriven && this.production && !this.granted) { return { ok: false, message: 'no permissive: the start button does nothing' }; }
        this.started = true; this.startAt = null;
        return { ok: true, message: 'start pressed' };
      }
      case 'stop': this.started = false; this.startAt = null; return { ok: true, message: 'stop pressed: controlled stop' };
      case 'estop': {
        const on = v === undefined ? true : !!v;
        this.estop = on;
        if (on) { this.started = false; this.startAt = null; this._dropPermissive(t, 'ESTOP'); }
        return { ok: true, message: on ? 'e-stop pressed' : 'e-stop released (reset to clear Aborted)' };
      }
      case 'reset': if (this.estop) { return { ok: false, message: 'release the e-stop first' }; } return { ok: true, message: 'reset' };
      case 'rollset': {
        if (v === null || v === '') { this.rollSetOverride = ''; return { ok: true, message: 'roll-set tag unreadable (Tooling/RollSetId empty)' }; }
        if (typeof v !== 'string') { return { ok: false, message: 'value must be a roll-set id, or "" for unreadable' }; }
        this.rollSetOverride = undefined;
        this.m.tooling = v;
        this.m._fact(t, 'ToolingChanged', { toolingCode: v });
        this.m._toolChange(t);
        return { ok: true, message: 'roll set ' + v + ' installed' };
      }
      case 'coilTag': this.coilTagOverride = v === null || v === undefined ? undefined : String(v); return { ok: true, message: this.coilTagOverride === undefined ? 'coil tag reads the mounted coil' : 'coil tag reads ' + this.coilTagOverride };
      case 'printer': {
        if (v === null || v === 'Ready') { this.printer.override = null; if (this.labels <= 0) { this.labels = this.cfg.labels; } return { ok: true, message: 'printer ready (' + this.labels + ' labels)' }; }
        if (!((v as string) in PRINTER)) { return { ok: false, message: 'status must be one of ' + Object.keys(PRINTER).join(', ') }; }
        this.printer.override = PRINTER[v as string]!;
        return { ok: true, message: 'printer ' + String(v) };
      }
      case 'manual': this.manualKey = !!v; if (this.manualKey) { this._dropPermissive(t, 'MANUAL_MODE'); } return { ok: true, message: 'key switch ' + (this.manualKey ? 'Manual' : 'Production') };
      case 'maintenance': this.maintenanceKey = !!v; if (this.maintenanceKey) { this._dropPermissive(t, 'MAINTENANCE_MODE'); this.started = false; } return { ok: true, message: 'key switch ' + (this.maintenanceKey ? 'Maintenance' : 'Production') };
      case 'autostart': this.autostart = !!v; if (!v) { this.startAt = null; } return { ok: true, message: 'autostart ' + (this.autostart ? 'on' : 'off') };
      case 'bundleReset': {
        if (!this.bundle.full) { return { ok: false, message: 'bundle is not full' }; }
        this._clearBundle(t);
        return { ok: true, message: 'bundle counter reset on the machine panel (no Fuuz ack)' };
      }
      default: return { ok: false, message: 'unknown action ' + JSON.stringify(a) + ' (start, stop, estop, reset, rollset, coilTag, printer, manual, maintenance, autostart, bundleReset)' };
    }
  }

  summary() {
    return {
      packState: PACK_STATES[this.packState], packMode: ['', 'Production', 'Maintenance', 'Manual'][this.packMode()],
      job: this.job ? { workOrderNumber: this.job.workOrderNumber, profileCode: this.job.profileCode, checksum: hex8(this.job.checksum), lines: this.job.lines.length, complete: this.complete } : null,
      done: { ...this.done, lengthM: r3(this.done.lengthM), weightKg: r1(this.done.weightKg) },
      permissive: { granted: this.granted, seq: this.permSeq, limitRemaining: this.limit }, started: this.started, autostart: this.autostart,
      pause: { state: PAUSE_STATES[this.pause.state], checkCode: this.pause.checkCode },
      bundle: { number: this.bundle.number, pieces: this.bundle.pieces, target: this.bundleTarget(), full: this.bundle.full, weightKg: r1(this.bundle.kg) },
      rollSetId: this.rollSetId(), coilId: this.coilId(), printedSeq: this.printedSeq, labels: this.labels,
      estop: this.estop, hold: this.hold ? this.hold.reason : null,
      watchdog: { value: this.watchdog.value, lost: this.watchdogLost(), lastChange: this.watchdog.lastChange === null ? null : iso(this.watchdog.lastChange) }
    };
  }

  /* ───────── autoMes: a headless Fuuz stand-in (backfill, unattended demos) ───────── */
  autoMes(t: number): WriteResult | undefined {
    const a = this.auto;
    if (a.wd === undefined || t - a.wd >= 5000) { a.wd = t; this.writeWatchdog(Math.floor(t / 5000)); }
    if (a.next === null) { a.next = t + this.m.rMes.range({ min: 0.2, max: 0.6 }) * 60000; return; }
    if (t < a.next) { return; }
    a.next = null;
    const send = (type: string, payload: object): WriteResult => {
      const seq = this.m.cmdLastSeq + 1;
      return this.m.writeRequest({ seq, code: 'AUTO-' + this.m.code + '-' + seq, type, payload }, t, 'autoMes');
    };
    const j = this.job && !this.complete ? this.job : null;
    /* interrupts first: the bundle (tag, then release), the permissive limit (first article passed), a pause (check passed) */
    if (this.bundle.full) { return this.printedSeq < this.bundle.number ? send('TagPrintedAck', { bundleNumber: this.bundle.number, bundleCode: 'B-' + (j?.workOrderNumber ?? 'X') + '-' + this.bundle.number }) : send('BundleAck', { bundleNumber: this.bundle.number, bundleCode: 'B-' + (j?.workOrderNumber ?? 'X') + '-' + this.bundle.number, pieces: this.bundle.pieces }); }
    if (this.pause.state === PAUSE.Paused) { return send('PauseRelease', { checkCode: this.pause.checkCode }); }
    if (j && this.limit === 0) { return send('PermissiveGrant', { workOrderNumber: j.workOrderNumber, checksum: j.checksum, limitPieces: -1 }); }
    if (j && this.granted && this.pause.state === PAUSE.None && a.nextQcAt !== null && this.done.pieces >= a.nextQcAt && this._inRun()) {
      a.nextQcAt += a.qcEvery;
      return send('PauseRequest', { reason: 'QualityCheck', checkCode: 'QC-' + j.workOrderNumber + '-' + this.done.pieces });
    }
    if (this.pause.state === PAUSE.ResumeRequested && !this.granted && j) { return send('PermissiveGrant', { workOrderNumber: j.workOrderNumber, checksum: j.checksum, limitPieces: -1 }); }
    if (this._inRun() || this.pause.state !== PAUSE.None) { return; }
    /* idle: the job flow */
    if (!j) {
      if (this.m.cutLine && !this.m.cutLine.finished) { return; }
      const prod = this.m.products.length ? this.m.rMes.pick(this.m.products) : null;
      if (!prod) { return; }
      const n = this.m.rMes.int(1, 3);
      const lines: CutListLine[] = [];
      for (let k = 1; k <= n; k++) { lines.push({ sequence: k, lengthMm: Math.round(this.m.rMes.range(this.m.proc.pieceLengthM || { min: 2.4, max: 9 }) * 1000), quantity: this.m.rMes.intRange(this.m.proc.piecesPerCutLine || { min: 8, max: 40 }, 40) }); }
      const wo = 'SIM-WO-' + this.m.code + '-' + Math.floor(t / 60000);
      a.lines = lines.map(l => ({ ...l, sent: false }));
      a.nextQcAt = a.qcEvery;
      return send('DownloadJob', { workOrderNumber: wo, profileCode: prod.code, checksum: hex8(cutListChecksum(wo, prod.code, lines)), lines, bundle: { pieces: this.cfg.bundlePieces } });
    }
    const prod = this.m.products.find(x => x.code === j.profileCode);
    if (!this.m.uow) {
      if (prod?.toolingCode && this.rollSetId() !== prod.toolingCode) { return send('SelectTooling', { toolingCode: prod.toolingCode }); }
      const codes = prod?.materialCodes;
      const pool = codes && codes.length ? this.m.materials.filter(x => codes.includes(x.code)) : this.m.materials;
      const mat: Material = pool.length ? this.m.rMes.weighted(pool) : { code: 'MAT', attributes: {} };
      return send('CoilOn', { lotNumber: this.e.newUowId(t, this.m), materialCode: mat.code, weightKg: Math.round(this.m.rMes.range(this.m.proc.uowWeightKg || { min: 2600, max: 5600 })), thicknessMm: mat.attributes.thicknessMm ?? 0.5, widthMm: mat.attributes.widthMm ?? 1000, colorCode: mat.attributes.colourCode, coating: mat.attributes.coatingClass, grade: mat.attributes.grade });
    }
    if (!this.granted && this.limit !== 0) { return send('PermissiveGrant', { workOrderNumber: j.workOrderNumber, checksum: j.checksum, limitPieces: this.firstGrantDone ? -1 : 1 }); }
    const cl = this.m.cutLine;
    if (cl && !cl.finished && !cl.auto) { return; }
    const lines = a.lines || j.lines.map(l => ({ ...l, sent: false }));
    a.lines = lines;
    const next = lines.find(l => !l.sent);
    if (next) { next.sent = true; return send('LoadCutLine', { workOrderNumber: j.workOrderNumber, sequence: next.sequence, lengthM: next.lengthMm / 1000, quantity: next.quantity }); }
    a.lines = null;
    return send('CompleteJob', { workOrderNumber: j.workOrderNumber });
  }
}

const PRODUCING = new Set(['Running', 'Slow', 'Starting']);
const r1 = (x: number): number => Math.round(x * 10) / 10;
const r3 = (x: number): number => Math.round(x * 1000) / 1000;
export const ROOF_PACK_STATES = PACK_STATES;
