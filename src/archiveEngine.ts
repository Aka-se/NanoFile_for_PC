import * as zipJs from '@zip.js/zip.js';
import SevenZip from '7z-wasm';
import { createExtractorFromData } from 'node-unrar-js';

export interface ArchiveEntryInfo {
  path: string;
  name: string;
  isDir: boolean;
  size: number;
  compressedSize: number;
  encrypted: boolean;
  lastMod: number;
}

export interface ArchiveInspectionResult {
  format: string;
  entries: ArchiveEntryInfo[];
  totalFiles: number;
  totalDirs: number;
  totalSize: number;
  hasEncrypted: boolean;
}

export interface ExtractedArchiveEntry {
  file: File;
  relativePath: string;
}

export interface ArchiveInputItem {
  path: string;
  file?: File | null;
  blob?: Blob | null;
  textContent?: string;
}

export type ArchiveCreateFormat = 'zip' | '7z' | 'tar.gz';

// Keep @zip.js/zip.js self-contained without spawning extra nested workers
zipJs.configure({ useWebWorkers: false });

const textDecoder = new TextDecoder('utf-8', { fatal: false });
const textEncoder = new TextEncoder();

export function detectArchiveFormat(fileName: string): 'zip' | 'tar' | 'tgz' | 'gz' | 'rar' | '7z' | null {
  const lower = String(fileName || '').toLowerCase();
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) return 'tgz';
  if (lower.endsWith('.tar')) return 'tar';
  if (lower.endsWith('.gz')) return 'gz';
  if (lower.endsWith('.rar')) return 'rar';
  if (
    lower.endsWith('.7z') ||
    lower.endsWith('.xz') ||
    lower.endsWith('.bz2') ||
    lower.endsWith('.tar.xz') ||
    lower.endsWith('.tar.bz2') ||
    lower.endsWith('.cab') ||
    lower.endsWith('.iso')
  ) {
    return '7z';
  }
  if (lower.endsWith('.zip') || lower.endsWith('.cbz') || lower.endsWith('.jar') || lower.endsWith('.apk')) {
    return 'zip';
  }
  return null;
}

// ============================================================================
// 1. NATIVE STREAMING GZIP & POSIX/USTAR/PAX/GNU TAR ENGINE (ZERO-DEP)
// ============================================================================
async function gunzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('当前浏览器不支持原生 GZIP 流式解压');
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const ds = new DecompressionStream('gzip');
  const stream = new Blob([copy]).stream().pipeThrough(ds);
  const ab = await new Response(stream).arrayBuffer();
  return new Uint8Array(ab);
}

async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream === 'undefined') {
    throw new Error('当前浏览器不支持原生 GZIP 流式压缩');
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const cs = new CompressionStream('gzip');
  const stream = new Blob([copy]).stream().pipeThrough(cs);
  const ab = await new Response(stream).arrayBuffer();
  return new Uint8Array(ab);
}

function readTarString(buf: Uint8Array, offset: number, length: number): string {
  let end = offset;
  const max = Math.min(buf.length, offset + length);
  while (end < max && buf[end] !== 0) end++;
  return textDecoder.decode(buf.subarray(offset, end)).trim();
}

function readTarOctal(buf: Uint8Array, offset: number, length: number): number {
  const first = buf[offset];
  // GNU base-256 binary encoding
  if ((first & 0x80) !== 0) {
    let val = first & 0x7f;
    for (let i = 1; i < length; i++) {
      val = val * 256 + buf[offset + i];
    }
    return val;
  }
  const str = readTarString(buf, offset, length).replace(/[^0-7]/g, '');
  return str ? parseInt(str, 8) : 0;
}

interface ParsedTarItem extends ArchiveEntryInfo {
  dataOffset: number;
}

