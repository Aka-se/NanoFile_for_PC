import { execFile } from 'child_process';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import {
  BLUEPRINT_MIME_MAP,
  isInsideDirectory,
  type WorkspaceStore,
} from './workspaceStore.ts';

export interface HelixBridgeLogEntry {
  id: string;
  time: string;
  method: string;
  path: string;
  status: number;
  summary: string;
}

export interface HelixBridgeStatus {
  running: boolean;
  host: string;
  port: number;
  baseUrl: string;
  protocolVersion: string;
  appVersion: string;
  error?: string;
}

export class HelixBridgeServer {
  private readonly store: WorkspaceStore;
  private readonly getLanTransferUrl: () => string;
  private readonly onRevealCallback: (payload: {
    projectCode: string;
    projectName?: string;
    fileId: string;
    fileName: string;
    role: string;
    action: 'reveal' | 'open';
    resolvedPath: string;
    workspaceRelPath: string;
  }) => void;
  private readonly onLogCallback: (entry: HelixBridgeLogEntry) => void;
  private readonly onOpenNativeFile?: (verifiedAbsPath: string) => boolean | Promise<boolean>;

  private app: Express;
  private server: http.Server | null = null;
  private boundPort: number;
  private running = false;
  private lastError = '';
  private logs: HelixBridgeLogEntry[] = [];

  public readonly protocolVersion = '1.0';
  public readonly appVersion = '0.5.0';

  constructor(opts: {
    store: WorkspaceStore;
    getLanTransferUrl: () => string;
    onReveal: HelixBridgeServer['onRevealCallback'];
    onLog: HelixBridgeServer['onLogCallback'];
    onOpenNativeFile?: (verifiedAbsPath: string) => boolean | Promise<boolean>;
  }) {
    this.store = opts.store;
    this.getLanTransferUrl = opts.getLanTransferUrl;
    this.onRevealCallback = opts.onReveal;
    this.onLogCallback = opts.onLog;
    this.onOpenNativeFile = opts.onOpenNativeFile;
    this.boundPort = this.store.getConfig().helixPort;
    this.app = express();
    this.app.disable('x-powered-by');
    this.configureRoutes(this.app);
  }

  private pushLog(method: string, reqPath: string, status: number, summary: string): void {
    const now = new Date();
    const entry: HelixBridgeLogEntry = {
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      time: now.toTimeString().slice(0, 8),
      method,
      path: reqPath,
      status,
      summary,
    };
    this.logs.unshift(entry);
    if (this.logs.length > 40) this.logs.length = 40;
    this.onLogCallback(entry);
  }

  public getLogs(): HelixBridgeLogEntry[] {
    return [...this.logs];
  }

  public getStatus(): HelixBridgeStatus {
    return {
      running: this.running,
      host: '127.0.0.1',
      port: this.boundPort,
      baseUrl: `http://127.0.0.1:${this.boundPort}`,
      protocolVersion: this.protocolVersion,
      appVersion: this.appVersion,
      error: this.lastError || undefined,
    };
  }

  public createRouter(): express.Router {
    const router = express.Router();
    this.mountHelixEndpoints(router);
    return router;
  }

  private configureRoutes(app: Express): void {
    app.use(express.json({ limit: '1mb' }));
    app.use('/api/helix', this.createRouter());
    app.use((_req, res) => {
      res.status(404).json({ ok: false, error: 'Not Found' });
    });
  }

  private mountHelixEndpoints(router: express.Router): void {
    // Mandatory CORS + Private Network Access headers per docs/NANOFILE_BRIDGE_PROTOCOL.md
    router.use((req: Request, res: Response, next: NextFunction) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
      res.setHeader('Cache-Control', 'no-store');
      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
      next();
    });

    // 2.1 GET /api/helix/health
    router.get('/health', (_req: Request, res: Response) => {
      const cfg = this.store.getConfig();
      const payload = {
        ok: true,
        app: 'NanoFile',
        protocolVersion: this.protocolVersion,
        appVersion: this.appVersion,
        lanTransferUrl: this.getLanTransferUrl(),
        deviceName: cfg.deviceName,
      };
      this.pushLog('GET', '/api/helix/health', 200, `在线 · 设备 ${cfg.deviceName}`);
      res.status(200).json(payload);
    });

