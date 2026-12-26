import { Dwg_File_Type, LibreDwg } from '@mlightcad/libredwg-web';
import type { DwgDatabase, DwgEntity } from '@mlightcad/libredwg-web';

// ============================================================================
// UNIFIED HIGH-PERFORMANCE CAD ENGINE (DWG via LibreDWG WASM + DXF)
// Supports Model Space, Multi-Layout PaperSpace Viewports (with Twist),
// OCS Extrusion / Arbitrary Axis Algorithm, NURBS B-Splines,
// HATCH Solid/Gradient/Pattern Fills, SOLID/TRACE & Wide Polyline Fills,
// Lineweights & Dashed Linetypes, ATTRIB/MTEXT/ARCALIGNEDTEXT/TOLERANCE/TABLE,
// Spatial Chunk Culling, Adaptive LOD, Layer Manager, Smart Sheet Detection
// ============================================================================

export interface CadBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface CadLayerInfo {
  name: string;
  handle: string;
  colorHex: string;
  defaultVisible: boolean;
  entityCount: number;
}

export type CadDashStyle = 'solid' | 'dashed' | 'center' | 'dotted';

export interface CadRenderBucket {
  layer: string;
  colorHex: string;
  isAci7: boolean; // AutoCAD white/black auto-invert color
  lineWeightPx: number; // Screen-calibrated stroke thickness (0.75..3.0px)
  dashStyle: CadDashStyle;
  segments: Float32Array; // [x1, y1, x2, y2, ...]
  chunkBounds: Float32Array; // [minX, minY, maxX, maxY] per CHUNK_SEGMENTS
}

export interface CadFillBucket {
  layer: string;
  colorHex: string;
  isAci7: boolean;
  opacity: number;
  coords: Float32Array; // Packed [x0, y0, x1, y1, ...] across all rings
  ringLengths: Uint32Array; // Vertex count per ring
  polyRingCounts: Uint32Array; // Ring count per polygon (supports even-odd islands/holes)
  polyBounds: Float32Array; // [minX, minY, maxX, maxY] per polygon
}

export interface CadTextItem {
  x: number;
  y: number;
  height: number;
  rotation: number;
  text: string;
  layer: string;
  colorHex: string;
  isAci7: boolean;
  align?: 'left' | 'center' | 'right';
  baseline?: 'top' | 'middle' | 'bottom';
  xScale?: number;
}

export interface CadViewportClip {
  id: number;
  paperCenterX: number;
  paperCenterY: number;
  width: number;
  height: number;
  modelCenterX: number;
  modelCenterY: number;
  scale: number; // paperUnits / modelUnits
  twistRad: number;
  frozenLayerHandles: Set<string>;
}

export interface CadDetectedRegion {
  id: string;
  label: string;
  bounds: CadBounds;
}

export interface CadLayoutSheet {
  id: string;
  name: string;
  isModel: boolean;
  tabOrder: number;
  entityCount: number;
  segmentCount: number;
  bounds: CadBounds;
  buckets: CadRenderBucket[];
  fillBuckets?: CadFillBucket[];
  texts: CadTextItem[];
  viewports: CadViewportClip[];
  regions: CadDetectedRegion[];
}

export interface CadDocument {
  format: 'DWG' | 'DXF';
  versionLabel: string;
  fileSize: number;
  thumbnailUrl: string | null;
  layers: CadLayerInfo[];
  layouts: CadLayoutSheet[];
  totalEntities: number;
  totalSegments: number;
  truncated?: boolean;
  parseMs: number;
  warning?: string;
}

export interface CadViewerController {
  setLayout: (layoutIdx: number) => void;
  zoomToBounds: (bounds: CadBounds) => void;
  fitView: () => void;
  setLightBg: (light: boolean) => void;
  setLayerVisible: (layerName: string, visible: boolean) => void;
  setAllLayersVisible: (visible: boolean) => void;
  isolateLayer: (layerName: string | null) => void;
  setMeasureMode: (enabled: boolean) => void;
  clearMeasure: () => void;
  setBoxZoomMode: (enabled: boolean) => void;
  searchTexts: (query: string) => CadTextItem[];
  focusTextItem: (item: CadTextItem | null) => void;
  getState: () => {
    layoutIdx: number;
    lightBg: boolean;
    measureMode: boolean;
    boxZoomMode: boolean;
    hiddenLayers: Set<string>;
    isolatedLayer: string | null;
  };
  destroy: () => void;
}

const CHUNK_SEGMENTS = 256;
const MAX_TOTAL_SEGMENTS_PER_SHEET = 380000;
const MAX_FILL_VERTS_PER_SHEET = 220000;
const MAX_TEXTS_PER_SHEET = 42000;

// Standard AutoCAD DWG raw linewt enum (0..23) -> hundredths of a millimeter
const DWG_LINEWT_TO_MM100 = [
  0, 5, 9, 13, 15, 18, 20, 25, 30, 35, 40, 50,
  53, 60, 70, 80, 90, 100, 106, 120, 140, 158, 200, 211,
];

function decodeLayerLineWeightMm100(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 25;
  if (raw < 0 || raw === 29 || raw === 30 || raw === 31) return 25;
  if (raw >= 0 && raw < DWG_LINEWT_TO_MM100.length) return DWG_LINEWT_TO_MM100[raw];
  return Math.min(211, raw);
}

function decodeEntityLineWeightMm100(
  raw: number | undefined,
  layerMm100: number,
  parentMm100: number,
  entityLwIsDxfMm100: boolean
): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return layerMm100;
  if (raw === -1 || raw === 29) return layerMm100; // BYLAYER
  if (raw === -2 || raw === 30) return parentMm100; // BYBLOCK
  if (raw === -3 || raw === 31) return 25; // DEFAULT (0.25mm)
  if (!entityLwIsDxfMm100 && raw >= 0 && raw < DWG_LINEWT_TO_MM100.length) {
    return DWG_LINEWT_TO_MM100[raw];
  }
  if (raw >= 0) return Math.min(211, raw);
  return layerMm100;
}

function mm100ToScreenPx(mm100: number): number {
  if (mm100 <= 13) return 0.75;
  if (mm100 <= 22) return 1.0;
  if (mm100 <= 32) return 1.25;
  if (mm100 <= 45) return 1.7;
  if (mm100 <= 65) return 2.25;
  return 2.9;
}

function classifyLinetypeName(name?: string, pattern?: Array<{ elementLength?: number }>): CadDashStyle {
  const up = String(name || '').trim().toUpperCase();
  if (!up || up === 'CONTINUOUS' || up === 'BYLAYER' || up === 'BYBLOCK') {
    if (!pattern || pattern.length < 2) return 'solid';
  }
  if (/CENTER|AXIS|DASHDOT|PHANTOM|ISO04|ISO08|ISO10|点画|中心/i.test(up)) return 'center';
  if (/DOT(?!.*DASH)|ISO07|点线/i.test(up)) return 'dotted';
  if (/DASH|HIDDEN|BORDER|DIVIDE|ISO02|ISO03|虚线/i.test(up)) return 'dashed';

  if (Array.isArray(pattern) && pattern.length >= 2) {
    const lens = pattern.map((p) => Number(p?.elementLength || 0));
    const hasGap = lens.some((l) => l < -1e-4);
    if (!hasGap) return 'solid';
    const pos = lens.filter((l) => l > 1e-4);
    const zeros = lens.filter((l) => Math.abs(l) <= 1e-4);
    if (pos.length === 0 && zeros.length > 0) return 'dotted';
    if (lens.length >= 4 && (zeros.length > 0 || (pos.length >= 2 && Math.max(...pos) > Math.min(...pos) * 1.8))) {
      return 'center';
    }
    return 'dashed';
  }
  return 'solid';
}

// Standard AutoCAD ACI Color Table (key architectural & drafting colors 1-255)
const ACI_CORE: Record<number, string> = {
  1: '#ef4444', // Red
  2: '#eab308', // Yellow
  3: '#22c55e', // Green
  4: '#06b6d4', // Cyan
  5: '#3b82f6', // Blue
  6: '#d946ef', // Magenta
  7: '#e2e8f0', // White/Black (auto-invert)
  8: '#64748b', // Dark gray
  9: '#94a3b8', // Light gray
  10: '#f87171',
  11: '#fca5a5',
  12: '#dc2626',
  20: '#fb923c',
  30: '#f97316',
  40: '#f59e0b',
  50: '#facc15',
  60: '#a3e635',
  70: '#84cc16',
  80: '#4ade80',
  90: '#10b981',
  100: '#34d399',
  110: '#2dd4bf',
  120: '#14b8a6',
  130: '#22d3ee',
  140: '#38bdf8',
  150: '#0ea5e9',
  160: '#60a5fa',
  170: '#3b82f6',
  180: '#818cf8',
  190: '#a78bfa',
  200: '#c084fc',
  210: '#e879f9',
  220: '#f472b6',
  230: '#fb7185',
  240: '#f43f5e',
  250: '#475569',
  251: '#64748b',
  252: '#94a3b8',
  253: '#cbd5e1',
  254: '#e2e8f0',
  255: '#f8fafc',
};

function hslToHex(h: number, s: number, l: number): string {
  const s1 = s / 100;
  const l1 = l / 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = s1 * Math.min(l1, 1 - l1);
  const f = (n: number) => l1 - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  const toByte = (v: number) => Math.round(v * 255).toString(16).padStart(2, '0');
  return `#${toByte(f(0))}${toByte(f(8))}${toByte(f(4))}`;
}

function rgbIntToHex(rgb: number): string {
  const clamped = Math.max(0, Math.min(0xffffff, Math.round(rgb)));
  return '#' + clamped.toString(16).padStart(6, '0');
}

function aciToHex(aci?: number, trueColor?: number): { hex: string; isAci7: boolean } {
  if (typeof trueColor === 'number' && Number.isFinite(trueColor) && trueColor >= 0 && trueColor <= 0xffffff) {
    return { hex: rgbIntToHex(trueColor), isAci7: false };
  }
  const idx = Math.abs(Math.round(aci ?? 7));
  if (idx === 7 || idx === 0 || idx === 256) {
    return { hex: '#e2e8f0', isAci7: true };
  }
  if (ACI_CORE[idx]) return { hex: ACI_CORE[idx], isAci7: false };
  if (idx >= 10 && idx <= 249) {
    const hue = ((idx - 10) / 240) * 360;
    const band = idx % 10;
    const light = band % 2 === 1 ? 72 : 56;
    const sat = band >= 6 ? 45 : 78;
    return { hex: hslToHex(hue, sat, light), isAci7: false };
  }
  return { hex: '#94a3b8', isAci7: false };
}

function resolveLayerColor(
  colorIndex?: number,
  rgbColor?: number,
  colorName?: string
): { hex: string; isAci7: boolean } {
  if (typeof colorIndex === 'number' && Number.isFinite(colorIndex)) {
    const absIdx = Math.abs(Math.round(colorIndex));
    if (absIdx >= 1 && absIdx <= 255) {
      return aciToHex(absIdx);
    }
  }
  if (typeof rgbColor === 'number' && Number.isFinite(rgbColor) && rgbColor >= 0 && rgbColor <= 0xffffff) {
    if (rgbColor === 0xffffff && !colorName) {
      return { hex: '#e2e8f0', isAci7: true };
    }
    return { hex: rgbIntToHex(rgbColor), isAci7: false };
  }
  return { hex: '#e2e8f0', isAci7: true };
}

const colorAdaptCache = new Map<string, string>();
function adaptColorForBg(hex: string, isAci7: boolean, lightBg: boolean): string {
  if (isAci7) return lightBg ? '#1e293b' : '#e2e8f0';
  const cacheKey = `${lightBg ? 'L' : 'D'}:${hex}`;
  const cached = colorAdaptCache.get(cacheKey);
  if (cached) return cached;

  let out = hex;
  if (hex.length === 7 && hex[0] === '#') {
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
      if (lightBg && lum > 0.72) {
        if (lum > 0.94 && Math.max(r, g, b) - Math.min(r, g, b) < 18) {
          out = '#1e293b';
        } else {
          const factor = 0.58;
          const nr = Math.round(r * factor);
          const ng = Math.round(g * factor);
          const nb = Math.round(b * factor);
          out = `#${nr.toString(16).padStart(2, '0')}${ng.toString(16).padStart(2, '0')}${nb.toString(16).padStart(2, '0')}`;
        }
      } else if (!lightBg && lum < 0.14) {
        out = '#cbd5e1';
      }
    }
  }
  colorAdaptCache.set(cacheKey, out);
  return out;
}

// ============================================================================
// TEXT ESCAPE DECODER (MTEXT formatting + \U+XXXX + legacy CJK \M+nXXXX)
// ============================================================================
const mbcsDecoders = new Map<string, TextDecoder | null>();
function decodeMbcsHex(charsetCode: string, hex4: string): string {
  const encMap: Record<string, string> = {
    '1': 'shift-jis',
    '2': 'euc-kr',
    '3': 'big5',
    '4': 'euc-kr',
    '5': 'gbk',
  };
  const enc = encMap[charsetCode];
  if (!enc || typeof TextDecoder === 'undefined') return '';
  let dec = mbcsDecoders.get(enc);
  if (dec === undefined) {
    try {
      dec = new TextDecoder(enc, { fatal: false });
    } catch {
      dec = null;
    }
    mbcsDecoders.set(enc, dec);
  }
  if (!dec) return '';
  const hi = parseInt(hex4.slice(0, 2), 16);
  const lo = parseInt(hex4.slice(2, 4), 16);
  if (!Number.isFinite(hi) || !Number.isFinite(lo)) return '';
  try {
    return dec.decode(new Uint8Array([hi, lo]));
  } catch {
    return '';
  }
}

