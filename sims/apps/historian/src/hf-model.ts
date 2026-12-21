/*
 * The high-rate model: condition monitoring of the motors and pumps at SPARTANBURG, sampled 10 times a second (the
 * rate a vibration or power monitor hands to an edge historian), for the edge data reduction scenario. Raw samples
 * stay on-prem in InfluxDB (table tag_raw, a few hours); an edge flow on the gateway aggregates them every few minutes
 * and only the aggregates go to Fuuz (sims/apps/historian/fuuz-edge).
 *
 *   const m = createHfModel({ seed, assets: 8, rateHz: 10 });
 *   m.tags                                   [{ site, asset, tag, unit, signal, ... }]  (12 per asset)
 *   m.generate(fromMs, toMs)                 rows { ts (epoch ms), site, asset, tag, value, unit, quality } for every
 *                                            sample time in [fromMs, toMs) on the rate's grid
 *
 * Every value is a pure function of (seed, tag, sample index), like the 1-minute model, so a restart, a re-run or a
 * test produces the same numbers for the same instant and the tests can recompute any aggregate.
 *
 * What the data shows, so the aggregates have something to find:
 *   - each asset runs most of the time and stops now and then (a few minutes); stopped, speed and current drop to zero,
 *     vibration to the floor, temperatures sag
 *   - vibration carries short impulses (one sample in a thousand, 2 to 4 times the level): the window's max and
 *     stddev catch them, its average hides them
 *   - BIW-CV03's drive-end bearing is failing: its vibration and bearing temperature ramp up over each 2-hour cycle
 *     (the "repair" resets it), so a trend of the 5-minute max shows the fault developing
 *   - quality: about 0.3 % of 5-second stretches per tag are BAD (sensor dropouts) and about 1 % UNCERTAIN
 */
import { hashStr, u01, gauss, smooth } from './noise.ts';
import type { Quality, Row } from './model.ts';

export interface HfAsset { asset: string; description: string; kw: number; amps: number; rpm: number; vib: number; brg: number; fault?: boolean }
export interface HfSignal { signal: string; unit: string; description: string; decimals: number }
/* a 10 Hz tag as the model's tags list shows it */
export interface HfTag { site: string; asset: string; tag: string; unit: string; signal: string; decimals: number; description: string }
interface KeyedAsset extends HfAsset { key: number }
interface KeyedTag extends HfTag { key: number; a: KeyedAsset }

export const HF_SITE = 'SPARTANBURG';
export const HF_TABLE = 'tag_raw';

/* the assets: kW rating, rated current (A), speed (rpm), vibration level running (mm/s RMS), base bearing temp (degC) */
export const HF_ASSETS: readonly HfAsset[] = [
  { asset: 'PL1-MAIN', description: 'Press line 1 main drive motor', kw: 250, amps: 420, rpm: 1185, vib: 2.6, brg: 58 },
  { asset: 'PL1-LUBE', description: 'Press line 1 lube oil pump motor', kw: 7.5, amps: 14, rpm: 1760, vib: 1.4, brg: 44 },
  { asset: 'BIW-CV01', description: 'Body shop conveyor 1 drive', kw: 11, amps: 21, rpm: 1765, vib: 1.8, brg: 47 },
  { asset: 'BIW-CV02', description: 'Body shop conveyor 2 drive', kw: 11, amps: 21, rpm: 1765, vib: 1.7, brg: 46 },
  { asset: 'BIW-CV03', description: 'Body shop conveyor 3 drive (drive-end bearing failing)', kw: 11, amps: 21, rpm: 1765, vib: 1.9, brg: 47, fault: true },
  { asset: 'BIW-CV04', description: 'Body shop conveyor 4 drive', kw: 11, amps: 21, rpm: 1765, vib: 1.6, brg: 45 },
  { asset: 'ED-P01', description: 'E-coat tank circulation pump 1', kw: 30, amps: 54, rpm: 1775, vib: 2.2, brg: 52 },
  { asset: 'ED-P02', description: 'E-coat tank circulation pump 2', kw: 30, amps: 54, rpm: 1775, vib: 2.1, brg: 51 },
  /* more, for HF_ASSETS above 8 (up to 16 assets, 192 tags) */
  { asset: 'BIW-CV05', description: 'Body shop conveyor 5 drive', kw: 11, amps: 21, rpm: 1765, vib: 1.7, brg: 46 },
  { asset: 'BIW-CV06', description: 'Body shop conveyor 6 drive', kw: 11, amps: 21, rpm: 1765, vib: 1.8, brg: 46 },
  { asset: 'PT-P01', description: 'Pretreatment spray pump 1', kw: 22, amps: 40, rpm: 1770, vib: 2.0, brg: 50 },
  { asset: 'PT-P02', description: 'Pretreatment spray pump 2', kw: 22, amps: 40, rpm: 1770, vib: 2.0, brg: 49 },
  { asset: 'OVEN-F01', description: 'E-coat oven circulation fan 1', kw: 45, amps: 80, rpm: 1180, vib: 2.8, brg: 61 },
  { asset: 'OVEN-F02', description: 'E-coat oven circulation fan 2', kw: 45, amps: 80, rpm: 1180, vib: 2.7, brg: 60 },
  { asset: 'BOOTH-F01', description: 'Paint booth supply fan', kw: 75, amps: 130, rpm: 1185, vib: 2.4, brg: 55 },
  { asset: 'CMP-01', description: 'Plant air compressor motor', kw: 160, amps: 270, rpm: 1785, vib: 3.0, brg: 63 }
];

