/*
 * filter.ts: OData V2 $filter, compiled to a predicate over canonical rows.
 *
 *   logical   and, or, not, ( … )
 *   compare   eq ne gt ge lt le
 *   functions substringof(s, Prop), startswith(Prop, s), endswith(Prop, s), tolower, toupper, trim, length, indexof
 *   literals  'text' ('' escapes '), 12, 12.5, 12.5M, 2d, 3L, true, false, null, datetime'2026-12-03T00:00:00',
 *             datetimeoffset'…Z', time'PT07H00M00S', guid'…'
 *
 * Numeric texts compare without leading zeros ('1000003' eq '000001000003'), as Gateway converts ALPHA and NUMC
 * fields on the way in. Navigation paths in a filter are not supported.
 */
import { ODataError, parseDate, normTime } from './edm.ts';

type Token =
  | { k: '(' | ')' | ',' }
  | { k: 'lit'; kind: 'string' | 'datetimeoffset' | 'datetime' | 'guid' | 'time' | 'binary' | 'X'; v: string }
  | { k: 'lit'; kind: 'number'; v: number }
  | { k: 'word'; v: string };
type Expr = (row: Record<string, unknown>) => unknown;

const err = (msg: string) => new ODataError(400, '/IWBEP/CM_MGW_RT/021', `Invalid filter expression: ${msg}`);

function tokenize(s: string): Token[] {
  const t: Token[] = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i] as string;
    if (/\s/.test(c)) { i++; continue; }
    if (c === '(' || c === ')' || c === ',') { t.push({ k: c }); i++; continue; }
    const typed = /^(datetimeoffset|datetime|guid|time|binary|X)'/.exec(s.slice(i));
    if (c === "'" || typed) {
      const kind = typed ? typed[1] as 'datetimeoffset' | 'datetime' | 'guid' | 'time' | 'binary' | 'X' : 'string';
      i += typed ? typed[0].length : 1;
      let v = '';
      for (;;) {
        if (i >= s.length) { throw err('unterminated string'); }
        if (s[i] === "'") { if (s[i + 1] === "'") { v += "'"; i += 2; continue; } i++; break; }
        v += s[i++];
      }
      t.push({ k: 'lit', kind, v });
      continue;
    }
    const n = /^-?\d+(\.\d+)?([mMdDfFlL])?(?![A-Za-z_])/.exec(s.slice(i));
    if (n) { t.push({ k: 'lit', kind: 'number', v: Number(n[0].replace(/[mMdDfFlL]$/, '')) }); i += n[0].length; continue; }
    const w = /^[A-Za-z_][A-Za-z0-9_./]*/.exec(s.slice(i));
    if (w) { t.push({ k: 'word', v: w[0] }); i += w[0].length; continue; }
    throw err(`unexpected '${c}' at ${i}`);
  }
  return t;
}

const FUNCS = new Map<string, (...a: unknown[]) => unknown>(Object.entries({
  substringof: (a: unknown, b: unknown) => String(b ?? '').includes(String(a ?? '')),
  startswith: (a: unknown, b: unknown) => String(a ?? '').startsWith(String(b ?? '')),
  endswith: (a: unknown, b: unknown) => String(a ?? '').endsWith(String(b ?? '')),
  tolower: (a: unknown) => String(a ?? '').toLowerCase(),
  toupper: (a: unknown) => String(a ?? '').toUpperCase(),
  trim: (a: unknown) => String(a ?? '').trim(),
  length: (a: unknown) => String(a ?? '').length,
  indexof: (a: unknown, b: unknown) => String(a ?? '').indexOf(String(b ?? ''))
}));
const CMP = new Set(['eq', 'ne', 'gt', 'ge', 'lt', 'le']);

const norm = (v: unknown) => (typeof v === 'string' && /^\d+$/.test(v) ? v.replace(/^0+(?=\d)/, '') : v);
function compare(op: string, a: unknown, b: unknown): boolean {
  if (typeof a === 'string' && typeof b === 'string' && /^\d+$/.test(a) && /^\d+$/.test(b)) { a = BigInt(a); b = BigInt(b); } else { a = norm(a); b = norm(b); }
  if (a === undefined) { a = null; }
  if (b === undefined) { b = null; }
  switch (op) {
    case 'eq': return a === b;
    case 'ne': return a !== b;
    default: {
      if (a === null || b === null) { return false; }
      /* JavaScript's own ordering of the two values (strings, numbers, bigints, booleans), as the filter always did */
      const x = a as number, y = b as number;
      return op === 'gt' ? x > y : op === 'ge' ? x >= y : op === 'lt' ? x < y : x <= y;
    }
  }
}

