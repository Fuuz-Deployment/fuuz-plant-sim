/*
 * How cppagent 2.8.0.6 reads an SHDR line: an independent port of its pipeline, used to check what our adapter sends.
 * Source, github.com/mtconnect/cppagent @ v2.8.0.6 (commit 1ccb55cf6572952737f3c9c3a99485c87cf0e992, Apache-2.0):
 *   src/mtconnect/pipeline/shdr_tokenizer.hpp      ShdrTokenizer::tokenize      (fields, quoting, escapes, trimming)
 *   src/mtconnect/pipeline/timestamp_extractor.hpp ParseTimestamp               (first field, "%FT%T", @duration)
 *   src/mtconnect/pipeline/shdr_token_mapper.cpp   mapTokensToDataItem, zipProperties, s_condition / s_message /
 *                                                  s_sample / s_threeSpaceSample / s_event requirements, unavailable()
 * Only the parts our adapter can exercise (no assets, tables, data sets, time series, alarms, reset triggers).
 */

/* ShdrTokenizer::tokenize */
export function tokenize(data) {
  const tokens = [];
  let i = 0;
  let copied = false;   /* as in cppagent, declared once per line: a backslash in one quoted field marks later ones too */
  const n = data.length;
  const ws = c => c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === '\v' || c === '\f';
  while (i < n) {
    while (i < n && ws(data[i])) { i++; }
    let token = null;
    if (data[i] === '"') {
      /* quoted: a backslash drops itself and protects the next char; an unescaped | stops the scan; a quote followed
         (after spaces) by | or the end is the closing quote; any other quote stops the scan. Without a closing quote:
         if a backslash was seen the field is re-read raw from the opening quote, else it is the text after the
         opening quote up to where the scan stopped (and a stray quote is skipped). */
      const orig = i;
      let j = i + 1, out = '', end = -1;
      while (j < n) {
        const c = data[j];
        if (c === '\\') { copied = true; if (j + 1 < n) { out += data[j + 1]; j += 2; } else { j++; } continue; }
        if (c === '|') { break; }
        if (c === '"') {
          let k = j + 1; while (k < n && ws(data[k])) { k++; }
          if (k >= n || data[k] === '|') { if (end < 0) { end = out.length; } j++; continue; }
          break;
        }
        out += c; j++;
      }
      if (end >= 0) { token = out.slice(0, end); i = j; } else if (copied) {
        let k = orig; while (k < n && data[k] !== '|') { k++; }
        token = data.slice(orig, k); i = k;
      } else { token = out; i = j; }
      token = token.replace(/[ \t\r\n\v\f]+$/, '');
      if (end < 0 && !copied && data[i] === '"') { tokens.push(token); i++; continue; }
    } else {
      let k = i; while (k < n && data[k] !== '|') { k++; }
      token = data.slice(i, k).replace(/[ \t\r\n\v\f]+$/, ''); i = k;
    }
    tokens.push(token);
    if (data[i] === '|' && i + 1 === n) { tokens.push(''); }
    if (i < n) { i++; }
  }
  return tokens;
}

/* ParseTimestamp (absolute form only): "%FT%T" with fractional seconds; an optional "@duration" suffix. */
export function parseTimestamp(tok) {
  const t = tok.replace(/@[-+.\dEe]+$/, '');
  if (!t.includes('T')) { return { ok: false, why: 'no T: cppagent would read a relative offset' }; }
  const m = t.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)(Z|[+-]\d{2}:?\d{2})?$/);
  if (!m) { return { ok: false, why: `not %FT%T: ${tok}` }; }
  return { ok: true, ms: Date.parse(t.endsWith('Z') || m[7] ? t : t + 'Z') };
}

const isUnavailable = s => s.toUpperCase() === 'UNAVAILABLE';
const DOUBLE = /^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*$/;

/* requirement list per data item (mapTokensToDataItem) */
function requirements(di) {
  if (di.category === 'CONDITION') { return ['level', 'nativeCode', 'nativeSeverity', 'qualifier', 'VALUE']; }
  if (di.category === 'EVENT' && di.type === 'MESSAGE') { return ['nativeCode', 'VALUE']; }
  return ['VALUE'];
}

/*
 * One SHDR data line → { timestamp, observations: [{ id, props, unavailable }], errors }.
 * byKey: Map(dataItem id or name → { id, category, type, threeSpace }).
 */
export function readLine(line, byKey) {
  const errors = [];
  const tokens = tokenize(line);
  const ts = parseTimestamp(tokens.shift() ?? '');
  if (!ts.ok) { errors.push(ts.why); }
  const observations = [];
  while (tokens.length) {
    const key = tokens.shift();
    const di = byKey.get(key);
    if (!di) { errors.push(`unknown data item key '${key}' (cppagent skips it and re-syncs on the next token)`); continue; }
    const props = {};
    for (const req of requirements(di)) {
      if (!tokens.length) { break; }
      const tok = tokens.shift();
      if (req === 'VALUE' || req === 'level') { if (isUnavailable(tok)) { continue; } } else if (tok === '') { continue; }
      if (req === 'VALUE' && di.category === 'SAMPLE') {
        const parts = di.threeSpace ? tok.trim().split(/\s+/) : [tok];
        if (!parts.every(p => DOUBLE.test(p))) { errors.push(`${key}: sample value '${tok}' does not convert to ${di.threeSpace ? 'a vector of doubles' : 'a double'} (cppagent drops it)`); continue; }
        if (di.threeSpace && parts.length !== 3) { errors.push(`${key}: three-space sample needs 3 values, got ${parts.length}`); }
      }
      if (req === 'level' && !/^(normal|warning|fault)$/i.test(tok)) { errors.push(`${key}: condition level '${tok}' is not NORMAL / WARNING / FAULT / UNAVAILABLE`); }
      props[req] = tok;
    }
    const unavailable = di.category === 'CONDITION' ? props.level === undefined : props.VALUE === undefined;
    observations.push({ id: di.id, props, unavailable });
  }
  return { timestamp: ts.ms, observations, errors };
}
