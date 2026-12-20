// Preload for the unified Updates window.
//
// Narrow like the picker's and the sync window's: exposes serializable
// RuntimeBridge update checks alongside TabDesk's own update IPC. The
// renderer never supplies shell commands or file paths for main to execute.

const { contextBridge, ipcRenderer } = require('electron');

let boot = { theme: null, i18n: null, settings: {} };
try {
  boot = ipcRenderer.sendSync('app:boot') || boot;
} catch (_) {
  /* main not ready */
}

contextBridge.exposeInMainWorld('runtimes', {
  getUpdateState: () => ipcRenderer.invoke('runtimes:updates-state'),
  checkUpdates: () => ipcRenderer.invoke('runtimes:updates-check'),
  updateRuntime: (runtimeId, opts) =>
    ipcRenderer.invoke('runtimes:update', {
      runtimeId,
      confirmed: Boolean(opts && opts.confirmed),
    }),
  updateAllRuntimes: (opts) =>
    ipcRenderer.invoke('runtimes:update-all', { confirmed: Boolean(opts && opts.confirmed) }),
  onChanged: (cb) => {
    const listener = (_event, data) => cb(data);
    ipcRenderer.on('runtimes:changed', listener);
    return () => ipcRenderer.removeListener('runtimes:changed', listener);
  },
});

contextBridge.exposeInMainWorld('api', {
  boot,

  onThemeChanged: (cb) => {
    const listener = (_event, data) => cb(data);
    ipcRenderer.on('theme:changed', listener);
    return () => ipcRenderer.removeListener('theme:changed', listener);
  },
  onLanguageChanged: (cb) => {
    const listener = (_event, data) => cb(data);
    ipcRenderer.on('i18n:changed', listener);
    return () => ipcRenderer.removeListener('i18n:changed', listener);
  },

  // The last TabDesk update check result, or null before the first check lands.
  getUpdateState: () => ipcRenderer.invoke('update:state'),
  // Fetches release tags and re-checks the current checkout.
  checkForUpdate: (refresh) => ipcRenderer.invoke('update:check', { refresh: Boolean(refresh) }),
  // Fast-forwards to the release tag and runs npm install when deps changed.
  runUpdate: () => ipcRenderer.invoke('update:run'),
  // Requests the main-validated update-install task in a TabDesk terminal tab.
  openInTerminal: () => ipcRenderer.invoke('update:terminal'),
  // Requests the main-validated runtime-update task keyed strictly by runtimeId.
  openRuntimeInTerminal: (runtimeId) =>
    ipcRenderer.invoke('update:runtime-terminal', { runtimeId }),
  restartApp: () => ipcRenderer.invoke('update:restart'),

  onUpdateAvailable: (cb) => {
    const listener = (_event, data) => cb(data);
    ipcRenderer.on('update:available', listener);
    return () => ipcRenderer.removeListener('update:available', listener);
  },

  onProgress: (cb) => {
    const listener = (_event, data) => cb(data);
    ipcRenderer.on('update:progress', listener);
    return () => ipcRenderer.removeListener('update:progress', listener);
  },

  close: () => ipcRenderer.send('update:close'),
});
