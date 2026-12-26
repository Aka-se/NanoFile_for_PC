import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { HelixBridgeServer, type HelixBridgeStatus } from './server/helixBridge.ts';
import { LanTransferServer } from './server/lanTransfer.ts';
import {
  getMimeTypeForFilename,
  isInsideDirectory,
  WorkspaceStore,
} from './server/workspaceStore.ts';

export interface NanoFileServerOptions {
  port?: number;
  host?: string;
  prod?: boolean;
  baseDir?: string;
  distDir?: string;
  dataDir?: string;
  defaultWorkspaceDir?: string;
  registerSignalHandlers?: boolean;
  onHelixReveal?: (payload: {
    projectCode: string;
    projectName?: string;
    fileId: string;
    fileName: string;
    role: string;
    action: 'reveal' | 'open';
    resolvedPath: string;
    workspaceRelPath: string;
  }) => void;
  onOpenNativeFile?: (verifiedAbsPath: string) => boolean | Promise<boolean>;
}

export interface NanoFileServerHandle {
  port: number;
  host: string;
  url: string;
  helixStatus: HelixBridgeStatus;
  lanTransferUrl: string;
  store: WorkspaceStore;
  helixBridge: HelixBridgeServer;
  lanTransfer: LanTransferServer;
  close: () => Promise<void>;
}

function resolveDefaultBaseDir(): string {
  try {
    if (typeof import.meta !== 'undefined' && typeof import.meta.url === 'string' && import.meta.url) {
      return path.dirname(fileURLToPath(import.meta.url));
    }
  } catch {
    // Bundled CJS fallback
  }
  return process.cwd();
}

