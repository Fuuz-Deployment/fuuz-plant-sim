/*
 * icon.mjs: the Fuuz Kōjō app icon, drawn in code (no image files in the repo), and the formats the
 * shortcuts need: PNG (Linux, the dashboard's favicon), ICO (Windows) and ICNS (macOS).
 *
 * The picture, on the Fuuz charcoal rounded square (#2B2B2B to #101010):
 *
 *     [mark] Fuuz      the Fuuz logo and word mark, from fuuz-logo.svg
 *     -----------      a faint rule
 *         Kōjō         drawn with the word mark's monoline strokes, a macron bar over each O
 *
 * At 32 px and below that is too small to read, so those sizes show the Fuuz mark alone (the
 * dashboard's favicon uses it too, png(64, { markOnly: true })).
 */
import zlib from 'node:zlib';
import FUUZ_LOGO from './fuuz-logo.svg';

const lerp = (a, b, t) => a + (b - a) * t;
const BG_TOP = [0x2B, 0x2B, 0x2B], BG_BOTTOM = [0x10, 0x10, 0x10];
const WHITE = [0xFF, 0xFF, 0xFF];
export const MARK_ONLY_MAX = 32;

/* ---- the Fuuz logo: read from fuuz-logo.svg itself (the file the dashboard shows), not redrawn ---- */
const attr = (tag, name) => (tag.match(new RegExp('\\s' + name + '="([^"]*)"')) || [])[1];
const colour = hex => { const h = hex.replace('#', ''); return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16)); };
const LOGO = [...FUUZ_LOGO.matchAll(/<(path|polygon|rect)\b[^>]*>/g)].map(([tag, kind]) => {
  const fill = colour(attr(tag, 'fill') || '#FFFFFF');
  if (kind === 'path') { return { fill, d: attr(tag, 'd'), word: true }; }
  if (kind === 'polygon') { return { fill, points: attr(tag, 'points') }; }
  const n = name => parseFloat(attr(tag, name) || '0');
  return { fill, rect: [n('x'), n('y'), n('width'), n('height'), n('rx')] };
});
/* the mark is the coloured polygons and the square inside them; the paths are the word mark */
const LOGO_BOX = boxOfLogo(LOGO), MARK_BOX = boxOfLogo(LOGO.filter(s => !s.word));
function boxOfLogo(shapes) {
  const pts = shapes.flatMap(s => s.d ? pathPolygons(s.d).flat() : s.points ? pointsOf(s.points) : [[s.rect[0], s.rect[1]], [s.rect[0] + s.rect[2], s.rect[1] + s.rect[3]]]);
  return [Math.min(...pts.map(p => p[0])), Math.min(...pts.map(p => p[1])), Math.max(...pts.map(p => p[0])), Math.max(...pts.map(p => p[1]))];
}

/* SVG path data (M L H V C S Z, absolute and relative) to one polygon per subpath */
function pathPolygons(d) {
  const tok = d.match(/[a-zA-Z]|-?(?:\d*\.\d+|\d+\.?)(?:e[-+]?\d+)?/g);
  const polys = []; let poly = null, x = 0, y = 0, sx = 0, sy = 0, cx2 = null, cy2 = null, cmd = '', i = 0;
  const num = () => parseFloat(tok[i++]);
  const cubic = (x1, y1, x2, y2, x3, y3) => {
    for (let k = 1; k <= 12; k++) {
      const t = k / 12, u = 1 - t;
      poly.push([u * u * u * x + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3, u * u * u * y + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3]);
    }
    cx2 = x2; cy2 = y2; x = x3; y = y3;
  };
  while (i < tok.length) {
    if (/[a-zA-Z]/.test(tok[i])) { cmd = tok[i++]; }
    const rel = cmd === cmd.toLowerCase(), ox = rel ? x : 0, oy = rel ? y : 0, c = cmd.toUpperCase();
    if (c === 'M') { x = ox + num(); y = oy + num(); sx = x; sy = y; poly = [[x, y]]; polys.push(poly); cmd = rel ? 'l' : 'L'; cx2 = null; continue; }
    if (c === 'Z') { x = sx; y = sy; cx2 = null; continue; }
    if (c === 'L') { x = ox + num(); y = oy + num(); poly.push([x, y]); cx2 = null; }
    else if (c === 'H') { x = ox + num(); poly.push([x, y]); cx2 = null; }
    else if (c === 'V') { y = oy + num(); poly.push([x, y]); cx2 = null; }
    else if (c === 'C') { const a = [num(), num(), num(), num(), num(), num()]; cubic(ox + a[0], oy + a[1], ox + a[2], oy + a[3], ox + a[4], oy + a[5]); }
    else if (c === 'S') {
      const x1 = cx2 === null ? x : 2 * x - cx2, y1 = cy2 === null ? y : 2 * y - cy2;
      const a = [num(), num(), num(), num()]; cubic(x1, y1, ox + a[0], oy + a[1], ox + a[2], oy + a[3]);
    } else { throw new Error('icon: path command ' + cmd + ' is not supported'); }
  }
  return polys;
}

