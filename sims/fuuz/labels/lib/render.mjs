/*
 * render.mjs: an offline ZPL -> SVG preview for the subset the label formats use. No network, no fonts to load:
 * it runs in the screen (bundled as /zplRender.js) and in Node (the tests). It is a preview, not a printer:
 * Zebra font 0 is drawn with a condensed sans-serif and text widths are estimates; bars, boxes and positions are
 * in printer dots and exact.
 *
 *   renderZpl(zpl, { widthDots, heightDots, dpmm })  -> { svg, labels, items, diagnostics }
 *   code128(data, mode)                               -> { values, modules, text, errors }   (exported for tests)
 *
 * Commands drawn: ^XA ^XZ ^LH ^PW ^LL ^FO ^FT ^A0/^A<font> ^CF ^FB ^FD ^FS ^FH ^FR ^GB ^BY ^BC (Code 128 with the
 * >; >: >9 >5 >6 >7 >8 invocation codes) ^B3 (Code 39) ^FX. Ignored without a warning (printer settings): ^CI ^PQ
 * ^PR ^MD ^MN ^MM ^MT ^PO ^PM ^LR ^LS ^JU ^MU ^PA ^SZ ~SD ~TA ~JS. Anything else: drawn as nothing, with a warning.
 */

export const C128 = ['212222', '222122', '222221', '121223', '121322', '131222', '122213', '122312', '132212', '221213', '221312', '231212', '112232', '122132', '122231',
  '113222', '123122', '123221', '223211', '221132', '221231', '213212', '223112', '312131', '311222', '321122', '321221', '312212', '322112', '322211', '212123', '212321',
  '232121', '111323', '131123', '131321', '112313', '132113', '132311', '211313', '231113', '231311', '112133', '112331', '132131', '113123', '113321', '133121', '313121',
  '211331', '231131', '213113', '213311', '213131', '311123', '311321', '331121', '312113', '312311', '332111', '314111', '221411', '431111', '111224', '111422', '121124',
  '121421', '141122', '141221', '112214', '112412', '122114', '122411', '142112', '142211', '241211', '221114', '413111', '241112', '134111', '111242', '121142', '121241',
  '114212', '124112', '124211', '411212', '421112', '421211', '212141', '214121', '412121', '111143', '111341', '131141', '114113', '114311', '411113', '411311', '113141',
  '114131', '311141', '411131', '211412', '211214', '211232', '2331112'];
const START = { A: 103, B: 104, C: 105 };
const FNC1 = 102;

/* Code 128 values for ZPL ^BC data. mode N (default): the data may start with >; (C) >: (B) >9 (A) and switch with
   >5 >6 >7, >8 = FNC1; with no start code it is subset B throughout. mode A (^BC...,A): subsets chosen automatically
   (C for runs of 4+ digits). Checked bar for bar against zplr 0.3.0 (the Label Designer's renderer).
   text = the human-readable line (invocation codes removed). */
