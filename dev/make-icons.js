// Generates the extension icons: a quarter-filled star, matching the original
// palette (dark navy background #20222d, red star #e05c5c).
// Pure Node (zlib only) so it runs anywhere: node dev/make-icons.js
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const BG = [32, 34, 45];
const STAR = [224, 92, 92];
const DIM_RATIO = 0.16;

const crcTable = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td), 0);
  return Buffer.concat([len, td, crc]);
}
function encodePng(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0; // filter: none
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function starPoints(size, rFactor) {
  const R = size * rFactor;
  const inner = R * 0.45;
  const cy = size / 2 + R * 0.0955;
  const pts = [];
  for (let i = 0; i < 10; i++) {
    const ang = -Math.PI / 2 + i * Math.PI / 5;
    const rad = i % 2 ? inner : R;
    pts.push([size / 2 + rad * Math.cos(ang), cy + rad * Math.sin(ang)]);
  }
  return pts;
}
function inPolygon(px, py, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i];
    const [xj, yj] = pts[j];
    if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function distToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
  const qx = ax + t * dx, qy = ay + t * dy;
  return Math.hypot(px - qx, py - qy);
}
function inRoundRect(x, y, size, r) {
  if (x < 0 || y < 0 || x > size || y > size) return false;
  const cx = Math.min(Math.max(x, r), size - r);
  const cy = Math.min(Math.max(y, r), size - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r || (x >= r && x <= size - r) || (y >= r && y <= size - r);
}
function draw(size, SS) {
  const W = size * SS;
  // Small sizes trade the dim ratio for contrast and thin the outline: at 16 px
  // a 1 px outline otherwise swallows the quarter fill entirely.
  const small = size <= 16;
  const rFactor = small ? 0.42 : 0.40;
  const dim = small ? 0.45 : DIM_RATIO;
  const pts = starPoints(W, rFactor);
  const stroke = Math.max(0.6, size * (small ? 0.028 : 0.045)) * SS / 2;
  const xmin = W / 2 - W * rFactor * Math.sin(2 * Math.PI / 5);
  const width = 2 * W * rFactor * Math.sin(2 * Math.PI / 5);
  const rr = W * 0.19;
  const hi = Buffer.alloc(W * W * 4);
  for (let y = 0; y < W; y++) {
    for (let x = 0; x < W; x++) {
      let col;
      if (!inRoundRect(x + 0.5, y + 0.5, W, rr)) col = [0, 0, 0, 0];
      else {
        let r = BG[0], g = BG[1], b = BG[2];
        const inside = inPolygon(x + 0.5, y + 0.5, pts);
        if (inside) {
          if (x + 0.5 < xmin + width * 0.25) { r = STAR[0]; g = STAR[1]; b = STAR[2]; }
          else { r = Math.round(BG[0] * (1 - dim) + STAR[0] * dim); g = Math.round(BG[1] * (1 - dim) + STAR[1] * dim); b = Math.round(BG[2] * (1 - dim) + STAR[2] * dim); }
        }
        let edge = false;
        for (let i = 0; i < pts.length && !edge; i++) {
          const [ax, ay] = pts[i];
          const [bx, by] = pts[(i + 1) % pts.length];
          if (distToSegment(x + 0.5, y + 0.5, ax, ay, bx, by) <= stroke) edge = true;
        }
        if (edge) { r = STAR[0]; g = STAR[1]; b = STAR[2]; }
        col = [r, g, b, 255];
      }
      const o = (y * W + x) * 4;
      hi[o] = col[0]; hi[o + 1] = col[1]; hi[o + 2] = col[2]; hi[o + 3] = col[3];
    }
  }
  // downsample
  const out = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const o = ((y * SS + sy) * W + (x * SS + sx)) * 4;
          const al = hi[o + 3] / 255;
          r += hi[o] * al; g += hi[o + 1] * al; b += hi[o + 2] * al; a += hi[o + 3];
        }
      }
      const n = SS * SS;
      const aa = a / n;
      const o = (y * size + x) * 4;
      const wsum = a / 255 || 1;
      out[o] = Math.round(r / wsum);
      out[o + 1] = Math.round(g / wsum);
      out[o + 2] = Math.round(b / wsum);
      out[o + 3] = Math.round(aa);
    }
  }
  return encodePng(size, size, out);
}

const dest = path.join(__dirname, '..', 'icons');
fs.mkdirSync(dest, { recursive: true });
for (const [size, ss] of [[16, 8], [48, 6], [128, 4]]) {
  const png = draw(size, ss);
  fs.writeFileSync(path.join(dest, `icon${size}.png`), png);
  console.log(`icons/icon${size}.png  ${png.length} bytes`);
}