function rectPolygon([x, y, w, h, r]) {
  const p = [];
  for (const [cx, cy, a0] of [[x + w - r, y + r, -90], [x + w - r, y + h - r, 0], [x + r, y + h - r, 90], [x + r, y + r, 180]]) {
    for (let k = 0; k <= 4; k++) { const a = (a0 + k * 22.5) * Math.PI / 180; p.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]); }
  }
  return p;
}

/* ---- "Kōjō" (工場, factory), as centre lines stroked like the word mark (cap height 187, stroke 28, the units
 *      of the logo); each O carries a macron, a bar of the same stroke above it, so it reads Kōjō, not Kojo ---- */
const CAP = 187, STROKE = 28, H = STROKE / 2, GAP = 46;
/* the drawn stroke, in the logo's own units at the logo's scale (not Kōjō's 1.1×): the word mark's weight */
const WEIGHT = 28;
const MACRON_GAP = 34, MACRON_TOP = -(MACRON_GAP + STROKE); /* the bar's lower edge sits MACRON_GAP above the O */
function arc(cx, cy, r, a0, a1) { const p = []; for (let k = 0; k <= 12; k++) { const a = (a0 + (a1 - a0) * k / 12) * Math.PI / 180; p.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]); } return p; }
function ring(x0, w, r) { /* a rounded rectangle, the same width and corners as the word mark's u */
  const x1 = x0 + w - H, xl = x0 + H, yt = H, yb = CAP - H;
  return [[...arc(x1 - r, yt + r, r, -90, 0), ...arc(x1 - r, yb - r, r, 0, 90), ...arc(xl + r, yb - r, r, 90, 180), ...arc(xl + r, yt + r, r, 180, 270), [x1 - r, yt]]];
}
function kojoStrokes() {
  const lines = []; let x = 0;
  const kw = 168; /* K */
  lines.push([[x + H, H], [x + H, CAP - H]], [[x + H, CAP * 0.62], [x + kw - H, H]], [[x + H + kw * 0.30, CAP * 0.43], [x + kw - H, CAP - H]]);
  x += kw + GAP;
  const ow = 220, r = 58; /* o, with its macron */
  const macron = x0 => [[x0 + ow * 0.22, MACRON_TOP + H], [x0 + ow * 0.78, MACRON_TOP + H]];
  lines.push(...ring(x, ow, r), macron(x));
  x += ow + GAP;
  const jw = 150, jr = 62; /* J */
  lines.push([[x + jw - H, H], ...arc(x + jw - H - jr, CAP - H - jr, jr, 0, 90), [x + H, CAP - H]]);
  x += jw + GAP;
  lines.push(...ring(x, ow, r), macron(x));
  x += ow;
  return { lines, width: x, top: MACRON_TOP, height: CAP - MACRON_TOP };
}