function parseTarBuffer(buf: Uint8Array): ParsedTarItem[] {
  const items: ParsedTarItem[] = [];
  let pos = 0;
  let pendingLongName: string | null = null;
  let pendingPaxPath: string | null = null;
  let pendingPaxSize: number | null = null;

  while (pos + 512 <= buf.length) {
    // Check for empty 512-byte EOF block
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (buf[pos + i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const rawName = readTarString(buf, pos, 100);
    const prefix = readTarString(buf, pos + 345, 155);
    const size = pendingPaxSize ?? readTarOctal(buf, pos + 124, 12);
    const mtimeSec = readTarOctal(buf, pos + 136, 12);
    const typeFlag = buf[pos + 156];
    const dataOffset = pos + 512;
    const paddedSize = Math.ceil(size / 512) * 512;
    const nextPos = dataOffset + paddedSize;

    // GNU LongName ('L' = 76)
    if (typeFlag === 76) {
      pendingLongName = readTarString(buf, dataOffset, size);
      pos = nextPos;
      continue;
    }

    // PAX Extended Header ('x' = 120, 'g' = 103)
    if (typeFlag === 120 || typeFlag === 103) {
      const paxText = textDecoder.decode(buf.subarray(dataOffset, dataOffset + size));
      const lines = paxText.split('\n');
      for (const line of lines) {
        const sp = line.indexOf(' ');
        if (sp < 0) continue;
        const kv = line.slice(sp + 1);
        if (kv.startsWith('path=')) pendingPaxPath = kv.slice(5);
        else if (kv.startsWith('size=')) {
          const parsedSz = Number(kv.slice(5));
          if (Number.isFinite(parsedSz)) pendingPaxSize = parsedSz;
        }
      }
      pos = nextPos;
      continue;
    }

    const fullPathRaw = pendingPaxPath || pendingLongName || (prefix ? `${prefix}/${rawName}` : rawName);
    pendingLongName = null;
    pendingPaxPath = null;
    pendingPaxSize = null;

    const cleanPath = fullPathRaw.replace(/^\.\//, '').replace(/^\/+/, '');
    if (cleanPath && !cleanPath.startsWith('__MACOSX/') && !cleanPath.endsWith('/.DS_Store')) {
      const isDir = typeFlag === 53 || cleanPath.endsWith('/');
      const normPath = isDir && !cleanPath.endsWith('/') ? `${cleanPath}/` : cleanPath;
      const trimmed = normPath.replace(/\/$/, '');
      const name = trimmed.split('/').pop() || trimmed;
      if (name && !name.startsWith('._')) {
        items.push({
          path: normPath,
          name,
          isDir,
          size: isDir ? 0 : size,
          compressedSize: isDir ? 0 : size,
          encrypted: false,
          lastMod: mtimeSec ? mtimeSec * 1000 : Date.now(),
          dataOffset,
        });
      }
    }

    pos = nextPos;
  }

  return items;
}

function writeTarHeader(path: string, size: number, mtimeMs: number): Uint8Array {
  const header = new Uint8Array(512);
  const encodedPath = textEncoder.encode(path);
  let nameBytes = encodedPath;
  let prefixBytes = new Uint8Array(0);

  if (encodedPath.length > 100) {
    const slash = path.lastIndexOf('/');
    if (slash > 0) {
      prefixBytes = textEncoder.encode(path.slice(0, slash)).subarray(0, 155);
      nameBytes = textEncoder.encode(path.slice(slash + 1)).subarray(0, 100);
    } else {
      nameBytes = encodedPath.subarray(0, 100);
    }
  }

  header.set(nameBytes, 0);
  header.set(textEncoder.encode('0000644\0'), 100);
  header.set(textEncoder.encode('0000000\0'), 108);
  header.set(textEncoder.encode('0000000\0'), 116);
  header.set(textEncoder.encode(`${size.toString(8).padStart(11, '0')}\0`), 124);
  header.set(textEncoder.encode(`${Math.floor(mtimeMs / 1000).toString(8).padStart(11, '0')}\0`), 136);
  // Checksum field filled with 8 spaces for calculation
  header.fill(32, 148, 156);
  header[156] = 48; // '0' regular file
  header.set(textEncoder.encode('ustar\0'), 257);
  header.set(textEncoder.encode('00'), 263);
  if (prefixBytes.length) header.set(prefixBytes, 345);

  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i];
  header.set(textEncoder.encode(`${sum.toString(8).padStart(6, '0')}\0 `), 148);
  return header;
}

export async function buildTarGzBlob(items: ArchiveInputItem[]): Promise<Blob> {
  const chunks: Uint8Array[] = [];
  const used = new Set<string>();

  for (const item of items) {
    let rel = item.path.replace(/^\/+/, '') || 'file.dat';
    if (used.has(rel)) {
      const dot = rel.lastIndexOf('.');
      const stem = dot > 0 ? rel.slice(0, dot) : rel;
      const ext = dot > 0 ? rel.slice(dot) : '';
      let n = 2;
      while (used.has(`${stem}_${n}${ext}`)) n++;
      rel = `${stem}_${n}${ext}`;
    }
    used.add(rel);

    let data: Uint8Array;
    if (item.file) {
      data = new Uint8Array(await item.file.arrayBuffer());
    } else if (item.blob) {
      data = new Uint8Array(await item.blob.arrayBuffer());
    } else {
      data = textEncoder.encode(item.textContent || '');
    }

    chunks.push(writeTarHeader(rel, data.byteLength, item.file?.lastModified || Date.now()));
    chunks.push(data);
    const rem = data.byteLength % 512;
    if (rem > 0) chunks.push(new Uint8Array(512 - rem));
  }

  // Two 512-byte zero EOF blocks
  chunks.push(new Uint8Array(1024));

  const totalLen = chunks.reduce((acc, c) => acc + c.byteLength, 0);
  const tarBuf = new Uint8Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    tarBuf.set(c, offset);
    offset += c.byteLength;
  }

  const gz = await gzipBytes(tarBuf);
  const out = new Uint8Array(gz.byteLength);
  out.set(gz);
  return new Blob([out], { type: 'application/gzip' });
}

// ============================================================================
// 2. OFFICIAL UNRAR WASM ENGINE (.rar — RAR4 / RAR5 / ENCRYPTED)
// ============================================================================
let unrarWasmCache: Promise<ArrayBuffer> | null = null;
function loadUnrarWasm(): Promise<ArrayBuffer> {
  if (!unrarWasmCache) {
    unrarWasmCache = fetch('/wasm/unrar.wasm')
      .then((res) => {
        if (!res.ok) throw new Error(`无法加载 RAR 解压内核 (${res.status})`);
        return res.arrayBuffer();
      })
      .catch((err) => {
        unrarWasmCache = null;
        throw err;
      });
  }
  return unrarWasmCache;
}

function mapUnrarError(err: unknown): Error {
  const msg = err instanceof Error ? err.message : String(err);
  const reason = (err as { reason?: string })?.reason || '';
  if (reason === 'ERAR_MISSING_PASSWORD' || /MISSING_PASSWORD|password required/i.test(msg)) {
    return new Error('PASSWORD_REQUIRED');
  }
  if (reason === 'ERAR_BAD_PASSWORD' || /BAD_PASSWORD|wrong password/i.test(msg)) {
    return new Error('WRONG_PASSWORD');
  }
  return err instanceof Error ? err : new Error(msg);
}

async function inspectRarArchive(file: File): Promise<ArchiveInspectionResult> {
  const [wasmBinary, data] = await Promise.all([loadUnrarWasm(), file.arrayBuffer()]);
  try {
    const extractor = await createExtractorFromData({ wasmBinary, data });
    const list = extractor.getFileList();
    const entries: ArchiveEntryInfo[] = [];
    let totalFiles = 0;
    let totalDirs = 0;
    let totalSize = 0;
    let hasEncrypted = Boolean(list.arcHeader?.flags?.headerEncrypted);

    for (const h of list.fileHeaders) {
      const isDir = Boolean(h.flags?.directory);
      if (isDir) totalDirs += 1;
      else totalFiles += 1;
      totalSize += h.unpSize || 0;
      if (h.flags?.encrypted) hasEncrypted = true;
      const cleanPath = h.name.replace(/\\/g, '/').replace(/^\/+/, '');
      const trimmed = cleanPath.replace(/\/$/, '');
      entries.push({
        path: cleanPath,
        name: trimmed.split('/').pop() || trimmed,
        isDir,
        size: h.unpSize || 0,
        compressedSize: h.packSize || 0,
        encrypted: Boolean(h.flags?.encrypted),
        lastMod: h.time ? new Date(h.time).getTime() || Date.now() : Date.now(),
      });
    }

    return { format: 'RAR', entries, totalFiles, totalDirs, totalSize, hasEncrypted };
  } catch (err) {
    const mapped = mapUnrarError(err);
    if (mapped.message === 'PASSWORD_REQUIRED') {
      return {
        format: 'RAR',
        entries: [],
        totalFiles: 0,
        totalDirs: 0,
        totalSize: file.size,
        hasEncrypted: true,
      };
    }
    throw mapped;
  }
}

async function extractRarArchive(file: File, password?: string): Promise<ExtractedArchiveEntry[]> {
  const [wasmBinary, data] = await Promise.all([loadUnrarWasm(), file.arrayBuffer()]);
  const rootName = file.name.replace(/\.[^.]+$/, '') || '解压文件';
  try {
    const extractor = await createExtractorFromData({
      wasmBinary,
      data,
      password: password || undefined,
    });
    const extracted = extractor.extract({ password: password || undefined });
    const out: ExtractedArchiveEntry[] = [];
    for (const item of extracted.files) {
      if (item.fileHeader.flags.directory || !item.extraction) continue;
      const rel = item.fileHeader.name.replace(/\\/g, '/').replace(/^\/+/, '');
      if (!rel || rel.startsWith('__MACOSX/')) continue;
      const bytes = new Uint8Array(item.extraction.byteLength);
      bytes.set(item.extraction);
      const name = rel.split('/').pop() || rel;
      out.push({
        file: new File([bytes], name, {
          lastModified: item.fileHeader.time ? new Date(item.fileHeader.time).getTime() || Date.now() : Date.now(),
        }),
        relativePath: `${rootName}/${rel}`,
      });
    }
    return out;
  } catch (err) {
    throw mapUnrarError(err);
  }
}

async function extractSingleRarEntry(file: File, entryPath: string, password?: string): Promise<File> {
  const [wasmBinary, data] = await Promise.all([loadUnrarWasm(), file.arrayBuffer()]);
  try {
    const extractor = await createExtractorFromData({
      wasmBinary,
      data,
      password: password || undefined,
    });
    const normTarget = entryPath.replace(/\\/g, '/');
    const extracted = extractor.extract({
      files: (h) => h.name.replace(/\\/g, '/') === normTarget,
      password: password || undefined,
    });
    for (const item of extracted.files) {
      if (item.extraction) {
        const bytes = new Uint8Array(item.extraction.byteLength);
        bytes.set(item.extraction);
        const name = normTarget.split('/').pop() || normTarget;
        return new File([bytes], name, {
          lastModified: item.fileHeader.time ? new Date(item.fileHeader.time).getTime() || Date.now() : Date.now(),
        });
      }
    }
    throw new Error('未在 RAR 压缩包中找到目标文件');
  } catch (err) {
    throw mapUnrarError(err);
  }
}

// ============================================================================
// 3. OFFICIAL 7-ZIP WASM ENGINE (.7z / .xz / .bz2 / .cab / .iso + 7z CREATION)
// ============================================================================
async function runSevenZip(
  setup: (sz: Awaited<ReturnType<typeof SevenZip>>) => void,
  args: string[]
): Promise<{ stdout: string[]; stderr: string[]; sz: Awaited<ReturnType<typeof SevenZip>> }> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const sz = await SevenZip({
    locateFile: (path: string) => (path.endsWith('.wasm') ? '/wasm/7zz.wasm' : path),
    print: (line: string) => stdout.push(String(line)),
    printErr: (line: string) => stderr.push(String(line)),
  });
  setup(sz);
  sz.callMain(args);
  return { stdout, stderr, sz };
}

