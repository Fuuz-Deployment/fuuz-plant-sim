/*
 * The scale's own REST routes, on the UI port next to the core's control API. Weights are in the display unit
 * unless a body names `unit`. Everything a terminal's front panel does, plus what the Fuuz package writes:
 *
 *   GET  /api/scale                 live status: gross, net, tare, unit, stable, over / under, target band, in
 *                                   tolerance, latched (produce), feeding, fill count, the last events and the ports
 *   GET  /api/scale/events          the event log, oldest first: ?since=<seq> (only newer), ?limit=N (last N, default 50)
 *   GET  /api/scale/fields          every shared-data field with its value and unit
 *   POST /api/scale/load            { add | remove | set: weight, unit? }   put weight on or take it off the platform
 *   POST /api/scale/unload          clear the platform (stops a fill)
 *   POST /api/scale/zero            zero (waits up to 3 s for stable): { code: A | I | + | - }
 *   POST /api/scale/tare            tare (waits up to 3 s for stable): { code: S | I | + | - }
 *   POST /api/scale/tare/preset     { value, unit? }   preset tare
 *   POST /api/scale/tare/clear      clear the tare
 *   POST /api/scale/print           a print request (bit 3 of status C in the continuous output, one frame)
 *   PUT  /api/scale/settings        { target, spill, fineFeed, tolPlus, tolMinus, tolMode, unit, weightUnit,
 *                                   latchMode, motionBand, motionPeriod, settleTime }: write them, then read them
 *                                   back: { ok, wrote, readBack, confirmed, mismatches }
 *   POST /api/scale/fill            { target?, unit?, container?, autoTare?, cycles? (0 = until stopped), holdS?,
 *                                   fastRate?, fineRate? (kg/s) }   start the fill sequence
 *   POST /api/scale/fill/stop       stop it
 *   POST /api/scale/latch/reset     clear the produce latch (re-arm)
 */
import type { Route } from '@fuuz-sims/sdk';
import type { Scale, ScaleSettings } from './scale.ts';
import { FIELDS } from './shared-data.ts';
import { decodeFillBody, decodeLoadBody, decodePresetBody, decodeWriteBody } from './schemas.ts';
import type { WriteRequest } from './schemas.ts';
import type { Ports } from './server/index.ts';
import type { Unit } from './units.ts';

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

/* a write request in host terms -> the settings patch (weights to kg) */
export function settingsPatch(sc: Scale, w: WriteRequest): Partial<ScaleSettings> {
  const s = sc.settings();
  const wu: Unit = w.weightUnit ?? w.unit ?? s.unit;
  const kg = (v: number) => sc.toKg(v, wu);
  const mode = w.tolMode ?? s.tolMode;
  const p: Partial<ScaleSettings> = {};
  if (w.target !== undefined) { p.targetKg = kg(w.target); }
  if (w.spill !== undefined) { p.spillKg = kg(w.spill); }
  if (w.fineFeed !== undefined) { p.fineFeedKg = kg(w.fineFeed); }
  if (w.tolMode !== undefined) { p.tolMode = w.tolMode; }
  if (w.tolPlus !== undefined) { p.tolPlus = mode === 'percent' ? w.tolPlus : kg(w.tolPlus); }
  if (w.tolMinus !== undefined) { p.tolMinus = mode === 'percent' ? w.tolMinus : kg(w.tolMinus); }
  if (w.unit !== undefined) { p.unit = w.unit; }
  if (w.latchMode !== undefined) { p.latchMode = w.latchMode; }
  if (w.motionBand !== undefined) { p.motionBandD = w.motionBand; }
  if (w.motionPeriod !== undefined) { p.motionPeriodS = w.motionPeriod; }
  if (w.settleTime !== undefined) { p.settleTimeS = w.settleTime; }
  return p;
}