export function code128(data, mode = 'N') {
  const errors = [], values = [];
  let text = '';
  /* mode N with no start code: subset B, as a Zebra does (no automatic switch to C) */
  const s = mode !== 'A' && !/^>[;:9]/.test(String(data ?? '')) ? '>:' + String(data ?? '') : String(data ?? '');
  let i = 0, set = null;
  const explicit = mode !== 'A';
  const push = v => values.push(v);
  const valB = ch => { const c = ch.charCodeAt(0); return c >= 32 && c <= 127 ? c - 32 : null; };
  const valA = ch => { const c = ch.charCodeAt(0); return c >= 32 && c <= 95 ? c - 32 : c < 32 ? c + 64 : null; };
  if (explicit) {
    set = { ';': 'C', ':': 'B', '9': 'A' }[s[1]]; push(START[set]); i = 2;
    while (i < s.length) {
      if (s[i] === '>' && i + 1 < s.length) {
        const k = s[i + 1];
        if (k === '8') { push(FNC1); i += 2; continue; }
        if (k === '5' && set !== 'C') { push(99); set = 'C'; i += 2; continue; }
        if (k === '6' && set !== 'B') { push(100); set = 'B'; i += 2; continue; }
        if (k === '7' && set !== 'A') { push(101); set = 'A'; i += 2; continue; }
        if (k === '0') { if (set !== 'C') { push(valB('>') ?? 0); text += '>'; } i += 2; continue; }
      }
      if (set === 'C') {
        if (/^\d\d/.test(s.slice(i, i + 2))) { push(+s.slice(i, i + 2)); text += s.slice(i, i + 2); i += 2; continue; }
        errors.push(`subset C needs digit pairs: "${s.slice(i, i + 4)}" at ${i}`); i++; continue;
      }
      const v = set === 'A' ? valA(s[i]) : valB(s[i]);
      if (v === null) { errors.push(`character ${JSON.stringify(s[i])} is not in subset ${set}`); } else { push(v); text += s[i]; }
      i++;
    }
  } else {
    /* automatic: C for runs of 4+ digits (whole pairs), else B */
    const digitsAt = k => { let n = 0; while (k + n < s.length && /\d/.test(s[k + n])) { n++; } return n; };
    const lead = digitsAt(0);
    set = lead >= 4 || (lead === s.length && lead >= 2 && lead % 2 === 0) ? 'C' : 'B';
    push(START[set]);
    while (i < s.length) {
      const run = digitsAt(i);
      if (set === 'C') {
        if (run >= 2) { push(+s.slice(i, i + 2)); text += s.slice(i, i + 2); i += 2; continue; }
        push(100); set = 'B'; continue;
      }
      if (run >= 6 || (run >= 4 && run === s.length - i)) {
        if (run % 2) { const v = valB(s[i]); push(v); text += s[i]; i++; }
        push(99); set = 'C'; continue;
      }
      const v = valB(s[i]);
      if (v === null) { errors.push(`character ${JSON.stringify(s[i])} cannot be encoded in Code 128 B`); } else { push(v); text += s[i]; }
      i++;
    }
  }
  let sum = values[0] ?? 0;
  for (let k = 1; k < values.length; k++) { sum += values[k] * k; }
  const check = sum % 103;
  const all = [...values, check, 106];
  const modules = all.map(v => C128[v]).join('');
  return { values: all, modules, text, errors };
}

/* Code 39: narrow 1, wide = ratio; * start/stop */
const C39 = { '0': 'nnnwwnwnn', '1': 'wnnwnnnnw', '2': 'nnwwnnnnw', '3': 'wnwwnnnnn', '4': 'nnnwwnnnw', '5': 'wnnwwnnnn', '6': 'nnwwwnnnn', '7': 'nnnwnnwnw', '8': 'wnnwnnwnn',
  '9': 'nnwwnnwnn', A: 'wnnnnwnnw', B: 'nnwnnwnnw', C: 'wnwnnwnnn', D: 'nnnnwwnnw', E: 'wnnnwwnnn', F: 'nnwnwwnnn', G: 'nnnnnwwnw', H: 'wnnnnwwnn', I: 'nnwnnwwnn', J: 'nnnnwwwnn',
  K: 'wnnnnnnww', L: 'nnwnnnnww', M: 'wnwnnnnwn', N: 'nnnnwnnww', O: 'wnnnwnnwn', P: 'nnwnwnnwn', Q: 'nnnnnnwww', R: 'wnnnnnwwn', S: 'nnwnnnwwn', T: 'nnnnwnwwn', U: 'wwnnnnnnw',
  V: 'nwwnnnnnw', W: 'wwwnnnnnn', X: 'nwnnwnnnw', Y: 'wwnnwnnnn', Z: 'nwwnwnnnn', '-': 'nwnnnnwnw', '.': 'wwnnnnwnn', ' ': 'nwwnnnwnn', '$': 'nwnwnwnnn', '/': 'nwnwnnnwn',
  '+': 'nwnnnwnwn', '%': 'nnnwnwnwn', '*': 'nwnnwnwnn' };