    // 2.2 GET /api/helix/projects/:projectCode/files?projectName=...
    router.get('/projects/:projectCode/files', (req: Request, res: Response) => {
      const projectCode = String(req.params.projectCode || '').trim();
      const projectName = typeof req.query.projectName === 'string' ? req.query.projectName.trim() : undefined;

      if (!projectCode || projectCode.includes('..') || projectCode.includes('\0')) {
        this.pushLog('GET', `/api/helix/projects/${projectCode}/files`, 400, '非法项目编号');
        res.status(400).json({ ok: false, error: 'Invalid projectCode' });
        return;
      }

      const result = this.store.listProjectFiles(projectCode, projectName);
      const changedCount = result.files.filter((f) => f.changed).length;
      this.pushLog(
        'GET',
        `/api/helix/projects/${projectCode}/files`,
        200,
        result.found
          ? `命中 ${result.folderName} · ${result.files.length} 个文件（${changedCount} 变动）`
          : `未找到匹配项目 ${projectCode}，返回空列表`
      );

      res.status(200).json({
        ok: true,
        projectCode: result.found ? result.projectCode : projectCode,
        folderPath: result.folderPath,
        files: result.files,
      });
    });

    // 2.3 POST /api/helix/reveal
    router.post('/reveal', (req: Request, res: Response) => {
      const body = (req.body || {}) as Record<string, unknown>;
      const projectCode = String(body.projectCode || '').trim();
      const projectName = typeof body.projectName === 'string' ? body.projectName.trim() : undefined;
      const fileId = typeof body.fileId === 'string' ? body.fileId.trim() : undefined;
      const fileName = typeof body.fileName === 'string' ? body.fileName.trim() : undefined;
      const role = typeof body.role === 'string' ? body.role.trim() : 'other';
      const action: 'reveal' | 'open' = body.action === 'open' ? 'open' : 'reveal';

      const hit = this.store.resolveWorkspaceFile({ projectCode, projectName, fileId, fileName });
      if (!hit) {
        this.pushLog('POST', '/api/helix/reveal', 404, `未找到目标文件 ${fileName || fileId || ''}`);
        res.status(404).json({ ok: false, opened: false, error: 'File not found in managed workspace' });
        return;
      }

      // Strict workspace confinement re-check before reveal/open
      const cfg = this.store.getConfig();
      if (!isInsideDirectory(cfg.workspaceRoot, hit.absPath)) {
        this.pushLog('POST', '/api/helix/reveal', 403, '拒绝越界路径请求');
        res.status(403).json({ ok: false, opened: false, error: 'Path outside managed workspace' });
        return;
      }

      // Notify desktop UI via SSE to focus, highlight, and open inspector
      this.onRevealCallback({
        projectCode: hit.projectCode,
        projectName,
        fileId: hit.fileRef.id,
        fileName: hit.fileRef.name,
        role: hit.fileRef.role || role,
        action,
        resolvedPath: hit.absPath,
        workspaceRelPath: hit.workspaceRelPath,
      });

      let systemOpenAttempted = false;
      if (action === 'open') {
        systemOpenAttempted = this.openWithOsDefaultApp(hit.absPath);
      }

      this.pushLog(
        'POST',
        '/api/helix/reveal',
        200,
        `${action === 'open' ? '打开' : '定位'} ${hit.fileRef.name}${systemOpenAttempted ? ' (已调用系统默认程序)' : ''}`
      );

      res.status(200).json({
        ok: true,
        opened: true,
        resolvedPath: hit.absPath,
      });
    });

    // 2.4 POST /api/helix/ack-change
    router.post('/ack-change', (req: Request, res: Response) => {
      const body = (req.body || {}) as Record<string, unknown>;
      const projectCode = typeof body.projectCode === 'string' ? body.projectCode.trim() : undefined;
      const fileId = typeof body.fileId === 'string' ? body.fileId.trim() : undefined;
      const fileName = typeof body.fileName === 'string' ? body.fileName.trim() : undefined;

      const acked = this.store.ackFileChange({ projectCode, fileId, fileName });
      this.pushLog(
        'POST',
        '/api/helix/ack-change',
        200,
        acked.resolved ? `已消除变动红点 · ${acked.resolved.fileName}` : `确认变动（目标未命中）`
      );
      res.status(200).json({ ok: true });
    });

