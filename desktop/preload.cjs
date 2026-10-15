const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('harnessDesktop', Object.freeze({
  platform: process.platform,
  isDesktop: true,
  version: process.versions.electron,
  pickProjectFolder: () => ipcRenderer.invoke('pick-project-folder'),
  getDiagnostics: () => ipcRenderer.invoke('get-diagnostics'),
  exportDiagnostics: () => ipcRenderer.invoke('export-diagnostics'),
  checkForUpdates: () => ipcRenderer.invoke('check-for-updates'),
  downloadUpdate: () => ipcRenderer.invoke('download-update'),
  installUpdate: () => ipcRenderer.invoke('install-update'),
  onUpdate: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, value) => callback(value);
    ipcRenderer.on('harness-update', listener);
    return () => ipcRenderer.removeListener('harness-update', listener);
  },
  storeDeploymentConnection: (connection) => ipcRenderer.invoke('store-deployment-connection', connection),
  clearDeploymentConnection: () => ipcRenderer.invoke('clear-deployment-connection'),
  requestDeploymentApproval: (review) => ipcRenderer.invoke('approve-deployment-preview', review),
  storeGatewayConnection: (connection) => ipcRenderer.invoke('store-gateway-connection', connection),
  clearGatewayConnection: () => ipcRenderer.invoke('clear-gateway-connection'),
  storeProviderKey: (value) => ipcRenderer.invoke('secure-provider-key', String(value || '')),
  clearProviderKey: () => ipcRenderer.invoke('clear-secure-provider-key'),
  onAppEvent: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, value) => callback(value);
    ipcRenderer.on('harness-app-event', listener);
    return () => ipcRenderer.removeListener('harness-app-event', listener);
  },
}));