const IGNORED = new Set(['CI', 'PQ', 'PR', 'MD', 'MN', 'MM', 'MT', 'PO', 'PM', 'LR', 'LS', 'JU', 'MU', 'PA', 'SZ', 'SD', 'TA', 'JS', 'FX', 'XA', 'XZ', 'FS']);

/* split into commands: { cmd: "FO", font?, params: "..." }; ^FD data runs to the next ^ (^FS) */
export function tokenize(zpl) {
  const out = [];
  const s = String(zpl ?? '');
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c !== '^' && c !== '~') { i++; continue; }
    let cmd = s.slice(i + 1, i + 3).toUpperCase();
    let j = i + 3, font = null;
    if (cmd[0] === 'A' && cmd !== 'A@') { font = s[i + 2]; cmd = 'A'; }
    let end;
    if (cmd === 'FD' || cmd === 'FX') { end = s.indexOf('^', j); if (end < 0) { end = s.length; } }
    else { end = j; while (end < s.length && s[end] !== '^' && s[end] !== '~') { end++; } }
    out.push({ prefix: c, cmd, font, params: cmd === 'FD' ? s.slice(j, end) : s.slice(j, end).replace(/[\r\n]+/g, ''), at: i });
    i = end;
  }
  return out;
}

const xml = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const int = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : d; };
/* the most characters drawn as bars: more never fit a label */
const MAX_BARCODE = 255;
const UTF8 = new TextDecoder('utf-8', { fatal: true });
/* ^FH: each run of <indicator>hh is the bytes of UTF-8 text (^CI28), else one character per byte */
function unhex(data, ind) {
  if (!ind) { return data; }
  return data.replace(new RegExp(`(?:${ind.replace(/[^\w\s]/g, '\\$&')}[0-9A-Fa-f]{2})+`, 'g'), run => {
    const bytes = Uint8Array.from({ length: run.length / 3 }, (_, i) => parseInt(run.slice(i * 3 + 1, i * 3 + 3), 16));
    try { return UTF8.decode(bytes); } catch { return Array.from(bytes, c => String.fromCharCode(c)).join(''); }
  });
}
/* rough advance width of font 0 per character, as a share of the character width w */
const ADV = 0.62;