/* ---- the scene: shapes in unit coordinates (0..1, y down), drawn in order ---- */
function scene(markOnly) {
  const shapes = [];
  const place = (box, x0, y0, k) => ([px, py]) => [x0 + (px - box[0]) * k, y0 + (py - box[1]) * k];
  if (markOnly) {
    const k = 0.70 / (MARK_BOX[3] - MARK_BOX[1]), w = (MARK_BOX[2] - MARK_BOX[0]) * k;
    const t = place(MARK_BOX, (1 - w) / 2, 0.15, k);
    for (const s of LOGO.filter(s => !s.word)) { shapes.push(fillShape(s.points ? [pointsOf(s.points)] : [rectPolygon(s.rect)], s.fill, t)); }
    return shapes;
  }
  const lw = 0.80, k = lw / (LOGO_BOX[2] - LOGO_BOX[0]), lh = (LOGO_BOX[3] - LOGO_BOX[1]) * k;
  const kojo = kojoStrokes(), kk = k * 1.1, kwid = kojo.width * kk;
  const gap = 0.065, ruleH = 0.006, total = lh + gap + ruleH + gap + kojo.height * kk, top = (1 - total) / 2;
  const t = place(LOGO_BOX, (1 - lw) / 2, top, k);
  for (const s of LOGO) {
    const polys = s.d ? pathPolygons(s.d) : s.points ? [pointsOf(s.points)] : [rectPolygon(s.rect)];
    shapes.push(fillShape(polys, s.fill, t));
  }
  const ry = top + lh + gap;
  shapes.push(fillShape([[[0.14, ry], [0.86, ry], [0.86, ry + ruleH], [0.14, ry + ruleH]]], WHITE, p => p, 0.22));
  const ky = ry + ruleH + gap, tk = place([0, kojo.top], (1 - kwid) / 2, ky, kk);
  shapes.push(strokeShape(kojo.lines.map(l => l.map(tk)), WEIGHT / 2 * k, WHITE, 0.92));
  return shapes;
}
function pointsOf(s) { const n = s.trim().split(/[\s,]+/).map(Number); const p = []; for (let i = 0; i + 1 < n.length; i += 2) { p.push([n[i], n[i + 1]]); } return p; }

function bboxOf(polys, pad = 0) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of polys) { for (const [x, y] of p) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); } }
  return [x0 - pad, y0 - pad, x1 + pad, y1 + pad];
}

/* a filled shape (non-zero winding); covers(x, y) caches the crossings of the current sample row */
function fillShape(polys, rgb, t, alpha = 1) {
  const ps = polys.map(p => p.map(t)), box = bboxOf(ps);
  const edges = ps.flatMap(p => p.map((a, i) => [a, p[(i + 1) % p.length]]));
  let rowY = NaN, xs = [];
  return {
    rgb, alpha, box,
    covers(x, y) {
      if (y !== rowY) {
        rowY = y; xs = [];
        for (const [[xa, ya], [xb, yb]] of edges) { if ((ya > y) !== (yb > y)) { xs.push([xa + (y - ya) * (xb - xa) / (yb - ya), yb > ya ? 1 : -1]); } }
        xs.sort((a, b) => a[0] - b[0]);
      }
      let w = 0;
      for (const [cx, dir] of xs) { if (cx > x) { break; } w += dir; }
      return w !== 0;
    }
  };
}

/* stroked polylines with round ends: inside when within r of a segment */
function strokeShape(lines, r, rgb, alpha = 1) {
  const segs = lines.flatMap(l => l.slice(1).map((b, i) => [l[i], b]));
  return {
    rgb, alpha, box: bboxOf(lines, r),
    covers(x, y) {
      const r2 = r * r;
      for (const [[ax, ay], [bx, by]] of segs) {
        const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
        const t = l2 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2)) : 0;
        const ex = x - ax - t * dx, ey = y - ay - t * dy;
        if (ex * ex + ey * ey <= r2) { return true; }
      }
      return false;
    }
  };
}

