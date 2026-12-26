export interface BridgeFileRef {
  id: string;
  name: string;
  role: 'drawing' | 'model' | 'render' | 'other';
  version?: string;
  changed: boolean;
  note?: string;
  relativePath: string;
  updatedAt: string;
  sizeBytes: number;
  canUseAsBlueprint: boolean;
}

export interface BridgeProjectWithFiles {
  code: string;
  name: string;
  folderName: string;
  folderPath: string;
  fileCount: number;
  changedCount: number;
  updatedAt: string;
  files: BridgeFileRef[];
}

export interface BridgeStatusResponse {
  ok: boolean;
  config: {
    helixPort: number;
    lanPort: number;
    deviceName: string;
    workspaceRoot: string;
  };
  helix: {
    running: boolean;
    host: string;
    port: number;
    baseUrl: string;
    protocolVersion: string;
    appVersion: string;
    error?: string;
  };
  helixLogs: Array<{
    id: string;
    time: string;
    method: string;
    path: string;
    status: number;
    summary: string;
  }>;
  lan: {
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
    pairedDevices: Array<{
      peerId: string;
      deviceName: string;
      platform: string;
      ip: string;
      pairedAt: string;
    }>;
    mdnsPeers: Array<{
      id: string;
      deviceName: string;
      host: string;
      ip: string;
      port: number;
      transferUrl: string;
      appVersion: string;
      lastSeen: string;
    }>;
    sharedFiles: Array<{
      shareId: string;
      name: string;
      projectCode?: string;
      sizeBytes: number;
      fromDevice: string;
      createdLabel: string;
    }>;
    mdnsActive: boolean;
    error?: string;
  };
  projects: BridgeProjectWithFiles[];
}

export interface BridgeClientCallbacks {
  onWorkspaceSync?: (projects: BridgeProjectWithFiles[]) => void;
  onHelixReveal?: (payload: {
    projectCode: string;
    fileId: string;
    fileName: string;
    action: 'reveal' | 'open';
    resolvedPath: string;
    workspaceRelPath: string;
  }) => void;
  onFileReceived?: (payload: {
    projectCode: string;
    file: BridgeFileRef;
    fromDevice: string;
    workspaceRelPath: string;
  }) => void;
  onBadgeUpdate?: (changedCount: number, online: boolean) => void;
  onToast?: (msg: string) => void;
}

