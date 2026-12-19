// Generates the extension icons from the ACTUAL Backloggd star glyph:
// dev/star-mask.b64 is a 128x128 alpha mask of the site's FontAwesome U+F005
// star, captured from the live rating widget. The logo is a rounded navy square
// with the star's left quarter filled solid and the rest dimmed.
// Pure Node (zlib only): node dev/make-icons.js
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const BG = [32, 34, 45];      // rounded-square navy
const FILL = [233, 30, 99];   // the quarter fill pink
const DIM = [61, 66, 81];     // the unfilled star slate
// The quarter fill stops exactly on the star's upper elbow, the same constant
// the extension's clip-path uses (geometry.js STAR_ELBOW_UNITS.left over
// STAR_ADVANCE_UNITS), so the logo's proportions match the product's fill.
const ELBOW_FRAC = 558 / 1664;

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

const maskPath = path.join(__dirname, 'star-mask.b64');
if (!fs.existsSync(maskPath)) throw new Error('dev/star-mask.b64 is missing: capture a 128x128 alpha mask of FontAwesome U+F005 from the live rating widget');
const MASK = Buffer.from(fs.readFileSync(maskPath, 'utf8').trim(), 'base64');
if (MASK.length !== 128 * 128) throw new Error('star mask must be 128x128, got ' + MASK.length);

function maskAt(u, v) {
  const x = Math.min(127, Math.max(0, u * 127));
  const y = Math.min(127, Math.max(0, v * 127));
  const x0 = Math.floor(x), y0 = Math.floor(y);
  const x1 = Math.min(127, x0 + 1), y1 = Math.min(127, y0 + 1);
  const fx = x - x0, fy = y - y0;
  const a = MASK[y0 * 128 + x0] * (1 - fx) + MASK[y0 * 128 + x1] * fx;
  const b = MASK[y1 * 128 + x0] * (1 - fx) + MASK[y1 * 128 + x1] * fx;
  return (a * (1 - fy) + b * fy) / 255;
}
function inRoundRect(x, y, size, r) {
  if (x < 0 || y < 0 || x > size || y > size) return false;
  const cx = Math.min(Math.max(x, r), size - r);
  const cy = Math.min(Math.max(y, r), size - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}
function draw(size, round) {
  const SS = size <= 16 ? 8 : 4;
  const margin = size * 0.12;
  const box = size - 2 * margin;
  const rr = size * 0.19;
  const out = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const px = x + (sx + 0.5) / SS;
          const py = y + (sy + 0.5) / SS;
          if (round && !inRoundRect(px, py, size, rr)) continue;
          let cr = BG[0], cg = BG[1], cb = BG[2];
          const u = (px - margin) / box;
          const v = (py - margin) / box;
          const cov = (u >= 0 && u <= 1 && v >= 0 && v <= 1) ? maskAt(u, v) : 0;
          if (cov > 0) {
            const base = u < ELBOW_FRAC ? FILL : DIM;
            cr = cr * (1 - cov) + base[0] * cov;
            cg = cg * (1 - cov) + base[1] * cov;
            cb = cb * (1 - cov) + base[2] * cov;
          }
          r += cr; g += cg; b += cb; a += 255;
        }
      }
      const o = (y * size + x) * 4;
      const n = SS * SS;
      const wsum = a / 255 || 1;
      out[o] = Math.round(r / wsum);
      out[o + 1] = Math.round(g / wsum);
      out[o + 2] = Math.round(b / wsum);
      out[o + 3] = Math.round(a / n);
    }
  }
  return encodePng(size, size, out);
}

const manifestPath = path.join(__dirname, '..', 'manifest.json');
let manifest;
try {
  manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
} catch (err) {
  throw new Error(`cannot read manifest.json: ${err.message}`);
}
const iconSizes = Object.keys(manifest.icons || {}).map((size) => Number(size));
if (!iconSizes.length || iconSizes.some((size) => !Number.isInteger(size) || size <= 0)) {
  throw new Error('manifest.json icons keys must contain positive integer sizes');
}
for (const size of iconSizes) {
  const ref = manifest.icons[String(size)];
  if (ref !== `icons/icon${size}.png`) {
    throw new Error(`manifest icon size ${size} has unexpected path: ${ref}`);
  }
}
iconSizes.sort((a, b) => a - b);

const dest = path.join(__dirname, '..', 'icons');
fs.mkdirSync(dest, { recursive: true });
for (const size of iconSizes) {
  const png = draw(size, true);
  fs.writeFileSync(path.join(dest, `icon${size}.png`), png);
  console.log(`icons/icon${size}.png  ${png.length} bytes`);
}
// Full-bleed square logo (the store / social asset), same proportions as the
// icons but without the rounded-corner mask.
const logoPng = draw(512, false);
fs.writeFileSync(path.join(__dirname, 'quarterloggd-logo-512.png'), logoPng);
console.log(`dev/quarterloggd-logo-512.png  ${logoPng.length} bytes`);