function parseSevenZipSltOutput(lines: string[]): ArchiveInspectionResult {
  const entries: ArchiveEntryInfo[] = [];
  let inList = false;
  let cur: Record<string, string> = {};

  const flush = () => {
    if (!cur.Path) {
      cur = {};
      return;
    }
    const rawPath = cur.Path.replace(/\\/g, '/').replace(/^\/+/, '');
    if (rawPath && !rawPath.startsWith('__MACOSX/')) {
      const isDir = cur.Folder === '+' || cur.Attributes?.startsWith('D');
      const trimmed = rawPath.replace(/\/$/, '');
      entries.push({
        path: isDir ? `${trimmed}/` : trimmed,
        name: trimmed.split('/').pop() || trimmed,
        isDir,
        size: Number(cur.Size) || 0,
        compressedSize: Number(cur['Packed Size']) || 0,
        encrypted: cur.Encrypted === '+',
        lastMod: cur.Modified ? new Date(cur.Modified.replace(' ', 'T')).getTime() || Date.now() : Date.now(),
      });
    }
    cur = {};
  };

  for (const raw of lines) {
    const line = raw.trimEnd();
    if (!inList) {
      if (line.startsWith('----------')) inList = true;
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    const eq = line.indexOf(' = ');
    if (eq > 0) {
      cur[line.slice(0, eq).trim()] = line.slice(eq + 3).trim();
    }
  }
  flush();

  let totalFiles = 0;
  let totalDirs = 0;
  let totalSize = 0;
  let hasEncrypted = false;
  for (const e of entries) {
    if (e.isDir) totalDirs += 1;
    else totalFiles += 1;
    totalSize += e.size;
    if (e.encrypted) hasEncrypted = true;
  }

  return { format: '7Z', entries, totalFiles, totalDirs, totalSize, hasEncrypted };
}

function collectMemFsFiles(
  sz: Awaited<ReturnType<typeof SevenZip>>,
  dir: string,
  baseDir: string,
  rootName: string,
  out: ExtractedArchiveEntry[]
) {
  const names: string[] = sz.FS.readdir(dir);
  for (const name of names) {
    if (name === '.' || name === '..' || name === '__MACOSX' || name === '.DS_Store') continue;
    const full = `${dir}/${name}`;
    const stat = sz.FS.stat(full);
    if (sz.FS.isDir(stat.mode)) {
      collectMemFsFiles(sz, full, baseDir, rootName, out);
    } else {
      const data: Uint8Array = sz.FS.readFile(full);
      const copy = new Uint8Array(data.byteLength);
      copy.set(data);
      const rel = full.slice(baseDir.length + 1);
      out.push({
        file: new File([copy], name, { lastModified: Date.now() }),
        relativePath: `${rootName}/${rel}`,
      });
    }
  }
}

async function inspectSevenZipArchive(file: File): Promise<ArchiveInspectionResult> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const safeName = `in_${Date.now()}.${file.name.split('.').pop() || '7z'}`;
  const { stdout, stderr } = await runSevenZip(
    (sz) => {
      sz.FS.writeFile(`/${safeName}`, bytes);
    },
    ['l', '-slt', '-sccUTF-8', '-p', `/${safeName}`]
  );

  const combinedErr = stderr.join('\n') + '\n' + stdout.join('\n');
  const parsed = parseSevenZipSltOutput(stdout);
  if (parsed.entries.length === 0 && /Wrong password|Enter password|encrypted/i.test(combinedErr)) {
    return {
      format: (file.name.split('.').pop() || '7Z').toUpperCase(),
      entries: [],
      totalFiles: 0,
      totalDirs: 0,
      totalSize: file.size,
      hasEncrypted: true,
    };
  }
  parsed.format = (file.name.split('.').pop() || '7Z').toUpperCase();
  return parsed;
}

