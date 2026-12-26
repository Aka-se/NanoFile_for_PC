import JSZip from 'jszip';
import * as XLSX from 'xlsx';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import { computeSmoothNormals, initWebGLMeshViewer, renderMiniMeshSnapshot } from './meshViewer';
import {
  initInteractiveCadViewer,
  parseDwgWithLibreDwg,
  parseDxfToCadDocument,
  renderMiniCadSnapshot,
  type CadDocument,
} from './cadEngine';
import { initThreeModelViewer } from './threeViewer';
import { initInteractivePdfViewer } from './pdfReviewEngine';
import { parseImageExif } from './exifParser';
import { buildSampleReferenceSeeds } from './sampleFiles';
import {
  createAnyArchive,
  extractAnyArchive,
  extractSingleAnyArchiveEntry,
  inspectAnyArchive,
  type ArchiveCreateFormat,
} from './archiveEngine';
import {
  buildFileCacheKey,
  clearPersistentCache,
  getCachedParsedPayload,
  getCachedThumbnail,
  putCachedParsedPayload,
  putCachedThumbnail,
} from './cacheEngine';
import type { WorkerParseRequest, WorkerParseResponse } from './parseWorker';

// ============================================================================
// OFF-MAIN-THREAD PARSE WORKER CLIENT (WITH AUTOMATIC MAIN-THREAD FALLBACK)
// ============================================================================
export type ParseProgressCallback = (pct: number, label: string) => void;

let parseWorkerInstance: Worker | null = null;
let parseWorkerBroken = false;
let nextWorkerReqId = 1;
const pendingWorkerJobs = new Map<
  number,
  {
    resolve: (data: unknown) => void;
    reject: (err: Error) => void;
    onProgress?: ParseProgressCallback;
  }
>();

function getParseWorker(): Worker | null {
  if (parseWorkerBroken || typeof Worker === 'undefined') return null;
  if (!parseWorkerInstance) {
    try {
      const worker = new Worker(new URL('./parseWorker.ts', import.meta.url), { type: 'module' });
      worker.onmessage = (ev: MessageEvent<WorkerParseResponse>) => {
        const msg = ev.data;
        if (!msg || typeof msg.id !== 'number') return;
        const job = pendingWorkerJobs.get(msg.id);
        if (!job) return;
        if (msg.type === 'progress') {
          job.onProgress?.(msg.pct, msg.label);
        } else if (msg.type === 'result') {
          pendingWorkerJobs.delete(msg.id);
          job.resolve(msg.data);
        } else if (msg.type === 'error') {
          pendingWorkerJobs.delete(msg.id);
          job.reject(new Error(msg.message || '后台解析失败'));
        }
      };
      worker.onerror = () => {
        try {
          worker.terminate();
        } catch {
          // ignore
        }
        parseWorkerInstance = null;
        pendingWorkerJobs.forEach((job) => job.reject(new Error('WORKER_CRASHED')));
        pendingWorkerJobs.clear();
      };
      parseWorkerInstance = worker;
    } catch {
      parseWorkerBroken = true;
      return null;
    }
  }
  return parseWorkerInstance;
}

async function runParseWorkerTask<T>(
  reqWithoutId:
    | { kind: 'dwg'; file: File }
    | { kind: 'dxf'; file: File }
    | { kind: 'xlsx'; file: File }
    | { kind: 'csv'; file: File; delimiter: string }
    | { kind: 'json'; file: File },
  onProgress?: ParseProgressCallback
): Promise<T | null> {
  const worker = getParseWorker();
  if (!worker) return null;
  const id = nextWorkerReqId++;
  return new Promise<T | null>((resolve, reject) => {
    pendingWorkerJobs.set(id, {
      resolve: (data) => resolve(data as T),
      reject: (err) => {
        if (err.message === 'WORKER_UNAVAILABLE') resolve(null);
        else reject(err);
      },
      onProgress,
    });
    try {
      worker.postMessage({ ...reqWithoutId, id } as WorkerParseRequest);
    } catch {
      pendingWorkerJobs.delete(id);
      resolve(null);
    }
  });
}

export type LocalPreviewKind =
  | 'image'
  | 'pdf'
  | 'text'
  | 'markdown'
  | 'html'
  | 'latex'
  | 'mhwtex'
  | 'json'
  | 'csv'
  | 'docx'
  | 'pptx'
  | 'xlsx'
  | 'cad'
  | 'dwg'
  | 'dxf'
  | 'skp'
  | 'mesh3d'
  | 'three3d'
  | 'psd'
  | 'epub'
  | 'zip'
  | 'video'
  | 'audio'
  | 'unsupported';

export interface FileClassification {
  ext: string;
  previewKind: LocalPreviewKind;
  category: 'render' | 'pdf' | 'material';
  typeLabel: string;
  isGif: boolean;
}

export interface ParsedPptxRun {
  text: string;
  fontSizePt?: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  color?: string;
}

export interface ParsedPptxParagraph {
  align?: 'left' | 'center' | 'right' | 'justify';
  bullet?: string;
  level?: number;
  runs: ParsedPptxRun[];
}

export interface ParsedPptxElement {
  kind: 'text' | 'image' | 'shape' | 'table' | 'line';
  x: number;
  y: number;
  w: number;
  h: number;
  rotation?: number;
  flipH?: boolean;
  flipV?: boolean;
  bg?: string;
  borderColor?: string;
  borderWidthPt?: number;
  borderRadius?: string;
  lineColor?: string;
  lineWidthPt?: number;
  lineDash?: string;
  vAlign?: 'top' | 'middle' | 'bottom';
  opacity?: number;
  src?: string;
  crop?: { l: number; t: number; r: number; b: number };
  padL?: number;
  padT?: number;
  padR?: number;
  padB?: number;
  noWrap?: boolean;
  fromMaster?: boolean;
  paragraphs?: ParsedPptxParagraph[];
  tableRows?: Array<Array<{ text: string; bg?: string; color?: string; bold?: boolean; colSpan?: number }>>;
}

export interface ParsedPptxSlide {
  index: number;
  title: string;
  paragraphs: string[];
  images: string[];
  widthPt?: number;
  heightPt?: number;
  bgColor?: string;
  bgGradient?: string;
  bgImage?: string;
  elements?: ParsedPptxElement[];
  notes?: string;
  isLegacyExtracted?: boolean;
}

export type DocxBlock =
  | { type: 'heading'; level: number; text: string }
  | { type: 'paragraph'; text: string }
  | { type: 'image'; src: string }
  | { type: 'table'; rows: string[][] };

export interface ParsedSheet {
  name: string;
  rows: string[][];
  totalRows: number;
  truncated: boolean;
}

export interface DxfEntity {
  type: 'LINE' | 'POLYLINE' | 'CIRCLE' | 'ARC';
  layer: string;
  color: string;
  points?: [number, number][];
  cx?: number;
  cy?: number;
  r?: number;
  startAngle?: number;
  endAngle?: number;
}

export interface ParsedDxfData {
  entities: DxfEntity[];
  layers: string[];
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
  totalEntities: number;
}

export interface Mesh3DPart {
  materialId: number;
  materialName: string;
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array | null;
  indices: Uint32Array;
  colorTextureRef?: string | null;
  textureStatus?: string;
  textureUrl?: string | null;
}

export interface ParsedMesh3D {
  format: 'OBJ' | 'STL' | 'MOD3';
  vertices: number[]; // flat [x,y,z, ...] (fallback / 2D canvas summary)
  faces: number[]; // flat triangle indices [a,b,c, ...]
  vertexCount: number;
  faceCount: number;
  bounds: { sizeX: number; sizeY: number; sizeZ: number };
  meshCount?: number;
  materialNames?: string[];
  parts?: Mesh3DPart[];
  mrl3Status?: string;
  matchedTextureCount?: number;
}

export interface MhwTexInfo {
  isMhwTex: true;
  previewUrl: string | null;
  width: number;
  height: number;
  decodedWidth: number;
  decodedHeight: number;
  mipCount: number;
  selectedMip: number;
  kindCode: number;
  formatLabel: string;
  decodeEngine: 'WebGL2 GPU' | 'CPU' | 'HeaderOnly';
  warning?: string;
}

export interface ParsedZipEntry {
  path: string;
  name: string;
  isDir: boolean;
  size: number;
  compressedSize: number;
  encrypted: boolean;
  lastMod: number;
}

export interface ParsedEpubChapter {
  title: string;
  paragraphs: string[];
}

export interface ParsedLocalContent {
  kind: LocalPreviewKind;
  text?: string;
  renderedHtml?: string;
  latexMeta?: { title?: string; author?: string; date?: string; mathCount: number; sectionCount: number };
  truncated?: boolean;
  lineCount?: number;
  charCount?: number;
  rows?: string[][];
  totalRows?: number;
  slides?: ParsedPptxSlide[];
  docxBlocks?: DocxBlock[];
  wordCount?: number;
  sheets?: ParsedSheet[];
  // CAD / 3D / Design binary metadata
  cadDoc?: CadDocument;
  dwgInfo?: {
    versionCode: string;
    versionLabel: string;
    previewUrl: string | null;
    extractedStrings: string[];
    fileSize: number;
  };
  dxfData?: ParsedDxfData;
  skpInfo?: {
    versionLabel: string;
    previewUrl: string | null;
    embeddedImages: string[];
    extractedNames: string[];
    fileSize: number;
  };
  mesh3d?: ParsedMesh3D;
  three3d?: {
    format: string;
    fileName: string;
    fileSize: number;
  };
  mhwTexInfo?: MhwTexInfo;
  psdInfo?: {
    width: number;
    height: number;
    channels: number;
    depth: number;
    colorMode: string;
    previewUrl: string | null;
  };
  epubInfo?: {
    title: string;
    author: string;
    chapters: ParsedEpubChapter[];
  };
  zipInfo?: {
    format?: string;
    entries: ParsedZipEntry[];
    totalFiles: number;
    totalDirs: number;
    totalSize: number;
    hasEncrypted: boolean;
  };
  htmlMeta?: {
    title: string;
    description: string;
    scriptCount: number;
    styleCount: number;
    imageCount: number;
    hasExternalRefs: boolean;
  };
  blobUrl?: string;
  error?: string;
  hint?: string;
}

const IMAGE_EXTS = new Set(['PNG', 'JPG', 'JPEG', 'GIF', 'WEBP', 'SVG', 'BMP', 'ICO', 'AVIF', 'JFIF']);
const MARKDOWN_EXTS = new Set(['MD', 'MARKDOWN']);
const HTML_EXTS = new Set(['HTML', 'HTM', 'XHTML']);
const LATEX_EXTS = new Set(['TEX', 'LATEX', 'STY', 'CLS', 'BIB']);
const CSV_EXTS = new Set(['CSV', 'TSV']);
const JSON_EXTS = new Set(['JSON', 'GEOJSON']);
const TEXT_EXTS = new Set([
  'TXT', 'LOG', 'XML', 'CSS', 'SCSS', 'LESS',
  'JS', 'JSX', 'MJS', 'CJS', 'TS', 'TSX', 'PY', 'JAVA', 'KT',
  'C', 'CPP', 'CC', 'H', 'HPP', 'CS', 'GO', 'RS', 'SWIFT', 'PHP', 'RB',
  'SQL', 'SH', 'BASH', 'PS1', 'BAT', 'YAML', 'YML', 'TOML', 'INI',
  'CONF', 'CFG', 'ENV', 'VUE', 'SVELTE', 'RTF', 'SRT', 'VTT', 'DIFF', 'PATCH',
]);
const VIDEO_EXTS = new Set(['MP4', 'WEBM', 'MOV', 'M4V', 'OGV']);
const AUDIO_EXTS = new Set(['MP3', 'WAV', 'OGG', 'M4A', 'AAC', 'FLAC']);
const ZIP_EXTS = new Set(['ZIP', 'CBZ', 'JAR', 'APK', '7Z', 'RAR', 'TAR', 'TGZ', 'GZ', 'XZ', 'BZ2', 'CAB', 'ISO']);

export function classifyLocalFile(fileName: string): FileClassification {
  const lowerName = String(fileName || '').toLowerCase();
  const parts = fileName.split('.');
  const ext = lowerName.endsWith('.tar.gz')
    ? 'TAR.GZ'
    : lowerName.endsWith('.tar.xz')
      ? 'TAR.XZ'
      : lowerName.endsWith('.tar.bz2')
        ? 'TAR.BZ2'
        : parts.length > 1
          ? (parts.pop() || 'FILE').toUpperCase()
          : 'FILE';

  if (IMAGE_EXTS.has(ext)) {
    const isGif = ext === 'GIF';
    return {
      ext,
      previewKind: 'image',
      category: 'render',
      typeLabel: isGif ? '动图 · GIF' : `图片 · ${ext}`,
      isGif,
    };
  }
  if (ext === 'PDF') {
    return { ext, previewKind: 'pdf', category: 'pdf', typeLabel: 'PDF 文档', isGif: false };
  }
  if (ext === 'AI') {
    return { ext, previewKind: 'pdf', category: 'render', typeLabel: '矢量图 · AI', isGif: false };
  }
  if (ext === 'DWG') {
    return { ext, previewKind: 'dwg', category: 'pdf', typeLabel: 'CAD 图纸 · DWG', isGif: false };
  }
  if (ext === 'DXF') {
    return { ext, previewKind: 'dxf', category: 'pdf', typeLabel: 'CAD 矢量 · DXF', isGif: false };
  }
  if (ext === 'SKP' || ext === 'SU') {
    return { ext, previewKind: 'skp', category: 'render', typeLabel: `SketchUp 模型 · ${ext}`, isGif: false };
  }
  if (ext === 'MOD3') {
    return {
      ext,
      previewKind: 'mesh3d',
      category: 'render',
      typeLabel: 'MHW 模型 · MOD3',
      isGif: false,
    };
  }
  if (['GLB', 'GLTF', 'FBX', 'DAE', 'OBJ', 'STL', 'PLY', '3DS'].includes(ext)) {
    return {
      ext,
      previewKind: 'three3d',
      category: 'render',
      typeLabel: `3D 模型 · ${ext}`,
      isGif: false,
    };
  }
  if (ext === 'PSD') {
    return { ext, previewKind: 'psd', category: 'render', typeLabel: 'Photoshop · PSD', isGif: false };
  }
  if (LATEX_EXTS.has(ext)) {
    return {
      ext,
      previewKind: 'latex',
      category: 'pdf',
      typeLabel: ext === 'TEX' ? 'TEX 文件（贴图 / LaTeX）' : `LaTeX 文档 · ${ext}`,
      isGif: false,
    };
  }
  if (ZIP_EXTS.has(ext) || ext === 'TAR.GZ' || ext === 'TAR.XZ' || ext === 'TAR.BZ2') {
    return { ext, previewKind: 'zip', category: 'material', typeLabel: `压缩归档 · ${ext}`, isGif: false };
  }
  if (ext === 'EPUB') {
    return { ext, previewKind: 'epub', category: 'pdf', typeLabel: '电子书 · EPUB', isGif: false };
  }
  if (ext === 'PPTX' || ext === 'PPSX' || ext === 'POTX') {
    return { ext, previewKind: 'pptx', category: 'pdf', typeLabel: `演示文稿 · ${ext}`, isGif: false };
  }
  if (ext === 'PPT' || ext === 'PPS') {
    return { ext, previewKind: 'pptx', category: 'pdf', typeLabel: `演示文稿 · ${ext}`, isGif: false };
  }
  if (ext === 'DOCX') {
    return { ext, previewKind: 'docx', category: 'pdf', typeLabel: 'Word 文档 · DOCX', isGif: false };
  }
  if (ext === 'XLSX' || ext === 'XLS' || ext === 'ODS') {
    return { ext, previewKind: 'xlsx', category: 'material', typeLabel: `表格 · ${ext}`, isGif: false };
  }
  if (HTML_EXTS.has(ext)) {
    return { ext, previewKind: 'html', category: 'pdf', typeLabel: `网页文档 · ${ext}`, isGif: false };
  }
  if (MARKDOWN_EXTS.has(ext)) {
    return { ext, previewKind: 'markdown', category: 'pdf', typeLabel: 'Markdown 文档', isGif: false };
  }
  if (CSV_EXTS.has(ext)) {
    return { ext, previewKind: 'csv', category: 'material', typeLabel: `数据表 · ${ext}`, isGif: false };
  }
  if (JSON_EXTS.has(ext)) {
    return { ext, previewKind: 'json', category: 'material', typeLabel: 'JSON 数据', isGif: false };
  }
  if (TEXT_EXTS.has(ext)) {
    return { ext, previewKind: 'text', category: 'material', typeLabel: ext === 'RTF' ? '富文本 · RTF' : `文本文档 · ${ext}`, isGif: false };
  }
  if (VIDEO_EXTS.has(ext)) {
    return { ext, previewKind: 'video', category: 'render', typeLabel: `视频 · ${ext}`, isGif: false };
  }
  if (AUDIO_EXTS.has(ext)) {
    return { ext, previewKind: 'audio', category: 'material', typeLabel: `音频 · ${ext}`, isGif: false };
  }
  if (ext === 'DOC') {
    return {
      ext,
      previewKind: 'unsupported',
      category: 'pdf',
      typeLabel: '旧版文档 · DOC',
      isGif: false,
    };
  }
  return {
    ext,
    previewKind: 'unsupported',
    category: 'material',
    typeLabel: `本地文件 · ${ext}`,
    isGif: false,
  };
}

function escapeHtmlSafe(str: string): string {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function parseDelimitedText(text: string, delimiter: string, maxRows = 260): { rows: string[][]; totalRows: number; truncated: boolean } {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let totalRows = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field);
      field = '';
      if (row.some((c) => c !== '')) {
        totalRows += 1;
        if (rows.length < maxRows) rows.push(row);
      }
      row = [];
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    if (row.some((c) => c !== '')) {
      totalRows += 1;
      if (rows.length < maxRows) rows.push(row);
    }
  }

  return { rows, totalRows, truncated: totalRows > maxRows };
}

