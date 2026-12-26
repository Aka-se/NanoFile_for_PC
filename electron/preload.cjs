const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('nanofileDesktop', {
  isElectron: true,
  platform: process.platform,
  openWorkspaceFolder: () => ipcRenderer.invoke('nanofile:open-workspace-folder'),
  getDesktopInfo: () => ipcRenderer.invoke('nanofile:get-desktop-info'),
  minimize: () => ipcRenderer.send('nanofile:win-minimize'),
  toggleMaximize: () => ipcRenderer.send('nanofile:win-toggle-maximize'),
  close: () => ipcRenderer.send('nanofile:win-close'),
});
