/**
 * Generate the Hush desktop icons (PNG sizes + .ico + .icns) with zero
 * dependencies: the artwork is drawn pixel-by-pixel (Signal-blue rounded
 * square, white speech bubble, three blue dots — the Hush logo) and encoded
 * as PNG via node:zlib. Run: npm run icons
 */
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'src-tauri', 'icons');
mkdirSync(OUT, { recursive: true });

const BLUE = [44, 107, 237];
const WHITE = [255, 255, 255];
const S = 1024; // master size, downscaled for the smaller icons

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

function pngEncode(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // filter: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

function inRoundedRect(x, y, x0, y0, x1, y1, r) {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.max(x0 + r, Math.min(x, x1 - r));
  const cy = Math.max(y0 + r, Math.min(y, y1 - r));
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

function inCircle(x, y, cx, cy, r) {
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

function inTriangle(x, y, ax, ay, bx, by, cx, cy) {
  const sign = (px, py, qx, qy, rx, ry) => (px - rx) * (qy - ry) - (qx - rx) * (py - ry);
  const d1 = sign(x, y, ax, ay, bx, by);
  const d2 = sign(x, y, bx, by, cx, cy);
  const d3 = sign(x, y, cx, cy, ax, ay);
  const neg = d1 < 0 || d2 < 0 || d3 < 0;
  const pos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(neg && pos);
}

/** Render the master artwork with 2x2 supersampling for smooth edges. */
function renderMaster() {
  const SS = 2;
  const px = new Float32Array(S * S * 4); // accumulated RGBA (0..255), A coverage
  for (let y = 0; y < S; y += 1) {
    for (let x = 0; x < S; x += 1) {
      let r = 0; let g = 0; let b = 0; let a = 0;
      for (let sy = 0; sy < SS; sy += 1) {
        for (let sx = 0; sx < SS; sx += 1) {
          const fx = x + (sx + 0.5) / SS;
          const fy = y + (sy + 0.5) / SS;
          let color = null;
          if (inRoundedRect(fx, fy, 24, 24, 1000, 1000, 190)) color = BLUE;
          const bubble = inRoundedRect(fx, fy, 205, 285, 819, 700, 105)
            || inTriangle(fx, fy, 300, 665, 300, 800, 455, 665);
          if (bubble) color = WHITE;
          if (bubble && (inCircle(fx, fy, 360, 492, 52) || inCircle(fx, fy, 512, 492, 52) || inCircle(fx, fy, 664, 492, 52))) color = BLUE;
          if (color) { r += color[0]; g += color[1]; b += color[2]; a += 255; }
        }
      }
      const n = SS * SS;
      const o = (y * S + x) * 4;
      px[o] = r / n; px[o + 1] = g / n; px[o + 2] = b / n; px[o + 3] = a / n;
    }
  }
  return px;
}

function downscale(master, size) {
  const out = Buffer.alloc(size * size * 4);
  const step = S / size;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let r = 0; let g = 0; let b = 0; let a = 0; let count = 0;
      const y0 = Math.floor(y * step); const y1 = Math.min(S, Math.ceil((y + 1) * step));
      const x0 = Math.floor(x * step); const x1 = Math.min(S, Math.ceil((x + 1) * step));
      for (let my = y0; my < y1; my += 1) {
        for (let mx = x0; mx < x1; mx += 1) {
          const o = (my * S + mx) * 4;
          r += master[o]; g += master[o + 1]; b += master[o + 2]; a += master[o + 3]; count += 1;
        }
      }
      const o = (y * size + x) * 4;
      out[o] = Math.round(r / count);
      out[o + 1] = Math.round(g / count);
      out[o + 2] = Math.round(b / count);
      out[o + 3] = Math.round(a / count);
    }
  }
  return out;
}

console.log('rendering master artwork…');
const master = renderMaster();
const sizes = [16, 32, 48, 64, 128, 256, 512, 1024];
const pngs = new Map();
const rgbas = new Map();
for (const size of sizes) {
  const rgba = size === S ? Buffer.from(master.map(Math.round)) : downscale(master, size);
  rgbas.set(size, rgba);
  const png = pngEncode(size, size, rgba);
  pngs.set(size, png);
  const name = size === 1024
    ? 'icon.png'
    : size === 128
      ? '128x128.png'
      : size === 256
        ? '128x128@2x.png'
        : size === 32
          ? '32x32.png'
          : `icon-${size}.png`;
  writeFileSync(join(OUT, name), png);
  console.log(`wrote ${name} (${size}x${size})`);
}

// Windows .ico with classic BMP/DIB entries — RC.EXE (used by tauri-winres)
// rejects PNG-compressed entries with RC2176 "old DIB", while BMP entries
// compile everywhere. Pixel data is BGRA bottom-up + a zero AND mask.
function bmpEntryData(rgba, size) {
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0); // BITMAPINFOHEADER size
  header.writeInt32LE(size, 4); // width
  header.writeInt32LE(size * 2, 8); // height: XOR + AND masks
  header.writeUInt16LE(1, 12); // planes
  header.writeUInt16LE(32, 14); // bpp
  const maskRow = Math.ceil(size / 32) * 4;
  const pixelBytes = size * size * 4;
  header.writeUInt32LE(pixelBytes + maskRow * size, 20); // image size
  const pixels = Buffer.alloc(pixelBytes);
  for (let y = 0; y < size; y += 1) {
    const srcRow = size - 1 - y; // bottom-up
    for (let x = 0; x < size; x += 1) {
      const si = (srcRow * size + x) * 4;
      const di = (y * size + x) * 4;
      pixels[di] = rgba[si + 2]; // B
      pixels[di + 1] = rgba[si + 1]; // G
      pixels[di + 2] = rgba[si]; // R
      pixels[di + 3] = rgba[si + 3]; // A
    }
  }
  return Buffer.concat([header, pixels, Buffer.alloc(maskRow * size)]);
}
function icoEntry(data, size) {
  const header = Buffer.alloc(16);
  header[0] = size >= 256 ? 0 : size;
  header[1] = size >= 256 ? 0 : size;
  header[2] = 0; header[3] = 0;
  header.writeUInt16LE(1, 4); // planes
  header.writeUInt16LE(32, 6); // bpp
  header.writeUInt32LE(data.length, 8);
  return { header, data };
}
{
  const entries = [16, 32, 48, 64, 128, 256].map((s) => icoEntry(bmpEntryData(rgbas.get(s), s), s));
  const head = Buffer.alloc(6);
  head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(entries.length, 4);
  let offset = 6 + entries.length * 16;
  for (const { header, data } of entries) {
    header.writeUInt32LE(offset, 12);
    offset += data.length;
  }
  // ICON layout: the whole directory first, then every image blob.
  const parts = [head, ...entries.map(({ header }) => header), ...entries.map(({ data }) => data)];
  writeFileSync(join(OUT, 'icon.ico'), Buffer.concat(parts));
  console.log('wrote icon.ico');
}

// macOS .icns with PNG payloads.
{
  const chunks = [];
  const toc = [['icp4', 16], ['icp5', 32], ['icp6', 64], ['ic07', 128], ['ic08', 256], ['ic09', 512], ['ic10', 1024]];
  for (const [type, size] of toc) {
    const png = pngs.get(size);
    const head = Buffer.alloc(8);
    head.write(type, 0, 'ascii');
    head.writeUInt32BE(png.length + 8, 4);
    chunks.push(Buffer.concat([head, png]));
  }
  const body = Buffer.concat(chunks);
  const head = Buffer.alloc(8);
  head.write('icns', 0, 'ascii');
  head.writeUInt32BE(body.length + 8, 4);
  writeFileSync(join(OUT, 'icon.icns'), Buffer.concat([head, body]));
  console.log('wrote icon.icns');
}