function stripRtfToText(rtf: string): string {
  let out = rtf.replace(/\r\n|\r/g, '\n');
  // Remove header groups like fonttbl, colortbl, stylesheet, info
  out = out.replace(/\{\\\*?[a-z]+[^}]*\}/gi, ' ');
  out = out.replace(/\\par\b\s?/g, '\n');
  out = out.replace(/\\line\b\s?/g, '\n');
  out = out.replace(/\\tab\b\s?/g, '\t');
  // Decode \'xx hex bytes
  out = out.replace(/\\'([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  // Decode \uNNNN unicode escapes
  out = out.replace(/\\u(-?\d+)\??/g, (_, num) => {
    const code = Number(num);
    return String.fromCharCode(code < 0 ? code + 65536 : code);
  });
  // Strip remaining control words & braces
  out = out.replace(/\\[a-z]+-?\d*\s?/gi, '');
  out = out.replace(/[{}]/g, '');
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

// ============================================================================
// LATEX (.tex) NATIVE RENDERER (Structured Paper Layout + KaTeX Math)
// ============================================================================
function renderLatexToHtml(src: string): {
  html: string;
  meta: { title?: string; author?: string; date?: string; mathCount: number; sectionCount: number };
} {
  let mathCount = 0;
  let sectionCount = 0;

  // Strip unescaped line comments
  const noComments = src
    .split(/\r?\n/)
    .map((line) => line.replace(/(^|[^\\])%.*$/, '$1'))
    .join('\n');

  const extractCmd = (cmd: string): string | undefined => {
    const re = new RegExp(`\\\\${cmd}\\s*\\{([^{}]*(?:\\{[^{}]*\\}[^{}]*)*)\\}`);
    const m = noComments.match(re);
    return m ? m[1].replace(/\\\\/g, ' ').replace(/\s+/g, ' ').trim() : undefined;
  };

  const title = extractCmd('title');
  const author = extractCmd('author');
  const date = extractCmd('date');

  // Extract document body if \begin{document} exists
  const bodyMatch = noComments.match(/\\begin\{document\}([\s\S]*?)\\end\{document\}/);
  let body = bodyMatch ? bodyMatch[1] : noComments;

  // Remove \maketitle, \tableofcontents, \usepackage, etc.
  body = body.replace(/\\(maketitle|tableofcontents|newpage|clearpage|noindent|centering)\b/g, '');
  body = body.replace(/\\(documentclass|usepackage|geometry|hypersetup|bibliographystyle|bibliography|label|pagestyle)(\[[^\]]*\])?\{[^}]*\}/g, '');

  // Protect math blocks with unique tokens before escaping HTML
  const mathTokens: string[] = [];
  const stashMath = (expr: string, displayMode: boolean): string => {
    mathCount += 1;
    const idx = mathTokens.length;
    try {
      const rendered = katex.renderToString(expr.trim(), {
        displayMode,
        throwOnError: false,
        strict: false,
      });
      mathTokens.push(displayMode ? `<div class="tex-math-block">${rendered}</div>` : `<span class="tex-math-inline">${rendered}</span>`);
    } catch {
      mathTokens.push(`<code class="tex-math-fallback">${escapeHtmlSafe(expr.trim())}</code>`);
    }
    return `@@MATHTOKEN_${idx}@@`;
  };

  // Display math environments
  body = body.replace(/\\begin\{(equation\*?|align\*?|gather\*?|multline\*?|displaymath)\}([\s\S]*?)\\end\{\1\}/g, (_, env, inner) => {
    const expr = env.startsWith('align') ? `\\begin{aligned}${inner}\\end{aligned}` : inner;
    return '\n\n' + stashMath(expr, true) + '\n\n';
  });
  body = body.replace(/\$\$([\s\S]*?)\$\$/g, (_, inner) => '\n\n' + stashMath(inner, true) + '\n\n');
  body = body.replace(/\\\[([\s\S]*?)\\\]/g, (_, inner) => '\n\n' + stashMath(inner, true) + '\n\n');
  // Inline math $...$ and \(...\)
  body = body.replace(/\\\(([\s\S]*?)\\\)/g, (_, inner) => stashMath(inner, false));
  body = body.replace(/(^|[^\\$])\$([^\n$]+?)\$/g, (_, pre, inner) => `${pre}${stashMath(inner, false)}`);

  // Format inline LaTeX text styling safely
  const formatInline = (raw: string): string => {
    let s = escapeHtmlSafe(raw);
    s = s.replace(/\\textbf\{([^}]*)\}/g, '<strong>$1</strong>');
    s = s.replace(/\\textit\{([^}]*)\}/g, '<em>$1</em>');
    s = s.replace(/\\emph\{([^}]*)\}/g, '<em>$1</em>');
    s = s.replace(/\\underline\{([^}]*)\}/g, '<u>$1</u>');
    s = s.replace(/\\texttt\{([^}]*)\}/g, '<code>$1</code>');
    s = s.replace(/\\cite(?:\[[^\]]*\])?\{([^}]*)\}/g, '<span class="tex-cite">[$1]</span>');
    s = s.replace(/\\ref\{([^}]*)\}/g, '<span class="tex-cite">§$1</span>');
    s = s.replace(/\\href\{[^}]*\}\{([^}]*)\}/g, '<span class="tex-link">$1</span>');
    s = s.replace(/\\url\{([^}]*)\}/g, '<code>$1</code>');
    s = s.replace(/\\\\/g, '<br/>');
    s = s.replace(/\\([%&#_{}$])/g, '$1');
    s = s.replace(/~/g, ' ');
    // Restore math tokens
    s = s.replace(/@@MATHTOKEN_(\d+)@@/g, (_, i) => mathTokens[Number(i)] || '');
    return s;
  };

  const parts: string[] = [];

  if (title || author) {
    parts.push(`
      <header class="tex-header">
        ${title ? `<h1 class="tex-title">${formatInline(title)}</h1>` : ''}
        ${author ? `<div class="tex-author">${formatInline(author)}</div>` : ''}
        ${date && date !== '\\today' ? `<div class="tex-date">${formatInline(date)}</div>` : ''}
      </header>
    `);
  }

  // Extract abstract if present
  body = body.replace(/\\begin\{abstract\}([\s\S]*?)\\end\{abstract\}/g, (_, inner) => {
    parts.push(`<div class="tex-abstract"><div class="tex-abstract-label">摘要 / Abstract</div><p>${formatInline(inner.trim())}</p></div>`);
    return '';
  });

  // Process sections, lists, and paragraphs
  const blocks = body
    .replace(/\\(section|subsection|subsubsection)\*?\{([^}]*)\}/g, '\n\n__TEX_SEC_$1__:$2\n\n')
    .replace(/\\begin\{(itemize|enumerate)\}([\s\S]*?)\\end\{\1\}/g, (_, kind, inner) => {
      const items = inner
        .split(/\\item\b/)
        .map((s: string) => s.trim())
        .filter(Boolean);
      const tag = kind === 'enumerate' ? 'ol' : 'ul';
      return `\n\n__TEX_LIST__:${tag}:${JSON.stringify(items)}\n\n`;
    })
    .split(/\n{2,}/)
    .map((b) => b.trim())
    .filter(Boolean);

  for (const blk of blocks) {
    if (blk.startsWith('__TEX_SEC_section__:')) {
      sectionCount += 1;
      parts.push(`<h2 class="tex-h1">${sectionCount}. ${formatInline(blk.slice(20))}</h2>`);
    } else if (blk.startsWith('__TEX_SEC_subsection__:')) {
      parts.push(`<h3 class="tex-h2">${formatInline(blk.slice(23))}</h3>`);
    } else if (blk.startsWith('__TEX_SEC_subsubsection__:')) {
      parts.push(`<h4 class="tex-h3">${formatInline(blk.slice(26))}</h4>`);
    } else if (blk.startsWith('__TEX_LIST__:')) {
      const tag = blk.slice(13, 15) === 'ol' ? 'ol' : 'ul';
      try {
        const items: string[] = JSON.parse(blk.slice(16));
        parts.push(`<${tag} class="tex-list">${items.map((it) => `<li>${formatInline(it)}</li>`).join('')}</${tag}>`);
      } catch {
        parts.push(`<p>${formatInline(blk)}</p>`);
      }
    } else if (/^@@MATHTOKEN_\d+@@$/.test(blk)) {
      parts.push(formatInline(blk));
    } else {
      const cleaned = blk.replace(/\\begin\{[^}]+\}|\\end\{[^}]+\}/g, '').trim();
      if (cleaned) parts.push(`<p class="tex-p">${formatInline(cleaned)}</p>`);
    }
  }

  return {
    html: parts.join('\n') || `<p class="tex-p" style="color:var(--text-muted)">该 LaTeX 文件正文为空，可切换至源码视图查看宏定义。</p>`,
    meta: { title, author, date, mathCount, sectionCount },
  };
}

// ============================================================================
// BINARY EMBEDDED IMAGE EXTRACTORS (Used by .dwg, .skp, .psd)
// ============================================================================
function findSubarray(haystack: Uint8Array, needle: number[], start = 0, limit = haystack.length): number {
  const max = Math.min(limit, haystack.length) - needle.length;
  for (let i = start; i <= max; i++) {
    if (haystack[i] !== needle[0]) continue;
    let ok = true;
    for (let j = 1; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return i;
  }
  return -1;
}

function extractEmbeddedPngs(bytes: Uint8Array, maxCount = 6, maxScanBytes = 24 * 1024 * 1024): string[] {
  const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const IEND_SIG = [0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82];
  const urls: string[] = [];
  const limit = Math.min(bytes.length, maxScanBytes);
  let pos = 0;

  while (pos < limit && urls.length < maxCount) {
    const start = findSubarray(bytes, PNG_SIG, pos, limit);
    if (start < 0) break;
    const end = findSubarray(bytes, IEND_SIG, start + 8, Math.min(bytes.length, start + 8 * 1024 * 1024));
    if (end < 0) break;
    const slice = bytes.slice(start, end + 8);
    if (slice.length > 120) {
      const url = URL.createObjectURL(new Blob([slice], { type: 'image/png' }));
      urls.push(url);
    }
    pos = end + 8;
  }
  return urls;
}

function extractEmbeddedJpegs(bytes: Uint8Array, maxCount = 6, maxScanBytes = 24 * 1024 * 1024): string[] {
  const urls: string[] = [];
  const limit = Math.min(bytes.length, maxScanBytes);
  let pos = 0;

  while (pos < limit - 4 && urls.length < maxCount) {
    if (bytes[pos] === 0xff && bytes[pos + 1] === 0xd8 && bytes[pos + 2] === 0xff && (bytes[pos + 3] === 0xe0 || bytes[pos + 3] === 0xe1 || bytes[pos + 3] === 0xdb)) {
      const endLimit = Math.min(bytes.length - 1, pos + 4 * 1024 * 1024);
      let end = -1;
      for (let j = pos + 20; j < endLimit; j++) {
        if (bytes[j] === 0xff && bytes[j + 1] === 0xd9) {
          end = j + 2;
          break;
        }
      }
      if (end > pos + 512) {
        const slice = bytes.slice(pos, end);
        urls.push(URL.createObjectURL(new Blob([slice], { type: 'image/jpeg' })));
        pos = end;
        continue;
      }
    }
    pos += 1;
  }
  return urls;
}

function extractReadableStrings(bytes: Uint8Array, maxStrings = 24, maxScan = 512 * 1024): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const limit = Math.min(bytes.length, maxScan);
  let buf = '';

  const flush = () => {
    const s = buf.trim();
    buf = '';
    if (s.length >= 4 && s.length <= 42 && /[A-Za-z\u4e00-\u9fa5]{3,}/.test(s)) {
      if (!/^(AC10|SketchUp|http|www|PNG|IHDR|IDAT|IEND|JFIF|Exif|8BIM)/i.test(s) && !seen.has(s)) {
        seen.add(s);
        out.push(s);
      }
    }
  };

  for (let i = 0; i < limit && out.length < maxStrings; i++) {
    const b = bytes[i];
    if ((b >= 32 && b <= 126) && b !== 96) {
      buf += String.fromCharCode(b);
      if (buf.length > 48) buf = '';
    } else {
      flush();
    }
  }
  flush();
  return out;
}

// ============================================================================
// AUTOCAD .DWG BINARY INSPECTOR & EMBEDDED THUMBNAIL EXTRACTOR
// ============================================================================
const DWG_VERSIONS: Record<string, string> = {
  AC1032: 'AutoCAD 2018 – 2026',
  AC1027: 'AutoCAD 2013 – 2017',
  AC1024: 'AutoCAD 2010 – 2012',
  AC1021: 'AutoCAD 2007 – 2009',
  AC1018: 'AutoCAD 2004 – 2006',
  AC1015: 'AutoCAD 2000 – 2002',
  AC1014: 'AutoCAD R14',
  AC1012: 'AutoCAD R13',
  AC1009: 'AutoCAD R11 / R12',
};

function wrapDibAsBmpUrl(dibBytes: Uint8Array): string | null {
  if (dibBytes.length < 40) return null;
  const view = new DataView(dibBytes.buffer, dibBytes.byteOffset, dibBytes.byteLength);
  const headerSize = view.getUint32(0, true);
  if (headerSize !== 40) return null;
  const bpp = view.getUint16(14, true);
  const colorsUsed = view.getUint32(32, true);
  const paletteSize = bpp <= 8 ? (colorsUsed || 1 << bpp) * 4 : 0;
  const pixelOffset = 14 + headerSize + paletteSize;
  const bmp = new Uint8Array(14 + dibBytes.length);
  const bmpView = new DataView(bmp.buffer);
  bmp[0] = 0x42; // 'B'
  bmp[1] = 0x4d; // 'M'
  bmpView.setUint32(2, bmp.length, true);
  bmpView.setUint32(10, pixelOffset, true);
  bmp.set(dibBytes, 14);
  return URL.createObjectURL(new Blob([bmp], { type: 'image/bmp' }));
}

function estimateCadDocBytes(doc: CadDocument): number {
  let bytes = 16384;
  for (const layout of doc.layouts || []) {
    for (const b of layout.buckets || []) {
      bytes += (b.segments?.byteLength || 0) + (b.chunkBounds?.byteLength || 0) + 128;
    }
    for (const fb of layout.fillBuckets || []) {
      bytes +=
        (fb.coords?.byteLength || 0) +
        (fb.ringLengths?.byteLength || 0) +
        (fb.polyRingCounts?.byteLength || 0) +
        (fb.polyBounds?.byteLength || 0) +
        128;
    }
    bytes += (layout.texts?.length || 0) * 140;
  }
  return bytes;
}

async function parseDwg(file: File, onProgress?: ParseProgressCallback): Promise<ParsedLocalContent> {
  onProgress?.(8, '正在读取 DWG 文件头与内嵌缩略图…');

  let versionCode = '';
  let versionLabel = '未知或自定义 DWG 格式';
  let previewUrl: string | null = null;
  let extractedStrings: string[] = [];

  // Scope header/thumbnail pre-scan buffer to max 2 MB so RAM is freed before Worker WASM parse
  {
    const scanLimit = Math.min(file.size, 2 * 1024 * 1024);
    const buf = await file.slice(0, scanLimit).arrayBuffer();
    const bytes = new Uint8Array(buf);

    versionCode = String.fromCharCode(...bytes.slice(0, 6)).replace(/[^\x20-\x7E]/g, '');
    versionLabel =
      DWG_VERSIONS[versionCode] || (versionCode.startsWith('AC') ? `AutoCAD (${versionCode})` : '未知或自定义 DWG 格式');

    // 1. Look for DWG thumbnail sentinel (1F 25 6D 07 D4 36 28 28 9D 57 CA 3F 9D 44 10 2B)
    const DWG_SENTINEL = [0x1f, 0x25, 0x6d, 0x07, 0xd4, 0x36, 0x28, 0x28, 0x9d, 0x57, 0xca, 0x3f, 0x9d, 0x44, 0x10, 0x2b];
    const sentinelIdx = findSubarray(bytes, DWG_SENTINEL, 0, bytes.length);
    if (sentinelIdx >= 0 && sentinelIdx + 28 < bytes.length) {
      const view = new DataView(bytes.buffer, bytes.byteOffset);
      const numEntries = bytes[sentinelIdx + 20];
      let cursor = sentinelIdx + 21;
      for (let i = 0; i < Math.min(numEntries, 8) && cursor + 9 <= bytes.length; i++) {
        const code = bytes[cursor];
        const imgStart = view.getUint32(cursor + 1, true);
        const imgSize = view.getUint32(cursor + 5, true);
        cursor += 9;
        if (imgSize > 64 && imgStart + imgSize <= bytes.length) {
          if (code === 6) {
            previewUrl = URL.createObjectURL(new Blob([bytes.slice(imgStart, imgStart + imgSize)], { type: 'image/png' }));
            break;
          } else if (code === 2) {
            const url = wrapDibAsBmpUrl(bytes.slice(imgStart, imgStart + imgSize));
            if (url) {
              previewUrl = url;
              break;
            }
          }
        }
      }
    }

    // 2. Fallback: scan directly for embedded PNG thumbnail in DWG
    if (!previewUrl) {
      const pngs = extractEmbeddedPngs(bytes, 1, scanLimit);
      if (pngs.length) previewUrl = pngs[0];
    }

    extractedStrings = extractReadableStrings(bytes, 18, 256 * 1024);
  }

  const dwgInfo = {
    versionCode: versionCode || 'DWG',
    versionLabel,
    previewUrl,
    extractedStrings,
    fileSize: file.size,
  };
  const blobUrl = URL.createObjectURL(file);

  // 3. Check dual-layer LRU + IndexedDB cache first
  const cacheKey = buildFileCacheKey(file, 'cad_dwg_v6');
  const cachedCad = await getCachedParsedPayload<CadDocument>(cacheKey);
  if (cachedCad && cachedCad.layouts?.length) {
    onProgress?.(100, '已从本地持久化缓存秒开 CAD 矢量图纸');
    return {
      kind: 'cad',
      blobUrl,
      cadDoc: { ...cachedCad, thumbnailUrl: previewUrl || cachedCad.thumbnailUrl || null },
      dwgInfo,
    };
  }

  // 4. Full native vector CAD parse via Web Worker (LibreDWG WASM off-main-thread)
  let emptyWarning = '';
  try {
    let cadDoc = await runParseWorkerTask<CadDocument>({ kind: 'dwg', file }, onProgress);
    if (!cadDoc) {
      // Never run huge >6MB DWG parsing on the main UI thread (prevents tab freeze/OOM crash)
      if (file.size > 6 * 1024 * 1024) {
        throw new Error('当前环境无法启动后台解析线程，为避免页面崩溃已跳过超大 DWG 主线程解析');
      }
      onProgress?.(35, '正在解析 DWG 矢量几何与视口布局…');
      cadDoc = await parseDwgWithLibreDwg(file, previewUrl);
    } else if (previewUrl) {
      cadDoc.thumbnailUrl = previewUrl;
    }
    if (
      cadDoc &&
      cadDoc.layouts.length > 0 &&
      (cadDoc.totalSegments > 0 ||
        cadDoc.layouts.some((l) => l.texts.length > 0 || (l.fillBuckets?.length ?? 0) > 0))
    ) {
      const estimatedBytes = estimateCadDocBytes(cadDoc);
      const docToCache = { ...cadDoc, thumbnailUrl: null };
      // Defer IndexedDB structured-clone caching so initial Canvas render stays responsive and avoids RAM spike
      setTimeout(() => {
        void putCachedParsedPayload(cacheKey, docToCache, estimatedBytes);
      }, 350);
      onProgress?.(100, 'CAD 矢量解析完成');
      return {
        kind: 'cad',
        blobUrl,
        cadDoc,
        dwgInfo,
      };
    }
    if (cadDoc?.warning) {
      emptyWarning = cadDoc.warning;
    }
  } catch (err) {
    const rawReason = err instanceof Error ? err.message : String(err);
    const reason =
      rawReason === 'WORKER_CRASHED'
        ? '该大型图纸超出浏览器单线程内存上限，已自动隔离故障避免页面崩溃（建议在 AutoCAD 中执行 PURGE 清理或拆图后重试）'
        : rawReason;
    return {
      kind: 'dwg',
      blobUrl,
      dwgInfo,
      hint: `原生 DWG 矢量解析未完成（${reason}），已回退展示内嵌缩略图与工程元数据。`,
    };
  }

  return {
    kind: 'dwg',
    blobUrl,
    dwgInfo,
    hint: emptyWarning || '该 DWG 未检测到可绘制的标准矢量图元（可能全部为天正/第三方插件自定义对象或外部参照），已展示内嵌预览。',
  };
}

// ============================================================================
// AUTOCAD .DXF REAL VECTOR PARSER (Entities + Layers + Bounds)
// ============================================================================
const ACI_COLORS: Record<number, string> = {
  1: '#ef4444',
  2: '#eab308',
  3: '#22c55e',
  4: '#06b6d4',
  5: '#3b82f6',
  6: '#d946ef',
  7: '#1e293b',
  8: '#64748b',
  9: '#94a3b8',
};

async function parseDxf(file: File, onProgress?: ParseProgressCallback): Promise<ParsedLocalContent> {
  const cacheKey = buildFileCacheKey(file, 'cad_dxf_v6');
  const cachedCad = await getCachedParsedPayload<CadDocument>(cacheKey);
  if (cachedCad && cachedCad.layouts?.length) {
    onProgress?.(100, '已从本地持久化缓存秒开 DXF 图纸');
    return {
      kind: 'cad',
      cadDoc: cachedCad,
    };
  }

  try {
    let cadDoc = await runParseWorkerTask<CadDocument>({ kind: 'dxf', file }, onProgress);
    if (!cadDoc) {
      onProgress?.(35, '正在解析 DXF 实体与图层…');
      cadDoc = await parseDxfToCadDocument(file);
    }
    if (cadDoc && cadDoc.layouts.length > 0) {
      const estimatedBytes = estimateCadDocBytes(cadDoc);
      setTimeout(() => {
        void putCachedParsedPayload(cacheKey, cadDoc, estimatedBytes);
      }, 350);
      onProgress?.(100, 'DXF 图纸解析完成');
      return {
        kind: 'cad',
        cadDoc,
      };
    }
  } catch {
    // Fall through to legacy lightweight parser below
  }

  const MAX_BYTES = 12 * 1024 * 1024;
  const text = await file.slice(0, MAX_BYTES).text();
  const rawLines = text.split(/\r?\n/);

  const entities: DxfEntity[] = [];
  const layerSet = new Set<string>();
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const trackPt = (x: number, y: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };

  let inEntities = false;
  let totalEntities = 0;
  const MAX_ENTITIES = 18000;

  let curType = '';
  let curLayer = '0';
  let curColor = '#2563eb';
  let x1 = 0, y1 = 0, x2 = 0, y2 = 0;
  let r = 0, startAngle = 0, endAngle = 360;
  let polyPts: [number, number][] = [];
  let polyClosed = false;
  let pendingX: number | null = null;

  const flushEntity = () => {
    if (!curType || entities.length >= MAX_ENTITIES) return;
    if (curType === 'LINE') {
      trackPt(x1, y1);
      trackPt(x2, y2);
      entities.push({ type: 'LINE', layer: curLayer, color: curColor, points: [[x1, y1], [x2, y2]] });
      layerSet.add(curLayer);
    } else if ((curType === 'LWPOLYLINE' || curType === 'POLYLINE') && polyPts.length >= 2) {
      const pts = polyClosed ? [...polyPts, polyPts[0]] : polyPts;
      pts.forEach(([px, py]) => trackPt(px, py));
      entities.push({ type: 'POLYLINE', layer: curLayer, color: curColor, points: pts });
      layerSet.add(curLayer);
    } else if (curType === 'CIRCLE' && r > 0) {
      trackPt(x1 - r, y1 - r);
      trackPt(x1 + r, y1 + r);
      entities.push({ type: 'CIRCLE', layer: curLayer, color: curColor, cx: x1, cy: y1, r });
      layerSet.add(curLayer);
    } else if (curType === 'ARC' && r > 0) {
      trackPt(x1 - r, y1 - r);
      trackPt(x1 + r, y1 + r);
      entities.push({ type: 'ARC', layer: curLayer, color: curColor, cx: x1, cy: y1, r, startAngle, endAngle });
      layerSet.add(curLayer);
    }
  };

  for (let i = 0; i + 1 < rawLines.length; i += 2) {
    const code = rawLines[i].trim();
    const val = rawLines[i + 1].trim();

    if (code === '2' && val === 'ENTITIES') {
      inEntities = true;
      continue;
    }
    if (inEntities && code === '0' && val === 'ENDSEC') {
      flushEntity();
      break;
    }
    if (!inEntities) continue;

    if (code === '0') {
      if (val === 'VERTEX') {
        pendingX = null;
        continue;
      }
      if (val === 'SEQEND') {
        flushEntity();
        curType = '';
        polyPts = [];
        continue;
      }
      flushEntity();
      curType = val;
      totalEntities += 1;
      curLayer = '0';
      curColor = '#2563eb';
      x1 = 0; y1 = 0; x2 = 0; y2 = 0;
      r = 0; startAngle = 0; endAngle = 360;
      polyPts = [];
      polyClosed = false;
      pendingX = null;
      continue;
    }

    if (code === '8') curLayer = val || '0';
    else if (code === '62') {
      const aci = Math.abs(parseInt(val, 10));
      if (ACI_COLORS[aci]) curColor = ACI_COLORS[aci];
    } else if (code === '10') {
      const n = parseFloat(val);
      if (curType === 'LWPOLYLINE' || curType === 'POLYLINE') pendingX = n;
      else x1 = n;
    } else if (code === '20') {
      const n = parseFloat(val);
      if ((curType === 'LWPOLYLINE' || curType === 'POLYLINE') && pendingX !== null) {
        polyPts.push([pendingX, n]);
        pendingX = null;
      } else {
        y1 = n;
      }
    } else if (code === '11') x2 = parseFloat(val);
    else if (code === '21') y2 = parseFloat(val);
    else if (code === '40') r = parseFloat(val);
    else if (code === '50') startAngle = parseFloat(val);
    else if (code === '51') endAngle = parseFloat(val);
    else if (code === '70' && (curType === 'LWPOLYLINE' || curType === 'POLYLINE')) {
      polyClosed = (parseInt(val, 10) & 1) === 1;
    }
  }

  if (!Number.isFinite(minX)) {
    minX = 0; minY = 0; maxX = 100; maxY = 100;
  }

  return {
    kind: 'dxf',
    dxfData: {
      entities,
      layers: Array.from(layerSet),
      bounds: { minX, minY, maxX, maxY },
      totalEntities,
    },
    text: text.slice(0, 60000),
  };
}

