/*
 * sics.ts: the MT-SICS command set (Standard Interface Command Set, as industrial weigh terminals and balances speak
 * it over RS-232 or TCP): ASCII, one command per line, CR LF. This file parses a line and answers it from the scale
 * model; src/server/index.ts runs it on the TCP port, one session per connection.
 *
 * Responses: <cmd> <status> [<weight, 10 characters right aligned> <unit>], e.g. "S S      12.34 kg".
 *   status  S stable · D dynamic · + overload (above capacity) · - underload · I not executable now (busy, no
 *           stable weight in time, powered off) · A command executed · B more lines follow (multi-line answers)
 *   errors  ES syntax error (unknown command, not uppercase) · ET transmission error (a line over 255 characters,
 *           or bytes outside printable ASCII) · EL logic error (the command is known but its parameters are not)
 *
 * Level 0   @ (reset, cancels SIR; answers I4) · I0 (commands) · I1 (level, versions) · I2 (type, capacity) ·
 *           I3 (software) · I4 (serial) · S (stable weight) · SI (weight now) · SIR (SI repeated until another command) ·
 *           Z (zero, when stable) · ZI (zero now)
 * Level 1   T (tare, when stable) · TI (tare now) · TA (tare value; TA <value> <unit> presets it) · TAC (clear tare) ·
 *           D "text" (display text) · DW (back to the weight) · DY (target and tolerances: DY <target> <unit>
 *           <tol+> <unit> <tol-> <unit>; DY alone reads them; % as the tolerance unit = % of target)
 * Level 2   M21 (units: M21 reads host 0 and display 1; M21 <0|1> reads and M21 <0|1> <unit code> sets one) · SU (stable weight in the display
 *           unit) · SIU (weight now in the display unit)
 *
 * S, SI, SIR, T, TI, TA, Z answer in the host unit (M21 0, default kg); SU and SIU in the display unit (M21 1, the
 * unit on the display and in the continuous output). S, T and Z wait up to stableTimeoutMs for a stable reading,
 * then answer I.
 */
import type { Scale } from './scale.ts';
import type { ScaleSettings } from './scale.ts';
import { formatTo, incrementIn, isUnit, UNITS } from './units.ts';
import type { Unit } from './units.ts';

export const MAX_LINE = 255;
export const COMMANDS: Array<[number, string]> = [
  [0, '@'], [0, 'I0'], [0, 'I1'], [0, 'I2'], [0, 'I3'], [0, 'I4'], [0, 'S'], [0, 'SI'], [0, 'SIR'], [0, 'Z'], [0, 'ZI'],
  [1, 'D'], [1, 'DW'], [1, 'DY'], [1, 'T'], [1, 'TA'], [1, 'TAC'], [1, 'TI'],
  [2, 'M21'], [2, 'SIU'], [2, 'SU']
];
const KNOWN = new Set(COMMANDS.map(c => c[1]));

export interface SicsIdent { serial: string; model: string; software: string; type: string }
export interface SicsContext {
  scale: Scale;
  ident(): SicsIdent;
  /* resolves true once the reading is stable (false after the timeout) */
  waitStable(ms: number): Promise<boolean>;
  /* change settings (unit, target, tolerances); throws on an invalid value */
  apply(patch: Partial<ScaleSettings>): void;
  stableTimeoutMs?: number;
}
export interface SicsReply { lines: string[]; repeat?: boolean; cmd: string }

export type Parsed = { ok: true; cmd: string; args: string[] } | { ok: false; error: 'ES' | 'ET' };

/* one received line (without its CR LF) -> command and arguments; "quoted text" is one argument */
export function parseSics(line: string): Parsed {
  if (line.length > MAX_LINE) { return { ok: false, error: 'ET' }; }
  if (/[^\x20-\x7e\t]/.test(line)) { return { ok: false, error: 'ET' }; }
  const s = line.trim();
  const args: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) { args.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : m[2]!); }
  const cmd = args.shift();
  if (!cmd || !KNOWN.has(cmd)) { return { ok: false, error: 'ES' }; }
  return { ok: true, cmd, args };
}

