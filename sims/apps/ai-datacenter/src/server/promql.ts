/*
 * promql.ts: the subset of PromQL the simulated Prometheus answers (instant queries only).
 *
 *   selector     metric_name{label="v", label!="v", label=~"re", label!~"re"}   or   {__name__=~"a|b"}
 *   aggregation  sum | avg | min | max | count  [by | without (l1, l2)] ( expr )   (the clause may also follow)
 *   topk / bottomk (k, expr)
 * Anything else is a parse error ("bad_data"), as Prometheus answers an unsupported query.
 */
import vm from 'node:vm';

const AGG = new Set(['sum', 'avg', 'min', 'max', 'count']);

export class PromQLError extends Error {}
export class PromQLTimeout extends Error {}

/* a JavaScript regex can backtrack for minutes where Prometheus' RE2 cannot: a query is stopped after this long */
const TIMEOUT_MS = 250;
export function query(q: string, series: readonly Series[]): Row[] {
  /* vm: the only way to stop synchronous code */
  try { return vm.runInNewContext('run()', { run: () => evaluate(parse(q), series) }, { timeout: TIMEOUT_MS }) as Row[]; } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') { throw new PromQLTimeout('query timed out in expression evaluation'); }
    throw e;
  }
}

type Token = { t: 'id' | 'str' | 'op'; v: string } | { t: 'num'; v: number };
export type MatchOp = '=' | '!=' | '=~' | '!~';
export interface Matcher { l: string; op: MatchOp; v: string; re?: RegExp | null }
export interface Selector { matchers: Matcher[] }
export interface Aggregation { agg: string; mod: { m: string; labels: string[] } | null; inner: Ast; k: number | null }
export type Ast = Selector | Aggregation;
export type Labels = Record<string, string>;
export interface Series { labels: Labels; value: number }
export interface Row { metric: Labels; value: number }

function tokenize(s: string): Token[] {
  const out: Token[] = [];
  const re = /\s*(?:([A-Za-z_:][A-Za-z0-9_:]*)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(=~|!~|!=|=|[{}(),])|(\d+(?:\.\d+)?))/y;
  let m: RegExpExecArray | null; re.lastIndex = 0;
  while (re.lastIndex < s.length) {
    if (/^\s*$/.test(s.slice(re.lastIndex))) { break; }
    m = re.exec(s);
    if (!m) { throw new PromQLError(`unexpected character at position ${re.lastIndex}: ${JSON.stringify(s.slice(re.lastIndex, re.lastIndex + 10))}`); }
    if (m[1]) { out.push({ t: 'id', v: m[1] }); }
    else if (m[2]) { out.push({ t: 'str', v: m[2].slice(1, -1).replace(/\\(.)/g, '$1') }); }
    else if (m[3]) { out.push({ t: 'op', v: m[3] }); }
    else { out.push({ t: 'num', v: +m[4]! }); }
  }
  return out;
}