// ============================================================================
// SKETCHUP (.skp / .su) BINARY INSPECTOR & EMBEDDED 3D PREVIEW + TEXTURES
// ============================================================================
async function parseSkp(file: File): Promise<ParsedLocalContent> {
  const scanLimit = Math.min(file.size, 28 * 1024 * 1024);
  const buf = await file.slice(0, scanLimit).arrayBuffer();
  const bytes = new Uint8Array(buf);

  // SketchUp header uses UTF-16LE "SketchUp Model" and "{version}"
  let headerStr = '';
  const headLen = Math.min(bytes.length, 512);
  for (let i = 0; i < headLen; i++) {
    const b = bytes[i];
    if (b >= 32 && b <= 126) headerStr += String.fromCharCode(b);
  }
  const verMatch = headerStr.match(/\{(\d+\.\d+(?:\.\d+)?)\}/);
  const versionLabel = verMatch
    ? `SketchUp Model v${verMatch[1]}`
    : headerStr.includes('SketchUp')
      ? 'SketchUp 原生模型'
      : 'SketchUp / SU 模型文件';

  const pngs = extractEmbeddedPngs(bytes, 10, scanLimit);
  const jpgs = extractEmbeddedJpegs(bytes, 8, scanLimit);
  const allImgs = [...pngs, ...jpgs];
  const previewUrl = allImgs[0] || null;
  const embeddedImages = allImgs.slice(1, 13);
  const extractedNames = extractReadableStrings(bytes, 20, 384 * 1024);

  return {
    kind: 'skp',
    blobUrl: URL.createObjectURL(file),
    skpInfo: {
      versionLabel,
      previewUrl,
      embeddedImages,
      extractedNames,
      fileSize: file.size,
    },
  };
}

// ============================================================================
// 3D MESH PARSER (.obj & Binary/ASCII .stl)
// ============================================================================
async function parseMesh3D(file: File, ext: string): Promise<ParsedLocalContent> {
  const MAX_TRIANGLES = 24000;
  const vertices: number[] = [];
  const faces: number[] = [];

  if (ext === 'OBJ') {
    const text = await file.slice(0, 12 * 1024 * 1024).text();
    const lines = text.split(/\r?\n/);
    for (const line of lines) {
      const t = line.trim();
      if (t.startsWith('v ')) {
        const p = t.split(/\s+/);
        if (p.length >= 4) {
          vertices.push(parseFloat(p[1]) || 0, parseFloat(p[2]) || 0, parseFloat(p[3]) || 0);
        }
      } else if (t.startsWith('f ') && faces.length / 3 < MAX_TRIANGLES) {
        const p = t.split(/\s+/).slice(1);
        const idx = p.map((tok) => {
          const n = parseInt(tok.split('/')[0], 10);
          return n < 0 ? vertices.length / 3 + n : n - 1;
        });
        for (let k = 1; k + 1 < idx.length; k++) {
          faces.push(idx[0], idx[k], idx[k + 1]);
        }
      }
    }
  } else {
    // STL (ASCII or Binary)
    const buf = await file.slice(0, 18 * 1024 * 1024).arrayBuffer();
    const bytes = new Uint8Array(buf);
    const head = String.fromCharCode(...bytes.slice(0, Math.min(80, bytes.length))).trim();
    const isBinary = bytes.length >= 84 && (bytes.length === 84 + new DataView(buf).getUint32(80, true) * 50 || !head.startsWith('solid'));

    if (isBinary && bytes.length >= 84) {
      const view = new DataView(buf);
      const triCount = view.getUint32(80, true);
      const step = Math.max(1, Math.ceil(triCount / MAX_TRIANGLES));
      let offset = 84;
      for (let t = 0; t < triCount && offset + 50 <= bytes.length; t++) {
        if (t % step === 0) {
          const baseIdx = vertices.length / 3;
          for (let v = 0; v < 3; v++) {
            const vo = offset + 12 + v * 12;
            vertices.push(view.getFloat32(vo, true), view.getFloat32(vo + 4, true), view.getFloat32(vo + 8, true));
          }
          faces.push(baseIdx, baseIdx + 1, baseIdx + 2);
        }
        offset += 50;
      }
    } else {
      const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
      const re = /vertex\s+([-+eE0-9.]+)\s+([-+eE0-9.]+)\s+([-+eE0-9.]+)/g;
      let m: RegExpExecArray | null;
      let count = 0;
      while ((m = re.exec(text)) !== null && faces.length / 3 < MAX_TRIANGLES) {
        vertices.push(parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3]));
        count += 1;
        if (count % 3 === 0) {
          faces.push(count - 3, count - 2, count - 1);
        }
      }
    }
  }

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < vertices.length; i += 3) {
    const x = vertices[i], y = vertices[i + 1], z = vertices[i + 2];
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  const cx = Number.isFinite(minX) ? (minX + maxX) / 2 : 0;
  const cy = Number.isFinite(minY) ? (minY + maxY) / 2 : 0;
  const cz = Number.isFinite(minZ) ? (minZ + maxZ) / 2 : 0;
  const sizeX = Number.isFinite(minX) ? maxX - minX : 1;
  const sizeY = Number.isFinite(minY) ? maxY - minY : 1;
  const sizeZ = Number.isFinite(minZ) ? maxZ - minZ : 1;
  const scale = Math.max(sizeX, sizeY, sizeZ, 0.0001);

  // Normalize to [-1, 1] centered at origin
  for (let i = 0; i < vertices.length; i += 3) {
    vertices[i] = ((vertices[i] - cx) / scale) * 2;
    vertices[i + 1] = ((vertices[i + 1] - cy) / scale) * 2;
    vertices[i + 2] = ((vertices[i + 2] - cz) / scale) * 2;
  }

  const posArr = new Float32Array(vertices);
  const idxArr = new Uint32Array(faces);
  const normArr = computeSmoothNormals(posArr, idxArr);

  return {
    kind: 'mesh3d',
    mesh3d: {
      format: ext === 'STL' ? 'STL' : 'OBJ',
      vertices,
      faces,
      vertexCount: vertices.length / 3,
      faceCount: faces.length / 3,
      parts: [
        {
          materialId: 0,
          materialName: ext === 'STL' ? 'STL Mesh' : 'OBJ Mesh',
          positions: posArr,
          normals: normArr,
          uvs: null,
          indices: idxArr,
          textureUrl: null,
        },
      ],
      bounds: {
        sizeX: Number(sizeX.toFixed(2)),
        sizeY: Number(sizeY.toFixed(2)),
        sizeZ: Number(sizeZ.toFixed(2)),
      },
    },
  };
}

// ============================================================================
// MHW (.mod3 + .mrl3) NATIVE 3D MODEL & MATERIAL PARSER (aligned with MHW_Layer_Studio)
// ============================================================================
const MOD3_UV_BLOCKS = new Set<number>([
  0xa756f2f9, 0xa5104ca0, 0xc3ac03a1, 0xc9690ab8, 0x818904dc,
  0x0f06033f, 0xf637401c, 0xf471fe45, 0x3c730760, 0xb2fc0083,
  0x81f58067, 0x83b33e3e, 0x366995a7, 0xb8e69244,
]);

function float16ToFloat32(h: number): number {
  const s = (h & 0x8000) >> 15;
  const e = (h & 0x7c00) >> 10;
  const f = h & 0x03ff;
  if (e === 0) {
    return (s ? -1 : 1) * Math.pow(2, -14) * (f / 1024);
  }
  if (e === 31) {
    return f ? Number.NaN : s ? -Infinity : Infinity;
  }
  return (s ? -1 : 1) * Math.pow(2, e - 15) * (1 + f / 1024);
}

// Standard IEEE CRC32 lookup table for MHW MRL3 JAMCRC material_hash()
const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    t[i] = c >>> 0;
  }
  return t;
})();

export function mhwMaterialHash(name: string): number {
  const bytes = new TextEncoder().encode(name);
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  const ieeeCrc32 = (crc ^ 0xffffffff) >>> 0;
  // MHW material_hash = zlib.crc32(name) ^ 0xFFFFFFFF (JAMCRC)
  return (ieeeCrc32 ^ 0xffffffff) >>> 0;
}

export interface Mrl3MaterialBinding {
  textures: string[];
  colorTexture: string | null;
}

export function readMrl3Bindings(buf: ArrayBuffer): Map<number, Mrl3MaterialBinding> {
  const bytes = new Uint8Array(buf);
  const dv = new DataView(buf);
  if (bytes.length < 40) {
    throw new Error('MRL3 文件过短');
  }
  const magic = dv.getUint32(0, true);
  if (magic !== 0x004c524d) {
    throw new Error('MRL3 标识无效');
  }
  const count = dv.getUint32(16, true);
  const textureCount = dv.getUint32(20, true);
  const textureOffset = Number(dv.getBigUint64(24, true));
  const materialOffset = Number(dv.getBigUint64(32, true));

  if (textureOffset + textureCount * 272 > bytes.length || materialOffset + count * 56 > bytes.length) {
    throw new Error('MRL3 表超出文件范围');
  }

  const decoder = new TextDecoder('utf-8');
  const textures: string[] = [];
  for (let i = 0; i < textureCount; i++) {
    const start = textureOffset + i * 272 + 16;
    const limit = textureOffset + (i + 1) * 272;
    let end = start;
    while (end < limit && bytes[end] !== 0) end++;
    textures.push(decoder.decode(bytes.subarray(start, end)));
  }

  const result = new Map<number, Mrl3MaterialBinding>();
  for (let i = 0; i < count; i++) {
    const offset = materialOffset + i * 56;
    const nameHash = dv.getUint32(offset + 4, true);
    const materialSize = dv.getUint32(offset + 16, true);
    const resourceSize = bytes[offset + 22] * 8;
    const address = dv.getUint32(offset + 48, true);

    if (resourceSize % 16 !== 0 || resourceSize > materialSize || address + materialSize > bytes.length) {
      continue;
    }

    const paths: string[] = [];
    let color: string | null = null;
    let colorRank = 99;

    for (let b = address; b < address + resourceSize; b += 16) {
      if ((bytes[b] & 0xf) === 2) {
        const index = dv.getUint32(b + 8, true);
        if (index >= 1 && index <= textures.length) {
          const texPath = textures[index - 1];
          if (texPath && !paths.includes(texPath)) {
            paths.push(texPath);
          }
          const descriptor = dv.getUint32(b + 4, true) >>> 12;
          const rank = descriptor === 0x52ad9 ? 0 : descriptor === 0x76826 ? 1 : 99;
          if (rank < colorRank) {
            color = texPath;
            colorRank = rank;
          }
        }
      }
    }

    if (!result.has(nameHash)) {
      result.set(nameHash, { textures: paths, colorTexture: color });
    }
  }
  return result;
}

function pickColorTextureRef(binding: Mrl3MaterialBinding): string | null {
  if (binding.colorTexture) return binding.colorTexture;
  for (const p of binding.textures) {
    if (/(?:_bml|_bm|_albedo|_diffuse)(?:\.tex)?$/i.test(p.replace(/\\/g, '/'))) {
      return p;
    }
  }
  return binding.textures[0] || null;
}

export async function resolveMod3Materials(
  mesh: ParsedMesh3D,
  mod3RelPath: string,
  lookupFile: (candidates: string[], fallbackBasename?: string) => File | null
): Promise<boolean> {
  if (!mesh || mesh.format !== 'MOD3' || !mesh.parts || mesh.parts.length === 0) return false;

  const normMod3 = (mod3RelPath || '').replace(/\\/g, '/');
  const slashIdx = normMod3.lastIndexOf('/');
  const dir = slashIdx >= 0 ? normMod3.slice(0, slashIdx) : '';
  const fileName = slashIdx >= 0 ? normMod3.slice(slashIdx + 1) : normMod3;
  const stem = fileName.replace(/\.mod3$/i, '');

  const mrl3Candidates = [
    dir ? `${dir}/${stem}.mrl3` : `${stem}.mrl3`,
    `${stem}.mrl3`,
  ];
  const mrl3File = lookupFile(mrl3Candidates, `${stem}.mrl3`);

  let bindings: Map<number, Mrl3MaterialBinding> | null = null;
  if (mrl3File) {
    try {
      const mrl3Buf = await mrl3File.arrayBuffer();
      bindings = readMrl3Bindings(mrl3Buf);
    } catch {
      mesh.mrl3Status = '配套 .mrl3 解析失败';
      return false;
    }
  }

  // Compute nativePC prefix if present in the imported path
  const lowerPath = normMod3.toLowerCase();
  const nativeIdx = lowerPath.indexOf('nativepc/');
  const nativePrefix = nativeIdx >= 0 ? normMod3.slice(0, nativeIdx + 'nativepc/'.length) : '';

  const decodedCache = new Map<File, string | null>();
  const decodeTextureFile = async (texFile: File): Promise<string | null> => {
    if (decodedCache.has(texFile)) return decodedCache.get(texFile) || null;
    const ext = (texFile.name.split('.').pop() || '').toLowerCase();
    let url: string | null = null;
    if (ext === 'tex') {
      const info = await decodeMhwTexThumbnail(texFile, 1024);
      url = info?.previewUrl || null;
    } else if (['png', 'jpg', 'jpeg', 'webp'].includes(ext)) {
      url = URL.createObjectURL(texFile);
    }
    decodedCache.set(texFile, url);
    return url;
  };

  let matchedCount = 0;
  let uniqueMaterialsWithTex = 0;
  const seenMatIds = new Set<number>();

  if (bindings) {
    for (const part of mesh.parts) {
      const matName = part.materialName || '';
      if (!matName) {
        part.textureStatus = '无材质名';
        continue;
      }
      const binding = bindings.get(mhwMaterialHash(matName));
      if (!binding) {
        part.textureStatus = 'MRL3 未匹配材质';
        continue;
      }
      const ref = pickColorTextureRef(binding);
      part.colorTextureRef = ref;
      if (!ref) {
        part.textureStatus = '材质无颜色贴图';
        continue;
      }

      const cleanRef = ref.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\.tex$/i, '');
      const baseStem = cleanRef.split('/').pop() || cleanRef;
      const candidates: string[] = [];
      for (const ext of ['.tex', '.png', '.jpg', '.webp']) {
        if (nativePrefix) candidates.push(`${nativePrefix}${cleanRef}${ext}`);
        candidates.push(`nativePC/${cleanRef}${ext}`);
        candidates.push(`${cleanRef}${ext}`);
        if (dir) candidates.push(`${dir}/${baseStem}${ext}`);
      }

      const texFile =
        lookupFile(candidates, `${baseStem}.tex`) ||
        lookupFile(candidates, `${baseStem}.png`) ||
        lookupFile(candidates, `${baseStem}.jpg`);

      if (!texFile) {
        part.textureStatus = `缺少贴图 ${baseStem}.tex`;
        continue;
      }

      const url = await decodeTextureFile(texFile);
      if (url) {
        part.textureUrl = url;
        part.textureStatus = `已加载 ${texFile.name}`;
        matchedCount += 1;
        if (!seenMatIds.has(part.materialId)) {
          seenMatIds.add(part.materialId);
          uniqueMaterialsWithTex += 1;
        }
      } else {
        part.textureStatus = `贴图解码失败 ${texFile.name}`;
      }
    }

    const totalMatCount = Math.max(1, new Set(mesh.parts.map((p) => p.materialId)).size);
    mesh.matchedTextureCount = matchedCount;
    mesh.mrl3Status =
      matchedCount > 0
        ? `已匹配 ${mrl3File?.name} · 已加载 ${uniqueMaterialsWithTex}/${totalMatCount} 组材质贴图`
        : `已读取 ${mrl3File?.name}，但工作区未找到对应 .tex 贴图`;
    return matchedCount > 0;
  }

  // No companion .mrl3 found — try smart same-folder fallback for single-material albedo (_bml/_bm)
  const fallbackCandidates = [
    dir ? `${dir}/${stem}_bml.tex` : `${stem}_bml.tex`,
    dir ? `${dir}/${stem}_bm.tex` : `${stem}_bm.tex`,
  ];
  const fallbackTex = lookupFile(fallbackCandidates, `${stem}_bml.tex`) || lookupFile(fallbackCandidates, `${stem}_bm.tex`);
  if (fallbackTex) {
    const url = await decodeTextureFile(fallbackTex);
    if (url) {
      for (const part of mesh.parts) {
        if (part.uvs) {
          part.textureUrl = url;
          part.textureStatus = `同目录贴图 ${fallbackTex.name}`;
          matchedCount += 1;
        }
      }
      mesh.matchedTextureCount = matchedCount;
      mesh.mrl3Status = `未找到 .mrl3，已自动绑定同目录贴图 ${fallbackTex.name}`;
      return matchedCount > 0;
    }
  }

  mesh.matchedTextureCount = 0;
  mesh.mrl3Status = '未找到配套 .mrl3（导入含 .mrl3 与 .tex 的模组目录可自动显示贴图）';
  return false;
}

