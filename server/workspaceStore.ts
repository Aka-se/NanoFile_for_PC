import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { EventEmitter } from 'events';

export type HelixFileRole = 'drawing' | 'model' | 'render' | 'other';

export interface HelixBlueprintFileRef {
  id: string;
  name: string;
  role: HelixFileRole;
  version?: string;
  changed: boolean;
  note?: string;
  relativePath: string;
  updatedAt: string;
  sizeBytes: number;
  canUseAsBlueprint: boolean;
}

export interface ManagedProjectSummary {
  code: string;
  name: string;
  folderName: string;
  folderPath: string;
  fileCount: number;
  changedCount: number;
  updatedAt: string;
}

export interface BridgeConfig {
  helixPort: number;
  lanPort: number;
  deviceName: string;
  workspaceRoot: string;
}

interface PersistedFileMeta {
  changed: boolean;
  note?: string;
  source?: 'watcher' | 'lan' | 'desktop' | 'seed';
  mtimeMs?: number;
  sizeBytes?: number;
  updatedAt?: string;
}

interface PersistedStoreData {
  config?: Partial<BridgeConfig>;
  files?: Record<string, PersistedFileMeta>;
}

const DRAWING_EXTS = new Set(['.pdf', '.dwg', '.dxf', '.png', '.jpg', '.jpeg', '.webp', '.svg', '.ai']);
const MODEL_EXTS = new Set(['.3dm', '.skp', '.rvt', '.blend', '.fbx', '.obj', '.max', '.c4d', '.glb', '.gltf']);
const RENDER_EXTS = new Set(['.d5a', '.psd', '.psb', '.tif', '.tiff', '.exr', '.mp4', '.mov']);

export const BLUEPRINT_MIME_MAP: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

const GENERAL_MIME_MAP: Record<string, string> = {
  ...BLUEPRINT_MIME_MAP,
  '.gif': 'image/gif',
  '.dwg': 'application/acad',
  '.dxf': 'image/vnd.dxf',
  '.3dm': 'application/octet-stream',
  '.skp': 'application/octet-stream',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.obj': 'text/plain; charset=utf-8',
  '.stl': 'model/stl',
  '.psd': 'image/vnd.adobe.photoshop',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.zip': 'application/zip',
};

const IGNORED_NAMES = new Set(['.DS_Store', 'Thumbs.db', '.git', '.nanofile-staging', '.nanofile-meta.json']);

export function getMimeTypeForFilename(fileName: string): string {
  const ext = path.extname(fileName).toLowerCase();
  return GENERAL_MIME_MAP[ext] || 'application/octet-stream';
}

export function classifyHelixRole(fileName: string): HelixFileRole {
  const ext = path.extname(fileName).toLowerCase();
  if (DRAWING_EXTS.has(ext)) return 'drawing';
  if (MODEL_EXTS.has(ext)) return 'model';
  if (RENDER_EXTS.has(ext)) return 'render';
  return 'other';
}

export function canUseAsBlueprint(fileName: string): boolean {
  const ext = path.extname(fileName).toLowerCase();
  return Object.prototype.hasOwnProperty.call(BLUEPRINT_MIME_MAP, ext);
}

export function extractFileVersion(fileName: string): string | undefined {
  const match = fileName.match(/[vV]\d+(?:\.\d+)?/);
  return match ? match[0] : undefined;
}

export function makeStableFileId(relPathFromWorkspace: string): string {
  const normalized = relPathFromWorkspace.replace(/\\/g, '/').replace(/^\/+/, '');
  const hash = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 8);
  return `nf_${hash}`;
}

export function isInsideDirectory(baseDir: string, candidatePath: string): boolean {
  const resolvedBase = path.resolve(baseDir);
  const resolvedCandidate = path.resolve(candidatePath);
  if (resolvedCandidate === resolvedBase) return true;
  const prefix = resolvedBase.endsWith(path.sep) ? resolvedBase : `${resolvedBase}${path.sep}`;
  return resolvedCandidate.startsWith(prefix);
}

