/*
 * scale.ts: the weigh scale itself, with no network: the load on the platform, the reading and its motion, zero,
 * tare, overload and underload, the target / tolerance check with its "in tolerance, produce" latch, and the fill
 * sequence (container, tare, fast feed, fine feed, spill, settle, hold, unload). The protocol servers (sics.ts,
 * continuous.ts, shared-data.ts) and the REST routes read and drive it; nothing here knows about sockets.
 *
 * Time is passed in (step(nowMs)), so the tests drive it exactly; the app calls step() every 50 ms.
 *
 * The reading. The load is a number of kg on the platform. A step change of the load starts a damped swing of the
 * reading around the new load (the platform and load cell settling): amplitude = the change, decaying so that it is
 * under a quarter increment after settleTimeS. During a feed the load ramps at the feed rate with a little
 * turbulence. A small noise (noiseD increments) rides on top. gross = reading - zero offset; net = gross - tare.
 *
 * Motion (stable / dynamic). Like a terminal's motion detection: the reading is stable when every sample of the
 * last motionPeriodS seconds is within motionBandD increments of the current one; otherwise it is dynamic.
 *
 * Zero and tare. Zero (pushbutton, Z, ZI) captures the current reading as the zero offset, only within
 * ±zeroRangePct % of capacity of the calibrated zero ('+' / '-' outside) and only while stable for Z (ZI does it
 * at once). Tare (T, TI) takes the gross as tare: it must be > 0 and within capacity; TA presets one, TAC clears it.
 * After a power cycle the zero is "not captured" until the first stable reading within range (powerUpZero).
 *
 * Over and under. Overload: gross > capacity + overloadD increments. Underload: gross < -underloadD increments.
 * Neither shows a weight (the protocols answer + / -).
 *
 * Target and produce. A target (net), a fine-feed setpoint (switch from fast to fine feed that far before the
 * target), a spill (stop feeding that far before the target: the material in the air lands after the cut-off) and a
 * +/- tolerance (kg, or % of the target). In tolerance = stable, in range, target > 0 and
 * target - tol- <= net <= target + tol+. The first time a fill is in tolerance the scale latches "produce": one
 * produce event, the fill count + 1. It is armed again (and the latch cleared) by an unload (net below 10 % of the
 * target), a tare, a zero, a tare clear or a latch reset. latchMode false: the latch output follows in tolerance
 * (still one event per fill).
 */
import { DEFAULT_CUSTOM, formatTo, fromKg, incrementIn, roundTo, toKg, unitLabel } from './units.ts';
import type { CustomUnit, Unit } from './units.ts';

export interface ScaleSettings {
  capacityKg: number; incrementKg: number; unit: Unit; hostUnit: Unit;
  customName: string; customMode: 'pieces' | 'factor'; customPieceWeightKg: number; customFactor: number;
  targetKg: number; spillKg: number; fineFeedKg: number; tolPlus: number; tolMinus: number; tolMode: 'weight' | 'percent';
  latchMode: boolean;
  motionBandD: number; motionPeriodS: number; settleTimeS: number;
  zeroRangePct: number; powerUpZero: boolean; overloadD: number; underloadD: number; noiseD: number;
  fastRateKgS: number; fineRateKgS: number; containerKg: number; holdS: number; spillVariation: number;
  continuousHz: number; continuousChecksum: boolean; expandX10: boolean; sirHz: number;
  sharedUser: string; sharedPass: string;
}

export const SETTINGS_DEFAULTS: ScaleSettings = {
  capacityKg: 60, incrementKg: 0.01, unit: 'kg', hostUnit: 'kg',
  customName: 'pcs', customMode: 'pieces', customPieceWeightKg: 0.05, customFactor: 1,
  targetKg: 25, spillKg: 0.2, fineFeedKg: 2, tolPlus: 0.05, tolMinus: 0.05, tolMode: 'weight',
  latchMode: true,
  motionBandD: 1, motionPeriodS: 0.3, settleTimeS: 1.2,
  zeroRangePct: 2, powerUpZero: true, overloadD: 9, underloadD: 20, noiseD: 0.1,
  fastRateKgS: 2.5, fineRateKgS: 0.25, containerKg: 1.2, holdS: 3, spillVariation: 0.15,
  continuousHz: 10, continuousChecksum: true, expandX10: false, sirHz: 10,
  sharedUser: '', sharedPass: ''
};

export const STEP_MS = 50;
const OMEGA = 2 * Math.PI * 2.2;          /* the platform's swing, rad/s */
const KEEP_EVENTS = 200;