function inRoundedSquare(x, y, m = 0.04, r = 0.2) {
  if (x < m || y < m || x > 1 - m || y > 1 - m) { return false; }
  const cx = Math.min(Math.max(x, m + r), 1 - m - r), cy = Math.min(Math.max(y, m + r), 1 - m - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

/* RGBA pixels, size x size, with ss x ss samples per pixel */
export function drawIcon(size, { markOnly = size <= MARK_ONLY_MAX, ss = size >= 256 ? 2 : 4 } = {}) {
  const shapes = scene(markOnly);
  const px = Buffer.alloc(size * size * 4);
  const acc = new Float64Array(size * 4);
  for (let py = 0; py < size; py++) {
    acc.fill(0);
    for (let sy = 0; sy < ss; sy++) {
      const y = (py + (sy + 0.5) / ss) / size;
      for (let pxi = 0; pxi < size; pxi++) {
        for (let sx = 0; sx < ss; sx++) {
          const x = (pxi + (sx + 0.5) / ss) / size;
          if (!inRoundedSquare(x, y)) { continue; }
          const t = (x + y) / 2;
          let r = lerp(BG_TOP[0], BG_BOTTOM[0], t), g = lerp(BG_TOP[1], BG_BOTTOM[1], t), b = lerp(BG_TOP[2], BG_BOTTOM[2], t);
          for (const s of shapes) {
            if (x < s.box[0] || x > s.box[2] || y < s.box[1] || y > s.box[3] || !s.covers(x, y)) { continue; }
            r = lerp(r, s.rgb[0], s.alpha); g = lerp(g, s.rgb[1], s.alpha); b = lerp(b, s.rgb[2], s.alpha);
          }
          const o = pxi * 4; acc[o] += r; acc[o + 1] += g; acc[o + 2] += b; acc[o + 3] += 1;
        }
      }
    }
    for (let pxi = 0; pxi < size; pxi++) {
      const o = pxi * 4, n = acc[o + 3], q = (py * size + pxi) * 4;
      if (n) { px[q] = Math.round(acc[o] / n); px[q + 1] = Math.round(acc[o + 1] / n); px[q + 2] = Math.round(acc[o + 2] / n); }
      px[q + 3] = Math.round(255 * n / (ss * ss));
    }
  }
  return px;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) { c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; } return c >>> 0; });
const crc32 = buf => { let c = 0xffffffff; for (const b of buf) { c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8); } return (c ^ 0xffffffff) >>> 0; };

function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

export function png(size, opts) {
  const px = drawIcon(size, opts);
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) { px.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4); }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

/* Windows .ico with PNG images (Vista and later) */
export function ico(sizes = [16, 24, 32, 48, 64, 96, 128, 256]) {
  const imgs = sizes.map(s => png(s));
  const head = Buffer.alloc(6 + 16 * sizes.length);
  head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(sizes.length, 4);
  let off = head.length;
  sizes.forEach((s, i) => {
    const e = 6 + 16 * i;
    head[e] = s >= 256 ? 0 : s; head[e + 1] = s >= 256 ? 0 : s;
    head.writeUInt16LE(1, e + 4); head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(imgs[i].length, e + 8); head.writeUInt32LE(off, e + 12);
    off += imgs[i].length;
  });
  return Buffer.concat([head, ...imgs]);
}

/* macOS .icns with PNG images */
export function icns() {
  const types = [['icp4', 16], ['icp5', 32], ['ic07', 128], ['ic08', 256], ['ic09', 512], ['ic10', 1024], ['ic11', 32], ['ic12', 64], ['ic13', 256], ['ic14', 512]];
  const cache = new Map();
  const parts = types.map(([t, s]) => {
    if (!cache.has(s)) { cache.set(s, png(s)); }
    const data = cache.get(s);
    const h = Buffer.alloc(8); h.write(t, 0, 'ascii'); h.writeUInt32BE(data.length + 8, 4);
    return Buffer.concat([h, data]);
  });
  const body = Buffer.concat(parts);
  const h = Buffer.alloc(8); h.write('icns', 0, 'ascii'); h.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([h, body]);
}
