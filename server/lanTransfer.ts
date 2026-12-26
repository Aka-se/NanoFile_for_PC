import { Bonjour, type Browser, type Service } from 'bonjour-service';
import crypto from 'crypto';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import QRCode from 'qrcode';
import { buildMobileTransferHtml } from './mobileTransferPage.ts';
import {
  formatLocalTimeHHMM,
  getMimeTypeForFilename,
  isInsideDirectory,
  sanitizeFilename,
  type HelixBlueprintFileRef,
  type WorkspaceStore,
} from './workspaceStore.ts';

export interface PairedDeviceSession {
  token: string;
  peerId: string;
  deviceName: string;
  platform: 'iOS' | 'Android' | 'macOS' | 'Windows' | 'Other';
  ip: string;
  pairedAt: string;
  expiresAt: number;
}

export interface DiscoveredMdnsPeer {
  id: string;
  deviceName: string;
  host: string;
  ip: string;
  port: number;
  transferUrl: string;
  appVersion: string;
  lastSeen: string;
}

export interface LanSharedFileItem {
  shareId: string;
  name: string;
  absPath: string;
  workspaceRelPath?: string;
  projectCode?: string;
  sizeBytes: number;
  mimeType: string;
  fromDevice: string;
  createdAt: string;
  createdLabel: string;
}

interface ActiveChunkUpload {
  uploadId: string;
  projectCode: string;
  fileName: string;
  totalSize: number;
  chunkSize: number;
  totalChunks: number;
  receivedChunks: Set<number>;
  stagingDir: string;
  fromDevice: string;
  alsoRelay: boolean;
  createdAt: number;
}

interface AuthedRequest extends Request {
  lanSession?: PairedDeviceSession;
}

const MAX_UPLOAD_SIZE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB cap
const MAX_CHUNK_SIZE_BYTES = 8 * 1024 * 1024; // 8 MB cap
const MAX_TOTAL_CHUNKS = 2048;

export function detectLanIpv4(): string {
  const ifaces = os.networkInterfaces();
  const candidates: Array<{ address: string; priority: number }> = [];

  for (const [name, list] of Object.entries(ifaces)) {
    if (!list) continue;
    const lower = name.toLowerCase();
    // Skip virtual docker/veth/loopback when real NICs exist
    const isVirtual = /^(lo|docker|br-|veth|virbr|vmnet|utun|tun|tap)/.test(lower);
    const isWifiOrEth = /^(en|eth|wlan|wi-fi|wifi|ethernet)/.test(lower);

    for (const addr of list) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      let priority = 50;
      if (addr.address.startsWith('192.168.')) priority += 30;
      else if (addr.address.startsWith('10.')) priority += 20;
      else if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(addr.address)) priority += 15;
      if (isWifiOrEth) priority += 20;
      if (isVirtual) priority -= 35;
      candidates.push({ address: addr.address, priority });
    }
  }

  candidates.sort((a, b) => b.priority - a.priority);
  return candidates[0]?.address || '127.0.0.1';
}

function detectPlatformFromUA(ua: string): PairedDeviceSession['platform'] {
  if (/iPhone|iPad|iPod/i.test(ua)) return 'iOS';
  if (/Android/i.test(ua)) return 'Android';
  if (/Macintosh|Mac OS/i.test(ua)) return 'macOS';
  if (/Windows/i.test(ua)) return 'Windows';
  return 'Other';
}

export class LanTransferServer {
  private readonly store: WorkspaceStore;
  private readonly onFileReceivedCallback: (payload: {
    projectCode: string;
    file: HelixBlueprintFileRef;
    fromDevice: string;
    workspaceRelPath: string;
  }) => void;
  private readonly onStateChangeCallback: (kind: string, detail?: unknown) => void;

  private app: Express;
  private server: http.Server | null = null;
  private boundPort: number;
  private lanIp: string;
  private running = false;
  private lastError = '';

  // One-time 4-digit pairing code + rate limiting + in-memory sessions
  private pairingCode = '';
  private pairingCodeExpiresAt = 0;
  private pairAttemptsByIp = new Map<string, { count: number; resetAt: number }>();
  private sessions = new Map<string, PairedDeviceSession>();
  private oneTimeTickets = new Map<
    string,
    { kind: 'sse' | 'download' | 'project-file'; sessionToken: string; shareId?: string; fileId?: string; projectCode?: string; expiresAt: number }
  >();

  // SSE streams for paired mobile/LAN clients (keyed by peerId)
  private lanSseClients = new Map<string, Set<Response>>();

  // Chunked resumable uploads & shared relay tray
  private activeUploads = new Map<string, ActiveChunkUpload>();
  private sharedFiles: LanSharedFileItem[] = [];

  // mDNS / Bonjour discovery
  private bonjour: Bonjour | null = null;
  private mdnsService: Service | null = null;
  private mdnsBrowser: Browser | null = null;
  private mdnsPeers = new Map<string, DiscoveredMdnsPeer>();
  private readonly selfInstanceId = crypto.randomBytes(4).toString('hex');