async function parseMod3(file: File): Promise<ParsedLocalContent> {
  const MAX_MOD3_BYTES = 48 * 1024 * 1024;
  if (file.size > MAX_MOD3_BYTES) {
    return { kind: 'mesh3d', error: '该 .mod3 文件超过 48 MB，暂跳过完整几何解析' };
  }
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  const dv = new DataView(buf);
  const BASE_HEADER_SIZE = 112;
  const MESH_HEADER_SIZE = 80;

  if (bytes.length < BASE_HEADER_SIZE) {
    return { kind: 'mesh3d', error: '文件过小，无法解析为有效的 MHW MOD3 模型' };
  }
  const magic = dv.getUint32(0, true);
  if (magic !== 0x00444f4d) {
    return { kind: 'mesh3d', error: `MOD3 文件头标识无效 (0x${magic.toString(16).toUpperCase()})` };
  }

  const meshCount = dv.getUint16(8, true);
  const materialCount = dv.getUint16(10, true);
  const materialOffset = Number(dv.getBigUint64(64, true));
  const meshOffset = Number(dv.getBigUint64(72, true));
  const vertexOffset = Number(dv.getBigUint64(80, true));
  const faceOffset = Number(dv.getBigUint64(88, true));

  const decoder = new TextDecoder('utf-8');
  const materialNames: string[] = [];
  if (materialCount > 0 && materialOffset + materialCount * 128 <= bytes.length) {
    for (let i = 0; i < materialCount; i++) {
      const start = materialOffset + i * 128;
      let end = start;
      while (end < start + 128 && bytes[end] !== 0) end++;
      // Preserve exact material_id index alignment!
      materialNames.push(decoder.decode(bytes.subarray(start, end)).trim());
    }
  }

  if (meshOffset + meshCount * MESH_HEADER_SIZE > bytes.length) {
    return { kind: 'mesh3d', error: 'MOD3 Mesh 表超出文件范围' };
  }

  interface RawMod3Mesh {
    vertexCount: number;
    materialId: number;
    lod: number;
    blockSize: number;
    blockType: number;
    vertexSub: number;
    vertexLocal: number;
    faceLocal: number;
    faceCount: number;
    vertexBase: number;
  }

  const rawMeshes: RawMod3Mesh[] = [];
  for (let i = 0; i < meshCount; i++) {
    const off = meshOffset + i * MESH_HEADER_SIZE;
    const vertexCount = dv.getUint16(off + 2, true);
    const materialId = dv.getUint16(off + 6, true);
    const lod = dv.getInt32(off + 8, true);
    const blockSize = bytes[off + 14];
    const vertexSub = dv.getUint32(off + 16, true);
    const vertexLocal = dv.getUint32(off + 20, true);
    const blockType = dv.getUint32(off + 24, true);
    const faceLocal = dv.getUint32(off + 28, true);
    const faceCount = dv.getUint32(off + 32, true);
    const vertexBase = dv.getUint32(off + 36, true);
    if (blockSize < 12 || faceCount < 3 || faceCount % 3 !== 0 || vertexCount === 0) continue;
    rawMeshes.push({
      vertexCount,
      materialId,
      lod,
      blockSize,
      blockType,
      vertexSub,
      vertexLocal,
      faceLocal,
      faceCount,
      vertexBase,
    });
  }

  // Prefer LOD 0 / always-visible geometry (matching MHW Layer Studio lod_bit=1) so lower LOD shells don't overlap
  const highLodMeshes = rawMeshes.filter((m) => m.lod === 0 || (m.lod & 1) !== 0);
  const selectedMeshes = highLodMeshes.length > 0 ? highLodMeshes : rawMeshes;

  interface StagedPart {
    materialId: number;
    materialName: string;
    positions: Float32Array;
    uvs: Float32Array | null;
    indices: Uint32Array;
  }

  const stagedParts: StagedPart[] = [];
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  let totalVertexCount = 0;
  let totalFaceCount = 0;

  for (const m of selectedMeshes) {
    const faceStart = faceOffset + m.faceLocal * 2;
    const faceEnd = faceStart + m.faceCount * 2;
    if (faceStart < 0 || faceEnd > bytes.length) continue;

    let minFaceIdx = 0xffff;
    const rawIdx = new Uint16Array(m.faceCount);
    for (let i = 0; i < m.faceCount; i++) {
      const idx = dv.getUint16(faceStart + i * 2, true);
      rawIdx[i] = idx;
      if (idx < minFaceIdx) minFaceIdx = idx;
    }

    const adjustment = Math.max(0, m.vertexSub - minFaceIdx);
    const vertexStart = vertexOffset + m.vertexLocal + m.blockSize * (m.vertexSub + m.vertexBase - adjustment);
    const vertexEnd = vertexStart + m.vertexCount * m.blockSize;
    if (vertexStart < 0 || vertexEnd > bytes.length) continue;

    const positions = new Float32Array(m.vertexCount * 3);
    const hasUvBlock = MOD3_UV_BLOCKS.has(m.blockType) && m.blockSize >= 24;
    let uvs: Float32Array | null = hasUvBlock ? new Float32Array(m.vertexCount * 2) : null;
    let uvsValid = hasUvBlock;

    for (let vi = 0; vi < m.vertexCount; vi++) {
      const vOff = vertexStart + vi * m.blockSize;
      const x = dv.getFloat32(vOff, true);
      const y = dv.getFloat32(vOff + 4, true);
      const z = dv.getFloat32(vOff + 8, true);
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
        positions[vi * 3] = x;
        positions[vi * 3 + 1] = y;
        positions[vi * 3 + 2] = z;
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
        if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
      }
      if (uvsValid && uvs) {
        const u = float16ToFloat32(dv.getUint16(vOff + 20, true));
        const v = float16ToFloat32(dv.getUint16(vOff + 22, true));
        if (Number.isFinite(u) && Number.isFinite(v)) {
          uvs[vi * 2] = u;
          uvs[vi * 2 + 1] = v;
        } else {
          uvsValid = false;
        }
      }
    }
    if (!uvsValid) uvs = null;

    // Keep 100% of all valid triangles — ZERO triangle skipping / holes!
    const triCount = Math.floor(m.faceCount / 3);
    const validIndices: number[] = [];
    for (let t = 0; t < triCount; t++) {
      const a = rawIdx[t * 3] + adjustment - m.vertexSub;
      const b = rawIdx[t * 3 + 1] + adjustment - m.vertexSub;
      const c = rawIdx[t * 3 + 2] + adjustment - m.vertexSub;
      if (a >= 0 && a < m.vertexCount && b >= 0 && b < m.vertexCount && c >= 0 && c < m.vertexCount) {
        validIndices.push(a, b, c);
      }
    }
    if (validIndices.length === 0) continue;

    totalVertexCount += m.vertexCount;
    totalFaceCount += validIndices.length / 3;
    const matName =
      m.materialId >= 0 && m.materialId < materialNames.length && materialNames[m.materialId]
        ? materialNames[m.materialId]
        : `Material_${m.materialId}`;

    stagedParts.push({
      materialId: m.materialId,
      materialName: matName,
      positions,
      uvs,
      indices: new Uint32Array(validIndices),
    });
  }

  if (stagedParts.length === 0 || totalFaceCount === 0) {
    return { kind: 'mesh3d', error: '未能从该 .mod3 文件提取到有效三角网格数据' };
  }

  const cx = Number.isFinite(minX) ? (minX + maxX) / 2 : 0;
  const cy = Number.isFinite(minY) ? (minY + maxY) / 2 : 0;
  const cz = Number.isFinite(minZ) ? (minZ + maxZ) / 2 : 0;
  const sizeX = Number.isFinite(minX) ? maxX - minX : 1;
  const sizeY = Number.isFinite(minY) ? maxY - minY : 1;
  const sizeZ = Number.isFinite(minZ) ? maxZ - minZ : 1;
  const scale = Math.max(sizeX, sizeY, sizeZ, 0.0001);

  const parts: Mesh3DPart[] = [];
  // Also populate a compact fallback vertex/face list only if WebGL2 is completely unavailable
  const fallbackVertices: number[] = [];
  const fallbackFaces: number[] = [];
  const fallbackStride = Math.max(1, Math.ceil(totalFaceCount / 16000));

  for (const sp of stagedParts) {
    const pos = sp.positions;
    for (let i = 0; i < pos.length; i += 3) {
      pos[i] = ((pos[i] - cx) / scale) * 2;
      pos[i + 1] = ((pos[i + 1] - cy) / scale) * 2;
      pos[i + 2] = ((pos[i + 2] - cz) / scale) * 2;
    }
    const normals = computeSmoothNormals(pos, sp.indices);
    parts.push({
      materialId: sp.materialId,
      materialName: sp.materialName,
      positions: pos,
      normals,
      uvs: sp.uvs,
      indices: sp.indices,
      textureUrl: null,
    });

    const baseV = fallbackVertices.length / 3;
    for (let i = 0; i < pos.length; i++) fallbackVertices.push(pos[i]);
    const partTris = Math.floor(sp.indices.length / 3);
    for (let t = 0; t < partTris; t += fallbackStride) {
      fallbackFaces.push(baseV + sp.indices[t * 3], baseV + sp.indices[t * 3 + 1], baseV + sp.indices[t * 3 + 2]);
    }
  }

  return {
    kind: 'mesh3d',
    mesh3d: {
      format: 'MOD3',
      vertices: fallbackVertices,
      faces: fallbackFaces,
      vertexCount: totalVertexCount,
      faceCount: totalFaceCount,
      meshCount: selectedMeshes.length,
      materialNames: materialNames.filter(Boolean),
      parts,
      mrl3Status: '正在查找配套 .mrl3 与 .tex 贴图…',
      matchedTextureCount: 0,
      bounds: {
        sizeX: Number(sizeX.toFixed(2)),
        sizeY: Number(sizeY.toFixed(2)),
        sizeZ: Number(sizeZ.toFixed(2)),
      },
    },
  };
}

// ============================================================================
// MHW (.tex) ULTRA-FAST GPU TEXTURE DECODER (TEX\0 v16, WebGL2 + CPU Fallback)
// ============================================================================
type MhwTexMode = 'rgba8' | 'rg8' | 'bc1' | 'bc4' | 'bc5' | 'bc7';

const MHW_TEX_FORMATS: Record<number, { label: string; mode: MhwTexMode; unit: number }> = {
  7: { label: 'RGBA8', mode: 'rgba8', unit: 4 },
  9: { label: 'RGBA8 sRGB', mode: 'rgba8', unit: 4 },
  19: { label: 'RG8', mode: 'rg8', unit: 2 },
  22: { label: 'BC1', mode: 'bc1', unit: 8 },
  23: { label: 'BC1 sRGB', mode: 'bc1', unit: 8 },
  24: { label: 'BC4', mode: 'bc4', unit: 8 },
  26: { label: 'BC5', mode: 'bc5', unit: 16 },
  30: { label: 'BC7', mode: 'bc7', unit: 16 },
  31: { label: 'BC7 sRGB', mode: 'bc7', unit: 16 },
};

interface MhwGpuDecoderCtx {
  canvas: HTMLCanvasElement;
  gl: WebGL2RenderingContext;
  program: WebGLProgram;
  uModeLoc: WebGLUniformLocation | null;
  s3tc: WEBGL_compressed_texture_s3tc | null;
  rgtc: { COMPRESSED_RED_RGTC1_EXT: number; COMPRESSED_RED_GREEN_RGTC2_EXT: number } | null;
  bptc: { COMPRESSED_RGBA_BPTC_UNORM_EXT: number } | null;
}

let cachedMhwGpu: MhwGpuDecoderCtx | null | undefined = undefined;

function getMhwGpuContext(): MhwGpuDecoderCtx | null {
  if (cachedMhwGpu !== undefined) return cachedMhwGpu;
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2', {
      alpha: true,
      premultipliedAlpha: false,
      preserveDrawingBuffer: true,
      antialias: false,
      depth: false,
      stencil: false,
    });
    if (!gl) {
      cachedMhwGpu = null;
      return null;
    }

    const vsSrc = `#version 300 es
      in vec2 aPos;
      out vec2 vUv;
      void main() {
        vUv = vec2(aPos.x * 0.5 + 0.5, 0.5 - aPos.y * 0.5);
        gl_Position = vec4(aPos, 0.0, 1.0);
      }`;
    const fsSrc = `#version 300 es
      precision mediump float;
      uniform sampler2D uTex;
      uniform int uMode;
      in vec2 vUv;
      out vec4 outColor;
      void main() {
        vec4 c = texture(uTex, vUv);
        if (uMode == 1) {
          outColor = vec4(c.r, c.r, c.r, 1.0);
        } else if (uMode == 2) {
          float nx = c.r * 2.0 - 1.0;
          float ny = c.g * 2.0 - 1.0;
          float nz = sqrt(max(0.0, 1.0 - nx * nx - ny * ny));
          outColor = vec4(c.r, c.g, nz * 0.5 + 0.5, 1.0);
        } else {
          outColor = c;
        }
      }`;

    const compile = (type: number, src: string) => {
      const sh = gl.createShader(type);
      if (!sh) return null;
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        gl.deleteShader(sh);
        return null;
      }
      return sh;
    };

    const vs = compile(gl.VERTEX_SHADER, vsSrc);
    const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
    if (!vs || !fs) {
      cachedMhwGpu = null;
      return null;
    }
    const program = gl.createProgram();
    if (!program) {
      cachedMhwGpu = null;
      return null;
    }
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      cachedMhwGpu = null;
      return null;
    }
    gl.useProgram(program);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const posLoc = gl.getAttribLocation(program, 'aPos');
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

    const s3tc = gl.getExtension('WEBGL_compressed_texture_s3tc');
    const rgtc = gl.getExtension('EXT_texture_compression_rgtc') as MhwGpuDecoderCtx['rgtc'];
    const bptc = gl.getExtension('EXT_texture_compression_bptc') as MhwGpuDecoderCtx['bptc'];

    cachedMhwGpu = {
      canvas,
      gl,
      program,
      uModeLoc: gl.getUniformLocation(program, 'uMode'),
      s3tc,
      rgtc,
      bptc,
    };
    return cachedMhwGpu;
  } catch {
    cachedMhwGpu = null;
    return null;
  }
}

function renderRgbaBytesToDataUrl(rgba: Uint8ClampedArray<ArrayBuffer>, w: number, h: number, maxDim: number): string {
  const srcCanvas = document.createElement('canvas');
  srcCanvas.width = w;
  srcCanvas.height = h;
  const sctx = srcCanvas.getContext('2d');
  if (!sctx) return '';
  const imgData = new ImageData(rgba, w, h);
  sctx.putImageData(imgData, 0, 0);

  if (Math.max(w, h) <= maxDim) {
    return srcCanvas.toDataURL('image/webp', 0.9);
  }
  const scale = maxDim / Math.max(w, h);
  const outW = Math.max(1, Math.round(w * scale));
  const outH = Math.max(1, Math.round(h * scale));
  const outCanvas = document.createElement('canvas');
  outCanvas.width = outW;
  outCanvas.height = outH;
  const octx = outCanvas.getContext('2d');
  if (!octx) return srcCanvas.toDataURL('image/webp', 0.9);
  octx.imageSmoothingEnabled = true;
  octx.imageSmoothingQuality = 'high';
  octx.drawImage(srcCanvas, 0, 0, outW, outH);
  return outCanvas.toDataURL('image/webp', 0.9);
}

// Lightweight CPU fallback decoders for BC1, BC4, BC5 when WebGL compressed extensions are absent
function decodeBc1Cpu(src: Uint8Array, w: number, h: number): Uint8ClampedArray<ArrayBuffer> {
  const out = new Uint8ClampedArray(w * h * 4);
  const bw = Math.ceil(w / 4);
  const bh = Math.ceil(h / 4);
  const c = new Uint8Array(16);
  let off = 0;

  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      const c0 = src[off] | (src[off + 1] << 8);
      const c1 = src[off + 2] | (src[off + 3] << 8);
      const bits = (src[off + 4] | (src[off + 5] << 8) | (src[off + 6] << 16) | (src[off + 7] << 24)) >>> 0;
      off += 8;

      const r0 = ((c0 >> 11) & 31) * 255 / 31;
      const g0 = ((c0 >> 5) & 63) * 255 / 63;
      const b0 = (c0 & 31) * 255 / 31;
      const r1 = ((c1 >> 11) & 31) * 255 / 31;
      const g1 = ((c1 >> 5) & 63) * 255 / 63;
      const b1 = (c1 & 31) * 255 / 31;

      c[0] = r0; c[1] = g0; c[2] = b0; c[3] = 255;
      c[4] = r1; c[5] = g1; c[6] = b1; c[7] = 255;
      if (c0 > c1) {
        c[8] = (2 * r0 + r1) / 3; c[9] = (2 * g0 + g1) / 3; c[10] = (2 * b0 + b1) / 3; c[11] = 255;
        c[12] = (r0 + 2 * r1) / 3; c[13] = (g0 + 2 * g1) / 3; c[14] = (b0 + 2 * b1) / 3; c[15] = 255;
      } else {
        c[8] = (r0 + r1) / 2; c[9] = (g0 + g1) / 2; c[10] = (b0 + b1) / 2; c[11] = 255;
        c[12] = 0; c[13] = 0; c[14] = 0; c[15] = 0;
      }

      for (let py = 0; py < 4; py++) {
        const y = by * 4 + py;
        if (y >= h) continue;
        for (let px = 0; px < 4; px++) {
          const x = bx * 4 + px;
          if (x >= w) continue;
          const idx = ((bits >>> ((py * 4 + px) * 2)) & 3) * 4;
          const dst = (y * w + x) * 4;
          out[dst] = c[idx];
          out[dst + 1] = c[idx + 1];
          out[dst + 2] = c[idx + 2];
          out[dst + 3] = c[idx + 3];
        }
      }
    }
  }
  return out;
}

function decodeBc4Block(src: Uint8Array, off: number, palette: Uint8Array, outVals: Uint8Array): void {
  const a0 = src[off];
  const a1 = src[off + 1];
  palette[0] = a0;
  palette[1] = a1;
  if (a0 > a1) {
    for (let i = 1; i <= 6; i++) palette[i + 1] = Math.round(((7 - i) * a0 + i * a1) / 7);
  } else {
    for (let i = 1; i <= 4; i++) palette[i + 1] = Math.round(((5 - i) * a0 + i * a1) / 5);
    palette[6] = 0;
    palette[7] = 255;
  }
  // 48 bits = 16 x 3-bit indices (little endian)
  const lo = (src[off + 2] | (src[off + 3] << 8) | (src[off + 4] << 16)) >>> 0;
  const hi = (src[off + 5] | (src[off + 6] << 8) | (src[off + 7] << 16)) >>> 0;
  for (let i = 0; i < 8; i++) outVals[i] = palette[(lo >>> (i * 3)) & 7];
  for (let i = 0; i < 8; i++) outVals[8 + i] = palette[(hi >>> (i * 3)) & 7];
}

function decodeBc4OrBc5Cpu(src: Uint8Array, w: number, h: number, isBc5: boolean): Uint8ClampedArray<ArrayBuffer> {
  const out = new Uint8ClampedArray(w * h * 4);
  const bw = Math.ceil(w / 4);
  const bh = Math.ceil(h / 4);
  const pal = new Uint8Array(8);
  const rVals = new Uint8Array(16);
  const gVals = new Uint8Array(16);
  let off = 0;

  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      decodeBc4Block(src, off, pal, rVals);
      off += 8;
      if (isBc5) {
        decodeBc4Block(src, off, pal, gVals);
        off += 8;
      }
      for (let py = 0; py < 4; py++) {
        const y = by * 4 + py;
        if (y >= h) continue;
        for (let px = 0; px < 4; px++) {
          const x = bx * 4 + px;
          if (x >= w) continue;
          const k = py * 4 + px;
          const dst = (y * w + x) * 4;
          const r = rVals[k];
          if (isBc5) {
            const g = gVals[k];
            const nx = (r / 255) * 2 - 1;
            const ny = (g / 255) * 2 - 1;
            const nz = Math.sqrt(Math.max(0, 1 - nx * nx - ny * ny));
            out[dst] = r;
            out[dst + 1] = g;
            out[dst + 2] = Math.round((nz * 0.5 + 0.5) * 255);
            out[dst + 3] = 255;
          } else {
            out[dst] = r;
            out[dst + 1] = r;
            out[dst + 2] = r;
            out[dst + 3] = 255;
          }
        }
      }
    }
  }
  return out;
}

function decodeCompressedViaGpu(
  mode: 'bc1' | 'bc4' | 'bc5' | 'bc7',
  pixels: Uint8Array,
  w: number,
  h: number,
  maxDim: number
): string | null {
  const ctx = getMhwGpuContext();
  if (!ctx) return null;
  const { gl, canvas, uModeLoc, s3tc, rgtc, bptc } = ctx;

  let internalFormat = 0;
  let shaderMode = 0;
  if (mode === 'bc1') {
    if (!s3tc) return null;
    internalFormat = s3tc.COMPRESSED_RGBA_S3TC_DXT1_EXT;
    shaderMode = 0;
  } else if (mode === 'bc4') {
    if (!rgtc) return null;
    internalFormat = rgtc.COMPRESSED_RED_RGTC1_EXT;
    shaderMode = 1;
  } else if (mode === 'bc5') {
    if (!rgtc) return null;
    internalFormat = rgtc.COMPRESSED_RED_GREEN_RGTC2_EXT;
    shaderMode = 2;
  } else if (mode === 'bc7') {
    if (!bptc) return null;
    internalFormat = bptc.COMPRESSED_RGBA_BPTC_UNORM_EXT;
    shaderMode = 0;
  }

  const scale = Math.max(w, h) > maxDim ? maxDim / Math.max(w, h) : 1;
  const outW = Math.max(1, Math.round(w * scale));
  const outH = Math.max(1, Math.round(h * scale));
  if (canvas.width !== outW) canvas.width = outW;
  if (canvas.height !== outH) canvas.height = outH;

  const tex = gl.createTexture();
  if (!tex) return null;
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  gl.compressedTexImage2D(gl.TEXTURE_2D, 0, internalFormat, w, h, 0, pixels);
  const err = gl.getError();
  if (err !== gl.NO_ERROR) {
    gl.deleteTexture(tex);
    return null;
  }

  gl.viewport(0, 0, outW, outH);
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.uniform1i(uModeLoc, shaderMode);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  gl.finish();

  const dataUrl = canvas.toDataURL('image/webp', 0.9);
  gl.deleteTexture(tex);
  return dataUrl;
}

