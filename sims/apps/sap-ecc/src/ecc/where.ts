/*
 * The WHERE clause of RFC_READ_TABLE (OPTIONS lines joined), as dynamic Open SQL accepts it:
 *   FIELD op literal       op: = EQ <> NE > GT < LT >= GE <= LE
 *   FIELD [NOT] LIKE 'A%'  FIELD [NOT] IN ('A', 'B')   FIELD [NOT] BETWEEN 'A' AND 'B'
 *   AND / OR / NOT / ( )   literals in single quotes ('' for a quote) or plain numbers
 * Compiles to a predicate over a row; throws Error on anything else (the FM turns that into
 * OPTION_NOT_VALID). Values compare as the database would: character fields as text (so NUMC and
 * material numbers need their leading zeros), packed fields as numbers.
 */
import type { Field, Row } from './ddic.ts';

type Op = 'EQ' | 'NE' | 'GT' | 'LT' | 'GE' | 'LE';
const OPS: Readonly<Record<string, Op>> = { '=': 'EQ', EQ: 'EQ', '<>': 'NE', NE: 'NE', '>': 'GT', GT: 'GT', '<': 'LT', LT: 'LT', '>=': 'GE', GE: 'GE', '<=': 'LE', LE: 'LE', '=>': 'GE', '=<': 'LE' };

interface Token { t: string; v?: string | undefined; num?: boolean }
export type Predicate = (r: Row) => boolean;

function tokenize(s: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i] ?? '';
    if (/\s/.test(c)) { i++; continue; }
    if (c === "'") {
      let v = ''; i++;
      for (;;) {
        if (i >= s.length) { throw new Error('unterminated literal'); }
        if (s[i] === "'") { if (s[i + 1] === "'") { v += "'"; i += 2; continue; } i++; break; }
        v += s[i++];
      }
      out.push({ t: 'lit', v }); continue;
    }
    if (c === '(' || c === ')' || c === ',') { out.push({ t: c }); i++; continue; }
    const two = s.slice(i, i + 2);
    if (['<>', '>=', '<=', '=>', '=<'].includes(two)) { out.push({ t: 'op', v: OPS[two] }); i += 2; continue; }
    if ('=<>'.includes(c)) { out.push({ t: 'op', v: OPS[c] }); i++; continue; }
    const m = /^[A-Za-z0-9_~\-.]+/.exec(s.slice(i));
    if (!m) { throw new Error(`unexpected '${c}'`); }
    const w = m[0]; i += w.length;
    if (/^-?\d+(\.\d+)?$/.test(w)) { out.push({ t: 'lit', v: w, num: true }); continue; }
    const W = w.toUpperCase();
    if (OPS[W]) { out.push({ t: 'op', v: OPS[W] }); continue; }
    if (['AND', 'OR', 'NOT', 'LIKE', 'IN', 'BETWEEN', 'IS', 'NULL'].includes(W)) { out.push({ t: W }); continue; }
    out.push({ t: 'id', v: W });
  }
  return out;
}

export function compileWhere(text: string, fields: readonly Field[]): Predicate {
  const toks = tokenize(text || '');
  if (!toks.length) { return () => true; }
  const byName: Readonly<Record<string, Field>> = Object.fromEntries(fields.map(f => [f.name, f]));
  let p = 0;
  const peek = (): Token | undefined => toks[p], next = (): Token | undefined => toks[p++];
  const expect = (t: string): Token => { const x = next(); if (!x || x.t !== t) { throw new Error(`expected ${t}`); } return x; };

  const value = (f: Field, tok: Token | undefined): string | number => {
    if (!tok || tok.t !== 'lit') { throw new Error('literal expected'); }
    const v = tok.v ?? '';
    return f.type === 'P' || f.type === 'I' ? +v : v.replace(/\s+$/, '');
  };
  const cmp = (f: Field, a: unknown, b: string | number): number => (f.type === 'P' || f.type === 'I' ? (+(a as number)) - (+b) : (String(a).replace(/\s+$/, '') < (b as string) ? -1 : String(a).replace(/\s+$/, '') > (b as string) ? 1 : 0));

  const cond = (): Predicate => {
    const t = next();
    if (!t) { throw new Error('condition expected'); }
    if (t.t === 'NOT') { const c = cond(); return (r: Row) => !c(r); }
    if (t.t === '(') { const e = or(); expect(')'); return e; }
    if (t.t !== 'id') { throw new Error('field name expected'); }
    const tv = t.v ?? '';
    const name = tv.includes('~') ? tv.split('~').pop() ?? '' : tv;
    const f = byName[name];
    if (!f) { throw new Error(`unknown field ${t.v}`); }
    let neg = false;
    if (peek()?.t === 'NOT') { next(); neg = true; }
    const o = next();
    if (!o) { throw new Error('operator expected'); }
    let fn: Predicate;
    if (o.t === 'op') {
      const v = value(f, next());
      const tests: Readonly<Record<string, (x: number) => boolean>> = { EQ: x => x === 0, NE: x => x !== 0, GT: x => x > 0, LT: x => x < 0, GE: x => x >= 0, LE: x => x <= 0 };
      const c = tests[o.v ?? ''];
      fn = r => c!(cmp(f, r[f.name], v));
    } else if (o.t === 'LIKE') {
      const pat = value(f, next());
      /* LIKE on a packed / integer field: as before, the number has no replace() and the clause is refused */
      if (typeof pat !== 'string') { throw new TypeError('pat.replace is not a function'); }
      const rx = new RegExp('^' + pat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.') + '$', 's');
      fn = r => rx.test(String(r[f.name]).replace(/\s+$/, ''));
    } else if (o.t === 'IN') {
      expect('(');
      const vals = [value(f, next())];
      while (peek()?.t === ',') { next(); vals.push(value(f, next())); }
      expect(')');
      fn = r => vals.some(v => cmp(f, r[f.name], v) === 0);
    } else if (o.t === 'BETWEEN') {
      const lo = value(f, next()); expect('AND'); const hi = value(f, next());
      fn = r => cmp(f, r[f.name], lo) >= 0 && cmp(f, r[f.name], hi) <= 0;
    } else if (o.t === 'IS') {
      if (peek()?.t === 'NOT') { next(); neg = !neg; }
      expect('NULL');
      fn = () => false;
    } else { throw new Error('operator expected'); }
    return neg ? (r: Row) => !fn(r) : fn;
  };
  const and = (): Predicate => { let l = cond(); while (peek()?.t === 'AND') { next(); const a = l, b = cond(); l = r => a(r) && b(r); } return l; };
  const or = (): Predicate => { let l = and(); while (peek()?.t === 'OR') { next(); const a = l, b = and(); l = r => a(r) || b(r); } return l; };
  const e = or();
  if (p < toks.length) { throw new Error(`unexpected ${toks[p]?.v || toks[p]?.t}`); }
  return e;
}