async function extractSevenZipArchive(
  file: File,
  password?: string,
  singleEntryPath?: string
): Promise<ExtractedArchiveEntry[]> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const safeName = `in_${Date.now()}.${file.name.split('.').pop() || '7z'}`;
  const outDir = '/out_extract';
  const rootName = file.name.replace(/\.[^.]+$/, '') || '解压文件';

  const args = ['x', '-y', `-o${outDir}`, password ? `-p${password}` : '-p', `/${safeName}`];
  if (singleEntryPath) args.push(singleEntryPath.replace(/^\/+/, ''));

  const { stdout, stderr, sz } = await runSevenZip((instance) => {
    instance.FS.writeFile(`/${safeName}`, bytes);
    try {
      instance.FS.mkdir(outDir);
    } catch {
      // ignore if exists
    }
  }, args);

  const combined = `${stdout.join('\n')}\n${stderr.join('\n')}`;
  const out: ExtractedArchiveEntry[] = [];
  try {
    collectMemFsFiles(sz, outDir, outDir, rootName, out);
  } catch {
    // empty out dir
  }

  if (out.length === 0) {
    if (/Wrong password|Can not open encrypted|CRC Failed|Data Error in encrypted/i.test(combined)) {
      throw new Error(password ? 'WRONG_PASSWORD' : 'PASSWORD_REQUIRED');
    }
    if (/Enter password/i.test(combined)) {
      throw new Error('PASSWORD_REQUIRED');
    }
  }
  return out;
}

