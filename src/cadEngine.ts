import { Dwg_File_Type, LibreDwg } from '@mlightcad/libredwg-web';
import type { DwgDatabase, DwgEntity } from '@mlightcad/libredwg-web';

// ============================================================================
// UNIFIED HIGH-PERFORMANCE CAD ENGINE (DWG via LibreDWG WASM + DXF)
// Supports Model Space, Multi-Layout PaperSpace Viewports, Block INSERTs,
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

export interface CadRenderBucket {
  layer: string;
  colorHex: string;
  isAci7: boolean; // AutoCAD white/black auto-invert color
  segments: Float32Array; // [x1, y1, x2, y2, ...]
  chunkBounds: Float32Array; // [minX, minY, maxX, maxY] per CHUNK_SEGMENTS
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
  getState: () => {
    layoutIdx: number;
    lightBg: boolean;
    measureMode: boolean;
    hiddenLayers: Set<string>;
    isolatedLayer: string | null;
  };
  destroy: () => void;
}

const CHUNK_SEGMENTS = 256;
const MAX_TOTAL_SEGMENTS_PER_SHEET = 320000;
const MAX_TEXTS_PER_SHEET = 12000;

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

function aciToHex(aci?: number, trueColor?: number): { hex: string; isAci7: boolean } {
  if (typeof trueColor === 'number' && trueColor > 0 && trueColor <= 0xffffff) {
    const hex = '#' + trueColor.toString(16).padStart(6, '0');
    return { hex, isAci7: false };
  }
  const idx = Math.abs(Math.round(aci ?? 7));
  if (idx === 7 || idx === 0 || idx === 256) {
    return { hex: '#e2e8f0', isAci7: true };
  }
  if (ACI_CORE[idx]) return { hex: ACI_CORE[idx], isAci7: false };
  // Nearest decade hue approximation for ACI 10-249
  if (idx >= 10 && idx <= 249) {
    const hue = ((idx - 10) / 240) * 360;
    const band = idx % 10;
    const light = band % 2 === 1 ? 72 : 56;
    const sat = band >= 6 ? 45 : 78;
    return { hex: hslToHex(hue, sat, light), isAci7: false };
  }
  return { hex: '#94a3b8', isAci7: false };
}

function hslToHex(h: number, s: number, l: number): string {
  const s1 = s / 100;
  const l1 = l / 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = s1 * Math.min(l1, 1 - l1);
  const f = (n: number) => l1 - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  const toByte = (v: number) => Math.round(v * 255).toString(16).padStart(2, '0');
  return `#${toByte(f(0))}${toByte(f(8))}${toByte(f(4))}`;
}