/* what the host wrote, read back from the live settings in the same terms, and whether every value matches */
export function readBack(sc: Scale, w: WriteRequest) {
  const s = sc.settings();
  const wu: Unit = w.weightUnit ?? w.unit ?? s.unit;
  const step = sc.view(wu).step;
  const inU = (kg: number) => Number(sc.fromKg(kg, wu).toFixed(10));
  const back: Record<string, unknown> = {
    target: inU(s.targetKg), spill: inU(s.spillKg), fineFeed: inU(s.fineFeedKg), tolMode: s.tolMode,
    tolPlus: s.tolMode === 'percent' ? s.tolPlus : inU(s.tolPlus), tolMinus: s.tolMode === 'percent' ? s.tolMinus : inU(s.tolMinus),
    unit: s.unit, weightUnit: wu, latchMode: s.latchMode, motionBand: s.motionBandD, motionPeriod: s.motionPeriodS, settleTime: s.settleTimeS
  };
  const weights = new Set(['target', 'spill', 'fineFeed', ...(s.tolMode === 'percent' ? [] : ['tolPlus', 'tolMinus'])]);
  const mismatches: string[] = [];
  for (const [k, v] of Object.entries(w)) {
    const b = back[k];
    const same = typeof v === 'number' ? Math.abs(Number(b) - v) <= (weights.has(k) ? step / 2 : 1e-9) : b === v;
    if (!same) { mismatches.push(`${k}: wrote ${v}, reads ${b}`); }
  }
  return { readBack: back, confirmed: mismatches.length === 0, mismatches };
}

export function scaleRoutes(route: Route, get: () => { scale: Scale; ports: Ports; apply(p: Partial<ScaleSettings>): void } | null): void {
  const ctx = () => { const c = get(); if (!c) { throw Object.assign(new Error('scale not started'), { status: 503 }); } return c; };
  const sc = () => ctx().scale;
  const waitStable = async (ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end && !sc().stable) { await sleep(25); } return sc().stable; };
  const view = () => ({ ...sc().status(), ports: ctx().ports, events: sc().events().slice(-10) });

  route('GET', '/api/scale', () => view());
  route('GET', '/api/scale/events', ({ q }) => {
    const since = Number(q.get('since') || 0) || 0, limit = Math.max(1, Math.min(200, Number(q.get('limit') || 50) || 50));
    return { events: sc().events(since).slice(-limit) };
  });
  route('GET', '/api/scale/fields', () => ({ fields: FIELDS.map(f => { const [value, unit] = f.read(sc()); return { field: f.name, description: f.desc, value, unit, writable: !!f.write }; }) }));
  route('POST', '/api/scale/load', ({ body }) => {
    const b = decodeLoadBody(body);
    if (!b.ok) { return [400, { error: b.error }]; }
    const s = sc();
    if (!s.powered) { return [409, { error: 'the scale is powered off' }]; }
    const kg = s.toKg(b.value.value, b.value.unit ?? undefined);
    if (b.value.op === 'add') { s.addLoad(kg); } else if (b.value.op === 'remove') { s.addLoad(-Math.min(kg, s.loadKg)); } else { s.setLoad(kg); }
    return view();
  });
  route('POST', '/api/scale/unload', () => { sc().unload(); return view(); });
  route('POST', '/api/scale/zero', async () => { if (!sc().stable) { await waitStable(); } const code = sc().zero(); return [code === 'A' ? 200 : 409, { code, ...view() }]; });
  route('POST', '/api/scale/tare', async () => { if (!sc().stable) { await waitStable(); } const code = sc().tare(); return [code === 'S' ? 200 : 409, { code, ...view() }]; });
  route('POST', '/api/scale/tare/preset', ({ body }) => {
    const b = decodePresetBody(body);
    if (!b.ok) { return [400, { error: b.error }]; }
    const code = sc().presetTare(sc().toKg(b.value.value, b.value.unit ?? undefined));
    return [code === 'A' ? 200 : 409, { code, ...view() }];
  });
  route('POST', '/api/scale/tare/clear', () => ({ code: sc().clearTare(), ...view() }));
  route('POST', '/api/scale/print', () => { sc().requestPrint(); return view(); });
  route('PUT', '/api/scale/settings', ({ body }) => {
    const b = decodeWriteBody(body);
    if (!b.ok) { return [400, { ok: false, error: b.error }]; }
    try { ctx().apply(settingsPatch(sc(), b.value)); } catch (e) { return [400, { ok: false, error: (e as Error).message }]; }
    return { ok: true, wrote: b.value, ...readBack(sc(), b.value), status: sc().status() };
  });
  route('POST', '/api/scale/fill', ({ body }) => {
    const b = decodeFillBody(body, (v, u) => sc().toKg(v, u));
    if (!b.ok) { return [400, { error: b.error }]; }
    try { sc().startFill(b.value); } catch (e) { const err = e as Error & { status?: number }; return [err.status || 400, { error: err.message }]; }
    return view();
  });
  route('POST', '/api/scale/fill/stop', () => ({ stopped: sc().stopFill('stopped'), ...view() }));
  route('POST', '/api/scale/latch/reset', () => { sc().resetLatch(); return view(); });
}