  constructor(opts: {
    store: WorkspaceStore;
    onFileReceived: LanTransferServer['onFileReceivedCallback'];
    onStateChange: LanTransferServer['onStateChangeCallback'];
  }) {
    this.store = opts.store;
    this.onFileReceivedCallback = opts.onFileReceived;
    this.onStateChangeCallback = opts.onStateChange;
    this.boundPort = this.store.getConfig().lanPort;
    this.lanIp = detectLanIpv4();
    this.rotatePairingCode();

    this.app = express();
    this.app.disable('x-powered-by');
    this.app.use(this.createRouter());
  }

  public getLanTransferUrl(): string {
    this.lanIp = detectLanIpv4();
    return `http://${this.lanIp}:${this.boundPort}/transfer`;
  }

  public getPairingCode(): { code: string; expiresAt: string } {
    if (!this.pairingCode || Date.now() > this.pairingCodeExpiresAt) {
      this.rotatePairingCode();
    }
    return {
      code: this.pairingCode,
      expiresAt: new Date(this.pairingCodeExpiresAt).toISOString(),
    };
  }

  public rotatePairingCode(): { code: string; expiresAt: string } {
    this.pairingCode = String(crypto.randomInt(1000, 10000));
    this.pairingCodeExpiresAt = Date.now() + 10 * 60 * 1000; // 10 min rolling validity
    this.onStateChangeCallback('lan:pairing-updated');
    return {
      code: this.pairingCode,
      expiresAt: new Date(this.pairingCodeExpiresAt).toISOString(),
    };
  }

  public revokeSession(peerId: string): boolean {
    let removed = false;
    for (const [token, sess] of this.sessions.entries()) {
      if (sess.peerId === peerId) {
        this.sessions.delete(token);
        removed = true;
      }
    }
    const clients = this.lanSseClients.get(peerId);
    if (clients) {
      for (const res of clients) {
        try { res.end(); } catch { /* ignore */ }
      }
      this.lanSseClients.delete(peerId);
    }
    if (removed) {
      this.broadcastLanPeers();
      this.onStateChangeCallback('lan:sessions-updated');
    }
    return removed;
  }

  public getPairedDevices(): Array<Omit<PairedDeviceSession, 'token'>> {
    const now = Date.now();
    const out: Array<Omit<PairedDeviceSession, 'token'>> = [];
    for (const [token, sess] of this.sessions.entries()) {
      if (sess.expiresAt < now) {
        this.sessions.delete(token);
        continue;
      }
      const { token: _t, ...pub } = sess;
      out.push(pub);
    }
    return out;
  }

  public getMdnsPeers(): DiscoveredMdnsPeer[] {
    return Array.from(this.mdnsPeers.values());
  }

  public getSharedFiles(): Array<Omit<LanSharedFileItem, 'absPath'>> {
    return this.sharedFiles
      .filter((item) => fs.existsSync(item.absPath))
      .map(({ absPath: _p, ...rest }) => rest);
  }

  public addWorkspaceFileToShareTray(params: {
    absPath: string;
    name: string;
    workspaceRelPath?: string;
    projectCode?: string;
    fromDevice?: string;
  }): LanSharedFileItem {
    const cfg = this.store.getConfig();
    const resolved = path.resolve(params.absPath);
    if (!isInsideDirectory(cfg.workspaceRoot, resolved) || !fs.existsSync(resolved)) {
      throw new Error('只能推送受管工作区内的有效文件');
    }
    const stat = fs.statSync(resolved);
    const existing = this.sharedFiles.find((f) => f.absPath === resolved);
    if (existing) {
      existing.sizeBytes = stat.size;
      existing.createdAt = new Date().toISOString();
      existing.createdLabel = `今日 ${formatLocalTimeHHMM()}`;
      this.broadcastLanEvent('shared:update', { count: this.sharedFiles.length });
      this.onStateChangeCallback('lan:shared-updated');
      return existing;
    }

    const item: LanSharedFileItem = {
      shareId: `sh_${crypto.randomBytes(6).toString('hex')}`,
      name: sanitizeFilename(params.name),
      absPath: resolved,
      workspaceRelPath: params.workspaceRelPath,
      projectCode: params.projectCode,
      sizeBytes: stat.size,
      mimeType: getMimeTypeForFilename(params.name),
      fromDevice: params.fromDevice || cfg.deviceName,
      createdAt: new Date().toISOString(),
      createdLabel: `今日 ${formatLocalTimeHHMM()}`,
    };
    this.sharedFiles.unshift(item);
    if (this.sharedFiles.length > 60) this.sharedFiles.length = 60;
    this.broadcastLanEvent('shared:update', { count: this.sharedFiles.length });
    this.onStateChangeCallback('lan:shared-updated');
    return item;
  }