/* the 12 signals of each asset */
export const HF_SIGNALS: readonly HfSignal[] = [
  { signal: 'VibX', unit: 'mm/s', description: 'vibration velocity RMS, horizontal', decimals: 3 },
  { signal: 'VibY', unit: 'mm/s', description: 'vibration velocity RMS, vertical', decimals: 3 },
  { signal: 'VibZ', unit: 'mm/s', description: 'vibration velocity RMS, axial', decimals: 3 },
  { signal: 'BrgTempDE', unit: 'degC', description: 'bearing temperature, drive end', decimals: 2 },
  { signal: 'BrgTempNDE', unit: 'degC', description: 'bearing temperature, non-drive end', decimals: 2 },
  { signal: 'WindingTemp', unit: 'degC', description: 'stator winding temperature', decimals: 2 },
  { signal: 'CurrentA', unit: 'A', description: 'phase A current', decimals: 2 },
  { signal: 'CurrentB', unit: 'A', description: 'phase B current', decimals: 2 },
  { signal: 'CurrentC', unit: 'A', description: 'phase C current', decimals: 2 },
  { signal: 'Speed', unit: 'rpm', description: 'shaft speed', decimals: 1 },
  { signal: 'Power', unit: 'kW', description: 'active power', decimals: 2 },
  { signal: 'Load', unit: '%', description: 'load (power / rating)', decimals: 1 }
];

const FAULT_CYCLE_MS = 2 * 3600000;
const round = (v: number, d: number): number => { const f = 10 ** d; return Math.round(v * f) / f; };