function escapeHtml(str: unknown): string {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatBytes(bytes: number): string {
  const b = Number(bytes) || 0;
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

const ROLE_LABELS: Record<string, string> = {
  drawing: '图纸/底图',
  model: '三维模型',
  render: '效果图',
  other: '其他资料',
};

class NanoFileBridgeClient {
  private callbacks: BridgeClientCallbacks = {};
  private status: BridgeStatusResponse | null = null;
  private sse: EventSource | null = null;
  private modalEl: HTMLElement | null = null;
  private activeTab: 'helix' | 'lan' = 'helix';
  private usePreviewQr = false;
  private isOpen = false;
  private testOutput = '';

  public init(callbacks: BridgeClientCallbacks): void {
    this.callbacks = callbacks;
    this.ensureStyles();
    this.ensureModal();
    void this.refreshStatus();
    this.connectSse();
  }

  public open(tab?: 'helix' | 'lan'): void {
    if (tab) this.activeTab = tab;
    this.ensureModal();
    this.isOpen = true;
    this.renderModal();
    this.modalEl?.classList.add('is-open');
    void this.refreshStatus();
  }

  public close(): void {
    this.isOpen = false;
    this.modalEl?.classList.remove('is-open');
  }

  public getStatus(): BridgeStatusResponse | null {
    return this.status;
  }

  public async refreshStatus(): Promise<BridgeStatusResponse | null> {
    try {
      const res = await fetch('/api/bridge-control/status');
      if (!res.ok) return null;
      const data = (await res.json()) as BridgeStatusResponse;
      this.status = data;
      const totalChanged = (data.projects || []).reduce((acc, p) => acc + (p.changedCount || 0), 0);
      this.callbacks.onBadgeUpdate?.(totalChanged, Boolean(data.helix?.running));
      this.callbacks.onWorkspaceSync?.(data.projects || []);
      if (this.isOpen) this.renderModal();
      return data;
    } catch {
      this.callbacks.onBadgeUpdate?.(0, false);
      return null;
    }
  }

  public async pushManagedFileToLan(fileId: string, projectCode?: string): Promise<boolean> {
    try {
      const res = await fetch('/api/bridge-control/push-file', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileId, projectCode }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '推送失败');
      this.callbacks.onToast?.('已加入局域网同传队列，手机端可直接下载');
      await this.refreshStatus();
      return true;
    } catch (err) {
      this.callbacks.onToast?.(`推送失败：${err instanceof Error ? err.message : '未知错误'}`);
      return false;
    }
  }

  public async uploadFileToWorkspaceAndLan(
    file: File,
    projectCode = '01',
    pushToLan = true,
    note?: string
  ): Promise<boolean> {
    try {
      const params = new URLSearchParams({
        projectCode,
        fileName: file.name,
        pushToLan: pushToLan ? '1' : '0',
      });
      if (note) params.set('note', note);
      const res = await fetch(`/api/bridge-control/workspace/upload?${params.toString()}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: file,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '同步失败');
      this.callbacks.onToast?.(
        pushToLan
          ? `已同步「${file.name}」到受管工作区并推送至手机同传队列`
          : `已同步「${file.name}」到受管工作区（Helix 雷达已标红）`
      );
      await this.refreshStatus();
      return true;
    } catch (err) {
      this.callbacks.onToast?.(`同步失败：${err instanceof Error ? err.message : '未知错误'}`);
      return false;
    }
  }

  public async ackFileChange(projectCode: string, fileId: string, fileName: string): Promise<void> {
    await fetch('/api/bridge-control/workspace/ack', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectCode, fileId, fileName }),
    });
    await this.refreshStatus();
  }

  private connectSse(): void {
    if (this.sse) {
      try {
        this.sse.close();
      } catch {
        // ignore
      }
    }
    try {
      const es = new EventSource('/api/bridge-control/events');
      this.sse = es;

      es.addEventListener('helix:reveal', (ev) => {
        try {
          const payload = JSON.parse((ev as MessageEvent).data);
          this.callbacks.onHelixReveal?.(payload);
        } catch {
          // ignore
        }
      });

      es.addEventListener('lan:file-received', (ev) => {
        try {
          const payload = JSON.parse((ev as MessageEvent).data);
          this.callbacks.onFileReceived?.(payload);
          void this.refreshStatus();
        } catch {
          // ignore
        }
      });

      const refreshEvents = [
        'workspace:changed',
        'helix:ack-change',
        'helix:log',
        'lan:pairing-updated',
        'lan:sessions-updated',
        'lan:shared-updated',
        'lan:mdns-updated',
        'bridge:config-updated',
      ];
      for (const evt of refreshEvents) {
        es.addEventListener(evt, () => {
          void this.refreshStatus();
        });
      }

      es.onerror = () => {
        es.close();
        setTimeout(() => this.connectSse(), 4000);
      };
    } catch {
      // Non-fatal if server unavailable
    }
  }

  private ensureStyles(): void {
    if (document.getElementById('nf-bridge-styles')) return;
    const style = document.createElement('style');
    style.id = 'nf-bridge-styles';
    style.textContent = `
      .nf-bridge-backdrop {
        position: fixed; inset: 0; z-index: 9500;
        background: rgba(15, 23, 42, 0.34);
        backdrop-filter: blur(4px);
        display: none; align-items: center; justify-content: center;
        padding: 20px;
      }
      .nf-bridge-backdrop.is-open { display: flex; }
      .nf-bridge-dialog {
        width: min(980px, 100%); max-height: min(86vh, 780px);
        background: #ffffff; border: 1px solid rgba(15, 23, 42, 0.12);
        border-radius: 14px; box-shadow: 0 24px 64px rgba(15, 23, 42, 0.18);
        display: flex; flex-direction: column; overflow: hidden;
        color: #0f172a; font-size: 13px;
      }
      .nf-bridge-head {
        display: flex; align-items: center; justify-content: space-between; gap: 12px;
        padding: 14px 18px; border-bottom: 1px solid rgba(15, 23, 42, 0.08);
        background: #fafbfc; flex-shrink: 0;
      }
      .nf-bridge-head-top {
        display: flex; align-items: center; justify-content: space-between; gap: 10px;
        min-width: 0; flex: 1;
      }
      .nf-bridge-title-wrap { min-width: 0; }
      .nf-bridge-title {
        font-size: 14.5px; font-weight: 700; color: #0f172a;
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      .nf-bridge-sub {
        font-size: 11.5px; color: #64748b;
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      .nf-bridge-close-mobile { display: none; }
      .nf-bridge-tabs {
        display: inline-flex; gap: 4px; background: #edf0f5; padding: 3px; border-radius: 9px;
        flex-shrink: 0;
      }
      .nf-bridge-tab {
        height: 30px; padding: 0 14px; border: none; border-radius: 7px;
        background: transparent; color: #475569; font-size: 12.5px; font-weight: 600; cursor: pointer;
        white-space: nowrap;
      }
      .nf-bridge-tab.is-active {
        background: #ffffff; color: #0f172a; box-shadow: 0 1px 2px rgba(15, 23, 42, 0.08);
      }
      .nf-bridge-body {
        flex: 1; min-height: 0; overflow-y: auto; overflow-x: hidden; padding: 16px 18px 20px;
        display: flex; flex-direction: column; gap: 14px;
      }
      .nf-b-grid2 { display: grid; grid-template-columns: 1.15fr 1fr; gap: 14px; }
      .nf-b-card {
        min-width: 0;
        border: 1px solid rgba(15, 23, 42, 0.09); border-radius: 11px;
        background: #ffffff; padding: 14px; display: flex; flex-direction: column; gap: 10px;
      }
      .nf-b-card-title {
        display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 6px 8px;
        font-size: 13px; font-weight: 700; color: #0f172a;
      }
      .nf-b-mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }
      .nf-b-pill {
        display: inline-flex; align-items: center; gap: 5px; flex-shrink: 0;
        padding: 2px 8px; border-radius: 6px; font-size: 11px; font-weight: 600;
        background: #f1f5f9; color: #475569; white-space: nowrap;
      }
      .nf-b-pill.is-ok { background: #ecfdf5; color: #047857; }
      .nf-b-pill.is-warn { background: #fef2f2; color: #dc2626; }
      .nf-b-pill.is-blue { background: #eff6ff; color: #1d4ed8; }
      .nf-b-form-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
      .nf-b-field { min-width: 0; }
      .nf-b-field label { display: block; font-size: 11.5px; color: #64748b; margin-bottom: 4px; font-weight: 600; }
      .nf-b-field input {
        width: 100%; height: 32px; padding: 0 9px; border: 1px solid rgba(15, 23, 42, 0.14);
        border-radius: 7px; font-size: 12.5px; color: #0f172a; background: #fff; box-sizing: border-box;
      }
      .nf-b-btn {
        height: 30px; padding: 0 11px; border-radius: 7px; border: 1px solid rgba(15, 23, 42, 0.13);
        background: #ffffff; color: #0f172a; font-size: 12px; font-weight: 600; cursor: pointer;
        display: inline-flex; align-items: center; justify-content: center; gap: 5px;
        flex-shrink: 0; white-space: nowrap;
      }
      .nf-b-btn:hover { background: #f8fafc; }
      .nf-b-btn.is-primary { background: #0f172a; color: #fff; border-color: #0f172a; }
      .nf-b-btn.is-primary:hover { background: #1e293b; }
      .nf-b-btn.is-sm { height: 24px; padding: 0 8px; font-size: 11.5px; }
      .nf-b-table-wrap {
        overflow: auto; max-height: 240px; border: 1px solid rgba(15, 23, 42, 0.07); border-radius: 8px;
      }
      .nf-b-table { width: 100%; border-collapse: collapse; font-size: 12px; }
      .nf-b-table th {
        text-align: left; padding: 7px 8px; color: #64748b; font-weight: 600;
        border-bottom: 1px solid rgba(15, 23, 42, 0.08); background: #fafbfc;
      }
      .nf-b-table td {
        padding: 7px 8px; border-bottom: 1px solid rgba(15, 23, 42, 0.06); vertical-align: middle;
      }
      .nf-b-actions-cell { display: flex; flex-wrap: wrap; gap: 5px; }
      .nf-b-qr-box {
        display: flex; gap: 16px; align-items: center;
      }
      .nf-b-qr-info { flex: 1; min-width: 0; }
      .nf-b-qr-actions { display: flex; flex-wrap: wrap; gap: 6px; }
      .nf-b-qr-svg {
        width: 152px; height: 152px; flex-shrink: 0; border: 1px solid rgba(15, 23, 42, 0.1);
        border-radius: 10px; overflow: hidden; background: #fff; display: grid; place-items: center; padding: 4px;
      }
      .nf-b-qr-svg svg { width: 100%; height: 100%; display: block; }
      .nf-b-pin-display {
        font-size: 32px; font-weight: 800; letter-spacing: 0.24em; color: #0f172a;
        font-variant-numeric: tabular-nums; line-height: 1.1; margin: 4px 0 8px;
      }
      .nf-b-list-row {
        display: flex; align-items: center; justify-content: space-between; gap: 10px;
        padding: 8px 10px; border: 1px solid rgba(15, 23, 42, 0.07); border-radius: 8px; min-width: 0;
      }
      .nf-b-list-row.is-flat {
        border: 0; border-bottom: 1px solid rgba(15, 23, 42, 0.06); border-radius: 0;
      }
      .nf-b-list-row.is-flat:last-child { border-bottom: 0; }
      .nf-b-list-main { flex: 1; min-width: 0; word-break: break-word; }
      .nf-b-proj-tools { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
      .nf-b-log-list {
        max-height: 160px; overflow: auto; font-size: 11.5px;
        border: 1px solid rgba(15, 23, 42, 0.07); border-radius: 8px; background: #fafbfc;
      }
      .nf-b-log-row {
        display: flex; gap: 8px; padding: 5px 9px; border-bottom: 1px solid rgba(15, 23, 42, 0.05);
        align-items: center; flex-wrap: wrap;
      }
      .nf-b-log-row:last-child { border-bottom: none; }
      .nf-b-test-pre {
        margin: 0; padding: 8px 10px; border-radius: 8px; background: #0f172a; color: #e2e8f0;
        font-size: 11px; max-height: 120px; overflow: auto; white-space: pre-wrap; word-break: break-all;
      }
      @media (max-width: 860px) {
        .nf-bridge-backdrop { padding: 0; align-items: stretch; }
        .nf-bridge-dialog {
          width: 100%; height: 100vh; height: 100dvh; max-height: 100dvh;
          border-radius: 0; border: 0; box-shadow: none;
        }
        .nf-bridge-head {
          flex-direction: column; align-items: stretch; gap: 10px;
          padding: calc(12px + env(safe-area-inset-top, 0px)) 14px 12px;
        }
        .nf-bridge-close-desktop { display: none; }
        .nf-bridge-close-mobile { display: inline-flex; height: 34px; padding: 0 12px; font-size: 12.5px; }
        .nf-bridge-title { font-size: 15px; }
        .nf-bridge-tabs {
          width: 100%; display: grid; grid-template-columns: 1fr 1fr; padding: 3px;
        }
        .nf-bridge-tab {
          height: 36px; padding: 0 8px; font-size: 13px; text-align: center;
          overflow: hidden; text-overflow: ellipsis;
        }
        .nf-bridge-body {
          padding: 12px 14px calc(24px + env(safe-area-inset-bottom, 0px)); gap: 12px;
        }
        .nf-b-grid2,
        .nf-b-form-grid { grid-template-columns: 1fr; gap: 12px; }
        .nf-b-card { padding: 13px; }
        .nf-b-field input { height: 38px; font-size: 14px; }
        .nf-b-btn.is-sm { height: 32px; padding: 0 10px; font-size: 12px; }
        .nf-b-qr-box {
          flex-direction: column; align-items: center; text-align: center; gap: 12px;
        }
        .nf-b-qr-svg { width: 164px; height: 164px; }
        .nf-b-qr-info { width: 100%; }
        .nf-b-pin-display { font-size: 30px; letter-spacing: 0.2em; margin: 4px 0 6px; }
        .nf-b-qr-actions { justify-content: center; gap: 8px; }
        .nf-b-qr-actions .nf-b-btn { flex: 1 1 auto; min-width: 112px; }
        .nf-b-proj-tools { width: 100%; }
        .nf-b-proj-tools input { height: 32px !important; flex: 1 1 84px; }
        .nf-b-table-wrap { max-height: none; overflow: visible; }
        .nf-b-table thead { display: none; }
        .nf-b-table, .nf-b-table tbody, .nf-b-table tr, .nf-b-table td {
          display: block; width: 100%; box-sizing: border-box;
        }
        .nf-b-table tr {
          padding: 10px 12px; border-bottom: 1px solid rgba(15, 23, 42, 0.08);
        }
        .nf-b-table tr:last-child { border-bottom: 0; }
        .nf-b-table td {
          padding: 3px 0; border: 0; white-space: normal !important;
        }
        .nf-b-actions-cell { margin-top: 6px; gap: 6px; }
        .nf-b-log-row { font-size: 11px; gap: 4px 6px; }
        .nf-b-log-row span:last-child { margin-left: 0 !important; width: 100%; }
      }
      /* Helix & Dark Mode Theme Alignment */
      html[data-ui-style="helix"] .nf-bridge-dialog,
      html[data-ui-style="helix"] .nf-b-card { border-radius: 8px; }
      html[data-ui-style="helix"] .nf-b-btn,
      html[data-ui-style="helix"] .nf-b-field input,
      html[data-ui-style="helix"] .nf-bridge-tabs,
      html[data-ui-style="helix"] .nf-bridge-tab { border-radius: 6px; }
      html[data-ui-style="instrument"] .nf-bridge-dialog {
        background: rgba(255, 255, 255, 0.9);
        backdrop-filter: blur(22px) saturate(1.15);
        -webkit-backdrop-filter: blur(22px) saturate(1.15);
      }
      html[data-color-mode="dark"] .nf-bridge-backdrop { background: rgba(0, 0, 0, 0.58); }
      html[data-color-mode="dark"] .nf-bridge-dialog {
        background: #141416; border-color: rgba(255, 255, 255, 0.14); color: #f4f4f5;
      }
      html[data-color-mode="dark"] .nf-bridge-head {
        background: #18181b; border-bottom-color: rgba(255, 255, 255, 0.09);
      }
      html[data-color-mode="dark"] .nf-bridge-title,
      html[data-color-mode="dark"] .nf-b-card-title,
      html[data-color-mode="dark"] .nf-b-pin-display { color: #f4f4f5; }
      html[data-color-mode="dark"] .nf-bridge-sub,
      html[data-color-mode="dark"] .nf-b-field label { color: #9ca3af; }
      html[data-color-mode="dark"] .nf-bridge-tabs { background: #222226; }
      html[data-color-mode="dark"] .nf-bridge-tab { color: #a1a1aa; }
      html[data-color-mode="dark"] .nf-bridge-tab.is-active { background: #2d2d34; color: #f4f4f5; }
      html[data-color-mode="dark"] .nf-b-card {
        background: #1a1a1d; border-color: rgba(255, 255, 255, 0.09);
      }
      html[data-color-mode="dark"] .nf-b-field input {
        background: #121214; border-color: rgba(255, 255, 255, 0.16); color: #f4f4f5;
      }
      html[data-color-mode="dark"] .nf-b-btn {
        background: #232328; border-color: rgba(255, 255, 255, 0.13); color: #f4f4f5;
      }
      html[data-color-mode="dark"] .nf-b-btn:hover { background: #2d2d34; }
      html[data-color-mode="dark"] .nf-b-btn.is-primary {
        background: #f4f4f5; border-color: #f4f4f5; color: #111112;
      }
      html[data-color-mode="dark"] .nf-b-btn.is-primary:hover { background: #ffffff; }
      html[data-color-mode="dark"] .nf-b-pill { background: #27272d; color: #cbd5e1; }
      html[data-color-mode="dark"] .nf-b-pill.is-ok { background: rgba(16, 185, 129, 0.16); color: #34d399; }
      html[data-color-mode="dark"] .nf-b-pill.is-warn { background: rgba(235, 84, 70, 0.18); color: #f87171; }
      html[data-color-mode="dark"] .nf-b-pill.is-blue { background: rgba(96, 165, 250, 0.16); color: #93c5fd; }
      html[data-color-mode="dark"] .nf-b-table-wrap,
      html[data-color-mode="dark"] .nf-b-list-row,
      html[data-color-mode="dark"] .nf-b-log-list {
        border-color: rgba(255, 255, 255, 0.09); background: #141417;
      }
      html[data-color-mode="dark"] .nf-b-table th {
        background: #18181c; color: #9ca3af; border-bottom-color: rgba(255, 255, 255, 0.09);
      }
      html[data-color-mode="dark"] .nf-b-table td,
      html[data-color-mode="dark"] .nf-b-log-row {
        border-bottom-color: rgba(255, 255, 255, 0.07); color: #e4e4e7;
      }
      html[data-color-mode="dark"] .nf-b-card code {
        background: #27272d !important; color: #e4e4e7;
      }
      html[data-color-mode="dark"] .nf-b-list-main > div:first-child { color: #f4f4f5 !important; }
      html[data-color-mode="dark"] .nf-b-table td div[style*="#0f172a"] { color: #f4f4f5 !important; }
      html[data-color-mode="dark"] .nf-b-card div[style*="#f8fafc"] {
        background: #141417 !important; color: #a1a1aa !important;
      }
    `;
    document.head.appendChild(style);
  }

  private ensureModal(): void {
    if (this.modalEl) return;
    const backdrop = document.createElement('div');
    backdrop.id = 'bridgeHubModal';
    backdrop.className = 'nf-bridge-backdrop';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) this.close();
    });
    document.body.appendChild(backdrop);
    this.modalEl = backdrop;
  }

  private renderModal(): void {
    if (!this.modalEl) return;
    const st = this.status;
    if (!st) {
      this.modalEl.innerHTML = `<div class="nf-bridge-dialog"><div class="nf-bridge-head"><strong>Helix 协同桥接 & 局域网同传</strong><button class="nf-b-btn is-sm" data-b-close>关闭</button></div><div class="nf-bridge-body">正在连接清匣本地桥接服务…</div></div>`;
      this.bindModalEvents();
      return;
    }

    const totalChanged = st.projects.reduce((s, p) => s + p.changedCount, 0);
    const bodyHtml = this.activeTab === 'helix' ? this.renderHelixTab(st) : this.renderLanTab(st);

    this.modalEl.innerHTML = `
      <div class="nf-bridge-dialog">
        <div class="nf-bridge-head">
          <div class="nf-bridge-head-top">
            <div class="nf-bridge-title-wrap">
              <div class="nf-bridge-title">清匣 · Helix 协同桥接 & 局域网同传</div>
              <div class="nf-bridge-sub">协议 v${escapeHtml(st.helix.protocolVersion)} · 本机回环与局域网传输端口物理分离</div>
            </div>
            <button type="button" class="nf-b-btn is-sm nf-bridge-close-mobile" data-b-close>关闭</button>
          </div>
          <div class="nf-bridge-tabs" role="tablist">
            <button type="button" class="nf-bridge-tab ${this.activeTab === 'helix' ? 'is-active' : ''}" data-b-tab="helix">
              Helix 桥接 ${totalChanged > 0 ? `(${totalChanged})` : ''}
            </button>
            <button type="button" class="nf-bridge-tab ${this.activeTab === 'lan' ? 'is-active' : ''}" data-b-tab="lan">
              局域网同传 ${st.lan.pairedDevices.length > 0 ? `(${st.lan.pairedDevices.length})` : ''}
            </button>
          </div>
          <button type="button" class="nf-b-btn is-sm nf-bridge-close-desktop" data-b-close>关闭</button>
        </div>
        <div class="nf-bridge-body">
          ${bodyHtml}
        </div>
      </div>
    `;
    this.bindModalEvents();
  }

  private renderHelixTab(st: BridgeStatusResponse): string {
    const allFileRows: string[] = [];
    for (const proj of st.projects) {
      for (const f of proj.files) {
        allFileRows.push(`
          <tr>
            <td><strong>${escapeHtml(proj.code)}</strong> <span style="color:#64748b">${escapeHtml(proj.name)}</span></td>
            <td>
              <div style="font-weight:600;color:#0f172a;word-break:break-word">${escapeHtml(f.name)}</div>
              <div style="font-size:11px;color:#64748b;word-break:break-word">${escapeHtml(f.note || f.relativePath)}</div>
            </td>
            <td><span class="nf-b-pill">${escapeHtml(ROLE_LABELS[f.role] || f.role)}</span>${f.version ? ` <span class="nf-b-pill is-blue">${escapeHtml(f.version)}</span>` : ''}</td>
            <td>
              ${f.changed ? `<span class="nf-b-pill is-warn">● 有变动 (changed)</span>` : `<span class="nf-b-pill">已同步</span>`}
              ${f.canUseAsBlueprint ? `<div style="font-size:10.5px;color:#047857;margin-top:2px">可一键换底图</div>` : ''}
            </td>
            <td>
              <div class="nf-b-actions-cell">
                <button type="button" class="nf-b-btn is-sm" data-b-reveal="${escapeHtml(f.id)}" data-b-proj="${escapeHtml(proj.code)}" data-b-fname="${escapeHtml(f.name)}">定位</button>
                ${
                  f.changed
                    ? `<button type="button" class="nf-b-btn is-sm" data-b-ack="${escapeHtml(f.id)}" data-b-proj="${escapeHtml(proj.code)}" data-b-fname="${escapeHtml(f.name)}">消红点</button>`
                    : `<button type="button" class="nf-b-btn is-sm" data-b-mark="${escapeHtml(f.id)}" data-b-proj="${escapeHtml(proj.code)}" data-b-fname="${escapeHtml(f.name)}">标变动</button>`
                }
                <button type="button" class="nf-b-btn is-sm" data-b-push="${escapeHtml(f.id)}" data-b-proj="${escapeHtml(proj.code)}">推手机</button>
              </div>
            </td>
          </tr>
        `);
      }
    }

    const logRows = st.helixLogs.length
      ? st.helixLogs
          .slice(0, 14)
          .map(
            (l) => `
              <div class="nf-b-log-row nf-b-mono">
                <span style="color:#94a3b8">${escapeHtml(l.time)}</span>
                <span class="nf-b-pill ${l.status < 300 ? 'is-ok' : 'is-warn'}">${escapeHtml(l.method)} ${l.status}</span>
                <span style="color:#334155">${escapeHtml(l.path)}</span>
                <span style="color:#64748b;margin-left:auto">${escapeHtml(l.summary)}</span>
              </div>
            `
          )
          .join('')
      : `<div style="padding:12px;color:#94a3b8;text-align:center">暂无 Helix 请求记录，可点击下方按钮自检协议接口</div>`;

    return `
      <div class="nf-b-grid2">
        <div class="nf-b-card">
          <div class="nf-b-card-title">
            <span>Helix 本机桥接服务（仅 127.0.0.1 回环）</span>
            <span class="nf-b-pill ${st.helix.running ? 'is-ok' : 'is-warn'}">${st.helix.running ? '● 运行中' : '未启动'}</span>
          </div>
          <div style="font-size:12px;color:#475569;line-height:1.6">
            <div>桥接地址：<code class="nf-b-mono" style="background:#f1f5f9;padding:2px 6px;border-radius:5px">${escapeHtml(st.helix.baseUrl)}</code></div>
            <div style="margin-top:4px;font-size:11.5px;color:#64748b">
              已启用 <code>OPTIONS 204</code> 预检、<code>CORS</code> 与 <code>Access-Control-Allow-Private-Network: true</code>，兼容 HTTPS / PWA 版 Helix。
            </div>
            ${st.helix.error ? `<div style="color:#dc2626;margin-top:4px">${escapeHtml(st.helix.error)}</div>` : ''}
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:2px">
            <button type="button" class="nf-b-btn is-sm" data-b-test="health">探测 /health</button>
            <button type="button" class="nf-b-btn is-sm" data-b-test="files">拉取 01 项目雷达</button>
            <button type="button" class="nf-b-btn is-sm" data-b-test="reveal">测试定位 Reveal</button>
            <button type="button" class="nf-b-btn is-sm" data-b-test="blob">验证底图流 Blob</button>
          </div>
          ${this.testOutput ? `<pre class="nf-b-test-pre">${escapeHtml(this.testOutput)}</pre>` : ''}
        </div>

        <div class="nf-b-card">
          <div class="nf-b-card-title">
            <span>桥接端口与受管工作区设置</span>
            <button type="button" class="nf-b-btn is-primary is-sm" data-b-save-cfg>保存并应用</button>
          </div>
          <div class="nf-b-form-grid">
            <div class="nf-b-field">
              <label>Helix 桥接端口（127.0.0.1）</label>
              <input id="nfCfgHelixPort" type="number" min="1024" max="65535" value="${st.config.helixPort}" />
            </div>
            <div class="nf-b-field">
              <label>局域网同传端口（0.0.0.0）</label>
              <input id="nfCfgLanPort" type="number" min="1024" max="65535" value="${st.config.lanPort}" />
            </div>
            <div class="nf-b-field">
              <label>本机设备名称</label>
              <input id="nfCfgDeviceName" type="text" maxlength="64" value="${escapeHtml(st.config.deviceName)}" />
            </div>
            <div class="nf-b-field">
              <label>受管工作区根目录（仅放行此目录）</label>
              <input id="nfCfgWorkspace" type="text" value="${escapeHtml(st.config.workspaceRoot)}" />
            </div>
          </div>
        </div>
      </div>

      <div class="nf-b-card">
        <div class="nf-b-card-title">
          <span>受管工作区项目文件雷达（实时 fs.watch 监听 + 局域网传回自动标红）</span>
          <div class="nf-b-proj-tools">
            <label class="nf-b-btn is-sm" style="cursor:pointer">
              上传文件到项目
              <input type="file" id="nfBridgeQuickUpload" hidden />
            </label>
            <input id="nfNewProjCode" type="text" placeholder="编号如 03" style="width:76px;height:24px;padding:0 6px;border:1px solid rgba(15,23,42,0.14);border-radius:6px;font-size:11.5px" />
            <input id="nfNewProjName" type="text" placeholder="项目名称" style="width:110px;height:24px;padding:0 6px;border:1px solid rgba(15,23,42,0.14);border-radius:6px;font-size:11.5px" />
            <button type="button" class="nf-b-btn is-sm" data-b-new-proj>新建项目</button>
          </div>
        </div>
        <div class="nf-b-table-wrap">
          <table class="nf-b-table">
            <thead>
              <tr>
                <th>项目</th>
                <th>文件名 / 变动说明</th>
                <th>角色 / 版本</th>
                <th>雷达状态</th>
                <th>快捷操作</th>
              </tr>
            </thead>
            <tbody>
              ${allFileRows.length ? allFileRows.join('') : `<tr><td colspan="5" style="text-align:center;color:#94a3b8;padding:18px">当前受管工作区暂无文件</td></tr>`}
            </tbody>
          </table>
        </div>
      </div>

      <div class="nf-b-card">
        <div class="nf-b-card-title">
          <span>Helix 桥接接口请求日志</span>
          <button type="button" class="nf-b-btn is-sm" data-b-refresh>刷新</button>
        </div>
        <div class="nf-b-log-list">${logRows}</div>
      </div>
    `;
  }

  private renderLanTab(st: BridgeStatusResponse): string {
    const activeQr = this.usePreviewQr ? st.lan.previewQrSvg : st.lan.qrSvg;
    const activeUrl = this.usePreviewQr ? st.lan.previewPairUrl : st.lan.pairUrl;

    const pairedRows = st.lan.pairedDevices.length
      ? st.lan.pairedDevices
          .map(
            (d) => `
            <div class="nf-b-list-row">
              <div class="nf-b-list-main">
                <div style="font-weight:600;color:#0f172a">${escapeHtml(d.deviceName)} <span class="nf-b-pill is-blue">${escapeHtml(d.platform)}</span></div>
                <div style="font-size:11px;color:#64748b">IP: ${escapeHtml(d.ip)} · 已建立局域网会话（支持断点上传 / WebRTC 直传）</div>
              </div>
              <button type="button" class="nf-b-btn is-sm" data-b-revoke="${escapeHtml(d.peerId)}">断开</button>
            </div>
          `
          )
          .join('')
      : `<div style="padding:14px;text-align:center;color:#94a3b8;border:1px dashed rgba(15,23,42,0.12);border-radius:8px">暂无已配对移动设备 · 手机扫码或输入 4 位配对码即可免安装接入</div>`;

    const mdnsRows = st.lan.mdnsPeers.length
      ? st.lan.mdnsPeers
          .map(
            (p) => `
            <div class="nf-b-list-row">
              <div class="nf-b-list-main">
                <div style="font-weight:600;color:#0f172a">${escapeHtml(p.deviceName)}</div>
                <div class="nf-b-mono" style="font-size:11px;color:#64748b">${escapeHtml(p.ip)}:${p.port} · _nanofile._tcp</div>
              </div>
              <a class="nf-b-btn is-sm" href="${escapeHtml(p.transferUrl)}" target="_blank" rel="noopener noreferrer" style="text-decoration:none">连接传文件</a>
            </div>
          `
          )
          .join('')
      : `<div style="padding:12px;text-align:center;color:#94a3b8;font-size:12px">已广播 mDNS 服务 <code class="nf-b-mono">_nanofile._tcp</code>，同局域网其他桌面端清匣将自动出现在此处</div>`;

    const sharedRows = st.lan.sharedFiles.length
      ? st.lan.sharedFiles
          .map(
            (f) => `
            <div class="nf-b-list-row is-flat">
              <div class="nf-b-list-main">
                <div style="font-weight:600;color:#0f172a">${escapeHtml(f.name)}</div>
                <div style="font-size:11px;color:#64748b">${formatBytes(f.sizeBytes)} · 来源：${escapeHtml(f.fromDevice)} · ${escapeHtml(f.createdLabel)}</div>
              </div>
              <button type="button" class="nf-b-btn is-sm" data-b-rm-share="${escapeHtml(f.shareId)}">移除</button>
            </div>
          `
          )
          .join('')
      : `<div style="padding:14px;text-align:center;color:#94a3b8;font-size:12px">暂无推送文件 · 可从「Helix 桥接」标签或文件预览侧栏一键推到手机</div>`;

    return `
      <div class="nf-b-grid2">
        <div class="nf-b-card">
          <div class="nf-b-card-title">
            <span>扫码免安装同传（iOS Safari / Android Chrome）</span>
            <span class="nf-b-pill ${st.lan.running ? 'is-ok' : 'is-warn'}">${st.lan.running ? `● 0.0.0.0:${st.lan.port}` : '未启动'}</span>
          </div>
          <div class="nf-b-qr-box">
            <div class="nf-b-qr-svg">${activeQr || '<span style="font-size:11px;color:#94a3b8">QR</span>'}</div>
            <div class="nf-b-qr-info">
              <div style="font-size:11.5px;color:#64748b;font-weight:600">4 位一次性配对码（配对成功后自动轮换）</div>
              <div class="nf-b-pin-display">${escapeHtml(st.lan.pairingCode)}</div>
              <div class="nf-b-mono" style="color:#475569;word-break:break-all;margin-bottom:8px">${escapeHtml(activeUrl)}</div>
              <div class="nf-b-qr-actions">
                <button type="button" class="nf-b-btn is-sm" data-b-rot-pin>刷新配对码</button>
                <button type="button" class="nf-b-btn is-sm" data-b-copy-url="${escapeHtml(activeUrl)}">复制链接</button>
                <button type="button" class="nf-b-btn is-sm" data-b-toggle-qr>${this.usePreviewQr ? '切回局域网 IP 码' : '切换当前预览地址码'}</button>
                <a class="nf-b-btn is-primary is-sm" href="${escapeHtml(st.lan.previewPairUrl)}" target="_blank" rel="noopener noreferrer" style="text-decoration:none">打开手机同传页测试</a>
              </div>
            </div>
          </div>
          <div style="font-size:11.5px;color:#64748b;background:#f8fafc;padding:8px 10px;border-radius:8px;line-height:1.5">
            支持多文件 <strong>2MB 分片上传 + 断点续传</strong>、Range 断点下载、手机↔手机 <strong>WebRTC 直传</strong> 及经桌面中转；手机上传至目标项目后自动将文件标记为 <code>changed: true</code>。
          </div>
        </div>

        <div class="nf-b-card">
          <div class="nf-b-card-title">
            <span>已配对移动/浏览器设备 (${st.lan.pairedDevices.length})</span>
            <button type="button" class="nf-b-btn is-sm" data-b-refresh>刷新</button>
          </div>
          <div style="display:flex;flex-direction:column;gap:8px;max-height:190px;overflow:auto">
            ${pairedRows}
          </div>
          <div class="nf-b-card-title" style="margin-top:6px">
            <span>局域网桌面端 mDNS 自动发现</span>
            <span class="nf-b-pill ${st.lan.mdnsActive ? 'is-ok' : ''}">${st.lan.mdnsActive ? 'Bonjour 活跃' : '待机'}</span>
          </div>
          <div style="display:flex;flex-direction:column;gap:6px">${mdnsRows}</div>
        </div>
      </div>

      <div class="nf-b-card">
        <div class="nf-b-card-title">
          <span>局域网推送与中转托盘（手机端「接收文件」实时可见）</span>
          <label class="nf-b-btn is-primary is-sm" style="cursor:pointer">
            选择文件推送给手机
            <input type="file" id="nfLanPushUpload" hidden />
          </label>
        </div>
        <div style="border:1px solid rgba(15,23,42,0.07);border-radius:8px;overflow:hidden">
          ${sharedRows}
        </div>
      </div>
    `;
  }

  private bindModalEvents(): void {
    if (!this.modalEl) return;

    this.modalEl.querySelectorAll('[data-b-close]').forEach((btn) => {
      btn.addEventListener('click', () => this.close());
    });
    this.modalEl.querySelectorAll<HTMLButtonElement>('[data-b-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.activeTab = btn.dataset.bTab === 'lan' ? 'lan' : 'helix';
        this.renderModal();
      });
    });

    this.modalEl.querySelectorAll('[data-b-refresh]').forEach((btn) => {
      btn.addEventListener('click', () => void this.refreshStatus());
    });

    this.modalEl.querySelector('[data-b-save-cfg]')?.addEventListener('click', async () => {
      const helixPort = Number((document.getElementById('nfCfgHelixPort') as HTMLInputElement)?.value);
      const lanPort = Number((document.getElementById('nfCfgLanPort') as HTMLInputElement)?.value);
      const deviceName = (document.getElementById('nfCfgDeviceName') as HTMLInputElement)?.value || '';
      const workspaceRoot = (document.getElementById('nfCfgWorkspace') as HTMLInputElement)?.value || '';
      try {
        const res = await fetch('/api/bridge-control/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ helixPort, lanPort, deviceName, workspaceRoot }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '保存失败');
        this.callbacks.onToast?.('桥接配置已保存并生效');
        await this.refreshStatus();
      } catch (err) {
        this.callbacks.onToast?.(`保存失败：${err instanceof Error ? err.message : '未知错误'}`);
      }
    });

    this.modalEl.querySelectorAll<HTMLButtonElement>('[data-b-test]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const kind = btn.dataset.bTest;
        try {
          if (kind === 'health') {
            const r = await fetch('/api/bridge-control/helix-test/health');
            this.testOutput = `GET /api/helix/health (${r.status})\nPNA Header: ${r.headers.get('access-control-allow-private-network')}\n${JSON.stringify(await r.json(), null, 2)}`;
          } else if (kind === 'files') {
            const firstCode = this.status?.projects[0]?.code || '01';
            const r = await fetch(`/api/bridge-control/helix-test/projects/${encodeURIComponent(firstCode)}/files`);
            this.testOutput = `GET /api/helix/projects/${firstCode}/files (${r.status})\n${JSON.stringify(await r.json(), null, 2)}`;
          } else if (kind === 'reveal') {
            const firstProj = this.status?.projects[0];
            const firstFile = firstProj?.files[0];
            if (!firstProj || !firstFile) {
              this.testOutput = '工作区暂无文件可供定位测试';
            } else {
              const r = await fetch('/api/bridge-control/helix-test/reveal', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  projectCode: firstProj.code,
                  projectName: firstProj.name,
                  fileId: firstFile.id,
                  fileName: firstFile.name,
                  role: firstFile.role,
                  action: 'reveal',
                }),
              });
              this.testOutput = `POST /api/helix/reveal (${r.status})\n${JSON.stringify(await r.json(), null, 2)}`;
            }
          } else if (kind === 'blob') {
            const firstProj = this.status?.projects[0];
            const bpFile = firstProj?.files.find((f) => f.canUseAsBlueprint);
            if (!firstProj || !bpFile) {
              this.testOutput = '工作区暂无 PDF/图片底图文件';
            } else {
              const r = await fetch(
                `/api/bridge-control/helix-test/file-blob?projectCode=${encodeURIComponent(firstProj.code)}&fileId=${encodeURIComponent(bpFile.id)}`
              );
              const blob = await r.blob();
              this.testOutput = `GET /api/helix/file-blob (${r.status})\nContent-Type: ${r.headers.get('content-type')}\nContent-Disposition: ${r.headers.get('content-disposition')}\nBytes: ${blob.size}`;
            }
          }
          await this.refreshStatus();
        } catch (err) {
          this.testOutput = `测试失败：${err instanceof Error ? err.message : '未知错误'}`;
          this.renderModal();
        }
      });
    });

    this.modalEl.querySelectorAll<HTMLButtonElement>('[data-b-reveal]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await fetch('/api/bridge-control/helix-test/reveal', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectCode: btn.dataset.bProj,
            fileId: btn.dataset.bReveal,
            fileName: btn.dataset.bFname,
            action: 'reveal',
          }),
        });
        this.close();
      });
    });

    this.modalEl.querySelectorAll<HTMLButtonElement>('[data-b-ack]').forEach((btn) => {
      btn.addEventListener('click', () => {
        void this.ackFileChange(btn.dataset.bProj || '', btn.dataset.bAck || '', btn.dataset.bFname || '');
      });
    });

    this.modalEl.querySelectorAll<HTMLButtonElement>('[data-b-mark]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await fetch('/api/bridge-control/workspace/mark-changed', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectCode: btn.dataset.bProj,
            fileId: btn.dataset.bMark,
            fileName: btn.dataset.bFname,
          }),
        });
        await this.refreshStatus();
      });
    });

    this.modalEl.querySelectorAll<HTMLButtonElement>('[data-b-push]').forEach((btn) => {
      btn.addEventListener('click', () => {
        void this.pushManagedFileToLan(btn.dataset.bPush || '', btn.dataset.bProj || '');
      });
    });

    this.modalEl.querySelector('[data-b-rot-pin]')?.addEventListener('click', async () => {
      await fetch('/api/bridge-control/pair/refresh', { method: 'POST' });
      await this.refreshStatus();
      this.callbacks.onToast?.('已刷新 4 位一次性局域网配对码');
    });

    this.modalEl.querySelector('[data-b-toggle-qr]')?.addEventListener('click', () => {
      this.usePreviewQr = !this.usePreviewQr;
      this.renderModal();
    });

    this.modalEl.querySelector<HTMLButtonElement>('[data-b-copy-url]')?.addEventListener('click', async (e) => {
      const url = (e.currentTarget as HTMLButtonElement).dataset.bCopyUrl || '';
      try {
        await navigator.clipboard.writeText(url);
        this.callbacks.onToast?.('已复制同传地址到剪贴板');
      } catch {
        this.callbacks.onToast?.(url);
      }
    });

    this.modalEl.querySelectorAll<HTMLButtonElement>('[data-b-revoke]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await fetch('/api/bridge-control/pair/revoke', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ peerId: btn.dataset.bRevoke }),
        });
        await this.refreshStatus();
      });
    });

    this.modalEl.querySelectorAll<HTMLButtonElement>('[data-b-rm-share]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await fetch('/api/bridge-control/shared/remove', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ shareId: btn.dataset.bRmShare }),
        });
        await this.refreshStatus();
      });
    });

    this.modalEl.querySelector('[data-b-new-proj]')?.addEventListener('click', async () => {
      const codeInput = this.modalEl?.querySelector<HTMLInputElement>('#nfNewProjCode');
      const nameInput = this.modalEl?.querySelector<HTMLInputElement>('#nfNewProjName');
      const code = (codeInput?.value || '').trim() || String((this.status?.projects.length || 0) + 1).padStart(2, '0');
      const name = (nameInput?.value || '').trim() || `新项目_${code}`;
      await fetch('/api/bridge-control/workspace/create-project', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, name }),
      });
      this.callbacks.onToast?.(`已创建受管项目目录 ${code}_${name}`);
      await this.refreshStatus();
    });

    const quickUpload = this.modalEl.querySelector<HTMLInputElement>('#nfBridgeQuickUpload');
    quickUpload?.addEventListener('change', () => {
      const f = quickUpload.files?.[0];
      if (!f) return;
      const targetCode = this.status?.projects[0]?.code || '01';
      void this.uploadFileToWorkspaceAndLan(f, targetCode, false);
      quickUpload.value = '';
    });

    const lanPushUpload = this.modalEl.querySelector<HTMLInputElement>('#nfLanPushUpload');
    lanPushUpload?.addEventListener('change', () => {
      const f = lanPushUpload.files?.[0];
      if (!f) return;
      const targetCode = this.status?.projects[0]?.code || '01';
      void this.uploadFileToWorkspaceAndLan(f, targetCode, true);
      lanPushUpload.value = '';
    });
  }
}

const bridgeClient = new NanoFileBridgeClient();
(window as unknown as { QingxiaBridgeClient: NanoFileBridgeClient }).QingxiaBridgeClient = bridgeClient;
export { bridgeClient };