export function sanitizeFilename(rawName: string): string {
  const base = path.basename(String(rawName || '').replace(/\0/g, '').replace(/\\/g, '/'));
  const cleaned = base.replace(/[\x00-\x1f<>:"|?*]/g, '_').trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return `file_${Date.now()}`;
  }
  return cleaned.slice(0, 120);
}

export function formatLocalTimeHHMM(date = new Date()): string {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function parseProjectFolderHeader(folderName: string): { code: string; name: string } {
  const m = folderName.match(/^([A-Za-z0-9-]+)[_\-\s]+(.+)$/);
  if (m) {
    return { code: m[1], name: m[2].trim() };
  }
  return { code: folderName, name: folderName };
}

function createMinimalValidPdf(titleLine: string, subtitleLine: string): Buffer {
  // Minimal valid single-page PDF 1.4 blueprint sheet (ASCII safe text for guaranteed PDF.js / browser rendering)
  const safe1 = titleLine.replace(/[()\\]/g, '');
  const safe2 = subtitleLine.replace(/[()\\]/g, '');
  const stream = [
    '0.98 0.985 0.99 rg 0 0 842 595 re f',
    '0.12 0.16 0.24 RG 1.2 w 32 32 778 531 re S',
    '0.82 0.86 0.91 RG 0.4 w',
    '32 140 m 810 140 l S',
    '32 280 m 810 280 l S',
    '32 420 m 810 420 l S',
    '220 32 m 220 563 l S',
    '420 32 m 420 563 l S',
    '620 32 m 620 563 l S',
    '0.11 0.15 0.23 RG 1.8 w 110 165 440 280 re S',
    '0.78 0.22 0.18 RG 1.4 w 550 220 155 165 re S',
    '0.15 0.35 0.68 RG 1.2 w 160 215 180 120 re S',
    'BT /F1 20 Tf 0.08 0.12 0.2 rg 64 510 Td (' + safe1 + ') Tj ET',
    'BT /F1 11 Tf 0.35 0.40 0.48 rg 64 486 Td (' + safe2 + ') Tj ET',
    'BT /F1 10 Tf 0.76 0.20 0.16 rg 564 360 Td (WEST ENTRANCE SETBACK UPDATED) Tj ET',
    'BT /F1 9 Tf 0.42 0.46 0.52 rg 624 54 Td (NANOFILE MANAGED WORKSPACE · SCALE 1:200) Tj ET',
  ].join('\n');

  const objects: string[] = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 842 595] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj',
    '4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj',
    `5 0 obj << /Length ${Buffer.byteLength(stream, 'utf8')} >> stream\n${stream}\nendstream endobj`,
  ];

  let body = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, 'utf8'));
    body += `${obj}\n`;
  }
  const xrefPos = Buffer.byteLength(body, 'utf8');
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i += 1) {
    body += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  body += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(body, 'utf8');
}