async function createSevenZipBlob(
  items: ArchiveInputItem[],
  options: { password?: string; level?: number } = {}
): Promise<Blob> {
  const inDir = '/pack_in';
  const outPath = '/pack_out.7z';
  const level = typeof options.level === 'number' ? Math.max(0, Math.min(9, options.level)) : 5;
  const pwd = (options.password || '').trim();

  const prepared: Array<{ path: string; data: Uint8Array }> = [];
  for (const item of items) {
    const clean = item.path.replace(/^\/+/, '') || 'file.dat';
    let data: Uint8Array;
    if (item.file) data = new Uint8Array(await item.file.arrayBuffer());
    else if (item.blob) data = new Uint8Array(await item.blob.arrayBuffer());
    else data = textEncoder.encode(item.textContent || '');
    prepared.push({ path: clean, data });
  }

  const args = ['a', '-t7z', `-mx=${level}`];
  if (pwd) args.push(`-p${pwd}`, '-mhe=on');
  args.push(outPath, `${inDir}/*`);

  const { sz } = await runSevenZip((instance) => {
    try {
      instance.FS.mkdir(inDir);
    } catch {
      // ignore
    }
    for (const f of prepared) {
      const segs = f.path.split('/').filter(Boolean);
      let acc = inDir;
      for (let i = 0; i < segs.length - 1; i++) {
        acc += `/${segs[i]}`;
        try {
          instance.FS.mkdir(acc);
        } catch {
          // ignore
        }
      }
      instance.FS.writeFile(`${inDir}/${f.path}`, f.data);
    }
  }, args);

  const outBytes: Uint8Array = sz.FS.readFile(outPath);
  const copy = new Uint8Array(outBytes.byteLength);
  copy.set(outBytes);
  return new Blob([copy], { type: 'application/x-7z-compressed' });
}