/* "S S      12.34 kg": the weight right aligned in 10 characters */
export function weightLine(cmd: string, status: string, value: string, unit: string): string {
  return `${cmd} ${status} ${value.padStart(10)} ${unit}`;
}

const q = (s: string) => `"${s.replace(/"/g, '\\"')}"`;

/* the weight a command answers with: + / - / I, or stable or dynamic with the value in a unit */
function weigh(ctx: SicsContext, unit: Unit) {
  const st = ctx.scale.status(), sc = ctx.scale;
  if (!st.powered) { return { code: 'I' as const }; }
  if (st.overload) { return { code: '+' as const }; }
  if (st.underload) { return { code: '-' as const }; }
  const v = sc.view(unit);
  const value = st.tareActive ? v.net : v.gross;
  return { code: (st.stable ? 'S' : 'D') as 'S' | 'D', text: formatTo(value, v.step), unit: v.label };
}

function weightReply(ctx: SicsContext, cmd: string, unit: Unit): string {
  const w = weigh(ctx, unit);
  return w.code === 'S' || w.code === 'D' ? weightLine(cmd, w.code, w.text!, w.unit!) : `${cmd} ${w.code}`;
}

/* a unit token from a command: g kg lb oz t, or the custom unit's name */
function unitOf(ctx: SicsContext, tok: string | undefined): Unit | null {
  if (!tok) { return null; }
  if (isUnit(tok) && tok !== 'custom') { return tok; }
  return tok === ctx.scale.settings().customName ? 'custom' : null;
}
const num = (s: string | undefined) => (s !== undefined && /^[-+]?(\d+\.?\d*|\.\d+)$/.test(s) ? Number(s) : NaN);

/* the M21 unit codes of the MT-SICS manual (g, kg, t, lb, oz, piece, custom unit 1) */
const UNIT_CODE: Record<Exclude<Unit, 'custom'>, number> = { g: 0, kg: 1, t: 2, lb: 7, oz: 8 };
const unitCode = (sc: Scale, u: Unit) => (u === 'custom' ? (sc.settings().customMode === 'pieces' ? 26 : 28) : UNIT_CODE[u]);

