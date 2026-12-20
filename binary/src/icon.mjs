/*
 * icon.mjs: the fuuz-sim app icon, drawn in code (no image files in the repo), and the formats the
 * shortcuts need: PNG (Linux, the dashboard's favicon), ICO (Windows) and ICNS (macOS).
 *
 * The picture: a factory (sawtooth roof and a chimney) in Fuuz amber on a charcoal rounded square:
 * the Fuuz platform tokens (fuuz-design --fp-*, the shared kit's variant P: primary #FF9804 on
 * charcoal #2B2B2B to #101010).
 */
import zlib from 'node:zlib';

const lerp = (a, b, t) => a + (b - a) * t;
const BG_TOP = [0x2B, 0x2B, 0x2B], BG_BOTTOM = [0x10, 0x10, 0x10], AMBER = [0xFF, 0x98, 0x04], WINDOW = [0x22, 0x22, 0x22];

/* shapes in unit coordinates (0..1, y down) */
const FACTORY = [[0.18, 0.80], [0.18, 0.50], [0.32, 0.40], [0.32, 0.50], [0.46, 0.40], [0.46, 0.50], [0.60, 0.40], [0.60, 0.50],
  [0.66, 0.50], [0.66, 0.20], [0.78, 0.20], [0.78, 0.80]];
const WINDOWS = [[0.25, 0.60, 0.33, 0.69], [0.40, 0.60, 0.48, 0.69], [0.55, 0.60, 0.63, 0.69]];

function inPolygon(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) { inside = !inside; }
  }
  return inside;
}

function inRoundedSquare(x, y, m = 0.04, r = 0.2) {
  if (x < m || y < m || x > 1 - m || y > 1 - m) { return false; }
  const cx = Math.min(Math.max(x, m + r), 1 - m - r), cy = Math.min(Math.max(y, m + r), 1 - m - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

/* the colour (RGBA) at one point */
function sample(x, y) {
  if (!inRoundedSquare(x, y)) { return [0, 0, 0, 0]; }
  if (WINDOWS.some(([x0, y0, x1, y1]) => x >= x0 && x <= x1 && y >= y0 && y <= y1)) { return [...WINDOW, 255]; }
  if (inPolygon(x, y, FACTORY)) { return [...AMBER, 255]; }
  const t = (x + y) / 2;
  return [lerp(BG_TOP[0], BG_BOTTOM[0], t), lerp(BG_TOP[1], BG_BOTTOM[1], t), lerp(BG_TOP[2], BG_BOTTOM[2], t), 255];
}

/* RGBA pixels, size x size, with ss x ss samples per pixel */
export function drawIcon(size, ss = size >= 256 ? 2 : 4) {
  const px = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let pxi = 0; pxi < size; pxi++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const c = sample((pxi + (sx + 0.5) / ss) / size, (py + (sy + 0.5) / ss) / size);
          r += c[0] * c[3]; g += c[1] * c[3]; b += c[2] * c[3]; a += c[3];
        }
      }
      const o = (py * size + pxi) * 4;
      if (a) { px[o] = Math.round(r / a); px[o + 1] = Math.round(g / a); px[o + 2] = Math.round(b / a); }
      px[o + 3] = Math.round(a / (ss * ss));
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

export function png(size) {
  const px = drawIcon(size);
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) { px.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4); }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

/* Windows .ico with PNG images (Vista and later) */
export function ico(sizes = [16, 24, 32, 48, 64, 256]) {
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