    // 2.5 GET /api/helix/file-blob?projectCode=...&fileName=...&fileId=...
    router.get('/file-blob', (req: Request, res: Response) => {
      const projectCode = typeof req.query.projectCode === 'string' ? req.query.projectCode.trim() : undefined;
      const projectName = typeof req.query.projectName === 'string' ? req.query.projectName.trim() : undefined;
      const fileId = typeof req.query.fileId === 'string' ? req.query.fileId.trim() : undefined;
      const fileName = typeof req.query.fileName === 'string' ? req.query.fileName.trim() : undefined;

      if (fileName && (fileName.includes('..') || fileName.includes('\0') || path.isAbsolute(fileName))) {
        this.pushLog('GET', '/api/helix/file-blob', 403, '拦截非法路径穿越参数');
        res.status(403).json({ ok: false, error: 'Path traversal blocked' });
        return;
      }

      const hit = this.store.resolveWorkspaceFile({ projectCode, projectName, fileId, fileName });
      if (!hit) {
        this.pushLog('GET', '/api/helix/file-blob', 404, `未找到底图 ${fileName || fileId || ''}`);
        res.status(404).json({ ok: false, error: 'Blueprint file not found' });
        return;
      }

      const cfg = this.store.getConfig();
      if (!isInsideDirectory(cfg.workspaceRoot, hit.absPath)) {
        this.pushLog('GET', '/api/helix/file-blob', 403, '拒绝读取工作区外文件');
        res.status(403).json({ ok: false, error: 'Forbidden path' });
        return;
      }

      // Security baseline Section 5.3: strict allowlist of PDF / image blueprint extensions only
      const ext = path.extname(hit.absPath).toLowerCase();
      const mimeType = BLUEPRINT_MIME_MAP[ext];
      if (!mimeType) {
        this.pushLog('GET', '/api/helix/file-blob', 403, `拒绝非底图格式 (${ext || 'unknown'})`);
        res.status(403).json({
          ok: false,
          error: 'Only blueprint PDF/image formats (.pdf, .png, .jpg, .jpeg, .webp, .svg) are allowed',
        });
        return;
      }

      try {
        const stat = fs.statSync(hit.absPath);
        const encodedName = encodeURIComponent(hit.fileRef.name);
        res.status(200);
        res.setHeader('Content-Type', mimeType);
        res.setHeader('Content-Length', String(stat.size));
        res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodedName}`);
        const stream = fs.createReadStream(hit.absPath);
        stream.on('error', () => {
          if (!res.headersSent) res.status(500).json({ ok: false, error: 'Stream read error' });
        });
        stream.pipe(res);
        this.pushLog('GET', '/api/helix/file-blob', 200, `流式返回底图 ${hit.fileRef.name} (${mimeType})`);
      } catch {
        this.pushLog('GET', '/api/helix/file-blob', 500, '文件读取失败');
        res.status(500).json({ ok: false, error: 'Failed to read file' });
      }
    });
  }

  private openWithOsDefaultApp(verifiedAbsPath: string): boolean {
    try {
      if (this.onOpenNativeFile) {
        const res = this.onOpenNativeFile(verifiedAbsPath);
        if (res && typeof (res as Promise<boolean>).then === 'function') {
          (res as Promise<boolean>).catch(() => {});
          return true;
        }
        return Boolean(res);
      }
      // Strictly use execFile (NO shell) with verified workspace-confined path
      if (process.platform === 'darwin') {
        const child = execFile('open', [verifiedAbsPath], { timeout: 5000 }, () => {});
        child.unref();
        return true;
      }
      if (process.platform === 'win32') {
        const child = execFile('explorer.exe', [verifiedAbsPath], { timeout: 5000 }, () => {});
        child.unref();
        return true;
      }
      // Linux desktop environments (no-op safely when headless container has no xdg-open)
      if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) {
        const child = execFile('xdg-open', [verifiedAbsPath], { timeout: 5000 }, () => {});
        child.unref();
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  public async start(port?: number): Promise<HelixBridgeStatus> {
    const targetPort = port ?? this.store.getConfig().helixPort;
    await this.stop();
    this.boundPort = targetPort;
    this.lastError = '';

    return new Promise((resolve) => {
      const srv = http.createServer(this.app);
      srv.on('error', (err: NodeJS.ErrnoException) => {
        this.running = false;
        this.lastError =
          err.code === 'EADDRINUSE'
            ? `端口 127.0.0.1:${targetPort} 已被占用，请在设置中更换端口`
            : err.message || '启动失败';
        resolve(this.getStatus());
      });
      // Strictly bind 127.0.0.1 (loopback only — never exposed to LAN)
      srv.listen(targetPort, '127.0.0.1', () => {
        this.server = srv;
        this.running = true;
        this.lastError = '';
        resolve(this.getStatus());
      });
    });
  }

  public async stop(): Promise<void> {
    if (!this.server) {
      this.running = false;
      return;
    }
    const srv = this.server;
    this.server = null;
    this.running = false;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }
}