export function parse(q: unknown): Ast {
  const tk = tokenize(String(q || ''));
  let i = 0;
  const peek = (): Token | undefined => tk[i], next = (): Token | undefined => tk[i++];
  const expect = (v: string): Token => { const x = next(); if (!x || x.v !== v) { throw new PromQLError(`expected "${v}"${x ? ' but got ' + JSON.stringify(x.v) : ' at end of input'}`); } return x; };
  const labels = (): string[] => { expect('('); const ls: string[] = []; while (peek() && peek()!.v !== ')') { const x = next()!; if (x.t !== 'id') { throw new PromQLError('expected a label name'); } ls.push(x.v); if (peek()?.v === ',') { next(); } } expect(')'); return ls; };
  function expr(): Ast {
    const x = peek();
    if (!x) { throw new PromQLError('empty query'); }
    if (x.t === 'id' && (AGG.has(x.v) || x.v === 'topk' || x.v === 'bottomk') && (tk[i + 1]?.v === '(' || tk[i + 1]?.v === 'by' || tk[i + 1]?.v === 'without')) {
      next();
      let mod: Aggregation['mod'] = null;
      if (peek()?.v === 'by' || peek()?.v === 'without') { const m = next()!.v as string; mod = { m, labels: labels() }; }
      expect('(');
      let k: number | null = null;
      if (x.v === 'topk' || x.v === 'bottomk') { const n = next(); if (n?.t !== 'num') { throw new PromQLError(x.v + ' needs a number first'); } k = n.v; expect(','); }
      const inner = expr();
      expect(')');
      if (!mod && (peek()?.v === 'by' || peek()?.v === 'without')) { const m = next()!.v as string; mod = { m, labels: labels() }; }
      return { agg: x.v, mod, inner, k };
    }
    let name: string | null = null;
    if (x.t === 'id') { name = x.v; next(); }
    const matchers: Matcher[] = [];
    if (peek()?.v === '{') {
      next();
      while (peek() && peek()!.v !== '}') {
        const l = next()!; if (l.t !== 'id') { throw new PromQLError('expected a label name in the selector'); }
        const op = next(); if (!(['=', '!=', '=~', '!~'] as unknown[]).includes(op?.v)) { throw new PromQLError('expected a label matcher operator'); }
        const opv = op!.v as MatchOp;
        const v = next(); if (v?.t !== 'str') { throw new PromQLError('expected a quoted label value'); }
        let re: RegExp | null = null;
        if (opv.includes('~')) { try { re = new RegExp('^(?:' + v.v + ')$'); } catch (e) { throw new PromQLError('bad regex: ' + (e as Error).message); } }
        matchers.push({ l: l.v, op: opv, v: v.v, re });
        if (peek()?.v === ',') { next(); }
      }
      expect('}');
    }
    if (!name && !matchers.length) { throw new PromQLError(`unsupported query near ${JSON.stringify(x.v)}`); }
    if (name) { matchers.unshift({ l: '__name__', op: '=', v: name }); }
    if (!matchers.some(m => (m.op === '=' && m.v !== '') || (m.op === '=~' && !m.re!.test('')))) { throw new PromQLError('vector selector must contain at least one non-empty matcher'); }
    return { matchers };
  }
  const e = expr();
  if (i < tk.length) { throw new PromQLError(`unexpected ${JSON.stringify(tk[i]!.v)} after the expression`); }
  return e;
}

const match = (m: Matcher, labels: Labels): boolean => {
  const v = Object.hasOwn(labels, m.l) ? labels[m.l]! : '';
  switch (m.op) { case '=': return v === m.v; case '!=': return v !== m.v; case '=~': return m.re!.test(v); default: return !m.re!.test(v); }
};

/* series: [{ labels: {__name__, ...}, value: number }] → [{ metric, value }] */
export function evaluate(ast: Ast, series: readonly Series[]): Row[] {
  if ('matchers' in ast) { return series.filter(s => ast.matchers.every(m => match(m, s.labels))).map(s => ({ metric: { ...s.labels }, value: s.value })); }
  const rows = evaluate(ast.inner, series);
  if (ast.agg === 'topk' || ast.agg === 'bottomk') {
    const sorted = [...rows].sort((a, b) => (ast.agg === 'topk' ? b.value - a.value : a.value - b.value));
    return sorted.slice(0, Math.max(0, Math.floor(ast.k as number)));
  }
  const groups = new Map<string, { metric: Labels; vals: number[] }>();
  for (const r of rows) {
    const key: Labels = {};
    if (ast.mod?.m === 'by') { for (const l of ast.mod.labels) { if (Object.hasOwn(r.metric, l)) { key[l] = r.metric[l]!; } } }
    else if (ast.mod?.m === 'without') { for (const [l, v] of Object.entries(r.metric)) { if (l !== '__name__' && !ast.mod.labels.includes(l)) { key[l] = v; } } }
    const k = JSON.stringify(Object.entries(key).sort());
    const g = groups.get(k) || { metric: key, vals: [] };
    g.vals.push(r.value); groups.set(k, g);
  }
  return [...groups.values()].map(g => {
    const v = g.vals;
    const value = ast.agg === 'sum' ? v.reduce((a, b) => a + b, 0) : ast.agg === 'avg' ? v.reduce((a, b) => a + b, 0) / v.length : ast.agg === 'min' ? Math.min(...v) : ast.agg === 'max' ? Math.max(...v) : v.length;
    return { metric: g.metric, value };
  });
}

/* Prometheus formats sample values as strings; NaN / Inf as "NaN", "+Inf", "-Inf" */
export const promValue = (v: number): string => (Number.isNaN(v) ? 'NaN' : v === Infinity ? '+Inf' : v === -Infinity ? '-Inf' : String(v));
