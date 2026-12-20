/*
 * expr.ts — the expression language used inside plant profiles (contracts/profile.schema.json).
 *
 * One implementation, shared by the validator (parse-only) and the sim engine (compile + evaluate),
 * so a profile that validates is a profile the engine can run. Deliberately tiny and closed:
 * no property access beyond the context object, no assignment, no user-defined functions, no
 * prototype walking — a profile is data, and data must not be able to execute code.
 *
 * Grammar (precedence low → high):
 *   ternary     a ? b : c
 *   or          a || b      (also: or)
 *   and         a && b      (also: and)
 *   equality    == !=
 *   compare     < <= > >=
 *   additive    + -
 *   multiply    * / %
 *   unary       - ! not
 *   power       a ^ b       (right associative)
 *   primary     number | 'string' | "string" | true | false | null | ident(.ident)* | fn(args) | ( expr )
 *
 * Identifiers resolve against the evaluation context; dotted paths walk own properties only.
 * Unknown identifiers evaluate to undefined → treated as 0 in arithmetic (NaN is never produced
 * silently: the engine counts and reports evaluation NaNs per signal).
 *
 * Context names the engine provides are listed in contracts/profile.md § Expression context.
 */

type Fn = (...args: number[]) => unknown;
/* rand / gauss: the seeded generators of the engine (signals, failure modes, machines pass their Rng's) */
export interface ExprRng { rand?: (() => number) | undefined; gauss?: ((mu?: number, sd?: number) => number) | undefined }
/* a compiled expression: evaluates against a context object (unknown names are undefined) */
export type Compiled = (ctx: unknown) => unknown;

export const FUNCTIONS: Record<string, Fn | null> = {
  min: Math.min, max: Math.max, abs: Math.abs, sqrt: Math.sqrt, exp: Math.exp, log: Math.log,
  pow: Math.pow, sin: Math.sin, cos: Math.cos, floor: Math.floor, ceil: Math.ceil, round: Math.round,
  clamp: (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x)),
  /* lerp(a, b, t): a + (b - a) * t */
  lerp: (a: number, b: number, t: number) => a + (b - a) * t,
  /* step(x, edge): 0 below edge, 1 at/above */
  step: (x: number, edge: number) => (x >= edge ? 1 : 0),
  /* rand() and gauss() are injected per evaluation from the engine's SEEDED rng (see compile()). */
  rand: null, gauss: null
};