// ============================================================================
// 4. UNIFIED PUBLIC MULTI-FORMAT ARCHIVE API
// ============================================================================
export async function inspectAnyArchive(file: File): Promise<ArchiveInspectionResult> {
  const fmt = detectArchiveFormat(file.name);

  if (fmt === 'zip' || !fmt) {
    const reader = new zipJs.ZipReader(new zipJs.BlobReader(file));
    try {
      const rawEntries = await reader.getEntries();
      let totalFiles = 0;
      let totalDirs = 0;
      let totalSize = 0;
      let hasEncrypted = false;
      const entries: ArchiveEntryInfo[] = rawEntries
        .filter((e) => !e.filename.startsWith('__MACOSX/') && !e.filename.endsWith('/.DS_Store'))
        .map((e) => {
          const isDir = Boolean(e.directory);
          if (isDir) totalDirs += 1;
          else totalFiles += 1;
          totalSize += e.uncompressedSize || 0;
          if (e.encrypted) hasEncrypted = true;
          const cleanPath = e.filename.replace(/\/$/, '');
          return {
            path: e.filename,
            name: cleanPath.split('/').pop() || cleanPath,
            isDir,
            size: e.uncompressedSize || 0,
            compressedSize: e.compressedSize || 0,
            encrypted: Boolean(e.encrypted),
            lastMod: e.lastModDate ? e.lastModDate.getTime() : Date.now(),
          };
        });
      return { format: 'ZIP', entries, totalFiles, totalDirs, totalSize, hasEncrypted };
    } finally {
      await reader.close();
    }
  }

  if (fmt === 'tar' || fmt === 'tgz') {
    const raw = new Uint8Array(await file.arrayBuffer());
    const tarBuf = fmt === 'tgz' ? await gunzipBytes(raw) : raw;
    const parsed = parseTarBuffer(tarBuf);
    let totalFiles = 0;
    let totalDirs = 0;
    let totalSize = 0;
    for (const e of parsed) {
      if (e.isDir) totalDirs += 1;
      else totalFiles += 1;
      totalSize += e.size;
    }
    return {
      format: fmt === 'tgz' ? 'TAR.GZ' : 'TAR',
      entries: parsed.map(({ dataOffset: _d, ...rest }) => rest),
      totalFiles,
      totalDirs,
      totalSize,
      hasEncrypted: false,
    };
  }

  if (fmt === 'gz') {
    const raw = new Uint8Array(await file.arrayBuffer());
    const plain = await gunzipBytes(raw);
    const innerName = file.name.replace(/\.gz$/i, '') || `${file.name}.out`;
    return {
      format: 'GZIP',
      entries: [
        {
          path: innerName,
          name: innerName,
          isDir: false,
          size: plain.byteLength,
          compressedSize: raw.byteLength,
          encrypted: false,
          lastMod: file.lastModified || Date.now(),
        },
      ],
      totalFiles: 1,
      totalDirs: 0,
      totalSize: plain.byteLength,
      hasEncrypted: false,
    };
  }

  if (fmt === 'rar') {
    return inspectRarArchive(file);
  }

  return inspectSevenZipArchive(file);
}