export function createHfModel({ seed = '20261203', assets = 8, rateHz = 10 }: { seed?: string | number; assets?: number | string; rateHz?: number | string } = {}) {
  const n = Math.max(1, Math.min(HF_ASSETS.length, Math.floor(Number(assets) || 8)));
  const hz = Math.max(1, Math.min(100, Math.floor(Number(rateHz) || 10)));
  const period = Math.round(1000 / hz);
  const S = hashStr(String(seed));
  const list = HF_ASSETS.slice(0, n).map((a): KeyedAsset => ({ ...a, key: hashStr(`${seed}/${a.asset}`) }));
  const tags = list.flatMap(a => HF_SIGNALS.map((s): KeyedTag => ({
    site: HF_SITE, asset: a.asset, tag: `${a.asset}/${s.signal}`, unit: s.unit, signal: s.signal, decimals: s.decimals,
    description: `${a.description}: ${s.description}`, key: hashStr(`${seed}/${a.asset}/${s.signal}`), a
  })));

  /* running: 1 or 0 for a minute of an asset (stops of a few minutes, about 10 % of the time); load wanders 55-95 % */
  const running = (a: KeyedAsset, minute: number): number => (smooth(a.key ^ 0x51ed27, minute, 7) > -0.62 ? 1 : 0);
  const load = (a: KeyedAsset, minute: number): number => 0.75 + 0.2 * smooth(a.key ^ 0x2c1b3c6d, minute, 23);

  function value(t: KeyedTag, ts: number): number {
    const a = t.a, i = Math.floor(ts / period), minute = ts / 60000;
    const run = running(a, Math.floor(minute));
    const ld = load(a, minute) * run;
    const fault = a.fault && t.signal !== 'Speed' ? ((ts % FAULT_CYCLE_MS) / FAULT_CYCLE_MS) : 0;   /* 0 → 1 over the cycle */
    const noise = gauss(t.key, i);
    let v: number;
    switch (t.signal) {
      case 'VibX': case 'VibY': case 'VibZ': {
        const axis = t.signal === 'VibZ' ? 0.6 : t.signal === 'VibY' ? 0.85 : 1;
        const level = run ? a.vib * axis * (0.85 + 0.3 * ld) * (1 + 2.5 * fault * fault * (t.signal === 'VibZ' ? 0.5 : 1)) : 0.08;
        const impulse = run && u01(t.key ^ 0x7f4a7c15, i) > 0.999 ? 2 + 2 * u01(t.key ^ 0x3c6ef372, i) : 1;
        v = Math.max(0.01, level * impulse * (1 + 0.06 * noise));
        break;
      }
      case 'BrgTempDE': case 'BrgTempNDE': {
        const base = t.signal === 'BrgTempDE' ? a.brg : a.brg - 3;
        const rise = t.signal === 'BrgTempDE' ? 14 * fault * fault : 0;
        v = (run ? base : base - 6) + 2.5 * smooth(t.key, minute, 45) + rise + 0.08 * noise;
        break;
      }
      case 'WindingTemp': v = (run ? a.brg + 18 * ld : a.brg - 4) + 2 * smooth(t.key, minute, 60) + 0.1 * noise; break;
      case 'CurrentA': case 'CurrentB': case 'CurrentC': {
        const phase = t.signal === 'CurrentA' ? 1 : t.signal === 'CurrentB' ? 0.985 : 1.012;
        v = run ? Math.max(0, a.amps * (0.3 + 0.7 * ld) * phase * (1 + 0.015 * noise)) : 0;
        break;
      }
      case 'Speed': v = run ? a.rpm * (1 - 0.01 * ld) + 0.8 * noise : 0; break;
      case 'Power': v = run ? Math.max(0, a.kw * ld * (1 + 0.012 * noise)) : 0; break;
      case 'Load': v = run ? Math.max(0, 100 * ld * (1 + 0.012 * noise)) : 0; break;
      default: v = 0;
    }
    return round(v, t.decimals);
  }

  /* BAD for ~0.3 % of 5-second stretches per tag (sensor dropouts), UNCERTAIN for ~1 % of 30-second stretches */
  function quality(t: KeyedTag, ts: number): Quality {
    if (u01(t.key ^ 0x6a09e667 ^ S, Math.floor(ts / 5000)) < 0.003) { return 'BAD'; }
    if (u01(t.key ^ 0xbb67ae85 ^ S, Math.floor(ts / 30000)) < 0.01) { return 'UNCERTAIN'; }
    return 'GOOD';
  }

  function generate(fromMs: number, toMs: number): Row[] {
    const rows: Row[] = [];
    for (let ts = Math.ceil(fromMs / period) * period; ts < toMs; ts += period) {
      for (const t of tags) { rows.push({ ts, site: t.site, asset: t.asset, tag: t.tag, value: value(t, ts), unit: t.unit, quality: quality(t, ts) }); }
    }
    return rows;
  }

  return { seed: String(seed), rateHz: hz, periodMs: period, assets: list.map(a => a.asset), tags: tags.map(({ a, key, ...t }): HfTag => t), value: (tag: string, ts: number) => value(tags.find(t => t.tag === tag)!, ts), generate };
}
export type HfModel = ReturnType<typeof createHfModel>;
