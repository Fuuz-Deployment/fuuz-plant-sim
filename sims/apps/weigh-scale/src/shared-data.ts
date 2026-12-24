/*
 * shared-data.ts: a shared-data server in the style of an industrial weigh terminal's: named fields (weights,
 * setpoints, status, configuration) read and written by a host over TCP, one command per line (CR LF or LF), plus
 * callbacks that push changes. src/server/index.ts runs one session per connection.
 *
 *   user <name> / pass <password>   log in, when the scale has a user set (settings sharedUser / sharedPass; default
 *                                   open: no login needed)
 *   read <f> [<f> ...]   r          -> 00R<seq>~<value>~<unit>~[<value>~<unit>~ ...]
 *   write <f>=<v> [...]  w          also "write <f> <v>"; -> 00R<seq>~OK~. sp* and ce* fields change the live scale
 *   callback <f> [...]              subscribe: -> 00R<seq>~OK~, then 00C<seq>~<f>=<v>^<f>=<v> with the current values
 *                                   and again on every change of any of them (at most every 100 ms)
 *   xcallback [<f> ...]             unsubscribe those fields (none named: all)
 *   help · noop · quit              the command list · an empty answer · close the connection
 *   errors                          99R<seq>~<reason>~ (unknown command or field, read-only field, bad value,
 *                                   not logged in)
 * <seq> counts every line the session sends, 001 to 999 and round again.
 *
 * Fields (weights and setpoints in the display unit, the wt0103 unit; flags 1 / 0):
 *   wt0101 gross · wt0102 net · wt0103 unit · wt0104 tare
 *   sp0105 target · sp0106 latch mode (1 latch until reset, 0 follow in tolerance) · sp0107 latch reset (write 1)
 *   sp0109 spill · sp0110 fine feed · sp0111 tolerance + · sp0112 tolerance - · sp0113 tolerance mode (0 weight, 1 %)
 *   st0101 motion · st0102 latched (in tolerance: produce) · st0103 feeding · st0104 fast feed · st0105 under
 *   st0106 over · st0107 in tolerance · st0108 fill count
 *   ce0126 motion band (increments) · ce0127 motion period (s)
 */
import type { Scale, ScaleSettings } from './scale.ts';
import { formatTo } from './units.ts';

export interface Field { name: string; desc: string; read(sc: Scale): [string, string]; write?(sc: Scale, v: string, mode?: ScaleSettings['tolMode']): Partial<ScaleSettings> | 'reset' }

const flag = (b: boolean): [string, string] => [b ? '1' : '0', ''];
const numberOf = (v: string) => { const s = v.trim(); return /^[-+]?(\d+\.?\d*|\.\d+)$/.test(s) ? Number(s) : NaN; };
const weight = (sc: Scale, kg: number): [string, string] => { const v = sc.view(); return [formatTo(sc.fromKg(kg), v.step), v.label]; };
const shownWeight = (pick: (v: ReturnType<Scale['view']>) => number) => (sc: Scale): [string, string] => { const v = sc.view(); return [formatTo(pick(v), v.step), v.label]; };
const kgSetpoint = (key: 'targetKg' | 'spillKg' | 'fineFeedKg') => (sc: Scale, v: string): Partial<ScaleSettings> => {
  const n = numberOf(v);
  if (!Number.isFinite(n) || n < 0) { throw new Error(`${v} is not a weight >= 0`); }
  return { [key]: sc.toKg(n) };
};
const tolerance = (key: 'tolPlus' | 'tolMinus') => ({
  read: (sc: Scale): [string, string] => { const s = sc.settings(); return s.tolMode === 'percent' ? [String(s[key]), '%'] : weight(sc, s[key]); },
  write: (sc: Scale, v: string, mode: ScaleSettings['tolMode'] = sc.settings().tolMode): Partial<ScaleSettings> => {
    const n = numberOf(v);
    if (!Number.isFinite(n) || n < 0) { throw new Error(`${v} is not a tolerance >= 0`); }
    return { [key]: mode === 'percent' ? n : sc.toKg(n) };
  }
});