export async function decodeMhwTexThumbnail(file: File, maxDim = 256): Promise<MhwTexInfo | null> {
  if (file.size < 192) return null;
  const cacheKey = buildFileCacheKey(file, `mhwtex_${maxDim}`);
  const cached = await getCachedThumbnail(cacheKey);
  if (cached && cached.meta) {
    return {
      ...(cached.meta as unknown as MhwTexInfo),
      isMhwTex: true,
      previewUrl: cached.url,
    };
  }

  const headSize = Math.min(file.size, 512);
  const headBuf = await file.slice(0, headSize).arrayBuffer();
  const u8 = new Uint8Array(headBuf);
  if (u8[0] !== 0x54 || u8[1] !== 0x45 || u8[2] !== 0x58 || u8[3] !== 0x00) {
    return null; // Not a MHW TEX\0 binary texture (likely LaTeX .tex)
  }
  const dv = new DataView(headBuf);
  const version = dv.getUint32(4, true);
  if (version !== 16) return null;

  const mipCount = dv.getUint32(20, true);
  const origWidth = dv.getUint32(24, true);
  const origHeight = dv.getUint32(28, true);
  const kindCode = dv.getUint32(36, true);
  const fmt = MHW_TEX_FORMATS[kindCode];

  if (mipCount < 1 || mipCount > 32 || origWidth < 1 || origWidth > 32768 || origHeight < 1 || origHeight > 32768) {
    return {
      isMhwTex: true,
      previewUrl: null,
      width: origWidth,
      height: origHeight,
      decodedWidth: 0,
      decodedHeight: 0,
      mipCount,
      selectedMip: 0,
      kindCode,
      formatLabel: fmt ? fmt.label : `格式 #${kindCode}`,
      decodeEngine: 'HeaderOnly',
      warning: 'TEX 尺寸或 Mip 表异常',
    };
  }

  if (!fmt) {
    return {
      isMhwTex: true,
      previewUrl: null,
      width: origWidth,
      height: origHeight,
      decodedWidth: 0,
      decodedHeight: 0,
      mipCount,
      selectedMip: 0,
      kindCode,
      formatLabel: `格式 #${kindCode}`,
      decodeEngine: 'HeaderOnly',
      warning: `暂不支持的 TEX 压缩格式代码 ${kindCode}`,
    };
  }

  if (184 + mipCount * 8 > file.size || 184 + mipCount * 8 > headBuf.byteLength) {
    return {
      isMhwTex: true,
      previewUrl: null,
      width: origWidth,
      height: origHeight,
      decodedWidth: 0,
      decodedHeight: 0,
      mipCount,
      selectedMip: 0,
      kindCode,
      formatLabel: fmt.label,
      decodeEngine: 'HeaderOnly',
      warning: 'TEX Mip 偏移表不完整',
    };
  }

  let mip = 0;
  while (Math.max(origWidth >> mip, origHeight >> mip) > maxDim && mip + 1 < mipCount) {
    mip += 1;
  }
  const w = Math.max(1, origWidth >> mip);
  const h = Math.max(1, origHeight >> mip);
  const offset = Number(dv.getBigUint64(184 + mip * 8, true));
  const length =
    fmt.mode === 'rgba8' || fmt.mode === 'rg8'
      ? w * h * fmt.unit
      : Math.ceil(w / 4) * Math.ceil(h / 4) * fmt.unit;

  if (offset < 184 + mipCount * 8 || offset + length > file.size) {
    return {
      isMhwTex: true,
      previewUrl: null,
      width: origWidth,
      height: origHeight,
      decodedWidth: w,
      decodedHeight: h,
      mipCount,
      selectedMip: mip,
      kindCode,
      formatLabel: fmt.label,
      decodeEngine: 'HeaderOnly',
      warning: 'TEX 像素块偏移超出文件范围',
    };
  }

  // Ultra-fast partial file read: ONLY fetch the selected mip level bytes!
  const pixelBuf = await file.slice(offset, offset + length).arrayBuffer();
  const pixels = new Uint8Array(pixelBuf);

  const persistAndReturn = (info: MhwTexInfo): MhwTexInfo => {
    if (info.previewUrl) {
      void putCachedThumbnail(cacheKey, info.previewUrl, { ...info, previewUrl: null });
    }
    return info;
  };

  if (fmt.mode === 'rgba8') {
    const url = renderRgbaBytesToDataUrl(new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, w * h * 4), w, h, maxDim);
    return persistAndReturn({
      isMhwTex: true,
      previewUrl: url || null,
      width: origWidth,
      height: origHeight,
      decodedWidth: w,
      decodedHeight: h,
      mipCount,
      selectedMip: mip,
      kindCode,
      formatLabel: fmt.label,
      decodeEngine: 'CPU',
    });
  }

  if (fmt.mode === 'rg8') {
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let i = 0, j = 0; i < w * h; i++, j += 2) {
      const r = pixels[j];
      const g = pixels[j + 1];
      const nx = (r / 255) * 2 - 1;
      const ny = (g / 255) * 2 - 1;
      const nz = Math.sqrt(Math.max(0, 1 - nx * nx - ny * ny));
      rgba[i * 4] = r;
      rgba[i * 4 + 1] = g;
      rgba[i * 4 + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      rgba[i * 4 + 3] = 255;
    }
    const url = renderRgbaBytesToDataUrl(rgba, w, h, maxDim);
    return persistAndReturn({
      isMhwTex: true,
      previewUrl: url || null,
      width: origWidth,
      height: origHeight,
      decodedWidth: w,
      decodedHeight: h,
      mipCount,
      selectedMip: mip,
      kindCode,
      formatLabel: fmt.label,
      decodeEngine: 'CPU',
    });
  }

  // Try WebGL2 GPU hardware decode first (0ms CPU decompression!)
  const gpuUrl = decodeCompressedViaGpu(fmt.mode, pixels, w, h, maxDim);
  if (gpuUrl) {
    return persistAndReturn({
      isMhwTex: true,
      previewUrl: gpuUrl,
      width: origWidth,
      height: origHeight,
      decodedWidth: w,
      decodedHeight: h,
      mipCount,
      selectedMip: mip,
      kindCode,
      formatLabel: fmt.label,
      decodeEngine: 'WebGL2 GPU',
    });
  }

  // Pure-JS CPU fallback for BC1 / BC4 / BC5 if browser lacks WebGL compressed extension
  if (fmt.mode === 'bc1' || fmt.mode === 'bc4' || fmt.mode === 'bc5') {
    const rgba = fmt.mode === 'bc1' ? decodeBc1Cpu(pixels, w, h) : decodeBc4OrBc5Cpu(pixels, w, h, fmt.mode === 'bc5');
    const cpuUrl = renderRgbaBytesToDataUrl(rgba, w, h, maxDim);
    return persistAndReturn({
      isMhwTex: true,
      previewUrl: cpuUrl || null,
      width: origWidth,
      height: origHeight,
      decodedWidth: w,
      decodedHeight: h,
      mipCount,
      selectedMip: mip,
      kindCode,
      formatLabel: fmt.label,
      decodeEngine: 'CPU',
    });
  }

  return {
    isMhwTex: true,
    previewUrl: null,
    width: origWidth,
    height: origHeight,
    decodedWidth: w,
    decodedHeight: h,
    mipCount,
    selectedMip: mip,
    kindCode,
    formatLabel: fmt.label,
    decodeEngine: 'HeaderOnly',
    warning: '当前浏览器未开启 WebGL2 BC7 硬件扩展（EXT_texture_compression_bptc），请使用桌面 Chrome / Edge 硬件加速模式',
  };
}

// ============================================================================
// PHOTOSHOP (.psd) HEADER & EMBEDDED THUMBNAIL PARSER
// ============================================================================
const PSD_COLOR_MODES: Record<number, string> = {
  0: '位图 (Bitmap)',
  1: '灰度 (Grayscale)',
  2: '索引色 (Indexed)',
  3: 'RGB 颜色',
  4: 'CMYK 颜色',
  7: '多通道 (Multichannel)',
  8: '双色调 (Duotone)',
  9: 'Lab 颜色',
};

async function parsePsd(file: File): Promise<ParsedLocalContent> {
  const scanLimit = Math.min(file.size, 8 * 1024 * 1024);
  const buf = await file.slice(0, scanLimit).arrayBuffer();
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);

  const sig = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (sig !== '8BPS' || bytes.length < 26) {
    return { kind: 'psd', error: '该文件不是有效的 Adobe Photoshop (8BPS) 格式' };
  }

  const channels = view.getUint16(12, false);
  const height = view.getUint32(14, false);
  const width = view.getUint32(18, false);
  const depth = view.getUint16(22, false);
  const modeCode = view.getUint16(24, false);
  const colorMode = PSD_COLOR_MODES[modeCode] || `模式 #${modeCode}`;

  const jpgs = extractEmbeddedJpegs(bytes, 1, scanLimit);
  const previewUrl = jpgs[0] || null;

  return {
    kind: 'psd',
    blobUrl: URL.createObjectURL(file),
    psdInfo: { width, height, channels, depth, colorMode, previewUrl },
  };
}

// ============================================================================
// EPUB E-BOOK PARSER (.epub)
// ============================================================================
async function parseEpub(file: File): Promise<ParsedLocalContent> {
  const buf = await file.arrayBuffer();
  const zip = await JSZip.loadAsync(buf);
  const containerFile = zip.file('META-INF/container.xml');
  if (!containerFile) return { kind: 'epub', error: '未找到 EPUB 目录索引 (container.xml)' };

  const containerXml = await containerFile.async('string');
  const containerDoc = new DOMParser().parseFromString(containerXml, 'application/xml');
  const rootfile = Array.from(containerDoc.getElementsByTagName('*')).find((el) => el.localName === 'rootfile');
  const opfPath = rootfile?.getAttribute('full-path');
  if (!opfPath) return { kind: 'epub', error: '无法定位 EPUB 主配置文件 (.opf)' };

  const opfFile = zip.file(opfPath);
  if (!opfFile) return { kind: 'epub', error: '缺少 EPUB 主配置文件' };
  const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/')) : '';
  const opfXml = await opfFile.async('string');
  const opfDoc = new DOMParser().parseFromString(opfXml, 'application/xml');

  const getMeta = (local: string) =>
    Array.from(opfDoc.getElementsByTagName('*')).find((el) => el.localName === local)?.textContent?.trim() || '';

  const title = getMeta('title') || file.name.replace(/\.epub$/i, '');
  const author = getMeta('creator') || '未知作者';

  const manifest = new Map<string, string>();
  Array.from(opfDoc.getElementsByTagName('*'))
    .filter((el) => el.localName === 'item')
    .forEach((item) => {
      const id = item.getAttribute('id');
      const href = item.getAttribute('href');
      if (id && href) manifest.set(id, resolveZipPath(opfDir, decodeURIComponent(href)));
    });

  const spineIds = Array.from(opfDoc.getElementsByTagName('*'))
    .filter((el) => el.localName === 'itemref')
    .map((el) => el.getAttribute('idref'))
    .filter((id): id is string => Boolean(id));

  const chapters: ParsedEpubChapter[] = [];
  for (let i = 0; i < Math.min(spineIds.length, 40); i++) {
    const chPath = manifest.get(spineIds[i]);
    if (!chPath) continue;
    const chFile = zip.file(chPath);
    if (!chFile) continue;
    const htmlStr = await chFile.async('string');
    const doc = new DOMParser().parseFromString(htmlStr, 'text/html');
    const hTitle = doc.querySelector('h1, h2, h3, title')?.textContent?.trim() || `第 ${chapters.length + 1} 章`;
    const pNodes = Array.from(doc.querySelectorAll('p, h1, h2, h3, li, blockquote'));
    const paragraphs = pNodes
      .map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim())
      .filter((t) => t.length > 0)
      .slice(0, 180);
    if (paragraphs.length) {
      chapters.push({ title: hTitle.slice(0, 60), paragraphs });
    }
  }

  return {
    kind: 'epub',
    epubInfo: { title, author, chapters },
  };
}

// ============================================================================
// MULTI-FORMAT ARCHIVE INSPECTION, EXTRACTION & COMPRESSION
// Supports: ZIP / 7Z / RAR (RAR4+RAR5) / TAR / TAR.GZ / TGZ / GZ / XZ / BZ2 / CAB / ISO
// ============================================================================
export async function inspectZipArchive(file: File, onProgress?: ParseProgressCallback): Promise<ParsedLocalContent> {
  const cacheKey = buildFileCacheKey(file, 'archive_v1');
  const cached = await getCachedParsedPayload<NonNullable<ParsedLocalContent['zipInfo']>>(cacheKey);
  if (cached) {
    onProgress?.(100, '已从缓存秒开归档目录');
    return {
      kind: 'zip',
      blobUrl: URL.createObjectURL(file),
      zipInfo: cached,
    };
  }

  onProgress?.(28, '正在扫描压缩归档目录结构…');
  const info = await inspectAnyArchive(file);
  void putCachedParsedPayload(cacheKey, info, info.entries.length * 160);
  onProgress?.(100, '归档目录扫描完成');
  return {
    kind: 'zip',
    blobUrl: URL.createObjectURL(file),
    zipInfo: info,
  };
}

export async function extractZipArchive(file: File, password?: string): Promise<ImportedLocalEntry[]> {
  return extractAnyArchive(file, password);
}

export async function extractSingleZipEntry(file: File, entryPath: string, password?: string): Promise<File> {
  return extractSingleAnyArchiveEntry(file, entryPath, password);
}

export interface ZipInputItem {
  path: string;
  file?: File | null;
  blob?: Blob | null;
  textContent?: string;
}

export async function createZipArchive(
  items: ZipInputItem[],
  options: { format?: ArchiveCreateFormat; password?: string; level?: number } = {}
): Promise<Blob> {
  return createAnyArchive(items, options);
}

// ============================================================================
// OFFICE PARSERS (.docx, .pptx, .xlsx)
// ============================================================================
function resolveZipPath(baseDir: string, target: string): string {
  const normalizedTarget = target.replace(/\\/g, '/');
  let decoded = normalizedTarget;
  try {
    decoded = decodeURIComponent(normalizedTarget);
  } catch {
    // keep raw if malformed escape
  }
  const cleanTarget = decoded.replace(/^\/+/, '');
  if (decoded.startsWith('/')) return cleanTarget;
  const parts = (baseDir ? baseDir.replace(/\\/g, '/').split('/') : []).filter(Boolean);
  for (const seg of cleanTarget.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return parts.join('/');
}

function buildZipLookup(zip: JSZip): Map<string, JSZip.JSZipObject> {
  const map = new Map<string, JSZip.JSZipObject>();
  for (const [k, obj] of Object.entries(zip.files)) {
    if (!obj.dir) {
      map.set(k.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase(), obj);
    }
  }
  return map;
}

function getZipFileCI(zip: JSZip, lookup: Map<string, JSZip.JSZipObject>, path: string): JSZip.JSZipObject | null {
  if (!path) return null;
  const norm = path.replace(/\\/g, '/').replace(/^\/+/, '');
  return zip.file(norm) || lookup.get(norm.toLowerCase()) || null;
}

function mimeFromExt(path: string): string {
  const ext = (path.split('.').pop() || '').toLowerCase();
  const map: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    bmp: 'image/bmp',
  };
  return map[ext] || 'application/octet-stream';
}

interface ParsedRelEntry {
  target: string;
  type: string;
  external: boolean;
}

async function parseRelsDetailed(
  zip: JSZip,
  lookup: Map<string, JSZip.JSZipObject>,
  relsPath: string,
  baseDir: string
): Promise<Map<string, ParsedRelEntry>> {
  const relsMap = new Map<string, ParsedRelEntry>();
  const relsFile = getZipFileCI(zip, lookup, relsPath);
  if (!relsFile) return relsMap;
  const xmlText = await relsFile.async('string');
  const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
  const relNodes = Array.from(doc.getElementsByTagName('*')).filter((el) => el.localName === 'Relationship');
  for (const rel of relNodes) {
    const id = rel.getAttribute('Id');
    const target = rel.getAttribute('Target');
    const type = rel.getAttribute('Type') || '';
    const external = (rel.getAttribute('TargetMode') || '').toLowerCase() === 'external';
    if (id && target) {
      relsMap.set(id, {
        target: external ? target : resolveZipPath(baseDir, target),
        type,
        external,
      });
    }
  }
  return relsMap;
}

async function parseRelsMap(zip: JSZip, relsPath: string, baseDir: string): Promise<Map<string, string>> {
  const lookup = buildZipLookup(zip);
  const detailed = await parseRelsDetailed(zip, lookup, relsPath, baseDir);
  const relsMap = new Map<string, string>();
  for (const [id, entry] of detailed.entries()) {
    if (!entry.external) relsMap.set(id, entry.target);
  }
  return relsMap;
}

async function parseDocx(file: File): Promise<ParsedLocalContent> {
  const buf = await file.arrayBuffer();
  const zip = await JSZip.loadAsync(buf);
  const docEntry = zip.file('word/document.xml');
  if (!docEntry) {
    return { kind: 'docx', error: '未能从该 DOCX 中找到正文内容（word/document.xml）' };
  }

  const rels = await parseRelsMap(zip, 'word/_rels/document.xml.rels', 'word');
  const imageUrlCache = new Map<string, string>();
  const getRelImageUrl = async (rId: string): Promise<string | null> => {
    const zipPath = rels.get(rId);
    if (!zipPath) return null;
    if (imageUrlCache.has(zipPath)) return imageUrlCache.get(zipPath) || null;
    const imgEntry = zip.file(zipPath);
    if (!imgEntry) return null;
    const ext = (zipPath.split('.').pop() || '').toLowerCase();
    if (!['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp'].includes(ext)) return null;
    const blob = await imgEntry.async('blob');
    const typedBlob = new Blob([blob], { type: mimeFromExt(zipPath) });
    const url = URL.createObjectURL(typedBlob);
    imageUrlCache.set(zipPath, url);
    return url;
  };

  const xmlText = await docEntry.async('string');
  const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
  const body = Array.from(doc.getElementsByTagName('*')).find((el) => el.localName === 'body');
  if (!body) return { kind: 'docx', docxBlocks: [], wordCount: 0 };

  const blocks: DocxBlock[] = [];
  let wordCount = 0;

  const extractParagraphText = (pNode: Element): string => {
    const texts: string[] = [];
    const walk = (node: Node) => {
      if (node.nodeType !== 1) return;
      const el = node as Element;
      if (el.localName === 't') {
        texts.push(el.textContent || '');
      } else if (el.localName === 'tab') {
        texts.push('    ');
      } else if (el.localName === 'br') {
        texts.push('\n');
      } else {
        for (let i = 0; i < el.childNodes.length; i++) walk(el.childNodes[i]);
      }
    };
    walk(pNode);
    return texts.join('').trim();
  };

  const children = Array.from(body.children);
  for (const child of children) {
    if (blocks.length > 600) break;
    if (child.localName === 'p') {
      const blips = Array.from(child.getElementsByTagName('*')).filter((el) => el.localName === 'blip');
      for (const blip of blips) {
        const embedId = blip.getAttribute('r:embed') || blip.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'embed');
        if (embedId) {
          const imgUrl = await getRelImageUrl(embedId);
          if (imgUrl) blocks.push({ type: 'image', src: imgUrl });
        }
      }

      const text = extractParagraphText(child);
      if (!text) continue;
      wordCount += text.replace(/\s+/g, '').length;

      const pStyleEl = Array.from(child.getElementsByTagName('*')).find((el) => el.localName === 'pStyle');
      const styleVal = (pStyleEl?.getAttribute('w:val') || pStyleEl?.getAttribute('val') || '').toLowerCase();
      const headingMatch = styleVal.match(/heading\s*([1-4])|^([1-4])$|标题\s*([1-4])/i);
      if (headingMatch || styleVal === 'title') {
        const lvl = styleVal === 'title' ? 1 : Number(headingMatch?.[1] || headingMatch?.[2] || headingMatch?.[3] || 2);
        blocks.push({ type: 'heading', level: Math.min(3, Math.max(1, lvl)), text });
      } else {
        blocks.push({ type: 'paragraph', text });
      }
    } else if (child.localName === 'tbl') {
      const trNodes = Array.from(child.children).filter((el) => el.localName === 'tr');
      const rows: string[][] = [];
      for (const tr of trNodes.slice(0, 100)) {
        const tcNodes = Array.from(tr.children).filter((el) => el.localName === 'tc');
        const cells = tcNodes.map((tc) => {
          const pNodes = Array.from(tc.getElementsByTagName('*')).filter((el) => el.localName === 'p');
          return pNodes.map(extractParagraphText).filter(Boolean).join(' ');
        });
        if (cells.length) rows.push(cells);
      }
      if (rows.length) blocks.push({ type: 'table', rows });
    }
  }

  return { kind: 'docx', docxBlocks: blocks, wordCount };
}

function directChildByLocal(parent: Element | null | undefined, localName: string): Element | null {
  if (!parent) return null;
  for (let i = 0; i < parent.children.length; i++) {
    if (parent.children[i].localName === localName) return parent.children[i];
  }
  return null;
}

function directChildrenByLocal(parent: Element | null | undefined, localName: string): Element[] {
  if (!parent) return [];
  const out: Element[] = [];
  for (let i = 0; i < parent.children.length; i++) {
    if (parent.children[i].localName === localName) out.push(parent.children[i]);
  }
  return out;
}

function getRelAttr(el: Element | null | undefined, attr: string): string | null {
  if (!el) return null;
  return (
    el.getAttribute(`r:${attr}`) ||
    el.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', attr) ||
    el.getAttribute(attr)
  );
}

const DEFAULT_PPT_THEME_COLORS: Record<string, string> = {
  dk1: '#1e293b',
  lt1: '#ffffff',
  dk2: '#334155',
  lt2: '#f1f5f9',
  tx1: '#1e293b',
  bg1: '#ffffff',
  tx2: '#475569',
  bg2: '#f1f5f9',
  accent1: '#2f54eb',
  accent2: '#ea580c',
  accent3: '#64748b',
  accent4: '#eab308',
  accent5: '#0ea5e9',
  accent6: '#16a34a',
  hlink: '#2563eb',
  folHlink: '#7c3aed',
};

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function applyColorModifiers(hex: string, colorEl: Element): string {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return hex;
  let r = parseInt(clean.slice(0, 2), 16);
  let g = parseInt(clean.slice(2, 4), 16);
  let b = parseInt(clean.slice(4, 6), 16);
  let alpha = 1;

  for (let i = 0; i < colorEl.children.length; i++) {
    const ch = colorEl.children[i];
    const val = Number(ch.getAttribute('val') || 0) / 100000;
    if (ch.localName === 'alpha' && val > 0 && val <= 1) {
      alpha = val;
    } else if (ch.localName === 'tint' && val > 0 && val <= 1) {
      r = r * val + 255 * (1 - val);
      g = g * val + 255 * (1 - val);
      b = b * val + 255 * (1 - val);
    } else if (ch.localName === 'shade' && val > 0 && val <= 1) {
      r = r * val;
      g = g * val;
      b = b * val;
    } else if (ch.localName === 'lumMod' && val > 0) {
      r = r * val;
      g = g * val;
      b = b * val;
    } else if (ch.localName === 'lumOff' && val !== 0) {
      r = r + 255 * val;
      g = g + 255 * val;
      b = b + 255 * val;
    }
  }
  const rr = clampByte(r);
  const gg = clampByte(g);
  const bb = clampByte(b);
  if (alpha < 0.99) {
    return `rgba(${rr}, ${gg}, ${bb}, ${alpha.toFixed(2)})`;
  }
  return `#${rr.toString(16).padStart(2, '0')}${gg.toString(16).padStart(2, '0')}${bb.toString(16).padStart(2, '0')}`;
}

function resolveDrawingColor(container: Element | null | undefined, themeColors: Record<string, string>): string | undefined {
  if (!container) return undefined;
  const srgb = directChildByLocal(container, 'srgbClr');
  if (srgb) {
    const val = (srgb.getAttribute('val') || '').trim();
    if (/^[0-9a-fA-F]{6}$/.test(val)) return applyColorModifiers(`#${val}`, srgb);
  }
  const scheme = directChildByLocal(container, 'schemeClr');
  if (scheme) {
    const key = (scheme.getAttribute('val') || '').trim();
    const base = themeColors[key] || DEFAULT_PPT_THEME_COLORS[key];
    if (base) return applyColorModifiers(base, scheme);
  }
  const sys = directChildByLocal(container, 'sysClr');
  if (sys) {
    const last = (sys.getAttribute('lastClr') || '').trim();
    if (/^[0-9a-fA-F]{6}$/.test(last)) return applyColorModifiers(`#${last}`, sys);
  }
  return undefined;
}

