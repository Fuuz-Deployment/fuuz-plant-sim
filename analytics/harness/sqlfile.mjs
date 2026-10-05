/*
 * sqlfile.mjs — load an analytics/sql/*.sql file and bind its named parameters.
 *
 * Every SQL file declares its positional parameters in its header, one per line:
 *     -- @param $1 baseFrom  ISO-8601 … (free text)
 * The harness (and the Phase F edge flow) binds each name from the run context below and sends
 * the questdb driver's shape: { query, parameters: [{ value }] }. Values are always strings or
 * numbers; timestamps go as bare ISO strings (contracts/questdb-notes.md), epoch ms as numbers that
 * the SQL casts with `$n::long`.
 *
 * Run-context names (all derived from tEval and the stream window; see analytics/README.md):
 *   tEval        ISO  evaluation time = the window end of this run
 *   tEvalMs      ms   the same as epoch milliseconds
 *   windowStart  ISO  stream window start   windowEnd ISO stream window end
 *   baseFrom     ISO  tEval − 14 d (baseline horizon)
 *   weekFrom     ISO  tEval − 7 d
 *   recentFrom   ISO  tEval − 24 h
 */
const PARAM_RE = /^--\s*@param\s+\$(\d+)\s+([A-Za-z_][A-Za-z0-9_]*)/;

export function loadSql(text) {
  const params = [];
  for (const line of text.split('\n')) {
    const m = PARAM_RE.exec(line.trim());
    if (m) { params[Number(m[1]) - 1] = m[2]; }
  }
  for (let i = 0; i < params.length; i++) { if (!params[i]) { throw new Error('SQL parameter $' + (i + 1) + ' is not declared'); } }
  /* strip full-line comments (the questdb driver sends the text as is; keep it compact) */
  const body = text.split('\n').filter(l => !/^\s*--/.test(l)).join('\n').trim().replace(/;\s*$/, '');
  return { text: body, params };
}

const iso = ms => new Date(ms).toISOString();

/* the run context: every name a SQL file may declare */
export function runContext({ tEval, windowStart, windowEnd, baselineDays = 14 }) {
  const t = typeof tEval === 'number' ? tEval : Date.parse(tEval);
  const ws = windowStart === undefined ? t : (typeof windowStart === 'number' ? windowStart : Date.parse(windowStart));
  const we = windowEnd === undefined ? t : (typeof windowEnd === 'number' ? windowEnd : Date.parse(windowEnd));
  return {
    tEval: iso(t), tEvalMs: t,
    windowStart: iso(ws), windowEnd: iso(we), windowStartMs: ws, windowEndMs: we,
    baseFrom: iso(t - baselineDays * 86400000),
    weekFrom: iso(t - 7 * 86400000),
    recentFrom: iso(t - 86400000)
  };
}

/* → [{value}] in $n order (the questdb driver's `parameters`) */
export function bindParams(sql, ctxIn) {
  if (!sql.params.length) { return []; }
  const ctx = ctxIn.tEvalMs !== undefined || sql.params.every(n => n in ctxIn) ? ctxIn : runContext(ctxIn);
  return sql.params.map(name => {
    if (!(name in ctx)) { throw new Error('no value for SQL parameter ' + name); }
    return { value: ctx[name] };
  });
}