// Clean AutoCAD MTEXT formatting codes ({\fSimSun|...;标题}, \P, \A1;, %%C -> Ø, %%D -> °, %%P -> ±)
export function cleanCadText(raw: string): string {
  if (!raw) return '';
  let s = String(raw);
  s = s.replace(/\\P/gi, ' ');
  s = s.replace(/\\~/g, ' ');
  s = s.replace(/\\[ACFHQTWfop][^;]*;/g, '');
  s = s.replace(/\\[LlOoKk]/g, '');
  s = s.replace(/\\S([^;^#]*)[#^]([^;]*);/g, '$1/$2');
  s = s.replace(/[{}]/g, '');
  s = s.replace(/%%[cC]/g, 'Ø').replace(/%%[dD]/g, '°').replace(/%%[pP]/g, '±');
  s = s.replace(/\\U\+([0-9A-Fa-f]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  return s.replace(/\s+/g, ' ').trim();
}

// ============================================================================
// 2D AFFINE TRANSFORM & GEOMETRY ACCUMULATOR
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

class SheetGeometryBuilder {
  private buckets = new Map<string, { layer: string; colorHex: string; isAci7: boolean; coords: number[] }>();
  public texts: CadTextItem[] = [];
  public entityCount = 0;
  public segmentCount = 0;
  public truncated = false;
  // Candidate rectangular frames (for smart sheet detection in Model Space!)
  public rectCandidates: CadBounds[] = [];
  // Sample points for outlier-resistant quantile bounding box
  private sampleXs: number[] = [];
  private sampleYs: number[] = [];
  private rawMinX = Infinity;
  private rawMinY = Infinity;
  private rawMaxX = -Infinity;
  private rawMaxY = -Infinity;

  private getBucket(layer: string, colorHex: string, isAci7: boolean) {
    const key = `${layer}\u0000${isAci7 ? '__7__' : colorHex}`;
    let b = this.buckets.get(key);
    if (!b) {
      b = { layer, colorHex, isAci7, coords: [] };
      this.buckets.set(key, b);
    }
    return b;
  }

  public addSegment(
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    layer: string,
    colorHex: string,
    isAci7: boolean
  ): void {
    if (this.segmentCount >= MAX_TOTAL_SEGMENTS_PER_SHEET) {
      this.truncated = true;
      return;
    }
    if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) return;
    if (Math.abs(x1) > 1e11 || Math.abs(y1) > 1e11 || Math.abs(x2) > 1e11 || Math.abs(y2) > 1e11) return;
    const b = this.getBucket(layer, colorHex, isAci7);
    b.coords.push(x1, y1, x2, y2);
    this.segmentCount += 1;

    if (x1 < this.rawMinX) this.rawMinX = x1;
    if (x1 > this.rawMaxX) this.rawMaxX = x1;
    if (x2 < this.rawMinX) this.rawMinX = x2;
    if (x2 > this.rawMaxX) this.rawMaxX = x2;
    if (y1 < this.rawMinY) this.rawMinY = y1;
    if (y1 > this.rawMaxY) this.rawMaxY = y1;
    if (y2 < this.rawMinY) this.rawMinY = y2;
    if (y2 > this.rawMaxY) this.rawMaxY = y2;

    if (this.sampleXs.length < 24000 || (this.segmentCount & 15) === 0) {
      if (this.sampleXs.length < 40000) {
        this.sampleXs.push(x1);
        this.sampleYs.push(y1);
      }
    }
  }

  public addPolylineWithBulge(
    pts: Array<{ x: number; y: number; bulge?: number }>,
    closed: boolean,
    mat: Mat2D,
    layer: string,
    colorHex: string,
    isAci7: boolean,
    checkFrame = false
  ): void {
    if (pts.length < 2) return;
    const count = closed ? pts.length : pts.length - 1;
    let fMinX = Infinity, fMinY = Infinity, fMaxX = -Infinity, fMaxY = -Infinity;

    for (let i = 0; i < count; i++) {
      const p1 = pts[i];
      const p2 = pts[(i + 1) % pts.length];
      const bulge = p1.bulge || 0;
      if (Math.abs(bulge) > 1e-4) {
        this.addBulgeArc(p1.x, p1.y, p2.x, p2.y, bulge, mat, layer, colorHex, isAci7);
      } else {
        const wx1 = mat.a * p1.x + mat.c * p1.y + mat.tx;
        const wy1 = mat.b * p1.x + mat.d * p1.y + mat.ty;
        const wx2 = mat.a * p2.x + mat.c * p2.y + mat.tx;
        const wy2 = mat.b * p2.x + mat.d * p2.y + mat.ty;
        this.addSegment(wx1, wy1, wx2, wy2, layer, colorHex, isAci7);
        if (checkFrame) {
          if (wx1 < fMinX) fMinX = wx1; if (wx1 > fMaxX) fMaxX = wx1;
          if (wy1 < fMinY) fMinY = wy1; if (wy1 > fMaxY) fMaxY = wy1;
          if (wx2 < fMinX) fMinX = wx2; if (wx2 > fMaxX) fMaxX = wx2;
          if (wy2 < fMinY) fMinY = wy2; if (wy2 > fMaxY) fMaxY = wy2;
        }
      }
    }

    // Record rectangular titleblock candidate if 4–5 vertices forming an axis-aligned box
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

  private addBulgeArc(
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    bulge: number,
    mat: Mat2D,
    layer: string,
    colorHex: string,
    isAci7: boolean
  ): void {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const chord = Math.hypot(dx, dy);
    if (chord < 1e-6) return;
    const theta = 4 * Math.atan(bulge);
    const sinHalf = Math.sin(theta / 2);
    if (Math.abs(sinHalf) < 1e-6) return;
    const radius = Math.abs(chord / (2 * sinHalf));
    const h = (chord / 2) * ((1 - bulge * bulge) / (2 * bulge));
    const mx = (x1 + x2) / 2;
    const my = (y1 + y2) / 2;
    const nx = -dy / chord;
    const ny = dx / chord;
    const cx = mx + nx * h;
    const cy = my + ny * h;
    const startA = Math.atan2(y1 - cy, x1 - cx);
    const steps = Math.max(4, Math.min(20, Math.ceil((Math.abs(theta) / (Math.PI * 2)) * 28)));
    let px = x1;
    let py = y1;
    for (let s = 1; s <= steps; s++) {
      const a = startA + (theta * s) / steps;
      const nxPt = s === steps ? x2 : cx + Math.cos(a) * radius;
      const nyPt = s === steps ? y2 : cy + Math.sin(a) * radius;
      this.addSegment(
        mat.a * px + mat.c * py + mat.tx,
        mat.b * px + mat.d * py + mat.ty,
        mat.a * nxPt + mat.c * nyPt + mat.tx,
        mat.b * nxPt + mat.d * nyPt + mat.ty,
        layer,
        colorHex,
        isAci7
      );
      px = nxPt;
      py = nyPt;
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
    isFullCircle = false
  ): void {
    if (!Number.isFinite(r) || r <= 1e-6) return;
    let sweep = isFullCircle ? Math.PI * 2 : endRad - startRad;
    if (!isFullCircle) {
      while (sweep <= 0) sweep += Math.PI * 2;
      if (sweep > Math.PI * 2) sweep = Math.PI * 2;
    }
    const steps = Math.max(8, Math.min(36, Math.ceil((sweep / (Math.PI * 2)) * 32)));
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
        isAci7
      );
      px = nx;
      py = ny;
    }
  }

  public addText(item: CadTextItem): void {
    if (this.texts.length >= MAX_TEXTS_PER_SHEET) return;
    if (!item.text || !Number.isFinite(item.x) || !Number.isFinite(item.y)) return;
    this.texts.push(item);
  }

  public computeRobustBounds(): CadBounds {
    if (!Number.isFinite(this.rawMinX)) {
      return { minX: 0, minY: 0, maxX: 100, maxY: 100 };
    }
    const rawW = this.rawMaxX - this.rawMinX;
    const rawH = this.rawMaxY - this.rawMinY;
    // If drawing has huge stray outlier coordinates far away from main plan, trim 1.5% outliers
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
      if (b.coords.length < 4) continue;
      const segs = new Float32Array(b.coords);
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
        segments: segs,
        chunkBounds,
      });
    }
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

  // Step 1: Filter candidate rectangular frames that look like sheet titleblocks (between 0.6% and 42% of whole model space)
  const rawFrames = builder.rectCandidates
    .filter((r) => {
      const w = r.maxX - r.minX;
      const h = r.maxY - r.minY;
      const area = w * h;
      return area >= totalArea * 0.005 && area <= totalArea * 0.45 && w >= totalW * 0.06 && h >= totalH * 0.06;
    })
    .sort((a, b) => (b.maxX - b.minX) * (b.maxY - b.minY) - (a.maxX - a.minX) * (a.maxY - a.minY));

  // Deduplicate overlapping nested titleblock borders (outer + inner border of same frame)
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

  // Only treat as multi-sheet set when at least 2 distinct frames are found!
  if (distinctFrames.length < 2) return [];

  // Sort left-to-right, top-to-bottom (higher Y first in CAD coords)
  distinctFrames.sort((a, b) => {
    const rowDiff = (b.maxY + b.minY) / 2 - (a.maxY + a.minY) / 2;
    const avgH = (a.maxY - a.minY + (b.maxY - b.minY)) / 2;
    if (Math.abs(rowDiff) > avgH * 0.45) return rowDiff;
    return a.minX - b.minX;
  });

  // Step 2: Match best drawing title text inside or just below each frame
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
      // Prefer titles located near the bottom titlebar or top header of the frame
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

function getLibreDwgInstance(): Promise<LibreDwg> {
  if (!libreDwgPromise) {
    libreDwgPromise = LibreDwg.create('/wasm').catch((err) => {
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
  };
  return map[sig] || `AutoCAD DWG (${sig || 'Binary'})`;
}

function convertEntitiesToBuilder(
  entities: DwgEntity[],
  builder: SheetGeometryBuilder,
  blockMap: Map<string, { entities: DwgEntity[]; basePoint?: { x?: number; y?: number } }>,
  layerColorMap: Map<string, { hex: string; isAci7: boolean }>,
  layerEntityCounter: Map<string, number>,
  mat: Mat2D,
  parentLayer: string | null,
  parentColor: { hex: string; isAci7: boolean } | null,
  depth: number,
  isModelSpace: boolean,
  viewportsOut?: CadViewportClip[]
): void {
  if (!entities || !entities.length || depth > 5) return;

  for (let i = 0; i < entities.length; i++) {
    const ent = entities[i] as any;
    if (!ent || !ent.type) continue;
    if (ent.isVisible === false) continue;

    // Resolve layer (entities on layer "0" inside a block inherit INSERT layer)
    const rawLayer = ent.layer || '0';
    const layer = rawLayer === '0' && parentLayer ? parentLayer : rawLayer;
    if (depth === 0) {
      builder.entityCount += 1;
      layerEntityCounter.set(layer, (layerEntityCounter.get(layer) || 0) + 1);
    }

    // Resolve color (BYBLOCK=0, BYLAYER=256/undefined)
    let col: { hex: string; isAci7: boolean };
    if (typeof ent.color === 'number' && ent.color > 0) {
      col = aciToHex(undefined, ent.color);
    } else if (ent.colorIndex === 0 && parentColor) {
      col = parentColor;
    } else if (typeof ent.colorIndex === 'number' && ent.colorIndex !== 256 && ent.colorIndex !== 0) {
      col = aciToHex(ent.colorIndex);
    } else {
      col = layerColorMap.get(layer) || { hex: '#e2e8f0', isAci7: true };
    }

    const type = String(ent.type).toUpperCase();

    if (type === 'VIEWPORT') {
      if (viewportsOut && ent.viewportId > 1 && ent.width > 1e-3 && ent.height > 1e-3) {
        const isOff = (ent.statusBitFlags & 131072) !== 0 || ent.status === 0;
        if (!isOff && ent.viewHeight > 1e-5) {
          const vpScale = ent.height / ent.viewHeight;
          const twist = ent.viewTwistAngle || 0;
          const dcX = ent.displayCenter?.x || 0;
          const dcY = ent.displayCenter?.y || 0;
          const tpX = ent.targetPoint?.x || 0;
          const tpY = ent.targetPoint?.y || 0;
          const cosT = Math.cos(-twist);
          const sinT = Math.sin(-twist);
          const modelCenterX = tpX + dcX * cosT - dcY * sinT;
          const modelCenterY = tpY + dcX * sinT + dcY * cosT;
          viewportsOut.push({
            id: ent.viewportId,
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
      if (sp && ep) {
        builder.addSegment(
          mat.a * sp.x + mat.c * sp.y + mat.tx,
          mat.b * sp.x + mat.d * sp.y + mat.ty,
          mat.a * ep.x + mat.c * ep.y + mat.tx,
          mat.b * ep.x + mat.d * ep.y + mat.ty,
          layer,
          col.hex,
          col.isAci7
        );
      }
      continue;
    }

    if (type === 'LWPOLYLINE') {
      const verts = ent.vertices;
      if (Array.isArray(verts) && verts.length >= 2) {
        const closed = Boolean((ent.flag || 0) & 1);
        builder.addPolylineWithBulge(verts, closed, mat, layer, col.hex, col.isAci7, isModelSpace && depth <= 1);
      }
      continue;
    }

    if (type === 'POLYLINE' || type === 'POLYLINE2D' || type === 'POLYLINE3D') {
      const verts = ent.vertices;
      if (Array.isArray(verts) && verts.length >= 2) {
        const closed = Boolean((ent.flag || 0) & 1);
        builder.addPolylineWithBulge(verts, closed, mat, layer, col.hex, col.isAci7, isModelSpace && depth <= 1);
      }
      continue;
    }

    if (type === 'CIRCLE') {
      if (ent.center && ent.radius > 0) {
        builder.addArc(ent.center.x, ent.center.y, ent.radius, 0, Math.PI * 2, mat, layer, col.hex, col.isAci7, true);
      }
      continue;
    }

    if (type === 'ARC') {
      if (ent.center && ent.radius > 0) {
        builder.addArc(
          ent.center.x,
          ent.center.y,
          ent.radius,
          ent.startAngle || 0,
          ent.endAngle || 0,
          mat,
          layer,
          col.hex,
          col.isAci7,
          false
        );
      }
      continue;
    }

    if (type === 'ELLIPSE') {
      if (ent.center && ent.majorAxisEndPoint) {
        const cx = ent.center.x, cy = ent.center.y;
        const mx = ent.majorAxisEndPoint.x, my = ent.majorAxisEndPoint.y;
        const aLen = Math.hypot(mx, my);
        const bLen = aLen * (ent.axisRatio || 1);
        const rot = Math.atan2(my, mx);
        const startA = ent.startAngle ?? 0;
        const endA = ent.endAngle ?? Math.PI * 2;
        const sweep = endA > startA ? endA - startA : Math.PI * 2;
        const steps = Math.max(10, Math.min(32, Math.ceil((sweep / (Math.PI * 2)) * 28)));
        const cosR = Math.cos(rot), sinR = Math.sin(rot);
        let px = cx + aLen * Math.cos(startA) * cosR - bLen * Math.sin(startA) * sinR;
        let py = cy + aLen * Math.cos(startA) * sinR + bLen * Math.sin(startA) * cosR;
        for (let s = 1; s <= steps; s++) {
          const t = startA + (sweep * s) / steps;
          const nx = cx + aLen * Math.cos(t) * cosR - bLen * Math.sin(t) * sinR;
          const ny = cy + aLen * Math.cos(t) * sinR + bLen * Math.sin(t) * cosR;
          builder.addSegment(
            mat.a * px + mat.c * py + mat.tx,
            mat.b * px + mat.d * py + mat.ty,
            mat.a * nx + mat.c * ny + mat.tx,
            mat.b * nx + mat.d * ny + mat.ty,
            layer,
            col.hex,
            col.isAci7
          );
          px = nx;
          py = ny;
        }
      }
      continue;
    }

    if (type === 'SPLINE') {
      const pts = ent.fitPoints?.length >= 2 ? ent.fitPoints : ent.controlPoints;
      if (Array.isArray(pts) && pts.length >= 2) {
        builder.addPolylineWithBulge(pts, Boolean((ent.flag || 0) & 1), mat, layer, col.hex, col.isAci7, false);
      }
      continue;
    }

    if (type === 'SOLID' || type === '3DFACE' || type === 'TRACE') {
      const pts = [ent.corner1, ent.corner2, ent.corner4 || ent.corner3, ent.corner3].filter(
        (p) => p && Number.isFinite(p.x) && Number.isFinite(p.y)
      );
      if (pts.length >= 3) {
        builder.addPolylineWithBulge(pts, true, mat, layer, col.hex, col.isAci7, false);
      }
      continue;
    }

    if (type === 'HATCH') {
      // Draw hatch boundary outlines (fast and crisp, avoids million-line fill stalls)
      const paths = ent.boundaryPaths;
      if (Array.isArray(paths)) {
        for (let p = 0; p < Math.min(paths.length, 24); p++) {
          const bp = paths[p];
          if (Array.isArray(bp?.vertices) && bp.vertices.length >= 2) {
            builder.addPolylineWithBulge(bp.vertices, Boolean(bp.isClosed ?? true), mat, layer, col.hex, col.isAci7, false);
          } else if (Array.isArray(bp?.edges)) {
            for (let e = 0; e < Math.min(bp.edges.length, 64); e++) {
              const edge = bp.edges[e];
              if (edge?.start && edge?.end) {
                builder.addSegment(
                  mat.a * edge.start.x + mat.c * edge.start.y + mat.tx,
                  mat.b * edge.start.x + mat.d * edge.start.y + mat.ty,
                  mat.a * edge.end.x + mat.c * edge.end.y + mat.tx,
                  mat.b * edge.end.x + mat.d * edge.end.y + mat.ty,
                  layer,
                  col.hex,
                  col.isAci7
                );
              }
            }
          }
        }
      }
      continue;
    }

    if (type === 'TEXT' || type === 'ATTRIB' || type === 'ATTDEF') {
      const cleaned = cleanCadText(ent.text || '');
      const pt = ent.startPoint || ent.insertionPoint || ent.endPoint;
      if (cleaned && pt) {
        const scaleApprox = Math.hypot(mat.a, mat.b) || 1;
        builder.addText({
          x: mat.a * pt.x + mat.c * pt.y + mat.tx,
          y: mat.b * pt.x + mat.d * pt.y + mat.ty,
          height: Math.max(1, (ent.textHeight || 10) * scaleApprox),
          rotation: (ent.rotation || 0) + Math.atan2(mat.b, mat.a),
          text: cleaned,
          layer,
          colorHex: col.hex,
          isAci7: col.isAci7,
        });
      }
      continue;
    }

    if (type === 'MTEXT') {
      const cleaned = cleanCadText(ent.text || '');
      const pt = ent.insertionPoint;
      if (cleaned && pt) {
        const scaleApprox = Math.hypot(mat.a, mat.b) || 1;
        builder.addText({
          x: mat.a * pt.x + mat.c * pt.y + mat.tx,
          y: mat.b * pt.x + mat.d * pt.y + mat.ty,
          height: Math.max(1, (ent.textHeight || 10) * scaleApprox),
          rotation: (ent.rotation || 0) + Math.atan2(mat.b, mat.a),
          text: cleaned,
          layer,
          colorHex: col.hex,
          isAci7: col.isAci7,
        });
      }
      continue;
    }

    if (type === 'DIMENSION') {
      // Expand AutoCAD's anonymous dimension geometry block (*D123) if present
      if (ent.name) {
        const dimBlk = blockMap.get(String(ent.name).toUpperCase());
        if (dimBlk && dimBlk.entities.length) {
          convertEntitiesToBuilder(
            dimBlk.entities,
            builder,
            blockMap,
            layerColorMap,
            layerEntityCounter,
            mat,
            layer,
            col,
            depth + 1,
            false
          );
          continue;
        }
      }
      if (ent.text && ent.textPoint) {
        const cleaned = cleanCadText(ent.text);
        if (cleaned && cleaned !== '<>') {
          builder.addText({
            x: mat.a * ent.textPoint.x + mat.c * ent.textPoint.y + mat.tx,
            y: mat.b * ent.textPoint.x + mat.d * ent.textPoint.y + mat.ty,
            height: 100,
            rotation: 0,
            text: cleaned,
            layer,
            colorHex: col.hex,
            isAci7: col.isAci7,
          });
        }
      }
      continue;
    }

    if (type === 'INSERT') {
      const blkKey = String(ent.name || '').toUpperCase();
      const blk = blockMap.get(blkKey);
      const ip = ent.insertionPoint || { x: 0, y: 0 };
      const sx = Number.isFinite(ent.xScale) && ent.xScale !== 0 ? ent.xScale : 1;
      const sy = Number.isFinite(ent.yScale) && ent.yScale !== 0 ? ent.yScale : 1;
      const rot = ent.rotation || 0;

      // Render block attributes (titleblock drawing names/numbers!)
      if (Array.isArray(ent.attribs) && ent.attribs.length) {
        convertEntitiesToBuilder(
          ent.attribs,
          builder,
          blockMap,
          layerColorMap,
          layerEntityCounter,
          mat,
          layer,
          col,
          depth + 1,
          false
        );
      }

      if (blk && blk.entities.length) {
        const cols = Math.max(1, Math.min(20, ent.columnCount || 1));
        const rows = Math.max(1, Math.min(20, ent.rowCount || 1));
        const colSp = ent.columnSpacing || 0;
        const rowSp = ent.rowSpacing || 0;
        const bx = blk.basePoint?.x || 0;
        const by = blk.basePoint?.y || 0;
        const cosR = Math.cos(rot);
        const sinR = Math.sin(rot);

        for (let r = 0; r < rows; r++) {
          for (let c = 0; c < cols; c++) {
            const ox = c * colSp;
            const oy = r * rowSp;
            const tx = ip.x + ox * cosR - oy * sinR;
            const ty = ip.y + ox * sinR + oy * cosR;
            const childMat = mulMat2D(mat, makeInsertMat(tx, ty, sx, sy, rot, bx, by));
            convertEntitiesToBuilder(
              blk.entities,
              builder,
              blockMap,
              layerColorMap,
              layerEntityCounter,
              childMat,
              layer,
              col,
              depth + 1,
              isModelSpace
            );
          }
        }
      }
      continue;
    }
  }
}

export async function parseDwgWithLibreDwg(file: File, fallbackThumbnailUrl: string | null): Promise<CadDocument> {
  const t0 = performance.now();
  const MAX_DWG_BYTES = 80 * 1024 * 1024;
  if (file.size > MAX_DWG_BYTES) {
    throw new Error('该 DWG 文件超过 80 MB，建议先用 AutoCAD 清理 (PURGE) 后再预览');
  }
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  const versionLabel = getDwgVersionLabel(bytes);

  const libredwg = await getLibreDwgInstance();
  const dwgPtr = libredwg.dwg_read_data(buf, Dwg_File_Type.DWG);
  if (!dwgPtr) {
    throw new Error(`LibreDWG 无法解码此版本图纸 (${versionLabel})`);
  }

  let db: DwgDatabase;
  try {
    db = libredwg.convert(dwgPtr);
  } finally {
    libredwg.dwg_free(dwgPtr);
  }

  // Thumbnail from DwgDatabase if available
  let thumbnailUrl = fallbackThumbnailUrl;
  if (!thumbnailUrl && db.thumbnailImage && db.thumbnailImage.length > 32) {
    const thumbBytes = new Uint8Array(db.thumbnailImage.length);
    thumbBytes.set(db.thumbnailImage);
    const isPng = thumbBytes[0] === 0x89 && thumbBytes[1] === 0x50;
    thumbnailUrl = URL.createObjectURL(new Blob([thumbBytes], { type: isPng ? 'image/png' : 'image/bmp' }));
  }

  // Build layer table
  const layerColorMap = new Map<string, { hex: string; isAci7: boolean }>();
  const layerMetaMap = new Map<string, CadLayerInfo>();
  const layerEntityCounter = new Map<string, number>();

  for (const entry of db.tables?.LAYER?.entries || []) {
    const name = entry.name || '0';
    const col = aciToHex(entry.colorIndex, entry.color);
    layerColorMap.set(name, col);
    layerMetaMap.set(name, {
      name,
      handle: String(entry.handle || ''),
      colorHex: col.hex,
      defaultVisible: !entry.off && !entry.frozen,
      entityCount: 0,
    });
  }
  if (!layerMetaMap.has('0')) {
    layerColorMap.set('0', { hex: '#e2e8f0', isAci7: true });
    layerMetaMap.set('0', { name: '0', handle: '', colorHex: '#e2e8f0', defaultVisible: true, entityCount: 0 });
  }

  // Index all BLOCK_RECORDs by name AND by handle/layout handle
  const blockMap = new Map<string, { entities: DwgEntity[]; basePoint?: { x?: number; y?: number } }>();
  const blockByHandle = new Map<string, any>();
  const blockByLayoutHandle = new Map<string, any>();

  for (const br of db.tables?.BLOCK_RECORD?.entries || []) {
    const upperName = String(br.name || '').toUpperCase();
    blockMap.set(upperName, { entities: br.entities || [], basePoint: br.basePoint });
    if (br.handle) blockByHandle.set(String(br.handle), br);
    if (br.layout) blockByLayoutHandle.set(String(br.layout), br);
  }

  // 1. Build Model Space sheet
  const modelBuilder = new SheetGeometryBuilder();
  const modelEntities =
    db.entities && db.entities.length > 0
      ? db.entities
      : blockMap.get('*MODEL_SPACE')?.entities || [];

  convertEntitiesToBuilder(
    modelEntities,
    modelBuilder,
    blockMap,
    layerColorMap,
    layerEntityCounter,
    IDENTITY_MAT,
    null,
    null,
    0,
    true
  );

  const modelBounds = modelBuilder.computeRobustBounds();
  const modelBuckets = modelBuilder.finalizeBuckets();
  const modelRegions = detectModelSpaceRegions(modelBuilder, modelBounds);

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
      texts: modelBuilder.texts,
      viewports: [],
      regions: modelRegions,
    },
  ];

  // 2. Build PaperSpace Layout tabs (拆墙 / 砌墙 / 平面 / 天花 / 灯具 / 地面 / 立面索引 / 立面图...)
  const rawLayouts = (db.objects?.LAYOUT || [])
    .filter((l) => l && l.layoutName && l.layoutName.toLowerCase() !== 'model')
    .slice()
    .sort((a, b) => (a.tabOrder ?? 999) - (b.tabOrder ?? 999));

  const usedBlockHandles = new Set<string>();
  for (let i = 0; i < rawLayouts.length; i++) {
    const lo = rawLayouts[i];
    const br =
      (lo.paperSpaceTableId ? blockByHandle.get(String(lo.paperSpaceTableId)) : null) ||
      (lo.handle ? blockByLayoutHandle.get(String(lo.handle)) : null);
    if (!br) continue;
    usedBlockHandles.add(String(br.handle || ''));

    const psEntities: DwgEntity[] = br.entities || [];
    const psBuilder = new SheetGeometryBuilder();
    const viewports: CadViewportClip[] = [];

    convertEntitiesToBuilder(
      psEntities,
      psBuilder,
      blockMap,
      layerColorMap,
      layerEntityCounter,
      IDENTITY_MAT,
      null,
      null,
      0,
      false,
      viewports
    );

    if (psBuilder.segmentCount === 0 && viewports.length === 0 && psBuilder.texts.length === 0) {
      continue;
    }

    // Compute PaperSpace bounds including viewport rectangles
    let bounds = psBuilder.computeRobustBounds();
    if (viewports.length > 0) {
      let minX = psBuilder.segmentCount > 0 ? bounds.minX : Infinity;
      let minY = psBuilder.segmentCount > 0 ? bounds.minY : Infinity;
      let maxX = psBuilder.segmentCount > 0 ? bounds.maxX : -Infinity;
      let maxY = psBuilder.segmentCount > 0 ? bounds.maxY : -Infinity;
      for (const vp of viewports) {
        minX = Math.min(minX, vp.paperCenterX - vp.width / 2);
        maxX = Math.max(maxX, vp.paperCenterX + vp.width / 2);
        minY = Math.min(minY, vp.paperCenterY - vp.height / 2);
        maxY = Math.max(maxY, vp.paperCenterY + vp.height / 2);
      }
      if (Number.isFinite(minX)) bounds = { minX, minY, maxX, maxY };
    }

    layouts.push({
      id: `layout_${i}`,
      name: lo.layoutName,
      isModel: false,
      tabOrder: lo.tabOrder ?? i + 1,
      entityCount: psBuilder.entityCount,
      segmentCount: psBuilder.segmentCount,
      bounds,
      buckets: psBuilder.finalizeBuckets(),
      texts: psBuilder.texts,
      viewports,
      regions: [],
    });
  }

  // Also include any unnamed *Paper_Space block if LAYOUT objects were missing
  if (layouts.length === 1) {
    for (const br of db.tables?.BLOCK_RECORD?.entries || []) {
      const nm = String(br.name || '');
      if (/^\*paper_space/i.test(nm) && !usedBlockHandles.has(String(br.handle || '')) && br.entities?.length) {
        const psBuilder = new SheetGeometryBuilder();
        const viewports: CadViewportClip[] = [];
        convertEntitiesToBuilder(
          br.entities,
          psBuilder,
          blockMap,
          layerColorMap,
          layerEntityCounter,
          IDENTITY_MAT,
          null,
          null,
          0,
          false,
          viewports
        );
        if (psBuilder.segmentCount > 0 || viewports.length > 0) {
          layouts.push({
            id: `ps_${layouts.length}`,
            name: `布局 ${layouts.length}`,
            isModel: false,
            tabOrder: layouts.length,
            entityCount: psBuilder.entityCount,
            segmentCount: psBuilder.segmentCount,
            bounds: psBuilder.computeRobustBounds(),
            buckets: psBuilder.finalizeBuckets(),
            texts: psBuilder.texts,
            viewports,
            regions: [],
          });
        }
      }
    }
  }

  // Finalize layer list sorted by entity count descending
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

  const totalEntities = layouts.reduce((acc, s) => acc + s.entityCount, 0);
  const totalSegments = layouts.reduce((acc, s) => acc + s.segmentCount, 0);
  const truncated = modelBuilder.truncated;

  return {
    format: 'DWG',
    versionLabel,
    fileSize: file.size,
    thumbnailUrl,
    layers,
    layouts,
    totalEntities,
    totalSegments,
    truncated,
    parseMs: Math.round(performance.now() - t0),
  };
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
      let x1 = 0, y1 = 0, x2 = 0, y2 = 0, r = 0, sa = 0, ea = 360, flag = 0, th = 10, rot = 0;
      let textStr = '';
      const polyPts: Array<{ x: number; y: number; bulge?: number }> = [];
      let curPt: { x: number; y: number; bulge?: number } | null = null;

      while (i + 1 < lines.length) {
        const c = lines[i].trim();
        const v = lines[i + 1].trim();
        if (c === '0') break;
        i += 2;
        if (c === '8') layer = v || '0';
        else if (c === '62') aci = parseInt(v, 10) || 7;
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
      }

      const col = aciToHex(aci);
      builder.entityCount += 1;
      layerSet.set(layer, (layerSet.get(layer) || 0) + 1);

      if (etype === 'LINE') {
        builder.addSegment(x1, y1, x2, y2, layer, col.hex, col.isAci7);
      } else if (etype === 'LWPOLYLINE' && polyPts.length >= 2) {
        builder.addPolylineWithBulge(polyPts, Boolean(flag & 1), IDENTITY_MAT, layer, col.hex, col.isAci7, true);
      } else if (etype === 'CIRCLE' && r > 0) {
        builder.addArc(x1, y1, r, 0, Math.PI * 2, IDENTITY_MAT, layer, col.hex, col.isAci7, true);
      } else if (etype === 'ARC' && r > 0) {
        builder.addArc(x1, y1, r, (sa * Math.PI) / 180, (ea * Math.PI) / 180, IDENTITY_MAT, layer, col.hex, col.isAci7, false);
      } else if ((etype === 'TEXT' || etype === 'MTEXT') && textStr) {
        const cleaned = cleanCadText(textStr);
        if (cleaned) {
          builder.addText({ x: x1, y: y1, height: Math.max(1, th), rotation: rot, text: cleaned, layer, colorHex: col.hex, isAci7: col.isAci7 });
        }
      }
    }
  }

  const bounds = builder.computeRobustBounds();
  const buckets = builder.finalizeBuckets();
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
// 60FPS SPATIAL-CULLED INTERACTIVE CAD VIEWER (with Layout Viewports & Measure)
// ============================================================================
export function initInteractiveCadViewer(
  canvas: HTMLCanvasElement,
  wrap: HTMLElement,
  doc: CadDocument,
  options?: {
    initialLayoutIdx?: number;
    lightBg?: boolean;
    onMeasureChange?: (label: string) => void;
  }
): CadViewerController {
  let layoutIdx = Math.max(0, Math.min(doc.layouts.length - 1, options?.initialLayoutIdx || 0));
  let lightBg = Boolean(options?.lightBg);
  let measureMode = false;
  let measurePts: Array<{ x: number; y: number }> = [];
  let measureHoverPt: { x: number; y: number } | null = null;

  const hiddenLayers = new Set<string>();
  const layerHandleByName = new Map<string, string>();
  for (const l of doc.layers) {
    layerHandleByName.set(l.name, l.handle);
    if (!l.defaultVisible) hiddenLayers.add(l.name);
  }
  let isolatedLayer: string | null = null;

  // Camera state: world point at canvas center + pixels per CAD unit
  let centerX = 0;
  let centerY = 0;
  let scale = 1;
  let destroyed = false;
  let rafId = 0;
  let isInteracting = false;
  let settleTimer = 0;

  const currentLayout = () => doc.layouts[layoutIdx] || doc.layouts[0];
  const modelLayout = () => doc.layouts[0];

  const isLayerVisible = (layerName: string, frozenHandles?: Set<string>): boolean => {
    if (isolatedLayer !== null) return layerName === isolatedLayer;
    if (hiddenLayers.has(layerName)) return false;
    if (frozenHandles && frozenHandles.size > 0) {
      const h = layerHandleByName.get(layerName);
      if (h && frozenHandles.has(h)) return false;
    }
    return true;
  };

  const fitBounds = (bounds: CadBounds) => {
    const rect = wrap.getBoundingClientRect();
    const w = Math.max(200, rect.width || 600);
    const h = Math.max(180, rect.height || 400);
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

  const drawBuckets = (
    ctx: CanvasRenderingContext2D,
    buckets: CadRenderBucket[],
    toSX: (wx: number) => number,
    toSY: (wy: number) => number,
    viewMinX: number,
    viewMinY: number,
    viewMaxX: number,
    viewMaxY: number,
    effScale: number,
    frozenHandles?: Set<string>
  ) => {
    const minWorldLen = isInteracting ? 0.75 / Math.max(effScale, 1e-9) : 0.2 / Math.max(effScale, 1e-9);
    ctx.lineWidth = isInteracting ? 0.95 : 1.05;

    for (let bi = 0; bi < buckets.length; bi++) {
      const b = buckets[bi];
      if (!isLayerVisible(b.layer, frozenHandles)) continue;

      ctx.strokeStyle = b.isAci7 ? (lightBg ? '#1e293b' : '#e2e8f0') : b.colorHex;
      const segs = b.segments;
      const cb = b.chunkBounds;
      const numChunks = cb.length / 4;

      ctx.beginPath();
      let drawnInPath = 0;

      for (let c = 0; c < numChunks; c++) {
        const cMinX = cb[c * 4];
        const cMinY = cb[c * 4 + 1];
        const cMaxX = cb[c * 4 + 2];
        const cMaxY = cb[c * 4 + 3];
        // O(1) Frustum Culling per 256-segment chunk!
        if (cMaxX < viewMinX || cMinX > viewMaxX || cMaxY < viewMinY || cMinY > viewMaxY) {
          continue;
        }
        const start = c * CHUNK_SEGMENTS * 4;
        const end = Math.min(segs.length, (c + 1) * CHUNK_SEGMENTS * 4);
        for (let i = start; i < end; i += 4) {
          const x1 = segs[i], y1 = segs[i + 1], x2 = segs[i + 2], y2 = segs[i + 3];
          if (Math.abs(x2 - x1) < minWorldLen && Math.abs(y2 - y1) < minWorldLen) continue;
          ctx.moveTo(toSX(x1), toSY(y1));
          ctx.lineTo(toSX(x2), toSY(y2));
          drawnInPath += 1;
          if (drawnInPath >= 4096) {
            ctx.stroke();
            ctx.beginPath();
            drawnInPath = 0;
          }
        }
      }
      if (drawnInPath > 0) ctx.stroke();
    }
  };

  const drawTexts = (
    ctx: CanvasRenderingContext2D,
    texts: CadTextItem[],
    toSX: (wx: number) => number,
    toSY: (wy: number) => number,
    viewMinX: number,
    viewMinY: number,
    viewMaxX: number,
    viewMaxY: number,
    effScale: number,
    frozenHandles?: Set<string>
  ) => {
    if (isInteracting || !texts.length) return;
    let drawn = 0;
    const MAX_LABELS_PER_FRAME = 650;
    ctx.textBaseline = 'bottom';
    for (let i = 0; i < texts.length && drawn < MAX_LABELS_PER_FRAME; i++) {
      const t = texts[i];
      if (t.x < viewMinX || t.x > viewMaxX || t.y < viewMinY || t.y > viewMaxY) continue;
      if (!isLayerVisible(t.layer, frozenHandles)) continue;
      const pxH = t.height * effScale;
      if (pxH < 5.5 || pxH > 140) continue;
      const sx = toSX(t.x);
      const sy = toSY(t.y);
      ctx.fillStyle = t.isAci7 ? (lightBg ? '#0f172a' : '#f1f5f9') : t.colorHex;
      ctx.font = `${Math.round(Math.min(28, Math.max(8, pxH)))}px "PingFang SC","Microsoft YaHei",sans-serif`;
      if (Math.abs(t.rotation) > 0.02) {
        ctx.save();
        ctx.translate(sx, sy);
        ctx.rotate(-t.rotation);
        ctx.fillText(t.text, 0, 0);
        ctx.restore();
      } else {
        ctx.fillText(t.text, sx, sy);
      }
      drawn += 1;
    }
  };

  const draw = () => {
    rafId = 0;
    if (destroyed) return;
    const rect = wrap.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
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

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = lightBg ? '#f8fafc' : '#131822';
    ctx.fillRect(0, 0, w, h);

    const toSX = (wx: number) => w / 2 + (wx - centerX) * scale;
    const toSY = (wy: number) => h / 2 - (wy - centerY) * scale;
    const viewMinX = centerX - w / (2 * scale);
    const viewMaxX = centerX + w / (2 * scale);
    const viewMinY = centerY - h / (2 * scale);
    const viewMaxY = centerY + h / (2 * scale);

    const sheet = currentLayout();

    // 1. For PaperSpace Layouts: render every VIEWPORT clipped projection from Model Space!
    if (!sheet.isModel && sheet.viewports.length > 0) {
      const ms = modelLayout();
      for (const vp of sheet.viewports) {
        const vx1 = toSX(vp.paperCenterX - vp.width / 2);
        const vy1 = toSY(vp.paperCenterY + vp.height / 2);
        const vw = vp.width * scale;
        const vh = vp.height * scale;
        if (vx1 + vw < 0 || vx1 > w || vy1 + vh < 0 || vy1 > h) continue;

        ctx.save();
        ctx.beginPath();
        ctx.rect(vx1, vy1, vw, vh);
        ctx.clip();

        const msScale = scale * vp.scale;
        const vpCenterSX = toSX(vp.paperCenterX);
        const vpCenterSY = toSY(vp.paperCenterY);
        const msToSX = (mx: number) => vpCenterSX + (mx - vp.modelCenterX) * msScale;
        const msToSY = (my: number) => vpCenterSY - (my - vp.modelCenterY) * msScale;

        const halfW = (vp.width / 2) / Math.max(vp.scale, 1e-9);
        const halfH = (vp.height / 2) / Math.max(vp.scale, 1e-9);
        const msMinX = vp.modelCenterX - halfW;
        const msMaxX = vp.modelCenterX + halfW;
        const msMinY = vp.modelCenterY - halfH;
        const msMaxY = vp.modelCenterY + halfH;

        drawBuckets(ctx, ms.buckets, msToSX, msToSY, msMinX, msMinY, msMaxX, msMaxY, msScale, vp.frozenLayerHandles);
        drawTexts(ctx, ms.texts, msToSX, msToSY, msMinX, msMinY, msMaxX, msMaxY, msScale, vp.frozenLayerHandles);
        ctx.restore();

        // Subtle viewport frame outline
        ctx.strokeStyle = lightBg ? 'rgba(59,130,246,0.28)' : 'rgba(96,165,250,0.25)';
        ctx.lineWidth = 0.8;
        ctx.strokeRect(vx1, vy1, vw, vh);
      }
    }

    // 2. Render current sheet's own geometry & texts (Model Space entities OR PaperSpace titleblocks/annotations)
    drawBuckets(ctx, sheet.buckets, toSX, toSY, viewMinX, viewMinY, viewMaxX, viewMaxY, scale);
    drawTexts(ctx, sheet.texts, toSX, toSY, viewMinX, viewMinY, viewMaxX, viewMaxY, scale);

    // 3. Draw measurement overlay if active
    if (measureMode && measurePts.length > 0) {
      const p1 = measurePts[0];
      const p2 = measurePts[1] || measureHoverPt;
      const sx1 = toSX(p1.x), sy1 = toSY(p1.y);
      ctx.fillStyle = '#f59e0b';
      ctx.beginPath();
      ctx.arc(sx1, sy1, 4, 0, Math.PI * 2);
      ctx.fill();
      if (p2) {
        const sx2 = toSX(p2.x), sy2 = toSY(p2.y);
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

        const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
        const label = dist >= 1000 ? `${dist.toFixed(1)} (${(dist / 1000).toFixed(2)}m)` : `${dist.toFixed(1)}`;
        const mx = (sx1 + sx2) / 2;
        const my = (sy1 + sy2) / 2 - 10;
        ctx.font = '600 11.5px ui-monospace, SFMono-Regular, Menlo, monospace';
        const tw = ctx.measureText(label).width + 12;
        ctx.fillStyle = 'rgba(15, 23, 42, 0.88)';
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

  // Pointer Pan + Cursor-Centered Zoom + Measure Click
  let dragging = false;
  let moved = false;
  let sx = 0, sy = 0, startCX = 0, startCY = 0;

  const onPointerDown = (e: PointerEvent) => {
    if (e.button === 2) return;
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
    if (measureMode && measurePts.length === 1 && !dragging) {
      measureHoverPt = screenToWorld(e.clientX - rect.left, e.clientY - rect.top, rect.width, rect.height);
      scheduleDraw(false);
      return;
    }
    if (!dragging) return;
    const dx = e.clientX - sx;
    const dy = e.clientY - sy;
    if (Math.hypot(dx, dy) > 3) moved = true;
    if (measureMode && !moved) return;
    centerX = startCX - dx / scale;
    centerY = startCY + dy / scale;
    scheduleDraw(true);
  };

  const onPointerUp = (e: PointerEvent) => {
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
        const d = Math.hypot(measurePts[1].x - measurePts[0].x, measurePts[1].y - measurePts[0].y);
        options.onMeasureChange(`测距：${d.toFixed(1)}（${(d / 1000).toFixed(2)} m）`);
      } else if (options?.onMeasureChange) {
        options.onMeasureChange('测距：请点击终点');
      }
      scheduleDraw(false);
    }
  };

  const onWheel = (e: WheelEvent) => {
    e.preventDefault();
    const rect = wrap.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const before = screenToWorld(mx, my, rect.width, rect.height);
    const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
    scale = Math.max(1e-7, Math.min(1e5, scale * factor));
    // Keep cursor anchored to the same CAD coordinate!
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
    resizeObs = new ResizeObserver(() => scheduleDraw(false));
    resizeObs.observe(wrap);
  }

  return {
    setLayout(idx: number) {
      layoutIdx = Math.max(0, Math.min(doc.layouts.length - 1, idx));
      measurePts = [];
      fitBounds(currentLayout().bounds);
      scheduleDraw(false);
    },
    zoomToBounds(bounds: CadBounds) {
      fitBounds(bounds);
      scheduleDraw(false);
    },
    fitView() {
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
      measurePts = [];
      measureHoverPt = null;
      wrap.style.cursor = enabled ? 'crosshair' : 'grab';
      scheduleDraw(false);
    },
    getState() {
      return { layoutIdx, lightBg, measureMode, hiddenLayers, isolatedLayer };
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

  ctx.lineWidth = 0.85;
  const maxSegs = 22000;
  const step = Math.max(1, Math.ceil(sheet.segmentCount / maxSegs));

  for (const bucket of sheet.buckets) {
    ctx.strokeStyle = bucket.isAci7 ? '#cbd5e1' : bucket.colorHex;
    const segs = bucket.segments;
    ctx.beginPath();
    for (let i = 0; i < segs.length; i += 4 * step) {
      ctx.moveTo(toSX(segs[i]), toSY(segs[i + 1]));
      ctx.lineTo(toSX(segs[i + 2]), toSY(segs[i + 3]));
    }
    ctx.stroke();
  }
}