export const FIELDS: Field[] = [
  { name: 'wt0101', desc: 'gross weight', read: shownWeight(v => v.gross) },
  { name: 'wt0102', desc: 'net weight', read: shownWeight(v => v.net) },
  { name: 'wt0103', desc: 'display unit', read: sc => [sc.view().label, ''] },
  { name: 'wt0104', desc: 'tare weight', read: shownWeight(v => v.tare) },
  { name: 'sp0105', desc: 'target (net)', read: sc => weight(sc, sc.settings().targetKg), write: kgSetpoint('targetKg') },
  { name: 'sp0106', desc: 'latch mode (1 latch until reset, 0 follow in tolerance)', read: sc => flag(sc.settings().latchMode),
    write: (_sc, v) => { if (!['0', '1'].includes(v.trim())) { throw new Error('latch mode is 0 or 1'); } return { latchMode: v.trim() === '1' }; } },
  { name: 'sp0107', desc: 'latch reset (write 1)', read: () => ['0', ''], write: (_sc, v) => { if (v.trim() !== '1') { throw new Error('write 1 to reset the latch'); } return 'reset'; } },
  { name: 'sp0109', desc: 'spill (in-flight material)', read: sc => weight(sc, sc.settings().spillKg), write: kgSetpoint('spillKg') },
  { name: 'sp0110', desc: 'fine feed (switch to fine feed this far before the target)', read: sc => weight(sc, sc.settings().fineFeedKg), write: kgSetpoint('fineFeedKg') },
  { name: 'sp0111', desc: 'tolerance +', ...tolerance('tolPlus') },
  { name: 'sp0112', desc: 'tolerance -', ...tolerance('tolMinus') },
  { name: 'sp0113', desc: 'tolerance mode (0 weight, 1 percent of target)', read: sc => [sc.settings().tolMode === 'percent' ? '1' : '0', ''],
    write: (_sc, v) => { if (!['0', '1'].includes(v.trim())) { throw new Error('tolerance mode is 0 or 1'); } return { tolMode: v.trim() === '1' ? 'percent' : 'weight' }; } },
  { name: 'st0101', desc: 'motion', read: sc => flag(!sc.status().stable) },
  { name: 'st0102', desc: 'latched: in tolerance, produce', read: sc => flag(sc.status().latched) },
  { name: 'st0103', desc: 'feeding', read: sc => flag(sc.status().feeding) },
  { name: 'st0104', desc: 'fast feed', read: sc => flag(sc.status().fastFeed) },
  { name: 'st0105', desc: 'under (below target - tolerance)', read: sc => flag(sc.status().under) },
  { name: 'st0106', desc: 'over (above target + tolerance)', read: sc => flag(sc.status().over) },
  { name: 'st0107', desc: 'in tolerance', read: sc => flag(sc.status().inTolerance) },
  { name: 'st0108', desc: 'fill count', read: sc => [String(sc.status().fillCount), ''] },
  { name: 'ce0126', desc: 'motion band (increments)', read: sc => [String(sc.settings().motionBandD), 'd'],
    write: (_sc, v) => { const n = numberOf(v); if (!(n >= 0.1 && n <= 99)) { throw new Error('motion band is 0.1 to 99 increments'); } return { motionBandD: n }; } },
  { name: 'ce0127', desc: 'motion period (s)', read: sc => [String(sc.settings().motionPeriodS), 's'],
    write: (_sc, v) => { const n = numberOf(v); if (!(n >= 0.1 && n <= 10)) { throw new Error('motion period is 0.1 to 10 s'); } return { motionPeriodS: n }; } }
];
export const FIELD = new Map(FIELDS.map(f => [f.name, f]));

export interface SessionHooks {
  scale: Scale;
  /* apply a settings patch (validated by the simulator; throws on a bad value) */
  apply(patch: Partial<ScaleSettings>): void;
  send(line: string): void;
  close(): void;
  log?(dir: 'in' | 'out' | 'error', summary: string): void;
}

