// Zero-dependency EXIF & image metadata extractor (JPEG APP1 / PNG / WebP / SVG)

export interface ImageExifInfo {
  fileName?: string;
  format: string;
  fileSize?: number;
  width: number;
  height: number;
  aspectRatio: string;
  megapixels: string;
  colorSpace?: string;
  bitDepth?: string;
  make?: string;
  model?: string;
  lensModel?: string;
  dateTime?: string;
  focalLength?: string;
  fNumber?: string;
  exposureTime?: string;
  iso?: string;
  software?: string;
  orientation?: string;
  hasCameraExif: boolean;
}

function computeGcd(a: number, b: number): number {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y) {
    const t = y;
    y = x % y;
    x = t;
  }
  return x || 1;
}

function formatAspectRatio(w: number, h: number): string {
  if (!w || !h) return '—';
  const g = computeGcd(w, h);
  const rw = Math.round(w / g);
  const rh = Math.round(h / g);
  if (rw <= 32 && rh <= 32) return `${rw}:${rh}`;
  return `${(w / h).toFixed(2)}:1`;
}

function formatExposure(val: number): string {
  if (!Number.isFinite(val) || val <= 0) return '';
  if (val >= 1) return `${val.toFixed(1).replace(/\.0$/, '')}s`;
  const denom = Math.round(1 / val);
  return denom > 1 ? `1/${denom}s` : `${val.toFixed(2)}s`;
}

const ORIENTATION_LABELS: Record<number, string> = {
  1: '正常 (0°)',
  2: '水平镜像',
  3: '旋转 180°',
  4: '垂直镜像',
  5: '镜像 + 逆时针 90°',
  6: '顺时针 90°',
  7: '镜像 + 顺时针 90°',
  8: '逆时针 90°',
};

function readAscii(view: DataView, start: number, len: number): string {
  const chars: string[] = [];
  const end = Math.min(view.byteLength, start + len);
  for (let i = start; i < end; i++) {
    const b = view.getUint8(i);
    if (b === 0) break;
    if (b >= 32 && b <= 126) chars.push(String.fromCharCode(b));
  }
  return chars.join('').trim();
}

function readExifFromJpeg(buf: ArrayBuffer): Partial<ImageExifInfo> {
  const out: Partial<ImageExifInfo> = {};
  const view = new DataView(buf);
  if (view.byteLength < 12 || view.getUint16(0, false) !== 0xffd8) return out;

  let offset = 2;
  while (offset + 4 < view.byteLength) {
    if (view.getUint8(offset) !== 0xff) break;
    const marker = view.getUint8(offset + 1);
    if (marker === 0xda || marker === 0xd9) break; // SOS / EOI
    const segLen = view.getUint16(offset + 2, false);
    if (segLen < 2 || offset + 2 + segLen > view.byteLength) break;

    // SOF0 / SOF2 frame dimensions
    if ((marker === 0xc0 || marker === 0xc2) && segLen >= 9) {
      out.bitDepth = `${view.getUint8(offset + 4)}-bit`;
      out.height = view.getUint16(offset + 5, false);
      out.width = view.getUint16(offset + 7, false);
    }

    // APP1 EXIF header
    if (marker === 0xe1 && segLen > 14 && readAscii(view, offset + 4, 4) === 'Exif') {
      const tiffStart = offset + 10;
      if (tiffStart + 8 <= view.byteLength) {
        const byteOrder = view.getUint16(tiffStart, false);
        const little = byteOrder === 0x4949;
        if (little || byteOrder === 0x4d4d) {
          const firstIfdOffset = view.getUint32(tiffStart + 4, little);

          const parseIfd = (ifdPos: number): Map<number, { val: unknown; raw?: number }> => {
            const tags = new Map<number, { val: unknown; raw?: number }>();
            if (ifdPos <= 0 || ifdPos + 2 > view.byteLength) return tags;
            const entries = view.getUint16(ifdPos, little);
            for (let i = 0; i < entries; i++) {
              const ePos = ifdPos + 2 + i * 12;
              if (ePos + 12 > view.byteLength) break;
              const tag = view.getUint16(ePos, little);
              const type = view.getUint16(ePos + 2, little);
              const count = view.getUint32(ePos + 4, little);
              const typeSize = type === 1 || type === 2 || type === 7 ? 1 : type === 3 ? 2 : type === 4 || type === 9 ? 4 : type === 5 || type === 10 ? 8 : 0;
              if (!typeSize) continue;
              const byteCount = count * typeSize;
              const valOffset = byteCount <= 4 ? ePos + 8 : tiffStart + view.getUint32(ePos + 8, little);
              if (valOffset < 0 || valOffset + byteCount > view.byteLength) continue;

              if (type === 2) {
                tags.set(tag, { val: readAscii(view, valOffset, count) });
              } else if (type === 3 && count >= 1) {
                const n = view.getUint16(valOffset, little);
                tags.set(tag, { val: n, raw: n });
              } else if (type === 4 && count >= 1) {
                const n = view.getUint32(valOffset, little);
                tags.set(tag, { val: n, raw: n });
              } else if (type === 5 && count >= 1) {
                const num = view.getUint32(valOffset, little);
                const den = view.getUint32(valOffset + 4, little);
                tags.set(tag, { val: den ? num / den : 0 });
              } else if (type === 10 && count >= 1) {
                const num = view.getInt32(valOffset, little);
                const den = view.getInt32(valOffset + 4, little);
                tags.set(tag, { val: den ? num / den : 0 });
              }
            }
            return tags;
          };

          const ifd0 = parseIfd(tiffStart + firstIfdOffset);
          const make = ifd0.get(0x010f)?.val;
          const model = ifd0.get(0x0110)?.val;
          const software = ifd0.get(0x0131)?.val;
          const dateTime = ifd0.get(0x0132)?.val;
          const orient = ifd0.get(0x0112)?.raw;

          if (typeof make === 'string' && make) out.make = make;
          if (typeof model === 'string' && model) out.model = model;
          if (typeof software === 'string' && software) out.software = software;
          if (typeof dateTime === 'string' && dateTime) out.dateTime = dateTime;
          if (typeof orient === 'number' && ORIENTATION_LABELS[orient]) out.orientation = ORIENTATION_LABELS[orient];

          const exifPtr = ifd0.get(0x8769)?.raw;
          if (exifPtr) {
            const exifIfd = parseIfd(tiffStart + exifPtr);
            const exp = exifIfd.get(0x829a)?.val;
            const fnum = exifIfd.get(0x829d)?.val;
            const iso = exifIfd.get(0x8827)?.val;
            const dtOrig = exifIfd.get(0x9003)?.val;
            const focal = exifIfd.get(0x920a)?.val;
            const focal35 = exifIfd.get(0xa405)?.val;
            const lens = exifIfd.get(0xa434)?.val;
            const cs = exifIfd.get(0xa001)?.raw;

            if (typeof exp === 'number' && exp > 0) out.exposureTime = formatExposure(exp);
            if (typeof fnum === 'number' && fnum > 0) out.fNumber = `f/${Number(fnum.toFixed(1))}`;
            if (typeof iso === 'number' && iso > 0) out.iso = `ISO ${iso}`;
            if (typeof dtOrig === 'string' && dtOrig) out.dateTime = dtOrig;
            if (typeof focal === 'number' && focal > 0) {
              out.focalLength = `${Math.round(focal)}mm${typeof focal35 === 'number' && focal35 > 0 && focal35 !== Math.round(focal) ? ` (等效 ${focal35}mm)` : ''}`;
            }
            if (typeof lens === 'string' && lens) out.lensModel = lens;
            if (cs === 1) out.colorSpace = 'sRGB';
            else if (cs === 65535) out.colorSpace = 'Uncalibrated / Adobe RGB';
          }
        }
      }
    }

    offset += 2 + segLen;
  }

  return out;
}

