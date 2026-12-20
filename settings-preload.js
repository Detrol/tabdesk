// Preload for the settings window.
//
// Narrow like the picker's and the update window's: exposes RuntimeBridge plus
// explicit handlers for theme, language, projects root, sync, and portable.

const { contextBridge, ipcRenderer } = require('electron');

let boot = { theme: null, i18n: null, settings: {}, runtimes: null };
try {
  boot = ipcRenderer.sendSync('app:boot') || boot;
} catch (_) {
  /* main not ready */
}

contextBridge.exposeInMainWorld('runtimes', {
  bootSnapshot: () => ipcRenderer.invoke('runtimes:boot-snapshot'),
  getState: (projectPathOrOpts) => ipcRenderer.invoke('runtimes:state', projectPathOrOpts),
  selectRuntime: (args) => ipcRenderer.invoke('runtimes:select', args),
  setDefaultRuntime: (runtimeId) => ipcRenderer.invoke('runtimes:set-default', runtimeId),
  setLaunchOption: (args) => ipcRenderer.invoke('runtimes:set-option', args),
  listSessions: (args) => ipcRenderer.invoke('runtimes:sessions', args),
  getQuota: (runtimeId) => ipcRenderer.invoke('runtimes:quota', runtimeId),
  getStats: () => ipcRenderer.invoke('runtimes:stats'),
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

  // Both lists are re-read on open rather than taken from boot: a theme file
  // dropped into themes/ while TabDesk runs should turn up without a restart.
  listThemes: () => ipcRenderer.invoke('theme:list'),
  setTheme: (id) => ipcRenderer.invoke('theme:set', id),
  setGlow: (on) => ipcRenderer.invoke('theme:glow', on),
  chooseProjectsRoot: () => ipcRenderer.invoke('projects:choose-root'),
  listLanguages: () => ipcRenderer.invoke('i18n:list'),
  setLanguage: (code) => ipcRenderer.invoke('language:set', code),

  // ---- sync ----
  // getSyncConfig never returns the stored secret, only whether there is one;
  // saveSync sends it one way. There is deliberately no getter for it.
  getSyncConfig: () => ipcRenderer.invoke('sync:config'),
  saveSync: (patch) => ipcRenderer.invoke('sync:save', patch),
  probeSync: (patch) => ipcRenderer.invoke('sync:probe', patch),
  pinHostKey: (hostKey) => ipcRenderer.invoke('sync:pin', hostKey),
  testSync: () => ipcRenderer.invoke('sync:test'),
  pickKeyFile: () => ipcRenderer.invoke('sync:pick-key'),

  // ---- about ----
  appVersion: () => ipcRenderer.invoke('app:version'),
  openExternal: (url) => ipcRenderer.invoke('site:open-external', url),
  openUpdate: () => ipcRenderer.invoke('update:open'),
  setAutoUpdateRuntimes: (on) => ipcRenderer.invoke('runtimes:set-auto-update', Boolean(on)),

  listProjects: () => ipcRenderer.invoke('projects:list'),
  filesList: () => ipcRenderer.invoke('sync:files-list'),
  filesPush: (slug, root) => ipcRenderer.invoke('sync:files-push', { slug, root }),
  watchStart: (slug, root) => ipcRenderer.invoke('sync:watch-start', { slug, root }),
  watchStop: (slug) => ipcRenderer.invoke('sync:watch-stop', slug),
  watching: () => ipcRenderer.invoke('sync:watching'),
  pullStart: () => ipcRenderer.invoke('sync:pull-start'),
  pullStop: () => ipcRenderer.invoke('sync:pull-stop'),
  pullState: () => ipcRenderer.invoke('sync:pull-state'),
  pullNow: () => ipcRenderer.invoke('sync:pull-now'),

  // ---- the group key ----
  keyState: () => ipcRenderer.invoke('sync:key-state'),
  keyCreate: () => ipcRenderer.invoke('sync:key-create'),
  keyRecovery: () => ipcRenderer.invoke('sync:key-recovery'),
  keyAdopt: (recovery) => ipcRenderer.invoke('sync:key-adopt', recovery),
  remoteState: () => ipcRenderer.invoke('sync:remote-state'),
  migrateRemote: () => ipcRenderer.invoke('sync:migrate'),
  dropLegacy: () => ipcRenderer.invoke('sync:drop-legacy'),

  // ---- pairing ----
  inviteCreate: (options) => ipcRenderer.invoke('sync:invite-create', options),
  invitePreview: (str) => ipcRenderer.invoke('sync:invite-preview', str),
  inviteAccept: (str) => ipcRenderer.invoke('sync:invite-accept', str),
  onSyncEvent: (cb) => {
    const listener = (_event, data) => cb(data);
    ipcRenderer.on('sync:event', listener);
    return () => ipcRenderer.removeListener('sync:event', listener);
  },

  // The invite and the recovery string are meant to be moved to another
  // machine, so they get a copy button rather than a careful drag-select.
  copyText: (text) => ipcRenderer.invoke('clipboard:write', text),

  // Export / import of memory, instruction files and preferences.
  openPortable: () => ipcRenderer.invoke('portable:open'),

  close: () => ipcRenderer.send('settings:close'),
});
