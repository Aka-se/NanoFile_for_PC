export function buildMobileTransferHtml(opts: { deviceName: string; lanUrl: string }): string {
  const safeDeviceName = String(opts.deviceName || 'NanoFile-Studio')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover, maximum-scale=1.0, user-scalable=no" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-status-bar-style" content="default" />
  <title>清匣 · NanoFile 移动伴侣</title>
  <style>
    /* Aligned with Aka-se/NanoFile (Folio) Color.kt palette */
    :root {
      --canvas: #f7f8fb;
      --surface: #ffffff;
      --surface-subtle: #f1f4f9;
      --border: #eaedf2;
      --border-strong: #d5dce6;
      --ink: #14171f;
      --ink-2: #5d6472;
      --ink-muted: #8c94a3;
      --accent: #2f6fed;
      --accent-soft: #edf3ff;
      --pdf: #d6453d;
      --pdf-soft: #fdf0ef;
      --table: #1b8754;
      --table-soft: #eef8f2;
      --img: #6e56cf;
      --img-soft: #f3f0ff;
      --danger: #d9383a;
      --dock-bg: rgba(255, 255, 255, 0.88);
      --pocket-top: #edf1f7;
      --pocket-front: rgba(255, 255, 255, 0.92);
      --shadow-dock: 0 12px 32px rgba(20, 23, 31, 0.14), 0 2px 6px rgba(20, 23, 31, 0.06);
      --shadow-card: 0 2px 10px rgba(20, 23, 31, 0.04);
    }

    html[data-theme="dark"] {
      --canvas: #0f1218;
      --surface: #181c24;
      --surface-subtle: #1d222c;
      --border: #282f3c;
      --border-strong: #394254;
      --ink: #f3f5f8;
      --ink-2: #a2aab8;
      --ink-muted: #717a8a;
      --accent: #5b8ff9;
      --accent-soft: #1b2b4a;
      --pdf: #f06a62;
      --pdf-soft: rgba(214, 69, 61, 0.16);
      --table: #34c27d;
      --table-soft: rgba(27, 135, 84, 0.16);
      --img: #9b87f5;
      --img-soft: rgba(110, 86, 207, 0.18);
      --danger: #f05a5c;
      --dock-bg: rgba(24, 28, 36, 0.9);
      --pocket-top: #232a36;
      --pocket-front: rgba(29, 34, 44, 0.94);
      --shadow-dock: 0 14px 36px rgba(0, 0, 0, 0.45);
      --shadow-card: 0 2px 12px rgba(0, 0, 0, 0.25);
    }

    * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
    html, body {
      margin: 0; padding: 0;
      background: var(--canvas); color: var(--ink);
      font-family: "Plus Jakarta Sans", -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", sans-serif;
      font-size: 14px; line-height: 1.45;
      min-height: 100%;
    }
    .mono { font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-variant-numeric: tabular-nums; }

    /* FolioTopHeader */
    .top-header {
      position: sticky; top: 0; z-index: 30;
      padding: calc(env(safe-area-inset-top, 0px) + 10px) 14px 10px;
      background: var(--dock-bg);
      backdrop-filter: blur(16px); -webkit-backdrop-filter: blur(16px);
      border-bottom: 1px solid var(--border);
    }
    .top-row {
      max-width: 620px; margin: 0 auto;
      display: flex; align-items: center; justify-content: space-between; gap: 10px;
    }
    .brand { display: flex; align-items: center; gap: 9px; min-width: 0; }
    .brand-icon {
      width: 32px; height: 32px; border-radius: 9px;
      background: var(--ink); color: var(--surface);
      display: grid; place-items: center; font-weight: 700; font-size: 14px; flex-shrink: 0;
    }
    .brand-title { font-weight: 700; font-size: 15px; letter-spacing: -0.01em; color: var(--ink); }
    .brand-sub { font-size: 11px; color: var(--ink-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .top-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
    .status-chip {
      display: inline-flex; align-items: center; gap: 5px;
      height: 28px; padding: 0 10px; border-radius: 999px;
      font-size: 11.5px; font-weight: 600;
      background: var(--table-soft); color: var(--table);
    }
    .status-chip.is-locked { background: var(--surface-subtle); color: var(--ink-2); }
    .icon-pill-btn {
      width: 30px; height: 30px; border-radius: 999px;
      border: 1px solid var(--border); background: var(--surface); color: var(--ink-2);
      display: grid; place-items: center; cursor: pointer; font-size: 14px;
    }

    .main-wrap {
      max-width: 620px; margin: 0 auto;
      padding: 14px 14px calc(env(safe-area-inset-bottom, 0px) + 96px);
    }

    /* Pairing Gate Card */
    .card {
      background: var(--surface); border: 1px solid var(--border);
      border-radius: 16px; padding: 16px; margin-bottom: 12px;
      box-shadow: var(--shadow-card);
    }
    .card-title { font-size: 15px; font-weight: 700; margin: 0 0 4px; color: var(--ink); }
    .card-desc { font-size: 12.5px; color: var(--ink-2); margin: 0 0 12px; }
    .field-label { display: block; font-size: 11.5px; font-weight: 600; color: var(--ink-2); margin-bottom: 5px; }
    .input {
      width: 100%; height: 42px; padding: 0 12px; border-radius: 11px;
      border: 1px solid var(--border-strong); background: var(--surface); color: var(--ink);
      font-size: 14.5px; outline: none;
    }
    .input:focus { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
    .pin-input {
      text-align: center; font-size: 24px; font-weight: 800; letter-spacing: 0.34em;
    }
    .btn {
      height: 40px; padding: 0 15px; border-radius: 11px; border: 1px solid transparent;
      font-size: 13.5px; font-weight: 600; cursor: pointer;
      display: inline-flex; align-items: center; justify-content: center; gap: 6px;
    }
    .btn:disabled { opacity: 0.45; cursor: not-allowed; }
    .btn-primary { background: var(--ink); color: var(--surface); }
    .btn-accent { background: var(--accent); color: #ffffff; }
    .btn-ghost { background: var(--surface-subtle); color: var(--ink); border-color: var(--border); }
    .btn-sm { height: 30px; padding: 0 11px; font-size: 12px; border-radius: 8px; }

    /* FrostedFolderCard Project Pockets */
    .section-head {
      display: flex; align-items: center; justify-content: space-between;
      margin: 4px 2px 10px;
    }
    .section-title { font-size: 13px; font-weight: 700; color: var(--ink-2); letter-spacing: 0.01em; }
    .pocket-grid {
      display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 11px;
      margin-bottom: 14px;
    }
    .pocket-card {
      position: relative; border-radius: 16px; cursor: pointer;
      background: var(--pocket-top); border: 1px solid var(--border);
      padding-top: 22px; overflow: hidden;
      transition: transform 140ms ease, border-color 140ms ease, box-shadow 140ms ease;
    }
    .pocket-card:active { transform: scale(0.98); }
    .pocket-card.is-selected {
      border-color: var(--accent);
      box-shadow: 0 0 0 2px var(--accent-soft);
    }
    .pocket-tab {
      position: absolute; top: 0; left: 0; width: 46%; height: 22px;
      background: var(--pocket-front); border-top-left-radius: 15px; border-top-right-radius: 12px;
      border-right: 1px solid var(--border);
      display: flex; align-items: center; padding-left: 10px;
      font-size: 11px; font-weight: 700; color: var(--accent);
    }
    .pocket-peeks {
      position: absolute; top: 8px; right: 10px; display: flex; gap: 4px;
    }
    .peek-sheet {
      width: 24px; height: 28px; border-radius: 5px;
      background: var(--surface); border: 1px solid var(--border-strong);
      box-shadow: 0 2px 5px rgba(0, 0, 0, 0.06);
      display: grid; place-items: center; font-size: 8px; font-weight: 700; color: var(--ink-2);
    }
    .peek-sheet:nth-child(1) { transform: rotate(-6deg); }
    .peek-sheet:nth-child(2) { transform: rotate(5deg) translateY(2px); }
    .pocket-front {
      position: relative; z-index: 2;
      background: var(--pocket-front);
      backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px);
      border-top: 1px solid var(--border);
      border-radius: 0 14px 15px 15px;
      padding: 11px 12px 12px;
    }
    .pocket-name {
      font-size: 13.5px; font-weight: 700; color: var(--ink);
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .pocket-meta {
      display: flex; align-items: center; justify-content: space-between; gap: 6px;
      margin-top: 6px; font-size: 11px; color: var(--ink-muted);
    }

    /* Compact Finder-inspired Single-Line File List (DirectoryView style) */
    .file-list {
      background: var(--surface); border: 1px solid var(--border);
      border-radius: 15px; overflow: hidden; box-shadow: var(--shadow-card);
    }
    .file-row {
      display: flex; align-items: center; gap: 10px;
      padding: 11px 12px; border-bottom: 1px solid var(--border);
      cursor: pointer; transition: background 110ms ease;
    }
    .file-row:last-child { border-bottom: none; }
    .file-row:active { background: var(--surface-subtle); }
    .file-ext-pill {
      width: 36px; height: 36px; border-radius: 10px; flex-shrink: 0;
      display: grid; place-items: center; font-size: 10.5px; font-weight: 800;
      background: var(--accent-soft); color: var(--accent);
    }
    .file-ext-pill.is-pdf { background: var(--pdf-soft); color: var(--pdf); }
    .file-ext-pill.is-img { background: var(--img-soft); color: var(--img); }
    .file-ext-pill.is-model { background: var(--table-soft); color: var(--table); }
    .file-main { flex: 1; min-width: 0; }
    .file-name-line {
      display: flex; align-items: center; gap: 6px;
      font-size: 13.5px; font-weight: 600; color: var(--ink);
    }
    .file-name-text { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .file-sub-line {
      font-size: 11.5px; color: var(--ink-muted); margin-top: 2px;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .badge {
      display: inline-flex; align-items: center; gap: 3px;
      padding: 1px 6px; border-radius: 999px; font-size: 10.5px; font-weight: 700;
      background: var(--surface-subtle); color: var(--ink-2); flex-shrink: 0;
    }
    .badge-red { background: var(--pdf-soft); color: var(--pdf); }
    .badge-blue { background: var(--accent-soft); color: var(--accent); }
    .badge-green { background: var(--table-soft); color: var(--table); }

    /* Upload Dropzone & Progress */
    .dropzone {
      border: 1.5px dashed var(--border-strong); border-radius: 14px;
      background: var(--surface-subtle); padding: 24px 14px; text-align: center;
      cursor: pointer; margin: 10px 0 12px;
    }
    .dropzone.is-over { border-color: var(--accent); background: var(--accent-soft); }
    .item-list { display: flex; flex-direction: column; gap: 8px; margin-top: 10px; }
    .item-row {
      border: 1px solid var(--border); border-radius: 12px; padding: 10px 12px; background: var(--surface);
    }
    .item-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .item-name { font-weight: 600; font-size: 13px; word-break: break-all; }
    .item-meta { font-size: 11.5px; color: var(--ink-2); margin-top: 3px; }
    .progress-track { height: 5px; border-radius: 999px; background: var(--border); overflow: hidden; margin-top: 8px; }
    .progress-bar { height: 100%; background: var(--accent); width: 0%; transition: width 120ms linear; }
    .progress-bar.is-done { background: var(--table); }
    .progress-bar.is-err { background: var(--danger); }
    .check-row { display: flex; align-items: center; gap: 8px; font-size: 12.5px; color: var(--ink-2); margin: 8px 0 4px; }
    .err-msg { color: var(--danger); font-size: 12.5px; margin-top: 8px; }
    .empty { text-align: center; padding: 26px 12px; color: var(--ink-muted); font-size: 12.5px; }
    .hidden { display: none !important; }

    /* FloatingBottomDock (Capsule Thumb-Reachable Dock) */
    .floating-dock-wrap {
      position: fixed; left: 0; right: 0; bottom: 0; z-index: 40;
      padding: 8px 16px calc(env(safe-area-inset-bottom, 0px) + 12px);
      display: flex; justify-content: center; pointer-events: none;
    }
    .floating-dock {
      pointer-events: auto;
      display: inline-flex; align-items: center; gap: 4px;
      padding: 5px; border-radius: 999px;
      background: var(--dock-bg);
      backdrop-filter: blur(20px); -webkit-backdrop-filter: blur(20px);
      border: 1px solid var(--border);
      box-shadow: var(--shadow-dock);
    }
    .dock-btn {
      height: 40px; padding: 0 14px; border: none; border-radius: 999px;
      background: transparent; color: var(--ink-2);
      font-size: 12.5px; font-weight: 700; cursor: pointer;
      display: inline-flex; align-items: center; gap: 5px;
      transition: background 140ms ease, color 140ms ease;
    }
    .dock-btn.is-active {
      background: var(--ink); color: var(--surface);
    }
    .dock-dot {
      min-width: 16px; height: 16px; padding: 0 4px; border-radius: 999px;
      background: var(--pdf); color: #fff; font-size: 10px; font-weight: 700;
      display: inline-flex; align-items: center; justify-content: center;
    }

    /* FilePreviewOverlay (Mobile Lightbox Sheet) */
    .preview-overlay {
      position: fixed; inset: 0; z-index: 60;
      background: var(--canvas); display: flex; flex-direction: column;
    }
    .preview-head {
      padding: calc(env(safe-area-inset-top, 0px) + 10px) 12px 10px;
      background: var(--dock-bg); backdrop-filter: blur(16px);
      border-bottom: 1px solid var(--border);
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
    }
    .preview-title {
      flex: 1; min-width: 0; font-size: 13.5px; font-weight: 700;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .preview-stage {
      flex: 1; min-height: 0; overflow: auto;
      display: flex; align-items: center; justify-content: center;
      background: var(--canvas); padding: 12px;
    }
    .preview-stage img {
      max-width: 100%; max-height: 100%; object-fit: contain;
      border-radius: 8px; box-shadow: 0 8px 28px rgba(0, 0, 0, 0.12);
    }
    .preview-stage iframe {
      width: 100%; height: 100%; border: none; border-radius: 10px; background: #fff;
    }
    .preview-stage pre {
      width: 100%; height: 100%; margin: 0; padding: 14px; overflow: auto;
      border-radius: 12px; background: var(--surface); border: 1px solid var(--border);
      color: var(--ink); font-size: 12px; white-space: pre-wrap; word-break: break-all;
    }
  </style>
</head>
<body>
  <header class="top-header">
    <div class="top-row">
      <div class="brand">
        <div class="brand-icon">匣</div>
        <div style="min-width:0">
          <div class="brand-title" id="headerTitle">清匣 · NanoFile 伴侣</div>
          <div class="brand-sub" id="headerSub">主机：${safeDeviceName}</div>
        </div>
      </div>
      <div class="top-actions">
        <div id="connBadge" class="status-chip is-locked">待配对</div>
        <button id="btnTheme" class="icon-pill-btn" title="切换深浅色主题" aria-label="切换主题">◐</button>
      </div>
    </div>
  </header>

  <main class="main-wrap">
    <!-- Pairing Gate -->
    <section id="pairCard" class="card">
      <h2 class="card-title">输入 4 位局域网配对码</h2>
      <p class="card-desc">在桌面端「清匣 → Helix · 同传」扫描二维码自动配对，或手动输入 4 位一次性数字。</p>
      <div style="margin-bottom:10px">
        <label class="field-label" for="deviceNameInput">本机设备名称</label>
        <input id="deviceNameInput" class="input" type="text" maxlength="40" placeholder="iPhone / iPad / Android" />
      </div>
      <div style="display:flex;gap:8px;align-items:center">
        <input id="pinInput" class="input pin-input mono" type="tel" inputmode="numeric" maxlength="4" placeholder="0000" autocomplete="one-time-code" />
        <button id="btnPair" class="btn btn-primary" style="flex-shrink:0;min-width:98px">配对连接</button>
      </div>
      <div id="pairErr" class="err-msg hidden"></div>
    </section>

    <!-- Paired Companion Workspace -->
    <div id="mainApp" class="hidden">
      <!-- VIEW 1: Desktop Managed Projects & Online Light Preview (NanoFile FrostedFolderCard style) -->
      <section id="viewProjects">
        <div class="section-head">
          <span class="section-title">桌面受管项目口袋</span>
          <button id="btnReloadProjects" class="btn btn-ghost btn-sm">刷新</button>
        </div>
        <div id="pocketGrid" class="pocket-grid"></div>

        <div class="section-head" style="margin-top:6px">
          <span class="section-title" id="activeProjectFilesTitle">项目文件</span>
          <button id="btnQuickUploadToActive" class="btn btn-accent btn-sm">+ 传文件到此项目</button>
        </div>
        <div id="projectFileList" class="file-list"></div>
      </section>

      <!-- VIEW 2: Chunked Resumable Multi-File Upload -->
      <section id="viewUpload" class="hidden">
        <div class="card">
          <h2 class="card-title">传回桌面项目（分片断点续传）</h2>
          <p class="card-desc">落盘后自动标记 <strong>changed: true</strong>，Helix 总图雷达立即标红提醒并支持一键换底图。</p>

          <label class="field-label" for="projectSelect">目标项目文件夹</label>
          <select id="projectSelect" class="input"></select>

          <label class="check-row">
            <input id="alsoRelayCheck" type="checkbox" checked />
            <span>同时放入局域网中转托盘（同 Wi-Fi 其他手机可直接下载）</span>
          </label>

          <div id="dropzone" class="dropzone">
            <div style="font-weight:700;font-size:15px;margin-bottom:4px">点击选择文件 或 拖拽到此处</div>
            <div style="font-size:12px;color:var(--ink-muted)">支持多选 PDF / 图纸 / 现场照片 / 模型 · 2MB 分片自动断点续传</div>
            <input id="fileInput" type="file" multiple class="hidden" />
          </div>

          <div id="uploadList" class="item-list"></div>
        </div>
      </section>

      <!-- VIEW 3: Receive / Desktop Push & Relay Tray -->
      <section id="viewReceive" class="hidden">
        <div class="card">
          <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px">
            <h2 class="card-title" style="margin:0">桌面推送与局域网中转</h2>
            <button id="btnRefreshShared" class="btn btn-ghost btn-sm">刷新</button>
          </div>
          <p class="card-desc">电脑端一键推送的文件或同网段手机中转的文件会实时出现在此处，支持断线续下。</p>
          <div id="sharedList" class="item-list"></div>
        </div>
      </section>

      <!-- VIEW 4: Phone <-> Phone WebRTC Direct P2P -->
      <section id="viewP2p" class="hidden">
        <div class="card">
          <h2 class="card-title">同网段手机直传（WebRTC P2P）</h2>
          <p class="card-desc">桌面清匣仅负责信令握手，文件点对点直发另一台手机不占电脑磁盘；若浏览器受限可改用「传回」勾选局域网中转。</p>
          <div class="field-label">当前在线已配对设备</div>
          <div id="peerList" class="item-list"></div>

          <div id="p2pTransferBox" class="hidden" style="border-top:1px solid var(--border);padding-top:12px;margin-top:12px">
            <div class="field-label">向 <strong id="p2pTargetLabel"></strong> 发送文件</div>
            <input id="p2pFileInput" type="file" class="input" style="padding-top:8px" />
            <div style="margin-top:8px">
              <button id="btnP2pSend" class="btn btn-accent btn-sm">开始点对点直传</button>
            </div>
          </div>
          <div id="p2pStatusList" class="item-list"></div>
        </div>
      </section>
    </div>
  </main>

  <!-- Floating Capsule Bottom Dock (NanoFile signature thumb-reachable dock) -->
  <nav id="floatingDockWrap" class="floating-dock-wrap hidden" aria-label="移动端主导航">
    <div class="floating-dock">
      <button class="dock-btn is-active" data-view="projects">项目</button>
      <button class="dock-btn" data-view="upload">传回</button>
      <button class="dock-btn" data-view="receive">接收 <span id="dockReceiveBadge" class="dock-dot hidden">0</span></button>
      <button class="dock-btn" data-view="p2p">直传</button>
    </div>
  </nav>

  <!-- Fullscreen File Preview Overlay -->
  <div id="previewOverlay" class="preview-overlay hidden" role="dialog" aria-modal="true">
    <div class="preview-head">
      <button id="btnClosePreview" class="btn btn-ghost btn-sm">返回</button>
      <div id="previewTitle" class="preview-title"></div>
      <button id="btnPreviewDownload" class="btn btn-accent btn-sm">保存文件</button>
    </div>
    <div id="previewStage" class="preview-stage"></div>
  </div>

  <script>
    (function () {
      const CHUNK_SIZE = 2 * 1024 * 1024;
      const state = {
        token: '',
        peerId: '',
        deviceName: '',
        activeView: 'projects',
        projects: [],
        activeProjectCode: '',
        activeProjectFiles: [],
        sharedFiles: [],
        peers: [],
        sse: null,
        selectedP2pPeerId: '',
        rtcPeers: new Map(),
        previewUrl: '',
        previewName: '',
      };

      const $ = (id) => document.getElementById(id);

      // Theme sync (follows system preference, togglable)
      const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
      document.documentElement.dataset.theme = prefersDark ? 'dark' : 'light';
      $('btnTheme').addEventListener('click', () => {
        document.documentElement.dataset.theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      });

      function detectDefaultDeviceName() {
        const ua = navigator.userAgent || '';
        if (/iPad/i.test(ua)) return 'iPad';
        if (/iPhone/i.test(ua)) return 'iPhone';
        if (/Android/i.test(ua)) return 'Android 手机';
        if (/Macintosh|Mac OS/i.test(ua)) return 'Mac';
        if (/Windows/i.test(ua)) return 'Windows';
        return '移动设备';
      }

      function formatBytes(bytes) {
        const b = Number(bytes) || 0;
        if (b < 1024) return b + ' B';
        if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
        if (b < 1024 * 1024 * 1024) return (b / (1024 * 1024)).toFixed(2) + ' MB';
        return (b / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
      }

      function getExt(name) {
        const idx = String(name || '').lastIndexOf('.');
        return idx > 0 ? name.slice(idx + 1).toUpperCase().slice(0, 4) : 'FILE';
      }

      function el(tag, attrs, text) {
        const node = document.createElement(tag);
        if (attrs) {
          for (const [k, v] of Object.entries(attrs)) {
            if (k === 'className') node.className = v;
            else node.setAttribute(k, v);
          }
        }
        if (text !== undefined && text !== null) node.textContent = String(text);
        return node;
      }

      async function apiFetch(url, opts) {
        const headers = Object.assign({}, (opts && opts.headers) || {});
        if (state.token) headers['Authorization'] = 'Bearer ' + state.token;
        const res = await fetch(url, Object.assign({}, opts, { headers }));
        const ct = res.headers.get('content-type') || '';
        const data = ct.includes('application/json') ? await res.json() : await res.text();
        if (!res.ok) throw new Error((data && data.error) || ('请求失败 (' + res.status + ')'));
        return data;
      }

      function switchView(viewName) {
        state.activeView = viewName;
        ['projects', 'upload', 'receive', 'p2p'].forEach((v) => {
          const cap = v.charAt(0).toUpperCase() + v.slice(1);
          const sec = $('view' + cap);
          if (sec) sec.classList.toggle('hidden', v !== viewName);
        });
        document.querySelectorAll('.dock-btn').forEach((b) => {
          b.classList.toggle('is-active', b.dataset.view === viewName);
        });
        if (viewName === 'receive') loadSharedFiles().catch(() => {});
        if (viewName === 'projects') loadProjects().catch(() => {});
      }

      async function doPair(codeOverride) {
        const code = String(codeOverride || $('pinInput').value || '').trim();
        const errBox = $('pairErr');
        errBox.classList.add('hidden');
        if (!/^\\d{4}$/.test(code)) {
          errBox.textContent = '请输入 4 位数字配对码';
          errBox.classList.remove('hidden');
          return;
        }
        const devName = ($('deviceNameInput').value || '').trim() || detectDefaultDeviceName();
        $('btnPair').disabled = true;
        try {
          const data = await fetch('/api/lan/pair', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code, deviceName: devName, userAgent: navigator.userAgent || '' }),
          }).then(async (r) => {
            const j = await r.json();
            if (!r.ok) throw new Error(j.error || '配对失败');
            return j;
          });

          state.token = data.token;
          state.peerId = data.peerId;
          state.deviceName = data.deviceName || devName;
          $('pairCard').classList.add('hidden');
          $('mainApp').classList.remove('hidden');
          $('floatingDockWrap').classList.remove('hidden');

          const badge = $('connBadge');
          badge.textContent = state.deviceName;
          badge.classList.remove('is-locked');

          try {
            const u = new URL(window.location.href);
            if (u.searchParams.has('pair')) {
              u.searchParams.delete('pair');
              history.replaceState(null, '', u.pathname + u.search);
            }
          } catch (_) {}

          await Promise.all([loadProjects(), loadSharedFiles()]);
          connectSse();
        } catch (err) {
          errBox.textContent = err.message || '配对码无效或已过期';
          errBox.classList.remove('hidden');
        } finally {
          $('btnPair').disabled = false;
        }
      }

      async function loadProjects() {
        const data = await apiFetch('/api/lan/projects');
        state.projects = data.projects || [];

        const sel = $('projectSelect');
        sel.textContent = '';
        if (!state.projects.length) {
          sel.appendChild(el('option', { value: '00' }, '00 · 默认收件箱'));
        } else {
          for (const p of state.projects) {
            sel.appendChild(el('option', { value: p.code }, p.code + ' · ' + p.name + ' (' + p.fileCount + ')'));
          }
        }

        if (!state.activeProjectCode && state.projects.length) {
          state.activeProjectCode = state.projects[0].code;
        }
        if (state.activeProjectCode) sel.value = state.activeProjectCode;

        renderProjectPockets();
        if (state.activeProjectCode) {
          await loadProjectFiles(state.activeProjectCode);
        }
      }

      function renderProjectPockets() {
        const grid = $('pocketGrid');
        grid.textContent = '';
        if (!state.projects.length) {
          grid.appendChild(el('div', { className: 'empty', style: 'grid-column:1/-1' }, '桌面工作区暂无项目文件夹'));
          return;
        }
        for (const p of state.projects) {
          const card = el('div', {
            className: 'pocket-card' + (p.code === state.activeProjectCode ? ' is-selected' : ''),
          });
          card.appendChild(el('div', { className: 'pocket-tab mono' }, 'PRJ ' + p.code));

          const peeks = el('div', { className: 'pocket-peeks' });
          const peekItems = (p.peekFiles || []).slice(0, 2);
          for (const pf of peekItems) {
            peeks.appendChild(el('div', { className: 'peek-sheet mono' }, getExt(pf.name)));
          }
          card.appendChild(peeks);

          const front = el('div', { className: 'pocket-front' });
          front.appendChild(el('div', { className: 'pocket-name' }, p.name || p.folderName));
          const meta = el('div', { className: 'pocket-meta' });
          meta.appendChild(el('span', { className: 'mono' }, p.fileCount + ' 文件'));
          if (p.changedCount > 0) {
            meta.appendChild(el('span', { className: 'badge badge-red' }, p.changedCount + ' 变动'));
          } else {
            meta.appendChild(el('span', { className: 'badge' }, '已同步'));
          }
          front.appendChild(meta);
          card.appendChild(front);

          card.addEventListener('click', () => {
            state.activeProjectCode = p.code;
            $('projectSelect').value = p.code;
            renderProjectPockets();
            loadProjectFiles(p.code).catch(() => {});
          });
          grid.appendChild(card);
        }
      }

      async function loadProjectFiles(projectCode) {
        const data = await apiFetch('/api/lan/projects/' + encodeURIComponent(projectCode) + '/files');
        state.activeProjectFiles = data.files || [];
        $('activeProjectFilesTitle').textContent = (data.folderName || projectCode) + ' (' + state.activeProjectFiles.length + ')';
        $('headerSub').textContent = '主机：${safeDeviceName} › ' + (data.folderName || projectCode);
        renderProjectFileList();
      }

      function renderProjectFileList() {
        const list = $('projectFileList');
        list.textContent = '';
        if (!state.activeProjectFiles.length) {
          list.appendChild(el('div', { className: 'empty' }, '该项目目录暂无文件，点右上角即可从手机传回'));
          return;
        }
        for (const f of state.activeProjectFiles) {
          const row = el('div', { className: 'file-row' });
          const ext = getExt(f.name);
          const extCls =
            ext === 'PDF'
              ? ' is-pdf'
              : ['PNG', 'JPG', 'JPEG', 'WEBP', 'SVG'].includes(ext)
                ? ' is-img'
                : f.role === 'model'
                  ? ' is-model'
                  : '';
          row.appendChild(el('div', { className: 'file-ext-pill mono' + extCls }, ext));

          const main = el('div', { className: 'file-main' });
          const nameLine = el('div', { className: 'file-name-line' });
          nameLine.appendChild(el('span', { className: 'file-name-text' }, f.name));
          if (f.version) nameLine.appendChild(el('span', { className: 'badge badge-blue mono' }, f.version));
          if (f.changed) nameLine.appendChild(el('span', { className: 'badge badge-red' }, '新变动'));
          main.appendChild(nameLine);

          const subText = formatBytes(f.sizeBytes) + (f.note ? ' · ' + f.note : ' · ' + f.relativePath);
          main.appendChild(el('div', { className: 'file-sub-line' }, subText));
          row.appendChild(main);

          row.addEventListener('click', () => openMobilePreview(state.activeProjectCode, f));
          list.appendChild(row);
        }
      }

      async function openMobilePreview(projectCode, fileItem) {
        const overlay = $('previewOverlay');
        const stage = $('previewStage');
        $('previewTitle').textContent = fileItem.name;
        stage.textContent = '';
        stage.appendChild(el('div', { className: 'empty' }, '正在加载预览…'));
        overlay.classList.remove('hidden');

        try {
          const resp = await apiFetch('/api/lan/project-file-ticket', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ projectCode, fileId: fileItem.id }),
          });
          state.previewUrl = resp.url;
          state.previewName = fileItem.name;
          stage.textContent = '';

          const ext = getExt(fileItem.name);
          if (['PNG', 'JPG', 'JPEG', 'WEBP', 'GIF', 'SVG'].includes(ext)) {
            const img = el('img', { src: resp.url, alt: fileItem.name });
            stage.appendChild(img);
          } else if (ext === 'PDF') {
            const frame = el('iframe', { src: resp.url, title: fileItem.name });
            stage.appendChild(frame);
          } else if (['TXT', 'MD', 'JSON', 'OBJ', 'CSV', 'HTML', 'HTM'].includes(ext)) {
            const txt = await fetch(resp.url).then((r) => r.text());
            stage.appendChild(el('pre', { className: 'mono' }, txt.slice(0, 60000)));
          } else {
            const box = el('div', { className: 'empty' });
            box.appendChild(el('div', { style: 'font-size:15px;font-weight:700;color:var(--ink);margin-bottom:6px' }, fileItem.name));
            box.appendChild(el('div', {}, '该格式（.' + ext + ' · ' + formatBytes(fileItem.sizeBytes) + '）建议点击右上角「保存文件」用本机专业软件打开'));
            stage.appendChild(box);
          }
        } catch (err) {
          stage.textContent = '';
          stage.appendChild(el('div', { className: 'err-msg' }, '无法加载预览：' + err.message));
        }
      }

      async function loadSharedFiles() {
        const data = await apiFetch('/api/lan/shared-files');
        state.sharedFiles = data.files || [];
        const badge = $('dockReceiveBadge');
        if (state.sharedFiles.length > 0) {
          badge.textContent = String(state.sharedFiles.length);
          badge.classList.remove('hidden');
        } else {
          badge.classList.add('hidden');
        }
        renderSharedFiles();
      }

      function renderSharedFiles() {
        const list = $('sharedList');
        list.textContent = '';
        if (!state.sharedFiles.length) {
          list.appendChild(el('div', { className: 'empty' }, '暂无桌面推送或手机中转文件'));
          return;
        }
        for (const f of state.sharedFiles) {
          const row = el('div', { className: 'item-row' });
          const head = el('div', { className: 'item-head' });
          head.appendChild(el('div', { className: 'item-name' }, f.name));
          const dlBtn = el('button', { className: 'btn btn-accent btn-sm' }, '下载');
          dlBtn.addEventListener('click', () => triggerDownload(f));
          head.appendChild(dlBtn);
          row.appendChild(head);
          row.appendChild(
            el('div', { className: 'item-meta' }, formatBytes(f.sizeBytes) + ' · 来源：' + (f.fromDevice || '桌面端') + ' · ' + (f.createdLabel || ''))
          );
          list.appendChild(row);
        }
      }

      async function triggerDownload(fileItem) {
        try {
          const resp = await apiFetch('/api/lan/download-ticket/' + encodeURIComponent(fileItem.shareId), { method: 'POST' });
          const a = document.createElement('a');
          a.href = '/api/lan/download/' + encodeURIComponent(fileItem.shareId) + '?ticket=' + encodeURIComponent(resp.ticket);
          a.download = fileItem.name;
          document.body.appendChild(a);
          a.click();
          a.remove();
        } catch (err) {
          const list = $('sharedList');
          if (list) list.prepend(el('div', { className: 'err-msg' }, '下载准备失败：' + err.message));
        }
      }

      async function uploadSingleFile(file) {
        const projectCode = $('projectSelect').value || state.activeProjectCode || '01';
        const alsoRelay = $('alsoRelayCheck').checked;
        const list = $('uploadList');

        const row = el('div', { className: 'item-row' });
        const head = el('div', { className: 'item-head' });
        head.appendChild(el('div', { className: 'item-name' }, file.name));
        const statusBadge = el('span', { className: 'badge badge-blue' }, '准备中…');
        head.appendChild(statusBadge);
        const meta = el('div', { className: 'item-meta' }, formatBytes(file.size) + ' · 项目 ' + projectCode);
        const track = el('div', { className: 'progress-track' });
        const bar = el('div', { className: 'progress-bar' });
        track.appendChild(bar);
        row.appendChild(head);
        row.appendChild(meta);
        row.appendChild(track);
        list.prepend(row);

        const runUpload = async () => {
          statusBadge.className = 'badge badge-blue';
          statusBadge.textContent = '校验断点…';
          bar.className = 'progress-bar';

          const initData = await apiFetch('/api/lan/upload/init', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ projectCode, fileName: file.name, totalSize: file.size, chunkSize: CHUNK_SIZE, alsoRelay }),
          });

          const uploadId = initData.uploadId;
          const totalChunks = Math.max(1, initData.totalChunks);
          const receivedSet = new Set(initData.receivedChunks || []);
          let doneCount = receivedSet.size;
          if (doneCount > 0) {
            meta.textContent = formatBytes(file.size) + ' · 已从断点续传 (' + doneCount + '/' + totalChunks + ')';
            bar.style.width = Math.round((doneCount / totalChunks) * 100) + '%';
          }

          for (let idx = 0; idx < totalChunks; idx += 1) {
            if (receivedSet.has(idx)) continue;
            const start = idx * initData.chunkSize;
            const end = Math.min(file.size, start + initData.chunkSize);
            const slice = file.slice(start, end);

            let attempts = 0;
            while (attempts < 3) {
              attempts += 1;
              try {
                const res = await fetch('/api/lan/upload/chunk/' + encodeURIComponent(uploadId) + '/' + idx, {
                  method: 'PUT',
                  headers: { Authorization: 'Bearer ' + state.token, 'Content-Type': 'application/octet-stream' },
                  body: slice,
                });
                if (!res.ok) throw new Error('分片 ' + idx + ' 上传失败');
                break;
              } catch (e) {
                if (attempts >= 3) throw e;
                await new Promise((r) => setTimeout(r, 600 * attempts));
              }
            }
            doneCount += 1;
            const pct = Math.round((doneCount / totalChunks) * 100);
            bar.style.width = pct + '%';
            statusBadge.textContent = pct + '%';
          }

          statusBadge.textContent = '合并入库…';
          const doneData = await apiFetch('/api/lan/upload/complete/' + encodeURIComponent(uploadId), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ alsoRelay }),
          });

          bar.style.width = '100%';
          bar.className = 'progress-bar is-done';
          statusBadge.className = 'badge badge-green';
          statusBadge.textContent = '已入库 · 雷达标红';
          meta.textContent =
            formatBytes(file.size) +
            ' · 项目 ' +
            doneData.projectCode +
            (doneData.file && doneData.file.canUseAsBlueprint ? ' · Helix 可一键换底图' : '');
          loadProjects().catch(() => {});
        };

        try {
          await runUpload();
        } catch (err) {
          bar.className = 'progress-bar is-err';
          statusBadge.className = 'badge badge-red';
          statusBadge.textContent = '已中断';
          meta.textContent = (err.message || '网络波动') + ' · 支持断点续传';
          const retryBtn = el('button', { className: 'btn btn-ghost btn-sm', style: 'margin-top:8px' }, '断点续传重试');
          retryBtn.addEventListener('click', () => {
            retryBtn.remove();
            runUpload().catch(() => {});
          });
          row.appendChild(retryBtn);
        }
      }

      // ---- SSE & WebRTC P2P ----
      function connectSse() {
        if (state.sse) { try { state.sse.close(); } catch (_) {} }
        apiFetch('/api/lan/events-ticket', { method: 'POST' })
          .then((resp) => {
            const es = new EventSource('/api/lan/events?ticket=' + encodeURIComponent(resp.ticket));
            state.sse = es;
            es.addEventListener('peers:update', (ev) => {
              try {
                const payload = JSON.parse(ev.data);
                state.peers = (payload.peers || []).filter((p) => p.peerId !== state.peerId);
                renderPeers();
              } catch (_) {}
            });
            es.addEventListener('shared:update', () => loadSharedFiles().catch(() => {}));
            es.addEventListener('rtc:signal', (ev) => {
              try { handleIncomingRtcSignal(JSON.parse(ev.data)); } catch (_) {}
            });
            es.onerror = () => {
              es.close();
              setTimeout(() => { if (state.token) connectSse(); }, 3000);
            };
          })
          .catch(() => {});
      }

      function renderPeers() {
        const list = $('peerList');
        list.textContent = '';
        if (!state.peers.length) {
          list.appendChild(el('div', { className: 'empty' }, '暂无其他在线配对设备（另一台手机扫码配对后即会显示）'));
          $('p2pTransferBox').classList.add('hidden');
          return;
        }
        for (const p of state.peers) {
          const row = el('div', { className: 'item-row' });
          const head = el('div', { className: 'item-head' });
          head.appendChild(el('div', { className: 'item-name' }, p.deviceName + ' (' + p.platform + ')'));
          const selBtn = el(
            'button',
            { className: 'btn btn-sm ' + (state.selectedP2pPeerId === p.peerId ? 'btn-accent' : 'btn-ghost') },
            state.selectedP2pPeerId === p.peerId ? '已选中' : '向它直传'
          );
          selBtn.addEventListener('click', () => {
            state.selectedP2pPeerId = p.peerId;
            $('p2pTargetLabel').textContent = p.deviceName;
            $('p2pTransferBox').classList.remove('hidden');
            renderPeers();
          });
          head.appendChild(selBtn);
          row.appendChild(head);
          list.appendChild(row);
        }
      }

      function addP2pCard(titleText, subtitleText) {
        const row = el('div', { className: 'item-row' });
        const head = el('div', { className: 'item-head' });
        head.appendChild(el('div', { className: 'item-name' }, titleText));
        const badgeEl = el('span', { className: 'badge badge-blue' }, '连接中…');
        head.appendChild(badgeEl);
        const metaEl = el('div', { className: 'item-meta' }, subtitleText);
        const track = el('div', { className: 'progress-track' });
        const bar = el('div', { className: 'progress-bar' });
        track.appendChild(bar);
        row.appendChild(head);
        row.appendChild(metaEl);
        row.appendChild(track);
        $('p2pStatusList').prepend(row);
        return { badgeEl, metaEl, bar };
      }

      async function sendRtcSignal(toPeerId, signalType, payload) {
        await apiFetch('/api/lan/rtc/signal', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ toPeerId, signalType, payload }),
        });
      }

      function createRtcConnection(remotePeerId) {
        const pc = new RTCPeerConnection({ iceServers: [] });
        const entry = { pc, dc: null };
        pc.onicecandidate = (ev) => {
          if (ev.candidate) sendRtcSignal(remotePeerId, 'ice', ev.candidate.toJSON()).catch(() => {});
        };
        pc.ondatachannel = (ev) => setupIncomingDataChannel(ev.channel);
        state.rtcPeers.set(remotePeerId, entry);
        return entry;
      }

      function setupIncomingDataChannel(dc) {
        dc.binaryType = 'arraybuffer';
        let fileMeta = null;
        let chunks = [];
        let receivedBytes = 0;
        let ui = null;
        dc.onmessage = (ev) => {
          if (typeof ev.data === 'string') {
            const msg = JSON.parse(ev.data);
            if (msg.type === 'meta') {
              fileMeta = msg; chunks = []; receivedBytes = 0;
              ui = addP2pCard('接收：' + msg.name, formatBytes(msg.size) + ' · WebRTC 直传');
            } else if (msg.type === 'eof' && fileMeta) {
              const blob = new Blob(chunks, { type: fileMeta.mime || 'application/octet-stream' });
              const url = URL.createObjectURL(blob);
              const a = document.createElement('a');
              a.href = url; a.download = fileMeta.name;
              document.body.appendChild(a); a.click(); a.remove();
              setTimeout(() => URL.revokeObjectURL(url), 10000);
              if (ui) {
                ui.bar.style.width = '100%'; ui.bar.className = 'progress-bar is-done';
                ui.badgeEl.className = 'badge badge-green'; ui.badgeEl.textContent = '已保存';
              }
            }
          } else if (ev.data instanceof ArrayBuffer && fileMeta) {
            chunks.push(ev.data); receivedBytes += ev.data.byteLength;
            if (ui && fileMeta.size > 0) {
              const pct = Math.min(100, Math.round((receivedBytes / fileMeta.size) * 100));
              ui.bar.style.width = pct + '%'; ui.badgeEl.textContent = pct + '%';
            }
          }
        };
      }

      async function handleIncomingRtcSignal(msg) {
        const fromId = msg.fromPeerId;
        if (!fromId) return;
        let entry = state.rtcPeers.get(fromId);
        if (msg.signalType === 'offer') {
          if (entry) { try { entry.pc.close(); } catch (_) {} }
          entry = createRtcConnection(fromId);
          await entry.pc.setRemoteDescription(new RTCSessionDescription(msg.payload));
          const answer = await entry.pc.createAnswer();
          await entry.pc.setLocalDescription(answer);
          await sendRtcSignal(fromId, 'answer', answer);
        } else if (msg.signalType === 'answer' && entry) {
          await entry.pc.setRemoteDescription(new RTCSessionDescription(msg.payload));
        } else if (msg.signalType === 'ice' && entry && msg.payload) {
          try { await entry.pc.addIceCandidate(new RTCIceCandidate(msg.payload)); } catch (_) {}
        }
      }

      async function startP2pSend() {
        const peerId = state.selectedP2pPeerId;
        const file = $('p2pFileInput').files && $('p2pFileInput').files[0];
        if (!peerId || !file) return;
        const ui = addP2pCard('直传：' + file.name, formatBytes(file.size) + ' · 建立 WebRTC 通道…');
        try {
          const prev = state.rtcPeers.get(peerId);
          if (prev) { try { prev.pc.close(); } catch (_) {} }
          const entry = createRtcConnection(peerId);
          const dc = entry.pc.createDataChannel('nanofile-p2p', { ordered: true });
          dc.binaryType = 'arraybuffer';
          entry.dc = dc;
          dc.onopen = async () => {
            ui.badgeEl.textContent = '传输中…';
            dc.send(JSON.stringify({ type: 'meta', name: file.name, size: file.size, mime: file.type }));
            const P2P_CHUNK = 64 * 1024;
            let offset = 0;
            while (offset < file.size) {
              while (dc.bufferedAmount > 4 * 1024 * 1024) await new Promise((r) => setTimeout(r, 30));
              const buf = await file.slice(offset, Math.min(file.size, offset + P2P_CHUNK)).arrayBuffer();
              dc.send(buf); offset += buf.byteLength;
              const pct = Math.min(100, Math.round((offset / file.size) * 100));
              ui.bar.style.width = pct + '%'; ui.badgeEl.textContent = pct + '%';
            }
            dc.send(JSON.stringify({ type: 'eof' }));
            ui.bar.style.width = '100%'; ui.bar.className = 'progress-bar is-done';
            ui.badgeEl.className = 'badge badge-green'; ui.badgeEl.textContent = '直传完成';
          };
          const offer = await entry.pc.createOffer();
          await entry.pc.setLocalDescription(offer);
          await sendRtcSignal(peerId, 'offer', offer);
        } catch (err) {
          ui.bar.className = 'progress-bar is-err'; ui.badgeEl.className = 'badge badge-red';
          ui.badgeEl.textContent = '直传失败';
          ui.metaEl.textContent = (err.message || 'WebRTC 受限') + ' · 可切到「传回」勾选局域网中转';
        }
      }

      // ---- Event Wiring ----
      $('deviceNameInput').value = detectDefaultDeviceName();
      $('btnPair').addEventListener('click', () => doPair());
      $('pinInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') doPair(); });

      document.querySelectorAll('.dock-btn').forEach((btn) => {
        btn.addEventListener('click', () => switchView(btn.dataset.view));
      });

      $('btnReloadProjects').addEventListener('click', () => loadProjects().catch(() => {}));
      $('btnQuickUploadToActive').addEventListener('click', () => {
        if (state.activeProjectCode) $('projectSelect').value = state.activeProjectCode;
        switchView('upload');
      });

      $('btnClosePreview').addEventListener('click', () => {
        $('previewOverlay').classList.add('hidden');
        $('previewStage').textContent = '';
      });
      $('btnPreviewDownload').addEventListener('click', () => {
        if (!state.previewUrl) return;
        const a = document.createElement('a');
        a.href = state.previewUrl + '&download=1';
        a.download = state.previewName || 'download';
        document.body.appendChild(a); a.click(); a.remove();
      });

      const dz = $('dropzone');
      const fi = $('fileInput');
      dz.addEventListener('click', () => fi.click());
      dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('is-over'); });
      dz.addEventListener('dragleave', () => dz.classList.remove('is-over'));
      dz.addEventListener('drop', (e) => {
        e.preventDefault(); dz.classList.remove('is-over');
        if (e.dataTransfer && e.dataTransfer.files) Array.from(e.dataTransfer.files).forEach((f) => uploadSingleFile(f));
      });
      fi.addEventListener('change', () => {
        if (fi.files) Array.from(fi.files).forEach((f) => uploadSingleFile(f));
        fi.value = '';
      });

      $('btnRefreshShared').addEventListener('click', () => loadSharedFiles().catch(() => {}));
      $('btnP2pSend').addEventListener('click', () => startP2pSend());

      try {
        const params = new URLSearchParams(window.location.search);
        const pairCode = params.get('pair');
        if (pairCode && /^\\d{4}$/.test(pairCode)) {
          $('pinInput').value = pairCode;
          doPair(pairCode);
        }
      } catch (_) {}
    })();
  </script>
</body>
</html>`;
}