export async function sicsCommand(ctx: SicsContext, line: string): Promise<SicsReply> {
  const p = parseSics(line);
  if (!p.ok) { return { cmd: '', lines: [p.error] }; }
  const { cmd, args } = p;
  const sc = ctx.scale, s = sc.settings();
  const host = s.hostUnit, shown = s.unit;
  const timeout = ctx.stableTimeoutMs ?? 3000;
  const one = (l: string): SicsReply => ({ cmd, lines: [l] });
  const EL = one('EL');
  const id = ctx.ident();
  switch (cmd) {
    case '@': return one(`I4 A ${q(id.serial)}`);
    case 'I0': {
      if (args.length) { return EL; }
      return { cmd, lines: COMMANDS.map(([lv, c], i) => `I0 ${i === COMMANDS.length - 1 ? 'A' : 'B'} ${lv} ${q(c)}`) };
    }
    case 'I1': return args.length ? EL : one(`I1 A "012" "2.00" "2.00" "1.00" ""`);
    case 'I2': {
      if (args.length) { return EL; }
      const v = sc.view(host);
      return one(`I2 A ${q(`${id.type} ${formatTo(sc.fromKg(s.capacityKg, host), v.step)} ${v.label}`)}`);
    }
    case 'I3': return args.length ? EL : one(`I3 A ${q(id.software)}`);
    case 'I4': return args.length ? EL : one(`I4 A ${q(id.serial)}`);
    case 'S': case 'SU': {
      if (args.length) { return EL; }
      const rc = cmd === 'S' ? 'S' : 'SU';
      const st = sc.status();
      if (st.powered && !st.overload && !st.underload && !st.stable) {
        if (!(await ctx.waitStable(timeout))) { return one(`${rc} I`); }
      }
      return one(weightReply(ctx, rc, cmd === 'S' ? host : shown));
    }
    case 'SI': case 'SIR': return args.length ? EL : { cmd, lines: [weightReply(ctx, 'S', host)], repeat: cmd === 'SIR' };
    case 'SIU': return args.length ? EL : one(weightReply(ctx, 'SU', shown));
    case 'Z': case 'ZI': {
      if (args.length) { return EL; }
      if (cmd === 'Z' && sc.status().powered && !sc.stable && !(await ctx.waitStable(timeout))) { return one('Z I'); }
      const c = cmd === 'Z' ? sc.zero() : sc.zeroImmediate();
      return one(`${cmd} ${c}`);
    }
    case 'T': case 'TI': {
      if (args.length) { return EL; }
      if (cmd === 'T' && sc.status().powered && !sc.stable && !(await ctx.waitStable(timeout))) { return one('T I'); }
      const c = cmd === 'T' ? sc.tare() : sc.tareImmediate();
      if (c === 'S' || c === 'D') { const v = sc.view(host); return one(weightLine(cmd, c, formatTo(v.tare, v.step), v.label)); }
      return one(`${cmd} ${c}`);
    }
    case 'TA': {
      if (!args.length) { const v = sc.view(host); return one(weightLine('TA', 'A', formatTo(v.tare, v.step), v.label)); }
      const value = num(args[0]), u = unitOf(ctx, args[1]);
      if (args.length !== 2 || !Number.isFinite(value) || !u) { return EL; }
      const c = sc.presetTare(sc.toKg(value, u));
      if (c !== 'A') { return one(`TA ${c}`); }
      const v = sc.view(u);
      return one(weightLine('TA', 'A', formatTo(v.tare, v.step), v.label));
    }
    case 'TAC': return args.length ? EL : one(`TAC ${sc.clearTare()}`);
    case 'D': {
      if (args.length > 1) { return EL; }
      sc.setDisplay(args[0] ?? '');
      return one('D A');
    }
    case 'DW': if (args.length) { return EL; } sc.setDisplay(''); return one('DW A');
    case 'DY': {
      if (!args.length) {
        const v = sc.view(host), st = sc.status();
        const tu = st.tolMode === 'percent' ? '%' : v.label;
        const tv = (x: number) => (st.tolMode === 'percent' ? String(x) : formatTo(sc.fromKg(x, host), v.step));
        return one(`DY A ${formatTo(sc.fromKg(s.targetKg, host), v.step)} ${v.label} ${tv(s.tolPlus)} ${tu} ${tv(s.tolMinus)} ${tu}`);
      }
      if (args.length !== 6) { return EL; }
      const target = num(args[0]), tu = unitOf(ctx, args[1]), plus = num(args[2]), minus = num(args[4]);
      const pu = args[3] === '%' ? '%' : unitOf(ctx, args[3]), mu = args[5] === '%' ? '%' : unitOf(ctx, args[5]);
      if (![target, plus, minus].every(Number.isFinite) || !tu || !pu || !mu || (pu === '%') !== (mu === '%') || target < 0 || plus < 0 || minus < 0) { return EL; }
      const patch: Partial<ScaleSettings> = pu === '%'
        ? { targetKg: sc.toKg(target, tu), tolMode: 'percent', tolPlus: plus, tolMinus: minus }
        : { targetKg: sc.toKg(target, tu), tolMode: 'weight', tolPlus: sc.toKg(plus, pu as Unit), tolMinus: sc.toKg(minus, mu as Unit) };
      try { ctx.apply(patch); } catch { return EL; }
      return one('DY A');
    }
    case 'M21': {
      if (!args.length) { return { cmd, lines: [`M21 B 0 ${unitCode(sc, host)}`, `M21 A 1 ${unitCode(sc, shown)}`] }; }
      if (args.length > 2 || !['0', '1'].includes(args[0]!)) { return one('M21 L'); }
      if (args.length === 1) { return one(`M21 A ${args[0]} ${unitCode(sc, args[0] === '0' ? host : shown)}`); }
      const u = UNITS.find(x => String(unitCode(sc, x)) === args[1]);
      if (!u) { return one('M21 L'); }
      try { ctx.apply(args[0] === '0' ? { hostUnit: u } : { unit: u }); } catch { return one('M21 L'); }
      return one('M21 A');
    }
    default: return { cmd, lines: ['ES'] };
  }
}

/* the step of a unit, for callers that format their own weights */
export const stepOf = (sc: Scale, u: Unit) => incrementIn(u, sc.settings().incrementKg, sc.custom());