export async function extractAnyArchive(file: File, password?: string): Promise<ExtractedArchiveEntry[]> {
  const fmt = detectArchiveFormat(file.name);
  const rootName = file.name.replace(/\.(tar\.gz|tar\.xz|tar\.bz2|[^.]+)$/i, '') || '解压文件';

  if (fmt === 'zip' || !fmt) {
    const reader = new zipJs.ZipReader(new zipJs.BlobReader(file), password ? { password } : undefined);
    const extracted: ExtractedArchiveEntry[] = [];
    try {
      const entries = await reader.getEntries();
      for (const entry of entries) {
        if (entry.directory) continue;
        const rel = entry.filename.replace(/^\/+/, '');
        if (!rel || rel.startsWith('__MACOSX/') || rel.split('/').some((s) => s.startsWith('.') || s === 'Thumbs.db')) {
          continue;
        }
        if (entry.encrypted && !password) throw new Error('PASSWORD_REQUIRED');
        try {
          const blob = await entry.getData!(new zipJs.BlobWriter(), password ? { password } : undefined);
          const fileName = rel.split('/').pop() || rel;
          extracted.push({
            file: new File([blob], fileName, { lastModified: entry.lastModDate ? entry.lastModDate.getTime() : Date.now() }),
            relativePath: `${rootName}/${rel}`,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/password|encrypt|signature|decrypt|corrupt|invalid/i.test(msg)) throw new Error('WRONG_PASSWORD');
          throw err;
        }
      }
      return extracted;
    } finally {
      await reader.close();
    }
  }

  if (fmt === 'tar' || fmt === 'tgz') {
    const raw = new Uint8Array(await file.arrayBuffer());
    const tarBuf = fmt === 'tgz' ? await gunzipBytes(raw) : raw;
    const parsed = parseTarBuffer(tarBuf);
    const out: ExtractedArchiveEntry[] = [];
    for (const item of parsed) {
      if (item.isDir) continue;
      const slice = tarBuf.subarray(item.dataOffset, item.dataOffset + item.size);
      const copy = new Uint8Array(slice.byteLength);
      copy.set(slice);
      out.push({
        file: new File([copy], item.name, { lastModified: item.lastMod }),
        relativePath: `${rootName}/${item.path}`,
      });
    }
    return out;
  }

  if (fmt === 'gz') {
    const raw = new Uint8Array(await file.arrayBuffer());
    const plain = await gunzipBytes(raw);
    const copy = new Uint8Array(plain.byteLength);
    copy.set(plain);
    const innerName = file.name.replace(/\.gz$/i, '') || `${file.name}.out`;
    return [
      {
        file: new File([copy], innerName, { lastModified: file.lastModified || Date.now() }),
        relativePath: `${rootName}/${innerName}`,
      },
    ];
  }

  if (fmt === 'rar') {
    return extractRarArchive(file, password);
  }

  return extractSevenZipArchive(file, password);
}

export async function extractSingleAnyArchiveEntry(
  file: File,
  entryPath: string,
  password?: string
): Promise<File> {
  const fmt = detectArchiveFormat(file.name);

  if (fmt === 'zip' || !fmt) {
    const reader = new zipJs.ZipReader(new zipJs.BlobReader(file), password ? { password } : undefined);
    try {
      const entries = await reader.getEntries();
      const target = entries.find((e) => e.filename === entryPath && !e.directory);
      if (!target || target.directory || !('getData' in target) || typeof target.getData !== 'function') {
        throw new Error('未在压缩包中找到该文件');
      }
      if (target.encrypted && !password) throw new Error('PASSWORD_REQUIRED');
      try {
        const blob = await target.getData(new zipJs.BlobWriter(), password ? { password } : undefined);
        const name = entryPath.split('/').pop() || entryPath;
        return new File([blob], name, { lastModified: target.lastModDate ? target.lastModDate.getTime() : Date.now() });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/password|encrypt|signature|decrypt|corrupt|invalid/i.test(msg)) throw new Error('WRONG_PASSWORD');
        throw err;
      }
    } finally {
      await reader.close();
    }
  }

  if (fmt === 'tar' || fmt === 'tgz') {
    const raw = new Uint8Array(await file.arrayBuffer());
    const tarBuf = fmt === 'tgz' ? await gunzipBytes(raw) : raw;
    const parsed = parseTarBuffer(tarBuf);
    const target = parsed.find((item) => item.path === entryPath && !item.isDir);
    if (!target) throw new Error('未在归档包中找到该文件');
    const slice = tarBuf.subarray(target.dataOffset, target.dataOffset + target.size);
    const copy = new Uint8Array(slice.byteLength);
    copy.set(slice);
    return new File([copy], target.name, { lastModified: target.lastMod });
  }

  if (fmt === 'gz') {
    const entries = await extractAnyArchive(file);
    if (!entries.length) throw new Error('GZIP 解压为空');
    return entries[0].file;
  }

  if (fmt === 'rar') {
    return extractSingleRarEntry(file, entryPath, password);
  }

  const single = await extractSevenZipArchive(file, password, entryPath);
  if (!single.length) throw new Error('未在 7Z 压缩包中找到目标文件');
  return single[0].file;
}