export function renderZpl(zpl, stock = {}) {
  const dpmm = stock.dpmm || 8;
  let W = stock.widthDots || 812, H = stock.heightDots || 1218;
  const diagnostics = [], items = [];
  const warn = (at, message) => diagnostics.push({ severity: 'warning', at, message });
  const toks = tokenize(zpl);
  let labels = 0, home = [0, 0], font = { name: '0', h: 30, w: 30 }, by = { w: 2, r: 3, h: 10 * dpmm };
  let f = null;
  const fresh = () => ({ x: 0, y: 0, baseline: false, font: null, fb: null, fh: null, reverse: false, barcode: null, data: null });
  const parts = [];
  const flush = () => {
    if (!f) { return; }
    const x = f.x + home[0], y = f.y + home[1], rev = f.reverse;
    const fill = rev ? 'fill="#fff" style="mix-blend-mode:difference"' : 'fill="#000"';
    if (f.box) {
      /* a box whose border meets in the middle is a filled block (Zebra draws it that way) */
      const b = f.box, rr = b.r ? Math.round(Math.min(b.w, b.h) * b.r / 16) : 0, solid = b.t * 2 >= Math.min(b.w, b.h);
      const paint = rev ? fill : `fill="${b.color}"`;
      parts.push(solid
        ? `<rect x="${x}" y="${y}" width="${b.w}" height="${b.h}" rx="${rr}" ${paint}/>`
        : `<rect x="${x + b.t / 2}" y="${y + b.t / 2}" width="${b.w - b.t}" height="${b.h - b.t}" rx="${rr}" fill="none" stroke="${rev ? '#fff' : b.color}" stroke-width="${b.t}"${rev ? ' style="mix-blend-mode:difference"' : ''}/>`);
      items.push({ kind: 'box', x, y, width: b.w, height: b.h, thickness: b.t });
      if (x + b.w > W + 1 || y + b.h > H + 1) { warn(f.at, `box at ${x},${y} runs past the label (${b.w} x ${b.h} dots)`); }
    }
    if (f.data === null) { f = null; return; }
    if (f.barcode) {
      const b = f.barcode, h = b.h || by.h, mw = Math.max(1, by.w);
      if (f.data.length > MAX_BARCODE) { warn(f.at, `barcode of ${f.data.length} characters: only the first ${MAX_BARCODE} are drawn`); f.data = f.data.slice(0, MAX_BARCODE); }
      let modules = '', text = f.data;
      if (b.type === '128') {
        const r = code128(f.data, b.mode);
        r.errors.forEach(e => warn(f.at, 'Code 128: ' + e));
        modules = r.modules; text = r.text;
      } else {
        const d = '*' + f.data.toUpperCase() + '*', ratio = Math.max(2, Math.min(3, by.r));
        for (const ch of d) { const p = C39[ch]; if (!p) { warn(f.at, `Code 39 cannot encode ${JSON.stringify(ch)}`); continue; } modules += [...p].map(k => (k === 'w' ? ratio : 1)).join('') + '1'; }
        text = f.data;
      }
      const top = f.baseline ? y - h : y;
      let cx = x, bar = true, rects = '';
      for (const m of modules) { const wdt = (+m) * mw; if (bar) { rects += `<rect x="${cx}" y="${top}" width="${wdt}" height="${h}"/>`; } cx += wdt; bar = !bar; }
      parts.push(`<g ${fill}>${rects}</g>`);
      items.push({ kind: 'barcode', symbology: b.type, x, y: top, width: cx - x, height: h, data: f.data, text });
      if (b.interpret) {
        const th = Math.max(16, Math.round(mw * 9)), ty = b.above ? top - 4 : top + h + th;
        parts.push(`<text x="${(x + cx) / 2}" y="${ty}" font-family="Consolas, 'DejaVu Sans Mono', monospace" font-size="${th}" text-anchor="middle" ${fill}>${xml(text)}</text>`);
      }
      if (cx > W + 1) { warn(f.at, `barcode ${JSON.stringify(f.data)} runs past the label edge (${cx} > ${W} dots)`); }
    } else {
      const ft = f.font || font, h = ft.h, w = ft.w || h, rot = { N: 0, R: 90, I: 180, B: 270 }[ft.o || 'N'] || 0;
      const fam = "'Arial Narrow', 'Liberation Sans Narrow', 'Roboto Condensed', Arial, sans-serif";
      const sx = +(w / h / 0.85).toFixed(3);
      const lines = [];
      if (f.fb) {
        const max = Math.max(1, Math.floor(f.fb.w / (w * ADV))), words = f.data.replace(/\\&/g, '\n').split(/(\n| )/);
        let cur = '';
        for (const wd of words) {
          if (wd === '\n') { lines.push(cur); cur = ''; continue; }
          if (wd === ' ') { if (cur) { cur += ' '; } continue; }
          if ((cur + wd).length > max && cur.trim()) { lines.push(cur.trim()); cur = wd; } else { cur += wd; }
        }
        lines.push(cur.trim());
        if (lines.length > f.fb.lines) { lines.length = f.fb.lines; }
      } else { lines.push(f.data); }
      lines.forEach((ln, k) => {
        const lineY = (f.baseline ? y : y + h * 0.82) + k * (h + (f.fb?.spacing || 0));
        let tx = x, anchor = 'start';
        if (f.fb && f.fb.j === 'C') { tx = x + f.fb.w / 2; anchor = 'middle'; }
        if (f.fb && f.fb.j === 'R') { tx = x + f.fb.w; anchor = 'end'; }
        const tf = rot ? `rotate(${rot} ${x} ${y}) ` : '';
        parts.push(`<text transform="${tf}translate(${tx} ${lineY}) scale(${sx} 1)" font-family="${fam}" font-weight="bold" font-size="${h}" text-anchor="${anchor}" ${fill}>${xml(ln)}</text>`);
        const est = ln.length * w * ADV;
        if (!f.fb && !rot && x + est > W + 2) { warn(f.at, `text ${JSON.stringify(ln.slice(0, 24))} may run past the label edge (about ${Math.round(x + est)} of ${W} dots)`); }
      });
      items.push({ kind: 'text', x, y, height: h, text: f.data, lines });
    }
    f = null;
  };
  for (const t of toks) {
    const p = t.params.split(',');
    switch (t.cmd) {
      case 'XA': labels++; home = [0, 0]; break;
      case 'XZ': flush(); break;
      case 'LH': home = [int(p[0], 0), int(p[1], 0)]; break;
      case 'PW': W = int(p[0], W); break;
      case 'LL': H = int(p[0], H); break;
      case 'FO': case 'FT': flush(); f = fresh(); f.at = t.at; f.x = int(p[0], 0); f.y = int(p[1], 0); f.baseline = t.cmd === 'FT'; break;
      case 'A': {
        const o = (p[0] || 'N').trim().toUpperCase()[0] || 'N';
        const h = int(p[1], font.h), w = int(p[2], h);
        const ft = { name: t.font, o, h, w };
        if (f) { f.font = ft; } else { font = ft; }
        if (!/^[0A-Z]$/.test(String(t.font))) { warn(t.at, `font ${t.font} is drawn as font 0`); }
        break;
      }
      case 'CF': font = { name: p[0] || '0', o: 'N', h: int(p[1], font.h), w: int(p[2], int(p[1], font.w)) }; break;
      case 'FB': if (f) { f.fb = { w: int(p[0], 0), lines: int(p[1], 1), spacing: int(p[2], 0), j: (p[3] || 'L').toUpperCase() }; } break;
      case 'FH': if (f) { f.fh = t.params[0] && t.params[0] !== '^' ? t.params[0] : '_'; } break;
      case 'FR': if (f) { f.reverse = true; } break;
      case 'BY': by = { w: int(p[0], by.w), r: p[1] ? +p[1] : by.r, h: int(p[2], by.h) }; break;
      case 'BC': if (!f) { f = fresh(); f.at = t.at; } f.barcode = { type: '128', h: int(p[1], by.h), interpret: (p[2] || 'Y').toUpperCase() !== 'N', above: (p[3] || 'N').toUpperCase() === 'Y', mode: (p[5] || 'N').toUpperCase() };
        if (f.barcode.mode === 'U' || f.barcode.mode === 'D') { warn(t.at, `^BC mode ${f.barcode.mode} is previewed as mode N`); }
        break;
      case 'B3': if (!f) { f = fresh(); f.at = t.at; } f.barcode = { type: '39', h: int(p[2], by.h), interpret: (p[3] || 'Y').toUpperCase() !== 'N', above: (p[4] || 'N').toUpperCase() === 'Y' }; break;
      case 'FD': if (!f) { f = fresh(); f.at = t.at; } f.data = unhex(t.params, f.fh); break;
      case 'FS': flush(); break;
      case 'GB': {
        if (!f) { f = fresh(); f.at = t.at; }
        const th = Math.max(1, int(p[2], 1));
        f.box = { w: Math.max(th, int(p[0], th)), h: Math.max(th, int(p[1], th)), t: th, color: (p[3] || 'B').trim().toUpperCase() === 'W' ? '#fff' : '#000', r: int(p[4], 0) };
        break;
      }
      default:
        if (!IGNORED.has(t.cmd)) { warn(t.at, `${t.prefix}${t.cmd} is not drawn by the preview`); }
    }
  }
  flush();
  return finish();

  function finish() {
    const bg = `<rect x="0" y="0" width="${W}" height="${H}" fill="#fff"/>`;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" data-dpmm="${dpmm}">${bg}${parts.join('')}</svg>`;
    return { svg, labels, items, diagnostics, widthDots: W, heightDots: H };
  }
}