  public removeSharedFile(shareId: string): boolean {
    const idx = this.sharedFiles.findIndex((f) => f.shareId === shareId);
    if (idx < 0) return false;
    this.sharedFiles.splice(idx, 1);
    this.broadcastLanEvent('shared:update', { count: this.sharedFiles.length });
    this.onStateChangeCallback('lan:shared-updated');
    return true;
  }

  public async getStatusWithQr(previewOrigin?: string): Promise<{
    running: boolean;
    host: string;
    port: number;
    lanIp: string;
    lanTransferUrl: string;
    pairUrl: string;
    previewPairUrl: string;
    pairingCode: string;
    pairingExpiresAt: string;
    qrSvg: string;
    previewQrSvg: string;
    pairedDevices: Array<Omit<PairedDeviceSession, 'token'>>;
    mdnsPeers: DiscoveredMdnsPeer[];
    sharedFiles: Array<Omit<LanSharedFileItem, 'absPath'>>;
    mdnsActive: boolean;
    error?: string;
  }> {
    const pair = this.getPairingCode();
    const baseTransferUrl = this.getLanTransferUrl();
    const pairUrl = `${baseTransferUrl}?pair=${pair.code}`;
    const cleanPreviewOrigin = (previewOrigin || '').replace(/\/+$/, '');
    const previewPairUrl = cleanPreviewOrigin ? `${cleanPreviewOrigin}/transfer?pair=${pair.code}` : pairUrl;

    let qrSvg = '';
    let previewQrSvg = '';
    try {
      qrSvg = await QRCode.toString(pairUrl, { type: 'svg', margin: 1, width: 180 });
      previewQrSvg =
        previewPairUrl === pairUrl
          ? qrSvg
          : await QRCode.toString(previewPairUrl, { type: 'svg', margin: 1, width: 180 });
    } catch {
      // ignore QR rendering failure
    }

    return {
      running: this.running,
      host: '0.0.0.0',
      port: this.boundPort,
      lanIp: this.lanIp,
      lanTransferUrl: baseTransferUrl,
      pairUrl,
      previewPairUrl,
      pairingCode: pair.code,
      pairingExpiresAt: pair.expiresAt,
      qrSvg,
      previewQrSvg,
      pairedDevices: this.getPairedDevices(),
      mdnsPeers: this.getMdnsPeers(),
      sharedFiles: this.getSharedFiles(),
      mdnsActive: Boolean(this.bonjour),
      error: this.lastError || undefined,
    };
  }

  private getStagingRoot(): string {
    const root = path.join(this.store.getConfig().workspaceRoot, '.nanofile-staging');
    fs.mkdirSync(root, { recursive: true });
    return root;
  }

  private requireLanAuth = (req: AuthedRequest, res: Response, next: NextFunction): void => {
    const authHeader = String(req.headers.authorization || '');
    const match = authHeader.match(/^Bearer\s+([a-f0-9]{32,128})$/i);
    if (!match) {
      res.status(401).json({ ok: false, error: '未配对或凭证无效，请先输入 4 位配对码' });
      return;
    }
    const token = match[1];
    const sess = this.sessions.get(token);
    if (!sess || sess.expiresAt < Date.now()) {
      if (sess) this.sessions.delete(token);
      res.status(401).json({ ok: false, error: '配对会话已过期，请重新扫码配对' });
      return;
    }
    req.lanSession = sess;
    next();
  };

  private issueOneTimeTicket(
    kind: 'sse' | 'download' | 'project-file',
    sessionToken: string,
    extra?: { shareId?: string; fileId?: string; projectCode?: string }
  ): string {
    const ticket = crypto.randomBytes(20).toString('hex');
    this.oneTimeTickets.set(ticket, {
      kind,
      sessionToken,
      shareId: extra?.shareId,
      fileId: extra?.fileId,
      projectCode: extra?.projectCode,
      expiresAt: Date.now() + 3 * 60 * 1000, // 3 minutes
    });
    // Prune expired tickets
    const now = Date.now();
    for (const [k, v] of this.oneTimeTickets.entries()) {
      if (v.expiresAt < now) this.oneTimeTickets.delete(k);
    }
    return ticket;
  }

  private broadcastLanEvent(eventName: string, payload: unknown, targetPeerId?: string): void {
    const line = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    if (targetPeerId) {
      const set = this.lanSseClients.get(targetPeerId);
      if (set) {
        for (const res of set) {
          try { res.write(line); } catch { /* ignore */ }
        }
      }
      return;
    }
    for (const set of this.lanSseClients.values()) {
      for (const res of set) {
        try { res.write(line); } catch { /* ignore */ }
      }
    }
  }

  private broadcastLanPeers(): void {
    const peers = this.getPairedDevices().map((p) => ({
      peerId: p.peerId,
      deviceName: p.deviceName,
      platform: p.platform,
    }));
    this.broadcastLanEvent('peers:update', { peers });
  }