export async function createAnyArchive(
  items: ArchiveInputItem[],
  options: { format?: ArchiveCreateFormat; password?: string; level?: number } = {}
): Promise<Blob> {
  const format = options.format || 'zip';
  if (format === 'tar.gz') {
    return buildTarGzBlob(items);
  }
  if (format === '7z') {
    return createSevenZipBlob(items, options);
  }

  const password = (options.password || '').trim();
  const level = typeof options.level === 'number' ? options.level : 6;
  const writerOpts: Record<string, unknown> = { level };
  if (password) {
    writerOpts.password = password;
    writerOpts.encryptionStrength = 3; // AES-256
  }

  const blobWriter = new zipJs.BlobWriter('application/zip');
  const writer = new zipJs.ZipWriter(blobWriter, writerOpts);
  const usedPaths = new Set<string>();
  const ensureUniquePath = (rawPath: string) => {
    let p = rawPath.replace(/^\/+/, '') || 'file.dat';
    if (!usedPaths.has(p)) {
      usedPaths.add(p);
      return p;
    }
    const dot = p.lastIndexOf('.');
    const stem = dot > 0 ? p.slice(0, dot) : p;
    const ext = dot > 0 ? p.slice(dot) : '';
    let n = 2;
    while (usedPaths.has(`${stem} (${n})${ext}`)) n += 1;
    const unique = `${stem} (${n})${ext}`;
    usedPaths.add(unique);
    return unique;
  };

  for (const item of items) {
    const safePath = ensureUniquePath(item.path);
    if (item.file) {
      await writer.add(safePath, new zipJs.BlobReader(item.file), writerOpts);
    } else if (item.blob) {
      await writer.add(safePath, new zipJs.BlobReader(item.blob), writerOpts);
    } else {
      await writer.add(safePath, new zipJs.TextReader(item.textContent || ''), writerOpts);
    }
  }
  await writer.close();
  return blobWriter.getData();
}