function resolveFillCss(
  parent: Element | null | undefined,
  themeColors: Record<string, string>
): { bg?: string; gradient?: string; noFill?: boolean } {
  if (!parent) return {};
  if (directChildByLocal(parent, 'noFill')) return { noFill: true };
  const solid = directChildByLocal(parent, 'solidFill');
  if (solid) {
    const c = resolveDrawingColor(solid, themeColors);
    if (c) return { bg: c };
  }
  const grad = directChildByLocal(parent, 'gradFill');
  if (grad) {
    const gsLst = directChildByLocal(grad, 'gsLst');
    const stops = directChildrenByLocal(gsLst, 'gs')
      .map((gs) => {
        const pos = Math.max(0, Math.min(100, Number(gs.getAttribute('pos') || 0) / 1000));
        const col = resolveDrawingColor(gs, themeColors);
        return col ? `${col} ${pos.toFixed(0)}%` : null;
      })
      .filter((s): s is string => Boolean(s));
    if (stops.length >= 2) {
      const lin = directChildByLocal(grad, 'lin');
      const angDeg = lin ? Math.round((Number(lin.getAttribute('ang') || 0) / 60000 + 90) % 360) : 135;
      return { gradient: `linear-gradient(${angDeg}deg, ${stops.join(', ')})` };
    }
  }
  return {};
}

interface PptxBoxEmu {
  x: number;
  y: number;
  cx: number;
  cy: number;
  rotDeg: number;
  flipH: boolean;
  flipV: boolean;
}

function parseXfrmEmu(xfrm: Element | null | undefined): PptxBoxEmu | null {
  if (!xfrm) return null;
  const off = directChildByLocal(xfrm, 'off');
  const ext = directChildByLocal(xfrm, 'ext');
  if (!off || !ext) return null;
  const x = Number(off.getAttribute('x'));
  const y = Number(off.getAttribute('y'));
  const cx = Number(ext.getAttribute('cx'));
  const cy = Number(ext.getAttribute('cy'));
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(cx) || !Number.isFinite(cy)) return null;
  const rotRaw = Number(xfrm.getAttribute('rot') || 0);
  return {
    x,
    y,
    cx,
    cy,
    rotDeg: Number.isFinite(rotRaw) ? rotRaw / 60000 : 0,
    flipH: xfrm.getAttribute('flipH') === '1',
    flipV: xfrm.getAttribute('flipV') === '1',
  };
}

interface PlaceholderTemplate {
  box: PptxBoxEmu | null;
  defaultFontSizePt?: number;
  defaultColor?: string;
  defaultBold?: boolean;
  defaultAlign?: 'left' | 'center' | 'right' | 'justify';
}

function parsePlaceholderMap(xmlDoc: Document, themeColors: Record<string, string>): Map<string, PlaceholderTemplate> {
  const map = new Map<string, PlaceholderTemplate>();
  const shapes = Array.from(xmlDoc.getElementsByTagName('*')).filter((el) => el.localName === 'sp');
  for (const sp of shapes) {
    const ph = Array.from(sp.getElementsByTagName('*')).find((el) => el.localName === 'ph');
    if (!ph) continue;
    const type = (ph.getAttribute('type') || '').toLowerCase();
    const idx = ph.getAttribute('idx') || '';
    const spPr = directChildByLocal(sp, 'spPr');
    const box = parseXfrmEmu(directChildByLocal(spPr, 'xfrm'));

    // Grab default font size / color from lstStyle lvl1pPr if present
    let defaultFontSizePt: number | undefined;
    let defaultColor: string | undefined;
    let defaultBold: boolean | undefined;
    let defaultAlign: 'left' | 'center' | 'right' | 'justify' | undefined;
    const txBody = directChildByLocal(sp, 'txBody');
    const lstStyle = directChildByLocal(txBody, 'lstStyle');
    const lvl1 = directChildByLocal(lstStyle, 'lvl1pPr');
    if (lvl1) {
      const algn = lvl1.getAttribute('algn');
      if (algn === 'ctr') defaultAlign = 'center';
      else if (algn === 'r') defaultAlign = 'right';
      else if (algn === 'just') defaultAlign = 'justify';
      const defRPr = directChildByLocal(lvl1, 'defRPr');
      if (defRPr) {
        const sz = Number(defRPr.getAttribute('sz') || 0);
        if (sz > 0) defaultFontSizePt = sz / 100;
        if (defRPr.getAttribute('b') === '1') defaultBold = true;
        defaultColor = resolveDrawingColor(directChildByLocal(defRPr, 'solidFill'), themeColors);
      }
    }

    const tpl: PlaceholderTemplate = { box, defaultFontSizePt, defaultColor, defaultBold, defaultAlign };
    if (idx) map.set(`idx:${idx}`, tpl);
    if (type) map.set(`type:${type}`, tpl);
    if (type && idx) map.set(`${type}:${idx}`, tpl);
  }
  return map;
}

function mapPptxAlign(algn: string | null): 'left' | 'center' | 'right' | 'justify' | undefined {
  if (algn === 'ctr') return 'center';
  if (algn === 'r') return 'right';
  if (algn === 'just') return 'justify';
  if (algn === 'l') return 'left';
  return undefined;
}

/**
 * Legacy binary .ppt (OLE2 Compound Binary) extractor:
 * Extracts embedded PNG/JPEG pictures + UTF-16LE / ASCII PowerPoint text atoms
 * so Office 97-2003 .ppt decks still render meaningful slides in-browser.
 */
async function parseLegacyPpt(file: File, buf: ArrayBuffer): Promise<ParsedLocalContent> {
  const bytes = new Uint8Array(buf);
  const embeddedPngs = extractEmbeddedPngs(bytes, 40, Math.min(bytes.length, 32 * 1024 * 1024));

  // Also extract embedded JPEG streams (FFD8FF .. FFD9)
  const embeddedImgs: string[] = [...embeddedPngs];
  const scanLen = Math.min(bytes.length, 32 * 1024 * 1024);
  for (let i = 0; i < scanLen - 12 && embeddedImgs.length < 48; i++) {
    if (bytes[i] === 0xff && bytes[i + 1] === 0xd8 && bytes[i + 2] === 0xff && (bytes[i + 3] === 0xe0 || bytes[i + 3] === 0xe1 || bytes[i + 3] === 0xdb)) {
      let end = -1;
      const maxEnd = Math.min(scanLen, i + 4 * 1024 * 1024);
      for (let j = i + 4; j < maxEnd - 1; j++) {
        if (bytes[j] === 0xff && bytes[j + 1] === 0xd9) {
          end = j + 2;
          break;
        }
      }
      if (end > i + 1200) {
        embeddedImgs.push(URL.createObjectURL(new Blob([bytes.slice(i, end)], { type: 'image/jpeg' })));
        i = end;
      }
    }
  }

  // Scan PowerPoint binary record headers for TextCharsAtom (0x0FA0, UTF-16LE) and TextBytesAtom (0x0FA8, Latin1)
  const view = new DataView(buf);
  const textBlocks: string[] = [];
  const seenTexts = new Set<string>();
  const td16 = new TextDecoder('utf-16le', { fatal: false });
  const td8 = new TextDecoder('latin1', { fatal: false });

  for (let i = 0; i <= bytes.length - 8 && textBlocks.length < 300; i += 2) {
    const recVerInst = view.getUint16(i, true);
    if ((recVerInst & 0x0f) !== 0x00) continue;
    const recType = view.getUint16(i + 2, true);
    if (recType !== 0x0fa0 && recType !== 0x0fa8) continue;
    const recLen = view.getUint32(i + 4, true);
    if (recLen < 2 || recLen > 65536 || i + 8 + recLen > bytes.length) continue;

    let decoded = '';
    if (recType === 0x0fa0 && recLen % 2 === 0) {
      decoded = td16.decode(bytes.subarray(i + 8, i + 8 + recLen));
    } else if (recType === 0x0fa8) {
      decoded = td8.decode(bytes.subarray(i + 8, i + 8 + recLen));
    }
    const cleaned = decoded
      .replace(/\r/g, '\n')
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\uFFFD]/g, '')
      .trim();
    if (cleaned.length >= 2 && /[A-Za-z0-9\u4e00-\u9fa5]/.test(cleaned) && !seenTexts.has(cleaned)) {
      seenTexts.add(cleaned);
      textBlocks.push(cleaned);
      i += 6 + recLen;
    }
  }

  if (!textBlocks.length && !embeddedImgs.length) {
    return {
      kind: 'pptx',
      error: '该旧版二进制 .ppt 文件未提取到可展示的文本或图片（可能已加密），建议另存为 .pptx 或 .pdf 后预览',
    };
  }

  // Group extracted text blocks and images into readable slides
  const slides: ParsedPptxSlide[] = [];
  const totalPages = Math.max(1, Math.min(40, Math.max(Math.ceil(textBlocks.length / 4), embeddedImgs.length ? Math.ceil(embeddedImgs.length / 2) : 1)));
  const textsPerPage = Math.max(1, Math.ceil(textBlocks.length / totalPages));
  const imgsPerPage = Math.max(1, Math.ceil(embeddedImgs.length / totalPages));

  for (let p = 0; p < totalPages; p++) {
    const chunkTexts = textBlocks.slice(p * textsPerPage, (p + 1) * textsPerPage);
    const lines = chunkTexts.flatMap((t) => t.split('\n').map((s) => s.trim()).filter(Boolean));
    const chunkImgs = embeddedImgs.slice(p * imgsPerPage, (p + 1) * imgsPerPage);
    if (!lines.length && !chunkImgs.length) continue;
    const title = lines.length && lines[0].length <= 54 ? lines.shift()! : `第 ${slides.length + 1} 页`;
    slides.push({
      index: slides.length + 1,
      title,
      paragraphs: lines,
      images: chunkImgs,
      widthPt: 960,
      heightPt: 540,
      isLegacyExtracted: true,
    });
  }

  return {
    kind: 'pptx',
    slides: slides.length
      ? slides
      : [{ index: 1, title: file.name, paragraphs: textBlocks, images: embeddedImgs, widthPt: 960, heightPt: 540, isLegacyExtracted: true }],
  };
}