export function createSession(h: SessionHooks) {
  let seq = 0, user: string | null = null, authed = false;
  const subs = new Set<string>();
  let last = new Map<string, string>();
  const next = () => { seq = seq % 999 + 1; return String(seq).padStart(3, '0'); };
  const ok = (...vals: string[]) => `00R${next()}~${vals.join('~')}~`;
  const err = (reason: string) => `99R${next()}~${reason}~`;
  const needAuth = () => !!h.scale.settings().sharedUser && !authed;
  const fieldsOf = (args: string[]) => args.flatMap(a => a.split(/[,;]/)).map(a => a.trim().toLowerCase()).filter(Boolean);

  const snapshot = (names: Iterable<string>) => new Map([...names].map(n => [n, FIELD.get(n)!.read(h.scale)[0]]));
  const callbackLine = (m: Map<string, string>) => `00C${next()}~${[...m].map(([k, v]) => `${k}=${v}`).join('^')}`;

  function handle(raw: string): void {
    const line = raw.replace(/\r$/, '').trim();
    if (!line) { return; }
    const [verb0, ...rest] = line.split(/\s+/);
    const verb = (verb0 || '').toLowerCase();
    h.log?.('in', line);
    const reply = (l: string) => { h.send(l); h.log?.(l.startsWith('99') ? 'error' : 'out', l); };
    switch (verb) {
      case 'user': user = rest[0] ?? ''; authed = false; reply(ok('enter password')); return;
      case 'pass': {
        const s = h.scale.settings();
        if (!s.sharedUser) { authed = true; reply(ok('Access OK')); return; }
        if (user === s.sharedUser && (rest[0] ?? '') === s.sharedPass) { authed = true; reply(ok('Access OK')); return; }
        authed = false; reply(err('access denied')); return;
      }
      case 'help': reply(ok('user pass read|r write|w callback xcallback help noop quit', FIELDS.map(f => f.name).join(' '))); return;
      case 'noop': reply(ok('')); return;
      case 'quit': reply(ok('bye')); h.close(); return;
      case 'read': case 'r': {
        if (needAuth()) { reply(err('not logged in')); return; }
        const names = fieldsOf(rest);
        if (!names.length) { reply(err('read needs a field')); return; }
        const bad = names.find(n => !FIELD.has(n));
        if (bad) { reply(err(`unknown field ${bad}`)); return; }
        reply(ok(...names.flatMap(n => FIELD.get(n)!.read(h.scale))));
        return;
      }
      case 'write': case 'w': {
        if (needAuth()) { reply(err('not logged in')); return; }
        /* "f=v f=v" or "f v" */
        const pairs: Array<[string, string]> = rest.length === 2 && !rest[0]!.includes('=') ? [[rest[0]!, rest[1]!]]
          : rest.map(p => { const i = p.indexOf('='); return (i > 0 ? [p.slice(0, i), p.slice(i + 1)] : [p, '']) as [string, string]; });
        if (!pairs.length) { reply(err('write needs field=value')); return; }
        let patch: Partial<ScaleSettings> = {};
        let reset = false;
        /* the tolerance mode first: a tolerance in the same write is in that mode */
        const isMode = ([k]: [string, string]) => k.toLowerCase() === 'sp0113';
        for (const [k, v] of [...pairs.filter(isMode), ...pairs.filter(p => !isMode(p))]) {
          const f = FIELD.get(k.toLowerCase());
          if (!f) { reply(err(`unknown field ${k}`)); return; }
          if (!f.write) { reply(err(`${f.name} is read-only`)); return; }
          if (v === '') { reply(err(`no value for ${f.name}`)); return; }
          try { const p = f.write(h.scale, v, patch.tolMode); if (p === 'reset') { reset = true; } else { patch = { ...patch, ...p }; } } catch (e) { reply(err(`${f.name}: ${(e as Error).message}`)); return; }
        }
        try { if (Object.keys(patch).length) { h.apply(patch); } } catch (e) { reply(err((e as Error).message.replace(/~/g, '-'))); return; }
        if (reset) { h.scale.resetLatch(); }
        reply(ok('OK'));
        return;
      }
      case 'callback': {
        if (needAuth()) { reply(err('not logged in')); return; }
        const names = fieldsOf(rest);
        if (!names.length) { reply(err('callback needs a field')); return; }
        const bad = names.find(n => !FIELD.has(n));
        if (bad) { reply(err(`unknown field ${bad}`)); return; }
        for (const n of names) { subs.add(n); }
        reply(ok('OK'));
        last = snapshot(subs);
        h.send(callbackLine(last));
        return;
      }
      case 'xcallback': {
        const names = fieldsOf(rest);
        if (!names.length) { subs.clear(); } else { for (const n of names) { subs.delete(n); } }
        last = snapshot(subs);
        reply(ok('OK'));
        return;
      }
      default: reply(err(`unknown command ${verb0}`));
    }
  }

  /* called every 100 ms: one callback line with the subscribed fields that changed */
  function poll(): void {
    if (!subs.size) { return; }
    const now = snapshot(subs);
    const changed = new Map([...now].filter(([k, v]) => last.get(k) !== v));
    last = now;
    if (changed.size) { const l = callbackLine(changed); h.send(l); h.log?.('out', l); }
  }

  return { handle, poll, get subscriptions() { return [...subs]; }, get authed() { return authed || !h.scale.settings().sharedUser; } };
}