const TOKEN = /\s*(?:(\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)|('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")|([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)|(\|\||&&|==|!=|<=|>=|[-+*/%^<>!?:(),]))/y;

type Token = { t: 'num'; v: number } | { t: 'str' | 'id' | 'op'; v: string };
/* the AST of parse() */
export type Ast =
  | { k: 'num'; v: number | null }
  | { k: 'str'; v: string }
  | { k: 'id'; path: string[] }
  | { k: 'call'; f: string; args: Ast[] }
  | { k: 'un'; op: '-' | '!'; e: Ast }
  | { k: 'bin'; op: string; l: Ast; r: Ast }
  | { k: 'tern'; c: Ast; a: Ast; b: Ast };

function tokenize(src: string): Token[] {
  const out: Token[] = [];
  TOKEN.lastIndex = 0;
  let i = 0;
  while (i < src.length) {
    if (/\s/.test(src[i]!)) { i++; continue; }
    TOKEN.lastIndex = i;
    const m = TOKEN.exec(src);
    if (!m || m.index !== i) { throw new SyntaxError('unexpected character at ' + i + ': ' + src.slice(i, i + 10)); }
    if (m[1] !== undefined) { out.push({ t: 'num', v: Number(m[1]) }); }
    else if (m[2] !== undefined) { out.push({ t: 'str', v: m[2].slice(1, -1).replace(/\\(.)/g, '$1') }); }
    else if (m[3] !== undefined) { out.push({ t: 'id', v: m[3] }); }
    else { out.push({ t: 'op', v: m[4]! }); }
    i = TOKEN.lastIndex;
  }
  return out;
}

/* Parse to a small AST: {k:'num'|'str'|'id'|'call'|'un'|'bin'|'tern', ...}. */
export function parse(src: unknown): Ast {
  if (typeof src !== 'string') { throw new TypeError('expression must be a string'); }
  const toks = tokenize(src);
  let p = 0;
  const peek = (): Token | undefined => toks[p];
  const isOp = (v: string): boolean => !!peek() && peek()!.t === 'op' && peek()!.v === v;
  const isWord = (v: string): boolean => !!peek() && peek()!.t === 'id' && peek()!.v === v;
  const expect = (v: string): void => { if (!isOp(v)) { throw new SyntaxError("expected '" + v + "' in: " + src); } p++; };

  const ternary = (): Ast => {
    const c = or();
    if (isOp('?')) { p++; const a = ternary(); expect(':'); const b = ternary(); return { k: 'tern', c, a, b }; }
    return c;
  };
  const binLevel = (next: () => Ast, ops: string[], words: Record<string, string> = {}) => (): Ast => {
    let l = next();
    for (;;) {
      const tk = peek();
      if (tk && tk.t === 'op' && ops.includes(tk.v)) { p++; l = { k: 'bin', op: tk.v, l, r: next() }; continue; }
      if (tk && tk.t === 'id' && words[tk.v]) { p++; const op = words[tk.v]!; l = { k: 'bin', op, l, r: next() }; continue; }
      return l;
    }
  };
  const unary = (): Ast => {
    if (isOp('-')) { p++; return { k: 'un', op: '-', e: unary() }; }
    if (isOp('!')) { p++; return { k: 'un', op: '!', e: unary() }; }
    if (isWord('not')) { p++; return { k: 'un', op: '!', e: unary() }; }
    return power();
  };
  const power = (): Ast => {
    const base = primary();
    if (isOp('^')) { p++; return { k: 'bin', op: '^', l: base, r: unary() }; }
    return base;
  };
  const primary = (): Ast => {
    const tk = toks[p++];
    if (!tk) { throw new SyntaxError('unexpected end of: ' + src); }
    if (tk.t === 'num') { return { k: 'num', v: tk.v }; }
    if (tk.t === 'str') { return { k: 'str', v: tk.v }; }
    if (tk.t === 'op' && tk.v === '(') { const e = ternary(); expect(')'); return e; }
    if (tk.t === 'id') {
      if (tk.v === 'true') { return { k: 'num', v: 1 }; }
      if (tk.v === 'false') { return { k: 'num', v: 0 }; }
      if (tk.v === 'null') { return { k: 'num', v: null }; }
      if (isOp('(')) {
        if (!(tk.v in FUNCTIONS)) { throw new SyntaxError('unknown function ' + tk.v + '() in: ' + src); }
        p++;
        const args: Ast[] = [];
        if (!isOp(')')) { do { args.push(ternary()); } while (isOp(',') && ++p); }
        expect(')');
        return { k: 'call', f: tk.v, args };
      }
      return { k: 'id', path: tk.v.split('.') };
    }
    throw new SyntaxError("unexpected '" + tk.v + "' in: " + src);
  };
  const mul = binLevel(unary, ['*', '/', '%']);
  const add = binLevel(mul, ['+', '-']);
  const cmp = binLevel(add, ['<', '<=', '>', '>=']);
  const eq = binLevel(cmp, ['==', '!=']);
  const and = binLevel(eq, ['&&'], { and: '&&' });
  const or = binLevel(and, ['||'], { or: '||' });

  const ast = ternary();
  if (p !== toks.length) { throw new SyntaxError("unexpected '" + toks[p]!.v + "' in: " + src); }
  return ast;
}

/* Every identifier path an expression reads — the validator checks them against the context list. */
export function identifiers(ast: Ast | null | undefined, out: Set<string> = new Set()): Set<string> {
  if (!ast) { return out; }
  if (ast.k === 'id') { out.add(ast.path.join('.')); }
  const n = ast as unknown as Record<string, Ast | undefined>;
  for (const key of ['l', 'r', 'e', 'c', 'a', 'b']) { if (n[key]) { identifiers(n[key], out); } }
  if (ast.k === 'call') { ast.args.forEach(a => identifiers(a, out)); }
  return out;
}

const own = Object.prototype.hasOwnProperty;
const lookup = (ctx: unknown, path: string[]): unknown => {
  let v = ctx;
  for (const k of path) {
    if (v === null || v === undefined || typeof v !== 'object' || !own.call(v, k)) { return undefined; }
    v = (v as Record<string, unknown>)[k];
  }
  return v;
};
/* arithmetic on what an expression read: null / undefined 0, booleans 1 / 0, anything else as is (JS operators coerce it) */
const num = (v: unknown): number => (v === undefined || v === null ? 0 : (typeof v === 'boolean' ? (v ? 1 : 0) : v as number));

/*
 * compile(src, { rand, gauss }) -> (ctx) => value
 * rand/gauss MUST be the engine's seeded generators so a run is reproducible from its seed.
 * Numbers are plain doubles; comparisons and logic return 1/0 so expressions compose
 * arithmetically (e.g. `running * speed`).
 */
export function compile(src: unknown, rng: ExprRng = {}): Compiled {
  const fns: Record<string, Fn | null> = { ...FUNCTIONS, rand: rng.rand || (() => { throw new Error('rand() needs the seeded rng'); }), gauss: rng.gauss || (() => { throw new Error('gauss() needs the seeded rng'); }) };
  const build = (n: Ast): Compiled => {
    switch (n.k) {
      case 'num': { const v = n.v; return () => v; }
      case 'str': { const v = n.v; return () => v; }
      case 'id': { const path = n.path; return ctx => lookup(ctx, path); }
      case 'call': { const f = fns[n.f] as Fn; const a = n.args.map(build); return ctx => f(...a.map(x => num(x(ctx)))); }
      case 'un': { const e = build(n.e); return n.op === '-' ? ctx => -num(e(ctx)) : ctx => (e(ctx) ? 0 : 1); }
      case 'tern': { const c = build(n.c), a = build(n.a), b = build(n.b); return ctx => (num(c(ctx)) ? a(ctx) : b(ctx)); }
      case 'bin': {
        const l = build(n.l), r = build(n.r);
        switch (n.op) {
          case '+': return ctx => num(l(ctx)) + num(r(ctx));
          case '-': return ctx => num(l(ctx)) - num(r(ctx));
          case '*': return ctx => num(l(ctx)) * num(r(ctx));
          case '/': return ctx => num(l(ctx)) / num(r(ctx));
          case '%': return ctx => num(l(ctx)) % num(r(ctx));
          case '^': return ctx => Math.pow(num(l(ctx)), num(r(ctx)));
          case '<': return ctx => (num(l(ctx)) < num(r(ctx)) ? 1 : 0);
          case '<=': return ctx => (num(l(ctx)) <= num(r(ctx)) ? 1 : 0);
          case '>': return ctx => (num(l(ctx)) > num(r(ctx)) ? 1 : 0);
          case '>=': return ctx => (num(l(ctx)) >= num(r(ctx)) ? 1 : 0);
          /* == / != compare strings as strings (state == 'Running'), everything else numerically */
          case '==': return ctx => { const a = l(ctx), b = r(ctx); return (typeof a === 'string' || typeof b === 'string' ? a === b : num(a) === num(b)) ? 1 : 0; };
          case '!=': return ctx => { const a = l(ctx), b = r(ctx); return (typeof a === 'string' || typeof b === 'string' ? a !== b : num(a) !== num(b)) ? 1 : 0; };
          case '&&': return ctx => (num(l(ctx)) && num(r(ctx)) ? 1 : 0);
          case '||': return ctx => (num(l(ctx)) || num(r(ctx)) ? 1 : 0);
        }
        break;
      }
    }
    throw new Error('bad node ' + JSON.stringify(n));
  };
  return build(parse(String(src)));
}

/* A numeric profile field may be a literal number or an expression string. */
export function compileValue(v: unknown, rng?: ExprRng): Compiled {
  if (typeof v === 'number') { return () => v; }
  return compile(v, rng);
}
