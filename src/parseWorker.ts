import * as XLSX from 'xlsx';
import { parseDwgWithLibreDwg, parseDxfToCadDocument, type CadDocument } from './cadEngine';

// ============================================================================
// OFF-MAIN-THREAD HEAVY PARSE WORKER
// Offloads CPU-intensive DWG (LibreDWG WASM), DXF, XLSX, CSV/TSV & JSON
// parsing off the UI thread so scrolling and interactions remain locked at 60fps.
// ============================================================================

export type WorkerParseRequest =
  | { id: number; kind: 'dwg'; file: File }
  | { id: number; kind: 'dxf'; file: File }
  | { id: number; kind: 'xlsx'; file: File }
  | { id: number; kind: 'csv'; file: File; delimiter: string }
  | { id: number; kind: 'json'; file: File };

export type WorkerParseResponse =
  | { id: number; type: 'progress'; pct: number; label: string }
  | { id: number; type: 'result'; data: unknown }
  | { id: number; type: 'error'; message: string };

interface ParsedSheetPayload {
  name: string;
  rows: string[][];
  totalRows: number;
  truncated: boolean;
}

function postProgress(id: number, pct: number, label: string) {
  (self as unknown as Worker).postMessage({ id, type: 'progress', pct, label } as WorkerParseResponse);
}

function parseDelimitedTextWorker(
  text: string,
  delimiter: string,
  maxRows = 260
): { rows: string[][]; totalRows: number; truncated: boolean } {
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

function collectCadTransferables(cadDoc: CadDocument): Transferable[] {
  const seen = new Set<ArrayBuffer>();
  const list: Transferable[] = [];
  const addBuf = (buf?: ArrayBufferLike) => {
    if (buf instanceof ArrayBuffer && !seen.has(buf)) {
      seen.add(buf);
      list.push(buf);
    }
  };
  for (const layout of cadDoc.layouts) {
    for (const bucket of layout.buckets) {
      addBuf(bucket.segments?.buffer);
      addBuf(bucket.chunkBounds?.buffer);
    }
    for (const fb of layout.fillBuckets || []) {
      addBuf(fb.coords?.buffer);
      addBuf(fb.ringLengths?.buffer);
      addBuf(fb.polyRingCounts?.buffer);
      addBuf(fb.polyBounds?.buffer);
    }
  }
  return list;
}

self.onmessage = async (event: MessageEvent<WorkerParseRequest>) => {
  const req = event.data;
  if (!req || typeof req.id !== 'number') return;

  try {
    if (req.kind === 'dwg') {
      postProgress(req.id, 18, '后台线程正在加载 LibreDWG 矢量内核…');
      const cadDoc = await parseDwgWithLibreDwg(req.file, null);
      postProgress(req.id, 92, '正在构建图层空间索引与图幅视口…');
      const transfer = collectCadTransferables(cadDoc);
      (self as unknown as Worker).postMessage(
        { id: req.id, type: 'result', data: cadDoc } as WorkerParseResponse,
        transfer
      );
      return;
    }

    if (req.kind === 'dxf') {
      postProgress(req.id, 22, '后台线程正在解析 DXF 实体与图框布局…');
      const cadDoc = await parseDxfToCadDocument(req.file);
      postProgress(req.id, 94, '正在完成空间分块索引…');
      const transfer = collectCadTransferables(cadDoc);
      (self as unknown as Worker).postMessage(
        { id: req.id, type: 'result', data: cadDoc } as WorkerParseResponse,
        transfer
      );
      return;
    }

    if (req.kind === 'xlsx') {
      postProgress(req.id, 20, '后台线程正在读取电子表格二进制流…');
      const buf = await req.file.arrayBuffer();
      postProgress(req.id, 52, '正在解析工作簿与公式缓存…');
      const wb = XLSX.read(buf, { type: 'array' });
      const MAX_ROWS = 240;
      const MAX_COLS = 36;
      const sheets: ParsedSheetPayload[] = wb.SheetNames.map((name, idx) => {
        const pct = 55 + Math.round(((idx + 1) / Math.max(1, wb.SheetNames.length)) * 38);
        postProgress(req.id, pct, `正在提取工作表：${name}`);
        const ws = wb.Sheets[name];
        const rawRows = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: '' });
        const nonEmpty = rawRows.filter((r) => Array.isArray(r) && r.some((cell) => String(cell ?? '').trim() !== ''));
        const totalRows = nonEmpty.length;
        const rows = nonEmpty.slice(0, MAX_ROWS).map((r) =>
          r.slice(0, MAX_COLS).map((cell) => (cell === null || cell === undefined ? '' : String(cell)))
        );
        return { name, rows, totalRows, truncated: totalRows > MAX_ROWS };
      });
      (self as unknown as Worker).postMessage({
        id: req.id,
        type: 'result',
        data: { sheets },
      } as WorkerParseResponse);
      return;
    }

    if (req.kind === 'csv') {
      postProgress(req.id, 25, '后台线程正在流式切分数据行…');
      const MAX_BYTES = 2 * 1024 * 1024;
      const truncatedByBytes = req.file.size > MAX_BYTES;
      const text = await (truncatedByBytes ? req.file.slice(0, MAX_BYTES) : req.file).text();
      postProgress(req.id, 72, '正在构建结构化表头与列索引…');
      const parsed = parseDelimitedTextWorker(text, req.delimiter || ',');
      (self as unknown as Worker).postMessage({
        id: req.id,
        type: 'result',
        data: {
          rows: parsed.rows,
          totalRows: parsed.totalRows,
          truncated: truncatedByBytes || parsed.truncated,
          text,
        },
      } as WorkerParseResponse);
      return;
    }

    if (req.kind === 'json') {
      postProgress(req.id, 25, '后台线程正在读取与格式化 JSON…');
      const MAX_BYTES = 2 * 1024 * 1024;
      const truncatedByBytes = req.file.size > MAX_BYTES;
      let text = await (truncatedByBytes ? req.file.slice(0, MAX_BYTES) : req.file).text();
      try {
        text = JSON.stringify(JSON.parse(text), null, 2);
      } catch {
        // Keep raw JSON text when malformed or truncated
      }
      const lineCount = text.split(/\r?\n/).length;
      (self as unknown as Worker).postMessage({
        id: req.id,
        type: 'result',
        data: {
          text,
          truncated: truncatedByBytes,
          lineCount,
          charCount: text.length,
        },
      } as WorkerParseResponse);
      return;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    (self as unknown as Worker).postMessage({ id: req.id, type: 'error', message } as WorkerParseResponse);
  }
};