function decodeCadEscapes(raw: string, preserveNewlines: boolean): string {
  if (!raw) return '';
  let s = String(raw);
  s = s.replace(/\\U\+([0-9A-Fa-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  s = s.replace(/\\M\+([1-5])([0-9A-Fa-f]{4})/gi, (full, code, hex) => decodeMbcsHex(code, hex) || full);
  s = s.replace(/\\P/g, preserveNewlines ? '\n' : ' ');
  s = s.replace(/\\p[^;]*;/g, '');
  s = s.replace(/\\~/g, ' ');
  s = s.replace(/\\S([^;^#/]*)[#^/]([^;]*);/g, (_m, top: string, bot: string) => {
    const t = top.trim();
    const b = bot.trim();
    if (t && b) return `${t}/${b}`;
    return t || b;
  });
  s = s.replace(/\\[ACFHQTWfCcHhWwTtAaOo][^;]*;/g, '');
  s = s.replace(/\\[LlOoKk]/g, '');
  s = s.replace(/\\([{}])/g, '$1');
  s = s.replace(/\\\\/g, '\\');
  s = s.replace(/[{}]/g, '');
  s = s
    .replace(/%%[cC]/g, 'Ø')
    .replace(/%%[dD]/g, '°')
    .replace(/%%[pP]/g, '±')
    .replace(/%%[uUoO]/g, '')
    .replace(/%%v/gi, ' | ')
    .replace(/%%%/g, '%');
  return s;
}

export function cleanCadText(raw: string): string {
  return decodeCadEscapes(raw, false).replace(/\s+/g, ' ').trim();
}

function cleanCadTextLines(raw: string): string[] {
  return decodeCadEscapes(raw, true)
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line) => line.length > 0);
}

// ============================================================================
// 2D AFFINE TRANSFORM, OCS ARBITRARY AXIS ALGORITHM & NURBS B-SPLINE
// ============================================================================
interface Mat2D {
  a: number; b: number;
  c: number; d: number;
  tx: number; ty: number;
}

const IDENTITY_MAT: Mat2D = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };

function mulMat2D(p: Mat2D, l: Mat2D): Mat2D {
  return {
    a: p.a * l.a + p.c * l.b,
    b: p.b * l.a + p.d * l.b,
    c: p.a * l.c + p.c * l.d,
    d: p.b * l.c + p.d * l.d,
    tx: p.a * l.tx + p.c * l.ty + p.tx,
    ty: p.b * l.tx + p.d * l.ty + p.ty,
  };
}

function makeInsertMat(tx: number, ty: number, sx: number, sy: number, rotRad: number, bx = 0, by = 0): Mat2D {
  const cos = Math.cos(rotRad);
  const sin = Math.sin(rotRad);
  const a = cos * sx;
  const b = sin * sx;
  const c = -sin * sy;
  const d = cos * sy;
  return {
    a,
    b,
    c,
    d,
    tx: tx - (a * bx + c * by),
    ty: ty - (b * bx + d * by),
  };
}

function makeOcsMat2D(
  extrusion?: { x?: number; y?: number; z?: number } | null,
  elevation = 0
): Mat2D {
  if (!extrusion) return IDENTITY_MAT;
  const rx = Number.isFinite(extrusion.x) ? (extrusion.x as number) : 0;
  const ry = Number.isFinite(extrusion.y) ? (extrusion.y as number) : 0;
  const rz = Number.isFinite(extrusion.z) ? (extrusion.z as number) : 1;
  const len = Math.hypot(rx, ry, rz);
  if (len < 1e-9) return IDENTITY_MAT;
  const nx = rx / len;
  const ny = ry / len;
  const nz = rz / len;

  if (Math.abs(nx) < 1e-7 && Math.abs(ny) < 1e-7) {
    if (nz > 0) return IDENTITY_MAT;
    return { a: -1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
  }

  let axx: number, axy: number, axz: number;
  if (Math.abs(nx) < 1 / 64 && Math.abs(ny) < 1 / 64) {
    const al = Math.hypot(nz, nx) || 1;
    axx = nz / al;
    axy = 0;
    axz = -nx / al;
  } else {
    const al = Math.hypot(nx, ny) || 1;
    axx = -ny / al;
    axy = nx / al;
    axz = 0;
  }

  const rawAyx = ny * axz - nz * axy;
  const rawAyy = nz * axx - nx * axz;
  const rawAyz = nx * axy - ny * axx;
  const ayl = Math.hypot(rawAyx, rawAyy, rawAyz) || 1;
  const ayx = rawAyx / ayl;
  const ayy = rawAyy / ayl;

  const elev = Number.isFinite(elevation) ? elevation : 0;
  return {
    a: axx,
    b: axy,
    c: ayx,
    d: ayy,
    tx: elev * nx,
    ty: elev * ny,
  };
}

function evaluateBSplineCurve(
  degree: number,
  controlPoints: Array<{ x: number; y: number }>,
  knots?: number[],
  weights?: number[],
  closed = false
): Array<{ x: number; y: number }> {
  const n = controlPoints.length;
  if (n < 2) return controlPoints;
  const p = Math.max(1, Math.min(degree || 3, n - 1));

  let U: number[];
  const expectedKnots = n + p + 1;
  if (Array.isArray(knots) && knots.length >= expectedKnots) {
    U = knots;
  } else {
    U = new Array(expectedKnots);
    const interiorCount = n - p;
    for (let i = 0; i <= p; i++) U[i] = 0;
    for (let i = 1; i < interiorCount; i++) U[p + i] = i / interiorCount;
    for (let i = n; i < expectedKnots; i++) U[i] = 1;
  }

  const uMin = U[p];
  const uMax = U[n];
  if (!Number.isFinite(uMin) || !Number.isFinite(uMax) || uMax - uMin <= 1e-12) {
    return controlPoints;
  }

  const steps = Math.max(12, Math.min(84, n * 6));
  const out: Array<{ x: number; y: number }> = [];
  const hasWeights = Array.isArray(weights) && weights.length === n;

  const dx = new Float64Array(p + 1);
  const dy = new Float64Array(p + 1);
  const dw = new Float64Array(p + 1);

  for (let s = 0; s <= steps; s++) {
    let u = uMin + ((uMax - uMin) * s) / steps;
    if (s === steps) u = uMax - 1e-12 * Math.max(1, uMax - uMin);

    let k = p;
    let lo = p;
    let hi = n - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (u < U[mid]) {
        hi = mid - 1;
      } else if (u >= U[mid + 1]) {
        lo = mid + 1;
      } else {
        k = mid;
        break;
      }
    }
    if (k < p) k = p;
    if (k > n - 1) k = n - 1;

    for (let j = 0; j <= p; j++) {
      const idx = k - p + j;
      const pt = controlPoints[idx];
      const w = hasWeights && Number.isFinite(weights![idx]) && weights![idx] > 0 ? weights![idx] : 1;
      dx[j] = pt.x * w;
      dy[j] = pt.y * w;
      dw[j] = w;
    }

    for (let r = 1; r <= p; r++) {
      for (let j = p; j >= r; j--) {
        const i = k - p + j;
        const denom = U[i + p + 1 - r] - U[i];
        const alpha = Math.abs(denom) > 1e-12 ? (u - U[i]) / denom : 0;
        const inv = 1 - alpha;
        dx[j] = inv * dx[j - 1] + alpha * dx[j];
        dy[j] = inv * dy[j - 1] + alpha * dy[j];
        dw[j] = inv * dw[j - 1] + alpha * dw[j];
      }
    }

    const wFinal = dw[p];
    if (Math.abs(wFinal) > 1e-12) {
      const px = dx[p] / wFinal;
      const py = dy[p] / wFinal;
      if (Number.isFinite(px) && Number.isFinite(py)) {
        out.push({ x: px, y: py });
      }
    }
  }

  if (closed && out.length > 2) {
    out.push(out[0]);
  }
  return out.length >= 2 ? out : controlPoints;
}

function isFinitePoint2D(pt: any): pt is { x: number; y: number } {
  return Boolean(pt && Number.isFinite(pt.x) && Number.isFinite(pt.y));
}

/**
 * Sample a bulge arc between (x1, y1) and (x2, y2) into intermediate 2D points (excluding start, including end).
 */
function sampleBulgePoints(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  bulge: number
): Array<{ x: number; y: number }> {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const chord = Math.hypot(dx, dy);
  if (chord < 1e-6) return [{ x: x2, y: y2 }];
  const theta = 4 * Math.atan(bulge);
  const sinHalf = Math.sin(theta / 2);
  if (Math.abs(sinHalf) < 1e-6) return [{ x: x2, y: y2 }];
  const radius = Math.abs(chord / (2 * sinHalf));
  const h = (chord / 2) * ((1 - bulge * bulge) / (2 * bulge));
  const mx = (x1 + x2) / 2;
  const my = (y1 + y2) / 2;
  const nx = -dy / chord;
  const ny = dx / chord;
  const cx = mx + nx * h;
  const cy = my + ny * h;
  const startA = Math.atan2(y1 - cy, x1 - cx);
  const steps = Math.max(4, Math.min(24, Math.ceil((Math.abs(theta) / (Math.PI * 2)) * 32)));
  const pts: Array<{ x: number; y: number }> = [];
  for (let s = 1; s <= steps; s++) {
    const a = startA + (theta * s) / steps;
    pts.push(s === steps ? { x: x2, y: y2 } : { x: cx + Math.cos(a) * radius, y: cy + Math.sin(a) * radius });
  }
  return pts;
}

/**
 * Tessellate a HATCH boundary path (polyline or edges) into a closed ring of 2D OCS points.
 */
function tessellateHatchBoundaryRing(bp: any): Array<{ x: number; y: number }> {
  const ring: Array<{ x: number; y: number }> = [];
  const pushPt = (x: number, y: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (ring.length > 0) {
      const prev = ring[ring.length - 1];
      if (Math.hypot(x - prev.x, y - prev.y) < 1e-5) return;
    }
    ring.push({ x, y });
  };

  if (Array.isArray(bp?.vertices) && bp.vertices.length >= 2) {
    const verts = bp.vertices;
    const closed = Boolean(bp.isClosed ?? true);
    const count = closed ? verts.length : verts.length - 1;
    for (let i = 0; i < count; i++) {
      const p1 = verts[i];
      const p2 = verts[(i + 1) % verts.length];
      if (!isFinitePoint2D(p1) || !isFinitePoint2D(p2)) continue;
      if (ring.length === 0) pushPt(p1.x, p1.y);
      const bulge = Number((p1 as { bulge?: number }).bulge || 0);
      if (Math.abs(bulge) > 1e-4) {
        const arcPts = sampleBulgePoints(p1.x, p1.y, p2.x, p2.y, bulge);
        for (const ap of arcPts) pushPt(ap.x, ap.y);
      } else {
        pushPt(p2.x, p2.y);
      }
    }
  } else if (Array.isArray(bp?.edges)) {
    for (let e = 0; e < Math.min(bp.edges.length, 256); e++) {
      const edge = bp.edges[e];
      if (!edge) continue;
      if (edge.type === 1 || (edge.start && edge.end && !edge.center)) {
        if (isFinitePoint2D(edge.start) && isFinitePoint2D(edge.end)) {
          pushPt(edge.start.x, edge.start.y);
          pushPt(edge.end.x, edge.end.y);
        }
      } else if (edge.type === 2 && isFinitePoint2D(edge.center) && edge.radius > 0) {
        let sa = edge.startAngle ?? 0;
        let ea = edge.endAngle ?? Math.PI * 2;
        if (Math.abs(sa) > Math.PI * 2 + 0.05 || Math.abs(ea) > Math.PI * 2 + 0.05) {
          sa = (sa * Math.PI) / 180;
          ea = (ea * Math.PI) / 180;
        }
        const isCCW = edge.isCCW === undefined ? true : Boolean(edge.isCCW);
        let sweep = ea - sa;
        if (Math.abs(Math.abs(sweep) - Math.PI * 2) < 1e-4) {
          sweep = isCCW ? Math.PI * 2 : -Math.PI * 2;
        } else if (isCCW) {
          while (sweep <= 1e-9) sweep += Math.PI * 2;
        } else {
          while (sweep >= -1e-9) sweep -= Math.PI * 2;
        }
        const steps = Math.max(8, Math.min(36, Math.ceil((Math.abs(sweep) / (Math.PI * 2)) * 32)));
        for (let s = 0; s <= steps; s++) {
          const a = sa + (sweep * s) / steps;
          pushPt(edge.center.x + Math.cos(a) * edge.radius, edge.center.y + Math.sin(a) * edge.radius);
        }
      } else if (edge.type === 3 && isFinitePoint2D(edge.center) && isFinitePoint2D(edge.end)) {
        const mx = edge.end.x;
        const my = edge.end.y;
        const ratio = Number.isFinite(edge.lengthOfMinorAxis) && edge.lengthOfMinorAxis > 0 ? edge.lengthOfMinorAxis : 1;
        const minX = -my * ratio;
        const minY = mx * ratio;
        let sa = edge.startAngle ?? 0;
        let ea = edge.endAngle ?? Math.PI * 2;
        if (Math.abs(sa) > Math.PI * 2 + 0.05 || Math.abs(ea) > Math.PI * 2 + 0.05) {
          sa = (sa * Math.PI) / 180;
          ea = (ea * Math.PI) / 180;
        }
        const isCCW = edge.isCCW === undefined ? true : Boolean(edge.isCCW);
        let sweep = ea - sa;
        if (Math.abs(sweep) < 1e-6 || Math.abs(Math.abs(sweep) - Math.PI * 2) < 1e-4) {
          sweep = isCCW ? Math.PI * 2 : -Math.PI * 2;
        } else if (isCCW) {
          while (sweep <= 0) sweep += Math.PI * 2;
        } else {
          while (sweep >= 0) sweep -= Math.PI * 2;
        }
        const steps = Math.max(10, Math.min(36, Math.ceil((Math.abs(sweep) / (Math.PI * 2)) * 32)));
        for (let s = 0; s <= steps; s++) {
          const t = sa + (sweep * s) / steps;
          pushPt(
            edge.center.x + mx * Math.cos(t) + minX * Math.sin(t),
            edge.center.y + my * Math.cos(t) + minY * Math.sin(t)
          );
        }
      } else if (edge.type === 4) {
        const cpts = Array.isArray(edge.controlPoints) ? edge.controlPoints : edge.fitDatum;
        if (Array.isArray(cpts) && cpts.length >= 2) {
          const weights = cpts.every((pt: any) => typeof pt.w === 'number') ? cpts.map((pt: any) => pt.w) : undefined;
          const sampled = evaluateBSplineCurve(edge.degree || 3, cpts, edge.knots, weights, Boolean(edge.isPeriodic));
          for (const sp of sampled) pushPt(sp.x, sp.y);
        }
      }
    }
  }

  // Remove redundant closing duplicate point if matches ring[0]
  if (ring.length > 2) {
    const first = ring[0];
    const last = ring[ring.length - 1];
    if (Math.hypot(first.x - last.x, first.y - last.y) < 1e-5) {
      ring.pop();
    }
  }
  return ring;
}

// ============================================================================
// SHEET GEOMETRY ACCUMULATOR (Segments + Packed Multi-Ring Fills + Texts)
// ============================================================================
class SheetGeometryBuilder {
  private buckets = new Map<
    string,
    {
      layer: string;
      colorHex: string;
      isAci7: boolean;
      lineWeightPx: number;
      dashStyle: CadDashStyle;
      coords: number[];
    }
  >();
  private fillBuckets = new Map<
    string,
    {
      layer: string;
      colorHex: string;
      isAci7: boolean;
      opacity: number;
      coords: number[];
      ringLengths: number[];
      polyRingCounts: number[];
      polyBounds: number[];
    }
  >();

  public texts: CadTextItem[] = [];
  public entityCount = 0;
  public segmentCount = 0;
  public fillVertCount = 0;
  public truncated = false;
  public rectCandidates: CadBounds[] = [];

  public readonly maxSegments: number;
  public readonly maxFillVerts: number;
  public readonly maxTexts: number;
  public readonly maxSegsPerHatch: number;

  private sampleXs: number[] = [];
  private sampleYs: number[] = [];
  private rawMinX = Infinity;
  private rawMinY = Infinity;
  private rawMaxX = -Infinity;
  private rawMaxY = -Infinity;

  constructor(opts?: { maxSegments?: number; maxFillVerts?: number; maxTexts?: number; maxSegsPerHatch?: number }) {
    this.maxSegments = opts?.maxSegments ?? MAX_TOTAL_SEGMENTS_PER_SHEET;
    this.maxFillVerts = opts?.maxFillVerts ?? MAX_FILL_VERTS_PER_SHEET;
    this.maxTexts = opts?.maxTexts ?? MAX_TEXTS_PER_SHEET;
    this.maxSegsPerHatch = opts?.maxSegsPerHatch ?? 420;
  }

  private trackCoord(x: number, y: number): void {
    if (x < this.rawMinX) this.rawMinX = x;
    if (x > this.rawMaxX) this.rawMaxX = x;
    if (y < this.rawMinY) this.rawMinY = y;
    if (y > this.rawMaxY) this.rawMaxY = y;
  }

  private getBucket(
    layer: string,
    colorHex: string,
    isAci7: boolean,
    lineWeightPx = 1.05,
    dashStyle: CadDashStyle = 'solid'
  ) {
    const key = `${layer}\u0000${isAci7 ? '__7__' : colorHex}\u0000${lineWeightPx}\u0000${dashStyle}`;
    let b = this.buckets.get(key);
    if (!b) {
      b = { layer, colorHex, isAci7, lineWeightPx, dashStyle, coords: [] };
      this.buckets.set(key, b);
    }
    return b;
  }

  private getFillBucket(layer: string, colorHex: string, isAci7: boolean, opacity: number) {
    const opKey = Math.round(opacity * 20) / 20;
    const key = `${layer}\u0000${isAci7 ? '__7__' : colorHex}\u0000${opKey}`;
    let fb = this.fillBuckets.get(key);
    if (!fb) {
      fb = {
        layer,
        colorHex,
        isAci7,
        opacity: opKey,
        coords: [],
        ringLengths: [],
        polyRingCounts: [],
        polyBounds: [],
      };
      this.fillBuckets.set(key, fb);
    }
    return fb;
  }

  public addFilledPolygonRings(
    rings: Array<Array<{ x: number; y: number }>>,
    mat: Mat2D,
    layer: string,
    colorHex: string,
    isAci7: boolean,
    opacity: number
  ): void {
    if (this.fillVertCount >= this.maxFillVerts) return;
    const validRings: Array<number[]> = [];
    let pMinX = Infinity, pMinY = Infinity, pMaxX = -Infinity, pMaxY = -Infinity;
    let totalVerts = 0;

    for (const ring of rings) {
      if (!ring || ring.length < 3) continue;
      const flat: number[] = [];
      for (let i = 0; i < ring.length; i++) {
        const p = ring[i];
        if (!isFinitePoint2D(p)) continue;
        const wx = mat.a * p.x + mat.c * p.y + mat.tx;
        const wy = mat.b * p.x + mat.d * p.y + mat.ty;
        if (!Number.isFinite(wx) || !Number.isFinite(wy) || Math.abs(wx) > 1e11 || Math.abs(wy) > 1e11) continue;
        flat.push(wx, wy);
        if (wx < pMinX) pMinX = wx;
        if (wx > pMaxX) pMaxX = wx;
        if (wy < pMinY) pMinY = wy;
        if (wy > pMaxY) pMaxY = wy;
        this.trackCoord(wx, wy);
      }
      if (flat.length >= 6) {
        validRings.push(flat);
        totalVerts += flat.length / 2;
      }
    }

    if (!validRings.length || !Number.isFinite(pMinX)) return;
    const fb = this.getFillBucket(layer, colorHex, isAci7, opacity);
    for (const flat of validRings) {
      for (let i = 0; i < flat.length; i++) fb.coords.push(flat[i]);
      fb.ringLengths.push(flat.length / 2);
    }
    fb.polyRingCounts.push(validRings.length);
    fb.polyBounds.push(pMinX, pMinY, pMaxX, pMaxY);
    this.fillVertCount += totalVerts;
  }

  public addSegment(
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    layer: string,
    colorHex: string,
    isAci7: boolean,
    lineWeightPx = 1.05,
    dashStyle: CadDashStyle = 'solid'
  ): void {
    if (this.segmentCount >= this.maxSegments) {
      this.truncated = true;
      return;
    }
    if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) return;
    if (Math.abs(x1) > 1e11 || Math.abs(y1) > 1e11 || Math.abs(x2) > 1e11 || Math.abs(y2) > 1e11) return;
    const b = this.getBucket(layer, colorHex, isAci7, lineWeightPx, dashStyle);
    b.coords.push(x1, y1, x2, y2);
    this.segmentCount += 1;

    this.trackCoord(x1, y1);
    this.trackCoord(x2, y2);

    if (this.sampleXs.length < 24000 || (this.segmentCount & 15) === 0) {
      if (this.sampleXs.length < 40000) {
        this.sampleXs.push(x1);
        this.sampleYs.push(y1);
      }
    }
  }

  public addWideSegmentRibbon(
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    w1: number,
    w2: number,
    mat: Mat2D,
    layer: string,
    colorHex: string,
    isAci7: boolean
  ): void {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) return;
    const hw1 = Math.max(0, w1) * 0.5;
    const hw2 = Math.max(0, w2) * 0.5;
    if (hw1 < 1e-5 && hw2 < 1e-5) return;
    const nx = -dy / len;
    const ny = dx / len;
    const quad = [
      { x: x1 + nx * hw1, y: y1 + ny * hw1 },
      { x: x2 + nx * hw2, y: y2 + ny * hw2 },
      { x: x2 - nx * hw2, y: y2 - ny * hw2 },
      { x: x1 - nx * hw1, y: y1 - ny * hw1 },
    ];
    this.addFilledPolygonRings([quad], mat, layer, colorHex, isAci7, 0.92);
  }

  public addPolylineWithBulge(
    pts: Array<{ x: number; y: number; bulge?: number; startWidth?: number; endWidth?: number }>,
    closed: boolean,
    mat: Mat2D,
    layer: string,
    colorHex: string,
    isAci7: boolean,
    checkFrame = false,
    lineWeightPx = 1.05,
    dashStyle: CadDashStyle = 'solid',
    constantWidth = 0
  ): void {
    if (pts.length < 2) return;
    const count = closed ? pts.length : pts.length - 1;
    let fMinX = Infinity, fMinY = Infinity, fMaxX = -Infinity, fMaxY = -Infinity;

    for (let i = 0; i < count; i++) {
      const p1 = pts[i];
      const p2 = pts[(i + 1) % pts.length];
      if (!isFinitePoint2D(p1) || !isFinitePoint2D(p2)) continue;

      const sw = Number.isFinite(p1.startWidth) && (p1.startWidth as number) > 0
        ? (p1.startWidth as number)
        : constantWidth > 0 ? constantWidth : 0;
      const ew = Number.isFinite(p1.endWidth) && (p1.endWidth as number) > 0
        ? (p1.endWidth as number)
        : constantWidth > 0 ? constantWidth : 0;
      const hasWidth = sw > 1e-4 || ew > 1e-4;

      const bulge = p1.bulge || 0;
      if (Math.abs(bulge) > 1e-4) {
        const arcPts = sampleBulgePoints(p1.x, p1.y, p2.x, p2.y, bulge);
        let px = p1.x;
        let py = p1.y;
        const steps = arcPts.length;
        for (let s = 0; s < steps; s++) {
          const np = arcPts[s];
          if (hasWidth) {
            const wA = sw + ((ew - sw) * s) / steps;
            const wB = sw + ((ew - sw) * (s + 1)) / steps;
            this.addWideSegmentRibbon(px, py, np.x, np.y, wA, wB, mat, layer, colorHex, isAci7);
          }
          this.addSegment(
            mat.a * px + mat.c * py + mat.tx,
            mat.b * px + mat.d * py + mat.ty,
            mat.a * np.x + mat.c * np.y + mat.tx,
            mat.b * np.x + mat.d * np.y + mat.ty,
            layer,
            colorHex,
            isAci7,
            lineWeightPx,
            dashStyle
          );
          px = np.x;
          py = np.y;
        }
      } else {
        if (hasWidth) {
          this.addWideSegmentRibbon(p1.x, p1.y, p2.x, p2.y, sw, ew, mat, layer, colorHex, isAci7);
        }
        const wx1 = mat.a * p1.x + mat.c * p1.y + mat.tx;
        const wy1 = mat.b * p1.x + mat.d * p1.y + mat.ty;
        const wx2 = mat.a * p2.x + mat.c * p2.y + mat.tx;
        const wy2 = mat.b * p2.x + mat.d * p2.y + mat.ty;
        this.addSegment(wx1, wy1, wx2, wy2, layer, colorHex, isAci7, lineWeightPx, dashStyle);
        if (checkFrame) {
          if (wx1 < fMinX) fMinX = wx1; if (wx1 > fMaxX) fMaxX = wx1;
          if (wy1 < fMinY) fMinY = wy1; if (wy1 > fMaxY) fMaxY = wy1;
          if (wx2 < fMinX) fMinX = wx2; if (wx2 > fMaxX) fMaxX = wx2;
          if (wy2 < fMinY) fMinY = wy2; if (wy2 > fMaxY) fMaxY = wy2;
        }
      }
    }

    if (checkFrame && (closed || (pts.length === 5 && Math.hypot(pts[0].x - pts[4].x, pts[0].y - pts[4].y) < 1))) {
      if (pts.length >= 4 && pts.length <= 5 && Number.isFinite(fMinX)) {
        const w = fMaxX - fMinX;
        const h = fMaxY - fMinY;
        const aspect = w > 0 && h > 0 ? Math.max(w / h, h / w) : 99;
        if (w > 150 && h > 100 && aspect <= 3.2 && this.rectCandidates.length < 4000) {
          this.rectCandidates.push({ minX: fMinX, minY: fMinY, maxX: fMaxX, maxY: fMaxY });
        }
      }
    }
  }

  public addArc(
    cx: number,
    cy: number,
    r: number,
    startRad: number,
    endRad: number,
    mat: Mat2D,
    layer: string,
    colorHex: string,
    isAci7: boolean,
    isFullCircle = false,
    isCCW = true,
    lineWeightPx = 1.05,
    dashStyle: CadDashStyle = 'solid'
  ): void {
    if (!Number.isFinite(r) || r <= 1e-6) return;
    let sweep: number;
    if (isFullCircle) {
      sweep = Math.PI * 2;
    } else if (isCCW) {
      sweep = endRad - startRad;
      while (sweep <= 1e-9) sweep += Math.PI * 2;
      if (sweep > Math.PI * 2) sweep = Math.PI * 2;
    } else {
      sweep = endRad - startRad;
      while (sweep >= -1e-9) sweep -= Math.PI * 2;
      if (sweep < -Math.PI * 2) sweep = -Math.PI * 2;
    }
    const steps = Math.max(8, Math.min(48, Math.ceil((Math.abs(sweep) / (Math.PI * 2)) * 36)));
    let px = cx + Math.cos(startRad) * r;
    let py = cy + Math.sin(startRad) * r;
    for (let s = 1; s <= steps; s++) {
      const a = startRad + (sweep * s) / steps;
      const nx = cx + Math.cos(a) * r;
      const ny = cy + Math.sin(a) * r;
      this.addSegment(
        mat.a * px + mat.c * py + mat.tx,
        mat.b * px + mat.d * py + mat.ty,
        mat.a * nx + mat.c * ny + mat.tx,
        mat.b * nx + mat.d * ny + mat.ty,
        layer,
        colorHex,
        isAci7,
        lineWeightPx,
        dashStyle
      );
      px = nx;
      py = ny;
    }
  }

  public addEllipseVectors(
    cx: number,
    cy: number,
    majX: number,
    majY: number,
    minX: number,
    minY: number,
    startRad: number,
    endRad: number,
    mat: Mat2D,
    layer: string,
    colorHex: string,
    isAci7: boolean,
    isCCW = true,
    lineWeightPx = 1.05,
    dashStyle: CadDashStyle = 'solid'
  ): void {
    let sweep = endRad - startRad;
    if (Math.abs(sweep) < 1e-6 || Math.abs(Math.abs(sweep) - Math.PI * 2) < 1e-5) {
      sweep = isCCW ? Math.PI * 2 : -Math.PI * 2;
    } else if (isCCW) {
      while (sweep <= 0) sweep += Math.PI * 2;
    } else {
      while (sweep >= 0) sweep -= Math.PI * 2;
    }
    const steps = Math.max(10, Math.min(48, Math.ceil((Math.abs(sweep) / (Math.PI * 2)) * 36)));
    let px = cx + majX * Math.cos(startRad) + minX * Math.sin(startRad);
    let py = cy + majY * Math.cos(startRad) + minY * Math.sin(startRad);
    for (let s = 1; s <= steps; s++) {
      const t = startRad + (sweep * s) / steps;
      const nx = cx + majX * Math.cos(t) + minX * Math.sin(t);
      const ny = cy + majY * Math.cos(t) + minY * Math.sin(t);
      this.addSegment(
        mat.a * px + mat.c * py + mat.tx,
        mat.b * px + mat.d * py + mat.ty,
        mat.a * nx + mat.c * ny + mat.tx,
        mat.b * nx + mat.d * ny + mat.ty,
        layer,
        colorHex,
        isAci7,
        lineWeightPx,
        dashStyle
      );
      px = nx;
      py = ny;
    }
  }

  /**
   * Generate clipped AutoCAD pattern hatch lines (ANSI31, AR-CONC, NET, brick, gypsum, etc.)
   * using exact even-odd scanline clipping against all outer + island boundary rings.
   */
  public addHatchPatternLines(
    rings: Array<Array<{ x: number; y: number }>>,
    defLines: Array<{
      angle?: number;
      base?: { x?: number; y?: number };
      offset?: { x?: number; y?: number };
      dashLengths?: number[];
    }>,
    mat: Mat2D,
    layer: string,
    colorHex: string,
    isAci7: boolean,
    fallbackAngleRad = Math.PI / 4,
    fallbackScale = 1
  ): void {
    if (!rings.length) return;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const ring of rings) {
      for (const p of ring) {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
      }
    }
    if (!Number.isFinite(minX)) return;
    const bw = maxX - minX;
    const bh = maxY - minY;
    const diag = Math.hypot(bw, bh);
    if (diag < 1e-4) return;

    const effectiveDefs =
      Array.isArray(defLines) && defLines.length > 0
        ? defLines
        : [
            {
              angle: fallbackAngleRad,
              base: { x: minX, y: minY },
              offset: {
                x: -Math.sin(fallbackAngleRad) * Math.max(diag / 20, Math.abs(fallbackScale) * 4),
                y: Math.cos(fallbackAngleRad) * Math.max(diag / 20, Math.abs(fallbackScale) * 4),
              },
              dashLengths: [],
            },
          ];

    const corners = [
      { x: minX, y: minY },
      { x: maxX, y: minY },
      { x: maxX, y: maxY },
      { x: minX, y: maxY },
    ];

    // Reserve last 28% of segment budget for walls/annotations rather than dense floor/tile hatches
    if (this.segmentCount >= this.maxSegments * 0.72) return;

    let emittedForHatch = 0;
    const MAX_SEGS_PER_HATCH = this.maxSegsPerHatch;
    const hatchLw = 0.75;

    for (let di = 0; di < Math.min(effectiveDefs.length, 14) && emittedForHatch < MAX_SEGS_PER_HATCH; di++) {
      const def = effectiveDefs[di];
      if (!def) continue;
      let ang = Number.isFinite(def.angle) ? (def.angle as number) : 0;
      if (Math.abs(ang) > Math.PI * 2 + 0.05) ang = (ang * Math.PI) / 180;
      const dx = Math.cos(ang);
      const dy = Math.sin(ang);
      const nx = -dy;
      const ny = dx;

      const bx = Number.isFinite(def.base?.x) ? (def.base!.x as number) : 0;
      const by = Number.isFinite(def.base?.y) ? (def.base!.y as number) : 0;
      let ox = Number.isFinite(def.offset?.x) ? (def.offset!.x as number) : 0;
      let oy = Number.isFinite(def.offset?.y) ? (def.offset!.y as number) : 0;

      let perp = ox * nx + oy * ny;
      if (Math.abs(perp) < 1e-6) continue;
      if (perp < 0) {
        ox = -ox;
        oy = -oy;
        perp = -perp;
      }

      let pMin = Infinity;
      let pMax = -Infinity;
      for (const c of corners) {
        const proj = (c.x - bx) * nx + (c.y - by) * ny;
        if (proj < pMin) pMin = proj;
        if (proj > pMax) pMax = proj;
      }

      const kStart = Math.floor(pMin / perp);
      const kEnd = Math.ceil(pMax / perp);
      const lineCount = kEnd - kStart + 1;
      if (lineCount <= 0 || lineCount > 500000) continue;
      const maxLinesPerDef = Math.max(24, Math.floor(110 / Math.max(1, Math.min(effectiveDefs.length, 4))));
      const stride = lineCount > maxLinesPerDef ? Math.ceil(lineCount / maxLinesPerDef) : 1;

      const dashes = Array.isArray(def.dashLengths)
        ? def.dashLengths.filter((v) => typeof v === 'number' && Number.isFinite(v))
        : [];
      let cycleLen = 0;
      for (const d of dashes) cycleLen += Math.abs(d);
      const useDashes = dashes.length >= 2 && cycleLen > 1e-5;

      const ts: number[] = [];

      for (let k = kStart; k <= kEnd && emittedForHatch < MAX_SEGS_PER_HATCH; k += stride) {
        const lx = bx + k * ox;
        const ly = by + k * oy;
        ts.length = 0;

        for (let ri = 0; ri < rings.length; ri++) {
          const ring = rings[ri];
          const rn = ring.length;
          if (rn < 3) continue;
          let p1 = ring[rn - 1];
          let d1 = (p1.x - lx) * nx + (p1.y - ly) * ny;
          for (let vi = 0; vi < rn; vi++) {
            const p2 = ring[vi];
            const d2 = (p2.x - lx) * nx + (p2.y - ly) * ny;
            if ((d1 <= 0 && d2 > 0) || (d2 <= 0 && d1 > 0)) {
              const frac = d1 / (d1 - d2);
              const ix = p1.x + (p2.x - p1.x) * frac;
              const iy = p1.y + (p2.y - p1.y) * frac;
              ts.push((ix - lx) * dx + (iy - ly) * dy);
            }
            p1 = p2;
            d1 = d2;
          }
        }

        if (ts.length < 2) continue;
        ts.sort((a, b) => a - b);

        for (let m = 0; m + 1 < ts.length && emittedForHatch < MAX_SEGS_PER_HATCH; m += 2) {
          const tA = ts[m];
          const tB = ts[m + 1];
          const span = tB - tA;
          if (span < 1e-6) continue;

          if (!useDashes || span / cycleLen > 32) {
            const sx1 = lx + tA * dx, sy1 = ly + tA * dy;
            const sx2 = lx + tB * dx, sy2 = ly + tB * dy;
            this.addSegment(
              mat.a * sx1 + mat.c * sy1 + mat.tx,
              mat.b * sx1 + mat.d * sy1 + mat.ty,
              mat.a * sx2 + mat.c * sy2 + mat.tx,
              mat.b * sx2 + mat.d * sy2 + mat.ty,
              layer,
              colorHex,
              isAci7,
              hatchLw,
              'solid'
            );
            emittedForHatch += 1;
          } else {
            let cur = Math.floor(tA / cycleLen) * cycleLen;
            let guard = 0;
            while (cur < tB && guard < 120 && emittedForHatch < MAX_SEGS_PER_HATCH) {
              for (let dIdx = 0; dIdx < dashes.length && cur < tB && emittedForHatch < MAX_SEGS_PER_HATCH; dIdx++) {
                const segLen = dashes[dIdx];
                const absLen = Math.abs(segLen);
                if (segLen >= 0) {
                  const drawLen = segLen === 0 ? Math.min(cycleLen * 0.04, diag * 0.008) : segLen;
                  const a = Math.max(tA, cur);
                  const b = Math.min(tB, cur + drawLen);
                  if (b > a + 1e-6) {
                    const sx1 = lx + a * dx, sy1 = ly + a * dy;
                    const sx2 = lx + b * dx, sy2 = ly + b * dy;
                    this.addSegment(
                      mat.a * sx1 + mat.c * sy1 + mat.tx,
                      mat.b * sx1 + mat.d * sy1 + mat.ty,
                      mat.a * sx2 + mat.c * sy2 + mat.tx,
                      mat.b * sx2 + mat.d * sy2 + mat.ty,
                      layer,
                      colorHex,
                      isAci7,
                      hatchLw,
                      'solid'
                    );
                    emittedForHatch += 1;
                  }
                }
                cur += absLen > 1e-6 ? absLen : cycleLen * 0.05;
                guard += 1;
              }
            }
          }
        }
      }
    }
  }

  public addText(item: CadTextItem): void {
    if (this.texts.length >= this.maxTexts) return;
    if (!item.text || !Number.isFinite(item.x) || !Number.isFinite(item.y)) return;
    if (Math.abs(item.x) > 1e11 || Math.abs(item.y) > 1e11) return;
    this.texts.push(item);
  }

  public computeRobustBounds(): CadBounds {
    if (!Number.isFinite(this.rawMinX)) {
      if (this.texts.length > 0) {
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const t of this.texts) {
          if (t.x < minX) minX = t.x;
          if (t.x > maxX) maxX = t.x;
          if (t.y < minY) minY = t.y;
          if (t.y > maxY) maxY = t.y;
        }
        if (Number.isFinite(minX)) {
          const pad = Math.max(10, (maxX - minX) * 0.1, (maxY - minY) * 0.1);
          return { minX: minX - pad, minY: minY - pad, maxX: maxX + pad, maxY: maxY + pad };
        }
      }
      return { minX: 0, minY: 0, maxX: 100, maxY: 100 };
    }
    const rawW = this.rawMaxX - this.rawMinX;
    const rawH = this.rawMaxY - this.rawMinY;
    if (this.sampleXs.length >= 200) {
      const xs = this.sampleXs.slice().sort((a, b) => a - b);
      const ys = this.sampleYs.slice().sort((a, b) => a - b);
      const lo = Math.floor(xs.length * 0.012);
      const hi = Math.min(xs.length - 1, Math.ceil(xs.length * 0.988));
      const qMinX = xs[lo];
      const qMaxX = xs[hi];
      const qMinY = ys[lo];
      const qMaxY = ys[hi];
      const qW = Math.max(1e-3, qMaxX - qMinX);
      const qH = Math.max(1e-3, qMaxY - qMinY);
      if (rawW > qW * 4 || rawH > qH * 4) {
        const padX = qW * 0.08;
        const padY = qH * 0.08;
        return { minX: qMinX - padX, minY: qMinY - padY, maxX: qMaxX + padX, maxY: qMaxY + padY };
      }
    }
    return { minX: this.rawMinX, minY: this.rawMinY, maxX: this.rawMaxX, maxY: this.rawMaxY };
  }

  public finalizeBuckets(): CadRenderBucket[] {
    const result: CadRenderBucket[] = [];
    for (const b of this.buckets.values()) {
      if (b.coords.length < 4) {
        b.coords.length = 0;
        continue;
      }
      const segs = new Float32Array(b.coords);
      b.coords.length = 0; // Release JS number[] immediately to halve peak RAM
      const numSegs = segs.length / 4;
      const numChunks = Math.ceil(numSegs / CHUNK_SEGMENTS);
      const chunkBounds = new Float32Array(numChunks * 4);
      for (let c = 0; c < numChunks; c++) {
        const start = c * CHUNK_SEGMENTS * 4;
        const end = Math.min(segs.length, (c + 1) * CHUNK_SEGMENTS * 4);
        let cMinX = Infinity, cMinY = Infinity, cMaxX = -Infinity, cMaxY = -Infinity;
        for (let i = start; i < end; i += 4) {
          const x1 = segs[i], y1 = segs[i + 1], x2 = segs[i + 2], y2 = segs[i + 3];
          if (x1 < cMinX) cMinX = x1; if (x1 > cMaxX) cMaxX = x1;
          if (x2 < cMinX) cMinX = x2; if (x2 > cMaxX) cMaxX = x2;
          if (y1 < cMinY) cMinY = y1; if (y1 > cMaxY) cMaxY = y1;
          if (y2 < cMinY) cMinY = y2; if (y2 > cMaxY) cMaxY = y2;
        }
        chunkBounds[c * 4] = cMinX;
        chunkBounds[c * 4 + 1] = cMinY;
        chunkBounds[c * 4 + 2] = cMaxX;
        chunkBounds[c * 4 + 3] = cMaxY;
      }
      result.push({
        layer: b.layer,
        colorHex: b.colorHex,
        isAci7: b.isAci7,
        lineWeightPx: b.lineWeightPx,
        dashStyle: b.dashStyle,
        segments: segs,
        chunkBounds,
      });
    }
    this.buckets.clear();
    this.sampleXs.length = 0;
    this.sampleYs.length = 0;
    return result;
  }

  public finalizeFillBuckets(): CadFillBucket[] {
    const result: CadFillBucket[] = [];
    for (const fb of this.fillBuckets.values()) {
      if (fb.coords.length < 6 || fb.polyRingCounts.length === 0) {
        fb.coords.length = 0;
        continue;
      }
      const coords = new Float32Array(fb.coords);
      const ringLengths = new Uint32Array(fb.ringLengths);
      const polyRingCounts = new Uint32Array(fb.polyRingCounts);
      const polyBounds = new Float32Array(fb.polyBounds);
      fb.coords.length = 0;
      fb.ringLengths.length = 0;
      fb.polyRingCounts.length = 0;
      fb.polyBounds.length = 0;
      result.push({
        layer: fb.layer,
        colorHex: fb.colorHex,
        isAci7: fb.isAci7,
        opacity: fb.opacity,
        coords,
        ringLengths,
        polyRingCounts,
        polyBounds,
      });
    }
    this.fillBuckets.clear();
    return result;
  }
}