/* props: Map name -> { type }; returns row => boolean */
export function compileFilter(text: string, props: ReadonlyMap<string, unknown>, typeName = ''): (row: Record<string, unknown>) => boolean {
  const toks = tokenize(text);
  let p = 0;
  const peek = (): Token | undefined => toks[p];
  const isWord = (w: string) => { const t = peek(); return t?.k === 'word' && t.v.toLowerCase() === w; };
  const expect = (k: string) => { if (peek()?.k !== k) { throw err(`expected '${k}'`); } p++; };

  const literal = (t: Extract<Token, { k: 'lit' }>): Expr => {
    switch (t.kind) {
      case 'string': { const v = t.v; return () => v; }
      case 'number': { const v = t.v; return () => v; }
      case 'datetime': case 'datetimeoffset': { const ms = parseDate(t.v); if (ms === undefined) { throw err(`bad date '${t.v}'`); } return () => ms; }
      case 'time': { const v = normTime(t.v); if (v === undefined) { throw err(`bad time '${t.v}'`); } return () => v; }
      case 'guid': { const v = t.v; return () => v.toLowerCase(); }
      default: throw err(`unsupported literal ${t.kind}`);
    }
  };
  function primary(): Expr {
    const t = peek();
    if (!t) { throw err('unexpected end'); }
    if (t.k === '(') { p++; const e = or(); expect(')'); return e; }
    if (t.k === 'lit') { p++; return literal(t); }
    if (t.k === 'word') {
      p++;
      const w = t.v;
      if (w === 'true') { return () => true; }
      if (w === 'false') { return () => false; }
      if (w === 'null') { return () => null; }
      if (peek()?.k === '(') {
        const f = FUNCS.get(w.toLowerCase());
        if (!f) { throw err(`function ${w} is not supported`); }
        p++;
        const args: Expr[] = [];
        if (peek()?.k !== ')') { args.push(or()); while (peek()?.k === ',') { p++; args.push(or()); } }
        expect(')');
        return row => f(...args.map(a => a(row)));
      }
      if (w.includes('/')) { throw err(`navigation path ${w} is not supported in $filter`); }
      const prop = props.get(w);
      if (!prop) { throw new ODataError(400, '/IWBEP/CM_MGW_RT/021', `Property '${w}' not found in type '${typeName}'`); }
      return row => row[w];
    }
    throw err(`unexpected '${t.k}'`);
  }
  function cmp(): Expr {
    const left = primary();
    const t = peek();
    if (t?.k === 'word' && CMP.has(t.v.toLowerCase())) {
      p++;
      const op = t.v.toLowerCase();
      const right = primary();
      return row => compare(op, left(row), right(row));
    }
    return left;
  }
  function not(): Expr { if (isWord('not')) { p++; const e = not(); return row => !e(row); } return cmp(); }
  function and(): Expr { let l = not(); while (isWord('and')) { p++; const a = l, b = not(); l = row => !!a(row) && !!b(row); } return l; }
  function or(): Expr { let l = and(); while (isWord('or')) { p++; const a = l, b = and(); l = row => !!a(row) || !!b(row); } return l; }

  const e = or();
  const rest = toks[p];
  if (rest) { throw err(`unexpected '${'v' in rest ? rest.v || rest.k : rest.k}'`); }
  return row => !!e(row);
}

/* a key predicate: ('x') or (A='x',B=2) -> { name: canonical } (names resolved against the key list) */
export function parseKey(text: string, keys: readonly string[]): Record<string, unknown> {
  const vals: Record<string, unknown> = {};
  const lit = (t: Token | undefined): unknown => {
    if (!t || t.k !== 'lit') { throw new ODataError(400, '/IWBEP/CM_MGW_RT/020', `Invalid key predicate (${text})`); }
    if (t.kind === 'datetime' || t.kind === 'datetimeoffset') {
      const ms = parseDate(t.v);
      if (ms === undefined) { throw new ODataError(400, '/IWBEP/CM_MGW_RT/020', `Invalid key predicate (${text})`); }
      return ms;
    }
    return t.kind === 'guid' ? t.v.toLowerCase() : t.v;
  };
  if (!/^\s*[A-Za-z_]\w*\s*=/.test(text)) {
    if (keys.length !== 1) { throw new ODataError(400, '/IWBEP/CM_MGW_RT/020', `The key predicate (${text}) must name all ${keys.length} key properties: ${keys.join(', ')}`); }
    const toks = tokenize(text);
    if (toks.length !== 1) { throw new ODataError(400, '/IWBEP/CM_MGW_RT/020', `Invalid key predicate (${text})`); }
    vals[keys[0] as string] = lit(toks[0]);
    return vals;
  }
  /* named keys: split on commas outside quotes */
  const parts: string[] = [];
  let cur = '', q = false;
  for (const ch of text) {
    if (ch === "'") { q = !q; }
    if (ch === ',' && !q) { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  parts.push(cur);
  for (const part of parts) {
    const i = part.indexOf('=');
    if (i < 0) { throw new ODataError(400, '/IWBEP/CM_MGW_RT/020', `Invalid key predicate (${text})`); }
    const name = part.slice(0, i).trim();
    if (!keys.includes(name)) { throw new ODataError(400, '/IWBEP/CM_MGW_RT/020', `'${name}' is not a key property (keys: ${keys.join(', ')})`); }
    vals[name] = lit(tokenize(part.slice(i + 1).trim())[0]);
  }
  for (const k of keys) { if (!(k in vals)) { throw new ODataError(400, '/IWBEP/CM_MGW_RT/020', `Key property '${k}' is missing in (${text})`); } }
  return vals;
}
export const keyEquals = (a: unknown, b: unknown): boolean => compare('eq', a, b);