export async function startNanoFileServer(options: NanoFileServerOptions = {}): Promise<NanoFileServerHandle> {
  const baseDir = path.resolve(options.baseDir || resolveDefaultBaseDir());
  const requestedPort = options.port !== undefined ? options.port : Number(process.env.PORT) || 3000;
  const host = options.host || '0.0.0.0';
  const isProd = options.prod !== undefined ? options.prod : process.env.NODE_ENV === 'production';
  const distDir = path.resolve(options.distDir || path.join(baseDir, 'dist'));

  const store = new WorkspaceStore(baseDir, {
    dataDir: options.dataDir,
    defaultWorkspaceDir: options.defaultWorkspaceDir,
  });

  const desktopSseClients = new Set<Response>();

  const broadcastDesktopEvent = (eventName: string, payload: unknown): void => {
    const chunk = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of desktopSseClients) {
      try {
        res.write(chunk);
      } catch {
        desktopSseClients.delete(res);
      }
    }
  };

  const lanTransfer = new LanTransferServer({
    store,
    onFileReceived: (payload) => {
      broadcastDesktopEvent('lan:file-received', payload);
    },
    onStateChange: (kind, detail) => {
      broadcastDesktopEvent(kind, detail ?? { ts: Date.now() });
    },
  });

  const helixBridge = new HelixBridgeServer({
    store,
    getLanTransferUrl: () => lanTransfer.getLanTransferUrl(),
    onReveal: (payload) => {
      broadcastDesktopEvent('helix:reveal', payload);
      try {
        options.onHelixReveal?.(payload);
      } catch {
        // Non-fatal desktop window focus hook error
      }
    },
    onLog: (entry) => {
      broadcastDesktopEvent('helix:log', entry);
    },
    onOpenNativeFile: options.onOpenNativeFile,
  });

  store.on('workspace:changed', (payload) => {
    broadcastDesktopEvent('workspace:changed', payload);
  });

  store.on('helix:ack-change', (payload) => {
    broadcastDesktopEvent('helix:ack-change', payload);
  });

  // Start isolated Helix local bridge (127.0.0.1:<helixPort>) and LAN Transfer (0.0.0.0:<lanPort>)
  const [helixStatus, lanStatus] = await Promise.all([helixBridge.start(), lanTransfer.start()]);
  console.log(
    `[NanoFile] Helix Bridge: ${helixStatus.running ? helixStatus.baseUrl : `FAILED (${helixStatus.error})`}`
  );
  console.log(
    `[NanoFile] LAN Transfer: ${lanStatus.running ? lanTransfer.getLanTransferUrl() : `FAILED (${lanStatus.error})`}`
  );

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // Mount LAN mobile transfer web page + /api/lan/* also on main server so preview URLs can test mobile transfer immediately
  app.use(lanTransfer.createRouter());

  // Mount Helix bridge endpoints also on /api/bridge-control/helix-test for in-app self-test (while primary Helix bridge stays strictly on 127.0.0.1:47821)
  app.use('/api/bridge-control/helix-test', express.json({ limit: '1mb' }), helixBridge.createRouter());

  let boundPort = requestedPort;

  // ---- Desktop Control Plane (/api/bridge-control/*) ----
  app.get('/api/bridge-control/events', (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    desktopSseClients.add(res);
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, ts: Date.now() })}\n\n`);

    const ping = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(ping);
      }
    }, 20000);

    req.on('close', () => {
      clearInterval(ping);
      desktopSseClients.delete(res);
    });
  });

  app.get('/api/bridge-control/status', async (req: Request, res: Response) => {
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
    const reqHost = String(req.headers['x-forwarded-host'] || req.get('host') || `127.0.0.1:${boundPort}`);
    const previewOrigin = `${proto}://${reqHost}`;
    const lan = await lanTransfer.getStatusWithQr(previewOrigin);

    res.json({
      ok: true,
      config: store.getConfig(),
      helix: helixBridge.getStatus(),
      helixLogs: helixBridge.getLogs(),
      lan,
      projects: store.listAllProjectsWithFiles(),
    });
  });

  app.post('/api/bridge-control/config', express.json({ limit: '64kb' }), async (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const updated = store.updateConfig({
        helixPort: body.helixPort !== undefined ? Number(body.helixPort) : undefined,
        lanPort: body.lanPort !== undefined ? Number(body.lanPort) : undefined,
        deviceName: typeof body.deviceName === 'string' ? body.deviceName : undefined,
        workspaceRoot: typeof body.workspaceRoot === 'string' ? body.workspaceRoot : undefined,
      });

      if (updated.helixPortChanged) {
        await helixBridge.start(updated.config.helixPort);
      }
      if (updated.lanPortChanged) {
        await lanTransfer.start(updated.config.lanPort);
      }

      broadcastDesktopEvent('bridge:config-updated', { config: updated.config });
      res.json({
        ok: true,
        config: updated.config,
        helix: helixBridge.getStatus(),
        lanRunning: (await lanTransfer.getStatusWithQr()).running,
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: err instanceof Error ? err.message : '配置更新失败' });
    }
  });

  app.post('/api/bridge-control/pair/refresh', (_req: Request, res: Response) => {
    const pair = lanTransfer.rotatePairingCode();
    res.json({ ok: true, ...pair });
  });

  app.post('/api/bridge-control/pair/revoke', express.json({ limit: '32kb' }), (req: Request, res: Response) => {
    const peerId = String(req.body?.peerId || '').trim();
    if (!peerId) {
      res.status(400).json({ ok: false, error: 'Missing peerId' });
      return;
    }
    lanTransfer.revokeSession(peerId);
    res.json({ ok: true });
  });

  app.post('/api/bridge-control/push-file', express.json({ limit: '64kb' }), (req: Request, res: Response) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const hit = store.resolveWorkspaceFile({
        projectCode: typeof body.projectCode === 'string' ? body.projectCode : undefined,
        fileId: typeof body.fileId === 'string' ? body.fileId : undefined,
        fileName: typeof body.fileName === 'string' ? body.fileName : undefined,
      });
      if (!hit) {
        res.status(404).json({ ok: false, error: '受管工作区未找到该文件' });
        return;
      }
      const shared = lanTransfer.addWorkspaceFileToShareTray({
        absPath: hit.absPath,
        name: hit.fileRef.name,
        workspaceRelPath: hit.workspaceRelPath,
        projectCode: hit.projectCode,
      });
      res.json({ ok: true, shared: { ...shared, absPath: undefined } });
    } catch (err) {
      res.status(400).json({ ok: false, error: err instanceof Error ? err.message : '推送失败' });
    }
  });

  app.post('/api/bridge-control/shared/remove', express.json({ limit: '32kb' }), (req: Request, res: Response) => {
    const shareId = String(req.body?.shareId || '').trim();
    if (!shareId) {
      res.status(400).json({ ok: false, error: 'Missing shareId' });
      return;
    }
    lanTransfer.removeSharedFile(shareId);
    res.json({ ok: true });
  });

  // Upload a file from Desktop NanoFile UI directly into managed workspace (and optionally push to LAN tray)
  app.post(
    '/api/bridge-control/workspace/upload',
    express.raw({ type: 'application/octet-stream', limit: '80mb' }),
    (req: Request, res: Response) => {
      try {
        const projectCode = String(req.query.projectCode || '01').trim();
        const projectName = typeof req.query.projectName === 'string' ? req.query.projectName.trim() : undefined;
        const fileName = String(req.query.fileName || 'file.bin').trim();
        const subDir = typeof req.query.subDir === 'string' ? req.query.subDir.trim() : undefined;
        const pushToLan = req.query.pushToLan === '1' || req.query.pushToLan === 'true';
        const note = typeof req.query.note === 'string' ? req.query.note.trim() : undefined;
        const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);

        const saved = store.saveBufferToProject({
          projectCode,
          projectName,
          subDir,
          fileName,
          buffer: buf,
          note: note || '由桌面清匣同步至受管工作区',
          source: 'desktop',
        });

        let sharedItem = null;
        if (pushToLan) {
          sharedItem = lanTransfer.addWorkspaceFileToShareTray({
            absPath: saved.absPath,
            name: saved.fileRef.name,
            workspaceRelPath: saved.workspaceRelPath,
            projectCode: saved.projectCode,
          });
        }

        res.json({
          ok: true,
          projectCode: saved.projectCode,
          workspaceRelPath: saved.workspaceRelPath,
          file: saved.fileRef,
          shared: sharedItem ? { ...sharedItem, absPath: undefined } : null,
        });
      } catch (err) {
        res.status(400).json({ ok: false, error: err instanceof Error ? err.message : '写入受管工作区失败' });
      }
    }
  );

  // Stream any managed workspace file to the NanoFile desktop previewer (strict workspace confinement)
  app.get('/api/bridge-control/workspace/file', (req: Request, res: Response) => {
    const fileId = typeof req.query.fileId === 'string' ? req.query.fileId.trim() : undefined;
    const projectCode = typeof req.query.projectCode === 'string' ? req.query.projectCode.trim() : undefined;
    const fileName = typeof req.query.fileName === 'string' ? req.query.fileName.trim() : undefined;

    const hit = store.resolveWorkspaceFile({ projectCode, fileId, fileName });
    const cfg = store.getConfig();
    if (!hit || !isInsideDirectory(cfg.workspaceRoot, hit.absPath) || !fs.existsSync(hit.absPath)) {
      res.status(404).json({ ok: false, error: 'File not found' });
      return;
    }
    const stat = fs.statSync(hit.absPath);
    res.setHeader('Content-Type', getMimeTypeForFilename(hit.fileRef.name));
    res.setHeader('Content-Length', String(stat.size));
    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(hit.fileRef.name)}`);
    fs.createReadStream(hit.absPath).pipe(res);
  });

  app.post('/api/bridge-control/workspace/ack', express.json({ limit: '32kb' }), (req: Request, res: Response) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const result = store.ackFileChange({
      projectCode: typeof body.projectCode === 'string' ? body.projectCode : undefined,
      fileId: typeof body.fileId === 'string' ? body.fileId : undefined,
      fileName: typeof body.fileName === 'string' ? body.fileName : undefined,
    });
    res.json(result);
  });

  app.post('/api/bridge-control/workspace/mark-changed', express.json({ limit: '32kb' }), (req: Request, res: Response) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const hit = store.resolveWorkspaceFile({
      projectCode: typeof body.projectCode === 'string' ? body.projectCode : undefined,
      fileId: typeof body.fileId === 'string' ? body.fileId : undefined,
      fileName: typeof body.fileName === 'string' ? body.fileName : undefined,
    });
    if (!hit) {
      res.status(404).json({ ok: false, error: 'File not found' });
      return;
    }
    const note = typeof body.note === 'string' && body.note.trim() ? body.note.trim() : '手动标记图纸有新变动（Helix 雷达将标红）';
    const file = store.markFileChanged(hit.workspaceRelPath, note, 'desktop');
    res.json({ ok: true, file });
  });

  app.post('/api/bridge-control/workspace/create-project', express.json({ limit: '32kb' }), (req: Request, res: Response) => {
    try {
      const code = String(req.body?.code || '').trim();
      const name = String(req.body?.name || '').trim();
      if (!code) {
        res.status(400).json({ ok: false, error: '请输入项目编号' });
        return;
      }
      const created = store.ensureProjectFolder(code, name);
      broadcastDesktopEvent('workspace:changed', { type: 'project-created', ...created });
      res.json({ ok: true, project: created });
    } catch (err) {
      res.status(400).json({ ok: false, error: err instanceof Error ? err.message : '创建项目失败' });
    }
  });

  // Mount Vite dev middleware or static dist/
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const httpServer = http.createServer(app);
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(requestedPort, host, () => {
      const addr = httpServer.address();
      if (addr && typeof addr === 'object') {
        boundPort = addr.port;
      }
      console.log(`[NanoFile] Main App running on http://${host}:${boundPort}`);
      resolve();
    });
  });

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    for (const res of desktopSseClients) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    desktopSseClients.clear();
    store.stopWatchers();
    await Promise.all([helixBridge.stop(), lanTransfer.stop()]);
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
    });
  };

  if (options.registerSignalHandlers !== false) {
    const shutdown = async () => {
      await close();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  }

  const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host;
  return {
    port: boundPort,
    host,
    url: `http://${displayHost}:${boundPort}`,
    helixStatus: helixBridge.getStatus(),
    lanTransferUrl: lanTransfer.getLanTransferUrl(),
    store,
    helixBridge,
    lanTransfer,
    close,
  };
}

if (process.env.NANOFILE_EMBEDDED !== '1') {
  startNanoFileServer().catch((err) => {
    console.error('[NanoFile] Server boot failed:', err);
    process.exit(1);
  });
}