// ============================================================================
// SMART CONSTRUCTION SHEET / TITLEBLOCK REGION DETECTOR (for Multi-Sheet Model Space!)
// ============================================================================
const SHEET_TITLE_RE =
  /(原始|拆墙|拆除|砌墙|新建|平面|布置|天花|吊顶|灯具|照明|开关|插座|给排水|水电|地面|铺装|索引|立面|剖面|节点|大样|目录|说明|门表|强弱电|空调|暖通|总图|PLAN|ELEVATION|CEILING|LIGHTING|LAYOUT|DETAIL)/i;

function detectModelSpaceRegions(builder: SheetGeometryBuilder, sheetBounds: CadBounds): CadDetectedRegion[] {
  const totalW = Math.max(1e-3, sheetBounds.maxX - sheetBounds.minX);
  const totalH = Math.max(1e-3, sheetBounds.maxY - sheetBounds.minY);
  const totalArea = totalW * totalH;

  const rawFrames = builder.rectCandidates
    .filter((r) => {
      const w = r.maxX - r.minX;
      const h = r.maxY - r.minY;
      const area = w * h;
      return area >= totalArea * 0.005 && area <= totalArea * 0.45 && w >= totalW * 0.06 && h >= totalH * 0.06;
    })
    .sort((a, b) => (b.maxX - b.minX) * (b.maxY - b.minY) - (a.maxX - a.minX) * (a.maxY - a.minY));

  const distinctFrames: CadBounds[] = [];
  for (const r of rawFrames) {
    const cx = (r.minX + r.maxX) / 2;
    const cy = (r.minY + r.maxY) / 2;
    let overlaps = false;
    for (const existing of distinctFrames) {
      if (cx >= existing.minX && cx <= existing.maxX && cy >= existing.minY && cy <= existing.maxY) {
        overlaps = true;
        break;
      }
      const ecx = (existing.minX + existing.maxX) / 2;
      const ecy = (existing.minY + existing.maxY) / 2;
      if (ecx >= r.minX && ecx <= r.maxX && ecy >= r.minY && ecy <= r.maxY) {
        overlaps = true;
        break;
      }
    }
    if (!overlaps) {
      distinctFrames.push(r);
      if (distinctFrames.length >= 48) break;
    }
  }

  if (distinctFrames.length < 2) return [];

  distinctFrames.sort((a, b) => {
    const rowDiff = (b.maxY + b.minY) / 2 - (a.maxY + a.minY) / 2;
    const avgH = (a.maxY - a.minY + (b.maxY - b.minY)) / 2;
    if (Math.abs(rowDiff) > avgH * 0.45) return rowDiff;
    return a.minX - b.minX;
  });

  return distinctFrames.map((frame, idx) => {
    const fw = frame.maxX - frame.minX;
    const fh = frame.maxY - frame.minY;
    const searchMinX = frame.minX - fw * 0.06;
    const searchMaxX = frame.maxX + fw * 0.06;
    const searchMinY = frame.minY - fh * 0.14;
    const searchMaxY = frame.maxY + fh * 0.08;

    let bestLabel = '';
    let bestScore = -1;

    for (let i = 0; i < builder.texts.length; i++) {
      const t = builder.texts[i];
      if (t.x < searchMinX || t.x > searchMaxX || t.y < searchMinY || t.y > searchMaxY) continue;
      if (t.text.length < 2 || t.text.length > 34) continue;
      if (/^[0-9.,\-+/:°Ø±\s]+$/.test(t.text)) continue;

      let score = Math.min(t.height || 10, fh * 0.2);
      if (SHEET_TITLE_RE.test(t.text)) score += 2000;
      if (/[\u4e00-\u9fa5]{2,}/.test(t.text)) score += 400;
      const relY = (t.y - frame.minY) / Math.max(1, fh);
      if (relY < 0.25 || relY > 0.8) score += 220;
      if (score > bestScore) {
        bestScore = score;
        bestLabel = t.text;
      }
    }

    const label = bestLabel ? bestLabel.slice(0, 22) : `图纸区域 #${idx + 1}`;
    const padX = fw * 0.03;
    const padY = fh * 0.03;
    return {
      id: `region_${idx}`,
      label,
      bounds: {
        minX: frame.minX - padX,
        minY: frame.minY - padY,
        maxX: frame.maxX + padX,
        maxY: frame.maxY + padY,
      },
    };
  });
}

// ============================================================================
// LIBREDWG WASM SINGLETON + DWG DATABASE CONVERTER
// ============================================================================
let libreDwgPromise: Promise<LibreDwg> | null = null;

function resolveWasmBasePath(): string {
  try {
    if (typeof self !== 'undefined' && self.location?.origin && self.location.origin !== 'null') {
      return new URL('/wasm', self.location.origin).href;
    }
  } catch {
    // Fall back to relative root path
  }
  return '/wasm';
}

function getLibreDwgInstance(): Promise<LibreDwg> {
  if (!libreDwgPromise) {
    libreDwgPromise = LibreDwg.create(resolveWasmBasePath()).catch((err) => {
      libreDwgPromise = null;
      throw err;
    });
  }
  return libreDwgPromise;
}

function getDwgVersionLabel(bytes: Uint8Array): string {
  const sig = String.fromCharCode(...bytes.slice(0, Math.min(6, bytes.length)));
  const map: Record<string, string> = {
    AC1032: 'AutoCAD 2018–2025 (AC1032)',
    AC1027: 'AutoCAD 2013–2017 (AC1027)',
    AC1024: 'AutoCAD 2010–2012 (AC1024)',
    AC1021: 'AutoCAD 2007–2009 (AC1021)',
    AC1018: 'AutoCAD 2004–2006 (AC1018)',
    AC1015: 'AutoCAD 2000–2002 (AC1015)',
    AC1014: 'AutoCAD R14 (AC1014)',
    AC1012: 'AutoCAD R13 (AC1012)',
  };
  return map[sig] || `AutoCAD DWG (${sig || 'Binary'})`;
}

interface TextStyleInfo {
  widthFactor: number;
  fixedHeight: number;
}

interface LayerStyleContext {
  colorMap: Map<string, { hex: string; isAci7: boolean }>;
  lwMm100Map: Map<string, number>;
  dashMap: Map<string, CadDashStyle>;
  ltypeDashMap: Map<string, CadDashStyle>;
  textStyleMap: Map<string, TextStyleInfo>;
  entityLwIsDxfMm100: boolean;
}

interface ProxyDecodeStats {
  recovered: number;
  unrecovered: number;
  unrecoveredTypes: Set<string>;
}

function hexStringToBytes(hex?: string): Uint8Array | null {
  if (!hex || typeof hex !== 'string') return null;
  const clean = hex.replace(/\s+/g, '');
  if (clean.length < 16 || clean.length % 2 !== 0) return null;
  const len = clean.length >> 1;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    const b = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    if (!Number.isFinite(b)) return null;
    out[i] = b;
  }
  return out;
}

function decodeProxyTextBytes(rawBytes: Uint8Array): string {
  if (!rawBytes.length) return '';
  // Trim trailing null bytes (1 or 2 bytes)
  let end = rawBytes.length;
  while (end > 0 && rawBytes[end - 1] === 0) end--;
  if (end <= 0) return '';
  const slice = rawBytes.subarray(0, end);

  // Heuristic: UTF-16LE if even length >= 2 (or odd with trailing 0 stripped) and high bytes frequently 0 or CJK range
  const evenEnd = end % 2 === 1 && end < rawBytes.length ? end + 1 : end;
  if (evenEnd >= 2 && evenEnd % 2 === 0 && evenEnd <= rawBytes.length) {
    let zeroOdd = 0;
    let pairs = evenEnd >> 1;
    for (let i = 1; i < evenEnd; i += 2) {
      if (rawBytes[i] === 0) zeroOdd++;
    }
    if (zeroOdd >= Math.ceil(pairs * 0.45) && typeof TextDecoder !== 'undefined') {
      try {
        const s16 = new TextDecoder('utf-16le', { fatal: false }).decode(rawBytes.subarray(0, evenEnd)).replace(/\0+$/g, '');
        if (s16.trim()) return s16;
      } catch { /* fallback */ }
    }
  }

  if (typeof TextDecoder !== 'undefined') {
    try {
      const sUtf8 = new TextDecoder('utf-8', { fatal: true }).decode(slice).replace(/\0+$/g, '');
      if (sUtf8.trim()) return sUtf8;
    } catch { /* try GBK */ }
    try {
      const sGbk = new TextDecoder('gbk', { fatal: false }).decode(slice).replace(/\0+$/g, '');
      if (sGbk.trim()) return sGbk;
    } catch { /* fallback */ }
  }
  let ascii = '';
  for (let i = 0; i < slice.length; i++) {
    if (slice[i] >= 32 && slice[i] <= 126) ascii += String.fromCharCode(slice[i]);
  }
  return ascii;
}

function circumcircle2D(
  p1: { x: number; y: number },
  p2: { x: number; y: number },
  p3: { x: number; y: number }
): { cx: number; cy: number; r: number } | null {
  const ax = p1.x, ay = p1.y;
  const bx = p2.x, by = p2.y;
  const cx = p3.x, cy = p3.y;
  const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
  if (Math.abs(d) < 1e-9) return null;
  const a2 = ax * ax + ay * ay;
  const b2 = bx * bx + by * by;
  const c2 = cx * cx + cy * cy;
  const ux = (a2 * (by - cy) + b2 * (cy - ay) + c2 * (ay - by)) / d;
  const uy = (a2 * (cx - bx) + b2 * (ax - cx) + c2 * (bx - ax)) / d;
  const r = Math.hypot(ax - ux, ay - uy);
  if (!Number.isFinite(r) || r <= 1e-7) return null;
  return { cx: ux, cy: uy, r };
}

/**
 * Decodes AutoCAD AcGi Proxy Graphics Metafile binary stream (embedded in
 * ACAD_PROXY_ENTITY and custom ARX / TArch / Express Tools entities).
 * Returns the number of geometry/text primitives emitted.
 */
