const {
  app,
  BrowserWindow,
  Menu,
  Tray,
  clipboard,
  dialog,
  ipcMain,
  nativeImage,
  shell,
} = require('electron');
const fs = require('fs');
const path = require('path');

// Prevent standalone auto-start when requiring the bundled server
process.env.NANOFILE_EMBEDDED = '1';

const APP_DISPLAY_NAME = '清匣 · NanoFile';
let mainWindow = null;
let tray = null;
let serverHandle = null;
let isQuitting = false;

// Ensure single instance on Windows so launching a second shortcut focuses the running window
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    bringMainWindowToFront();
  });
}

function resolveAssetPath(filename) {
  const unpackedRoot = app.getAppPath().replace(/app\.asar$/i, 'app.asar.unpacked');
  const candidates = [
    path.join(unpackedRoot, 'electron', 'assets', filename),
    path.join(app.getAppPath(), 'electron', 'assets', filename),
    path.join(__dirname, 'assets', filename),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return candidates[0];
}

function bringMainWindowToFront() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  if (!mainWindow.isVisible()) {
    mainWindow.show();
  }
  mainWindow.focus();
}

function createTray() {
  if (tray) return;
  const iconPath = resolveAssetPath(process.platform === 'win32' ? 'icon.ico' : 'icon.png');
  let trayIcon = nativeImage.createFromPath(iconPath);
  if (trayIcon.isEmpty()) {
    trayIcon = nativeImage.createFromPath(resolveAssetPath('icon.png'));
  }
  tray = new Tray(trayIcon);
  tray.setToolTip(`${APP_DISPLAY_NAME}（Helix 桥接与局域网同传运行中）`);

  const rebuildTrayMenu = () => {
    const lanUrl = serverHandle?.lanTransferUrl || '未启动';
    const helixUrl = serverHandle?.helixStatus?.baseUrl || 'http://127.0.0.1:47821';
    const workspaceDir = serverHandle?.store?.getConfig?.()?.workspaceRoot || '';

    const menu = Menu.buildFromTemplate([
      {
        label: '打开清匣主窗口',
        click: () => bringMainWindowToFront(),
      },
      { type: 'separator' },
      {
        label: `复制局域网同传地址 (${lanUrl})`,
        enabled: Boolean(serverHandle?.lanTransferUrl),
        click: () => {
          if (serverHandle?.lanTransferUrl) {
            clipboard.writeText(serverHandle.lanTransferUrl);
          }
        },
      },
      {
        label: `Helix 桥接: ${helixUrl}`,
        enabled: false,
      },
      {
        label: '打开受管工作区文件夹',
        enabled: Boolean(workspaceDir),
        click: () => {
          if (workspaceDir) {
            shell.openPath(workspaceDir).catch(() => {});
          }
        },
      },
      { type: 'separator' },
      {
        label: '退出清匣',
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]);
    tray.setContextMenu(menu);
  };

  rebuildTrayMenu();
  tray.on('click', () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      if (serverHandle?.url) createMainWindow(serverHandle.url);
      return;
    }
    if (mainWindow.isVisible() && mainWindow.isFocused()) {
      mainWindow.hide();
    } else {
      bringMainWindowToFront();
    }
  });
  tray.on('right-click', () => {
    rebuildTrayMenu();
    tray.popUpContextMenu();
  });
}

function createMainWindow(startUrl) {
  const iconPath = resolveAssetPath(process.platform === 'win32' ? 'icon.ico' : 'icon.png');

  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 420,
    minHeight: 620,
    title: APP_DISPLAY_NAME,
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    backgroundColor: '#111112',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  if (process.platform === 'win32') {
    Menu.setApplicationMenu(null);
  }

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
  });

  // Keep external http(s) links opening in the user's default browser
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url).catch(() => {});
    }
    return { action: 'deny' };
  });

  // Hide to Windows system tray on close so Helix Bridge & LAN Transfer remain online
  mainWindow.on('close', (event) => {
    if (!isQuitting && tray && process.platform === 'win32') {
      event.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.loadURL(startUrl);
}

async function bootDesktopApp() {
  const appRoot = app.getAppPath();
  const distDir = path.join(appRoot, 'dist');
  const serverBundlePath = path.join(appRoot, 'dist-electron', 'server.cjs');

  if (!fs.existsSync(serverBundlePath)) {
    throw new Error(`未找到内嵌服务文件：${serverBundlePath}`);
  }

  const { startNanoFileServer } = require(serverBundlePath);
  const dataDir = app.getPath('userData');
  const defaultWorkspaceDir = path.join(app.getPath('documents'), 'NanoFile-Workspace');

  serverHandle = await startNanoFileServer({
    port: 0, // Bind an ephemeral free local port on 127.0.0.1
    host: '127.0.0.1',
    prod: true,
    baseDir: appRoot,
    distDir,
    dataDir,
    defaultWorkspaceDir,
    registerSignalHandlers: false,
    onHelixReveal: () => {
      bringMainWindowToFront();
    },
    onOpenNativeFile: async (verifiedAbsPath) => {
      const errMsg = await shell.openPath(verifiedAbsPath);
      return !errMsg;
    },
  });

  createTray();
  createMainWindow(serverHandle.url);
}

ipcMain.handle('nanofile:open-workspace-folder', async () => {
  const workspaceDir = serverHandle?.store?.getConfig?.()?.workspaceRoot;
  if (!workspaceDir) return false;
  const err = await shell.openPath(workspaceDir);
  return !err;
});

ipcMain.handle('nanofile:get-desktop-info', async () => ({
  appVersion: app.getVersion(),
  platform: process.platform,
  url: serverHandle?.url || '',
  lanTransferUrl: serverHandle?.lanTransferUrl || '',
  helixStatus: serverHandle?.helixStatus || null,
  workspaceRoot: serverHandle?.store?.getConfig?.()?.workspaceRoot || '',
}));

ipcMain.on('nanofile:win-minimize', () => mainWindow?.minimize());
ipcMain.on('nanofile:win-toggle-maximize', () => {
  if (!mainWindow) return;
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  else mainWindow.maximize();
});
ipcMain.on('nanofile:win-close', () => mainWindow?.close());

app.whenReady().then(async () => {
  try {
    await bootDesktopApp();
  } catch (err) {
    console.error('[NanoFile Desktop] Boot failed:', err);
    dialog.showErrorBox(
      `${APP_DISPLAY_NAME} 启动失败`,
      err instanceof Error ? err.message : String(err)
    );
    isQuitting = true;
    app.quit();
  }
});

app.on('activate', () => {
  if (!mainWindow && serverHandle?.url) {
    createMainWindow(serverHandle.url);
  } else {
    bringMainWindowToFront();
  }
});

app.on('before-quit', async (event) => {
  isQuitting = true;
  if (serverHandle) {
    event.preventDefault();
    const handle = serverHandle;
    serverHandle = null;
    try {
      await handle.close();
    } catch {
      // ignore shutdown error
    }
    app.exit(0);
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && !tray) {
    app.quit();
  }
});