function createSampleBlueprintSvg(title: string, subtitle: string, badge: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 800" width="1200" height="800">
  <rect width="1200" height="800" fill="#f8fafc"/>
  <rect x="36" y="36" width="1128" height="728" fill="#ffffff" stroke="#1e293b" stroke-width="2.5"/>
  <g stroke="#e2e8f0" stroke-width="1">
    <line x1="200" y1="36" x2="200" y2="764"/><line x1="400" y1="36" x2="400" y2="764"/>
    <line x1="600" y1="36" x2="600" y2="764"/><line x1="800" y1="36" x2="800" y2="764"/>
    <line x1="1000" y1="36" x2="1000" y2="764"/>
    <line x1="36" y1="200" x2="1164" y2="200"/><line x1="36" y1="400" x2="1164" y2="400"/>
    <line x1="36" y1="600" x2="1164" y2="600"/>
  </g>
  <rect x="140" y="190" width="560" height="390" fill="#f1f5f9" stroke="#0f172a" stroke-width="3"/>
  <rect x="210" y="250" width="220" height="170" fill="#e0f2fe" stroke="#0369a1" stroke-width="2"/>
  <rect x="700" y="250" width="260" height="270" fill="#fef2f2" stroke="#dc2626" stroke-width="2.5" stroke-dasharray="10 6"/>
  <circle cx="420" cy="480" r="56" fill="none" stroke="#0f172a" stroke-width="2"/>
  <text x="72" y="106" font-family="sans-serif" font-size="30" font-weight="700" fill="#0f172a">${title}</text>
  <text x="72" y="142" font-family="sans-serif" font-size="16" fill="#475569">${subtitle}</text>
  <rect x="920" y="68" width="212" height="38" rx="6" fill="#dc2626"/>
  <text x="1026" y="93" text-anchor="middle" font-family="sans-serif" font-size="15" font-weight="600" fill="#ffffff">${badge}</text>
  <text x="830" y="392" text-anchor="middle" font-family="sans-serif" font-size="16" font-weight="600" fill="#b91c1c">REVISION ZONE</text>
  <text x="860" y="732" font-family="monospace" font-size="13" fill="#64748b">NanoFile Managed Blueprint · 1:100</text>
</svg>`;
}

export class WorkspaceStore extends EventEmitter {
  private readonly configFilePath: string;
  private config: BridgeConfig;
  private fileMeta: Record<string, PersistedFileMeta> = {};
  private watchers: fs.FSWatcher[] = [];
  private watchDebounceTimers = new Map<string, NodeJS.Timeout>();
  private saveTimer: NodeJS.Timeout | null = null;
  private suppressedRelPaths = new Map<string, number>();

  constructor(
    projectCwd: string,
    opts?: {
      dataDir?: string;
      defaultWorkspaceDir?: string;
    }
  ) {
    super();
    const resolvedDataDir = path.resolve(opts?.dataDir || process.env.NANOFILE_DATA_DIR || projectCwd);
    try {
      fs.mkdirSync(resolvedDataDir, { recursive: true });
    } catch {
      // Non-fatal if already exists or handled downstream
    }
    this.configFilePath = path.resolve(resolvedDataDir, '.nanofile-bridge-config.json');
    const defaultWorkspace = path.resolve(
      opts?.defaultWorkspaceDir ||
        process.env.NANOFILE_WORKSPACE_DIR ||
        path.join(projectCwd, '.nanofile-workspace')
    );

    const defaultConfig: BridgeConfig = {
      helixPort: Number(process.env.NANOFILE_HELIX_PORT) || 47821,
      lanPort: Number(process.env.NANOFILE_LAN_PORT) || 47822,
      deviceName: process.env.NANOFILE_DEVICE_NAME || os.hostname() || 'NanoFile-Studio',
      workspaceRoot: defaultWorkspace,
    };

    const persisted = this.loadPersistedData();
    this.config = {
      helixPort: this.clampPort(persisted.config?.helixPort, defaultConfig.helixPort),
      lanPort: this.clampPort(persisted.config?.lanPort, defaultConfig.lanPort),
      deviceName: (persisted.config?.deviceName || defaultConfig.deviceName).slice(0, 64),
      workspaceRoot: path.resolve(persisted.config?.workspaceRoot || defaultConfig.workspaceRoot),
    };
    this.fileMeta = persisted.files || {};

    this.ensureWorkspaceInitialized();
    this.syncInitialIndex();
    this.startWatchers();
  }

  private clampPort(val: unknown, fallback: number): number {
    const n = Number(val);
    if (Number.isInteger(n) && n >= 1024 && n <= 65535) return n;
    return fallback;
  }

  private loadPersistedData(): PersistedStoreData {
    try {
      if (fs.existsSync(this.configFilePath)) {
        const raw = fs.readFileSync(this.configFilePath, 'utf8');
        const parsed = JSON.parse(raw) as PersistedStoreData;
        return parsed && typeof parsed === 'object' ? parsed : {};
      }
    } catch {
      // Ignore corrupt config and use defaults
    }
    return {};
  }

  private schedulePersist(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      try {
        const data: PersistedStoreData = {
          config: this.config,
          files: this.fileMeta,
        };
        fs.writeFileSync(this.configFilePath, JSON.stringify(data, null, 2), 'utf8');
      } catch {
        // Ignore non-fatal persistence errors
      }
    }, 200);
  }

  public getConfig(): BridgeConfig {
    return { ...this.config };
  }

  public updateConfig(patch: Partial<BridgeConfig>): {
    config: BridgeConfig;
    helixPortChanged: boolean;
    lanPortChanged: boolean;
    workspaceChanged: boolean;
  } {
    const prev = { ...this.config };
    if (patch.helixPort !== undefined) {
      this.config.helixPort = this.clampPort(patch.helixPort, this.config.helixPort);
    }
    if (patch.lanPort !== undefined) {
      this.config.lanPort = this.clampPort(patch.lanPort, this.config.lanPort);
    }
    if (typeof patch.deviceName === 'string' && patch.deviceName.trim()) {
      this.config.deviceName = patch.deviceName.trim().slice(0, 64);
    }
    if (typeof patch.workspaceRoot === 'string' && patch.workspaceRoot.trim()) {
      const nextRoot = path.resolve(patch.workspaceRoot.trim());
      if (!fs.existsSync(nextRoot)) {
        fs.mkdirSync(nextRoot, { recursive: true });
      }
      const st = fs.statSync(nextRoot);
      if (!st.isDirectory()) {
        throw new Error('工作区路径必须是文件夹');
      }
      this.config.workspaceRoot = nextRoot;
    }

    const helixPortChanged = prev.helixPort !== this.config.helixPort;
    const lanPortChanged = prev.lanPort !== this.config.lanPort;
    const workspaceChanged = prev.workspaceRoot !== this.config.workspaceRoot;

    if (workspaceChanged) {
      this.ensureWorkspaceInitialized();
      this.syncInitialIndex();
      this.restartWatchers();
    }

    this.schedulePersist();
    return {
      config: this.getConfig(),
      helixPortChanged,
      lanPortChanged,
      workspaceChanged,
    };
  }

  private ensureWorkspaceInitialized(): void {
    fs.mkdirSync(this.config.workspaceRoot, { recursive: true });
    const entries = fs.readdirSync(this.config.workspaceRoot).filter((n) => !IGNORED_NAMES.has(n));
    if (entries.length > 0) return;

    // Seed two realistic managed architectural projects so Helix Bridge & LAN Transfer work immediately
    const p1Draw = path.join(this.config.workspaceRoot, '01_星河文化中心', '01_图纸');
    const p1Model = path.join(this.config.workspaceRoot, '01_星河文化中心', '02_模型');
    const p1Render = path.join(this.config.workspaceRoot, '01_星河文化中心', '03_效果图');
    const p2Draw = path.join(this.config.workspaceRoot, '02_静安画廊改造', '01_图纸');

    [p1Draw, p1Model, p1Render, p2Draw].forEach((dir) => fs.mkdirSync(dir, { recursive: true }));

    const seedFiles: Array<{ rel: string; content: Buffer | string; changed: boolean; note?: string }> = [
      {
        rel: '01_星河文化中心/01_图纸/01_总平面_V4.pdf',
        content: createMinimalValidPdf(
          '01 MASTER SITE PLAN - V4',
          'Star River Cultural Center · West Entrance Setback & Landscape Revision'
        ),
        changed: true,
        note: `今日 ${formatLocalTimeHHMM()} 由 iPad 局域网传回，西入口退线更新`,
      },
      {
        rel: '01_星河文化中心/01_图纸/01_一层平面图_V3.svg',
        content: createSampleBlueprintSvg('01 星河文化中心 · 一层平面 V3', '轴网与疏散核深化底图', 'V3 可换底图'),
        changed: false,
        note: '已完成结构柱网对图',
      },
      {
        rel: '01_星河文化中心/02_模型/01_主楼主体_v05.obj',
        content: '# NanoFile Managed Sample OBJ\nv 0 0 0\nv 12 0 0\nv 12 0 8\nv 0 0 8\nv 0 6 0\nv 12 6 0\nf 1 2 3 4\nf 1 2 6 5\n',
        changed: false,
        note: '幕墙分格已锁版',
      },
      {
        rel: '01_星河文化中心/03_效果图/01_主入口透视_V2.svg',
        content: createSampleBlueprintSvg('01 主入口黄昏视角 V2', '微水泥立面与暖色洗墙灯氛围校色', 'RENDER V2'),
        changed: false,
      },
      {
        rel: '02_静安画廊改造/01_图纸/02_展厅总平_V2.pdf',
        content: createMinimalValidPdf(
          '02 JINGAN GALLERY PLAN - V2',
          'Atrium Spiral Stair & Track Lighting Coordination Blueprint'
        ),
        changed: false,
        note: '二层夹层净高复核版',
      },
    ];

    for (const item of seedFiles) {
      const abs = path.join(this.config.workspaceRoot, item.rel);
      fs.writeFileSync(abs, item.content);
      const st = fs.statSync(abs);
      this.fileMeta[item.rel] = {
        changed: item.changed,
        note: item.note,
        source: 'seed',
        mtimeMs: st.mtimeMs,
        sizeBytes: st.size,
        updatedAt: st.mtime.toISOString(),
      };
    }
    this.schedulePersist();
  }

  private syncInitialIndex(): void {
    const allFiles = this.walkAllWorkspaceFiles();
    for (const entry of allFiles) {
      const existing = this.fileMeta[entry.workspaceRelPath];
      if (!existing) {
        this.fileMeta[entry.workspaceRelPath] = {
          changed: false,
          mtimeMs: entry.mtimeMs,
          sizeBytes: entry.sizeBytes,
          updatedAt: entry.updatedAt,
        };
      } else {
        // If file changed while NanoFile was closed, flag changed = true
        if (
          existing.mtimeMs !== undefined &&
          (Math.abs(existing.mtimeMs - entry.mtimeMs) > 500 || existing.sizeBytes !== entry.sizeBytes)
        ) {
          existing.changed = true;
          existing.note = `检测到本地文件变动 · ${formatLocalTimeHHMM()}`;
          existing.source = 'watcher';
        }
        existing.mtimeMs = entry.mtimeMs;
        existing.sizeBytes = entry.sizeBytes;
        existing.updatedAt = entry.updatedAt;
      }
    }
    this.schedulePersist();
  }

  public stopWatchers(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
      try {
        const data: PersistedStoreData = {
          config: this.config,
          files: this.fileMeta,
        };
        fs.writeFileSync(this.configFilePath, JSON.stringify(data, null, 2), 'utf8');
      } catch {
        // ignore
      }
    }
    for (const w of this.watchers) {
      try {
        w.close();
      } catch {
        // ignore
      }
    }
    this.watchers = [];
    for (const t of this.watchDebounceTimers.values()) clearTimeout(t);
    this.watchDebounceTimers.clear();
  }

  private restartWatchers(): void {
    this.stopWatchers();
    this.startWatchers();
  }

  private startWatchers(): void {
    const attachWatcher = (dirPath: string, recursive: boolean) => {
      try {
        const watcher = fs.watch(dirPath, { recursive }, (_eventType, rawFilename) => {
          if (!rawFilename) return;
          const filenameStr = String(rawFilename);
          if (filenameStr.split(/[\\/]/).some((seg) => IGNORED_NAMES.has(seg))) return;
          const absPath = path.resolve(dirPath, filenameStr);
          if (!isInsideDirectory(this.config.workspaceRoot, absPath)) return;
          const relPath = path.relative(this.config.workspaceRoot, absPath).replace(/\\/g, '/');
          if (!relPath || relPath.startsWith('..')) return;

          // Debounce rapid filesystem write bursts
          const prevTimer = this.watchDebounceTimers.get(relPath);
          if (prevTimer) clearTimeout(prevTimer);
          const timer = setTimeout(() => {
            this.watchDebounceTimers.delete(relPath);
            this.handleWatchedPath(absPath, relPath);
          }, 260);
          this.watchDebounceTimers.set(relPath, timer);
        });
        watcher.on('error', () => {
          // Non-fatal on restricted watch environments
        });
        this.watchers.push(watcher);
        return true;
      } catch {
        return false;
      }
    };

    // Try recursive watcher first (supported on Node 22 Linux/macOS/Windows)
    const recursiveOk = attachWatcher(this.config.workspaceRoot, true);
    if (!recursiveOk) {
      attachWatcher(this.config.workspaceRoot, false);
      for (const proj of this.listProjects()) {
        attachWatcher(proj.folderPath, false);
      }
    }
  }

  private handleWatchedPath(absPath: string, workspaceRelPath: string): void {
    const suppressedUntil = this.suppressedRelPaths.get(workspaceRelPath);
    if (suppressedUntil && Date.now() < suppressedUntil) {
      return;
    }
    if (!fs.existsSync(absPath)) {
      if (this.fileMeta[workspaceRelPath]) {
        delete this.fileMeta[workspaceRelPath];
        this.schedulePersist();
        this.emit('workspace:changed', { type: 'removed', workspaceRelPath });
      }
      return;
    }
    let st: fs.Stats;
    try {
      st = fs.statSync(absPath);
    } catch {
      return;
    }
    if (!st.isFile()) return;

    const prev = this.fileMeta[workspaceRelPath];
    const isModified =
      !prev ||
      prev.sizeBytes !== st.size ||
      (prev.mtimeMs !== undefined && Math.abs(prev.mtimeMs - st.mtimeMs) > 250);

    if (!isModified) return;

    const note = `今日 ${formatLocalTimeHHMM()} 检测到本地文件修改`;
    this.fileMeta[workspaceRelPath] = {
      changed: true,
      note,
      source: 'watcher',
      mtimeMs: st.mtimeMs,
      sizeBytes: st.size,
      updatedAt: st.mtime.toISOString(),
    };
    this.schedulePersist();
    this.emit('workspace:changed', {
      type: prev ? 'updated' : 'created',
      workspaceRelPath,
      fileId: makeStableFileId(workspaceRelPath),
      note,
    });
  }

  public suppressWatcherTemporarily(workspaceRelPath: string, ms = 1500): void {
    this.suppressedRelPaths.set(workspaceRelPath.replace(/\\/g, '/'), Date.now() + ms);
  }

  public listProjects(): ManagedProjectSummary[] {
    if (!fs.existsSync(this.config.workspaceRoot)) return [];
    const entries = fs.readdirSync(this.config.workspaceRoot, { withFileTypes: true });
    const projects: ManagedProjectSummary[] = [];

    for (const ent of entries) {
      if (!ent.isDirectory() || IGNORED_NAMES.has(ent.name) || ent.name.startsWith('.')) continue;
      const folderPath = path.join(this.config.workspaceRoot, ent.name);
      const { code, name } = parseProjectFolderHeader(ent.name);
      const files = this.scanFilesInProjectFolder(ent.name, folderPath);
      const changedCount = files.filter((f) => f.changed).length;
      const latestTs = files.reduce((max, f) => (f.updatedAt > max ? f.updatedAt : max), '');
      let folderMtime = latestTs;
      if (!folderMtime) {
        try {
          folderMtime = fs.statSync(folderPath).mtime.toISOString();
        } catch {
          folderMtime = new Date().toISOString();
        }
      }
      projects.push({
        code,
        name,
        folderName: ent.name,
        folderPath,
        fileCount: files.length,
        changedCount,
        updatedAt: folderMtime,
      });
    }

    projects.sort((a, b) => a.folderName.localeCompare(b.folderName, 'zh-CN'));
    return projects;
  }

  public ensureProjectFolder(projectCode: string, projectName?: string): { folderName: string; folderPath: string; code: string } {
    const matched = this.findProjectFolder(projectCode, projectName);
    if (matched) return matched;

    const safeCode = sanitizeFilename(projectCode || '00');
    const safeName = projectName ? sanitizeFilename(projectName) : '';
    const folderName = safeName && safeName !== safeCode ? `${safeCode}_${safeName}` : safeCode;
    const folderPath = path.resolve(this.config.workspaceRoot, folderName);
    if (!isInsideDirectory(this.config.workspaceRoot, folderPath)) {
      throw new Error('非法项目目录路径');
    }
    fs.mkdirSync(folderPath, { recursive: true });
    return { folderName, folderPath, code: safeCode };
  }

  public findProjectFolder(
    projectCode: string,
    projectName?: string
  ): { folderName: string; folderPath: string; code: string } | null {
    const projects = this.listProjects();
    if (!projects.length) return null;

    const codeNorm = String(projectCode || '').trim().toLowerCase();
    const nameNorm = String(projectName || '').trim().toLowerCase();

    // 1) Exact code or folderName match
    for (const p of projects) {
      if (codeNorm && (p.code.toLowerCase() === codeNorm || p.folderName.toLowerCase() === codeNorm)) {
        return { folderName: p.folderName, folderPath: p.folderPath, code: p.code };
      }
    }
    // 2) Prefix match on folderName (e.g. "01" matches "01_星河文化中心")
    if (codeNorm) {
      for (const p of projects) {
        const fn = p.folderName.toLowerCase();
        if (fn.startsWith(`${codeNorm}_`) || fn.startsWith(`${codeNorm}-`) || fn.startsWith(`${codeNorm} `)) {
          return { folderName: p.folderName, folderPath: p.folderPath, code: p.code };
        }
      }
    }
    // 3) Fuzzy match by projectName
    if (nameNorm) {
      for (const p of projects) {
        const fn = p.folderName.toLowerCase();
        const pn = p.name.toLowerCase();
        if (pn === nameNorm || fn.includes(nameNorm) || nameNorm.includes(pn)) {
          return { folderName: p.folderName, folderPath: p.folderPath, code: p.code };
        }
      }
    }
    // 4) Substring match on code
    if (codeNorm) {
      for (const p of projects) {
        if (p.folderName.toLowerCase().includes(codeNorm)) {
          return { folderName: p.folderName, folderPath: p.folderPath, code: p.code };
        }
      }
    }
    return null;
  }

  private walkDirRecursive(
    baseDir: string,
    currentDir: string,
    out: Array<{ absPath: string; relPath: string; stat: fs.Stats }>
  ): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (IGNORED_NAMES.has(ent.name) || ent.name.startsWith('.')) continue;
      const fullPath = path.join(currentDir, ent.name);
      if (!isInsideDirectory(this.config.workspaceRoot, fullPath)) continue;
      if (ent.isDirectory()) {
        this.walkDirRecursive(baseDir, fullPath, out);
      } else if (ent.isFile()) {
        try {
          const stat = fs.statSync(fullPath);
          const relPath = path.relative(baseDir, fullPath).replace(/\\/g, '/');
          out.push({ absPath: fullPath, relPath, stat });
        } catch {
          // skip unreadable files
        }
      }
    }
  }

  private walkAllWorkspaceFiles(): Array<{
    workspaceRelPath: string;
    absPath: string;
    mtimeMs: number;
    sizeBytes: number;
    updatedAt: string;
  }> {
    const raw: Array<{ absPath: string; relPath: string; stat: fs.Stats }> = [];
    this.walkDirRecursive(this.config.workspaceRoot, this.config.workspaceRoot, raw);
    return raw.map((item) => ({
      workspaceRelPath: item.relPath,
      absPath: item.absPath,
      mtimeMs: item.stat.mtimeMs,
      sizeBytes: item.stat.size,
      updatedAt: item.stat.mtime.toISOString(),
    }));
  }

  public scanFilesInProjectFolder(projectFolderName: string, projectFolderPath: string): HelixBlueprintFileRef[] {
    const raw: Array<{ absPath: string; relPath: string; stat: fs.Stats }> = [];
    this.walkDirRecursive(projectFolderPath, projectFolderPath, raw);

    const files: HelixBlueprintFileRef[] = raw.map((item) => {
      const workspaceRelPath = `${projectFolderName}/${item.relPath}`.replace(/\\/g, '/');
      const meta = this.fileMeta[workspaceRelPath];
      const fileName = path.basename(item.absPath).slice(0, 120);
      const version = extractFileVersion(fileName);
      const ref: HelixBlueprintFileRef = {
        id: makeStableFileId(workspaceRelPath),
        name: fileName,
        role: classifyHelixRole(fileName),
        changed: Boolean(meta?.changed),
        relativePath: item.relPath,
        updatedAt: item.stat.mtime.toISOString(),
        sizeBytes: item.stat.size,
        canUseAsBlueprint: canUseAsBlueprint(fileName),
      };
      if (version) ref.version = version;
      if (meta?.note) ref.note = meta.note.slice(0, 160);
      return ref;
    });

    // Sort: changed first, then newest updatedAt
    files.sort((a, b) => {
      if (a.changed !== b.changed) return a.changed ? -1 : 1;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
    return files;
  }

  public listProjectFiles(
    projectCode: string,
    projectName?: string
  ): {
    found: boolean;
    projectCode: string;
    folderName: string;
    folderPath: string;
    files: HelixBlueprintFileRef[];
  } {
    const matched = this.findProjectFolder(projectCode, projectName);
    if (!matched) {
      return {
        found: false,
        projectCode,
        folderName: '',
        folderPath: '',
        files: [],
      };
    }
    return {
      found: true,
      projectCode: matched.code,
      folderName: matched.folderName,
      folderPath: matched.folderPath,
      files: this.scanFilesInProjectFolder(matched.folderName, matched.folderPath),
    };
  }

  public listAllProjectsWithFiles(): Array<ManagedProjectSummary & { files: HelixBlueprintFileRef[] }> {
    return this.listProjects().map((proj) => ({
      ...proj,
      files: this.scanFilesInProjectFolder(proj.folderName, proj.folderPath),
    }));
  }

  public resolveWorkspaceFile(query: {
    projectCode?: string;
    projectName?: string;
    fileId?: string;
    fileName?: string;
  }): {
    absPath: string;
    workspaceRelPath: string;
    projectCode: string;
    projectFolderName: string;
    fileRef: HelixBlueprintFileRef;
  } | null {
    const fileId = String(query.fileId || '').trim();
    const rawFileName = String(query.fileName || '').trim();

    // Prevent path traversal indicators immediately in raw fileName
    if (rawFileName && (rawFileName.includes('..') || rawFileName.includes('\0'))) {
      return null;
    }

    const candidates = query.projectCode || query.projectName
      ? (() => {
          const proj = this.findProjectFolder(query.projectCode || '', query.projectName);
          return proj ? [proj] : this.listProjects().map((p) => ({ folderName: p.folderName, folderPath: p.folderPath, code: p.code }));
        })()
      : this.listProjects().map((p) => ({ folderName: p.folderName, folderPath: p.folderPath, code: p.code }));

    for (const proj of candidates) {
      const files = this.scanFilesInProjectFolder(proj.folderName, proj.folderPath);

      // 1) Exact fileId match
      if (fileId) {
        const hit = files.find((f) => f.id === fileId);
        if (hit) {
          const absPath = path.resolve(proj.folderPath, hit.relativePath);
          if (isInsideDirectory(this.config.workspaceRoot, absPath) && fs.existsSync(absPath)) {
            return {
              absPath,
              workspaceRelPath: `${proj.folderName}/${hit.relativePath}`,
              projectCode: proj.code,
              projectFolderName: proj.folderName,
              fileRef: hit,
            };
          }
        }
      }

      // 2) Exact relativePath or basename match on fileName
      if (rawFileName) {
        const normTarget = rawFileName.replace(/\\/g, '/').toLowerCase();
        const hit =
          files.find((f) => f.relativePath.toLowerCase() === normTarget) ||
          files.find((f) => f.name.toLowerCase() === normTarget);
        if (hit) {
          const absPath = path.resolve(proj.folderPath, hit.relativePath);
          if (isInsideDirectory(this.config.workspaceRoot, absPath) && fs.existsSync(absPath)) {
            return {
              absPath,
              workspaceRelPath: `${proj.folderName}/${hit.relativePath}`,
              projectCode: proj.code,
              projectFolderName: proj.folderName,
              fileRef: hit,
            };
          }
        }
      }
    }

    return null;
  }

  public markFileChanged(
    workspaceRelPath: string,
    note?: string,
    source: 'watcher' | 'lan' | 'desktop' = 'lan'
  ): HelixBlueprintFileRef | null {
    const normalizedRel = workspaceRelPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const absPath = path.resolve(this.config.workspaceRoot, normalizedRel);
    if (!isInsideDirectory(this.config.workspaceRoot, absPath) || !fs.existsSync(absPath)) {
      return null;
    }
    const st = fs.statSync(absPath);
    const trimmedNote = note ? note.slice(0, 160) : `今日 ${formatLocalTimeHHMM()} 已更新`;
    this.fileMeta[normalizedRel] = {
      changed: true,
      note: trimmedNote,
      source,
      mtimeMs: st.mtimeMs,
      sizeBytes: st.size,
      updatedAt: st.mtime.toISOString(),
    };
    this.schedulePersist();

    const segments = normalizedRel.split('/');
    const projectFolderName = segments[0] || '';
    const relInProject = segments.slice(1).join('/') || segments[0];
    const fileName = path.basename(absPath).slice(0, 120);
    const version = extractFileVersion(fileName);
    const ref: HelixBlueprintFileRef = {
      id: makeStableFileId(normalizedRel),
      name: fileName,
      role: classifyHelixRole(fileName),
      changed: true,
      note: trimmedNote,
      relativePath: relInProject,
      updatedAt: st.mtime.toISOString(),
      sizeBytes: st.size,
      canUseAsBlueprint: canUseAsBlueprint(fileName),
    };
    if (version) ref.version = version;

    this.emit('workspace:changed', {
      type: 'marked-changed',
      projectFolderName,
      workspaceRelPath: normalizedRel,
      file: ref,
    });
    return ref;
  }

  public ackFileChange(query: { projectCode?: string; fileId?: string; fileName?: string }): {
    ok: boolean;
    resolved?: { workspaceRelPath: string; fileId: string; fileName: string; projectCode: string };
  } {
    const hit = this.resolveWorkspaceFile(query);
    if (!hit) {
      return { ok: true };
    }
    const prev = this.fileMeta[hit.workspaceRelPath] || { changed: false };
    this.fileMeta[hit.workspaceRelPath] = {
      ...prev,
      changed: false,
    };
    this.schedulePersist();
    this.emit('helix:ack-change', {
      projectCode: hit.projectCode,
      fileId: hit.fileRef.id,
      fileName: hit.fileRef.name,
      workspaceRelPath: hit.workspaceRelPath,
    });
    return {
      ok: true,
      resolved: {
        workspaceRelPath: hit.workspaceRelPath,
        fileId: hit.fileRef.id,
        fileName: hit.fileRef.name,
        projectCode: hit.projectCode,
      },
    };
  }

  public saveBufferToProject(params: {
    projectCode: string;
    projectName?: string;
    subDir?: string;
    fileName: string;
    buffer: Buffer;
    note?: string;
    source?: 'lan' | 'desktop';
  }): { absPath: string; workspaceRelPath: string; fileRef: HelixBlueprintFileRef; projectCode: string } {
    const proj = this.ensureProjectFolder(params.projectCode, params.projectName);
    const safeName = sanitizeFilename(params.fileName);
    let targetDir = proj.folderPath;
    if (params.subDir) {
      const safeSub = sanitizeFilename(params.subDir);
      targetDir = path.resolve(proj.folderPath, safeSub);
      if (!isInsideDirectory(proj.folderPath, targetDir)) {
        throw new Error('非法子目录路径');
      }
      fs.mkdirSync(targetDir, { recursive: true });
    }
    const absPath = path.resolve(targetDir, safeName);
    if (!isInsideDirectory(this.config.workspaceRoot, absPath)) {
      throw new Error('目标文件路径超出受管工作区');
    }
    const workspaceRelPath = path.relative(this.config.workspaceRoot, absPath).replace(/\\/g, '/');
    this.suppressWatcherTemporarily(workspaceRelPath, 2000);
    fs.writeFileSync(absPath, params.buffer);
    const fileRef = this.markFileChanged(
      workspaceRelPath,
      params.note || `今日 ${formatLocalTimeHHMM()} 写入受管工作区`,
      params.source || 'desktop'
    );
    if (!fileRef) {
      throw new Error('保存文件后索引更新失败');
    }
    return { absPath, workspaceRelPath, fileRef, projectCode: proj.code };
  }
}