function decodeProxyGraphicsMetafile(
  bytes: Uint8Array,
  builder: SheetGeometryBuilder,
  baseMat: Mat2D,
  baseLayer: string,
  baseCol: { hex: string; isAci7: boolean },
  baseLwPx: number,
  baseDash: CadDashStyle,
  styles: LayerStyleContext
): number {
  if (!bytes || bytes.length < 16) return 0;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const totalLen = bytes.length;

  // Detect whether stream starts with the standard 8-byte [version/size, totalSize] header
  let pos = 0;
  if (totalLen >= 16) {
    const h0 = dv.getUint32(0, true);
    const h1 = dv.getUint32(4, true);
    const r0 = dv.getUint32(8, true);
    const r1 = dv.getUint32(12, true);
    const validAt8 = r0 >= 8 && 8 + r0 <= totalLen && r1 >= 1 && r1 <= 48;
    const validAt0 = h0 >= 8 && h0 <= totalLen && h1 >= 1 && h1 <= 48;
    if (h1 === totalLen || (validAt8 && (!validAt0 || h0 <= 64 || h1 >= totalLen - 8))) {
      pos = 8;
    }
  }

  let curCol = baseCol;
  let curLwPx = baseLwPx;
  const curDash = baseDash;
  let fillOn = false;
  const matStack: Mat2D[] = [baseMat];
  let emitted = 0;
  let guard = 0;

  const curMat = () => matStack[matStack.length - 1];
  const readF64 = (off: number) => dv.getFloat64(off, true);
  const readI32 = (off: number) => dv.getInt32(off, true);
  const readU32 = (off: number) => dv.getUint32(off, true);
  const readPt3 = (off: number) => ({
    x: readF64(off),
    y: readF64(off + 8),
    z: readF64(off + 16),
  });

  while (pos + 8 <= totalLen && guard < 12000) {
    guard++;
    const recSize = readU32(pos);
    const opcode = readU32(pos + 4);
    if (recSize < 8 || pos + recSize > totalLen) break;

    const pStart = pos + 8;
    const pEnd = pos + recSize;
    const pLen = pEnd - pStart;
    const m = curMat();

    try {
      if (opcode === 2 && pLen >= 56) {
        // CIRCLE: center(24), radius(8), normal(24)
        const center = readPt3(pStart);
        const radius = readF64(pStart + 24);
        const normal = readPt3(pStart + 32);
        if (isFinitePoint2D(center) && Number.isFinite(radius) && radius > 1e-6) {
          const ocs = makeOcsMat2D(normal, 0);
          const em = ocs === IDENTITY_MAT ? m : mulMat2D(m, ocs);
          builder.addArc(center.x, center.y, radius, 0, Math.PI * 2, em, baseLayer, curCol.hex, curCol.isAci7, true, true, curLwPx, curDash);
          if (fillOn) {
            const ring: Array<{ x: number; y: number }> = [];
            for (let k = 0; k < 24; k++) {
              const a = (k / 24) * Math.PI * 2;
              ring.push({ x: center.x + Math.cos(a) * radius, y: center.y + Math.sin(a) * radius });
            }
            builder.addFilledPolygonRings([ring], em, baseLayer, curCol.hex, curCol.isAci7, 0.85);
          }
          emitted++;
        }
      } else if (opcode === 3 && pLen >= 72) {
        // CIRCLE_3PT: p1, p2, p3
        const p1 = readPt3(pStart);
        const p2 = readPt3(pStart + 24);
        const p3 = readPt3(pStart + 48);
        const cc = circumcircle2D(p1, p2, p3);
        if (cc) {
          builder.addArc(cc.cx, cc.cy, cc.r, 0, Math.PI * 2, m, baseLayer, curCol.hex, curCol.isAci7, true, true, curLwPx, curDash);
          emitted++;
        }
      } else if (opcode === 4 && pLen >= 88) {
        // CIRCULAR_ARC: center(24), radius(8), normal(24), startVec(24), sweepAngle(8), [arcType(4)]
        const center = readPt3(pStart);
        const radius = readF64(pStart + 24);
        const normal = readPt3(pStart + 32);
        const sv = readPt3(pStart + 56);
        const sweep = readF64(pStart + 80);
        if (isFinitePoint2D(center) && Number.isFinite(radius) && radius > 1e-6 && Number.isFinite(sweep) && Math.abs(sweep) > 1e-6) {
          const sa = Math.atan2(sv.y, sv.x);
          const sign = (normal.z || 1) < 0 ? -1 : 1;
          const ea = sa + sweep * sign;
          const startA = sweep * sign >= 0 ? sa : ea;
          const endA = sweep * sign >= 0 ? ea : sa;
          builder.addArc(center.x, center.y, radius, startA, endA, m, baseLayer, curCol.hex, curCol.isAci7, false, true, curLwPx, curDash);
          emitted++;
        }
      } else if (opcode === 5 && pLen >= 72) {
        // CIRCULAR_ARC_3PT: p1, p2, p3, [arcType(4)]
        const p1 = readPt3(pStart);
        const p2 = readPt3(pStart + 24);
        const p3 = readPt3(pStart + 48);
        const cc = circumcircle2D(p1, p2, p3);
        if (cc) {
          let a1 = Math.atan2(p1.y - cc.cy, p1.x - cc.cx);
          let a2 = Math.atan2(p2.y - cc.cy, p2.x - cc.cx);
          let a3 = Math.atan2(p3.y - cc.cy, p3.x - cc.cx);
          const norm = (a: number) => ((a % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
          const d12 = norm(a2 - a1);
          const d13 = norm(a3 - a1);
          const ccw = d12 < d13;
          builder.addArc(cc.cx, cc.cy, cc.r, ccw ? a1 : a3, ccw ? a3 : a1, m, baseLayer, curCol.hex, curCol.isAci7, false, true, curLwPx, curDash);
          emitted++;
        } else if (isFinitePoint2D(p1) && isFinitePoint2D(p3)) {
          builder.addPolylineWithBulge([p1, p2, p3], false, m, baseLayer, curCol.hex, curCol.isAci7, false, curLwPx, curDash);
          emitted++;
        }
      } else if ((opcode === 6 || opcode === 28 || opcode === 32) && pLen >= 28) {
        // POLYLINE / POLYLINE_WITH_NORMALS: count(4), count * pt3(24)
        const count = readI32(pStart);
        if (count >= 2 && count <= 50000 && pStart + 4 + count * 24 <= pEnd) {
          const pts: Array<{ x: number; y: number }> = [];
          for (let k = 0; k < count; k++) {
            const pt = readPt3(pStart + 4 + k * 24);
            if (isFinitePoint2D(pt)) pts.push(pt);
          }
          if (pts.length >= 2) {
            builder.addPolylineWithBulge(pts, false, m, baseLayer, curCol.hex, curCol.isAci7, false, curLwPx, curDash);
            emitted++;
          }
        }
      } else if (opcode === 7 && pLen >= 28) {
        // POLYGON: count(4), count * pt3(24)
        const count = readI32(pStart);
        if (count >= 3 && count <= 50000 && pStart + 4 + count * 24 <= pEnd) {
          const pts: Array<{ x: number; y: number }> = [];
          for (let k = 0; k < count; k++) {
            const pt = readPt3(pStart + 4 + k * 24);
            if (isFinitePoint2D(pt)) pts.push(pt);
          }
          if (pts.length >= 3) {
            if (fillOn) {
              builder.addFilledPolygonRings([pts], m, baseLayer, curCol.hex, curCol.isAci7, 0.88);
            }
            builder.addPolylineWithBulge(pts, true, m, baseLayer, curCol.hex, curCol.isAci7, false, curLwPx, curDash);
            emitted++;
          }
        }
      } else if (opcode === 8 && pLen >= 32) {
        // MESH: rows(4), cols(4), rows*cols * pt3(24)
        const rows = readI32(pStart);
        const cols = readI32(pStart + 4);
        if (rows >= 2 && cols >= 2 && rows * cols <= 20000 && pStart + 8 + rows * cols * 24 <= pEnd) {
          const grid: Array<{ x: number; y: number }> = [];
          for (let k = 0; k < rows * cols; k++) grid.push(readPt3(pStart + 8 + k * 24));
          for (let r = 0; r < rows; r++) {
            for (let c = 0; c < cols; c++) {
              const p = grid[r * cols + c];
              if (!isFinitePoint2D(p)) continue;
              if (c + 1 < cols) {
                const q = grid[r * cols + c + 1];
                if (isFinitePoint2D(q)) {
                  builder.addSegment(m.a * p.x + m.c * p.y + m.tx, m.b * p.x + m.d * p.y + m.ty, m.a * q.x + m.c * q.y + m.tx, m.b * q.x + m.d * q.y + m.ty, baseLayer, curCol.hex, curCol.isAci7, curLwPx, curDash);
                }
              }
              if (r + 1 < rows) {
                const q = grid[(r + 1) * cols + c];
                if (isFinitePoint2D(q)) {
                  builder.addSegment(m.a * p.x + m.c * p.y + m.tx, m.b * p.x + m.d * p.y + m.ty, m.a * q.x + m.c * q.y + m.tx, m.b * q.x + m.d * q.y + m.ty, baseLayer, curCol.hex, curCol.isAci7, curLwPx, curDash);
                }
              }
            }
          }
          emitted++;
        }
      } else if (opcode === 9 && pLen >= 16) {
        // SHELL: numPts(4), numPts*pt3(24), faceListLen(4), faceList(i32[])
        const numPts = readI32(pStart);
        const faceListOffset = pStart + 4 + numPts * 24;
        if (numPts >= 3 && numPts <= 50000 && faceListOffset + 4 <= pEnd) {
          const pts: Array<{ x: number; y: number }> = [];
          for (let k = 0; k < numPts; k++) pts.push(readPt3(pStart + 4 + k * 24));
          const faceListLen = readI32(faceListOffset);
          let fOff = faceListOffset + 4;
          let idx = 0;
          const rings: Array<Array<{ x: number; y: number }>> = [];
          while (idx < faceListLen && fOff + 4 <= pEnd) {
            const cntRaw = readI32(fOff);
            fOff += 4;
            idx++;
            const cnt = Math.abs(cntRaw);
            if (cnt < 3 || idx + cnt > faceListLen || fOff + cnt * 4 > pEnd) break;
            const ring: Array<{ x: number; y: number }> = [];
            for (let k = 0; k < cnt; k++) {
              const vi = readI32(fOff);
              fOff += 4;
              idx++;
              if (vi >= 0 && vi < pts.length && isFinitePoint2D(pts[vi])) ring.push(pts[vi]);
            }
            if (ring.length >= 3) {
              rings.push(ring);
              if (!fillOn) {
                builder.addPolylineWithBulge(ring, true, m, baseLayer, curCol.hex, curCol.isAci7, false, curLwPx, curDash);
              }
            }
          }
          if (rings.length > 0) {
            if (fillOn) builder.addFilledPolygonRings(rings, m, baseLayer, curCol.hex, curCol.isAci7, 0.85);
            emitted++;
          }
        }
      } else if (opcode === 10 && pLen >= 100) {
        // TEXT: pos(24), normal(24), dir(24), height(8), widthFactor(8), oblique(8), strLen(4) + bytes
        const pt = readPt3(pStart);
        const dir = readPt3(pStart + 48);
        const h = readF64(pStart + 72);
        const wf = readF64(pStart + 80);
        const strLen = readI32(pStart + 96);
        const strStart = pStart + 100;
        const rawLen = strLen > 0 && strStart + strLen <= pEnd ? strLen : pEnd - strStart;
        if (isFinitePoint2D(pt) && rawLen > 0 && strStart < pEnd) {
          const decoded = cleanCadText(decodeProxyTextBytes(bytes.subarray(strStart, Math.min(pEnd, strStart + rawLen))));
          if (decoded) {
            const rot = Math.hypot(dir.x, dir.y) > 1e-6 ? Math.atan2(dir.y, dir.x) : 0;
            const scaleApprox = Math.hypot(m.c, m.d) || 1;
            builder.addText({
              x: m.a * pt.x + m.c * pt.y + m.tx,
              y: m.b * pt.x + m.d * pt.y + m.ty,
              height: Math.max(1e-3, (Number.isFinite(h) && h > 1e-4 ? h : 10) * scaleApprox),
              rotation: rot + Math.atan2(m.b, m.a),
              text: decoded,
              layer: baseLayer,
              colorHex: curCol.hex,
              isAci7: curCol.isAci7,
              align: 'left',
              baseline: 'bottom',
              xScale: Number.isFinite(wf) && wf >= 0.3 && wf <= 2.5 && Math.abs(wf - 1) > 0.04 ? wf : undefined,
            });
            emitted++;
          }
        }
      } else if (opcode === 11 && pLen >= 84) {
        // TEXT2: pos(24), normal(24), dir(24), strLen(4) + padded str + ignoreLen(4) + raw(4) + style(height(8), wf(8)...)
        const pt = readPt3(pStart);
        const dir = readPt3(pStart + 48);
        const strLen = readI32(pStart + 72);
        const strStart = pStart + 76;
        if (isFinitePoint2D(pt) && strLen > 0 && strStart + strLen <= pEnd) {
          // R2007+ TEXT2 often stores UTF-16LE (strLen chars * 2 bytes) or byte count
          let byteLen = strLen;
          if (strStart + strLen * 2 + 24 <= pEnd && bytes[strStart + 1] === 0) {
            byteLen = strLen * 2;
          }
          const decoded = cleanCadText(decodeProxyTextBytes(bytes.subarray(strStart, Math.min(pEnd, strStart + byteLen))));
          if (decoded) {
            const paddedEnd = strStart + ((byteLen + 3) & ~3);
            let h = 10;
            let wf = 1;
            // TextStyle struct follows after 8 bytes (raw + ignoreLen) or immediately: search for plausible height double
            for (const offCandidate of [paddedEnd + 8, paddedEnd + 4, paddedEnd + 12]) {
              if (offCandidate + 16 <= pEnd) {
                const candH = readF64(offCandidate);
                const candWf = readF64(offCandidate + 8);
                if (Number.isFinite(candH) && candH > 0.05 && candH < 1e6) {
                  h = candH;
                  if (Number.isFinite(candWf) && candWf >= 0.25 && candWf <= 3) wf = candWf;
                  break;
                }
              }
            }
            const rot = Math.hypot(dir.x, dir.y) > 1e-6 ? Math.atan2(dir.y, dir.x) : 0;
            const scaleApprox = Math.hypot(m.c, m.d) || 1;
            builder.addText({
              x: m.a * pt.x + m.c * pt.y + m.tx,
              y: m.b * pt.x + m.d * pt.y + m.ty,
              height: Math.max(1e-3, h * scaleApprox),
              rotation: rot + Math.atan2(m.b, m.a),
              text: decoded,
              layer: baseLayer,
              colorHex: curCol.hex,
              isAci7: curCol.isAci7,
              align: 'left',
              baseline: 'bottom',
              xScale: Math.abs(wf - 1) > 0.04 ? wf : undefined,
            });
            emitted++;
          }
        }
      } else if ((opcode === 12 || opcode === 13) && pLen >= 48) {
        // XLINE / RAY: p1(24), p2(24)
        const p1 = readPt3(pStart);
        const p2 = readPt3(pStart + 24);
        if (isFinitePoint2D(p1) && isFinitePoint2D(p2)) {
          builder.addSegment(
            m.a * p1.x + m.c * p1.y + m.tx,
            m.b * p1.x + m.d * p1.y + m.ty,
            m.a * p2.x + m.c * p2.y + m.tx,
            m.b * p2.x + m.d * p2.y + m.ty,
            baseLayer,
            curCol.hex,
            curCol.isAci7,
            curLwPx,
            curDash
          );
          emitted++;
        }
      } else if (opcode === 14 && pLen >= 4) {
        const aci = readI32(pStart);
        if (aci === 0 || aci === 256) curCol = baseCol;
        else if (aci >= 1 && aci <= 255) curCol = aciToHex(aci);
      } else if (opcode === 18 && pLen >= 4) {
        fillOn = readI32(pStart) === 1;
      } else if (opcode === 19 && pLen >= 4) {
        const cm = readU32(pStart);
        const method = (cm >>> 24) & 0xff;
        if (method === 0xc2) curCol = { hex: rgbIntToHex(cm & 0xffffff), isAci7: false };
        else if (method === 0xc3) {
          const aci = cm & 0xff;
          curCol = aci === 0 || aci === 256 ? baseCol : aciToHex(aci);
        }
      } else if (opcode === 20 && pLen >= 4) {
        const lw = readI32(pStart);
        curLwPx = mm100ToScreenPx(decodeEntityLineWeightMm100(lw, styles.lwMm100Map.get(baseLayer) ?? 25, 25, true));
      } else if (opcode === 26) {
        // PUSH_MODEL_TRANSFORM: 4x4 matrix (128 bytes) or normal vector (24 bytes)
        if (pLen >= 128) {
          // AcGeMatrix3d is row-major 4x4: [m00,m01,m02,m03, m10,m11,m12,m13, ...]
          const m00 = readF64(pStart);
          const m01 = readF64(pStart + 8);
          const m03 = readF64(pStart + 24);
          const m10 = readF64(pStart + 32);
          const m11 = readF64(pStart + 40);
          const m13 = readF64(pStart + 56);
          if ([m00, m01, m03, m10, m11, m13].every(Number.isFinite)) {
            matStack.push(mulMat2D(m, { a: m00, b: m10, c: m01, d: m11, tx: m03, ty: m13 }));
          } else {
            matStack.push(m);
          }
        } else if (pLen >= 24) {
          const n = readPt3(pStart);
          const ocs = makeOcsMat2D(n, 0);
          matStack.push(ocs === IDENTITY_MAT ? m : mulMat2D(m, ocs));
        } else {
          matStack.push(m);
        }
      } else if (opcode === 27) {
        if (matStack.length > 1) matStack.pop();
      } else if (opcode === 33 && pLen >= 56) {
        // LWPOLYLINE (PLINE): flags(4), constWidth(8), elevation(8), thickness(8), normal(24), numPts(4), pts(numPts*16), [bulges], [vertIds], [widths]
        const flags = readI32(pStart);
        const constW = readF64(pStart + 4);
        const elev = readF64(pStart + 12);
        const normal = readPt3(pStart + 28);
        const numPts = readI32(pStart + 52);
        let cur = pStart + 56;
        if (numPts >= 2 && numPts <= 50000 && cur + numPts * 16 <= pEnd) {
          const verts: Array<{ x: number; y: number; bulge?: number; startWidth?: number; endWidth?: number }> = [];
          for (let k = 0; k < numPts; k++) {
            verts.push({ x: readF64(cur), y: readF64(cur + 8) });
            cur += 16;
          }
          if (cur + 4 <= pEnd) {
            const numBulges = readI32(cur);
            cur += 4;
            if (numBulges > 0 && cur + numBulges * 8 <= pEnd) {
              for (let k = 0; k < Math.min(numBulges, verts.length); k++) {
                verts[k].bulge = readF64(cur + k * 8);
              }
              cur += numBulges * 8;
            }
          }
          if (cur + 4 <= pEnd) {
            const numIds = readI32(cur);
            cur += 4;
            if (numIds > 0 && cur + numIds * 4 <= pEnd) cur += numIds * 4;
          }
          if (cur + 4 <= pEnd) {
            const numWidths = readI32(cur);
            cur += 4;
            if (numWidths > 0 && cur + numWidths * 16 <= pEnd) {
              for (let k = 0; k < Math.min(numWidths, verts.length); k++) {
                verts[k].startWidth = readF64(cur + k * 16);
                verts[k].endWidth = readF64(cur + k * 16 + 8);
              }
            }
          }
          const closed = Boolean(flags & (1 | 0x200));
          const ocs = makeOcsMat2D(normal, Number.isFinite(elev) ? elev : 0);
          const em = ocs === IDENTITY_MAT ? m : mulMat2D(m, ocs);
          builder.addPolylineWithBulge(
            verts,
            closed,
            em,
            baseLayer,
            curCol.hex,
            curCol.isAci7,
            false,
            curLwPx,
            curDash,
            Number.isFinite(constW) && constW > 0 ? constW : 0
          );
          emitted++;
        }
      }
    } catch {
      // Skip malformed individual record safely and keep advancing
    }
    pos = pEnd;
  }

  return emitted;
}

function addMTextLines(
  builder: SheetGeometryBuilder,
  rawText: string,
  pt: { x: number; y: number },
  textHeight: number,
  rotRad: number,
  attachmentPoint: number,
  lineSpacingFactor: number,
  mat: Mat2D,
  layer: string,
  col: { hex: string; isAci7: boolean },
  rectWidth = 0,
  styleWidthFactor = 1
): void {
  const rawStr = String(rawText || '');
  const lines = cleanCadTextLines(rawStr);
  if (!lines.length || !isFinitePoint2D(pt)) return;

  const ap = attachmentPoint || 1; // 1=TopLeft..9=BottomRight
  let boxAlign: 'left' | 'center' | 'right' = 'left';
  if (ap === 2 || ap === 5 || ap === 8) boxAlign = 'center';
  else if (ap === 3 || ap === 6 || ap === 9) boxAlign = 'right';

  // Detect MTEXT paragraph justification overrides (\pxqr; right, \pxqc; center, \pxql; left)
  let align: 'left' | 'center' | 'right' = boxAlign;
  let horizShift = 0;
  const pAlignMatch = rawStr.match(/\\pxq([lrc])/i);
  if (pAlignMatch && rectWidth > 1e-3) {
    const code = pAlignMatch[1].toLowerCase();
    const target: 'left' | 'center' | 'right' = code === 'r' ? 'right' : code === 'c' ? 'center' : 'left';
    if (target !== boxAlign) {
      const boxPos = boxAlign === 'left' ? 0 : boxAlign === 'center' ? 0.5 : 1;
      const targetPos = target === 'left' ? 0 : target === 'center' ? 0.5 : 1;
      horizShift = (targetPos - boxPos) * rectWidth;
      align = target;
    }
  }

  let wf = styleWidthFactor > 0.25 && styleWidthFactor < 3 ? styleWidthFactor : 1;
  const wMatch = rawStr.match(/\\W([0-9.]+);/i);
  if (wMatch) {
    const parsed = parseFloat(wMatch[1]);
    if (Number.isFinite(parsed) && parsed >= 0.3 && parsed <= 2.5) wf = parsed;
  }

  const vGroup = ap <= 3 ? 'top' : ap <= 6 ? 'middle' : 'bottom';
  let hLocal = Math.max(1e-3, textHeight || 10);
  // Honor leading inline MTEXT height overrides (\H2.5; or \H1.5x;)
  const hMatch = rawStr.match(/\\H([0-9.]+)(x?);/i);
  if (hMatch) {
    const hv = parseFloat(hMatch[1]);
    if (Number.isFinite(hv) && hv > 1e-3 && hv < 1e5) {
      hLocal = hMatch[2] ? Math.max(1e-3, hLocal * hv) : hv;
    }
  }
  const lineStep = hLocal * 1.38 * (lineSpacingFactor > 0.2 && lineSpacingFactor < 5 ? lineSpacingFactor : 1);

  const cosR = Math.cos(rotRad);
  const sinR = Math.sin(rotRad);
  const downX = sinR;
  const downY = -cosR;

  const dirWx = mat.a * cosR + mat.c * sinR;
  const dirWy = mat.b * cosR + mat.d * sinR;
  const upWx = mat.a * -sinR + mat.c * cosR;
  const upWy = mat.b * -sinR + mat.d * cosR;
  const widthScale = Math.hypot(dirWx, dirWy) || 1;
  const heightScale = Math.hypot(upWx, upWy) || widthScale;
  const det = mat.a * mat.d - mat.b * mat.c;

  let finalRot = Math.atan2(dirWy, dirWx);
  if (det < 0) {
    // Keep text inside mirrored blocks upright instead of upside-down
    finalRot += Math.PI;
    if (finalRot > Math.PI) finalRot -= Math.PI * 2;
    if (align === 'left') align = 'right';
    else if (align === 'right') align = 'left';
  }
  const combinedXScale = wf * (widthScale / heightScale);
  const xScale = Math.abs(combinedXScale - 1) > 0.04 ? Math.max(0.35, Math.min(2.5, combinedXScale)) : undefined;
  const finalHeight = Math.max(1e-3, hLocal * heightScale);

  const totalBlockH = (lines.length - 1) * lineStep;
  let startOffset = 0;
  let baseline: 'top' | 'middle' | 'bottom' = 'top';
  if (vGroup === 'top') {
    startOffset = 0;
    baseline = 'top';
  } else if (vGroup === 'middle') {
    startOffset = -totalBlockH / 2;
    baseline = 'middle';
  } else {
    startOffset = -totalBlockH;
    baseline = 'bottom';
  }

  const baseX = pt.x + cosR * horizShift;
  const baseY = pt.y + sinR * horizShift;

  for (let li = 0; li < lines.length; li++) {
    const off = startOffset + li * lineStep;
    const lx = baseX + downX * off;
    const ly = baseY + downY * off;
    builder.addText({
      x: mat.a * lx + mat.c * ly + mat.tx,
      y: mat.b * lx + mat.d * ly + mat.ty,
      height: finalHeight,
      rotation: finalRot,
      text: lines[li],
      layer,
      colorHex: col.hex,
      isAci7: col.isAci7,
      align,
      baseline,
      xScale,
    });
  }
}

function convertEntitiesToBuilder(
  entities: DwgEntity[],
  builder: SheetGeometryBuilder,
  blockMap: Map<string, { entities: DwgEntity[]; basePoint?: { x?: number; y?: number } }>,
  blockByHandle: Map<string, { entities: DwgEntity[]; basePoint?: { x?: number; y?: number } }>,
  styles: LayerStyleContext,
  layerEntityCounter: Map<string, number>,
  mat: Mat2D,
  parentLayer: string | null,
  parentColor: { hex: string; isAci7: boolean } | null,
  parentLwMm100: number,
  parentDash: CadDashStyle,
  depth: number,
  isModelSpace: boolean,
  viewportsOut?: CadViewportClip[],
  proxyStats?: ProxyDecodeStats,
  blockAttrOverrides?: Map<string, string>,
  visitBudget?: { visits: number; maxVisits: number }
): void {
  if (!entities || !entities.length || depth > 8) return;
  const budget = visitBudget ?? { visits: 0, maxVisits: 180000 };

  let attdefOrdinal = 0;

  const topLimit = depth === 0 ? Math.min(entities.length, 260000) : entities.length;
  for (let i = 0; i < topLimit; i++) {
    if (depth > 0 && ++budget.visits > budget.maxVisits) {
      builder.truncated = true;
      return;
    }
    const ent = entities[i] as any;
    if (!ent || !ent.type) continue;
    if (ent.isVisible === false) continue;

    // Resolve layer (entities on layer "0" inside a block inherit INSERT layer)
    const rawLayer = ent.layer || '0';
    const layer = rawLayer === '0' && parentLayer ? parentLayer : rawLayer;
    if (depth === 0) {
      builder.entityCount += 1;
    }
    layerEntityCounter.set(layer, (layerEntityCounter.get(layer) || 0) + 1);

    // Resolve color (TrueColor `ent.color`, BYBLOCK=0, ACI 1..255, BYLAYER=256)
    let col: { hex: string; isAci7: boolean };
    if (typeof ent.color === 'number' && Number.isFinite(ent.color) && ent.color >= 0 && ent.color <= 0xffffff) {
      col = { hex: rgbIntToHex(ent.color), isAci7: false };
    } else if (ent.colorIndex === 0) {
      col = parentColor || { hex: '#e2e8f0', isAci7: true };
    } else if (
      typeof ent.colorIndex === 'number' &&
      Number.isFinite(ent.colorIndex) &&
      Math.abs(ent.colorIndex) >= 1 &&
      Math.abs(ent.colorIndex) <= 255
    ) {
      col = aciToHex(ent.colorIndex);
    } else {
      col = styles.colorMap.get(layer) || { hex: '#e2e8f0', isAci7: true };
    }

    // Resolve lineweight & linetype
    const layerLwMm100 = styles.lwMm100Map.get(layer) ?? 25;
    const resolvedLwMm100 = decodeEntityLineWeightMm100(ent.lineweight, layerLwMm100, parentLwMm100, styles.entityLwIsDxfMm100);
    const lwPx = mm100ToScreenPx(resolvedLwMm100);

    const rawLt = String(ent.lineType || '').trim();
    const rawLtUp = rawLt.toUpperCase();
    let dashStyle: CadDashStyle;
    if (!rawLtUp || rawLtUp === 'BYLAYER') {
      dashStyle = styles.dashMap.get(layer) || 'solid';
    } else if (rawLtUp === 'BYBLOCK') {
      dashStyle = parentDash;
    } else {
      dashStyle = styles.ltypeDashMap.get(rawLtUp) || classifyLinetypeName(rawLt);
    }

    const type = String(ent.type).toUpperCase();

    if (type === 'VIEWPORT') {
      if (viewportsOut && ent.viewportId !== 1 && ent.width > 1e-3 && ent.height > 1e-3) {
        const statusFlags = ent.statusBitFlags || 0;
        const explicitlyOff = (statusFlags & 131072) !== 0;
        const inactive = ent.status === 0 && statusFlags === 0;
        if (!explicitlyOff && !inactive && ent.viewHeight > 1e-5) {
          const vpScale = ent.height / ent.viewHeight;
          const twist = Number.isFinite(ent.viewTwistAngle) ? ent.viewTwistAngle : 0;
          const dcX = ent.displayCenter?.x || 0;
          const dcY = ent.displayCenter?.y || 0;
          const tpX = ent.targetPoint?.x || 0;
          const tpY = ent.targetPoint?.y || 0;
          const cosT = Math.cos(-twist);
          const sinT = Math.sin(-twist);
          const modelCenterX = tpX + dcX * cosT - dcY * sinT;
          const modelCenterY = tpY + dcX * sinT + dcY * cosT;
          viewportsOut.push({
            id: ent.viewportId || viewportsOut.length + 2,
            paperCenterX: ent.viewportCenter?.x || 0,
            paperCenterY: ent.viewportCenter?.y || 0,
            width: ent.width,
            height: ent.height,
            modelCenterX,
            modelCenterY,
            scale: vpScale,
            twistRad: twist,
            frozenLayerHandles: new Set<string>(Array.isArray(ent.frozenLayerIds) ? ent.frozenLayerIds.map(String) : []),
          });
        }
      }
      continue;
    }

    if (type === 'LINE') {
      const sp = ent.startPoint;
      const ep = ent.endPoint;
      if (isFinitePoint2D(sp) && isFinitePoint2D(ep)) {
        builder.addSegment(
          mat.a * sp.x + mat.c * sp.y + mat.tx,
          mat.b * sp.x + mat.d * sp.y + mat.ty,
          mat.a * ep.x + mat.c * ep.y + mat.tx,
          mat.b * ep.x + mat.d * ep.y + mat.ty,
          layer,
          col.hex,
          col.isAci7,
          lwPx,
          dashStyle
        );
      }
      continue;
    }

    if (type === 'LWPOLYLINE') {
      const verts = ent.vertices;
      if (Array.isArray(verts) && verts.length >= 2) {
        const closed = Boolean((ent.flag || 0) & (1 | 0x200));
        const ocsMat = makeOcsMat2D(ent.extrusionDirection, ent.elevation || 0);
        const entMat = ocsMat === IDENTITY_MAT ? mat : mulMat2D(mat, ocsMat);
        const constW = Number.isFinite(ent.constantWidth) && ent.constantWidth > 0 ? ent.constantWidth : 0;
        builder.addPolylineWithBulge(
          verts,
          closed,
          entMat,
          layer,
          col.hex,
          col.isAci7,
          isModelSpace && depth <= 1,
          lwPx,
          dashStyle,
          constW
        );
      }
      continue;
    }

    if (type === 'POLYLINE' || type === 'POLYLINE2D' || type === 'POLYLINE3D') {
      const verts = ent.vertices;
      if (Array.isArray(verts) && verts.length >= 2) {
        const flags = ent.flag || 0;
        // Polyface Mesh (flag & 64): vertices with (flag & 64) are coordinates, others with (flag & 128) are face indices
        if (type === 'POLYLINE2D' && (flags & 64)) {
          const pts: Array<{ x: number; y: number }> = [];
          const faces: any[] = [];
          for (const v of verts) {
            const vf = v?.flag || 0;
            if ((vf & 128) && !(vf & 64)) faces.push(v);
            else if (isFinitePoint2D(v)) pts.push(v);
          }
          for (const f of faces) {
            const rawIdx = [f.polyfaceIndex0, f.polyfaceIndex1, f.polyfaceIndex2, f.polyfaceIndex3]
              .filter((n: any) => typeof n === 'number' && n !== 0);
            const ringPts: Array<{ x: number; y: number }> = [];
            for (const idx1 of rawIdx) {
              const vi = Math.abs(idx1) - 1;
              if (vi >= 0 && vi < pts.length) ringPts.push(pts[vi]);
            }
            if (ringPts.length >= 3) {
              builder.addPolylineWithBulge(ringPts, true, mat, layer, col.hex, col.isAci7, false, lwPx, dashStyle);
            }
          }
          continue;
        }
        const closed = Boolean(flags & 1);
        const is2d = type !== 'POLYLINE3D';
        const ocsMat = is2d ? makeOcsMat2D(ent.extrusionDirection, ent.elevation || 0) : IDENTITY_MAT;
        const entMat = ocsMat === IDENTITY_MAT ? mat : mulMat2D(mat, ocsMat);
        const constW = Number.isFinite(ent.startWidth) && ent.startWidth > 0 ? ent.startWidth : 0;
        builder.addPolylineWithBulge(
          verts,
          closed,
          entMat,
          layer,
          col.hex,
          col.isAci7,
          isModelSpace && depth <= 1,
          lwPx,
          dashStyle,
          constW
        );
      }
      continue;
    }

    if (type === 'CIRCLE') {
      if (isFinitePoint2D(ent.center) && ent.radius > 0) {
        const ocsMat = makeOcsMat2D(ent.extrusionDirection, ent.center.z || 0);
        const entMat = ocsMat === IDENTITY_MAT ? mat : mulMat2D(mat, ocsMat);
        builder.addArc(ent.center.x, ent.center.y, ent.radius, 0, Math.PI * 2, entMat, layer, col.hex, col.isAci7, true, true, lwPx, dashStyle);
      }
      continue;
    }

    if (type === 'ARC') {
      if (isFinitePoint2D(ent.center) && ent.radius > 0) {
        const ocsMat = makeOcsMat2D(ent.extrusionDirection, ent.center.z || 0);
        const entMat = ocsMat === IDENTITY_MAT ? mat : mulMat2D(mat, ocsMat);
        builder.addArc(
          ent.center.x,
          ent.center.y,
          ent.radius,
          ent.startAngle || 0,
          ent.endAngle || 0,
          entMat,
          layer,
          col.hex,
          col.isAci7,
          false,
          true,
          lwPx,
          dashStyle
        );
      }
      continue;
    }

    if (type === 'ELLIPSE') {
      if (isFinitePoint2D(ent.center) && isFinitePoint2D(ent.majorAxisEndPoint)) {
        const cx = ent.center.x, cy = ent.center.y;
        const mx = ent.majorAxisEndPoint.x;
        const my = ent.majorAxisEndPoint.y;
        const mz = ent.majorAxisEndPoint.z || 0;
        const aLen = Math.hypot(mx, my, mz);
        if (aLen > 1e-6) {
          const ratio = Number.isFinite(ent.axisRatio) && ent.axisRatio > 0 ? ent.axisRatio : 1;
          const ex = ent.extrusionDirection?.x || 0;
          const ey = ent.extrusionDirection?.y || 0;
          const ez = Number.isFinite(ent.extrusionDirection?.z) ? ent.extrusionDirection.z : 1;
          const cxMin = ey * mz - ez * my;
          const cyMin = ez * mx - ex * mz;
          const czMin = ex * my - ey * mx;
          const cLen = Math.hypot(cxMin, cyMin, czMin);
          let minX: number, minY: number;
          if (cLen > 1e-9) {
            const k = (aLen * ratio) / cLen;
            minX = cxMin * k;
            minY = cyMin * k;
          } else {
            minX = -my * ratio;
            minY = mx * ratio;
          }
          const startA = Number.isFinite(ent.startAngle) ? ent.startAngle : 0;
          const endA = Number.isFinite(ent.endAngle) ? ent.endAngle : Math.PI * 2;
          builder.addEllipseVectors(cx, cy, mx, my, minX, minY, startA, endA, mat, layer, col.hex, col.isAci7, true, lwPx, dashStyle);
        }
      }
      continue;
    }

    if (type === 'SPLINE') {
      const closed = Boolean((ent.flag || 0) & 1);
      if (Array.isArray(ent.controlPoints) && ent.controlPoints.length >= 2) {
        const sampled = evaluateBSplineCurve(ent.degree || 3, ent.controlPoints, ent.knots, ent.weights, closed);
        builder.addPolylineWithBulge(sampled, closed, mat, layer, col.hex, col.isAci7, false, lwPx, dashStyle);
      } else if (Array.isArray(ent.fitPoints) && ent.fitPoints.length >= 2) {
        builder.addPolylineWithBulge(ent.fitPoints, closed, mat, layer, col.hex, col.isAci7, false, lwPx, dashStyle);
      }
      continue;
    }

    if (type === 'SOLID' || type === 'TRACE') {
      // AutoCAD SOLID / TRACE uses bowtie order: c1, c2, c4, c3 — render as SOLID FILLED polygon!
      const ocsMat = makeOcsMat2D(ent.extrusionDirection, ent.corner1?.z || 0);
      const entMat = ocsMat === IDENTITY_MAT ? mat : mulMat2D(mat, ocsMat);
      const pts = [ent.corner1, ent.corner2, ent.corner4 || ent.corner3, ent.corner3].filter(isFinitePoint2D);
      if (pts.length >= 3) {
        builder.addFilledPolygonRings([pts], entMat, layer, col.hex, col.isAci7, 0.92);
        builder.addPolylineWithBulge(pts, true, entMat, layer, col.hex, col.isAci7, false, 0.75, 'solid');
      }
      continue;
    }

    if (type === '3DFACE') {
      const corners = [ent.corner1, ent.corner2, ent.corner3, ent.corner4].filter(isFinitePoint2D);
      const invis = ent.flag || 0;
      if (corners.length >= 3) {
        const edgeCount = corners.length === 4 ? 4 : 3;
        for (let e = 0; e < edgeCount; e++) {
          if (invis & (1 << e)) continue;
          const p1 = corners[e];
          const p2 = corners[(e + 1) % edgeCount];
          builder.addSegment(
            mat.a * p1.x + mat.c * p1.y + mat.tx,
            mat.b * p1.x + mat.d * p1.y + mat.ty,
            mat.a * p2.x + mat.c * p2.y + mat.tx,
            mat.b * p2.x + mat.d * p2.y + mat.ty,
            layer,
            col.hex,
            col.isAci7,
            lwPx,
            dashStyle
          );
        }
      }
      continue;
    }

    if (type === 'HATCH') {
      const ocsMat = makeOcsMat2D(ent.extrusionDirection, ent.elevation || 0);
      const entMat = ocsMat === IDENTITY_MAT ? mat : mulMat2D(mat, ocsMat);
      const paths = ent.boundaryPaths;
      if (Array.isArray(paths) && paths.length > 0) {
        const rings: Array<Array<{ x: number; y: number }>> = [];
        for (let p = 0; p < Math.min(paths.length, 96); p++) {
          const ring = tessellateHatchBoundaryRing(paths[p]);
          if (ring.length >= 3) rings.push(ring);
        }
        if (rings.length > 0) {
          const isSolid =
            ent.solidFill === 1 ||
            ent.gradientFlag === 1 ||
            String(ent.patternName || '').toUpperCase() === 'SOLID';
          if (isSolid) {
            builder.addFilledPolygonRings(rings, entMat, layer, col.hex, col.isAci7, ent.gradientFlag === 1 ? 0.55 : 0.65);
          } else {
            // Render real clipped AutoCAD hatch pattern lines (ANSI31, AR-CONC, NET, gypsum, etc.)!
            builder.addHatchPatternLines(
              rings,
              ent.definitionLines || [],
              entMat,
              layer,
              col.hex,
              col.isAci7,
              Number.isFinite(ent.patternAngle) ? ent.patternAngle : Math.PI / 4,
              Number.isFinite(ent.patternScale) && ent.patternScale > 0 ? ent.patternScale : 1
            );
          }
        }
      }
      continue;
    }

    if (type === 'MLINE') {
      const verts = ent.vertices;
      if (Array.isArray(verts) && verts.length >= 2) {
        const closed = Boolean((ent.flags || 0) & 2);
        const segCount = closed ? verts.length : verts.length - 1;
        const numLines = Math.max(1, Math.min(16, ent.numberOfLines || verts[0]?.lines?.length || 1));
        let drewOffsetLine = false;

        for (let li = 0; li < numLines; li++) {
          const linePts: Array<{ x: number; y: number }> = [];
          for (let vi = 0; vi < verts.length; vi++) {
            const v = verts[vi];
            if (!isFinitePoint2D(v?.vertex)) continue;
            const elem = v.lines?.[li];
            const offsetDist = Array.isArray(elem?.segmentParams) && elem.segmentParams.length > 0
              ? elem.segmentParams[0]
              : NaN;
            if (Number.isFinite(offsetDist) && isFinitePoint2D(v.miterDirection)) {
              linePts.push({
                x: v.vertex.x + v.miterDirection.x * offsetDist,
                y: v.vertex.y + v.miterDirection.y * offsetDist,
              });
              drewOffsetLine = true;
            } else {
              linePts.push({ x: v.vertex.x, y: v.vertex.y });
            }
          }
          if (linePts.length >= 2) {
            builder.addPolylineWithBulge(linePts, closed, mat, layer, col.hex, col.isAci7, false, lwPx, dashStyle);
          }
        }

        if (drewOffsetLine && numLines >= 2 && !closed && segCount >= 1) {
          for (const endIdx of [0, verts.length - 1]) {
            const v = verts[endIdx];
            if (!isFinitePoint2D(v?.vertex) || !isFinitePoint2D(v?.miterDirection)) continue;
            const d0 = v.lines?.[0]?.segmentParams?.[0];
            const d1 = v.lines?.[numLines - 1]?.segmentParams?.[0];
            if (Number.isFinite(d0) && Number.isFinite(d1) && Math.abs(d1 - d0) > 1e-4) {
              const p1x = v.vertex.x + v.miterDirection.x * d0;
              const p1y = v.vertex.y + v.miterDirection.y * d0;
              const p2x = v.vertex.x + v.miterDirection.x * d1;
              const p2y = v.vertex.y + v.miterDirection.y * d1;
              builder.addSegment(
                mat.a * p1x + mat.c * p1y + mat.tx,
                mat.b * p1x + mat.d * p1y + mat.ty,
                mat.a * p2x + mat.c * p2y + mat.tx,
                mat.b * p2x + mat.d * p2y + mat.ty,
                layer,
                col.hex,
                col.isAci7,
                lwPx,
                dashStyle
              );
            }
          }
        }
      }
      continue;
    }

    if (type === 'LEADER') {
      const verts = ent.vertices;
      if (Array.isArray(verts) && verts.length >= 2) {
        builder.addPolylineWithBulge(verts, false, mat, layer, col.hex, col.isAci7, false, lwPx, dashStyle);
        const p0 = verts[0];
        const p1 = verts[1];
        if (ent.isArrowheadEnabled !== false && isFinitePoint2D(p0) && isFinitePoint2D(p1)) {
          const dx = p1.x - p0.x;
          const dy = p1.y - p0.y;
          const segLen = Math.hypot(dx, dy);
          if (segLen > 1e-4) {
            const arrowLen = Math.min(segLen * 0.28, Math.max(segLen * 0.08, (ent.textHeight || 2.5) * 0.8));
            const ux = dx / segLen;
            const uy = dy / segLen;
            const wx = -uy * arrowLen * 0.28;
            const wy = ux * arrowLen * 0.28;
            const ax = p0.x + ux * arrowLen;
            const ay = p0.y + uy * arrowLen;
            // Solid filled leader arrowhead triangle!
            builder.addFilledPolygonRings(
              [[{ x: p0.x, y: p0.y }, { x: ax + wx, y: ay + wy }, { x: ax - wx, y: ay - wy }]],
              mat,
              layer,
              col.hex,
              col.isAci7,
              0.92
            );
          }
        }
      }
      continue;
    }

    if (type === 'MULTILEADER' || type === 'MLEADER') {
      const sections = ent.leaderSections;
      if (Array.isArray(sections)) {
        for (const sec of sections) {
          const lastPt = sec?.lastLeaderLinePoint;
          if (Array.isArray(sec?.leaderLines)) {
            for (const ll of sec.leaderLines) {
              const pts = Array.isArray(ll?.vertices) ? ll.vertices.slice() : [];
              if (isFinitePoint2D(lastPt) && pts.length > 0) pts.push(lastPt);
              if (pts.length >= 2) {
                builder.addPolylineWithBulge(pts, false, mat, layer, col.hex, col.isAci7, false, lwPx, dashStyle);
                // Solid arrowhead at tip pts[0]
                const p0 = pts[0], p1 = pts[1];
                if (isFinitePoint2D(p0) && isFinitePoint2D(p1)) {
                  const dx = p1.x - p0.x, dy = p1.y - p0.y;
                  const segLen = Math.hypot(dx, dy);
                  if (segLen > 1e-4) {
                    const aLen = Math.min(segLen * 0.3, ent.arrowheadSize || (ent.textHeight || 3) * 0.8);
                    const ux = dx / segLen, uy = dy / segLen;
                    const wx = -uy * aLen * 0.28, wy = ux * aLen * 0.28;
                    builder.addFilledPolygonRings(
                      [[{ x: p0.x, y: p0.y }, { x: p0.x + ux * aLen + wx, y: p0.y + uy * aLen + wy }, { x: p0.x + ux * aLen - wx, y: p0.y + uy * aLen - wy }]],
                      mat,
                      layer,
                      col.hex,
                      col.isAci7,
                      0.92
                    );
                  }
                }
              }
            }
          }
          if (isFinitePoint2D(lastPt) && isFinitePoint2D(sec?.doglegVector) && sec.doglegLength > 1e-4) {
            const ex = lastPt.x + sec.doglegVector.x * sec.doglegLength;
            const ey = lastPt.y + sec.doglegVector.y * sec.doglegLength;
            builder.addSegment(
              mat.a * lastPt.x + mat.c * lastPt.y + mat.tx,
              mat.b * lastPt.x + mat.d * lastPt.y + mat.ty,
              mat.a * ex + mat.c * ey + mat.tx,
              mat.b * ex + mat.d * ey + mat.ty,
              layer,
              col.hex,
              col.isAci7,
              lwPx,
              dashStyle
            );
          }
        }
      }
      if (ent.textContent) {
        const tc = ent.textContent;
        const txt = typeof tc === 'string' ? tc : tc.text || tc.defaultText || '';
        const pt = (typeof tc === 'object' ? tc.location || tc.insertionPoint : null) || ent.contentBasePosition;
        if (txt && isFinitePoint2D(pt)) {
          const rot =
            ent.textDirection && Math.hypot(ent.textDirection.x || 0, ent.textDirection.y || 0) > 1e-6
              ? Math.atan2(ent.textDirection.y, ent.textDirection.x)
              : (ent.textRotation || 0);
          addMTextLines(
            builder,
            txt,
            pt,
            ent.textHeight || tc?.textHeight || 10,
            rot,
            ent.textAttachmentPoint || 1,
            ent.textLineSpacingFactor || 1,
            mat,
            layer,
            col,
            ent.textWidth || 0
          );
        }
      }
      if (ent.blockContentId || ent.blockContent?.blockRecordId) {
        const bid = String(ent.blockContentId || ent.blockContent?.blockRecordId || '');
        const blk = blockByHandle.get(bid);
        const bp = ent.contentBasePosition || ent.blockContent?.location;
        if (blk && blk.entities.length && isFinitePoint2D(bp)) {
          const sc = ent.blockContentScale || { x: 1, y: 1 };
          const childMat = mulMat2D(
            mat,
            makeInsertMat(bp.x, bp.y, sc.x || 1, sc.y || 1, ent.blockContentRotation || 0, blk.basePoint?.x || 0, blk.basePoint?.y || 0)
          );
          let overrides: Map<string, string> | undefined;
          const bAttrs = ent.blockAttributes || ent.blockContent?.attributes;
          if (Array.isArray(bAttrs) && bAttrs.length > 0) {
            overrides = new Map<string, string>();
            for (let ai = 0; ai < bAttrs.length; ai++) {
              const ba = bAttrs[ai];
              const val = typeof ba?.text === 'string' ? ba.text : '';
              if (!val) continue;
              if (ba?.id) overrides.set(String(ba.id).toUpperCase(), val);
              const ord = typeof ba?.index === 'number' ? ba.index : ai;
              overrides.set(`__ORD_${ord}`, val);
            }
          }
          convertEntitiesToBuilder(
            blk.entities,
            builder,
            blockMap,
            blockByHandle,
            styles,
            layerEntityCounter,
            childMat,
            layer,
            col,
            resolvedLwMm100,
            dashStyle,
            depth + 1,
            false,
            undefined,
            proxyStats,
            overrides,
            budget
          );
        }
      }
      continue;
    }

    if (type === 'ACAD_TABLE') {
      const tblBlk =
        (ent.blockRecordHandle ? blockByHandle.get(String(ent.blockRecordHandle)) : null) ||
        (ent.name ? blockMap.get(String(ent.name).toUpperCase()) : null);
      if (tblBlk && tblBlk.entities.length > 0 && isFinitePoint2D(ent.startPoint)) {
        const dir = ent.directionVector;
        const rot = dir && Math.hypot(dir.x || 0, dir.y || 0) > 1e-6 ? Math.atan2(dir.y, dir.x) : 0;
        const tblMat = mulMat2D(
          mat,
          makeInsertMat(ent.startPoint.x, ent.startPoint.y, 1, 1, rot, tblBlk.basePoint?.x || 0, tblBlk.basePoint?.y || 0)
        );
        convertEntitiesToBuilder(
          tblBlk.entities,
          builder,
          blockMap,
          blockByHandle,
          styles,
          layerEntityCounter,
          tblMat,
          layer,
          col,
          resolvedLwMm100,
          dashStyle,
          depth + 1,
          false,
          undefined,
          proxyStats,
          undefined,
          budget
        );
        continue;
      }
      if (isFinitePoint2D(ent.startPoint) && Array.isArray(ent.rowHeightArr) && Array.isArray(ent.columnWidthArr)) {
        const dir = ent.directionVector;
        const rot = dir && Math.hypot(dir.x || 0, dir.y || 0) > 1e-6 ? Math.atan2(dir.y, dir.x) : 0;
        const tblMat = mulMat2D(mat, makeInsertMat(ent.startPoint.x, ent.startPoint.y, 1, 1, rot, 0, 0));
        const rows = Math.min(ent.rowCount || ent.rowHeightArr.length, ent.rowHeightArr.length);
        const cols = Math.min(ent.columnCount || ent.columnWidthArr.length, ent.columnWidthArr.length);
        let totalW = 0;
        for (let c = 0; c < cols; c++) totalW += ent.columnWidthArr[c] || 0;
        let totalH = 0;
        for (let r = 0; r < rows; r++) totalH += ent.rowHeightArr[r] || 0;
        if (totalW > 0 && totalH > 0) {
          let yCur = 0;
          for (let r = 0; r <= rows; r++) {
            builder.addSegment(
              tblMat.a * 0 + tblMat.c * yCur + tblMat.tx,
              tblMat.b * 0 + tblMat.d * yCur + tblMat.ty,
              tblMat.a * totalW + tblMat.c * yCur + tblMat.tx,
              tblMat.b * totalW + tblMat.d * yCur + tblMat.ty,
              layer,
              col.hex,
              col.isAci7,
              lwPx,
              'solid'
            );
            if (r < rows) yCur -= ent.rowHeightArr[r] || 0;
          }
          let xCur = 0;
          for (let c = 0; c <= cols; c++) {
            builder.addSegment(
              tblMat.a * xCur + tblMat.c * 0 + tblMat.tx,
              tblMat.b * xCur + tblMat.d * 0 + tblMat.ty,
              tblMat.a * xCur + tblMat.c * -totalH + tblMat.tx,
              tblMat.b * xCur + tblMat.d * -totalH + tblMat.ty,
              layer,
              col.hex,
              col.isAci7,
              lwPx,
              'solid'
            );
            if (c < cols) xCur += ent.columnWidthArr[c] || 0;
          }
          if (Array.isArray(ent.cells)) {
            let cy = 0;
            for (let r = 0; r < rows; r++) {
              const rh = ent.rowHeightArr[r] || 0;
              let cx = 0;
              for (let c = 0; c < cols; c++) {
                const cw = ent.columnWidthArr[c] || 0;
                const cell = ent.cells[r * cols + c];
                if (cell?.text) {
                  const cleaned = cleanCadText(cell.text);
                  if (cleaned) {
                    const lx = cx + cw / 2;
                    const ly = cy - rh / 2;
                    const scaleApprox = Math.hypot(tblMat.c, tblMat.d) || 1;
                    builder.addText({
                      x: tblMat.a * lx + tblMat.c * ly + tblMat.tx,
                      y: tblMat.b * lx + tblMat.d * ly + tblMat.ty,
                      height: Math.max(1e-3, (cell.textHeight || rh * 0.45) * scaleApprox),
                      rotation: Math.atan2(tblMat.b, tblMat.a),
                      text: cleaned,
                      layer,
                      colorHex: col.hex,
                      isAci7: col.isAci7,
                      align: 'center',
                      baseline: 'middle',
                    });
                  }
                }
                cx += cw;
              }
              cy -= rh;
            }
          }
        }
      }
      continue;
    }

    if (type === 'WIPEOUT') {
      // Only draw WIPEOUT frame when frame display bit (flags & 1) is explicitly enabled
      const showFrame = ent.flags === undefined ? false : Boolean(ent.flags & 1);
      const verts = ent.clippingBoundaryPath;
      if (showFrame && Array.isArray(verts) && verts.length >= 3 && isFinitePoint2D(ent.position)) {
        const u = ent.uPixel || { x: 1, y: 0 };
        const v = ent.vPixel || { x: 0, y: 1 };
        const wpts = verts.map((pt: any) => ({
          x: ent.position.x + (pt.x + 0.5) * u.x + (0.5 - pt.y) * v.x,
          y: ent.position.y + (pt.x + 0.5) * u.y + (0.5 - pt.y) * v.y,
        }));
        builder.addPolylineWithBulge(wpts, true, mat, layer, col.hex, col.isAci7, false, lwPx, dashStyle);
      }
      continue;
    }

    if (type === 'ACAD_PROXY_ENTITY') {
      const proxyBytes: Uint8Array | null =
        ent.graphicsBytes instanceof Uint8Array
          ? ent.graphicsBytes
          : hexStringToBytes(ent.graphicsData);
      let emitted = 0;
      if (proxyBytes && proxyBytes.length >= 16) {
        emitted = decodeProxyGraphicsMetafile(proxyBytes, builder, mat, layer, col, lwPx, dashStyle, styles);
      }
      if (proxyStats) {
        if (emitted > 0) {
          proxyStats.recovered += 1;
        } else {
          proxyStats.unrecovered += 1;
          if (ent.originalDxfName) proxyStats.unrecoveredTypes.add(String(ent.originalDxfName));
        }
      }
      continue;
    }

    if (type === 'SECTION') {
      const verts = ent.vertices;
      if (Array.isArray(verts) && verts.length >= 2) {
        builder.addPolylineWithBulge(verts, false, mat, layer, col.hex, col.isAci7, false, Math.max(lwPx, 1.7), 'center');
        // Draw section cut direction arrows at both ends
        const pStart = verts[0];
        const pEnd = verts[verts.length - 1];
        if (isFinitePoint2D(pStart) && isFinitePoint2D(pEnd)) {
          const dx = pEnd.x - pStart.x;
          const dy = pEnd.y - pStart.y;
          const len = Math.hypot(dx, dy);
          if (len > 1e-3) {
            const aLen = Math.min(len * 0.14, Math.max(len * 0.04, 12));
            const nx = -dy / len;
            const ny = dx / len;
            const ux = dx / len;
            const uy = dy / len;
            for (const endPt of [pStart, pEnd]) {
              const tip = { x: endPt.x + nx * aLen, y: endPt.y + ny * aLen };
              builder.addSegment(
                mat.a * endPt.x + mat.c * endPt.y + mat.tx,
                mat.b * endPt.x + mat.d * endPt.y + mat.ty,
                mat.a * tip.x + mat.c * tip.y + mat.tx,
                mat.b * tip.x + mat.d * tip.y + mat.ty,
                layer, col.hex, col.isAci7, Math.max(lwPx, 1.7), 'solid'
              );
              builder.addFilledPolygonRings(
                [[
                  tip,
                  { x: tip.x - nx * aLen * 0.45 + ux * aLen * 0.22, y: tip.y - ny * aLen * 0.45 + uy * aLen * 0.22 },
                  { x: tip.x - nx * aLen * 0.45 - ux * aLen * 0.22, y: tip.y - ny * aLen * 0.45 - uy * aLen * 0.22 },
                ]],
                mat, layer, col.hex, col.isAci7, 0.92
              );
            }
          }
        }
      }
      if (Array.isArray(ent.backLineVertices) && ent.backLineVertices.length >= 2) {
        builder.addPolylineWithBulge(ent.backLineVertices, false, mat, layer, col.hex, col.isAci7, false, 0.75, 'dashed');
      }
      if (ent.name && Array.isArray(verts) && verts.length >= 1 && isFinitePoint2D(verts[0])) {
        const cleaned = cleanCadText(ent.name);
        if (cleaned) {
          const scaleApprox = Math.hypot(mat.c, mat.d) || 1;
          builder.addText({
            x: mat.a * verts[0].x + mat.c * verts[0].y + mat.tx,
            y: mat.b * verts[0].x + mat.d * verts[0].y + mat.ty,
            height: Math.max(1e-3, 18 * scaleApprox),
            rotation: Math.atan2(mat.b, mat.a),
            text: cleaned,
            layer,
            colorHex: col.hex,
            isAci7: col.isAci7,
            align: 'center',
            baseline: 'bottom',
          });
        }
      }
      continue;
    }

    if (type === 'MESH') {
      const flatVerts = ent.vertices;
      const faces = ent.faces;
      if (Array.isArray(flatVerts) && flatVerts.length >= 9 && Array.isArray(faces) && faces.length >= 4) {
        const numPts = Math.floor(flatVerts.length / 3);
        let fi = 0;
        let faceGuard = 0;
        while (fi < faces.length && faceGuard < 20000) {
          faceGuard++;
          const cnt = faces[fi++];
          if (cnt < 3 || fi + cnt > faces.length) break;
          const ring: Array<{ x: number; y: number }> = [];
          for (let k = 0; k < cnt; k++) {
            const vi = faces[fi++];
            if (vi >= 0 && vi < numPts) {
              const x = flatVerts[vi * 3];
              const y = flatVerts[vi * 3 + 1];
              if (Number.isFinite(x) && Number.isFinite(y)) ring.push({ x, y });
            }
          }
          if (ring.length >= 3) {
            builder.addPolylineWithBulge(ring, true, mat, layer, col.hex, col.isAci7, false, lwPx, dashStyle);
          }
        }
      }
      continue;
    }

    if (type === 'SHAPE') {
      const ip = ent.insertionPoint;
      if (isFinitePoint2D(ip)) {
        const ocsMat = makeOcsMat2D(ent.extrusionDirection, (ip as { z?: number }).z || 0);
        const entMat = ocsMat === IDENTITY_MAT ? mat : mulMat2D(mat, ocsMat);
        const sz = Math.max(0.5, Number.isFinite(ent.size) && ent.size > 0 ? ent.size : 4);
        const rot = ent.rotation || 0;
        const cosR = Math.cos(rot);
        const sinR = Math.sin(rot);
        const localPts = [
          { x: -sz * 0.5, y: 0 },
          { x: -sz * 0.18, y: 0 },
          { x: -sz * 0.08, y: sz * 0.42 },
          { x: sz * 0.08, y: -sz * 0.42 },
          { x: sz * 0.18, y: 0 },
          { x: sz * 0.5, y: 0 },
        ].map((p) => ({
          x: ip.x + p.x * cosR - p.y * sinR,
          y: ip.y + p.x * sinR + p.y * cosR,
        }));
        builder.addPolylineWithBulge(localPts, false, entMat, layer, col.hex, col.isAci7, false, lwPx, 'solid');
      }
      continue;
    }

    if (type === 'RAY' || type === 'XLINE') {
      const fp = ent.firstPoint;
      const dir = ent.unitDirection;
      if (isFinitePoint2D(fp) && isFinitePoint2D(dir)) {
        const dLen = Math.hypot(dir.x, dir.y);
        if (dLen > 1e-6) {
          const ux = dir.x / dLen;
          const uy = dir.y / dLen;
          const span = 1200;
          const p1 = type === 'XLINE' ? { x: fp.x - ux * span, y: fp.y - uy * span } : fp;
          const p2 = { x: fp.x + ux * span, y: fp.y + uy * span };
          builder.addSegment(
            mat.a * p1.x + mat.c * p1.y + mat.tx,
            mat.b * p1.x + mat.d * p1.y + mat.ty,
            mat.a * p2.x + mat.c * p2.y + mat.tx,
            mat.b * p2.x + mat.d * p2.y + mat.ty,
            layer, col.hex, col.isAci7, 0.75, 'dashed'
          );
        }
      }
      continue;
    }

    if (type === 'POINT') {
      const p = ent.position;
      if (isFinitePoint2D(p)) {
        const r = 1.5;
        builder.addSegment(
          mat.a * (p.x - r) + mat.c * p.y + mat.tx, mat.b * (p.x - r) + mat.d * p.y + mat.ty,
          mat.a * (p.x + r) + mat.c * p.y + mat.tx, mat.b * (p.x + r) + mat.d * p.y + mat.ty,
          layer, col.hex, col.isAci7, 0.9, 'solid'
        );
        builder.addSegment(
          mat.a * p.x + mat.c * (p.y - r) + mat.tx, mat.b * p.x + mat.d * (p.y - r) + mat.ty,
          mat.a * p.x + mat.c * (p.y + r) + mat.tx, mat.b * p.x + mat.d * (p.y + r) + mat.ty,
          layer, col.hex, col.isAci7, 0.9, 'solid'
        );
      }
      continue;
    }

    if (type === 'IMAGE' || type === 'OLE2FRAME' || type === 'OLEFRAME') {
      let corners: Array<{ x: number; y: number }> | null = null;
      if (type === 'IMAGE' && isFinitePoint2D(ent.position) && isFinitePoint2D(ent.uPixel) && isFinitePoint2D(ent.vPixel)) {
        const w = ent.imageSize?.x || 1;
        const h = ent.imageSize?.y || 1;
        const p0 = ent.position;
        const ux = ent.uPixel.x * w, uy = ent.uPixel.y * w;
        const vx = ent.vPixel.x * h, vy = ent.vPixel.y * h;
        corners = [
          { x: p0.x, y: p0.y },
          { x: p0.x + ux, y: p0.y + uy },
          { x: p0.x + ux + vx, y: p0.y + uy + vy },
          { x: p0.x + vx, y: p0.y + vy },
        ];
      } else if (isFinitePoint2D(ent.leftUpPoint) && isFinitePoint2D(ent.rightDownPoint)) {
        const a = ent.leftUpPoint;
        const b = ent.rightDownPoint;
        corners = [
          { x: a.x, y: a.y },
          { x: b.x, y: a.y },
          { x: b.x, y: b.y },
          { x: a.x, y: b.y },
        ];
      }
      if (corners && corners.length === 4) {
        builder.addPolylineWithBulge(corners, true, mat, layer, col.hex, col.isAci7, false, 0.9, 'dashed');
        const cx = (corners[0].x + corners[2].x) * 0.5;
        const cy = (corners[0].y + corners[2].y) * 0.5;
        const hEst = Math.max(2, Math.hypot(corners[3].x - corners[0].x, corners[3].y - corners[0].y) * 0.08);
        const scaleApprox = Math.hypot(mat.c, mat.d) || 1;
        builder.addText({
          x: mat.a * cx + mat.c * cy + mat.tx,
          y: mat.b * cx + mat.d * cy + mat.ty,
          height: hEst * scaleApprox,
          rotation: Math.atan2(mat.b, mat.a),
          text: type === 'IMAGE' ? '[外部光栅图]' : `[OLE 嵌入对象${ent.oleClient ? ': ' + cleanCadText(ent.oleClient) : ''}]`,
          layer,
          colorHex: col.hex,
          isAci7: col.isAci7,
          align: 'center',
          baseline: 'middle',
        });
      }
      continue;
    }

    if (type === 'ARCALIGNEDTEXT') {
      const cleaned = cleanCadText(ent.text || '');
      if (cleaned && isFinitePoint2D(ent.center) && ent.radius > 0) {
        const ocsMat = makeOcsMat2D(ent.extrusionDirection, ent.center.z || 0);
        const entMat = ocsMat === IDENTITY_MAT ? mat : mulMat2D(mat, ocsMat);
        const sa = ent.startAngle || 0;
        const ea = ent.endAngle || Math.PI;
        let sweep = ea - sa;
        while (sweep <= 0) sweep += Math.PI * 2;
        const rEff = ent.radius + (ent.offsetFromArc || 0);
        const chars = Array.from(cleaned);
        const h = Math.max(1e-3, (ent.textSize || 10) * (Math.hypot(entMat.c, entMat.d) || 1));
        for (let ci = 0; ci < chars.length; ci++) {
          const frac = chars.length === 1 ? 0.5 : (ci + 0.5) / chars.length;
          const ang = ent.isReverse ? sa + sweep * frac : ea - sweep * frac;
          const lx = ent.center.x + Math.cos(ang) * rEff;
          const ly = ent.center.y + Math.sin(ang) * rEff;
          const tangentRot = ang - Math.PI / 2;
          const dx = Math.cos(tangentRot), dy = Math.sin(tangentRot);
          builder.addText({
            x: entMat.a * lx + entMat.c * ly + entMat.tx,
            y: entMat.b * lx + entMat.d * ly + entMat.ty,
            height: h,
            rotation: Math.atan2(entMat.b * dx + entMat.d * dy, entMat.a * dx + entMat.c * dy),
            text: chars[ci],
            layer,
            colorHex: col.hex,
            isAci7: col.isAci7,
            align: 'center',
            baseline: 'middle',
          });
        }
      }
      continue;
    }

    if (type === 'TOLERANCE') {
      const cleaned = cleanCadText(ent.text || '');
      if (cleaned && isFinitePoint2D(ent.insertionPoint)) {
        const dir = ent.xAxisDirection;
        const rot = dir && Math.hypot(dir.x || 0, dir.y || 0) > 1e-6 ? Math.atan2(dir.y, dir.x) : 0;
        const scaleApprox = Math.hypot(mat.c, mat.d) || 1;
        builder.addText({
          x: mat.a * ent.insertionPoint.x + mat.c * ent.insertionPoint.y + mat.tx,
          y: mat.b * ent.insertionPoint.x + mat.d * ent.insertionPoint.y + mat.ty,
          height: Math.max(1e-3, 6 * scaleApprox),
          rotation: rot + Math.atan2(mat.b, mat.a),
          text: cleaned,
          layer,
          colorHex: col.hex,
          isAci7: col.isAci7,
          align: 'left',
          baseline: 'middle',
        });
      }
      continue;
    }

    if (type === 'TEXT' || type === 'ATTRIB' || type === 'ATTDEF') {
      const attrFlags = ent.flags || 0;
      let overriddenText: string | undefined;
      if (type === 'ATTDEF') {
        const ord = attdefOrdinal++;
        if (blockAttrOverrides && blockAttrOverrides.size > 0) {
          const handleKey = ent.handle ? String(ent.handle).toUpperCase() : '';
          overriddenText = (handleKey ? blockAttrOverrides.get(handleKey) : undefined) ?? blockAttrOverrides.get(`__ORD_${ord}`);
        }
      }
      if ((type === 'ATTRIB' || type === 'ATTDEF') && (attrFlags & 1) && !overriddenText) continue;
      if (type === 'ATTDEF' && depth > 0 && !(attrFlags & 2) && !overriddenText) continue;

      const tb = typeof ent.text === 'object' && ent.text !== null ? ent.text : ent;
      const rawTextStr =
        overriddenText ??
        (typeof tb.text === 'string' && tb.text.length > 0
          ? tb.text
          : typeof ent.text === 'string' && ent.text.length > 0
            ? ent.text
            : typeof ent.mtext?.text === 'string' && ent.mtext.text.length > 0
              ? ent.mtext.text
              : typeof ent.defaultValue === 'string'
                ? ent.defaultValue
                : '');
      if (!rawTextStr) continue;

      const styleInfo = styles.textStyleMap.get(String(tb.styleName || ent.styleName || '').toUpperCase());
      const styleWf = styleInfo?.widthFactor || 1;
      const rawHeight = tb.textHeight > 1e-5 ? tb.textHeight : styleInfo?.fixedHeight || ent.mtext?.rectHeight || 10;

      const halign = tb.halign || 0;
      const valign = tb.valign || 0;
      const sp = tb.startPoint || ent.startPoint || ent.insertionPoint;
      const ep = tb.endPoint || ent.endPoint || ent.alignmentPoint;
      const spValid = isFinitePoint2D(sp);
      const epValid = isFinitePoint2D(ep);
      const spNonZero = spValid && Math.hypot(sp.x, sp.y) > 1e-4;
      const epNonZero = epValid && Math.hypot(ep.x, ep.y) > 1e-4;

      let pt: { x: number; y: number } | null = null;
      if ((halign === 3 || halign === 5) && spValid && epValid && (spNonZero || epNonZero)) {
        pt = { x: (sp.x + ep.x) / 2, y: (sp.y + ep.y) / 2 };
      } else if ((halign !== 0 || valign !== 0) && epValid && (epNonZero || !spNonZero)) {
        pt = ep;
      } else if (!spNonZero && epNonZero) {
        pt = ep;
      } else if (spValid) {
        pt = sp;
      } else if (epValid) {
        pt = ep;
      }

      const isMultilineAttr = (type === 'ATTRIB' || type === 'ATTDEF') && Boolean((ent.mtextFlag || 0) & (2 | 4));
      if (isMultilineAttr && ent.mtext) {
        const em = ent.mtext;
        const emPtValid = isFinitePoint2D(em.insertionPoint);
        const emPtNonZero = emPtValid && Math.hypot(em.insertionPoint.x, em.insertionPoint.y) > 1e-4;
        // Guard against libredwg-web's ATTDEF_mtext subclass returning (0,0) for ATTRIBs
        const mPt = emPtNonZero ? em.insertionPoint : (pt || (emPtValid ? em.insertionPoint : null));
        if (mPt) {
          const dir = em.direction;
          const mRot =
            dir && Math.hypot(dir.x || 0, dir.y || 0) > 1e-6
              ? Math.atan2(dir.y, dir.x)
              : (tb.rotation || 0);
          const mAp = em.attachmentPoint >= 1 && em.attachmentPoint <= 9
            ? em.attachmentPoint
            : (halign === 1 || halign === 4 ? (valign === 2 || halign === 4 ? 5 : valign === 3 ? 2 : 8) : 1);
          addMTextLines(
            builder,
            rawTextStr,
            mPt,
            rawHeight || em.rectHeight || 10,
            mRot,
            mAp,
            1,
            mat,
            layer,
            col,
            em.rectWidth || 0,
            styleWf
          );
          continue;
        }
      }

      const cleaned = cleanCadText(rawTextStr);
      if (!cleaned) continue;

      if (pt) {
        const ocsMat = makeOcsMat2D(tb.extrusionDirection || ent.extrusionDirection, tb.elevation || ent.elevation || 0);
        const entMat = ocsMat === IDENTITY_MAT ? mat : mulMat2D(mat, ocsMat);
        const rot = tb.rotation || 0;
        const cosR = Math.cos(rot);
        const sinR = Math.sin(rot);
        const dirWx = entMat.a * cosR + entMat.c * sinR;
        const dirWy = entMat.b * cosR + entMat.d * sinR;
        const upWx = entMat.a * -sinR + entMat.c * cosR;
        const upWy = entMat.b * -sinR + entMat.d * cosR;
        const widthScale = Math.hypot(dirWx, dirWy) || 1;
        const heightScale = Math.hypot(upWx, upWy) || widthScale;
        const det = entMat.a * entMat.d - entMat.b * entMat.c;

        let align: 'left' | 'center' | 'right' = 'left';
        if (halign === 1 || halign === 4 || halign === 3 || halign === 5) align = 'center';
        else if (halign === 2) align = 'right';

        let baseline: 'top' | 'middle' | 'bottom' = 'bottom';
        if (valign === 2 || halign === 4) baseline = 'middle';
        else if (valign === 3) baseline = 'top';

        let finalRot = Math.atan2(dirWy, dirWx);
        if (det < 0) {
          // Keep text inside mirrored symbols/icons upright and properly anchored!
          finalRot += Math.PI;
          if (finalRot > Math.PI) finalRot -= Math.PI * 2;
          if (align === 'left') align = 'right';
          else if (align === 'right') align = 'left';
        }

        const baseWf = Number.isFinite(tb.xScale) && tb.xScale >= 0.25 && tb.xScale <= 3 ? tb.xScale : styleWf;
        const effWf = baseWf * (widthScale / heightScale);
        const wf = Math.abs(effWf - 1) > 0.04 ? Math.max(0.35, Math.min(2.5, effWf)) : undefined;

        builder.addText({
          x: entMat.a * pt.x + entMat.c * pt.y + entMat.tx,
          y: entMat.b * pt.x + entMat.d * pt.y + entMat.ty,
          height: Math.max(1e-3, rawHeight * heightScale),
          rotation: finalRot,
          text: cleaned,
          layer,
          colorHex: col.hex,
          isAci7: col.isAci7,
          align,
          baseline,
          xScale: wf,
        });
      }
      continue;
    }

    if (type === 'MTEXT') {
      const pt = ent.insertionPoint;
      if (ent.text && isFinitePoint2D(pt)) {
        const styleInfo = styles.textStyleMap.get(String(ent.styleName || '').toUpperCase());
        const styleWf = styleInfo?.widthFactor || 1;
        const dir = ent.direction;
        const mtextRot =
          dir && Math.hypot(dir.x || 0, dir.y || 0) > 1e-6
            ? Math.atan2(dir.y, dir.x)
            : (ent.rotation || 0);
        addMTextLines(
          builder,
          ent.text,
          pt,
          ent.textHeight || styleInfo?.fixedHeight || 10,
          mtextRot,
          ent.attachmentPoint || 1,
          ent.lineSpacing || 1,
          mat,
          layer,
          col,
          ent.rectWidth || 0,
          styleWf
        );
      }
      continue;
    }

    if (type === 'DIMENSION') {
      if (ent.name) {
        const dimBlk = blockMap.get(String(ent.name).toUpperCase());
        if (dimBlk && dimBlk.entities.length) {
          convertEntitiesToBuilder(
            dimBlk.entities,
            builder,
            blockMap,
            blockByHandle,
            styles,
            layerEntityCounter,
            mat,
            layer,
            col,
            resolvedLwMm100,
            dashStyle,
            depth + 1,
            false,
            undefined,
            proxyStats,
            undefined,
            budget
          );
          continue;
        }
      }
      if (isFinitePoint2D(ent.subDefinitionPoint1) && isFinitePoint2D(ent.subDefinitionPoint2)) {
        const p1 = ent.subDefinitionPoint1;
        const p2 = ent.subDefinitionPoint2;
        builder.addSegment(
          mat.a * p1.x + mat.c * p1.y + mat.tx,
          mat.b * p1.x + mat.d * p1.y + mat.ty,
          mat.a * p2.x + mat.c * p2.y + mat.tx,
          mat.b * p2.x + mat.d * p2.y + mat.ty,
          layer,
          col.hex,
          col.isAci7,
          0.75,
          'solid'
        );
      }
      const rawDimTxt = ent.text || '';
      let dimLabel = cleanCadText(rawDimTxt);
      if ((!dimLabel || dimLabel.includes('<>')) && Number.isFinite(ent.measurement) && ent.measurement > 0) {
        const measStr = Math.abs(ent.measurement - Math.round(ent.measurement)) < 0.05
          ? String(Math.round(ent.measurement))
          : ent.measurement.toFixed(1);
        dimLabel = dimLabel ? dimLabel.replace(/<>/g, measStr) : measStr;
      }
      if (dimLabel && isFinitePoint2D(ent.textPoint)) {
        const scaleApprox = Math.hypot(mat.c, mat.d) || 1;
        builder.addText({
          x: mat.a * ent.textPoint.x + mat.c * ent.textPoint.y + mat.tx,
          y: mat.b * ent.textPoint.x + mat.d * ent.textPoint.y + mat.ty,
          height: Math.max(1e-3, 25 * scaleApprox),
          rotation: (ent.textRotation || 0) + Math.atan2(mat.b, mat.a),
          text: dimLabel,
          layer,
          colorHex: col.hex,
          isAci7: col.isAci7,
          align: 'center',
          baseline: 'middle',
        });
      }
      continue;
    }

    if (type === 'INSERT') {
      const blkKey = String(ent.name || '').toUpperCase();
      const blk = blockMap.get(blkKey);
      const ip = ent.insertionPoint || { x: 0, y: 0, z: 0 };
      const sx = Number.isFinite(ent.xScale) && ent.xScale !== 0 ? ent.xScale : 1;
      const sy = Number.isFinite(ent.yScale) && ent.yScale !== 0 ? ent.yScale : 1;
      const rot = ent.rotation || 0;

      if (Array.isArray(ent.attribs) && ent.attribs.length) {
        convertEntitiesToBuilder(
          ent.attribs,
          builder,
          blockMap,
          blockByHandle,
          styles,
          layerEntityCounter,
          mat,
          layer,
          col,
          resolvedLwMm100,
          dashStyle,
          depth + 1,
          false,
          undefined,
          proxyStats,
          undefined,
          budget
        );
      }

      if (blk && blk.entities.length) {
        const ocsMat = makeOcsMat2D(ent.extrusionDirection, ip.z || 0);
        const parentOcsMat = ocsMat === IDENTITY_MAT ? mat : mulMat2D(mat, ocsMat);
        const cols = Math.max(1, Math.min(24, ent.columnCount || 1));
        const rows = Math.max(1, Math.min(24, ent.rowCount || 1));
        const colSp = ent.columnSpacing || 0;
        const rowSp = ent.rowSpacing || 0;
        const bx = blk.basePoint?.x || 0;
        const by = blk.basePoint?.y || 0;
        const cosR = Math.cos(rot);
        const sinR = Math.sin(rot);

        for (let r = 0; r < rows; r++) {
          if (budget.visits >= budget.maxVisits) break;
          for (let c = 0; c < cols; c++) {
            if (budget.visits >= budget.maxVisits) break;
            const ox = c * colSp;
            const oy = r * rowSp;
            const tx = ip.x + ox * cosR - oy * sinR;
            const ty = ip.y + ox * sinR + oy * cosR;
            const childMat = mulMat2D(parentOcsMat, makeInsertMat(tx, ty, sx, sy, rot, bx, by));
            convertEntitiesToBuilder(
              blk.entities,
              builder,
              blockMap,
              blockByHandle,
              styles,
              layerEntityCounter,
              childMat,
              layer,
              col,
              resolvedLwMm100,
              dashStyle,
              depth + 1,
              isModelSpace,
              undefined,
              proxyStats,
              undefined,
              budget
            );
          }
        }
      }
      continue;
    }
  }
}

function computePaperSpaceBounds(psBuilder: SheetGeometryBuilder, viewports: CadViewportClip[]): CadBounds {
  let bounds = psBuilder.computeRobustBounds();
  if (viewports.length > 0) {
    let minX = psBuilder.segmentCount > 0 || psBuilder.fillVertCount > 0 ? bounds.minX : Infinity;
    let minY = psBuilder.segmentCount > 0 || psBuilder.fillVertCount > 0 ? bounds.minY : Infinity;
    let maxX = psBuilder.segmentCount > 0 || psBuilder.fillVertCount > 0 ? bounds.maxX : -Infinity;
    let maxY = psBuilder.segmentCount > 0 || psBuilder.fillVertCount > 0 ? bounds.maxY : -Infinity;
    for (const vp of viewports) {
      minX = Math.min(minX, vp.paperCenterX - vp.width / 2);
      maxX = Math.max(maxX, vp.paperCenterX + vp.width / 2);
      minY = Math.min(minY, vp.paperCenterY - vp.height / 2);
      maxY = Math.max(maxY, vp.paperCenterY + vp.height / 2);
    }
    if (Number.isFinite(minX)) bounds = { minX, minY, maxX, maxY };
  }
  return bounds;
}

function detectEntityLineweightFormat(entities: DwgEntity[]): boolean {
  let sawDxf = false;
  let sawRawEnum = false;
  const limit = Math.min(entities.length, 400);
  for (let i = 0; i < limit; i++) {
    const lw = (entities[i] as any)?.lineweight;
    if (typeof lw !== 'number') continue;
    if (lw < 0 || lw > 31) sawDxf = true;
    else if (lw === 29 || lw === 30 || lw === 31) sawRawEnum = true;
  }
  if (sawDxf) return true;
  if (sawRawEnum) return false;
  return true;
}

export function convertDwgDatabaseToCadDocument(
  db: DwgDatabase,
  meta: {
    versionLabel: string;
    fileSize: number;
    thumbnailUrl: string | null;
    parseMs: number;
    unknownEntityCount?: number;
  }
): CadDocument {
  // Build LTYPE table
  const ltypeDashMap = new Map<string, CadDashStyle>();
  for (const lt of db.tables?.LTYPE?.entries || []) {
    const name = String(lt.name || '').trim().toUpperCase();
    if (!name) continue;
    ltypeDashMap.set(name, classifyLinetypeName(name, lt.pattern));
  }

  // Build STYLE table (widthFactor + fixedTextHeight/lastHeight)
  const textStyleMap = new Map<string, TextStyleInfo>();
  for (const st of db.tables?.STYLE?.entries || []) {
    const name = String(st.name || '').trim().toUpperCase();
    if (!name) continue;
    textStyleMap.set(name, {
      widthFactor: Number.isFinite(st.widthFactor) && st.widthFactor > 0.2 ? st.widthFactor : 1,
      fixedHeight: Number.isFinite(st.fixedTextHeight) && st.fixedTextHeight > 0 ? st.fixedTextHeight : 0,
    });
  }

  // Build LAYER table (color + lineweight + linetype)
  const layerColorMap = new Map<string, { hex: string; isAci7: boolean }>();
  const layerLwMm100Map = new Map<string, number>();
  const layerDashMap = new Map<string, CadDashStyle>();
  const layerMetaMap = new Map<string, CadLayerInfo>();
  const layerEntityCounter = new Map<string, number>();

  for (const entry of db.tables?.LAYER?.entries || []) {
    const name = entry.name || '0';
    const col = resolveLayerColor(entry.colorIndex, entry.color, entry.colorName);
    const isOffByNegColor = typeof entry.colorIndex === 'number' && entry.colorIndex < 0;
    layerColorMap.set(name, col);
    layerLwMm100Map.set(name, decodeLayerLineWeightMm100(entry.lineweight ?? (entry as { linewt?: number }).linewt));
    const ltUp = String(entry.lineType || '').trim().toUpperCase();
    layerDashMap.set(name, ltypeDashMap.get(ltUp) || classifyLinetypeName(entry.lineType));
    layerMetaMap.set(name, {
      name,
      handle: String(entry.handle || ''),
      colorHex: col.hex,
      defaultVisible: !entry.off && !entry.frozen && !isOffByNegColor,
      entityCount: 0,
    });
  }
  if (!layerMetaMap.has('0')) {
    layerColorMap.set('0', { hex: '#e2e8f0', isAci7: true });
    layerLwMm100Map.set('0', 25);
    layerDashMap.set('0', 'solid');
    layerMetaMap.set('0', { name: '0', handle: '', colorHex: '#e2e8f0', defaultVisible: true, entityCount: 0 });
  }

  // Index all BLOCK_RECORDs
  const blockMap = new Map<string, { entities: DwgEntity[]; basePoint?: { x?: number; y?: number } }>();
  const blockByHandle = new Map<string, any>();
  const blockByLayoutHandle = new Map<string, any>();
  let modelSpaceRecord: any = null;

  for (const br of db.tables?.BLOCK_RECORD?.entries || []) {
    const upperName = String(br.name || '').toUpperCase();
    const recordObj = { entities: br.entities || [], basePoint: br.basePoint };
    blockMap.set(upperName, recordObj);
    if (br.handle) blockByHandle.set(String(br.handle), br);
    if (br.layout) blockByLayoutHandle.set(String(br.layout), br);
    if (!modelSpaceRecord && /^\*MODEL_SPACE$/i.test(upperName)) {
      modelSpaceRecord = br;
    }
  }

  const modelEntities: DwgEntity[] =
    modelSpaceRecord && Array.isArray(modelSpaceRecord.entities) && modelSpaceRecord.entities.length > 0
      ? modelSpaceRecord.entities
      : (db.entities || []).filter((e: any) => String(e?.type || '').toUpperCase() !== 'VIEWPORT');

  const styles: LayerStyleContext = {
    colorMap: layerColorMap,
    lwMm100Map: layerLwMm100Map,
    dashMap: layerDashMap,
    ltypeDashMap,
    textStyleMap,
    entityLwIsDxfMm100: detectEntityLineweightFormat(modelEntities),
  };

  const proxyStats: ProxyDecodeStats = {
    recovered: 0,
    unrecovered: 0,
    unrecoveredTypes: new Set<string>(),
  };

  const isLargeFile = meta.fileSize > 8 * 1024 * 1024;
  const isHugeFile = meta.fileSize > 20 * 1024 * 1024;
  const modelBudgetOpts = isHugeFile
    ? { maxSegments: 210000, maxFillVerts: 95000, maxTexts: 18000, maxSegsPerHatch: 140 }
    : isLargeFile
      ? { maxSegments: 280000, maxFillVerts: 140000, maxTexts: 26000, maxSegsPerHatch: 200 }
      : undefined;
  const psBudgetOpts = isLargeFile
    ? { maxSegments: 110000, maxFillVerts: 55000, maxTexts: 11000, maxSegsPerHatch: 140 }
    : undefined;
  const modelVisitBudget = { visits: 0, maxVisits: isHugeFile ? 140000 : isLargeFile ? 180000 : 240000 };

  // 1. Build Model Space sheet
  const modelBuilder = new SheetGeometryBuilder(modelBudgetOpts);
  convertEntitiesToBuilder(
    modelEntities,
    modelBuilder,
    blockMap,
    blockByHandle,
    styles,
    layerEntityCounter,
    IDENTITY_MAT,
    null,
    null,
    25,
    'solid',
    0,
    true,
    undefined,
    proxyStats,
    undefined,
    modelVisitBudget
  );

  const modelBounds = modelBuilder.computeRobustBounds();
  const modelRegions = detectModelSpaceRegions(modelBuilder, modelBounds);
  const modelBuckets = modelBuilder.finalizeBuckets();
  const modelFillBuckets = modelBuilder.finalizeFillBuckets();

  const layouts: CadLayoutSheet[] = [
    {
      id: 'model',
      name: '模型 (Model)',
      isModel: true,
      tabOrder: 0,
      entityCount: modelBuilder.entityCount,
      segmentCount: modelBuilder.segmentCount,
      bounds: modelBounds,
      buckets: modelBuckets,
      fillBuckets: modelFillBuckets,
      texts: modelBuilder.texts,
      viewports: [],
      regions: modelRegions,
    },
  ];

  // 2. Build PaperSpace Layout tabs (cap layout count on huge multi-sheet DWGs to bound RAM)
  const rawLayouts = (db.objects?.LAYOUT || [])
    .filter((l) => l && l.layoutName && l.layoutName.toLowerCase() !== 'model')
    .slice()
    .sort((a, b) => (a.tabOrder ?? 999) - (b.tabOrder ?? 999))
    .slice(0, isHugeFile ? 12 : 32);

  const usedBlockHandles = new Set<string>();
  for (let i = 0; i < rawLayouts.length; i++) {
    const lo = rawLayouts[i];
    const br =
      (lo.paperSpaceTableId ? blockByHandle.get(String(lo.paperSpaceTableId)) : null) ||
      (lo.handle ? blockByLayoutHandle.get(String(lo.handle)) : null);
    if (!br) continue;
    usedBlockHandles.add(String(br.handle || ''));

    const psEntities: DwgEntity[] = br.entities || [];
    const psBuilder = new SheetGeometryBuilder(psBudgetOpts);
    const viewports: CadViewportClip[] = [];

    convertEntitiesToBuilder(
      psEntities,
      psBuilder,
      blockMap,
      blockByHandle,
      styles,
      layerEntityCounter,
      IDENTITY_MAT,
      null,
      null,
      25,
      'solid',
      0,
      false,
      viewports,
      proxyStats,
      undefined,
      { visits: 0, maxVisits: isLargeFile ? 70000 : 120000 }
    );

    if (psBuilder.segmentCount === 0 && psBuilder.fillVertCount === 0 && viewports.length === 0 && psBuilder.texts.length === 0) {
      continue;
    }

    const psBounds = computePaperSpaceBounds(psBuilder, viewports);
    layouts.push({
      id: `layout_${i}`,
      name: lo.layoutName,
      isModel: false,
      tabOrder: lo.tabOrder ?? i + 1,
      entityCount: psBuilder.entityCount,
      segmentCount: psBuilder.segmentCount,
      bounds: psBounds,
      buckets: psBuilder.finalizeBuckets(),
      fillBuckets: psBuilder.finalizeFillBuckets(),
      texts: psBuilder.texts,
      viewports,
      regions: [],
    });
  }

  // Fallback for unnamed *Paper_Space blocks if LAYOUT dictionary objects were missing
  if (layouts.length === 1) {
    let fallbackCount = 0;
    for (const br of db.tables?.BLOCK_RECORD?.entries || []) {
      if (fallbackCount >= (isHugeFile ? 8 : 20)) break;
      const nm = String(br.name || '');
      if (/^\*paper_space/i.test(nm) && !usedBlockHandles.has(String(br.handle || '')) && br.entities?.length) {
        const psBuilder = new SheetGeometryBuilder(psBudgetOpts);
        const viewports: CadViewportClip[] = [];
        convertEntitiesToBuilder(
          br.entities,
          psBuilder,
          blockMap,
          blockByHandle,
          styles,
          layerEntityCounter,
          IDENTITY_MAT,
          null,
          null,
          25,
          'solid',
          0,
          false,
          viewports,
          proxyStats,
          undefined,
          { visits: 0, maxVisits: isLargeFile ? 70000 : 120000 }
        );
        if (psBuilder.segmentCount > 0 || psBuilder.fillVertCount > 0 || viewports.length > 0 || psBuilder.texts.length > 0) {
          fallbackCount += 1;
          const psBounds = computePaperSpaceBounds(psBuilder, viewports);
          layouts.push({
            id: `ps_${layouts.length}`,
            name: `布局 ${layouts.length}`,
            isModel: false,
            tabOrder: layouts.length,
            entityCount: psBuilder.entityCount,
            segmentCount: psBuilder.segmentCount,
            bounds: psBounds,
            buckets: psBuilder.finalizeBuckets(),
            fillBuckets: psBuilder.finalizeFillBuckets(),
            texts: psBuilder.texts,
            viewports,
            regions: [],
          });
        }
      }
    }
  }

  for (const [lname, count] of layerEntityCounter.entries()) {
    const existing = layerMetaMap.get(lname);
    if (existing) {
      existing.entityCount = count;
    } else {
      layerMetaMap.set(lname, {
        name: lname,
        handle: '',
        colorHex: '#e2e8f0',
        defaultVisible: true,
        entityCount: count,
      });
    }
  }

  const layers = Array.from(layerMetaMap.values())
    .filter((l) => l.entityCount > 0)
    .sort((a, b) => b.entityCount - a.entityCount);

  const warnings: string[] = [];
  if (layers.length > 0 && layers.every((l) => !l.defaultVisible)) {
    layers.forEach((l) => {
      l.defaultVisible = true;
    });
    warnings.push('原图纸所有活跃图层均处于关闭/冻结状态，已自动展开显示');
  }

  const missingCustomCount = Math.max(
    proxyStats.unrecovered,
    Math.max(0, (meta.unknownEntityCount || 0) - proxyStats.recovered)
  );
  const classes = Array.isArray(db.classes) ? db.classes : [];
  const hasTArch = classes.some((c: any) =>
    /^(TDb|TCH_|TArch)|Tangent|天正/i.test(`${c?.dxfName || ''} ${c?.cppName || ''} ${c?.appName || ''}`)
  );
  const sampleTypes = Array.from(proxyStats.unrecoveredTypes).slice(0, 4).join('、');
  const typeNote = sampleTypes ? `（${sampleTypes}）` : '';
  if (hasTArch && missingCustomCount > 0) {
    warnings.push(
      `已通过代理图形还原 ${proxyStats.recovered} 个插件图元；仍有 ${missingCustomCount} 个天正自定义对象${typeNote}未保存代理图形，请在天正中执行“图形导出 (T3)”后重存`
    );
  } else if (missingCustomCount > 0) {
    warnings.push(
      proxyStats.recovered > 0
        ? `已还原 ${proxyStats.recovered} 个代理图元；另有 ${missingCustomCount} 个自定义对象${typeNote}未内嵌代理图形`
        : `包含 ${missingCustomCount} 个未内嵌代理图形的第三方自定义图元${typeNote}，建议在 AutoCAD 中开启 PROXYGRAPHICS=1 或分解后重存`
    );
  }

  const totalEntities = layouts.reduce((acc, s) => acc + s.entityCount, 0);
  const totalSegments = layouts.reduce((acc, s) => acc + s.segmentCount, 0);
  const truncated = modelBuilder.truncated;
  if (truncated) {
    warnings.push('大型图纸已自动启用内存保护与细节预算限制，局部超密填充或超额图元已做安全裁剪');
  }

  return {
    format: 'DWG',
    versionLabel: meta.versionLabel,
    fileSize: meta.fileSize,
    thumbnailUrl: meta.thumbnailUrl,
    layers,
    layouts,
    totalEntities,
    totalSegments,
    truncated,
    parseMs: meta.parseMs,
    warning: warnings.length > 0 ? warnings.join('；') : undefined,
  };
}

/**
 * Extracts embedded AcGi proxy graphics (`dwg_entity_get_preview`) from
 * `DWG_TYPE_UNKNOWN_ENT` custom ARX / TArch / Express Tools entities that
 * `libredwg-web.convertEx()` normally drops, injecting them as synthetic
 * `ACAD_PROXY_ENTITY` entries into their owning BLOCK_RECORD.
 */
function injectUnknownEntityProxyGraphics(libredwg: any, dwgPtr: number, db: DwgDatabase): void {
  const wasm = libredwg?.wasmInstance;
  if (!wasm || typeof wasm.dwg_get_num_objects !== 'function' || typeof wasm.dwg_get_object !== 'function') return;

  const UNKNOWN_ENT_TYPE = 65534; // Dwg_Object_Type.DWG_TYPE_UNKNOWN_ENT
  const layerByHandle = new Map<string, string>();
  for (const entry of db.tables?.LAYER?.entries || []) {
    if (entry?.handle) layerByHandle.set(String(entry.handle).toUpperCase(), entry.name || '0');
  }
  const blockByHandle = new Map<string, any>();
  let modelSpaceBr: any = null;
  for (const br of db.tables?.BLOCK_RECORD?.entries || []) {
    if (br?.handle) blockByHandle.set(String(br.handle).toUpperCase(), br);
    if (!modelSpaceBr && /^\*MODEL_SPACE$/i.test(String(br?.name || ''))) modelSpaceBr = br;
  }

  const MAX_SCAN_OBJECTS = 220000;
  const MAX_PROXY_EXTRACTS = 3000;
  const MAX_TOTAL_PROXY_BYTES = 10 * 1024 * 1024;
  const MAX_SINGLE_PREVIEW_BYTES = 512 * 1024;

  const numObjects = Math.min(wasm.dwg_get_num_objects(dwgPtr) || 0, MAX_SCAN_OBJECTS);
  const classes = Array.isArray(db.classes) ? db.classes : [];
  let extractedCount = 0;
  let extractedBytes = 0;

  for (let i = 0; i < numObjects; i++) {
    if (extractedCount >= MAX_PROXY_EXTRACTS || extractedBytes >= MAX_TOTAL_PROXY_BYTES) break;
    let obj: number;
    try {
      obj = wasm.dwg_get_object(dwgPtr, i);
      if (!obj || wasm.dwg_object_get_fixedtype(obj) !== UNKNOWN_ENT_TYPE) continue;
    } catch {
      continue;
    }

    try {
      const entity = libredwg.dwg_object_to_entity(obj);
      if (!entity) continue;
      if (typeof libredwg.dwg_object_entity_get_invisible === 'function' && libredwg.dwg_object_entity_get_invisible(entity)) {
        continue;
      }

      let dxfName = '';
      try {
        dxfName = String(wasm.dwg_object_get_dxfname?.(obj) || '');
        if (!dxfName && typeof wasm.dwg_object_get_type === 'function') {
          const cid = Number(wasm.dwg_object_get_type(obj)) - 500;
          if (cid >= 0 && cid < classes.length) dxfName = String((classes[cid] as any)?.dxfName || '');
        }
      } catch { /* ignore */ }

      const previewRaw = libredwg.dwg_entity_get_preview?.(obj) as Uint8Array | null;
      let graphicsBytes: Uint8Array | undefined;
      if (
        previewRaw &&
        previewRaw.length >= 16 &&
        previewRaw.length <= MAX_SINGLE_PREVIEW_BYTES &&
        extractedBytes + previewRaw.length <= MAX_TOTAL_PROXY_BYTES
      ) {
        graphicsBytes = new Uint8Array(previewRaw);
        extractedBytes += graphicsBytes.length;
      }
      extractedCount += 1;

      let layer = '0';
      try {
        const lref = libredwg.dwg_object_entity_get_layer_object_ref?.(entity);
        const absRef = lref?.absolute_ref;
        if (absRef != null) {
          const hex = Number(absRef).toString(16).toUpperCase();
          layer = layerByHandle.get(hex) || '0';
        }
      } catch { /* fallback 0 */ }

      let colorIndex: number | undefined;
      let rgbColor: number | undefined;
      try {
        const cobj = libredwg.dwg_object_entity_get_color_object?.(entity);
        if (cobj) {
          colorIndex = cobj.index;
          if (cobj.method === 194 || ((cobj.rgb >>> 24) & 255) === 194) {
            rgbColor = cobj.rgb & 0xffffff;
          }
        }
      } catch { /* fallback bylayer */ }

      let targetBr = modelSpaceBr;
      try {
        const oref = libredwg.dwg_object_entity_get_ownerhandle_object?.(entity);
        if (oref?.absolute_ref != null) {
          const ownerHex = Number(oref.absolute_ref).toString(16).toUpperCase();
          const matched = blockByHandle.get(ownerHex);
          if (matched) targetBr = matched;
        }
      } catch { /* fallback modelSpace */ }

      if (targetBr) {
        if (!Array.isArray(targetBr.entities)) targetBr.entities = [];
        targetBr.entities.push({
          type: 'ACAD_PROXY_ENTITY',
          layer,
          color: rgbColor,
          colorIndex,
          isVisible: true,
          originalDxfName: dxfName || undefined,
          graphicsBytes,
        } as any);
      }
    } catch {
      // Skip unreadable unknown entity safely
    }
  }
}

export async function parseDwgWithLibreDwg(file: File, fallbackThumbnailUrl: string | null): Promise<CadDocument> {
  const t0 = performance.now();
  const MAX_DWG_BYTES = 64 * 1024 * 1024;
  if (file.size > MAX_DWG_BYTES) {
    throw new Error('该 DWG 文件超过 64 MB，建议先用 AutoCAD 清理 (PURGE) 或拆图后再预览');
  }

  const libredwg = await getLibreDwgInstance();
  let versionLabel = 'AutoCAD DWG';
  let dwgPtr = 0;
  {
    // Scope raw ArrayBuffer so it can be garbage-collected immediately after dwg_read_data
    const buf = await file.arrayBuffer();
    versionLabel = getDwgVersionLabel(new Uint8Array(buf, 0, Math.min(16, buf.byteLength)));
    dwgPtr = libredwg.dwg_read_data(buf, Dwg_File_Type.DWG) || 0;
  }
  if (!dwgPtr) {
    throw new Error(`LibreDWG 无法解码此版本图纸 (${versionLabel})`);
  }

  let db: DwgDatabase;
  let unknownEntityCount = 0;
  try {
    if (typeof libredwg.convertEx === 'function') {
      const res = libredwg.convertEx(dwgPtr);
      db = res.database;
      unknownEntityCount = res.stats?.unknownEntityCount || 0;
    } else {
      db = libredwg.convert(dwgPtr);
    }
    if (unknownEntityCount > 0) {
      injectUnknownEntityProxyGraphics(libredwg, dwgPtr, db);
    }
  } finally {
    libredwg.dwg_free(dwgPtr);
  }

  let thumbnailUrl = fallbackThumbnailUrl;
  if (!thumbnailUrl && db.thumbnailImage && db.thumbnailImage.length > 32) {
    const thumbBytes = new Uint8Array(db.thumbnailImage.length);
    thumbBytes.set(db.thumbnailImage);
    const isPng = thumbBytes[0] === 0x89 && thumbBytes[1] === 0x50;
    thumbnailUrl = URL.createObjectURL(new Blob([thumbBytes], { type: isPng ? 'image/png' : 'image/bmp' }));
  }

  return convertDwgDatabaseToCadDocument(db, {
    versionLabel,
    fileSize: file.size,
    thumbnailUrl,
    parseMs: Math.round(performance.now() - t0),
    unknownEntityCount,
  });
}

// ============================================================================
// FAST ASCII DXF PARSER INTO THE SAME UNIFIED CadDocument ENGINE
// ============================================================================
export async function parseDxfToCadDocument(file: File): Promise<CadDocument> {
  const t0 = performance.now();
  const MAX_DXF_BYTES = 32 * 1024 * 1024;
  const text = await file.slice(0, MAX_DXF_BYTES).text();
  const lines = text.split(/\r?\n/);

  const builder = new SheetGeometryBuilder();
  const layerSet = new Map<string, number>();

  let i = 0;
  let inEntities = false;
  while (i + 1 < lines.length) {
    const code = lines[i].trim();
    const val = lines[i + 1].trim();
    if (code === '2' && val === 'ENTITIES') {
      inEntities = true;
      i += 2;
      break;
    }
    i += 2;
  }

  if (inEntities) {
    while (i + 1 < lines.length) {
      const code = lines[i].trim();
      const val = lines[i + 1].trim();
      i += 2;
      if (code === '0' && val === 'ENDSEC') break;
      if (code !== '0') continue;

      const etype = val.toUpperCase();
      let layer = '0';
      let aci = 7;
      let lwMm100 = 25;
      let constW = 0;
      let x1 = 0, y1 = 0, x2 = 0, y2 = 0, r = 0, sa = 0, ea = 360, flag = 0, th = 10, rot = 0;
      let ex = 0, ey = 0, ez = 1;
      let textStr = '';
      const polyPts: Array<{ x: number; y: number; bulge?: number; startWidth?: number; endWidth?: number }> = [];
      let curPt: { x: number; y: number; bulge?: number; startWidth?: number; endWidth?: number } | null = null;

      while (i + 1 < lines.length) {
        const c = lines[i].trim();
        const v = lines[i + 1].trim();
        if (c === '0') break;
        i += 2;
        if (c === '8') layer = v || '0';
        else if (c === '62') aci = parseInt(v, 10) || 7;
        else if (c === '370') lwMm100 = parseInt(v, 10) || 25;
        else if (c === '43') constW = parseFloat(v) || 0;
        else if (c === '70') flag = parseInt(v, 10) || 0;
        else if (c === '1' || c === '3') textStr += v;
        else if (c === '10') {
          const num = parseFloat(v) || 0;
          if (etype === 'LWPOLYLINE') {
            curPt = { x: num, y: 0, bulge: 0 };
            polyPts.push(curPt);
          } else {
            x1 = num;
          }
        } else if (c === '20') {
          const num = parseFloat(v) || 0;
          if (etype === 'LWPOLYLINE' && curPt) curPt.y = num;
          else y1 = num;
        } else if (c === '40' && etype === 'LWPOLYLINE' && curPt) {
          curPt.startWidth = parseFloat(v) || 0;
        } else if (c === '41' && etype === 'LWPOLYLINE' && curPt) {
          curPt.endWidth = parseFloat(v) || 0;
        } else if (c === '42' && etype === 'LWPOLYLINE' && curPt) {
          curPt.bulge = parseFloat(v) || 0;
        } else if (c === '11') x2 = parseFloat(v) || 0;
        else if (c === '21') y2 = parseFloat(v) || 0;
        else if (c === '40') {
          r = parseFloat(v) || 0;
          th = r;
        } else if (c === '50') {
          sa = parseFloat(v) || 0;
          rot = (sa * Math.PI) / 180;
        } else if (c === '51') ea = parseFloat(v) || 0;
        else if (c === '210') ex = parseFloat(v) || 0;
        else if (c === '220') ey = parseFloat(v) || 0;
        else if (c === '230') ez = parseFloat(v) || 1;
      }

      const col = aciToHex(aci);
      const lwPx = mm100ToScreenPx(lwMm100 < 0 ? 25 : lwMm100);
      builder.entityCount += 1;
      layerSet.set(layer, (layerSet.get(layer) || 0) + 1);
      const ocsMat = makeOcsMat2D({ x: ex, y: ey, z: ez });

      if (etype === 'LINE') {
        builder.addSegment(x1, y1, x2, y2, layer, col.hex, col.isAci7, lwPx, 'solid');
      } else if (etype === 'LWPOLYLINE' && polyPts.length >= 2) {
        builder.addPolylineWithBulge(polyPts, Boolean(flag & 1), ocsMat, layer, col.hex, col.isAci7, true, lwPx, 'solid', constW);
      } else if (etype === 'CIRCLE' && r > 0) {
        builder.addArc(x1, y1, r, 0, Math.PI * 2, ocsMat, layer, col.hex, col.isAci7, true, true, lwPx, 'solid');
      } else if (etype === 'ARC' && r > 0) {
        builder.addArc(x1, y1, r, (sa * Math.PI) / 180, (ea * Math.PI) / 180, ocsMat, layer, col.hex, col.isAci7, false, true, lwPx, 'solid');
      } else if ((etype === 'TEXT' || etype === 'MTEXT') && textStr) {
        const cleaned = cleanCadText(textStr);
        if (cleaned) {
          builder.addText({ x: x1, y: y1, height: Math.max(1e-3, th), rotation: rot, text: cleaned, layer, colorHex: col.hex, isAci7: col.isAci7 });
        }
      }
    }
  }

  const bounds = builder.computeRobustBounds();
  const buckets = builder.finalizeBuckets();
  const fillBuckets = builder.finalizeFillBuckets();
  const regions = detectModelSpaceRegions(builder, bounds);

  const layers: CadLayerInfo[] = Array.from(layerSet.entries())
    .map(([name, entityCount]) => ({
      name,
      handle: '',
      colorHex: '#e2e8f0',
      defaultVisible: true,
      entityCount,
    }))
    .sort((a, b) => b.entityCount - a.entityCount);

  return {
    format: 'DXF',
    versionLabel: 'AutoCAD DXF 矢量图纸',
    fileSize: file.size,
    thumbnailUrl: null,
    layers,
    layouts: [
      {
        id: 'model',
        name: '模型 (Model)',
        isModel: true,
        tabOrder: 0,
        entityCount: builder.entityCount,
        segmentCount: builder.segmentCount,
        bounds,
        buckets,
        fillBuckets,
        texts: builder.texts,
        viewports: [],
        regions,
      },
    ],
    totalEntities: builder.entityCount,
    totalSegments: builder.segmentCount,
    truncated: builder.truncated,
    parseMs: Math.round(performance.now() - t0),
  };
}

// ============================================================================
// 60FPS SPATIAL-CULLED INTERACTIVE CAD VIEWER (Fills + Lineweights + Viewports)
// ============================================================================
const DASH_PATTERNS: Record<CadDashStyle, number[]> = {
  solid: [],
  dashed: [6, 4],
  center: [12, 3.5, 2.5, 3.5],
  dotted: [1.8, 3.5],
};

export function initInteractiveCadViewer(
  canvas: HTMLCanvasElement,
  wrap: HTMLElement,
  doc: CadDocument,
  options?: {
    initialLayoutIdx?: number;
    lightBg?: boolean;
    onMeasureChange?: (label: string) => void;
    onBoxZoomChange?: (enabled: boolean) => void;
  }
): CadViewerController {
  let layoutIdx = Math.max(0, Math.min(doc.layouts.length - 1, options?.initialLayoutIdx || 0));
  let lightBg = Boolean(options?.lightBg);
  let measureMode = false;
  let boxZoomMode = false;
  let measurePts: Array<{ x: number; y: number }> = [];
  let measureHoverPt: { x: number; y: number } | null = null;
  let boxDragStart: { sx: number; sy: number } | null = null;
  let boxDragCur: { sx: number; sy: number } | null = null;
  let focusedText: CadTextItem | null = null;

  const hiddenLayers = new Set<string>();
  const layerHandleByName = new Map<string, string>();
  for (const l of doc.layers) {
    layerHandleByName.set(l.name, l.handle);
    if (!l.defaultVisible) hiddenLayers.add(l.name);
  }
  let isolatedLayer: string | null = null;

  let centerX = 0;
  let centerY = 0;
  let scale = 1;
  let destroyed = false;
  let rafId = 0;
  let isInteracting = false;
  let settleTimer = 0;
  let hasUserCameraControl = false;
  let lastFittedW = 0;
  let lastFittedH = 0;

  const currentLayout = () => doc.layouts[layoutIdx] || doc.layouts[0];
  const modelLayout = () => doc.layouts[0];

  const isLayerVisible = (layerName: string, frozenHandles?: Set<string> | string[]): boolean => {
    if (isolatedLayer !== null) return layerName === isolatedLayer;
    if (hiddenLayers.has(layerName)) return false;
    if (frozenHandles) {
      const h = layerHandleByName.get(layerName);
      if (h) {
        if (frozenHandles instanceof Set && frozenHandles.has(h)) return false;
        if (Array.isArray(frozenHandles) && frozenHandles.includes(h)) return false;
      }
    }
    return true;
  };

  const fitBounds = (bounds: CadBounds) => {
    const rect = wrap.getBoundingClientRect();
    const w = Math.max(200, rect.width || 600);
    const h = Math.max(180, rect.height || 400);
    lastFittedW = rect.width || 0;
    lastFittedH = rect.height || 0;
    const bw = Math.max(1e-3, bounds.maxX - bounds.minX);
    const bh = Math.max(1e-3, bounds.maxY - bounds.minY);
    centerX = (bounds.minX + bounds.maxX) / 2;
    centerY = (bounds.minY + bounds.maxY) / 2;
    scale = Math.min((w - 48) / bw, (h - 48) / bh);
    if (!Number.isFinite(scale) || scale <= 0) scale = 1;
  };

  fitBounds(currentLayout().bounds);

  const screenToWorld = (sx: number, sy: number, w: number, h: number) => ({
    x: centerX + (sx - w / 2) / scale,
    y: centerY - (sy - h / 2) / scale,
  });

  const drawFillBuckets = (
    ctx: CanvasRenderingContext2D,
    fillBuckets: CadFillBucket[] | undefined,
    toSX: (wx: number, wy: number) => number,
    toSY: (wx: number, wy: number) => number,
    viewMinX: number,
    viewMinY: number,
    viewMaxX: number,
    viewMaxY: number,
    effScale: number,
    frameDeadline: number,
    frozenHandles?: Set<string>
  ) => {
    if (!fillBuckets || !fillBuckets.length) return;
    let totalPolys = 0;
    for (let i = 0; i < fillBuckets.length; i++) totalPolys += fillBuckets[i].polyRingCounts.length;

    const minPolySpan = isInteracting
      ? 3.2 / Math.max(effScale, 1e-9)
      : (totalPolys > 10000 ? 1.15 : 0.55) / Math.max(effScale, 1e-9);
    const maxPolysPerFrame = isInteracting ? 4500 : 24000;
    let drawnPolys = 0;

    for (let bi = 0; bi < fillBuckets.length; bi++) {
      if (drawnPolys >= maxPolysPerFrame || performance.now() > frameDeadline) break;
      const fb = fillBuckets[bi];
      if (!isLayerVisible(fb.layer, frozenHandles)) continue;

      const coords = fb.coords;
      const ringLens = fb.ringLengths;
      const polyRingCounts = fb.polyRingCounts;
      const pb = fb.polyBounds;

      ctx.save();
      ctx.fillStyle = adaptColorForBg(fb.colorHex, fb.isAci7, lightBg);
      ctx.globalAlpha = fb.opacity;

      let ringCursor = 0;
      let coordCursor = 0;
      const numPolys = polyRingCounts.length;

      // Batch single-ring polygons (256 per ctx.fill()) to prevent Skia/GPU command buffer crashes
      let batchedCount = 0;
      ctx.beginPath();

      for (let pi = 0; pi < numPolys; pi++) {
        const ringCount = polyRingCounts[pi];
        let totalVertsInPoly = 0;
        for (let r = 0; r < ringCount; r++) totalVertsInPoly += ringLens[ringCursor + r];

        const pMinX = pb[pi * 4];
        const pMinY = pb[pi * 4 + 1];
        const pMaxX = pb[pi * 4 + 2];
        const pMaxY = pb[pi * 4 + 3];

        if (
          pMaxX >= viewMinX &&
          pMinX <= viewMaxX &&
          pMaxY >= viewMinY &&
          pMinY <= viewMaxY &&
          (pMaxX - pMinX >= minPolySpan || pMaxY - pMinY >= minPolySpan)
        ) {
          if (ringCount === 1) {
            const vLen = ringLens[ringCursor];
            if (vLen >= 3) {
              ctx.moveTo(toSX(coords[coordCursor], coords[coordCursor + 1]), toSY(coords[coordCursor], coords[coordCursor + 1]));
              for (let vi = 1; vi < vLen; vi++) {
                const idx = coordCursor + vi * 2;
                ctx.lineTo(toSX(coords[idx], coords[idx + 1]), toSY(coords[idx], coords[idx + 1]));
              }
              ctx.closePath();
              batchedCount += 1;
              drawnPolys += 1;
              if (batchedCount >= 256) {
                ctx.fill();
                ctx.beginPath();
                batchedCount = 0;
                if (drawnPolys >= maxPolysPerFrame || performance.now() > frameDeadline) break;
              }
            }
          } else {
            // Multi-ring polygon with island holes: flush pending batch and fill with evenodd
            if (batchedCount > 0) {
              ctx.fill();
              ctx.beginPath();
              batchedCount = 0;
            }
            let cPos = coordCursor;
            for (let r = 0; r < ringCount; r++) {
              const vLen = ringLens[ringCursor + r];
              if (vLen >= 3) {
                ctx.moveTo(toSX(coords[cPos], coords[cPos + 1]), toSY(coords[cPos], coords[cPos + 1]));
                for (let vi = 1; vi < vLen; vi++) {
                  const idx = cPos + vi * 2;
                  ctx.lineTo(toSX(coords[idx], coords[idx + 1]), toSY(coords[idx], coords[idx + 1]));
                }
                ctx.closePath();
              }
              cPos += vLen * 2;
            }
            ctx.fill('evenodd');
            ctx.beginPath();
            drawnPolys += 1;
            if (drawnPolys >= maxPolysPerFrame || ((drawnPolys & 63) === 0 && performance.now() > frameDeadline)) break;
          }
        }

        ringCursor += ringCount;
        coordCursor += totalVertsInPoly * 2;
      }

      if (batchedCount > 0) {
        ctx.fill();
      }
      ctx.restore();
    }
  };

  const drawBuckets = (
    ctx: CanvasRenderingContext2D,
    buckets: CadRenderBucket[],
    totalSheetSegs: number,
    toSX: (wx: number, wy: number) => number,
    toSY: (wx: number, wy: number) => number,
    viewMinX: number,
    viewMinY: number,
    viewMaxX: number,
    viewMaxY: number,
    effScale: number,
    frameDeadline: number,
    frozenHandles?: Set<string>
  ) => {
    const minWorldLen =
      totalSheetSegs > 120000
        ? (isInteracting ? 1.6 / Math.max(effScale, 1e-9) : 0.28 / Math.max(effScale, 1e-9))
        : totalSheetSegs > 35000
          ? (isInteracting ? 0.85 / Math.max(effScale, 1e-9) : 0.16 / Math.max(effScale, 1e-9))
          : 0;
    const maxSegsPerFrame = isInteracting ? 80000 : 320000;
    let drawnTotal = 0;

    for (let bi = 0; bi < buckets.length; bi++) {
      if (drawnTotal >= maxSegsPerFrame || performance.now() > frameDeadline) break;
      const b = buckets[bi];
      if (!isLayerVisible(b.layer, frozenHandles)) continue;

      ctx.strokeStyle = adaptColorForBg(b.colorHex, b.isAci7, lightBg);
      const baseLw = b.lineWeightPx || 1.05;
      ctx.lineWidth = isInteracting ? Math.min(1.5, baseLw * 0.88) : baseLw;
      const dashPat = !isInteracting && b.dashStyle && b.dashStyle !== 'solid' ? DASH_PATTERNS[b.dashStyle] : [];
      ctx.setLineDash(dashPat);

      const segs = b.segments;
      const cb = b.chunkBounds;
      const numChunks = cb.length / 4;

      ctx.beginPath();
      let drawnInPath = 0;
      let hitBudget = false;

      for (let c = 0; c < numChunks && !hitBudget; c++) {
        const cMinX = cb[c * 4];
        const cMinY = cb[c * 4 + 1];
        const cMaxX = cb[c * 4 + 2];
        const cMaxY = cb[c * 4 + 3];
        if (cMaxX < viewMinX || cMinX > viewMaxX || cMaxY < viewMinY || cMinY > viewMaxY) {
          continue;
        }
        const start = c * CHUNK_SEGMENTS * 4;
        const end = Math.min(segs.length, (c + 1) * CHUNK_SEGMENTS * 4);
        for (let i = start; i < end; i += 4) {
          const x1 = segs[i], y1 = segs[i + 1], x2 = segs[i + 2], y2 = segs[i + 3];
          if (minWorldLen > 0 && Math.abs(x2 - x1) < minWorldLen && Math.abs(y2 - y1) < minWorldLen) continue;
          ctx.moveTo(toSX(x1, y1), toSY(x1, y1));
          ctx.lineTo(toSX(x2, y2), toSY(x2, y2));
          drawnInPath += 1;
          drawnTotal += 1;
          if (drawnInPath >= 4096) {
            ctx.stroke();
            ctx.beginPath();
            drawnInPath = 0;
            if (drawnTotal >= maxSegsPerFrame || performance.now() > frameDeadline) {
              hitBudget = true;
              break;
            }
          }
        }
      }
      if (drawnInPath > 0) ctx.stroke();
    }
    ctx.setLineDash([]);
  };

  const drawTexts = (
    ctx: CanvasRenderingContext2D,
    texts: CadTextItem[],
    toSX: (wx: number, wy: number) => number,
    toSY: (wx: number, wy: number) => number,
    viewMinX: number,
    viewMinY: number,
    viewMaxX: number,
    viewMaxY: number,
    effScale: number,
    frameDeadline: number,
    extraRotRad = 0,
    frozenHandles?: Set<string>
  ) => {
    if (isInteracting || !texts.length) return;
    let drawn = 0;
    const MAX_LABELS_PER_FRAME = 1200;
    const minPxH = texts.length > 6000 ? 2.4 : 1.25;
    let lastFont = '';
    let lastFill = '';

    for (let i = 0; i < texts.length && drawn < MAX_LABELS_PER_FRAME; i++) {
      if ((drawn & 63) === 0 && drawn > 0 && performance.now() > frameDeadline) break;
      const t = texts[i];
      const pad = Math.max(t.height * 14, 20);
      if (t.x < viewMinX - pad || t.x > viewMaxX + pad || t.y < viewMinY - pad || t.y > viewMaxY + pad) continue;
      if (!isLayerVisible(t.layer, frozenHandles)) continue;
      const pxH = t.height * effScale;
      if (pxH < minPxH || pxH > 900) continue;
      const sx = toSX(t.x, t.y);
      const sy = toSY(t.x, t.y);
      const fontPx =
        pxH < 4.5
          ? Math.min(6.2, 2.8 + (pxH - 1.1) * 0.92)
          : Math.min(72, pxH * 1.16);
      const alpha = pxH < 3.0 ? Math.max(0.6, 0.6 + ((pxH - 1.1) / 1.9) * 0.4) : 1;

      const fillCol = adaptColorForBg(t.colorHex, t.isAci7, lightBg);
      if (fillCol !== lastFill) {
        ctx.fillStyle = fillCol;
        lastFill = fillCol;
      }
      const fontStr = `${(Math.round(fontPx * 2) / 2).toFixed(1)}px "PingFang SC","Microsoft YaHei",sans-serif`;
      if (fontStr !== lastFont) {
        ctx.font = fontStr;
        lastFont = fontStr;
      }
      ctx.textAlign = t.align || 'left';
      ctx.textBaseline = t.baseline || 'bottom';
      const totalRot = (t.rotation || 0) + extraRotRad;
      const hasScaleX = typeof t.xScale === 'number' && Math.abs(t.xScale - 1) > 0.04;

      if (Math.abs(totalRot) > 0.015 || hasScaleX || alpha < 0.99) {
        ctx.save();
        if (alpha < 0.99) ctx.globalAlpha = alpha;
        ctx.translate(sx, sy);
        if (Math.abs(totalRot) > 0.015) ctx.rotate(-totalRot);
        if (hasScaleX) ctx.scale(t.xScale!, 1);
        ctx.fillText(t.text, 0, 0);
        ctx.restore();
      } else {
        ctx.fillText(t.text, sx, sy);
      }
      drawn += 1;
    }
    ctx.textAlign = 'start';
    ctx.textBaseline = 'alphabetic';
  };

  const draw = () => {
    rafId = 0;
    if (destroyed) return;
    const rect = wrap.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const sheet = currentLayout();
    const dpr = Math.min(window.devicePixelRatio || 1, sheet.segmentCount > 150000 ? 1.5 : 2);
    const w = rect.width;
    const h = rect.height;
    const cw = Math.max(1, Math.round(w * dpr));
    const ch = Math.max(1, Math.round(h * dpr));
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw;
      canvas.height = ch;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const frameStart = performance.now();
    const fillDeadline = frameStart + (isInteracting ? 12 : 45);
    const strokeDeadline = frameStart + (isInteracting ? 24 : 95);
    const textDeadline = frameStart + 125;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = lightBg ? '#f8fafc' : '#131822';
    ctx.fillRect(0, 0, w, h);

    const toSX = (wx: number, _wy?: number) => w / 2 + (wx - centerX) * scale;
    const toSY = (_wx: number, wy: number) => h / 2 - (wy - centerY) * scale;
    const viewMinX = centerX - w / (2 * scale);
    const viewMaxX = centerX + w / (2 * scale);
    const viewMinY = centerY - h / (2 * scale);
    const viewMaxY = centerY + h / (2 * scale);

    // 1. PaperSpace Layouts: render every VIEWPORT clipped projection from Model Space
    if (!sheet.isModel && sheet.viewports.length > 0) {
      const ms = modelLayout();
      for (const vp of sheet.viewports) {
        if (performance.now() > strokeDeadline) break;
        const vx1 = toSX(vp.paperCenterX - vp.width / 2, 0);
        const vy1 = toSY(0, vp.paperCenterY + vp.height / 2);
        const vw = vp.width * scale;
        const vh = vp.height * scale;
        if (vx1 + vw < 0 || vx1 > w || vy1 + vh < 0 || vy1 > h) continue;

        ctx.save();
        ctx.beginPath();
        ctx.rect(vx1, vy1, vw, vh);
        ctx.clip();

        const msScale = scale * vp.scale;
        const vpCenterSX = toSX(vp.paperCenterX, 0);
        const vpCenterSY = toSY(0, vp.paperCenterY);
        const twist = vp.twistRad || 0;
        const cosT = Math.cos(twist);
        const sinT = Math.sin(twist);

        const msToSX = Math.abs(twist) > 1e-6
          ? (mx: number, my: number) => {
              const dx = mx - vp.modelCenterX;
              const dy = my - vp.modelCenterY;
              return vpCenterSX + (dx * cosT - dy * sinT) * msScale;
            }
          : (mx: number) => vpCenterSX + (mx - vp.modelCenterX) * msScale;

        const msToSY = Math.abs(twist) > 1e-6
          ? (mx: number, my: number) => {
              const dx = mx - vp.modelCenterX;
              const dy = my - vp.modelCenterY;
              return vpCenterSY - (dx * sinT + dy * cosT) * msScale;
            }
          : (_mx: number, my: number) => vpCenterSY - (my - vp.modelCenterY) * msScale;

        const halfW = (vp.width / 2) / Math.max(vp.scale, 1e-9);
        const halfH = (vp.height / 2) / Math.max(vp.scale, 1e-9);
        const rotHalfW = Math.abs(halfW * cosT) + Math.abs(halfH * sinT);
        const rotHalfH = Math.abs(halfW * sinT) + Math.abs(halfH * cosT);
        const msMinX = vp.modelCenterX - rotHalfW;
        const msMaxX = vp.modelCenterX + rotHalfW;
        const msMinY = vp.modelCenterY - rotHalfH;
        const msMaxY = vp.modelCenterY + rotHalfH;

        drawFillBuckets(ctx, ms.fillBuckets, msToSX, msToSY, msMinX, msMinY, msMaxX, msMaxY, msScale, fillDeadline, vp.frozenLayerHandles);
        drawBuckets(ctx, ms.buckets, ms.segmentCount, msToSX, msToSY, msMinX, msMinY, msMaxX, msMaxY, msScale, strokeDeadline, vp.frozenLayerHandles);
        drawTexts(ctx, ms.texts, msToSX, msToSY, msMinX, msMinY, msMaxX, msMaxY, msScale, textDeadline, twist, vp.frozenLayerHandles);
        ctx.restore();

        ctx.strokeStyle = lightBg ? 'rgba(59,130,246,0.28)' : 'rgba(96,165,250,0.25)';
        ctx.lineWidth = 0.8;
        ctx.strokeRect(vx1, vy1, vw, vh);
      }
    }

    // 2. Render current sheet's fills -> strokes -> texts
    drawFillBuckets(ctx, sheet.fillBuckets, toSX, toSY, viewMinX, viewMinY, viewMaxX, viewMaxY, scale, fillDeadline);
    drawBuckets(ctx, sheet.buckets, sheet.segmentCount, toSX, toSY, viewMinX, viewMinY, viewMaxX, viewMaxY, scale, strokeDeadline);
    drawTexts(ctx, sheet.texts, toSX, toSY, viewMinX, viewMinY, viewMaxX, viewMaxY, scale, textDeadline, 0);

    // 3. Draw focused text highlight callout if active
    if (focusedText) {
      const fx = toSX(focusedText.x, focusedText.y);
      const fy = toSY(focusedText.x, focusedText.y);
      ctx.save();
      ctx.strokeStyle = '#f59e0b';
      ctx.fillStyle = 'rgba(245, 158, 11, 0.16)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(fx, fy - 6, 18, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.font = '600 11.5px "PingFang SC","Microsoft YaHei",sans-serif';
      const tag = focusedText.text.slice(0, 36);
      const tw = ctx.measureText(tag).width + 14;
      ctx.fillStyle = 'rgba(15, 23, 42, 0.9)';
      ctx.fillRect(fx - tw / 2, fy - 42, tw, 20);
      ctx.fillStyle = '#fde68a';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(tag, fx, fy - 32);
      ctx.restore();
    }

    // 4. Draw box zoom selection marquee if dragging
    if (boxZoomMode && boxDragStart && boxDragCur) {
      const rx = Math.min(boxDragStart.sx, boxDragCur.sx);
      const ry = Math.min(boxDragStart.sy, boxDragCur.sy);
      const rw = Math.abs(boxDragCur.sx - boxDragStart.sx);
      const rh = Math.abs(boxDragCur.sy - boxDragStart.sy);
      ctx.save();
      ctx.fillStyle = 'rgba(59, 130, 246, 0.14)';
      ctx.strokeStyle = '#3b82f6';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 4]);
      ctx.fillRect(rx, ry, rw, rh);
      ctx.strokeRect(rx, ry, rw, rh);
      ctx.restore();
    }

    // 5. Draw measurement overlay if active
    if (measureMode && measurePts.length > 0) {
      const p1 = measurePts[0];
      const p2 = measurePts[1] || measureHoverPt;
      const sx1 = toSX(p1.x, p1.y), sy1 = toSY(p1.x, p1.y);
      ctx.fillStyle = '#f59e0b';
      ctx.beginPath();
      ctx.arc(sx1, sy1, 4, 0, Math.PI * 2);
      ctx.fill();
      if (p2) {
        const sx2 = toSX(p2.x, p2.y), sy2 = toSY(p2.x, p2.y);
        ctx.strokeStyle = '#f59e0b';
        ctx.lineWidth = 1.6;
        ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(sx1, sy1);
        ctx.lineTo(sx2, sy2);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.arc(sx2, sy2, 4, 0, Math.PI * 2);
        ctx.fill();

        const dxW = Math.abs(p2.x - p1.x);
        const dyW = Math.abs(p2.y - p1.y);
        const dist = Math.hypot(dxW, dyW);
        const label =
          dist >= 1000
            ? `L=${dist.toFixed(1)} (${(dist / 1000).toFixed(2)}m)  ΔX=${dxW.toFixed(0)}  ΔY=${dyW.toFixed(0)}`
            : `L=${dist.toFixed(1)}  ΔX=${dxW.toFixed(1)}  ΔY=${dyW.toFixed(1)}`;
        const mx = (sx1 + sx2) / 2;
        const my = (sy1 + sy2) / 2 - 10;
        ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
        const tw = ctx.measureText(label).width + 14;
        ctx.fillStyle = 'rgba(15, 23, 42, 0.9)';
        ctx.fillRect(mx - tw / 2, my - 16, tw, 20);
        ctx.fillStyle = '#fbbf24';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, mx, my - 6);
        ctx.textAlign = 'start';
      }
    }
  };

  const scheduleDraw = (interacting = false) => {
    if (interacting) {
      isInteracting = true;
      if (settleTimer) window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(() => {
        isInteracting = false;
        scheduleDraw(false);
      }, 75);
    }
    if (!rafId && !destroyed) {
      rafId = requestAnimationFrame(draw);
    }
  };

  scheduleDraw(false);

  let dragging = false;
  let moved = false;
  let sx = 0, sy = 0, startCX = 0, startCY = 0;

  const formatMeasureLabel = (p1: { x: number; y: number }, p2: { x: number; y: number }) => {
    const dxW = Math.abs(p2.x - p1.x);
    const dyW = Math.abs(p2.y - p1.y);
    const d = Math.hypot(dxW, dyW);
    return `距离 ${d.toFixed(1)}（${(d / 1000).toFixed(2)} m）· ΔX ${dxW.toFixed(0)} · ΔY ${dyW.toFixed(0)}`;
  };

  const onPointerDown = (e: PointerEvent) => {
    if (e.button === 2) return;
    if (boxZoomMode) {
      const rect = wrap.getBoundingClientRect();
      boxDragStart = { sx: e.clientX - rect.left, sy: e.clientY - rect.top };
      boxDragCur = { ...boxDragStart };
      try { wrap.setPointerCapture(e.pointerId); } catch {}
      scheduleDraw(false);
      return;
    }
    dragging = true;
    moved = false;
    sx = e.clientX;
    sy = e.clientY;
    startCX = centerX;
    startCY = centerY;
    try { wrap.setPointerCapture(e.pointerId); } catch {}
  };

  const onPointerMove = (e: PointerEvent) => {
    const rect = wrap.getBoundingClientRect();
    if (boxZoomMode && boxDragStart) {
      boxDragCur = { sx: e.clientX - rect.left, sy: e.clientY - rect.top };
      scheduleDraw(false);
      return;
    }
    if (measureMode && measurePts.length === 1 && !dragging) {
      measureHoverPt = screenToWorld(e.clientX - rect.left, e.clientY - rect.top, rect.width, rect.height);
      options?.onMeasureChange?.(formatMeasureLabel(measurePts[0], measureHoverPt));
      scheduleDraw(false);
      return;
    }
    if (!dragging) return;
    const dx = e.clientX - sx;
    const dy = e.clientY - sy;
    if (Math.hypot(dx, dy) > 3) moved = true;
    if (measureMode && !moved) return;
    hasUserCameraControl = true;
    centerX = startCX - dx / scale;
    centerY = startCY + dy / scale;
    scheduleDraw(true);
  };

  const onPointerUp = (e: PointerEvent) => {
    if (boxZoomMode && boxDragStart && boxDragCur) {
      const rect = wrap.getBoundingClientRect();
      const rw = Math.abs(boxDragCur.sx - boxDragStart.sx);
      const rh = Math.abs(boxDragCur.sy - boxDragStart.sy);
      if (rw > 12 && rh > 12) {
        hasUserCameraControl = true;
        const w1 = screenToWorld(boxDragStart.sx, boxDragStart.sy, rect.width, rect.height);
        const w2 = screenToWorld(boxDragCur.sx, boxDragCur.sy, rect.width, rect.height);
        fitBounds({
          minX: Math.min(w1.x, w2.x),
          maxX: Math.max(w1.x, w2.x),
          minY: Math.min(w1.y, w2.y),
          maxY: Math.max(w1.y, w2.y),
        });
      }
      boxDragStart = null;
      boxDragCur = null;
      boxZoomMode = false;
      wrap.style.cursor = measureMode ? 'crosshair' : 'grab';
      options?.onBoxZoomChange?.(false);
      scheduleDraw(false);
      return;
    }
    const wasMoved = moved;
    dragging = false;
    if (measureMode && !wasMoved) {
      const rect = wrap.getBoundingClientRect();
      const pt = screenToWorld(e.clientX - rect.left, e.clientY - rect.top, rect.width, rect.height);
      if (measurePts.length >= 2) {
        measurePts = [pt];
      } else {
        measurePts.push(pt);
      }
      if (measurePts.length === 2 && options?.onMeasureChange) {
        options.onMeasureChange(formatMeasureLabel(measurePts[0], measurePts[1]));
      } else if (options?.onMeasureChange) {
        options.onMeasureChange('测距：已定起点，移动鼠标并点击终点');
      }
      scheduleDraw(false);
    }
  };

  const onWheel = (e: WheelEvent) => {
    e.preventDefault();
    hasUserCameraControl = true;
    const rect = wrap.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const before = screenToWorld(mx, my, rect.width, rect.height);
    const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
    scale = Math.max(1e-7, Math.min(1e5, scale * factor));
    centerX = before.x - (mx - rect.width / 2) / scale;
    centerY = before.y + (my - rect.height / 2) / scale;
    scheduleDraw(true);
  };

  wrap.addEventListener('pointerdown', onPointerDown);
  wrap.addEventListener('pointermove', onPointerMove);
  wrap.addEventListener('pointerup', onPointerUp);
  wrap.addEventListener('pointercancel', onPointerUp);
  wrap.addEventListener('wheel', onWheel, { passive: false });

  let resizeObs: ResizeObserver | null = null;
  if ('ResizeObserver' in window) {
    resizeObs = new ResizeObserver(() => {
      const r = wrap.getBoundingClientRect();
      if (!hasUserCameraControl && r.width > 10 && r.height > 10) {
        if (Math.abs(r.width - lastFittedW) > 12 || Math.abs(r.height - lastFittedH) > 12) {
          fitBounds(currentLayout().bounds);
        }
      }
      scheduleDraw(false);
    });
    resizeObs.observe(wrap);
  }

  return {
    setLayout(idx: number) {
      layoutIdx = Math.max(0, Math.min(doc.layouts.length - 1, idx));
      measurePts = [];
      focusedText = null;
      hasUserCameraControl = false;
      fitBounds(currentLayout().bounds);
      scheduleDraw(false);
    },
    zoomToBounds(bounds: CadBounds) {
      hasUserCameraControl = true;
      fitBounds(bounds);
      scheduleDraw(false);
    },
    fitView() {
      focusedText = null;
      hasUserCameraControl = false;
      fitBounds(currentLayout().bounds);
      scheduleDraw(false);
    },
    setLightBg(light: boolean) {
      lightBg = light;
      scheduleDraw(false);
    },
    setLayerVisible(layerName: string, visible: boolean) {
      isolatedLayer = null;
      if (visible) hiddenLayers.delete(layerName);
      else hiddenLayers.add(layerName);
      scheduleDraw(false);
    },
    setAllLayersVisible(visible: boolean) {
      isolatedLayer = null;
      hiddenLayers.clear();
      if (!visible) {
        doc.layers.forEach((l) => hiddenLayers.add(l.name));
      }
      scheduleDraw(false);
    },
    isolateLayer(layerName: string | null) {
      isolatedLayer = layerName;
      scheduleDraw(false);
    },
    setMeasureMode(enabled: boolean) {
      measureMode = enabled;
      if (enabled && boxZoomMode) {
        boxZoomMode = false;
        options?.onBoxZoomChange?.(false);
      }
      measurePts = [];
      measureHoverPt = null;
      wrap.style.cursor = enabled ? 'crosshair' : 'grab';
      scheduleDraw(false);
    },
    clearMeasure() {
      measurePts = [];
      measureHoverPt = null;
      options?.onMeasureChange?.(measureMode ? '测距：请在图纸上点击起点' : '');
      scheduleDraw(false);
    },
    setBoxZoomMode(enabled: boolean) {
      boxZoomMode = enabled;
      boxDragStart = null;
      boxDragCur = null;
      if (enabled && measureMode) {
        measureMode = false;
        measurePts = [];
        measureHoverPt = null;
      }
      wrap.style.cursor = enabled ? 'zoom-in' : 'grab';
      options?.onBoxZoomChange?.(enabled);
      scheduleDraw(false);
    },
    searchTexts(query: string): CadTextItem[] {
      const q = String(query || '').trim().toLowerCase();
      if (!q) return [];
      const sheet = currentLayout();
      const source = sheet.texts.length ? sheet.texts : modelLayout().texts;
      const out: CadTextItem[] = [];
      for (const item of source) {
        if (item.text.toLowerCase().includes(q)) {
          out.push(item);
          if (out.length >= 60) break;
        }
      }
      return out;
    },
    focusTextItem(item: CadTextItem | null) {
      focusedText = item;
      if (item) {
        hasUserCameraControl = true;
        if (isolatedLayer && isolatedLayer !== item.layer) isolatedLayer = null;
        hiddenLayers.delete(item.layer);
        const span = Math.max(item.height * 16, 1200);
        fitBounds({
          minX: item.x - span * 0.7,
          maxX: item.x + span * 1.1,
          minY: item.y - span * 0.6,
          maxY: item.y + span * 0.6,
        });
      }
      scheduleDraw(false);
    },
    getState() {
      return { layoutIdx, lightBg, measureMode, boxZoomMode, hiddenLayers, isolatedLayer };
    },
    destroy() {
      destroyed = true;
      if (rafId) cancelAnimationFrame(rafId);
      if (settleTimer) window.clearTimeout(settleTimer);
      if (resizeObs) resizeObs.disconnect();
      wrap.removeEventListener('pointerdown', onPointerDown);
      wrap.removeEventListener('pointermove', onPointerMove);
      wrap.removeEventListener('pointerup', onPointerUp);
      wrap.removeEventListener('pointercancel', onPointerUp);
      wrap.removeEventListener('wheel', onWheel);
      // Release GPU backing texture immediately when switching away from large drawings
      canvas.width = 0;
      canvas.height = 0;
    },
  };
}