async function parsePptx(file: File): Promise<ParsedLocalContent> {
  const buf = await file.arrayBuffer();
  const header = new Uint8Array(buf, 0, Math.min(8, buf.byteLength));
  const isZipMagic = header.length >= 4 && header[0] === 0x50 && header[1] === 0x4b && header[2] === 0x03 && header[3] === 0x04;
  const isOleMagic = header.length >= 4 && header[0] === 0xd0 && header[1] === 0xcf && header[2] === 0x11 && header[3] === 0xe0;

  if (isOleMagic || (!isZipMagic && /\.pps?$|\.ppt$/i.test(file.name))) {
    return await parseLegacyPpt(file, buf);
  }

  const zip = await JSZip.loadAsync(buf);
  const zipLookup = buildZipLookup(zip);

  // 1. Parse theme colors from ppt/theme/theme1.xml (or first theme*.xml)
  const themeColors: Record<string, string> = { ...DEFAULT_PPT_THEME_COLORS };
  const themeKey =
    (getZipFileCI(zip, zipLookup, 'ppt/theme/theme1.xml') ? 'ppt/theme/theme1.xml' : null) ||
    Object.keys(zip.files).find((p) => /^ppt\/theme\/theme\d+\.xml$/i.test(p)) ||
    null;
  if (themeKey) {
    const themeFile = getZipFileCI(zip, zipLookup, themeKey);
    if (themeFile) {
      try {
        const themeXml = await themeFile.async('string');
        const themeDoc = new DOMParser().parseFromString(themeXml, 'application/xml');
        const clrScheme = Array.from(themeDoc.getElementsByTagName('*')).find((el) => el.localName === 'clrScheme');
        if (clrScheme) {
          for (let i = 0; i < clrScheme.children.length; i++) {
            const node = clrScheme.children[i];
            const col = resolveDrawingColor(node, themeColors);
            if (col) themeColors[node.localName] = col;
          }
          if (themeColors.dk1) themeColors.tx1 = themeColors.dk1;
          if (themeColors.lt1) themeColors.bg1 = themeColors.lt1;
          if (themeColors.dk2) themeColors.tx2 = themeColors.dk2;
          if (themeColors.lt2) themeColors.bg2 = themeColors.lt2;
        }
      } catch {
        // fallback to default theme colors
      }
    }
  }

  // 2. Parse presentation.xml -> slide order & real slide dimensions (EMU)
  let slideCx = 12192000; // 16:9 default (960pt)
  let slideCy = 6858000; // 540pt
  const slidePaths: string[] = [];
  const presEntry = getZipFileCI(zip, zipLookup, 'ppt/presentation.xml');
  if (presEntry) {
    const presRels = await parseRelsDetailed(zip, zipLookup, 'ppt/_rels/presentation.xml.rels', 'ppt');
    const presXml = await presEntry.async('string');
    const presDoc = new DOMParser().parseFromString(presXml, 'application/xml');
    const sldSz = Array.from(presDoc.getElementsByTagName('*')).find((el) => el.localName === 'sldSz');
    if (sldSz) {
      const cx = Number(sldSz.getAttribute('cx'));
      const cy = Number(sldSz.getAttribute('cy'));
      if (Number.isFinite(cx) && cx > 100000 && Number.isFinite(cy) && cy > 100000) {
        slideCx = cx;
        slideCy = cy;
      }
    }
    const sldIds = Array.from(presDoc.getElementsByTagName('*')).filter((el) => el.localName === 'sldId');
    for (const sldId of sldIds) {
      const rId = getRelAttr(sldId, 'id');
      const rel = rId ? presRels.get(rId) : null;
      if (rel && !rel.external && getZipFileCI(zip, zipLookup, rel.target)) {
        slidePaths.push(rel.target);
      }
    }
  }

  if (!slidePaths.length) {
    const fallback = Object.keys(zip.files)
      .filter((p) => /^ppt\/slides\/slide\d+\.xml$/i.test(p.replace(/\\/g, '/')))
      .sort((a, b) => {
        const na = Number(a.match(/slide(\d+)\.xml/i)?.[1] || 0);
        const nb = Number(b.match(/slide(\d+)\.xml/i)?.[1] || 0);
        return na - nb;
      });
    slidePaths.push(...fallback);
  }

  if (!slidePaths.length) {
    return { kind: 'pptx', error: '未能从该 PPTX 中解析到幻灯片页面' };
  }

  const widthPt = Math.round((slideCx / 12700) * 10) / 10;
  const heightPt = Math.round((slideCy / 12700) * 10) / 10;

  const imageUrlCache = new Map<string, string>();
  const resolveImageUrl = async (imgPath: string | undefined): Promise<string | null> => {
    if (!imgPath) return null;
    const normKey = imgPath.replace(/\\/g, '/').toLowerCase();
    if (imageUrlCache.has(normKey)) return imageUrlCache.get(normKey)!;
    const imgFile = getZipFileCI(zip, zipLookup, imgPath);
    if (!imgFile) return null;
    const ext = (imgPath.split('.').pop() || '').toLowerCase();
    if (!['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp'].includes(ext)) return null;
    const blob = await imgFile.async('blob');
    const typed = new Blob([blob], { type: mimeFromExt(imgPath) });
    const url = URL.createObjectURL(typed);
    imageUrlCache.set(normKey, url);
    return url;
  };

  interface MasterTxStyleDefaults {
    title?: { fontSizePt?: number; color?: string; bold?: boolean; align?: 'left' | 'center' | 'right' | 'justify' };
    body?: { fontSizePt?: number; color?: string; bold?: boolean; align?: 'left' | 'center' | 'right' | 'justify' };
    other?: { fontSizePt?: number; color?: string; bold?: boolean; align?: 'left' | 'center' | 'right' | 'justify' };
  }

  interface LayoutCacheEntry {
    placeholders: Map<string, PlaceholderTemplate>;
    txStyles: MasterTxStyleDefaults;
    bgElements: ParsedPptxElement[];
    bgColor?: string;
    bgGradient?: string;
    bgImage?: string;
  }
  const layoutMasterCache = new Map<string, LayoutCacheEntry>();

  const parseSrcRectCrop = (blipFill: Element | null | undefined): { l: number; t: number; r: number; b: number } | undefined => {
    if (!blipFill) return undefined;
    const srcRect = directChildByLocal(blipFill, 'srcRect');
    if (!srcRect) return undefined;
    const l = Number(srcRect.getAttribute('l') || 0) / 100000;
    const t = Number(srcRect.getAttribute('t') || 0) / 100000;
    const r = Number(srcRect.getAttribute('r') || 0) / 100000;
    const b = Number(srcRect.getAttribute('b') || 0) / 100000;
    if (!Number.isFinite(l) || !Number.isFinite(t) || !Number.isFinite(r) || !Number.isFinite(b)) return undefined;
    if (Math.abs(l) < 0.001 && Math.abs(t) < 0.001 && Math.abs(r) < 0.001 && Math.abs(b) < 0.001) return undefined;
    if (1 - l - r <= 0.02 || 1 - t - b <= 0.02) return undefined;
    return { l, t, r, b };
  };

  const parseMasterTxStyles = (xmlDoc: Document): MasterTxStyleDefaults => {
    const out: MasterTxStyleDefaults = {};
    const txStylesEl = Array.from(xmlDoc.getElementsByTagName('*')).find((el) => el.localName === 'txStyles');
    if (!txStylesEl) return out;
    const readStyleNode = (nodeName: string) => {
      const node = directChildByLocal(txStylesEl, nodeName);
      if (!node) return undefined;
      const lvl1 = directChildByLocal(node, 'lvl1pPr') || directChildByLocal(node, 'defPPr');
      if (!lvl1) return undefined;
      const align = mapPptxAlign(lvl1.getAttribute('algn'));
      const defRPr = directChildByLocal(lvl1, 'defRPr');
      const szRaw = Number(defRPr?.getAttribute('sz') || 0);
      const fontSizePt = szRaw > 0 ? szRaw / 100 : undefined;
      const bold = defRPr?.getAttribute('b') === '1' ? true : undefined;
      const color = resolveDrawingColor(directChildByLocal(defRPr, 'solidFill'), themeColors);
      return { fontSizePt, color, bold, align };
    };
    out.title = readStyleNode('titleStyle');
    out.body = readStyleNode('bodyStyle');
    out.other = readStyleNode('otherStyle');
    return out;
  };

  const extractBackgroundFromDoc = async (
    xmlDoc: Document,
    rels: Map<string, ParsedRelEntry>
  ): Promise<{ bgColor?: string; bgGradient?: string; bgImage?: string }> => {
    const cSld = Array.from(xmlDoc.getElementsByTagName('*')).find((el) => el.localName === 'cSld');
    const bg = directChildByLocal(cSld, 'bg');
    if (!bg) return {};
    const bgPr = directChildByLocal(bg, 'bgPr');
    if (bgPr) {
      const blipFill = directChildByLocal(bgPr, 'blipFill');
      if (blipFill) {
        const blip = directChildByLocal(blipFill, 'blip');
        const embedId = getRelAttr(blip, 'embed');
        const rel = embedId ? rels.get(embedId) : null;
        if (rel && !rel.external) {
          const url = await resolveImageUrl(rel.target);
          if (url) return { bgImage: url };
        }
      }
      const fill = resolveFillCss(bgPr, themeColors);
      if (fill.bg) return { bgColor: fill.bg };
      if (fill.gradient) return { bgGradient: fill.gradient };
    }
    const bgRef = directChildByLocal(bg, 'bgRef');
    if (bgRef) {
      const col = resolveDrawingColor(bgRef, themeColors);
      if (col) return { bgColor: col };
    }
    return {};
  };

  interface CoordTransform {
    tx: (emuX: number) => number;
    ty: (emuY: number) => number;
    tw: (emuW: number) => number;
    th: (emuH: number) => number;
  }

  const rootTransform: CoordTransform = {
    tx: (x) => (x / slideCx) * 100,
    ty: (y) => (y / slideCy) * 100,
    tw: (w) => (w / slideCx) * 100,
    th: (h) => (h / slideCy) * 100,
  };

  interface WalkOptions {
    relsMap: Map<string, ParsedRelEntry>;
    layoutInfo: LayoutCacheEntry;
    elements: ParsedPptxElement[];
    images: string[];
    seenSlideImgs: Set<string>;
    paragraphs: string[];
    onTitle?: (t: string) => void;
    skipPlaceholders?: boolean;
    fromMaster?: boolean;
  }

  const walkShapeTree = async (
    container: Element,
    xform: CoordTransform,
    opts: WalkOptions,
    depth: number
  ): Promise<void> => {
    if (depth > 8) return;
    for (let i = 0; i < container.children.length; i++) {
      const node = container.children[i];
      const tag = node.localName;

      // Unwrap mc:AlternateContent cleanly (try Fallback first; if empty, try Choice)
      if (tag === 'AlternateContent') {
        const choice = directChildByLocal(node, 'Choice');
        const fallback = directChildByLocal(node, 'Fallback');
        const beforeCount = opts.elements.length;
        if (fallback) await walkShapeTree(fallback, xform, opts, depth + 1);
        if (opts.elements.length === beforeCount && choice) {
          await walkShapeTree(choice, xform, opts, depth + 1);
        }
        continue;
      }

      // Recursive Group Shape (p:grpSp)
      if (tag === 'grpSp') {
        const grpSpPr = directChildByLocal(node, 'grpSpPr');
        const grpXfrm = directChildByLocal(grpSpPr, 'xfrm');
        const gBox = parseXfrmEmu(grpXfrm);
        const chOff = directChildByLocal(grpXfrm, 'chOff');
        const chExt = directChildByLocal(grpXfrm, 'chExt');
        let childTransform = xform;
        if (gBox && chOff && chExt) {
          const cox = Number(chOff.getAttribute('x') || 0);
          const coy = Number(chOff.getAttribute('y') || 0);
          const cex = Math.max(1, Number(chExt.getAttribute('cx') || gBox.cx || 1));
          const cey = Math.max(1, Number(chExt.getAttribute('cy') || gBox.cy || 1));
          childTransform = {
            tx: (x) => xform.tx(gBox.x + ((x - cox) / cex) * gBox.cx),
            ty: (y) => xform.ty(gBox.y + ((y - coy) / cey) * gBox.cy),
            tw: (w) => xform.tw((w / cex) * gBox.cx),
            th: (h) => xform.th((h / cey) * gBox.cy),
          };
        }
        await walkShapeTree(node, childTransform, opts, depth + 1);
        continue;
      }

      // Picture (p:pic)
      if (tag === 'pic') {
        if (opts.skipPlaceholders) {
          const nvPr = Array.from(node.getElementsByTagName('*')).find((e) => e.localName === 'nvPr');
          if (directChildByLocal(nvPr, 'ph')) continue;
        }
        const blipFill = directChildByLocal(node, 'blipFill');
        const blip = blipFill ? Array.from(blipFill.getElementsByTagName('*')).find((e) => e.localName === 'blip') : null;
        const embedId = getRelAttr(blip, 'embed');
        const rel = embedId ? opts.relsMap.get(embedId) : null;
        if (rel && !rel.external) {
          const url = await resolveImageUrl(rel.target);
          if (url) {
            if (!opts.fromMaster && !opts.seenSlideImgs.has(rel.target.toLowerCase())) {
              opts.seenSlideImgs.add(rel.target.toLowerCase());
              opts.images.push(url);
            }
            const spPr = directChildByLocal(node, 'spPr');
            const box = parseXfrmEmu(directChildByLocal(spPr, 'xfrm'));
            if (box && box.cx > 0 && box.cy > 0) {
              const prst = directChildByLocal(spPr, 'prstGeom')?.getAttribute('prst') || '';
              const borderRadius = prst === 'ellipse' || prst === 'oval' ? '50%' : prst.startsWith('round') ? '8px' : undefined;
              const crop = parseSrcRectCrop(blipFill);
              const lnEl = directChildByLocal(spPr, 'ln');
              let borderColor: string | undefined;
              let borderWidthPt: number | undefined;
              if (lnEl && !directChildByLocal(lnEl, 'noFill')) {
                borderColor = resolveDrawingColor(directChildByLocal(lnEl, 'solidFill'), themeColors);
                const wEmu = Number(lnEl.getAttribute('w') || 12700);
                borderWidthPt = Math.max(0.5, Math.min(8, wEmu / 12700));
              }
              opts.elements.push({
                kind: 'image',
                x: xform.tx(box.x),
                y: xform.ty(box.y),
                w: xform.tw(box.cx),
                h: xform.th(box.cy),
                rotation: Math.abs(box.rotDeg) > 0.2 ? box.rotDeg : undefined,
                flipH: box.flipH || undefined,
                flipV: box.flipV || undefined,
                borderRadius,
                borderColor,
                borderWidthPt,
                crop,
                fromMaster: opts.fromMaster,
                src: url,
              });
            }
          }
        }
        continue;
      }

      // Shape / TextBox (p:sp) & Connectors (p:cxnSp)
      if (tag === 'sp' || tag === 'cxnSp') {
        const nvPr = Array.from(node.getElementsByTagName('*')).find((e) => e.localName === 'nvPr');
        const phEl = directChildByLocal(nvPr, 'ph');
        if (opts.skipPlaceholders && phEl) continue;

        const phType = (phEl?.getAttribute('type') || '').toLowerCase();
        const phIdx = phEl?.getAttribute('idx') || '';
        const isTitleShape = phType === 'title' || phType === 'ctrtitle';
        const isSubTitle = phType === 'subtitle';
        const isSlideMetaPh = phType === 'sldnum' || phType === 'dt' || phType === 'ftr';

        const phTpl =
          (phType && phIdx ? opts.layoutInfo.placeholders.get(`${phType}:${phIdx}`) : undefined) ||
          (phIdx ? opts.layoutInfo.placeholders.get(`idx:${phIdx}`) : undefined) ||
          (phType ? opts.layoutInfo.placeholders.get(`type:${phType}`) : undefined);

        const spPr = directChildByLocal(node, 'spPr');
        const box = parseXfrmEmu(directChildByLocal(spPr, 'xfrm')) || phTpl?.box || null;
        const prst = directChildByLocal(spPr, 'prstGeom')?.getAttribute('prst') || '';

        const lnEl = directChildByLocal(spPr, 'ln');
        const styleEl = directChildByLocal(node, 'style');
        let borderColor: string | undefined;
        let borderWidthPt: number | undefined;
        let lineDash: string | undefined;
        const lnNoFill = Boolean(lnEl && directChildByLocal(lnEl, 'noFill'));
        if (lnEl && !lnNoFill) {
          borderColor = resolveDrawingColor(directChildByLocal(lnEl, 'solidFill'), themeColors);
          const wEmu = Number(lnEl.getAttribute('w') || 12700);
          borderWidthPt = Math.max(0.5, Math.min(8, wEmu / 12700));
          const dashVal = directChildByLocal(lnEl, 'prstDash')?.getAttribute('val') || '';
          if (dashVal && dashVal !== 'solid') lineDash = dashVal;
        }
        if (!borderColor && !lnNoFill && styleEl) {
          const lnRef = directChildByLocal(styleEl, 'lnRef');
          if (lnRef && Number(lnRef.getAttribute('idx') || 0) > 0) {
            borderColor = resolveDrawingColor(lnRef, themeColors);
            borderWidthPt = borderWidthPt || 1;
          }
        }

        // Dedicated crisp SVG line/connector handling (avoids hollow 4-border boxes on 0-height/0-width dividers!)
        const isLineShape =
          tag === 'cxnSp' ||
          prst === 'line' ||
          prst.toLowerCase().includes('connector') ||
          (box !== null && ((box.cx > 0 && box.cy === 0) || (box.cy > 0 && box.cx === 0)));
        if (isLineShape && box && (box.cx > 0 || box.cy > 0)) {
          if (borderColor) {
            opts.elements.push({
              kind: 'line',
              x: xform.tx(box.x),
              y: xform.ty(box.y),
              w: xform.tw(box.cx),
              h: xform.th(box.cy),
              rotation: Math.abs(box.rotDeg) > 0.2 ? box.rotDeg : undefined,
              flipH: box.flipH || undefined,
              flipV: box.flipV || undefined,
              lineColor: borderColor,
              lineWidthPt: borderWidthPt || 1,
              lineDash,
              fromMaster: opts.fromMaster,
            });
          }
          continue;
        }

        // Shape fill (solid/gradient or picture fill)
        let shapeImgUrl: string | null = null;
        let shapeImgCrop: { l: number; t: number; r: number; b: number } | undefined;
        const spBlipFill = directChildByLocal(spPr, 'blipFill');
        if (spBlipFill) {
          const blip = Array.from(spBlipFill.getElementsByTagName('*')).find((e) => e.localName === 'blip');
          const embedId = getRelAttr(blip, 'embed');
          const rel = embedId ? opts.relsMap.get(embedId) : null;
          if (rel && !rel.external) {
            shapeImgUrl = await resolveImageUrl(rel.target);
            shapeImgCrop = parseSrcRectCrop(spBlipFill);
            if (!opts.fromMaster && shapeImgUrl && !opts.seenSlideImgs.has(rel.target.toLowerCase())) {
              opts.seenSlideImgs.add(rel.target.toLowerCase());
              opts.images.push(shapeImgUrl);
            }
          }
        }

        const fillInfo = resolveFillCss(spPr, themeColors);
        let bgCss = fillInfo.bg || fillInfo.gradient;
        if (!bgCss && !fillInfo.noFill && styleEl) {
          const fillRef = directChildByLocal(styleEl, 'fillRef');
          if (fillRef && Number(fillRef.getAttribute('idx') || 0) > 0) {
            bgCss = resolveDrawingColor(fillRef, themeColors);
          }
        }

        // Font color fallback from p:style > a:fontRef (critical for light text on dark cards!)
        const styleFontColor = styleEl
          ? resolveDrawingColor(directChildByLocal(styleEl, 'fontRef'), themeColors)
          : undefined;

        const borderRadius =
          prst === 'ellipse' || prst === 'oval'
            ? '50%'
            : prst.startsWith('round')
              ? '8px'
              : undefined;

        // Parse text body paragraphs, bodyPr insets/autofit, & inline runs
        const txBody = directChildByLocal(node, 'txBody');
        const bodyPr = directChildByLocal(txBody, 'bodyPr');
        const anchorAttr = bodyPr?.getAttribute('anchor');
        const vAlign: 'top' | 'middle' | 'bottom' =
          anchorAttr === 'ctr' ? 'middle' : anchorAttr === 'b' ? 'bottom' : isTitleShape ? 'middle' : 'top';
        const noWrap = bodyPr?.getAttribute('wrap') === 'none' || undefined;

        const normAutofit = directChildByLocal(bodyPr, 'normAutofit');
        const fontScaleRaw = Number(normAutofit?.getAttribute('fontScale') || 100000);
        const fontScale = Number.isFinite(fontScaleRaw) && fontScaleRaw > 10000 && fontScaleRaw <= 100000 ? fontScaleRaw / 100000 : 1;

        const readInsPt = (attr: string, defPt: number) => {
          const raw = bodyPr?.getAttribute(attr);
          if (raw === null || raw === undefined || raw === '') return defPt;
          const n = Number(raw);
          return Number.isFinite(n) && n >= 0 ? Math.min(36, n / 12700) : defPt;
        };
        const padL = readInsPt('lIns', 5.4);
        const padR = readInsPt('rIns', 5.4);
        const padT = readInsPt('tIns', 2.8);
        const padB = readInsPt('bIns', 2.8);

        const masterTxDef = isTitleShape
          ? opts.layoutInfo.txStyles.title
          : phType === 'body' || isSubTitle
            ? opts.layoutInfo.txStyles.body
            : opts.layoutInfo.txStyles.other;

        const parsedParas: ParsedPptxParagraph[] = [];
        const pNodes = directChildrenByLocal(txBody, 'p');
        const defaultFontPt =
          phTpl?.defaultFontSizePt ?? masterTxDef?.fontSizePt ?? (isTitleShape ? 32 : isSubTitle ? 20 : isSlideMetaPh ? 11 : 16);
        const defaultColor = phTpl?.defaultColor || styleFontColor || masterTxDef?.color;

        let autoNumIdx = 1;
        for (const pNode of pNodes) {
          const pPr = directChildByLocal(pNode, 'pPr');
          const lvl = Number(pPr?.getAttribute('lvl') || 0);
          const align =
            mapPptxAlign(pPr?.getAttribute('algn') || null) ||
            phTpl?.defaultAlign ||
            masterTxDef?.align ||
            (phType === 'ctrtitle' || isSubTitle ? 'center' : 'left');
          const buNone = directChildByLocal(pPr, 'buNone');
          const buChar = directChildByLocal(pPr, 'buChar')?.getAttribute('char');
          const buAuto = directChildByLocal(pPr, 'buAutoNum');
          const bullet = buNone
            ? undefined
            : buChar
              ? buChar
              : buAuto
                ? `${autoNumIdx++}.`
                : undefined;

          const defRPr = directChildByLocal(pPr, 'defRPr');
          const pDefSz = Number(defRPr?.getAttribute('sz') || 0);
          const pDefFontPt = (pDefSz > 0 ? pDefSz / 100 : defaultFontPt) * fontScale;
          const pDefColor = resolveDrawingColor(directChildByLocal(defRPr, 'solidFill'), themeColors) || defaultColor;

          const runs: ParsedPptxRun[] = [];
          let linePlain = '';
          for (let ri = 0; ri < pNode.children.length; ri++) {
            const rc = pNode.children[ri];
            if (rc.localName === 'r' || rc.localName === 'fld') {
              const tEl = directChildByLocal(rc, 't');
              const txt = tEl?.textContent || '';
              if (!txt) continue;
              const rPr = directChildByLocal(rc, 'rPr');
              const szRaw = Number(rPr?.getAttribute('sz') || 0);
              const fontSizePt = (szRaw > 0 ? (szRaw / 100) * fontScale : pDefFontPt);
              const bAttr = rPr?.getAttribute('b');
              const bold = bAttr === '1' || (bAttr !== '0' && (phTpl?.defaultBold || masterTxDef?.bold || isTitleShape));
              const italic = rPr?.getAttribute('i') === '1';
              const uAttr = rPr?.getAttribute('u');
              const underline = Boolean(uAttr && uAttr !== 'none');
              const color = resolveDrawingColor(directChildByLocal(rPr, 'solidFill'), themeColors) || pDefColor;
              runs.push({ text: txt, fontSizePt, bold, italic, underline, color });
              linePlain += txt;
            } else if (rc.localName === 'br') {
              runs.push({ text: '\n', fontSizePt: pDefFontPt });
              linePlain += '\n';
            }
          }

          const trimmedLine = linePlain.trim();
          if (trimmedLine) {
            parsedParas.push({ align, bullet, level: lvl, runs });
            if (!opts.fromMaster && !isSlideMetaPh) {
              if (isTitleShape && opts.onTitle) opts.onTitle(trimmedLine);
              else opts.paragraphs.push(trimmedLine);
            }
          } else if (parsedParas.length > 0 && pNodes.length > 1) {
            // Preserve intentional blank spacer paragraphs between lines
            const endRPr = directChildByLocal(pNode, 'endParaRPr');
            const endSz = Number(endRPr?.getAttribute('sz') || 0);
            parsedParas.push({
              align,
              level: lvl,
              runs: [{ text: '\u00A0', fontSizePt: (endSz > 0 ? endSz / 100 : defaultFontPt) * fontScale }],
            });
          }
        }

        // Strip trailing spacer-only paragraphs
        while (
          parsedParas.length > 0 &&
          parsedParas[parsedParas.length - 1].runs.every((r) => r.text === '\u00A0')
        ) {
          parsedParas.pop();
        }

        if (box && (box.cx > 0 || box.cy > 0)) {
          if (shapeImgUrl) {
            opts.elements.push({
              kind: 'image',
              x: xform.tx(box.x),
              y: xform.ty(box.y),
              w: xform.tw(box.cx),
              h: xform.th(box.cy),
              rotation: Math.abs(box.rotDeg) > 0.2 ? box.rotDeg : undefined,
              borderRadius,
              crop: shapeImgCrop,
              fromMaster: opts.fromMaster,
              src: shapeImgUrl,
            });
          }
          if (parsedParas.length > 0 || bgCss || borderColor) {
            opts.elements.push({
              kind: parsedParas.length > 0 ? 'text' : 'shape',
              x: xform.tx(box.x),
              y: xform.ty(box.y),
              w: Math.max(0.2, xform.tw(box.cx)),
              h: Math.max(0.2, xform.th(box.cy)),
              rotation: Math.abs(box.rotDeg) > 0.2 ? box.rotDeg : undefined,
              flipH: box.flipH || undefined,
              flipV: box.flipV || undefined,
              bg: bgCss,
              borderColor,
              borderWidthPt,
              borderRadius,
              vAlign,
              padL,
              padT,
              padR,
              padB,
              noWrap,
              fromMaster: opts.fromMaster,
              paragraphs: parsedParas.length > 0 ? parsedParas : undefined,
            });
          }
        }
        continue;
      }

      // GraphicFrame: Native Tables (a:tbl), SmartArt (dgm:relIds), Charts (c:chart)
      if (tag === 'graphicFrame') {
        const box = parseXfrmEmu(directChildByLocal(node, 'xfrm'));
        const tblEl = Array.from(node.getElementsByTagName('*')).find((e) => e.localName === 'tbl');
        if (tblEl) {
          const trNodes = directChildrenByLocal(tblEl, 'tr');
          const tableRows: Array<Array<{ text: string; bg?: string; color?: string; bold?: boolean; colSpan?: number }>> = [];
          for (let rIdx = 0; rIdx < trNodes.length; rIdx++) {
            const tcNodes = directChildrenByLocal(trNodes[rIdx], 'tc');
            const rowCells: Array<{ text: string; bg?: string; color?: string; bold?: boolean; colSpan?: number }> = [];
            for (const tc of tcNodes) {
              if (tc.getAttribute('hMerge') === '1' || tc.getAttribute('vMerge') === '1') continue;
              const colSpan = Number(tc.getAttribute('gridSpan') || 1);
              const tcPr = directChildByLocal(tc, 'tcPr');
              const cellFill = resolveFillCss(tcPr, themeColors);
              const tNodes = Array.from(tc.getElementsByTagName('*')).filter((e) => e.localName === 't');
              const cellText = tNodes.map((t) => t.textContent || '').join('').trim();
              const firstRPr = Array.from(tc.getElementsByTagName('*')).find((e) => e.localName === 'rPr');
              const cellColor = resolveDrawingColor(directChildByLocal(firstRPr, 'solidFill'), themeColors);
              const cellBold = rIdx === 0 || firstRPr?.getAttribute('b') === '1';
              rowCells.push({
                text: cellText,
                bg: cellFill.bg,
                color: cellColor,
                bold: cellBold,
                colSpan: colSpan > 1 ? colSpan : undefined,
              });
            }
            if (rowCells.length) {
              tableRows.push(rowCells);
              const rowSummary = rowCells.map((c) => c.text).filter(Boolean).join(' | ');
              if (!opts.fromMaster && rowSummary) opts.paragraphs.push(rowSummary);
            }
          }
          if (tableRows.length && box && box.cx > 0 && box.cy > 0) {
            opts.elements.push({
              kind: 'table',
              x: xform.tx(box.x),
              y: xform.ty(box.y),
              w: xform.tw(box.cx),
              h: xform.th(box.cy),
              fromMaster: opts.fromMaster,
              tableRows,
            });
          }
          continue;
        }

        // SmartArt Diagram text extraction
        const dgmRel = Array.from(node.getElementsByTagName('*')).find((e) => e.localName === 'relIds');
        const dmId = getRelAttr(dgmRel, 'dm');
        const dmRel = dmId ? opts.relsMap.get(dmId) : null;
        if (dmRel && !dmRel.external) {
          const dmFile = getZipFileCI(zip, zipLookup, dmRel.target);
          if (dmFile) {
            try {
              const dmDoc = new DOMParser().parseFromString(await dmFile.async('string'), 'application/xml');
              const dgmTexts = Array.from(dmDoc.getElementsByTagName('*'))
                .filter((e) => e.localName === 't')
                .map((e) => (e.textContent || '').trim())
                .filter(Boolean);
              if (dgmTexts.length) {
                if (!opts.fromMaster) opts.paragraphs.push(...dgmTexts);
                if (box && box.cx > 0 && box.cy > 0) {
                  opts.elements.push({
                    kind: 'text',
                    x: xform.tx(box.x),
                    y: xform.ty(box.y),
                    w: xform.tw(box.cx),
                    h: xform.th(box.cy),
                    bg: 'rgba(241, 245, 249, 0.92)',
                    borderColor: '#cbd5e1',
                    borderWidthPt: 1,
                    borderRadius: '8px',
                    vAlign: 'middle',
                    fromMaster: opts.fromMaster,
                    paragraphs: dgmTexts.slice(0, 12).map((txt) => ({
                      align: 'left',
                      bullet: '•',
                      runs: [{ text: txt, fontSizePt: 13, color: '#1e293b' }],
                    })),
                  });
                }
              }
            } catch {
              // ignore broken diagram xml
            }
          }
          continue;
        }

        // Embedded Chart title & summary extraction
        const chartEl = Array.from(node.getElementsByTagName('*')).find((e) => e.localName === 'chart');
        const cId = getRelAttr(chartEl, 'id');
        const cRel = cId ? opts.relsMap.get(cId) : null;
        if (cRel && !cRel.external) {
          const cFile = getZipFileCI(zip, zipLookup, cRel.target);
          if (cFile) {
            try {
              const cDoc = new DOMParser().parseFromString(await cFile.async('string'), 'application/xml');
              const cTexts = Array.from(cDoc.getElementsByTagName('*'))
                .filter((e) => e.localName === 't' || e.localName === 'v')
                .map((e) => (e.textContent || '').trim())
                .filter((s) => s.length > 0 && !/^\d+(\.\d+)?$/.test(s))
                .slice(0, 10);
              const chartTitle = cTexts[0] || '内嵌图表';
              if (!opts.fromMaster) opts.paragraphs.push(`[图表] ${chartTitle}`);
              if (box && box.cx > 0 && box.cy > 0) {
                opts.elements.push({
                  kind: 'text',
                  x: xform.tx(box.x),
                  y: xform.ty(box.y),
                  w: xform.tw(box.cx),
                  h: xform.th(box.cy),
                  bg: 'rgba(248, 250, 252, 0.95)',
                  borderColor: '#cbd5e1',
                  borderWidthPt: 1,
                  borderRadius: '8px',
                  vAlign: 'middle',
                  fromMaster: opts.fromMaster,
                  paragraphs: [
                    { align: 'center', runs: [{ text: `📊 ${chartTitle}`, fontSizePt: 14, bold: true, color: '#1e293b' }] },
                    ...(cTexts.length > 1
                      ? [{ align: 'center' as const, runs: [{ text: cTexts.slice(1, 6).join(' · '), fontSizePt: 11, color: '#64748b' }] }]
                      : []),
                  ],
                });
              }
            } catch {
              // ignore broken chart xml
            }
          }
          continue;
        }
      }
    }
  };

  const getLayoutAndMasterInfo = async (layoutPath: string): Promise<LayoutCacheEntry> => {
    const key = layoutPath.toLowerCase();
    if (layoutMasterCache.has(key)) return layoutMasterCache.get(key)!;
    const entry: LayoutCacheEntry = { placeholders: new Map(), txStyles: {}, bgElements: [] };
    const layoutFile = getZipFileCI(zip, zipLookup, layoutPath);
    if (layoutFile) {
      try {
        const lDir = layoutPath.includes('/') ? layoutPath.slice(0, layoutPath.lastIndexOf('/')) : '';
        const lName = layoutPath.split('/').pop() || '';
        const lRels = await parseRelsDetailed(zip, zipLookup, `${lDir}/_rels/${lName}.rels`, lDir);
        const lDoc = new DOMParser().parseFromString(await layoutFile.async('string'), 'application/xml');
        const rootEl = lDoc.documentElement;
        const showMasterSp = rootEl?.getAttribute('showMasterSp') !== '0';

        // Load master first so layout overrides master
        for (const rel of lRels.values()) {
          if (!rel.external && rel.type.toLowerCase().includes('slidemaster')) {
            const mInfo = await getLayoutAndMasterInfo(rel.target);
            for (const [k, v] of mInfo.placeholders.entries()) entry.placeholders.set(k, v);
            entry.txStyles = { ...mInfo.txStyles };
            if (showMasterSp && mInfo.bgElements.length) {
              entry.bgElements.push(...mInfo.bgElements);
            }
            entry.bgColor = mInfo.bgColor;
            entry.bgGradient = mInfo.bgGradient;
            entry.bgImage = mInfo.bgImage;
            break;
          }
        }

        const ownTxStyles = parseMasterTxStyles(lDoc);
        if (ownTxStyles.title) entry.txStyles.title = ownTxStyles.title;
        if (ownTxStyles.body) entry.txStyles.body = ownTxStyles.body;
        if (ownTxStyles.other) entry.txStyles.other = ownTxStyles.other;

        const phMap = parsePlaceholderMap(lDoc, themeColors);
        for (const [k, v] of phMap.entries()) {
          const prev = entry.placeholders.get(k);
          entry.placeholders.set(k, {
            box: v.box || prev?.box || null,
            defaultFontSizePt: v.defaultFontSizePt ?? prev?.defaultFontSizePt,
            defaultColor: v.defaultColor ?? prev?.defaultColor,
            defaultBold: v.defaultBold ?? prev?.defaultBold,
            defaultAlign: v.defaultAlign ?? prev?.defaultAlign,
          });
        }
        const bgInfo = await extractBackgroundFromDoc(lDoc, lRels);
        if (bgInfo.bgColor) entry.bgColor = bgInfo.bgColor;
        if (bgInfo.bgGradient) entry.bgGradient = bgInfo.bgGradient;
        if (bgInfo.bgImage) entry.bgImage = bgInfo.bgImage;

        // Also extract non-placeholder decorative shapes, logos, divider bars, & watermarks
        const spTree = Array.from(lDoc.getElementsByTagName('*')).find((el) => el.localName === 'spTree');
        if (spTree) {
          const dummyImgs: string[] = [];
          const dummySeen = new Set<string>();
          const dummyParas: string[] = [];
          await walkShapeTree(
            spTree,
            rootTransform,
            {
              relsMap: lRels,
              layoutInfo: entry,
              elements: entry.bgElements,
              images: dummyImgs,
              seenSlideImgs: dummySeen,
              paragraphs: dummyParas,
              skipPlaceholders: true,
              fromMaster: true,
            },
            0
          );
        }
      } catch {
        // ignore broken layout XML
      }
    }
    layoutMasterCache.set(key, entry);
    return entry;
  };

  const slides: ParsedPptxSlide[] = [];

  for (let idx = 0; idx < slidePaths.length; idx++) {
    const sPath = slidePaths[idx];
    const sFile = getZipFileCI(zip, zipLookup, sPath);
    if (!sFile) continue;

    const sDir = sPath.includes('/') ? sPath.slice(0, sPath.lastIndexOf('/')) : 'ppt/slides';
    const slideFileName = sPath.split('/').pop() || '';
    const relsPath = `${sDir}/_rels/${slideFileName}.rels`;
    const relsMap = await parseRelsDetailed(zip, zipLookup, relsPath, sDir);

    const xmlText = await sFile.async('string');
    const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
    const slideShowMasterSp = doc.documentElement?.getAttribute('showMasterSp') !== '0';

    // Load linked slideLayout & slideMaster for background + placeholder geometry + master graphics
    let layoutInfo: LayoutCacheEntry = { placeholders: new Map(), txStyles: {}, bgElements: [] };
    let notesPath = '';
    for (const rel of relsMap.values()) {
      if (rel.external) continue;
      const tLow = rel.type.toLowerCase();
      if (tLow.includes('slidelayout')) {
        layoutInfo = await getLayoutAndMasterInfo(rel.target);
      } else if (tLow.includes('notesslide')) {
        notesPath = rel.target;
      }
    }

    const slideBg = await extractBackgroundFromDoc(doc, relsMap);
    const bgColor = slideBg.bgColor || layoutInfo.bgColor;
    const bgGradient = slideBg.bgGradient || (!slideBg.bgColor ? layoutInfo.bgGradient : undefined);
    const bgImage = slideBg.bgImage || (!slideBg.bgColor && !slideBg.bgGradient ? layoutInfo.bgImage : undefined);

    let title = '';
    const paragraphs: string[] = [];
    const images: string[] = [];
    const seenSlideImgs = new Set<string>();
    const elements: ParsedPptxElement[] = slideShowMasterSp ? [...layoutInfo.bgElements] : [];

    const spTree = Array.from(doc.getElementsByTagName('*')).find((el) => el.localName === 'spTree');
    if (spTree) {
      await walkShapeTree(
        spTree,
        rootTransform,
        {
          relsMap,
          layoutInfo,
          elements,
          images,
          seenSlideImgs,
          paragraphs,
          onTitle: (t) => {
            if (!title) title = t;
          },
        },
        0
      );
    }

    // Fallback scan for any missed embedded images in the slide
    const allBlips = Array.from(doc.getElementsByTagName('*')).filter((el) => el.localName === 'blip');
    for (const blip of allBlips) {
      const embedId = getRelAttr(blip, 'embed');
      const rel = embedId ? relsMap.get(embedId) : null;
      if (!rel || rel.external || seenSlideImgs.has(rel.target.toLowerCase())) continue;
      const url = await resolveImageUrl(rel.target);
      if (url) {
        seenSlideImgs.add(rel.target.toLowerCase());
        images.push(url);
      }
    }

    // Extract speaker notes if present
    let notes = '';
    if (notesPath) {
      const nFile = getZipFileCI(zip, zipLookup, notesPath);
      if (nFile) {
        try {
          const nDoc = new DOMParser().parseFromString(await nFile.async('string'), 'application/xml');
          const nLines = Array.from(nDoc.getElementsByTagName('*'))
            .filter((el) => el.localName === 'p')
            .map((p) =>
              Array.from(p.getElementsByTagName('*'))
                .filter((t) => t.localName === 't')
                .map((t) => t.textContent || '')
                .join('')
                .trim()
            )
            .filter((s) => s.length > 0 && !/^\d+$/.test(s));
          notes = nLines.join('\n');
        } catch {
          // ignore
        }
      }
    }

    if (!title && paragraphs.length > 0 && paragraphs[0].length <= 52) {
      title = paragraphs.shift() || '';
    }

    slides.push({
      index: idx + 1,
      title: title || `第 ${idx + 1} 页`,
      paragraphs,
      images,
      widthPt,
      heightPt,
      bgColor,
      bgGradient,
      bgImage,
      elements: elements.length > 0 ? elements : undefined,
      notes: notes || undefined,
    });
  }

  return { kind: 'pptx', slides };
}