  public createRouter(): express.Router {
    const router = express.Router();

    // Serve Zero-Install Mobile Web Transfer App
    router.get('/transfer', (_req: Request, res: Response) => {
      const cfg = this.store.getConfig();
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.send(buildMobileTransferHtml({ deviceName: cfg.deviceName, lanUrl: this.getLanTransferUrl() }));
    });

    router.get('/api/lan/info', (_req: Request, res: Response) => {
      const cfg = this.store.getConfig();
      res.json({
        ok: true,
        deviceName: cfg.deviceName,
        lanTransferUrl: this.getLanTransferUrl(),
        requiresPairing: true,
      });
    });

    // Pair with 4-digit one-time pairing code (rate-limited)
    router.post('/api/lan/pair', express.json({ limit: '64kb' }), (req: Request, res: Response) => {
      const ip = req.ip || req.socket.remoteAddress || 'unknown';
      const now = Date.now();
      const rec = this.pairAttemptsByIp.get(ip);
      if (rec && rec.resetAt > now && rec.count >= 12) {
        res.status(429).json({ ok: false, error: '尝试次数过多，请 5 分钟后再试' });
        return;
      }

      const body = (req.body || {}) as Record<string, unknown>;
      const inputCode = String(body.code || '').trim();
      const active = this.getPairingCode();

      const valid =
        inputCode.length === active.code.length &&
        crypto.timingSafeEqual(Buffer.from(inputCode), Buffer.from(active.code));

      if (!valid) {
        const nextCount = rec && rec.resetAt > now ? rec.count + 1 : 1;
        this.pairAttemptsByIp.set(ip, { count: nextCount, resetAt: now + 5 * 60 * 1000 });
        res.status(401).json({ ok: false, error: '配对码不正确或已刷新，请重新核对桌面端 4 位数字' });
        return;
      }

      this.pairAttemptsByIp.delete(ip);
      const token = crypto.randomBytes(24).toString('hex');
      const peerId = `peer_${crypto.randomBytes(5).toString('hex')}`;
      const ua = String(body.userAgent || req.headers['user-agent'] || '');
      const platform = detectPlatformFromUA(ua);
      const rawName = String(body.deviceName || '').trim().slice(0, 40);
      const deviceName = rawName || (platform === 'iOS' ? 'iPhone / iPad' : platform === 'Android' ? 'Android 设备' : '局域网设备');

      const session: PairedDeviceSession = {
        token,
        peerId,
        deviceName,
        platform,
        ip,
        pairedAt: new Date().toISOString(),
        expiresAt: now + 12 * 60 * 60 * 1000, // 12h session
      };
      this.sessions.set(token, session);

      // Rotate one-time pairing code immediately after successful pairing!
      this.rotatePairingCode();
      this.broadcastLanPeers();
      this.onStateChangeCallback('lan:sessions-updated', { peerId, deviceName, platform });

      res.json({
        ok: true,
        token,
        peerId,
        deviceName,
        platform,
      });
    });

    // Authenticated: List projects for mobile pocket cards & upload selector
    router.get('/api/lan/projects', this.requireLanAuth, (_req: AuthedRequest, res: Response) => {
      const projects = this.store.listAllProjectsWithFiles().map((p) => ({
        code: p.code,
        name: p.name,
        folderName: p.folderName,
        fileCount: p.fileCount,
        changedCount: p.changedCount,
        updatedAt: p.updatedAt,
        peekFiles: p.files.slice(0, 3).map((f) => ({
          id: f.id,
          name: f.name,
          role: f.role,
          version: f.version,
          changed: f.changed,
          canUseAsBlueprint: f.canUseAsBlueprint,
        })),
      }));
      res.json({
        ok: true,
        projects,
      });
    });

    // Authenticated: List files inside a specific managed project for mobile companion browsing
    router.get('/api/lan/projects/:projectCode/files', this.requireLanAuth, (req: AuthedRequest, res: Response) => {
      const projectCode = String(req.params.projectCode || '').trim();
      if (!projectCode || projectCode.includes('..') || projectCode.includes('\0')) {
        res.status(400).json({ ok: false, error: '非法项目编号' });
        return;
      }
      const result = this.store.listProjectFiles(projectCode);
      res.json({
        ok: true,
        projectCode: result.projectCode,
        folderName: result.folderName,
        files: result.files,
      });
    });

    // Authenticated: Issue short-lived ticket to preview/download a managed project file on mobile
    router.post('/api/lan/project-file-ticket', this.requireLanAuth, express.json({ limit: '32kb' }), (req: AuthedRequest, res: Response) => {
      const projectCode = String(req.body?.projectCode || '').trim();
      const fileId = String(req.body?.fileId || '').trim();
      if (!projectCode || !fileId) {
        res.status(400).json({ ok: false, error: '缺少项目或文件标识' });
        return;
      }
      const hit = this.store.resolveWorkspaceFile({ projectCode, fileId });
      if (!hit) {
        res.status(404).json({ ok: false, error: '文件不存在' });
        return;
      }
      const ticket = this.issueOneTimeTicket('project-file', req.lanSession!.token, {
        fileId: hit.fileRef.id,
        projectCode: hit.projectCode,
      });
      res.json({
        ok: true,
        ticket,
        url: `/api/lan/project-file?projectCode=${encodeURIComponent(hit.projectCode)}&fileId=${encodeURIComponent(hit.fileRef.id)}&ticket=${encodeURIComponent(ticket)}`,
      });
    });

    // Stream managed project file for mobile inline preview or resumable download (strict workspace confinement)
    router.get('/api/lan/project-file', (req: Request, res: Response) => {
      const projectCode = typeof req.query.projectCode === 'string' ? req.query.projectCode.trim() : '';
      const fileId = typeof req.query.fileId === 'string' ? req.query.fileId.trim() : '';
      const ticketParam = typeof req.query.ticket === 'string' ? req.query.ticket : '';
      const asDownload = req.query.download === '1';

      const rec = this.oneTimeTickets.get(ticketParam);
      if (
        !rec ||
        rec.kind !== 'project-file' ||
        rec.expiresAt < Date.now() ||
        rec.fileId !== fileId ||
        rec.projectCode !== projectCode ||
        !this.sessions.has(rec.sessionToken)
      ) {
        res.status(401).json({ ok: false, error: '预览凭证无效或已过期' });
        return;
      }

      const hit = this.store.resolveWorkspaceFile({ projectCode, fileId });
      const cfg = this.store.getConfig();
      if (!hit || !isInsideDirectory(cfg.workspaceRoot, hit.absPath) || !fs.existsSync(hit.absPath)) {
        res.status(404).json({ ok: false, error: '文件不存在' });
        return;
      }

      const stat = fs.statSync(hit.absPath);
      const mimeType = getMimeTypeForFilename(hit.fileRef.name);
      const encodedName = encodeURIComponent(hit.fileRef.name);
      res.setHeader('Content-Type', mimeType);
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Disposition', `${asDownload ? 'attachment' : 'inline'}; filename*=UTF-8''${encodedName}`);

      const range = req.headers.range;
      if (range) {
        const m = range.match(/bytes=(\d+)-(\d*)/);
        if (m) {
          const start = Number(m[1]);
          const end = m[2] ? Math.min(stat.size - 1, Number(m[2])) : stat.size - 1;
          if (start >= stat.size || start > end) {
            res.status(416).setHeader('Content-Range', `bytes */${stat.size}`).end();
            return;
          }
          res.status(206);
          res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
          res.setHeader('Content-Length', String(end - start + 1));
          fs.createReadStream(hit.absPath, { start, end }).pipe(res);
          return;
        }
      }

      res.status(200);
      res.setHeader('Content-Length', String(stat.size));
      fs.createReadStream(hit.absPath).pipe(res);
    });

    // Authenticated: List shared / desktop-pushed files
    router.get('/api/lan/shared-files', this.requireLanAuth, (_req: AuthedRequest, res: Response) => {
      res.json({
        ok: true,
        files: this.getSharedFiles(),
      });
    });

    // Authenticated: Issue short-lived download ticket (so mobile Safari/Chrome native download manager works)
    router.post('/api/lan/download-ticket/:shareId', this.requireLanAuth, (req: AuthedRequest, res: Response) => {
      const shareId = String(req.params.shareId || '');
      const item = this.sharedFiles.find((f) => f.shareId === shareId);
      if (!item || !fs.existsSync(item.absPath)) {
        res.status(404).json({ ok: false, error: '文件不存在或已移除' });
        return;
      }
      const ticket = this.issueOneTimeTicket('download', req.lanSession!.token, { shareId });
      res.json({ ok: true, ticket });
    });

    // Streaming download with HTTP Range (206 Partial Content) resumable support
    router.get('/api/lan/download/:shareId', (req: Request, res: Response) => {
      const shareId = String(req.params.shareId || '');
      const ticketParam = typeof req.query.ticket === 'string' ? req.query.ticket : '';
      const authHeader = String(req.headers.authorization || '');
      const bearerMatch = authHeader.match(/^Bearer\s+([a-f0-9]{32,128})$/i);

      let authorized = false;
      if (bearerMatch && this.sessions.has(bearerMatch[1])) {
        authorized = true;
      } else if (ticketParam) {
        const rec = this.oneTimeTickets.get(ticketParam);
        if (rec && rec.kind === 'download' && rec.shareId === shareId && rec.expiresAt > Date.now() && this.sessions.has(rec.sessionToken)) {
          authorized = true;
        }
      }
      if (!authorized) {
        res.status(401).json({ ok: false, error: '下载凭证无效或已过期' });
        return;
      }

      const item = this.sharedFiles.find((f) => f.shareId === shareId);
      const cfg = this.store.getConfig();
      if (!item || !isInsideDirectory(cfg.workspaceRoot, item.absPath) || !fs.existsSync(item.absPath)) {
        res.status(404).json({ ok: false, error: '文件不存在' });
        return;
      }

      const stat = fs.statSync(item.absPath);
      const fileSize = stat.size;
      const encodedName = encodeURIComponent(item.name);
      res.setHeader('Content-Type', item.mimeType);
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodedName}`);
      res.setHeader('Accept-Ranges', 'bytes');

      const range = req.headers.range;
      if (range) {
        const m = range.match(/bytes=(\d+)-(\d*)/);
        if (m) {
          const start = Number(m[1]);
          const end = m[2] ? Math.min(fileSize - 1, Number(m[2])) : fileSize - 1;
          if (start >= fileSize || start > end) {
            res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
            return;
          }
          res.status(206);
          res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
          res.setHeader('Content-Length', String(end - start + 1));
          fs.createReadStream(item.absPath, { start, end }).pipe(res);
          return;
        }
      }

      res.status(200);
      res.setHeader('Content-Length', String(fileSize));
      fs.createReadStream(item.absPath).pipe(res);
    });

    // ---- Chunked Resumable Multi-File Upload ----
    router.post('/api/lan/upload/init', this.requireLanAuth, express.json({ limit: '128kb' }), (req: AuthedRequest, res: Response) => {
      const body = (req.body || {}) as Record<string, unknown>;
      const projectCode = String(body.projectCode || '01').trim();
      const safeName = sanitizeFilename(String(body.fileName || 'upload.bin'));
      const totalSize = Number(body.totalSize);
      const reqChunkSize = Number(body.chunkSize) || 2 * 1024 * 1024;
      const alsoRelay = Boolean(body.alsoRelay);

      if (!Number.isFinite(totalSize) || totalSize < 0 || totalSize > MAX_UPLOAD_SIZE_BYTES) {
        res.status(400).json({ ok: false, error: '文件大小超出允许范围（最大 2GB）' });
        return;
      }
      const chunkSize = Math.max(64 * 1024, Math.min(MAX_CHUNK_SIZE_BYTES, reqChunkSize));
      const totalChunks = Math.max(1, Math.ceil(totalSize / chunkSize));
      if (totalChunks > MAX_TOTAL_CHUNKS) {
        res.status(400).json({ ok: false, error: '分片数量过多' });
        return;
      }

      // Deterministic uploadId based on (projectCode, safeName, totalSize) enables automatic resumable uploads (断点续传)!
      const uploadId = crypto
        .createHash('sha256')
        .update(`${projectCode}::${safeName}::${totalSize}`)
        .digest('hex')
        .slice(0, 16);

      const stagingRoot = this.getStagingRoot();
      const stagingDir = path.resolve(stagingRoot, uploadId);
      if (!isInsideDirectory(stagingRoot, stagingDir)) {
        res.status(400).json({ ok: false, error: '非法上传会话路径' });
        return;
      }
      fs.mkdirSync(stagingDir, { recursive: true });

      // Detect any previously uploaded chunks on disk for breakpoint recovery
      const receivedChunks = new Set<number>();
      try {
        for (const f of fs.readdirSync(stagingDir)) {
          const m = f.match(/^chunk_(\d+)\.part$/);
          if (m) {
            const idx = Number(m[1]);
            if (idx >= 0 && idx < totalChunks) receivedChunks.add(idx);
          }
        }
      } catch {
        // ignore
      }

      const sessionObj: ActiveChunkUpload = {
        uploadId,
        projectCode,
        fileName: safeName,
        totalSize,
        chunkSize,
        totalChunks,
        receivedChunks,
        stagingDir,
        fromDevice: req.lanSession!.deviceName,
        alsoRelay,
        createdAt: Date.now(),
      };
      this.activeUploads.set(uploadId, sessionObj);

      res.json({
        ok: true,
        uploadId,
        chunkSize,
        totalChunks,
        receivedChunks: Array.from(receivedChunks).sort((a, b) => a - b),
      });
    });

    router.put(
      '/api/lan/upload/chunk/:uploadId/:chunkIndex',
      this.requireLanAuth,
      express.raw({ type: 'application/octet-stream', limit: '8mb' }),
      (req: AuthedRequest, res: Response) => {
        const uploadId = String(req.params.uploadId || '');
        const chunkIndex = Number(req.params.chunkIndex);
        const up = this.activeUploads.get(uploadId);
        if (!up) {
          res.status(404).json({ ok: false, error: '上传会话不存在或已过期' });
          return;
        }
        if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= up.totalChunks) {
          res.status(400).json({ ok: false, error: '分片编号越界' });
          return;
        }
        const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const partPath = path.resolve(up.stagingDir, `chunk_${chunkIndex}.part`);
        if (!isInsideDirectory(up.stagingDir, partPath)) {
          res.status(403).json({ ok: false, error: '非法分片路径' });
          return;
        }

        fs.writeFileSync(partPath, buf);
        up.receivedChunks.add(chunkIndex);

        res.json({
          ok: true,
          chunkIndex,
          receivedCount: up.receivedChunks.size,
          totalChunks: up.totalChunks,
        });
      }
    );

    router.post(
      '/api/lan/upload/complete/:uploadId',
      this.requireLanAuth,
      express.json({ limit: '64kb' }),
      async (req: AuthedRequest, res: Response) => {
        const uploadId = String(req.params.uploadId || '');
        const up = this.activeUploads.get(uploadId);
        if (!up) {
          res.status(404).json({ ok: false, error: '上传会话不存在' });
          return;
        }
        for (let i = 0; i < up.totalChunks; i += 1) {
          const partPath = path.resolve(up.stagingDir, `chunk_${i}.part`);
          if (!fs.existsSync(partPath)) {
            res.status(409).json({
              ok: false,
              error: `缺少分片 ${i}，请断点续传`,
              missingChunk: i,
            });
            return;
          }
        }

        try {
          const proj = this.store.ensureProjectFolder(up.projectCode);
          // Place files neatly inside project directory (or 01_图纸 if exists and is a drawing)
          const cfg = this.store.getConfig();
          const drawingSubDir = path.join(proj.folderPath, '01_图纸');
          const ext = path.extname(up.fileName).toLowerCase();
          const useDrawingSub =
            ['.pdf', '.dwg', '.dxf', '.png', '.jpg', '.jpeg', '.webp', '.svg'].includes(ext) &&
            fs.existsSync(drawingSubDir) &&
            fs.statSync(drawingSubDir).isDirectory();
          const targetDir = useDrawingSub ? drawingSubDir : proj.folderPath;
          const finalPath = path.resolve(targetDir, up.fileName);
          if (!isInsideDirectory(cfg.workspaceRoot, finalPath)) {
            res.status(403).json({ ok: false, error: '目标路径超出受管工作区' });
            return;
          }

          const workspaceRelPath = path.relative(cfg.workspaceRoot, finalPath).replace(/\\/g, '/');
          this.store.suppressWatcherTemporarily(workspaceRelPath, 3000);

          // Stream-assemble chunks atomically to temp file then rename
          const tmpFinalPath = `${finalPath}.nf_tmp_${Date.now()}`;
          await new Promise<void>((resolve, reject) => {
            const ws = fs.createWriteStream(tmpFinalPath);
            ws.on('error', reject);
            ws.on('finish', resolve);
            (async () => {
              try {
                for (let i = 0; i < up.totalChunks; i += 1) {
                  const partPath = path.resolve(up.stagingDir, `chunk_${i}.part`);
                  const data = fs.readFileSync(partPath);
                  if (!ws.write(data)) {
                    await new Promise<void>((r) => ws.once('drain', r));
                  }
                }
                ws.end();
              } catch (err) {
                ws.destroy(err as Error);
              }
            })();
          });

          fs.renameSync(tmpFinalPath, finalPath);
          fs.rmSync(up.stagingDir, { recursive: true, force: true });
          this.activeUploads.delete(uploadId);

          const note = `今日 ${formatLocalTimeHHMM()} 由 ${up.fromDevice} 局域网传回`;
          const fileRef = this.store.markFileChanged(workspaceRelPath, note, 'lan');

          const alsoRelay = req.body?.alsoRelay !== undefined ? Boolean(req.body.alsoRelay) : up.alsoRelay;
          if (alsoRelay && fileRef) {
            this.addWorkspaceFileToShareTray({
              absPath: finalPath,
              name: fileRef.name,
              workspaceRelPath,
              projectCode: proj.code,
              fromDevice: up.fromDevice,
            });
          }

          if (fileRef) {
            this.onFileReceivedCallback({
              projectCode: proj.code,
              file: fileRef,
              fromDevice: up.fromDevice,
              workspaceRelPath,
            });
          }

          res.json({
            ok: true,
            projectCode: proj.code,
            workspaceRelPath,
            file: fileRef,
          });
        } catch (err) {
          res.status(500).json({ ok: false, error: err instanceof Error ? err.message : '合并分片失败' });
        }
      }
    );

    // ---- SSE Events & WebRTC Signaling for Phone <-> Phone Direct Transfer ----
    router.post('/api/lan/events-ticket', this.requireLanAuth, (req: AuthedRequest, res: Response) => {
      const ticket = this.issueOneTimeTicket('sse', req.lanSession!.token);
      res.json({ ok: true, ticket });
    });

    router.get('/api/lan/events', (req: Request, res: Response) => {
      const ticket = typeof req.query.ticket === 'string' ? req.query.ticket : '';
      const rec = this.oneTimeTickets.get(ticket);
      if (!rec || rec.kind !== 'sse' || rec.expiresAt < Date.now()) {
        res.status(401).end();
        return;
      }
      this.oneTimeTickets.delete(ticket);
      const sess = this.sessions.get(rec.sessionToken);
      if (!sess) {
        res.status(401).end();
        return;
      }

      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();

      let set = this.lanSseClients.get(sess.peerId);
      if (!set) {
        set = new Set();
        this.lanSseClients.set(sess.peerId, set);
      }
      set.add(res);

      // Push initial peer list immediately
      const peers = this.getPairedDevices().map((p) => ({
        peerId: p.peerId,
        deviceName: p.deviceName,
        platform: p.platform,
      }));
      res.write(`event: peers:update\ndata: ${JSON.stringify({ peers })}\n\n`);

      const keepAlive = setInterval(() => {
        try { res.write(': ping\n\n'); } catch { /* ignore */ }
      }, 20000);

      req.on('close', () => {
        clearInterval(keepAlive);
        set?.delete(res);
        if (set && set.size === 0) this.lanSseClients.delete(sess.peerId);
      });
    });

    router.post('/api/lan/rtc/signal', this.requireLanAuth, express.json({ limit: '256kb' }), (req: AuthedRequest, res: Response) => {
      const body = (req.body || {}) as Record<string, unknown>;
      const toPeerId = String(body.toPeerId || '').trim();
      const signalType = String(body.signalType || '').trim();
      if (!toPeerId || !['offer', 'answer', 'ice'].includes(signalType)) {
        res.status(400).json({ ok: false, error: '无效 WebRTC 信令参数' });
        return;
      }
      this.broadcastLanEvent(
        'rtc:signal',
        {
          fromPeerId: req.lanSession!.peerId,
          fromDeviceName: req.lanSession!.deviceName,
          signalType,
          payload: body.payload,
        },
        toPeerId
      );
      res.json({ ok: true });
    });

    return router;
  }

  private startMdns(): void {
    this.stopMdns();
    try {
      const cfg = this.store.getConfig();
      const b = new Bonjour();
      this.bonjour = b;
      this.mdnsService = b.publish({
        name: `NanoFile-${cfg.deviceName}-${this.selfInstanceId}`,
        type: 'nanofile',
        protocol: 'tcp',
        port: this.boundPort,
        txt: {
          instanceId: this.selfInstanceId,
          deviceName: cfg.deviceName,
          appVersion: '0.5.0',
          protocolVersion: '1.0',
          lanPort: String(this.boundPort),
        },
      });

      this.mdnsBrowser = b.find({ type: 'nanofile', protocol: 'tcp' });
      this.mdnsBrowser.on('up', (service: Service) => {
        const txt = (service.txt || {}) as Record<string, string>;
        if (txt.instanceId === this.selfInstanceId) return;
        const ip =
          (service.addresses || []).find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a) && !a.startsWith('127.')) ||
          service.referer?.address ||
          service.host;
        const peerKey = txt.instanceId || `${ip}:${service.port}`;
        this.mdnsPeers.set(peerKey, {
          id: peerKey,
          deviceName: txt.deviceName || service.name,
          host: service.host,
          ip,
          port: service.port,
          transferUrl: `http://${ip}:${service.port}/transfer`,
          appVersion: txt.appVersion || '0.5.0',
          lastSeen: new Date().toISOString(),
        });
        this.onStateChangeCallback('lan:mdns-updated');
      });
      this.mdnsBrowser.on('down', (service: Service) => {
        const txt = (service.txt || {}) as Record<string, string>;
        const peerKey = txt.instanceId || `${service.referer?.address || service.host}:${service.port}`;
        if (this.mdnsPeers.delete(peerKey)) {
          this.onStateChangeCallback('lan:mdns-updated');
        }
      });
    } catch {
      // mDNS multicast may be unavailable in isolated containers; fail gracefully without crashing
      this.bonjour = null;
    }
  }

  private stopMdns(): void {
    try {
      this.mdnsBrowser?.stop();
    } catch {
      // ignore
    }
    this.mdnsBrowser = null;
    try {
      this.mdnsService?.stop?.();
    } catch {
      // ignore
    }
    this.mdnsService = null;
    try {
      this.bonjour?.destroy();
    } catch {
      // ignore
    }
    this.bonjour = null;
  }

  public async start(port?: number): Promise<{ running: boolean; port: number; error?: string }> {
    const targetPort = port ?? this.store.getConfig().lanPort;
    await this.stop();
    this.boundPort = targetPort;
    this.lanIp = detectLanIpv4();
    this.lastError = '';

    return new Promise((resolve) => {
      const srv = http.createServer(this.app);
      srv.on('error', (err: NodeJS.ErrnoException) => {
        this.running = false;
        this.lastError =
          err.code === 'EADDRINUSE'
            ? `局域网端口 0.0.0.0:${targetPort} 已被占用，请在设置中更换端口`
            : err.message || '局域网服务启动失败';
        resolve({ running: false, port: targetPort, error: this.lastError });
      });
      // Independently listen on 0.0.0.0:<lanPort> for LAN devices (iOS / Android / macOS / Windows)
      srv.listen(targetPort, '0.0.0.0', () => {
        this.server = srv;
        this.running = true;
        this.lastError = '';
        this.startMdns();
        resolve({ running: true, port: targetPort });
      });
    });
  }

  public async stop(): Promise<void> {
    this.stopMdns();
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