function readPngHeader(buf: ArrayBuffer): Partial<ImageExifInfo> {
  const view = new DataView(buf);
  if (view.byteLength < 26) return {};
  if (view.getUint32(0, false) !== 0x89504e47) return {};
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  const bitDepth = view.getUint8(24);
  const colorType = view.getUint8(25);
  const csMap: Record<number, string> = {
    0: '灰度 (Grayscale)',
    2: 'RGB',
    3: '索引色 (Indexed)',
    4: '灰度 + Alpha',
    6: 'RGBA (含透明通道)',
  };
  return {
    width,
    height,
    bitDepth: `${bitDepth}-bit`,
    colorSpace: csMap[colorType] || 'sRGB',
  };
}

export async function parseImageExif(
  fileOrMeta: File | { name?: string; size?: number; format?: string },
  naturalWidth = 0,
  naturalHeight = 0
): Promise<ImageExifInfo> {
  const isFile = typeof File !== 'undefined' && fileOrMeta instanceof File;
  const name = isFile ? fileOrMeta.name : fileOrMeta.name || '';
  const fallbackFmt = fileOrMeta instanceof File ? fileOrMeta.type.split('/')[1] : fileOrMeta.format;
  const ext = (name.split('.').pop() || fallbackFmt || 'IMG').toUpperCase();

  let parsed: Partial<ImageExifInfo> = {};
  if (isFile) {
    try {
      const headLen = Math.min(fileOrMeta.size, 256 * 1024);
      const buf = await fileOrMeta.slice(0, headLen).arrayBuffer();
      if (ext === 'JPG' || ext === 'JPEG' || ext === 'JFIF') {
        parsed = readExifFromJpeg(buf);
      } else if (ext === 'PNG') {
        parsed = readPngHeader(buf);
      }
    } catch {
      // Fall back to image natural dimensions
    }
  }

  const width = naturalWidth || parsed.width || 0;
  const height = naturalHeight || parsed.height || 0;
  const mp = width && height ? `${((width * height) / 1_000_000).toFixed(2)} MP` : '—';
  const hasCameraExif = Boolean(
    parsed.make || parsed.model || parsed.lensModel || parsed.focalLength || parsed.fNumber || parsed.exposureTime || parsed.iso
  );

  return {
    fileName: name,
    format: ext,
    fileSize: isFile ? fileOrMeta.size : fileOrMeta.size,
    width,
    height,
    aspectRatio: formatAspectRatio(width, height),
    megapixels: mp,
    colorSpace: parsed.colorSpace || (ext === 'SVG' ? '矢量 sRGB' : 'sRGB'),
    bitDepth: parsed.bitDepth || (ext === 'SVG' ? '无损矢量' : '8-bit'),
    make: parsed.make,
    model: parsed.model,
    lensModel: parsed.lensModel,
    dateTime: parsed.dateTime,
    focalLength: parsed.focalLength,
    fNumber: parsed.fNumber,
    exposureTime: parsed.exposureTime,
    iso: parsed.iso,
    software: parsed.software,
    orientation: parsed.orientation,
    hasCameraExif,
  };
}