async function parseXlsx(file: File, onProgress?: ParseProgressCallback): Promise<ParsedLocalContent> {
  const cacheKey = buildFileCacheKey(file, 'xlsx_v1');
  const cached = await getCachedParsedPayload<{ sheets: ParsedSheet[] }>(cacheKey);
  if (cached && Array.isArray(cached.sheets)) {
    onProgress?.(100, '已从缓存秒开工作簿');
    return { kind: 'xlsx', sheets: cached.sheets };
  }

  const workerResult = await runParseWorkerTask<{ sheets: ParsedSheet[] }>({ kind: 'xlsx', file }, onProgress);
  if (workerResult && Array.isArray(workerResult.sheets)) {
    void putCachedParsedPayload(cacheKey, workerResult, file.size);
    return { kind: 'xlsx', sheets: workerResult.sheets };
  }

  onProgress?.(40, '正在解析电子表格…');
  const buf = await file.arrayBuffer();
  const wb = XLSX.read(buf, { type: 'array' });
  const MAX_ROWS = 220;
  const MAX_COLS = 32;

  const sheets: ParsedSheet[] = wb.SheetNames.map((name) => {
    const ws = wb.Sheets[name];
    const rawRows = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: '' });
    const nonEmpty = rawRows.filter((r) => Array.isArray(r) && r.some((cell) => String(cell ?? '').trim() !== ''));
    const totalRows = nonEmpty.length;
    const rows = nonEmpty.slice(0, MAX_ROWS).map((r) =>
      r.slice(0, MAX_COLS).map((cell) => (cell === null || cell === undefined ? '' : String(cell)))
    );
    return { name, rows, totalRows, truncated: totalRows > MAX_ROWS };
  });

  void putCachedParsedPayload(cacheKey, { sheets }, file.size);
  return { kind: 'xlsx', sheets };
}

// ============================================================================
// MAIN PARSER DISPATCH
// ============================================================================
export async function parseLocalFile(
  file: File,
  existingBlobUrl?: string | null,
  onProgress?: ParseProgressCallback
): Promise<ParsedLocalContent> {
  const info = classifyLocalFile(file.name);
  try {
    if (info.ext === 'AI') {
      const head = await file.slice(0, 8).text();
      if (head.startsWith('%PDF-')) {
        const pdfBlob = new Blob([file], { type: 'application/pdf' });
        return { kind: 'pdf', blobUrl: URL.createObjectURL(pdfBlob) };
      }
      return {
        kind: 'unsupported',
        blobUrl: existingBlobUrl || URL.createObjectURL(file),
        hint: '该 .ai 文件保存时未勾选「创建 PDF 兼容文件」，暂无法在纯网页中直接渲染矢量路径。',
      };
    }

    if (info.previewKind === 'image' || info.previewKind === 'pdf' || info.previewKind === 'video' || info.previewKind === 'audio') {
      const blobUrl = existingBlobUrl || URL.createObjectURL(file);
      return { kind: info.previewKind, blobUrl };
    }

    if (info.previewKind === 'html') {
      const MAX_BYTES = 8 * 1024 * 1024;
      const truncated = file.size > MAX_BYTES;
      const text = await (truncated ? file.slice(0, MAX_BYTES) : file).text();
      let title = '';
      let description = '';
      let scriptCount = 0;
      let styleCount = 0;
      let imageCount = 0;
      let hasExternalRefs = false;
      try {
        const doc = new DOMParser().parseFromString(text, 'text/html');
        title = (doc.querySelector('title')?.textContent || '').trim();
        description = (doc.querySelector('meta[name="description"]')?.getAttribute('content') || '').trim();
        scriptCount = doc.querySelectorAll('script').length;
        styleCount = doc.querySelectorAll('style, link[rel="stylesheet"]').length;
        imageCount = doc.querySelectorAll('img, svg, canvas').length;
        doc.querySelectorAll('[src], link[href]').forEach((node) => {
          const ref = (node.getAttribute('src') || node.getAttribute('href') || '').trim();
          if (ref && !/^(https?:|data:|blob:|#|mailto:|javascript:)/i.test(ref)) {
            hasExternalRefs = true;
          }
        });
      } catch {
        // Fallback metadata
      }
      const lines = text.split(/\r?\n/);
      return {
        kind: 'html',
        text,
        htmlMeta: {
          title,
          description,
          scriptCount,
          styleCount,
          imageCount,
          hasExternalRefs,
        },
        truncated,
        lineCount: lines.length,
        charCount: text.length,
      };
    }

    if (info.previewKind === 'latex') {
      // Auto-detect Capcom MHW binary .tex (TEX\0 v16) before falling back to LaTeX text
      if (info.ext === 'TEX') {
        const mhwTex = await decodeMhwTexThumbnail(file, 1024);
        if (mhwTex) {
          return {
            kind: 'mhwtex',
            mhwTexInfo: mhwTex,
            blobUrl: mhwTex.previewUrl || existingBlobUrl || undefined,
            error: mhwTex.previewUrl ? undefined : mhwTex.warning,
          };
        }
      }
      const MAX_BYTES = 2 * 1024 * 1024;
      const truncated = file.size > MAX_BYTES;
      const text = await (truncated ? file.slice(0, MAX_BYTES) : file).text();
      const { html, meta } = renderLatexToHtml(text);
      return {
        kind: 'latex',
        text,
        renderedHtml: html,
        latexMeta: meta,
        truncated,
        lineCount: text.split(/\r?\n/).length,
        charCount: text.length,
      };
    }

    if (info.previewKind === 'dwg') return await parseDwg(file, onProgress);
    if (info.previewKind === 'dxf') return await parseDxf(file, onProgress);
    if (info.previewKind === 'skp') return await parseSkp(file);
    if (info.previewKind === 'mesh3d') {
      return info.ext === 'MOD3' ? await parseMod3(file) : await parseMesh3D(file, info.ext);
    }
    if (info.previewKind === 'three3d') {
      return {
        kind: 'three3d',
        blobUrl: existingBlobUrl || URL.createObjectURL(file),
        three3d: {
          format: info.ext,
          fileName: file.name,
          fileSize: file.size,
        },
      };
    }
    if (info.previewKind === 'psd') return await parsePsd(file);
    if (info.previewKind === 'epub') return await parseEpub(file);
    if (info.previewKind === 'zip') return await inspectZipArchive(file, onProgress);

    if (info.previewKind === 'csv') {
      const cacheKey = buildFileCacheKey(file, 'csv_v1');
      const cached = await getCachedParsedPayload<ParsedLocalContent>(cacheKey);
      if (cached && cached.kind === 'csv') return cached;

      const delim = info.ext === 'TSV' ? '\t' : ',';
      if (file.size > 64 * 1024) {
        const w = await runParseWorkerTask<{ rows: string[][]; totalRows: number; truncated: boolean; text: string }>(
          { kind: 'csv', file, delimiter: delim },
          onProgress
        );
        if (w) {
          const out: ParsedLocalContent = { kind: 'csv', ...w };
          void putCachedParsedPayload(cacheKey, out, file.size);
          return out;
        }
      }
      const MAX_BYTES = 2 * 1024 * 1024;
      const truncatedByBytes = file.size > MAX_BYTES;
      const text = await (truncatedByBytes ? file.slice(0, MAX_BYTES) : file).text();
      const parsed = parseDelimitedText(text, delim);
      const out: ParsedLocalContent = {
        kind: 'csv',
        rows: parsed.rows,
        totalRows: parsed.totalRows,
        truncated: truncatedByBytes || parsed.truncated,
        text,
      };
      void putCachedParsedPayload(cacheKey, out, file.size);
      return out;
    }

    if (info.previewKind === 'json') {
      const cacheKey = buildFileCacheKey(file, 'json_v1');
      const cached = await getCachedParsedPayload<ParsedLocalContent>(cacheKey);
      if (cached && cached.kind === 'json') return cached;

      if (file.size > 64 * 1024) {
        const w = await runParseWorkerTask<{ text: string; truncated: boolean; lineCount: number; charCount: number }>(
          { kind: 'json', file },
          onProgress
        );
        if (w) {
          const out: ParsedLocalContent = { kind: 'json', ...w };
          void putCachedParsedPayload(cacheKey, out, file.size);
          return out;
        }
      }
    }

    if (info.previewKind === 'text' || info.previewKind === 'markdown' || info.previewKind === 'json') {
      const MAX_BYTES = 2 * 1024 * 1024;
      const truncatedByBytes = file.size > MAX_BYTES;
      const slice = truncatedByBytes ? file.slice(0, MAX_BYTES) : file;
      let text = await slice.text();

      if (info.ext === 'RTF') {
        text = stripRtfToText(text);
      }

      if (info.previewKind === 'json') {
        try {
          text = JSON.stringify(JSON.parse(text), null, 2);
        } catch {
          // Keep raw text if invalid JSON
        }
      }

      const lines = text.split(/\r?\n/);
      return {
        kind: info.previewKind,
        text,
        truncated: truncatedByBytes,
        lineCount: lines.length,
        charCount: text.length,
      };
    }

    if (info.previewKind === 'docx') return await parseDocx(file);
    if (info.previewKind === 'pptx') return await parsePptx(file);
    if (info.previewKind === 'xlsx') return await parseXlsx(file, onProgress);

    const legacyHint =
      info.ext === 'PPT' || info.ext === 'DOC'
        ? `旧版二进制 .${info.ext.toLowerCase()} 格式暂不支持纯网页直出，建议另存为 .${info.ext.toLowerCase()}x 或 .pdf，或后续在桌面端调用系统预览。`
        : `该格式（.${info.ext}）暂不支持网页直接渲染，已保留本地文件记录与版本追踪。`;

    return {
      kind: 'unsupported',
      blobUrl: existingBlobUrl || URL.createObjectURL(file),
      hint: legacyHint,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : '文件解析失败';
    return {
      kind: info.previewKind,
      error: `读取本地文件时出现问题：${message}`,
    };
  }
}

export interface ImportedLocalEntry {
  file: File;
  relativePath: string;
}

export async function readDirectoryHandleRecursive(
  dirHandle: FileSystemDirectoryHandle,
  prefix = ''
): Promise<ImportedLocalEntry[]> {
  const results: ImportedLocalEntry[] = [];
  const basePath = prefix ? `${prefix}/${dirHandle.name}` : dirHandle.name;

  if (dirHandle.name.startsWith('.') || dirHandle.name === 'node_modules' || dirHandle.name === '__MACOSX') {
    return results;
  }

  for await (const [, handle] of (dirHandle as unknown as { entries: () => AsyncIterable<[string, FileSystemHandle]> }).entries()) {
    if (handle.kind === 'file') {
      if (handle.name.startsWith('.') || handle.name === 'Thumbs.db' || handle.name === 'desktop.ini') continue;
      try {
        const file = await (handle as FileSystemFileHandle).getFile();
        results.push({ file, relativePath: `${basePath}/${file.name}` });
      } catch {
        // Skip unreadable files
      }
    } else if (handle.kind === 'directory') {
      const sub = await readDirectoryHandleRecursive(handle as FileSystemDirectoryHandle, basePath);
      results.push(...sub);
    }
  }
  return results;
}

export async function readDroppedDataTransfer(dt: DataTransfer): Promise<{
  hasDirectory: boolean;
  entries: ImportedLocalEntry[];
}> {
  const entries: ImportedLocalEntry[] = [];
  let hasDirectory = false;

  const items = Array.from(dt.items || []);
  const webkitEntries = items
    .map((item) => (typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null))
    .filter((entry): entry is FileSystemEntry => Boolean(entry));

  if (!webkitEntries.length) {
    const fallbackFiles = Array.from(dt.files || []);
    return {
      hasDirectory: false,
      entries: fallbackFiles.map((file) => ({ file, relativePath: file.name })),
    };
  }

  const walkEntry = async (entry: FileSystemEntry, parentPath: string): Promise<void> => {
    if (entry.name.startsWith('.') || entry.name === 'Thumbs.db' || entry.name === 'desktop.ini' || entry.name === '__MACOSX') {
      return;
    }
    if (entry.isFile) {
      const file = await new Promise<File | null>((resolve) => {
        (entry as FileSystemFileEntry).file(
          (f) => resolve(f),
          () => resolve(null)
        );
      });
      if (file) {
        const rel = parentPath ? `${parentPath}/${file.name}` : file.name;
        entries.push({ file, relativePath: rel });
      }
    } else if (entry.isDirectory) {
      hasDirectory = true;
      const dirReader = (entry as FileSystemDirectoryEntry).createReader();
      const nextParent = parentPath ? `${parentPath}/${entry.name}` : entry.name;
      const readAllBatch = async (): Promise<FileSystemEntry[]> => {
        const all: FileSystemEntry[] = [];
        while (true) {
          const batch = await new Promise<FileSystemEntry[]>((resolve) => {
            dirReader.readEntries(
              (b) => resolve(b),
              () => resolve([])
            );
          });
          if (!batch.length) break;
          all.push(...batch);
        }
        return all;
      };
      const children = await readAllBatch();
      for (const child of children) {
        await walkEntry(child, nextParent);
      }
    }
  };

  for (const entry of webkitEntries) {
    await walkEntry(entry, '');
  }

  return { hasDirectory, entries };
}

declare global {
  interface Window {
    QingxiaLocalParsers?: {
      classifyLocalFile: typeof classifyLocalFile;
      parseLocalFile: typeof parseLocalFile;
      decodeMhwTexThumbnail: typeof decodeMhwTexThumbnail;
      resolveMod3Materials: typeof resolveMod3Materials;
      initWebGLMeshViewer: typeof initWebGLMeshViewer;
      renderMiniMeshSnapshot: typeof renderMiniMeshSnapshot;
      initInteractiveCadViewer: typeof initInteractiveCadViewer;
      renderMiniCadSnapshot: typeof renderMiniCadSnapshot;
      initThreeModelViewer: typeof initThreeModelViewer;
      initInteractivePdfViewer: typeof initInteractivePdfViewer;
      parseImageExif: typeof parseImageExif;
      inspectZipArchive: typeof inspectZipArchive;
      extractZipArchive: typeof extractZipArchive;
      extractSingleZipEntry: typeof extractSingleZipEntry;
      createZipArchive: typeof createZipArchive;
      readDirectoryHandleRecursive: typeof readDirectoryHandleRecursive;
      readDroppedDataTransfer: typeof readDroppedDataTransfer;
      buildSampleReferenceSeeds: typeof buildSampleReferenceSeeds;
      clearPersistentCache: typeof clearPersistentCache;
    };
  }
}

window.QingxiaLocalParsers = {
  classifyLocalFile,
  parseLocalFile,
  decodeMhwTexThumbnail,
  resolveMod3Materials,
  initWebGLMeshViewer,
  renderMiniMeshSnapshot,
  initInteractiveCadViewer,
  renderMiniCadSnapshot,
  initThreeModelViewer,
  initInteractivePdfViewer,
  parseImageExif,
  inspectZipArchive,
  extractZipArchive,
  extractSingleZipEntry,
  createZipArchive,
  readDirectoryHandleRecursive,
  readDroppedDataTransfer,
  buildSampleReferenceSeeds,
  clearPersistentCache,
};

window.dispatchEvent(new CustomEvent('qingxia:parsers-ready'));