export type Code = 'A' | 'S' | 'D' | 'I' | '+' | '-';
export interface ScaleEvent { seq: number; at: string; ms: number; type: string; text: string; netKg: number | null; fill: number | null }
export interface FillOptions { targetKg?: number; container?: boolean; autoTare?: boolean; cycles?: number; holdS?: number; fastRateKgS?: number; fineRateKgS?: number }
export type FillPhase = 'idle' | 'container' | 'fast' | 'fine' | 'spill' | 'settle' | 'hold' | 'unload';

interface Swing { t0: number; amp: number; tau: number }

export type Scale = ReturnType<typeof createScale>;
export type ScaleListener = (ev: ScaleEvent) => void;

export function createScale({ settings, rng = Math.random, irregular = () => 0, start = 0 }: { settings: () => ScaleSettings; rng?: () => number; irregular?: () => number; start?: number }) {
  let t = start;                     /* model time, ms */
  let load = 0;                      /* kg on the platform */
  let swings: Swing[] = [];
  let reading = 0;                   /* the last raw reading, kg */
  let zeroOffset = 0, tare = 0;
  let zeroCaptured = !settings().powerUpZero;
  let samples: Array<[number, number]> = [];
  let stable = false;
  let powered = true;
  let display = '';                  /* D "text" */
  let printUntil = -1;
  /* target / latch */
  let armed = true, produced = false, fillCount = 0, lastProduce: ScaleEvent | null = null;
  /* the feed */
  let phase: FillPhase = 'idle', phaseAt = 0, fill = { targetKg: 0, container: true, autoTare: true, cycles: 1, holdS: 3, fastRateKgS: 0, fineRateKgS: 0 }, cycle = 0, containerOn = false;
  /* this fill's own feed rate (the material runs up to 12 % faster or slower) and hold (somebody takes the container away, up to half as late again), at normal */
  let feedK = 1, holdK = 1;
  let inFlight = 0, inFlightRate = 0, fillOutcome: string | null = null;
  const events: ScaleEvent[] = [];
  let seq = 0;
  const listeners = new Set<ScaleListener>();

  const S = settings;
  const d = () => S().incrementKg;
  const custom = (): CustomUnit => ({ ...DEFAULT_CUSTOM, name: S().customName || 'pcs', mode: S().customMode, pieceWeightKg: S().customPieceWeightKg, factor: S().customFactor });

  const event = (type: string, text: string, netKg: number | null = null) => {
    const e: ScaleEvent = { seq: ++seq, at: new Date(Date.now()).toISOString(), ms: t, type, text, netKg, fill: phase === 'idle' ? null : cycle };
    events.push(e);
    if (events.length > KEEP_EVENTS) { events.splice(0, events.length - KEEP_EVENTS); }
    for (const fn of listeners) { try { fn(e); } catch { /* a listener's error is its own */ } }
    return e;
  };

  /* a step change of the load: the reading swings into it */
  const kick = (delta: number) => {
    const floor = 0.25 * d();
    if (Math.abs(delta) <= floor) { return; }
    const tau = Math.max(0.05, S().settleTimeS) / Math.log(Math.abs(delta) / floor);
    swings.push({ t0: t, amp: -delta, tau: tau * 1000 });
    /* the load moved: in motion at once, and stable again only after a full motion period */
    stable = false; samples = [];
  };

  const setLoadKg = (kg: number) => { const next = Math.max(0, kg); kick(next - load); load = next; };

  /* what the scale fills to: the target of the running fill, else the setpoint */
  const targetKg = () => (phase === 'idle' ? S().targetKg : fill.targetKg);
  const tol = () => {
    const s = S();
    const k = s.tolMode === 'percent' ? targetKg() / 100 : 1;
    return { plus: s.tolPlus * k, minus: s.tolMinus * k };
  };

  /* one 50 ms tick */
  const tick = () => {
    t += STEP_MS;
    const s = S();
    const dt = STEP_MS / 1000;
    /* the feed */
    if (phase === 'fast' || phase === 'fine') {
      load += (phase === 'fast' ? fill.fastRateKgS : fill.fineRateKgS) * feedK * dt;
      const net = load - zeroOffset - tare;
      if (phase === 'fast' && net >= fill.targetKg - s.fineFeedKg) { phase = 'fine'; phaseAt = t; event('fine-feed', `fine feed from ${fmtKg(net)} (fine feed setpoint ${fmtKg(s.fineFeedKg)} before the target)`, net); }
      else if (phase === 'fine' && net >= fill.targetKg - s.spillKg) {
        phase = 'spill'; phaseAt = t;
        inFlight = Math.max(0, s.spillKg * (1 + (rng() * 2 - 1) * s.spillVariation));
        inFlightRate = inFlight / 0.4;
        event('cut-off', `feed cut off at ${fmtKg(net)} (spill ${fmtKg(s.spillKg)}); ${fmtKg(inFlight)} in flight`, net);
      }
    } else if (phase === 'spill') {
      const x = Math.min(inFlight, inFlightRate * dt);
      load += x; inFlight -= x;
      if (inFlight <= 1e-9) { phase = 'settle'; phaseAt = t; kick(4 * d()); }
    }
    /* the reading */
    swings = swings.filter(w => Math.abs(w.amp) * Math.exp(-(t - w.t0) / w.tau) > 0.01 * d());
    let swing = 0;
    for (const w of swings) { const u = t - w.t0; swing += w.amp * Math.exp(-u / w.tau) * Math.cos(OMEGA * u / 1000); }
    const feeding = phase === 'fast' || phase === 'fine' || phase === 'spill';
    const turbulence = feeding ? (rng() * 2 - 1) * 0.6 * d() : 0;
    const noise = (rng() * 2 - 1) * s.noiseD * d();
    reading = load + swing + turbulence + noise;
    /* motion */
    samples.push([t, reading]);
    const from = t - s.motionPeriodS * 1000;
    while (samples.length && samples[0]![0] < from - STEP_MS) { samples.shift(); }
    const band = s.motionBandD * d();
    const covered = samples.length > 0 && samples[0]![0] <= from;
    stable = powered && covered && samples.every(([ts, w]) => ts < from || Math.abs(w - reading) <= band);
    /* power-up zero */
    if (!zeroCaptured && stable && Math.abs(reading) <= s.zeroRangePct / 100 * s.capacityKg) { zeroOffset = reading; zeroCaptured = true; event('zero', 'power-up zero captured', null); }
    latch();
    sequence();
  };

  const range = () => {
    const s = S(), g = reading - zeroOffset;
    return { over: g > s.capacityKg + s.overloadD * d(), under: g < -s.underloadD * d() };
  };
  const grossKg = () => roundTo(reading - zeroOffset, d());
  const netKg = () => roundTo(reading - zeroOffset - tare, d());

  const inTolerance = () => {
    const target = targetKg(), r = range();
    if (!stable || r.over || r.under || !(target > 0) || !zeroCaptured) { return false; }
    const n = netKg(), b = tol();
    return n >= roundTo(target - b.minus, d()) - 1e-9 && n <= roundTo(target + b.plus, d()) + 1e-9;
  };

  const rearm = (why: string) => {
    if (produced && why) { event('latch-reset', `produce latch reset (${why})`, netKg()); }
    armed = true; produced = false;
  };

  const latch = () => {
    const target = targetKg();
    if (!armed && target > 0 && netKg() < 0.1 * target && stable) { rearm('unload'); return; }
    if (armed && inTolerance()) {
      armed = false; produced = true; fillCount++;
      const b = tol();
      lastProduce = event('produce', `in tolerance: net ${fmtKg(netKg())} (target ${fmtKg(target)} -${fmtKg(b.minus)} / +${fmtKg(b.plus)}); fill #${fillCount}`, netKg());
    }
  };

  /* the fill sequence */
  const sequence = () => {
    const s = S(), since = (t - phaseAt) / 1000;
    switch (phase) {
      case 'container':
        /* a terminal weighs nothing before its power-up zero: the container goes on once zero is captured */
        if (!containerOn) {
          if (zeroCaptured) { containerOn = true; phaseAt = t; if (fill.container) { setLoadKg(load + s.containerKg); } }
          else if (since > 15) { stopFill('zero never captured'); }
          return;
        }
        if (stable && since >= 0.2) {
          if (fill.autoTare) { doTare(true); }
          phase = 'fast'; phaseAt = t; event('fill-start', `fill #${cycle} started: target ${fmtKg(fill.targetKg)}, fast feed ${fill.fastRateKgS} kg/s`, netKg());
        } else if (since > 15) { stopFill('container never settled'); }
        return;
      case 'settle':
        if (stable && since >= 0.2) {
          const ok = produced;
          fillOutcome = ok ? 'in tolerance' : 'out of tolerance';
          if (!ok) { event('out-of-tolerance', `fill #${cycle} settled out of tolerance: net ${fmtKg(netKg())} (target ${fmtKg(fill.targetKg)})`, netKg()); }
          phase = 'hold'; phaseAt = t;
        } else if (since > 15) { phase = 'hold'; phaseAt = t; fillOutcome = 'never settled'; event('fill-timeout', `fill #${cycle} never settled`, netKg()); }
        return;
      case 'hold':
        if (since >= fill.holdS * holdK) {
          phase = 'unload'; phaseAt = t;
          setLoadKg(0);
          if (fill.autoTare) { tare = 0; }
          event('unload', `fill #${cycle} unloaded`, null);
        }
        return;
      case 'unload':
        if (stable && since >= 0.2) {
          if (fill.cycles === 0 || cycle < fill.cycles) { beginCycle(); }
          else { phase = 'idle'; phaseAt = t; event('fill-done', `fill sequence done: ${cycle} fill${cycle === 1 ? '' : 's'}`, null); }
        }
        return;
      default:
    }
  };

  const beginCycle = () => {
    cycle++;
    const k = irregular();
    feedK = k ? 1 + 0.12 * k * (rng() + rng() - 1) : 1;
    holdK = k ? 1 + 0.5 * k * rng() ** 2 : 1;
    fillOutcome = null;
    rearm('');
    containerOn = false;
    phase = 'container'; phaseAt = t;
  };

  const fmtKg = (kg: number) => {
    const u = S().unit;
    return fmt(fromKg(kg, u, custom()), u) + ' ' + unitLabel(u, custom());
  };
  const fmt = (v: number, u: Unit) => formatTo(v, incrementIn(u, d(), custom()));

  /* zero: Z (stable only) or ZI (at once); '+' / '-' outside the zero range */
  const doZero = (immediate: boolean): Code => {
    if (!powered) { return 'I'; }
    if (!immediate && !stable) { return 'I'; }
    const s = S(), lim = s.zeroRangePct / 100 * s.capacityKg;
    if (reading > lim) { return '+'; }
    if (reading < -lim) { return '-'; }
    const wasStable = stable;
    zeroOffset = reading; zeroCaptured = true;
    if (tare) { tare = 0; }
    rearm('zero');
    event('zero', `zero captured${immediate ? ' (immediately, ' + (wasStable ? 'stable' : 'dynamic') + ')' : ''}`, 0);
    return immediate ? (wasStable ? 'S' : 'D') : 'A';
  };

  /* tare: T (stable only) or TI (at once) */
  const doTare = (immediate: boolean): Code => {
    if (!powered) { return 'I'; }
    if (!immediate && !stable) { return 'I'; }
    const r = range(), g = grossKg();
    if (r.over || g > S().capacityKg) { return '+'; }
    if (r.under || g <= 0) { return '-'; }
    const wasStable = stable;
    tare = g;
    rearm('tare');
    event('tare', `tare ${fmtKg(tare)}${immediate && !wasStable ? ' (dynamic)' : ''}`, 0);
    return immediate ? (wasStable ? 'S' : 'D') : 'S';
  };

  const presetTare = (kg: number): Code => {
    if (!Number.isFinite(kg) || kg < 0) { return '-'; }
    if (kg > S().capacityKg) { return '+'; }
    tare = roundTo(kg, d());
    rearm('tare');
    event('tare', tare ? `preset tare ${fmtKg(tare)}` : 'tare cleared (preset 0)', null);
    return 'A';
  };
  const clearTare = (): Code => { tare = 0; rearm('tare clear'); event('tare', 'tare cleared', null); return 'A'; };

  function stopFill(why = 'stopped') {
    if (phase === 'idle') { return false; }
    const was = phase;
    phase = 'idle'; phaseAt = t; inFlight = 0;
    event('fill-stop', `fill sequence ${why} (in ${was})`, netKg());
    return true;
  }

  const startFill = (o: FillOptions = {}) => {
    const s = S();
    if (!powered) { throw Object.assign(new Error('the scale is powered off'), { status: 409 }); }
    if (phase !== 'idle') { stopFill('restarted'); }
    fill = {
      targetKg: o.targetKg ?? s.targetKg, container: o.container ?? true, autoTare: o.autoTare ?? true,
      cycles: Math.max(0, Math.floor(o.cycles ?? 1)), holdS: o.holdS ?? s.holdS,
      fastRateKgS: o.fastRateKgS ?? s.fastRateKgS, fineRateKgS: o.fineRateKgS ?? s.fineRateKgS
    };
    if (!(fill.targetKg > 0)) { throw Object.assign(new Error('the fill needs a target > 0'), { status: 400 }); }
    cycle = 0;
    beginCycle();
    return status();
  };

  const view = (unit: Unit = S().unit) => {
    const c = custom(), step = incrementIn(unit, d(), c);
    const conv = (kg: number) => roundTo(fromKg(kg, unit, c), step);
    return { unit, label: unitLabel(unit, c), step, gross: conv(reading - zeroOffset), net: conv(reading - zeroOffset - tare), tare: conv(tare), conv };
  };

  function status() {
    const s = S(), target = targetKg(), r = range(), v = view(), b = tol(), feeding = phase === 'fast' || phase === 'fine' || phase === 'spill';
    const it = inTolerance();
    const n = netKg();
    return {
      powered, stable, motion: !stable, overload: r.over, underload: r.under, zeroCaptured,
      unit: v.unit, unitLabel: v.label, increment: v.step,
      gross: v.gross, net: v.net, tare: v.tare, tareActive: tare > 0, netMode: tare > 0,
      grossKg: grossKg(), netKg: n, tareKg: tare, loadKg: Number(load.toFixed(6)),
      capacityKg: s.capacityKg, incrementKg: s.incrementKg,
      target: v.conv(target), spill: v.conv(s.spillKg), fineFeed: v.conv(s.fineFeedKg),
      tolPlus: s.tolMode === 'percent' ? s.tolPlus : v.conv(s.tolPlus), tolMinus: s.tolMode === 'percent' ? s.tolMinus : v.conv(s.tolMinus), tolMode: s.tolMode,
      targetKg: target, spillKg: s.spillKg, fineFeedKg: s.fineFeedKg, tolPlusKg: b.plus, tolMinusKg: b.minus,
      lowLimit: v.conv(target - b.minus), highLimit: v.conv(target + b.plus),
      inTolerance: it, under: target > 0 && n < roundTo(target - b.minus, d()) - 1e-9, over: target > 0 && n > roundTo(target + b.plus, d()) + 1e-9,
      latched: produced && (s.latchMode || it), produce: produced, armed, latchMode: s.latchMode, fillCount,
      feeding, fastFeed: phase === 'fast', phase, cycle, fillOutcome,
      motionBandD: s.motionBandD, motionPeriodS: s.motionPeriodS, settleTimeS: s.settleTimeS,
      display, printRequest: t <= printUntil,
      lastProduce, lastEvent: events.length ? events[events.length - 1]! : null, t
    };
  }

  return {
    settings: S, custom, view, status,
    /* advance the model to nowMs, in 50 ms ticks */
    step(nowMs: number) { let n = 0; while (t + STEP_MS <= nowMs && n < 2000) { tick(); n++; } if (t + STEP_MS <= nowMs) { t = nowMs; } return n; },
    get time() { return t; },
    get stable() { return stable; },
    get phase() { return phase; },
    addLoad(kg: number) { if (!powered) { return; } setLoadKg(load + kg); event('load', `${kg >= 0 ? 'added' : 'removed'} ${fmtKg(Math.abs(kg))}`, null); },
    setLoad(kg: number) { if (!powered) { return; } setLoadKg(kg); event('load', `load set to ${fmtKg(Math.max(0, kg))}`, null); },
    unload() { if (phase !== 'idle') { stopFill('stopped by unload'); } setLoadKg(0); event('unload', 'platform cleared', null); },
    get loadKg() { return load; },
    zero: () => doZero(false), zeroImmediate: () => doZero(true),
    tare: () => doTare(false), tareImmediate: () => doTare(true),
    presetTare, clearTare,
    resetLatch() { rearm('reset'); },
    startFill, stopFill,
    setDisplay(text: string) { display = text.slice(0, 40); },
    requestPrint() { printUntil = t + 250; event('print', 'print requested', netKg()); },
    power(on: boolean) {
      if (on === powered) { return; }
      powered = on;
      if (!on) { stopFill('stopped: power off'); stable = false; samples = []; }
      else { zeroCaptured = !S().powerUpZero; samples = []; event('power', 'power on' + (zeroCaptured ? '' : ': waiting for power-up zero'), null); }
    },
    get powered() { return powered; },
    events: (since = 0) => events.filter(e => e.seq > since),
    on(fn: ScaleListener) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    /* a weight in the display unit (or another) to kg, and back */
    toKg: (v: number, u: Unit = S().unit) => toKg(v, u, custom()),
    fromKg: (kg: number, u: Unit = S().unit) => fromKg(kg, u, custom())
  };
}