// Crisp one-shot hover snapshot for DWG / DXF CadDocument
export function renderMiniCadSnapshot(canvas: HTMLCanvasElement, doc: CadDocument): void {
  const sheet = doc.layouts[0];
  if (!canvas || !sheet) return;
  const w = canvas.clientWidth || 332;
  const h = canvas.clientHeight || 224;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#131822';
  ctx.fillRect(0, 0, w, h);

  const b = sheet.bounds;
  const bw = Math.max(1e-3, b.maxX - b.minX);
  const bh = Math.max(1e-3, b.maxY - b.minY);
  const scale = Math.min((w - 28) / bw, (h - 28) / bh);
  const cx = (b.minX + b.maxX) / 2;
  const cy = (b.minY + b.maxY) / 2;
  const toSX = (wx: number) => w / 2 + (wx - cx) * scale;
  const toSY = (wy: number) => h / 2 - (wy - cy) * scale;

  const hiddenLayers = new Set<string>();
  for (const l of doc.layers) {
    if (!l.defaultVisible) hiddenLayers.add(l.name);
  }

  // Draw solid fills first (globally bounded & batched to stay instant on huge plans)
  if (sheet.fillBuckets) {
    let totalMiniPolys = 0;
    const MAX_MINI_POLYS = 1200;
    for (const fb of sheet.fillBuckets) {
      if (totalMiniPolys >= MAX_MINI_POLYS) break;
      if (hiddenLayers.has(fb.layer)) continue;
      ctx.save();
      ctx.fillStyle = adaptColorForBg(fb.colorHex, fb.isAci7, false);
      ctx.globalAlpha = fb.opacity;
      let rCur = 0;
      let cCur = 0;
      const limit = Math.min(fb.polyRingCounts.length, MAX_MINI_POLYS - totalMiniPolys);
      ctx.beginPath();
      let batched = 0;
      for (let pi = 0; pi < limit; pi++) {
        const rc = fb.polyRingCounts[pi];
        if (rc === 1) {
          const vLen = fb.ringLengths[rCur++];
          if (vLen >= 3) {
            ctx.moveTo(toSX(fb.coords[cCur]), toSY(fb.coords[cCur + 1]));
            for (let vi = 1; vi < vLen; vi++) {
              const idx = cCur + vi * 2;
              ctx.lineTo(toSX(fb.coords[idx]), toSY(fb.coords[idx + 1]));
            }
            ctx.closePath();
            batched += 1;
            if (batched >= 256) {
              ctx.fill();
              ctx.beginPath();
              batched = 0;
            }
          }
          cCur += vLen * 2;
        } else {
          if (batched > 0) {
            ctx.fill();
            ctx.beginPath();
            batched = 0;
          }
          for (let r = 0; r < rc; r++) {
            const vLen = fb.ringLengths[rCur++];
            if (vLen >= 3) {
              ctx.moveTo(toSX(fb.coords[cCur]), toSY(fb.coords[cCur + 1]));
              for (let vi = 1; vi < vLen; vi++) {
                const idx = cCur + vi * 2;
                ctx.lineTo(toSX(fb.coords[idx]), toSY(fb.coords[idx + 1]));
              }
              ctx.closePath();
            }
            cCur += vLen * 2;
          }
          ctx.fill('evenodd');
          ctx.beginPath();
        }
        totalMiniPolys += 1;
      }
      if (batched > 0) ctx.fill();
      ctx.restore();
    }
  }

  const maxSegs = 22000;
  const step = Math.max(1, Math.ceil(sheet.segmentCount / maxSegs));

  for (const bucket of sheet.buckets) {
    if (hiddenLayers.has(bucket.layer)) continue;
    ctx.strokeStyle = adaptColorForBg(bucket.colorHex, bucket.isAci7, false);
    ctx.lineWidth = Math.min(1.5, (bucket.lineWeightPx || 0.85) * 0.72);
    const segs = bucket.segments;
    ctx.beginPath();
    for (let i = 0; i < segs.length; i += 4 * step) {
      ctx.moveTo(toSX(segs[i]), toSY(segs[i + 1]));
      ctx.lineTo(toSX(segs[i + 2]), toSY(segs[i + 3]));
    }
    ctx.stroke();
  }
}
