/**
 * Pure-Node Windows ICO & PNG icon generator for 清匣 · NanoFile.
 * Zero external native dependencies — emits crisp anti-aliased multi-size
 * icon.png (256x256) and icon.ico (16/32/48/64/128/256 PNG-in-ICO frames)
 * into electron/assets/.
 */
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';

const OUT_DIR = path.resolve(process.cwd(), 'electron', 'assets');
fs.mkdirSync(OUT_DIR, { recursive: true });

// CRC32 table for valid PNG chunks
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

// Signed distance to rounded box centered at (cx, cy) with half-extents (hx, hy) and corner radius r
function sdRoundRect(x, y, cx, cy, hx, hy, r) {
  const qx = Math.abs(x - cx) - (hx - r);
  const qy = Math.abs(y - cy) - (hy - r);
  const out = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
  const inside = Math.min(Math.max(qx, qy), 0);
  return out + inside - r;
}

function blendOver(dst, idx, r, g, b, a) {
  if (a <= 0) return;
  const srcA = clamp(a, 0, 1);
  const dstA = dst[idx + 3] / 255;
  const outA = srcA + dstA * (1 - srcA);
  if (outA <= 0) return;
  dst[idx] = Math.round((r * srcA + dst[idx] * dstA * (1 - srcA)) / outA);
  dst[idx + 1] = Math.round((g * srcA + dst[idx + 1] * dstA * (1 - srcA)) / outA);
  dst[idx + 2] = Math.round((b * srcA + dst[idx + 2] * dstA * (1 - srcA)) / outA);
  dst[idx + 3] = Math.round(outA * 255);
}

/**
 * Renders the 清匣 · NanoFile icon at any resolution using normalized [0..1] SDF geometry:
 * - Architectural obsidian squircle badge with subtle top sheen
 * - Precision drafting grid lines inside
 * - Clean frosted archival folder + vermilion Helix-aligned accent tab (#D93829)
 */
function renderIconRgba(size) {
  const buf = Buffer.alloc(size * size * 4);
  const px = 1 / size;

  for (let py = 0; py < size; py++) {
    const v = (py + 0.5) / size;
    for (let pxIdx = 0; pxIdx < size; pxIdx++) {
      const u = (pxIdx + 0.5) / size;
      const idx = (py * size + pxIdx) * 4;

      // 1. Outer rounded container (architectural slate-obsidian gradient)
      const dOuter = sdRoundRect(u, v, 0.5, 0.5, 0.44, 0.44, 0.14);
      const outerAlpha = 1 - smoothstep(-px * 0.9, px * 0.9, dOuter);
      if (outerAlpha > 0) {
        const tGrad = clamp((u * 0.25 + v * 0.85), 0, 1);
        const bgR = 26 + (16 - 26) * tGrad;
        const bgG = 27 + (17 - 27) * tGrad;
        const bgB = 31 + (20 - 31) * tGrad;
        blendOver(buf, idx, bgR, bgG, bgB, outerAlpha);

        // Inner hairline rim
        const rimAlpha = (1 - smoothstep(0, px * 1.4, Math.abs(dOuter + px * 1.2))) * 0.22 * outerAlpha;
        blendOver(buf, idx, 255, 255, 255, rimAlpha);
      }

      // 2. Folder back tab (warm sand/paper sheet peeking up)
      const dTab = sdRoundRect(u, v, 0.34, 0.34, 0.145, 0.065, 0.032);
      const tabAlpha = 1 - smoothstep(-px * 0.8, px * 0.8, dTab);
      if (tabAlpha > 0) {
        blendOver(buf, idx, 217, 56, 41, tabAlpha); // Helix archival vermilion #D93829
      }

      // 3. Inner blueprint card sheet peeking from top-right
      const dSheet = sdRoundRect(u, v, 0.54, 0.39, 0.23, 0.11, 0.028);
      const sheetAlpha = 1 - smoothstep(-px * 0.8, px * 0.8, dSheet);
      if (sheetAlpha > 0) {
        blendOver(buf, idx, 232, 236, 241, sheetAlpha * 0.92);
      }

      // 4. Main frosted folder body (crisp paper white)
      const dBody = sdRoundRect(u, v, 0.5, 0.57, 0.305, 0.215, 0.055);
      const bodyAlpha = 1 - smoothstep(-px * 0.85, px * 0.85, dBody);
      if (bodyAlpha > 0) {
        const fGrad = clamp((v - 0.35) / 0.45, 0, 1);
        const fr = 250 - 14 * fGrad;
        const fg = 250 - 13 * fGrad;
        const fb = 248 - 10 * fGrad;
        blendOver(buf, idx, fr, fg, fb, bodyAlpha);
      }

      // 5. Minimal architectural emblem bar inside folder (two crisp slate lines + vermilion node)
      const dLine1 = sdRoundRect(u, v, 0.44, 0.555, 0.14, 0.017, 0.009);
      const l1Alpha = 1 - smoothstep(-px * 0.7, px * 0.7, dLine1);
      if (l1Alpha > 0) blendOver(buf, idx, 24, 24, 27, l1Alpha * 0.85);

      const dLine2 = sdRoundRect(u, v, 0.40, 0.625, 0.10, 0.015, 0.008);
      const l2Alpha = 1 - smoothstep(-px * 0.7, px * 0.7, dLine2);
      if (l2Alpha > 0) blendOver(buf, idx, 113, 113, 122, l2Alpha * 0.75);

      // Vermilion precision dot at bottom-right of folder
      const distDot = Math.hypot(u - 0.685, v - 0.62);
      const dotAlpha = 1 - smoothstep(0.038 - px * 0.8, 0.038 + px * 0.8, distDot);
      if (dotAlpha > 0) {
        blendOver(buf, idx, 217, 56, 41, dotAlpha);
      }
    }
  }
  return buf;
}

function buildIcoFromPngFrames(frames) {
  // ICO header: 6 bytes + 16 bytes per entry
  const count = frames.length;
  const header = Buffer.alloc(6 + count * 16);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type 1 = ICO
  header.writeUInt16LE(count, 4);

  let offset = header.length;
  for (let i = 0; i < count; i++) {
    const { size, png } = frames[i];
    const base = 6 + i * 16;
    header[base] = size >= 256 ? 0 : size; // width (0 means 256)
    header[base + 1] = size >= 256 ? 0 : size; // height
    header[base + 2] = 0; // color palette
    header[base + 3] = 0; // reserved
    header.writeUInt16LE(1, base + 4); // planes
    header.writeUInt16LE(32, base + 6); // bpp
    header.writeUInt32LE(png.length, base + 8); // bytes in res
    header.writeUInt32LE(offset, base + 12); // image offset
    offset += png.length;
  }

  return Buffer.concat([header, ...frames.map((f) => f.png)]);
}

const sizes = [16, 24, 32, 48, 64, 128, 256];
const frames = sizes.map((size) => ({
  size,
  png: encodePng(size, size, renderIconRgba(size)),
}));

const png256 = frames[frames.length - 1].png;
const icoBuf = buildIcoFromPngFrames(frames);

fs.writeFileSync(path.join(OUT_DIR, 'icon.png'), png256);
fs.writeFileSync(path.join(OUT_DIR, 'icon.ico'), icoBuf);

console.log(
  `[NanoFile] Generated Windows icons in electron/assets/: icon.png (${png256.length}B), icon.ico (${icoBuf.length}B, ${sizes.length} sizes)`
);
