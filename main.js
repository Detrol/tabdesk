const {
  app,
  BrowserWindow,
  ipcMain,
  nativeTheme,
  shell,
  dialog,
  desktopCapturer,
  screen,
  clipboard,
} = require('electron');
const { spawn, execFile, execFileSync } = require('child_process');
const crypto = require('crypto');
const path = require('path');
const os = require('os');
const fs = require('fs');
const https = require('https');
const createLogger = require('./lib/logging');
const log = createLogger('main');
const pty = require('node-pty');
const previewRunner = require('./preview-runner');
const appRunner = require('./app-runner');
const termEmbed = require('./term-embed');
const theme = require('./theme');
const i18n = require('./i18n');
const settings = require('./settings');
const projectsRoot = require('./projects-root');
const updater = require('./updater');
const { createAgentRuntimes } = require('./runtimes');
const diskUsage = require('./disk-usage');
const recentProjects = require('./recent-projects');
const activity = require('./activity');
const { createExtensions } = require('./extensions');
const tray = require('./tray');
const syncConfig = require('./sync/config');
const syncTransport = require('./sync/transport-sftp');
const syncBundle = require('./sync/bundle');
const syncFiles = require('./sync/files');
const syncWatch = require('./sync/watch');
const syncTrust = require('./sync/trust');
const syncPull = require('./sync/pullwatch');
const syncKeys = require('./sync/keys');
const syncInvite = require('./sync/invite');
const tabOrder = require('./renderer/tab-order');
const { buildUpdateSummary } = require('./renderer/update-chip');
const { createProjectFiles } = require('./project-files');
const { createTerminalLinks } = require('./terminal-links');
const {
  RESTORE_TIMEOUT_MS,
  createSessionOwnership,
  createSessionRegistry,
  createTmuxSessionLister,
} = require('./session-ownership');
const {
  collectActiveRuntimeSessionCounts,
  commitRootTransition,
  createAppRestart,
  createRendererLeaveGate,
  createRootTransitionFinalizer,
  createShutdownLifecycle,
  createWindowLeaveGuard,
  findDisappearedSessions,
  resolveInternalTerminalTask,
  rollbackRootTransition,
} = require('./main-lifecycle');

const projectFiles = createProjectFiles();

function isValidInstructionProject(projectPath) {
  const root = projectsRoot.resolve();
  if (!root || typeof projectPath !== 'string' || !projectPath) return false;
  const resolved = path.resolve(projectPath);
  return resolved === root || path.dirname(resolved) === root;
}

// Assigned once the activity reader is initialized inside createWindow().
let readLiveTmuxSessions = null;

async function getActiveRuntimeSessionCounts() {
  let liveSessions = null;
  if (readLiveTmuxSessions) {
    try {
      liveSessions = await readLiveTmuxSessions();
    } catch (_) {
      liveSessions = null;
    }
  }
  return collectActiveRuntimeSessionCounts({
    tabs: openTabs(),
    attachedSessions: tmuxSessions.values(),
    liveSessions,
    runtimeForSession: runtimeIdForSessionName,
  });
}

const runtimes = createAgentRuntimes({
  homeDir: os.homedir(),
  userDataDir: () => app.getPath('userData'),
  projectsRoot: () => projectsRoot.resolve(),
  appVersion: () => app.getVersion(),
  env: process.env,
  settings,
  isValidProject: isValidInstructionProject,
  ports: {
    getActiveSessionCounts: getActiveRuntimeSessionCounts,
  },
});
process.env.PATH = runtimes.bootstrapPath();
const runtimeBridge = runtimes.rendererBridge();
const extensions = createExtensions({
  runtimes,
  validProject: async (dir) => (await projectFiles.resolveOwner(dir)).ok,
});
const terminalLinks = createTerminalLinks({ projectFiles, shell, runtimes });
syncBundle.setPortable(runtimes.portable);
app.on('will-quit', () => runtimes.dispose());

function notifyPortableImported(win, result) {
  const runtimeChanged =
    result.runtimesWritten ||
    result.optionsWritten ||
    result.prefsChanged.includes('defaultRuntime');
  if (!runtimeChanged || win.isDestroyed()) return;
  const snap = runtimeBridge.bootSnapshot();
  win.webContents.send('portable:imported', {
    byProject: snap.byProject,
    launchOptions: snap.launchOptions,
    defaultRuntime: snap.defaultRuntime,
  });
}

function registerExtensions(win) {
  ipcMain.handle('instructions:list', (event, projectPath) =>
    runtimes.instructions.list(projectPath),
  );
  ipcMain.handle('instructions:read', (event, { agent, scope, projectPath } = {}) =>
    runtimes.instructions.read(agent, scope, projectPath),
  );
  ipcMain.handle('instructions:write', (event, { agent, scope, projectPath, content } = {}) =>
    runtimes.instructions.write(agent, scope, projectPath, content),
  );
  for (const [channel, method] of Object.entries({
    list: 'list',
    read: 'read',
    write: 'write',
    create: 'create',
    preview: 'preview',
    install: 'install',
    remove: 'remove',
    'set-enabled': 'setEnabled',
  })) {
    ipcMain.handle(`extensions:${channel}`, (event, args) => {
      if (event.sender !== win.webContents)
        return { ok: false, error: 'Unavailable outside the main window' };
      return extensions[method](args);
    });
  }
  ipcMain.handle('extensions:choose-source', async (event) => {
    if (event.sender !== win.webContents)
      return { ok: false, error: 'Unavailable outside the main window' };
    const result = await dialog.showOpenDialog(win, {
      properties: ['openDirectory'],
      // Without one, Electron opens Downloads rather than the last-used folder.
      defaultPath: rootDir() || os.homedir(),
    });
    if (result.canceled || !result.filePaths.length) return { ok: false, code: 'cancelled' };
    try {
      return extensions.rememberSource(result.filePaths[0]);
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
}
const sessionRegistry = createSessionRegistry({
  read: () => settings.get('openTabs'),
  write: (records) => settings.set('openTabs', records),
  upsert: tabOrder.upsertRecord,
});
const sessionOwnership = createSessionOwnership({
  projectFiles,
  remember: sessionRegistry.remember,
  forget: sessionRegistry.forget,
});
const listTmuxSessions = createTmuxSessionLister({ execFile });
const shutdownLifecycle = createShutdownLifecycle();
const rendererLeaveGate = createRendererLeaveGate({ ipcMain });
const windowLeaveGuard = createWindowLeaveGuard({ leaveGate: rendererLeaveGate });
const restartApp = createAppRestart({
  app,
  leaveGuard: windowLeaveGuard,
  guarded: process.env.TABDESK_GUARD === '1',
});
// Only this process answers to the guard. A TabDesk started from one of its
// terminals would otherwise believe it does too, and quit instead of restarting.
delete process.env.TABDESK_GUARD;

// Where the rail's projects live — the user's stored choice, resolved (and
// changeable) through projects-root.js. Null until first run has picked one.
// TABDESK_START_CMD is a demo/testing hook giving tabs a command other than a
// live Claude session; TABDESK_PROJECTS_DIR (read in projects-root.js) points
// the rail at a scratch set for a single run without persisting anything.
const rootDir = () => projectsRoot.resolve();
const DEMO_START_CMD = process.env.TABDESK_START_CMD || null;

// The tmux session name a directory maps to. Inside the projects folder the
// relative path is the identity (so worktrees under different projects stay
// apart); outside it, basenames alone would collide across folders, so the
// full path is pinned with a short hash.
function slugFor(cwd) {
  const base = rootDir();
  const root = base ? base + path.sep : null;
  if (root && cwd.startsWith(root)) {
    return cwd.slice(root.length).replace(/[^A-Za-z0-9_-]/g, '-');
  }
  // Everything else — the projects folder itself included — is named by
  // basename plus a hash of the full path: a sanitised basename alone could
  // collide with a project that happens to carry the same name.
  const hash = crypto.createHash('sha256').update(cwd).digest('hex').slice(0, 6);
  return `${path.basename(cwd).replace(/[^A-Za-z0-9_-]/g, '-')}-${hash}`;
}

// Run every agent and shell tab inside a named tmux session, so the work
// outlives TabDesk itself — quit, crash, even an X restart. `-A` makes
// reopening a tab an attach instead of a second agent. Persistence is for the
// deaths nobody chose: the × on a tab means "done with this project" and kills
// the session too (see term:kill / embed:kill), so no terminal command is ever
// needed and a model change is just close + reopen.
//
// The pty shell `exec`s into the tmux client and the payload IS the pane
// command, so when the agent (or a shell tab's shell) exits, the session ends
// and the pty dies with it — the tab shows its exit banner instead of lying
// around as a live-looking shell. `agent` is the gate: renderer sends it only
// for tabs that should have a session; its absence protects the update
// installer, demo runs, and ad-hoc terminals. A caller-supplied session name
// (duplicate/restored tabs) is used only if it matches the strict pattern.
// The status line is turned off because its clock redraw counts as activity.
// tmux is also told to forward the pane title to this client: Codex uses that
// title to distinguish work from an animated Action Required prompt. Options
// target this exact TabDesk session, including when it already exists; never
// change the shared tmux server's global settings. The inner command must stay
// double-quote-safe: it is built from agent constants plus a SAFE_ID-gated
// model flag, and anything else is left unwrapped rather than quoted around.
const SAFE_ENV_KEY = /^[A-Z_][A-Z0-9_]*$/;
const SAFE_RUNTIME_PREFIX = /^[A-Za-z0-9_-]+$/;

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

let cachedTmuxPath = null;
let cachedTmuxModern = null;
function tmuxSupportsModernFlags() {
  const currentPath = process.env.PATH || '';
  if (cachedTmuxModern !== null && cachedTmuxPath === currentPath) return cachedTmuxModern;
  cachedTmuxPath = currentPath;
  try {
    const out = execFileSync('tmux', ['-V'], { encoding: 'utf8', timeout: 1500 });
    const match = /tmux\s+(?:next-)?(\d+)\.(\d+)/i.exec(out || '');
    const major = match ? Number(match[1]) : 0;
    const minor = match ? Number(match[2]) : 0;
    cachedTmuxModern = major > 3 || (major === 3 && minor >= 2);
  } catch (_) {
    cachedTmuxModern = false;
  }
  return cachedTmuxModern;
}

function normalizeRuntimeInput(raw) {
  if (raw === null || raw === 'shell') return null;
  if (typeof raw !== 'string' || !raw) return undefined;
  return raw === 'gemini' ? 'antigravity' : raw;
}

function resolveMainInternalTask(intent) {
  return resolveInternalTerminalTask(intent, {
    pathEnv: process.env.PATH || '',
    updateInstallCommand: () => updater.installCommand(),
    resolveRuntimeUpgrade: (runtimeId) => runtimes.resolveUpgradeTerminalCommand(runtimeId),
  });
}

function resolveTerminalLaunch(intent = {}) {
  const pathEnv = process.env.PATH || '';
  const internalLaunch = resolveMainInternalTask(intent);
  if (internalLaunch) return internalLaunch;
  if (!intent.cwd) {
    return {
      ok: true,
      isAdHoc: true,
      runtimeId: null,
      command: null,
      env: { PATH: pathEnv },
      session: null,
      sessionPrefix: null,
    };
  }
  if (DEMO_START_CMD) {
    return {
      ok: true,
      isDemo: true,
      runtimeId: null,
      command: DEMO_START_CMD,
      env: { PATH: pathEnv },
      session: null,
      sessionPrefix: null,
    };
  }
  const rawRuntime = intent.runtimeId !== undefined ? intent.runtimeId : intent.agent;
  const normalizedRuntime = normalizeRuntimeInput(rawRuntime);
  const launchIntent = {
    cwd: intent.cwd,
    projectPath: intent.projectPath || intent.cwd,
    session: intent.session || null,
    resume: intent.resume || null,
    options: intent.options || null,
  };
  if (normalizedRuntime !== undefined) launchIntent.runtimeId = normalizedRuntime;
  return runtimes.resolveLaunch(launchIntent);
}

function wrapLaunch(launch, cwd) {
  if (!launch || !launch.ok) return { cmd: null, env: {}, session: null };
  const launchEnv = { ...(launch.env || {}) };
  const plain = { cmd: launch.command || null, env: launchEnv, session: null };
  if (launch.isInternal || launch.isAdHoc || launch.isDemo || !cwd) return plain;
  if (!runtimes.onPath('tmux')) return plain;
  const prefix = launch.sessionPrefix || 'shell';
  const name =
    typeof launch.session === 'string' && /^td-[A-Za-z0-9_-]+$/.test(launch.session)
      ? launch.session
      : `td-${prefix}-${slugFor(cwd)}`;
  if (!/^td-[A-Za-z0-9_-]+$/.test(name)) return plain;
  const shellBin = process.env.SHELL || '/bin/bash';
  const target = `=${name}`;
  const options = ['status off', 'set-titles on', "set-titles-string '#{pane_title}'"];
  const configure = options.map((option) => `tmux set-option -t ${target} ${option}`).join('; ');
  const configureCurrent = options.map((option) => `tmux set-option ${option}`).join('; ');
  const modern = tmuxSupportsModernFlags();
  const clientFlags = modern ? '-T hyperlinks ' : '';
  const safeEnvPairs = [];
  for (const [k, v] of Object.entries(launchEnv)) {
    if (!SAFE_ENV_KEY.test(k)) continue;
    const str = String(v);
    if (/[\r\n\0]/.test(str)) continue;
    safeEnvPairs.push(`${k}=${str}`);
  }
  const envFlags =
    modern && safeEnvPairs.length
      ? ' ' + safeEnvPairs.map((pair) => `-e ${shellQuote(pair)}`).join(' ')
      : '';
  const envPrefix =
    !modern && safeEnvPairs.length ? `env ${safeEnvPairs.map(shellQuote).join(' ')} ` : '';
  const inner = launch.command
    ? `${envPrefix}${launch.command}`
    : `exec ${envPrefix}${shellQuote(shellBin)} -i`;
  const paneCommand = shellQuote(`${configureCurrent}; ${inner}`);
  return {
    cmd:
      `if tmux has-session -t ${target} 2>/dev/null; then ${configure}; fi; ` +
      `exec tmux ${clientFlags}new-session -A -s ${name}${envFlags} ${paneCommand}`,
    env: launchEnv,
    session: name,
  };
}

// Which tmux session each terminal id attached, so the × can take the session
// with it. App quit and crashes never consult this — those sessions live on.
const tmuxSessions = new Map();

// The last activity map sent to the renderer, serialised. Most polls find
// nothing changed, and the renderer only ever acts on differences, so an
// identical map is not worth an IPC message. Cleared when the page navigates:
// a freshly loaded renderer holds no baseline and needs the next poll in full.
let lastActivity = '';

// The tab registry: what should come back next time TabDesk starts. A session
// that ends while the app runs (agent quit, × on the tab) drops out; app quit
// leaves every record standing, which is the whole point of persisting them.
// Records are keyed by session name — the one identifier that is unique per
// tab, unlike cwd.
function openTabs() {
  return sessionRegistry.records();
}

const SCROLLBACK_MAX = 4 * 1024 * 1024;

function runtimeIdForSessionName(sessionName) {
  if (typeof sessionName !== 'string' || !sessionName) return null;
  const rec = openTabs().find((r) => r && r.session === sessionName);
  if (rec) {
    if (rec.runtimeId !== undefined) return rec.runtimeId;
    const normalized = normalizeRuntimeInput(rec.agent);
    if (normalized !== undefined) return normalized;
  }
  const match = /^td-([a-z0-9]+)-/.exec(sessionName);
  if (!match) return null;
  return normalizeRuntimeInput(match[1]) ?? null;
}

function runtimeIdForScrollback({ id, runtimeId, agent }) {
  const explicit = runtimeId !== undefined ? runtimeId : agent;
  if (explicit !== undefined) {
    return normalizeRuntimeInput(explicit) ?? null;
  }
  const session = tmuxSessions.get(id);
  return runtimeIdForSessionName(session);
}

async function lookupRestoredTitles(restored) {
  const byRuntime = new Map();
  for (const record of restored) {
    if (!record || !record.agentSession) continue;
    const rt =
      record.runtimeId !== undefined ? record.runtimeId : runtimeIdForSessionName(record.session);
    if (!rt) continue;
    if (!byRuntime.has(rt)) byRuntime.set(rt, []);
    byRuntime.get(rt).push(record.agentSession);
  }
  const combined = new Map();
  await Promise.all(
    [...byRuntime.entries()].map(async ([runtimeId, sessionIds]) => {
      const map = await runtimes.lookupSessionTitles({ runtimeId, sessionIds });
      for (const [sid, title] of map) combined.set(`${runtimeId}|${sid}`, title);
    }),
  );
  return combined;
}

function projectBadgeModel(projectPath, snap) {
  if (!projectPath || !snap) return 'default';
  const byProj = snap.byProject || {};
  const hasExplicit = Object.prototype.hasOwnProperty.call(byProj, projectPath);
  const runtimeId = hasExplicit ? byProj[projectPath] : snap.fallbackRuntime;
  if (!runtimeId) return 'default';
  return (
    (snap.launchOptions && snap.launchOptions[`model|${runtimeId}|${projectPath}`]) || 'default'
  );
}

function notifyRuntimeSessionsChanged() {
  runtimes.onSessionsChanged().catch((err) => {
    log.warn('runtime session change check failed', { error: err });
  });
}

function registerRuntimeBridgeIpc() {
  ipcMain.handle('runtimes:boot-snapshot', () => runtimeBridge.bootSnapshot());
  ipcMain.handle('runtimes:state', (_event, args) => runtimeBridge.getState(args));
  ipcMain.handle('runtimes:select', (_event, args) => runtimeBridge.selectRuntime(args));
  ipcMain.handle('runtimes:set-default', (_event, runtimeId) =>
    runtimeBridge.setDefaultRuntime(runtimeId),
  );
  ipcMain.handle('runtimes:set-option', (_event, args) => runtimeBridge.setLaunchOption(args));
  ipcMain.handle('runtimes:sessions', (_event, args) => runtimeBridge.listSessions(args));
  ipcMain.handle('runtimes:reconcile-sessions', (_event, args) =>
    runtimeBridge.reconcileSessions(args),
  );
  ipcMain.handle('runtimes:quota', (_event, runtimeId) => runtimeBridge.getQuota(runtimeId));
  ipcMain.handle('runtimes:stats', () => runtimeBridge.getStats());
  ipcMain.handle('runtimes:updates-state', async () => {
    await runtimes.refreshActiveSessions();
    return runtimeBridge.getUpdateState();
  });
  ipcMain.handle('runtimes:updates-check', () => checkRuntimeUpdates({ trigger: 'manual' }));
  ipcMain.handle('runtimes:update', (_event, args) =>
    runtimeBridge.updateRuntime(args && typeof args.runtimeId === 'string' ? args.runtimeId : '', {
      confirmed: Boolean(args && args.confirmed),
    }),
  );
  ipcMain.handle('runtimes:update-all', (_event, args) =>
    runtimeBridge.updateAllRuntimes({ confirmed: Boolean(args && args.confirmed) }),
  );
  ipcMain.handle('runtimes:set-auto-update', (_event, on) => {
    const enabled = Boolean(on);
    const prev = settings.get('autoUpdateRuntimes') === true;
    const ok = settings.set('autoUpdateRuntimes', enabled);
    if (!ok) {
      settings.set('autoUpdateRuntimes', prev);
      return { ok: false, autoUpdateRuntimes: prev };
    }
    runtimes.setAutoUpdateEnabled(enabled);
    return { ok: true, autoUpdateRuntimes: enabled };
  });

  const offChanged = runtimeBridge.onChanged((event) => {
    broadcast('runtimes:changed', { ...(event || {}), snapshot: runtimeBridge.bootSnapshot() });
    if (event && event.type === 'updates' && !event.updates.checking) {
      broadcastUpdateSummary();
    }
  });
  app.on('will-quit', offChanged);
}

async function readSessionScrollback(args = {}) {
  const { id, cwd, agentSession } = args;
  const resolvedRuntimeId = runtimeIdForScrollback(args);
  if (cwd && agentSession && resolvedRuntimeId) {
    try {
      const text = await runtimes.readTranscript({
        runtimeId: resolvedRuntimeId,
        cwd,
        sessionId: agentSession,
      });
      if (text) return { ok: true, text, source: 'transcript' };
    } catch (_) {
      /* fall through to tmux */
    }
  }
  const session = tmuxSessions.get(id);
  if (!session || !/^td-[A-Za-z0-9_-]+$/.test(session)) {
    return { ok: false, reason: 'no-session' };
  }
  return new Promise((resolve) => {
    execFile(
      'tmux',
      ['capture-pane', '-p', '-J', '-S', '-', '-t', '=' + session + ':'],
      { maxBuffer: SCROLLBACK_MAX },
      (err, stdout) => {
        if (err) return resolve({ ok: false, reason: 'capture-failed' });
        resolve({ ok: true, text: String(stdout).replace(/\s+$/, ''), source: 'tmux' });
      },
    );
  });
}

function rememberTab(rec) {
  return sessionRegistry.remember(rec);
}

function forgetTab(session) {
  return sessionRegistry.forget(session);
}

function killTmuxSessionByName(session) {
  if (!session) return;
  forgetTab(session);
  // `=` pins an exact-name match; already-gone sessions are fine.
  try {
    execFile('tmux', ['kill-session', '-t', '=' + session], () => {});
  } catch (_) {}
}

// Session names currently spoken for: the registry plus whatever tmux itself
// is holding. Used to pick the next free suffix for a second tab on the same
// project — reserving in the registry is what keeps two fast clicks apart.
async function liveSessions(operation) {
  const stored = sessionRegistry.snapshot();
  if (!stored.known) return null;
  const taken = new Set(stored.records.map((record) => record.session));
  for (const session of tmuxSessions.values()) taken.add(session);
  if (!runtimes.onPath('tmux')) return taken;
  const listing = await listTmuxSessions(operation);
  if (!listing.known) return null;
  for (const { session } of listing.rows) taken.add(session);
  return taken;
}

// Live CPU% via idle/total deltas between calls.
let prevCpu = os.cpus();
function cpuPercent() {
  const now = os.cpus();
  let idleD = 0,
    totalD = 0;
  for (let i = 0; i < now.length; i++) {
    const a = prevCpu[i].times,
      b = now[i].times;
    idleD += b.idle - a.idle;
    totalD += b.user + b.nice + b.sys + b.idle + b.irq - (a.user + a.nice + a.sys + a.idle + a.irq);
  }
  prevCpu = now;
  return totalD > 0 ? Math.round(100 * (1 - idleD / totalD)) : 0;
}

// Track one pty per terminal id.
const terminals = new Map();

// A create crosses trust and ownership awaits before its terminal exists. The
// renderer may close that tab, navigate, or reuse its id in the meantime, so
// each backend/sender owns only its newest generation for an id.
const pendingStarts = { term: new WeakMap(), embed: new WeakMap() };
const startSessionOwnerships = { term: new WeakMap(), embed: new WeakMap() };
let pendingStartGeneration = 0;

function validTabSession(session) {
  return typeof session === 'string' && /^td-[A-Za-z0-9_-]+$/.test(session) ? session : null;
}

function senderOwnerships(backend, sender, create = false) {
  let byId = startSessionOwnerships[backend].get(sender);
  if (!byId && create) {
    byId = new Map();
    startSessionOwnerships[backend].set(sender, byId);
  }
  return byId || null;
}

function releaseSessionOwnership(ownership, { killTmux = false } = {}) {
  if (!ownership?.session || ownership.released) return;
  ownership.released = true;
  if (killTmux && ownership.tmuxSession) killTmuxSessionByName(ownership.session);
  else if (ownership.durable) forgetTab(ownership.session);
}

function acquireSessionOwnership(backend, sender, id, session, tmuxSession) {
  const byId = senderOwnerships(backend, sender, Boolean(session));
  if (!byId) return null;
  let ownership = byId.get(id) || null;
  if (ownership && ownership.session !== session) {
    byId.delete(id);
    releaseSessionOwnership(ownership, { killTmux: true });
    ownership = null;
  }
  if (!session) {
    if (!byId.size) startSessionOwnerships[backend].delete(sender);
    return null;
  }
  if (!ownership) {
    ownership = {
      backend,
      sender,
      id,
      session,
      tmuxSession: tmuxSession || null,
      durable: openTabs().some((record) => record.session === session),
      released: false,
    };
    byId.set(id, ownership);
  } else {
    ownership.tmuxSession = tmuxSession || null;
  }
  return ownership;
}

function takeSessionOwnership(backend, sender, id) {
  const byId = senderOwnerships(backend, sender);
  if (!byId) return null;
  const ownership = byId.get(id) || null;
  byId.delete(id);
  if (!byId.size) startSessionOwnerships[backend].delete(sender);
  return ownership;
}

function takeSessionOwnershipByName(sender, session) {
  for (const backend of ['term', 'embed']) {
    const byId = senderOwnerships(backend, sender);
    if (!byId) continue;
    for (const [id, ownership] of byId) {
      if (ownership.session !== session) continue;
      byId.delete(id);
      if (!byId.size) startSessionOwnerships[backend].delete(sender);
      return ownership;
    }
  }
  return null;
}

function clearSessionOwnerships(sender) {
  startSessionOwnerships.term.delete(sender);
  startSessionOwnerships.embed.delete(sender);
}

function beginPendingStart(backend, sender, id, session, tmuxSession) {
  let byId = pendingStarts[backend].get(sender);
  if (!byId) {
    byId = new Map();
    pendingStarts[backend].set(sender, byId);
  }
  const previous = byId.get(id);
  const token = {
    backend,
    sender,
    id,
    ownership: acquireSessionOwnership(backend, sender, id, session, tmuxSession),
    generation: ++pendingStartGeneration,
    predecessorStart: null,
    resourceStart: null,
  };
  byId.set(id, token);
  if (previous) {
    if (backend === 'embed') {
      token.predecessorStart = previous.resourceStart || previous.predecessorStart;
      try {
        termEmbed.kill(id);
      } catch (_) {
        /* absent or already gone */
      }
    }
  }
  return token;
}

function pendingStartCurrent(token) {
  try {
    if (token.sender.isDestroyed()) return false;
  } catch (_) {
    return false;
  }
  return pendingStarts[token.backend].get(token.sender)?.get(token.id) === token;
}

function finishPendingStart(token) {
  const starts = pendingStarts[token.backend];
  const byId = starts.get(token.sender);
  if (byId?.get(token.id) !== token) return false;
  byId.delete(token.id);
  if (!byId.size) starts.delete(token.sender);
  return true;
}

function cancelPendingStart(backend, sender, id) {
  const starts = pendingStarts[backend];
  const byId = starts.get(sender);
  if (!byId) return null;
  const token = byId.get(id) || null;
  byId.delete(id);
  if (!byId.size) starts.delete(sender);
  return token;
}

function cancelPendingStarts(sender) {
  pendingStarts.term.delete(sender);
  pendingStarts.embed.delete(sender);
}

function failPendingStart(token) {
  const ownership = token?.ownership;
  if (!ownership) return null;
  if (!ownership.durable) {
    const current = senderOwnerships(token.backend, token.sender)?.get(token.id);
    if (current === ownership) takeSessionOwnership(token.backend, token.sender, token.id);
    return null;
  }
  return ownership.session;
}

function markPendingSessionDurable(token) {
  if (token?.ownership) token.ownership.durable = true;
}

function sendTerminalDeclined(sender, id, session) {
  try {
    if (sender.isDestroyed()) return;
    sender.send('term:declined', session ? { id, session } : { id });
  } catch (_) {
    /* renderer is already gone */
  }
}

function closeTerminalOwnership(backend, sender, id) {
  const ownership = takeSessionOwnership(backend, sender, id);
  const runtimeSession = tmuxSessions.get(id) || null;
  tmuxSessions.delete(id);
  if (ownership) {
    releaseSessionOwnership(ownership, { killTmux: true });
    if (runtimeSession && runtimeSession !== ownership.tmuxSession) {
      killTmuxSessionByName(runtimeSession);
    }
  } else {
    killTmuxSessionByName(runtimeSession);
  }
}

// Currently resolved theme + language, shared with the renderer over IPC.
let activeTheme = null;
let activeI18n = null;

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    // Launch windowed, NOT fullscreen (per requirement).
    fullscreen: false,
    backgroundColor: (activeTheme && activeTheme.tokens.bg) || '#1e1e2e',
    title: 'TabDesk',
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true, // for the interactive project preview
    },
  });
  // `before-quit` can still be cancelled by the renderer's dirty-file
  // beforeunload guard. `closed` cannot, so only that phase may switch terminal
  // exits from natural cleanup to shutdown preservation.
  shutdownLifecycle.observeMainWindow(win);
  windowLeaveGuard.observe(win);

  // webviewTag is on for the preview dock, and a <webview> brings its own
  // webPreferences with it. That makes "can attach a webview" the same thing as
  // "can choose whether node is available", so the choice is made here instead
  // of trusting whatever asked for the attach. The only preload that may ride
  // along is the inspector we ship; anything else is dropped rather than
  // refused, so a legitimate attach still succeeds without one.
  const PREVIEW_PRELOAD = path.join(__dirname, 'preview-preload.js');
  // Compared as a resolved path, not as the string that arrived: Electron has
  // handed this over as both `preloadURL` and `preload`, and as both a file://
  // URL and a plain path, depending on version. An exact string match would
  // silently drop our own inspector on the version that spells it differently,
  // turning a hardening into a broken feature.
  const isOurPreload = (v) => {
    const s = String(v || '');
    if (!s) return false;
    try {
      return path.resolve(s.startsWith('file://') ? new URL(s).pathname : s) === PREVIEW_PRELOAD;
    } catch (_) {
      return false;
    }
  };
  win.webContents.on('will-attach-webview', (event, webPreferences) => {
    webPreferences.nodeIntegration = false;
    webPreferences.nodeIntegrationInSubFrames = false;
    webPreferences.contextIsolation = true;
    const asked = webPreferences.preloadURL || webPreferences.preload;
    if (asked && !isOurPreload(asked)) {
      delete webPreferences.preloadURL;
      delete webPreferences.preload;
    }
  });

  // Hide the default menu bar for a cleaner look; F11 still toggles fullscreen below.
  win.setMenuBarVisibility(false);

  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  // F11 toggles fullscreen.
  //
  // Ctrl/Cmd+R and F5 are swallowed. The default menu is hidden, not gone, so
  // its Reload accelerator is still live — and a reload is not a refresh in this
  // app: the page comes back empty, every tab is gone, and the terminals behind
  // them are orphaned (see did-start-navigation below). preventDefault() here also
  // cancels the menu shortcut, which is what makes it catchable at all.
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F11') {
      win.setFullScreen(!win.isFullScreen());
      event.preventDefault();
      return;
    }
    const key = String(input.key).toLowerCase();
    if (key === 'f5' || ((input.control || input.meta) && key === 'r')) event.preventDefault();
  });

  // A reload can still arrive by a route the keys don't cover (devtools, a
  // renderer crash), and it leaves main holding every embed the old page made:
  // those xterms stay mapped over the new page, which knows nothing about them
  // and will never place or hide them again. Worse, tab ids restart at t1, so
  // the new page's first tabs collide with the survivors — create() sees the id
  // already registered, spawns nothing, and the tab drives the previous page's
  // terminal, showing another project's session. Nothing can hand those windows
  // back to a page that has forgotten them, so they go with it.
  //
  // The signal has to be a MAIN-FRAME navigation. `did-start-loading` is the tab
  // spinner, and Chromium counts the preview <webview>'s load as this window's
  // loading too — hooking it killed every terminal the moment Preview was
  // pressed, sessions and all, while the page went on believing its tabs were
  // live, so selecting one showed a blank panel with nothing left to recreate.
  // The guest's navigation arrives here with isMainFrame false; only the page
  // itself being replaced is true.
  // The same goes for the in-app ptys (the embed-off path this fork runs):
  // they survive a reload in `terminals`, and the new page's first tab collides
  // with them exactly as described above. Killing a pty only kills the tmux
  // client — the session lives on and the new page re-adopts it via restore —
  // but onExit would then strike the registry record. Clearing tmuxSessions
  // FIRST makes that forgetTab a no-op (it looks the session up by id), so the
  // records survive the reload the same way they survive a quit.
  win.webContents.on('did-start-navigation', (details) => {
    if (!details.isMainFrame || details.isSameDocument) return;
    cancelPendingStarts(win.webContents);
    clearSessionOwnerships(win.webContents);
    projectFiles.unwatch(win.webContents.id);
    termEmbed.killAll();
    tmuxSessions.clear();
    lastActivity = '';
    for (const term of terminals.values()) {
      try {
        term.kill();
      } catch (_) {
        /* already gone */
      }
    }
    terminals.clear();
  });
  const contents = win.webContents;
  const contentsId = contents.id;
  contents.once('destroyed', () => {
    cancelPendingStarts(contents);
    clearSessionOwnerships(contents);
    projectFiles.unwatch(contentsId);
  });

  return win;
}

// ---- "New tab" project picker ---------------------------------------------
//
// A real top-level window, not an in-page overlay: the embedded terminals are
// native X windows stacked above the page, so any DOM modal would be covered by
// whichever terminal happens to be open behind it.
//
// The window resolves exactly once — with the choice, or with null if it is
// closed — and the pending resolver is keyed by its webContents so two pickers
// can never hand each other's answer back.
const pickerPending = new Map();

function openProjectPicker(parent) {
  return new Promise((resolve) => {
    const win = new BrowserWindow({
      parent,
      modal: true,
      width: 620,
      height: 700,
      minWidth: 460,
      minHeight: 420,
      show: false,
      resizable: true,
      minimizable: false,
      maximizable: false,
      backgroundColor: (activeTheme && activeTheme.tokens.bg) || '#1e1e2e',
      title: 'TabDesk',
      icon: path.join(__dirname, 'build', 'icon.png'),
      webPreferences: {
        preload: path.join(__dirname, 'picker-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    win.setMenuBarVisibility(false);
    win.loadFile(path.join(__dirname, 'renderer', 'new-project.html'));
    win.once('ready-to-show', () => win.show());

    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      pickerPending.delete(win.webContents.id);
      resolve(value);
    };
    pickerPending.set(win.webContents.id, (value) => {
      finish(value);
      if (!win.isDestroyed()) win.close();
    });
    // Closing the window with no choice made counts as a cancel.
    win.on('closed', () => finish(null));
  });
}

// A project name becomes a directory under the projects folder, so it may not
// carry a path of its own — the created directory has to stay inside it.
function createProject(rawName) {
  const base = rootDir();
  if (!base) return { ok: false, error: 'invalid' };
  const name = String(rawName || '').trim();
  if (!name) return { ok: false, error: 'empty' };
  if (name === '.' || name === '..' || /[/\\\0]/.test(name)) return { ok: false, error: 'invalid' };

  const full = path.join(base, name);
  if (path.dirname(path.resolve(full)) !== path.resolve(base)) {
    return { ok: false, error: 'invalid' };
  }
  if (fs.existsSync(full)) return { ok: false, error: 'exists' };
  try {
    fs.mkdirSync(full, { recursive: true });
    return { ok: true, name, path: full };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
}

// ---- Projects the user closed ---------------------------------------------
//
// The rail is built from the project directories on disk, so closing a tab with
// the × only emptied it until the next start — the directory was still there and
// the tab came back. The choice is remembered here instead, as a list of paths
// the rail skips. It is not a hide-forever: the picker still lists them, and
// opening one is what clears the mark, so nothing needs a separate "unhide".
function closedProjects() {
  const list = settings.get('closedProjects');
  return Array.isArray(list) ? list.filter((p) => typeof p === 'string') : [];
}

function setProjectClosed(dir, closed) {
  if (typeof dir !== 'string' || !dir) return;
  const set = new Set(closedProjects());
  // Only what the rail rebuilds is worth remembering: a folder opened from
  // elsewhere ("Other folder…") is never listed at start, so closing its tab
  // has nothing to suppress and would just leave a dead entry behind.
  if (closed) {
    const base = rootDir();
    if (!base || path.dirname(path.resolve(dir)) !== path.resolve(base)) return;
    set.add(dir);
  } else {
    set.delete(dir);
  }
  settings.set('closedProjects', [...set]);
}

function markProjectUsed(dir) {
  if (typeof dir !== 'string' || !dir) return;
  const next = recentProjects.mark(settings.get('recentProjects'), dir, Date.now());
  settings.set('recentProjects', next);
}

// ---- Export / import of the portable "light layer" ------------------------
//
// Its own top-level window, for the same reason the picker is one: the
// embedded terminals are native X windows stacked above the page, so an
// in-page modal would sit behind whichever one is open.
//
// The bundle being imported never crosses to the renderer — main holds it
// while the window shows the diff, and drops it when the window closes. The
// renderer only ever sees an inventory and a plan.
let portableWin = null;
const pendingBundles = new Map();

function openPortableWindow(parent) {
  if (portableWin && !portableWin.isDestroyed()) {
    portableWin.focus();
    return portableWin;
  }

  const win = new BrowserWindow({
    parent,
    modal: true,
    width: 760,
    height: 700,
    minWidth: 560,
    minHeight: 460,
    show: false,
    minimizable: false,
    maximizable: false,
    backgroundColor: (activeTheme && activeTheme.tokens.bg) || '#1e1e2e',
    title: 'TabDesk',
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'portable-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'renderer', 'portable.html'));
  win.once('ready-to-show', () => win.show());
  // Read the id now: webContents is gone by the time 'closed' fires.
  const contentsId = win.webContents.id;
  win.on('closed', () => {
    pendingBundles.delete(contentsId);
    if (portableWin === win) portableWin = null;
  });

  portableWin = win;
  return win;
}

// ---- Settings --------------------------------------------------------------
//
// Theme and language have had handlers in main and methods on the preload since
// the beginning, but nothing in the renderer ever called them — they could only
// follow the desktop. This window is where they finally get a surface, and
// where the sync configuration lands in the next phase.
//
// Not modal, unlike the picker: it should be possible to leave settings open and
// watch a theme land on the tabs behind it.
let settingsWin = null;

function openSettingsWindow(parent) {
  if (settingsWin && !settingsWin.isDestroyed()) {
    settingsWin.focus();
    return settingsWin;
  }

  const win = new BrowserWindow({
    parent,
    modal: false,
    width: 620,
    height: 560,
    minWidth: 520,
    minHeight: 420,
    show: false,
    minimizable: false,
    maximizable: false,
    backgroundColor: (activeTheme && activeTheme.tokens.bg) || '#1e1e2e',
    title: 'TabDesk',
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'settings-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'renderer', 'settings.html'));
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => {
    if (settingsWin === win) settingsWin = null;
  });

  settingsWin = win;
  return win;
}

// ---- Updates ---------------------------------------------------------------
//
// A background check asks the fork's repository for new release tags and tells
// the renderer, which raises a chip in the system bar. The git work lives in
// updater.js; this is the window and the plumbing around it.
let updateWin = null;
let updateState = null; // last check result, or null before the first one
let updateBusy = false; // an install is in flight

function openUpdateWindow(parent) {
  if (updateWin && !updateWin.isDestroyed()) {
    updateWin.focus();
    return updateWin;
  }

  const win = new BrowserWindow({
    parent,
    modal: false, // unlike the picker: an update can download while you work
    width: 620,
    // Holds TabDesk's update flow on top and installed Agent Runtimes below.
    height: 580,
    minWidth: 500,
    minHeight: 420,
    show: false,
    minimizable: false,
    maximizable: false,
    backgroundColor: (activeTheme && activeTheme.tokens.bg) || '#1e1e2e',
    title: 'TabDesk',
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'update-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'renderer', 'update.html'));
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => {
    if (updateWin === win) updateWin = null;
  });

  updateWin = win;
  return win;
}

function broadcastUpdateSummary() {
  const summary = buildUpdateSummary(updateState, runtimeBridge.getUpdateState());
  broadcast('update:available', summary);
  return summary;
}

// Check TabDesk's release tags, remember the result, and broadcast the
// combined TabDesk + Agent Runtime summary to all open windows.
async function checkForUpdate(_win, options) {
  try {
    updateState = await updater.check(options);
  } catch (err) {
    log.warn('update check failed', { error: err });
    return { ok: false, error: String(err.message || err) };
  }
  broadcastUpdateSummary();
  return { ok: true, state: updateState };
}

async function checkRuntimeUpdates(opts = {}) {
  try {
    return await runtimeBridge.checkUpdates(opts);
  } catch (err) {
    log.warn('runtime update check failed', { error: err });
    return runtimeBridge.getUpdateState();
  }
}

// ---- Theme + language plumbing --------------------------------------------

// Re-resolve the active theme and push it to the renderer. Called on startup,
// when the user picks a theme, and whenever the desktop's theme changes.
// Every window, not just the one that asked. The picker, the sync window and the
// update window all subscribe to these in their preloads, but only the main
// window was ever sent them, so they sat in whatever colours they opened in. It
// shows worst in settings: you pick a theme *in that window* and everything
// except the window you are looking at repaints.
function broadcast(channel, payload) {
  for (const w of BrowserWindow.getAllWindows()) {
    if (w.isDestroyed()) continue;
    w.webContents.send(channel, payload);
  }
}

async function applyTheme(win) {
  activeTheme = await theme.resolve(settings.get('theme'), settings.get('glow') !== false);
  termEmbed.setTheme(activeTheme.terminal);
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.setBackgroundColor(activeTheme.tokens.bg);
  }
  broadcast('theme:changed', activeTheme);
  return activeTheme;
}

function applyLanguage(win) {
  activeI18n = i18n.resolve(settings.get('language'));
  broadcast('i18n:changed', activeI18n);
  return activeI18n;
}

// Watch the desktop for theme changes. nativeTheme covers the light/dark
// preference; gsettings monitor catches a full GTK theme swap (new colours
// without a light/dark flip), which nativeTheme never reports.
// The monitors are plain children: they outlive us when the process dies to a
// signal (guard restart, SIGKILL), since will-quit never runs then. Each child
// is tagged with TABDESK_MONITOR=1 so a later start can find and reap the
// orphans — matched by comm + ppid 1 + the tag, never by name alone.
function reapOrphanMonitors() {
  let pids = [];
  try {
    pids = fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d));
  } catch (_) {
    return;
  }
  for (const pid of pids) {
    try {
      if (fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim() !== 'gsettings') continue;
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      if (Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]) !== 1) continue;
      if (!fs.readFileSync(`/proc/${pid}/environ`, 'utf8').includes('TABDESK_MONITOR=1')) continue;
      process.kill(Number(pid), 'SIGTERM');
    } catch (_) {
      /* raced away or unreadable — leave it */
    }
  }
}

function watchDesktopTheme(win) {
  const refresh = () => {
    theme.invalidate();
    if (settings.get('theme') === 'system') applyTheme(win);
  };
  nativeTheme.on('updated', refresh);

  reapOrphanMonitors();
  const schemas = ['org.cinnamon.desktop.interface', 'org.gnome.desktop.interface'];
  const monitors = schemas.map((schema) => {
    try {
      const p = spawn('gsettings', ['monitor', schema], {
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, TABDESK_MONITOR: '1' },
      });
      p.stdout.on('data', (buf) => {
        if (/gtk-theme|color-scheme|accent-color/.test(String(buf))) refresh();
      });
      p.on('error', () => {
        /* gsettings missing; nativeTheme still works */
      });
      return p;
    } catch (_) {
      return null;
    }
  });
  app.on('will-quit', () => monitors.forEach((p) => p && p.kill()));
}

// ---- Screenshots -----------------------------------------------------------
//
// Capture path for embedded native terminals.
//
// capturePage() renders the window's OWN Chromium surface, and an embedded
// terminal is a separate X11 window stacked above that surface (see
// term-embed.js) — it is simply not in that picture, so a capturePage() shot of
// a native pane comes back as the empty panel underneath. desktopCapturer sees
// what the compositor sees, terminals included.
//
// The source has to be the SCREEN, not our own window. desktopCapturer will
// hand out a window source too, and from another process that one does contain
// the terminals — but asked for the window it lives in, Chromium answers with
// its own compositor surface, which has the same blind spot capturePage() has.
// The screen is a genuine X11 grab, so the terminals are in it.
//
// The cost of going through the screen is that it captures what is actually on
// display: anything covering the panel is captured instead of the panel. The
// app is normally on top when this runs (the user just clicked a button in it),
// and moveTop() makes that hold in the cases where it isn't.
//
// `rect` is in CSS pixels relative to the window's content area — the units
// getBoundingClientRect() hands the renderer.
async function captureEmbedRegion(win, rect) {
  win.moveTop();
  await new Promise((resolve) => setTimeout(resolve, 150)); // let it repaint

  const content = win.getContentBounds(); // screen coords, DIP
  const display = screen.getDisplayMatching(content);
  const scale = display.scaleFactor || 1;
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: {
      width: Math.round(display.size.width * scale),
      height: Math.round(display.size.height * scale),
    },
  });
  const shot = (
    sources.find((s) => String(s.display_id) === String(display.id)) ||
    sources[0] ||
    {}
  ).thumbnail;
  if (!shot || shot.isEmpty()) return null;
  return cropRegion(
    shot,
    {
      ...rect,
      x: content.x + rect.x - display.bounds.x,
      y: content.y + rect.y - display.bounds.y,
    },
    display.size.width,
    display.size.height,
  );
}

// Cut `rect` — DIP, relative to a `w`x`h` DIP area — out of a capture of that
// area. Ask for a size, get a size: the capture backend may hand back something
// other than the thumbnailSize we requested, so the DIP -> captured pixel
// factor comes from the image we actually got, not from the display's scale.
function cropRegion(image, rect, w, h) {
  const size = image.getSize();
  const kx = size.width / w;
  const ky = size.height / h;
  const clamp = (v, max) => Math.max(0, Math.min(Math.round(v), max));
  const x = clamp(rect.x * kx, size.width - 1);
  const y = clamp(rect.y * ky, size.height - 1);
  return image.crop({
    x,
    y,
    width: Math.max(1, clamp(rect.width * kx, size.width - x)),
    height: Math.max(1, clamp(rect.height * ky, size.height - y)),
  });
}

// One TabDesk per machine: a second instance would -A-attach the same tmux
// sessions (two windows typing into one agent) and fight over the openTabs
// registry. The second launch just brings the first window forward.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => tray.showWindow());
}

// A TERM (guard restart, system shutdown, plain kill) should be a clean quit:
// without this the process dies without will-quit, leaking the gsettings
// monitors and skipping every other will-quit cleanup.
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => app.quit());

function registerPortableAndSyncIpc(win) {
  // ---- Portable state: export / import ----
  // Parented to whoever asked, not always the main window: it opens from
  // Settings now, and a modal owned by a window behind Settings would sit
  // behind it too, blocking a window the user cannot see is blocked.
  ipcMain.handle('portable:open', (event) => {
    openPortableWindow(BrowserWindow.fromWebContents(event.sender) || win);
    return true;
  });
  ipcMain.on('portable:close', (event) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    if (owner && !owner.isDestroyed()) owner.close();
  });

  ipcMain.handle('portable:scan', () => {
    try {
      return { ok: true, scan: runtimes.portable.scan() };
    } catch (err) {
      return { ok: false, error: String(err.message || err) };
    }
  });

  ipcMain.handle('portable:export', async (event, slugs) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    const res = await dialog.showSaveDialog(owner, {
      defaultPath: path.join(
        app.getPath('documents') || os.homedir(),
        runtimes.portable.suggestedName(),
      ),
      filters: [{ name: 'TabDesk bundle', extensions: ['tabdesk'] }],
    });
    if (res.canceled || !res.filePath) return { ok: false, canceled: true };
    try {
      const bundle = runtimes.portable.buildBundle({ slugs: Array.isArray(slugs) ? slugs : null });
      const written = runtimes.portable.writeBundle(res.filePath, bundle);
      const stats = runtimes.portable.countBundleStats(bundle);
      return {
        ok: true,
        path: written.path,
        bytes: written.bytes,
        projects: stats.projects,
        memoryFiles: stats.memoryFiles,
        instructionFiles: stats.instructionFiles,
      };
    } catch (err) {
      return { ok: false, error: String(err.message || err) };
    }
  });

  // Parse a bundle and hand back its diff. The bundle itself stays here.
  ipcMain.handle('portable:open-bundle', async (event) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    const res = await dialog.showOpenDialog(owner, {
      properties: ['openFile'],
      filters: [
        { name: 'TabDesk bundle', extensions: ['tabdesk'] },
        { name: 'All files', extensions: ['*'] },
      ],
    });
    if (res.canceled || !res.filePaths.length) return { ok: false, canceled: true };
    try {
      const bundle = runtimes.portable.readBundle(res.filePaths[0]);
      pendingBundles.set(event.sender.id, bundle);
      return { ok: true, file: res.filePaths[0], plan: runtimes.portable.plan(bundle) };
    } catch (err) {
      pendingBundles.delete(event.sender.id);
      return { ok: false, error: String(err.message || err) };
    }
  });

  // ---- The same bundle, over the network ----
  //
  // These deliberately land in the same place a file-picked bundle does:
  // pendingBundles + portable.plan(). The review step and everything after it
  // is shared, so a bundle off a server can never take a shortcut past the
  // screen that shows what it would overwrite.
  const syncFail = (err) => ({
    ok: false,
    code: err.code || 'other',
    detail: String(err.message || err),
    missing: err.missing,
  });

  ipcMain.handle('sync:push-bundle', async (event, slugs) => {
    try {
      return await syncBundle.push(slugs);
    } catch (err) {
      return syncFail(err);
    }
  });

  ipcMain.handle('sync:peers', async () => {
    try {
      return await syncBundle.peers();
    } catch (err) {
      return syncFail(err);
    }
  });

  ipcMain.handle('sync:pull-bundle', async (event, deviceId) => {
    try {
      const bundle = await syncBundle.pull(deviceId);
      pendingBundles.set(event.sender.id, bundle);
      return { ok: true, plan: runtimes.portable.plan(bundle), source: 'remote' };
    } catch (err) {
      pendingBundles.delete(event.sender.id);
      return syncFail(err);
    }
  });

  // ---- Project files ----
  //
  // Push is the laptop's side; plan/pull is what the machine you come home to
  // does. Nothing deletes: a remote manifest missing a file is reported, never
  // acted on, because "bring me what is new" and "mirror this exactly" are
  // different requests and only one of them was made.
  ipcMain.handle('sync:files-list', async () => {
    try {
      return await syncFiles.list();
    } catch (err) {
      return syncFail(err);
    }
  });

  ipcMain.handle('sync:files-push', async (event, { slug, root }) => {
    try {
      return await syncFiles.push(slug, root, syncConfig.fileOptions());
    } catch (err) {
      return syncFail(err);
    }
  });

  ipcMain.handle('sync:files-plan', async (event, { slug, root }) => {
    try {
      return await syncFiles.plan(slug, root, syncConfig.fileOptions());
    } catch (err) {
      return syncFail(err);
    }
  });

  ipcMain.handle('sync:files-pull', async (event, { slug, root }) => {
    try {
      const res = await syncFiles.pull(slug, root, syncConfig.fileOptions());
      // Anything written means this directory now holds code from elsewhere.
      // Mark it before returning, so a Run that follows is gated even if the
      // renderer never gets the reply.
      if (res.written > 0) res.trust = syncTrust.markReceived(root);
      return res;
    } catch (err) {
      return syncFail(err);
    }
  });

  // ---- Watching ----
  syncWatch.setNotifier((payload) => {
    if (!win.isDestroyed()) win.webContents.send('sync:event', payload);
  });
  app.on('will-quit', () => syncWatch.stopAll());

  ipcMain.handle('sync:watch-start', (event, { slug, root }) => {
    syncWatch.start(slug, root, syncConfig.fileOptions());
    return { ok: true, watching: syncWatch.watching() };
  });
  ipcMain.handle('sync:watch-stop', (event, slug) => {
    syncWatch.stop(slug);
    return { ok: true, watching: syncWatch.watching() };
  });
  ipcMain.handle('sync:watching', () => ({ ok: true, watching: syncWatch.watching() }));

  // ---- Receiving, on its own ----
  //
  // A pulled project lands in the projects folder under its slug, which is
  // where the rail looks — so a project that appears on the server shows up
  // as a tab without anyone naming a path for it.
  const pullRoot = (slug) => path.join(rootDir(), slug);

  function startPulling() {
    if (!rootDir()) return { ok: false, watching: [] }; // nowhere to land yet
    const slugs = syncConfig.all().pullProjects || [];
    return syncPull.start(slugs, pullRoot, (payload) => {
      if (!win.isDestroyed()) win.webContents.send('sync:event', payload);
    });
  }

  ipcMain.handle('sync:pull-start', () => startPulling());
  ipcMain.handle('sync:pull-stop', () => syncPull.stop());
  ipcMain.handle('sync:pull-state', () => syncPull.state());
  ipcMain.handle('sync:pull-now', async () => {
    await syncPull.sweep();
    return syncPull.state();
  });
  app.on('will-quit', () => syncPull.stop());

  // Pick up where the last session left off: the setting persists, the loop
  // and the live channel do not.
  if ((syncConfig.all().pullProjects || []).length) startPulling();

  // ---- The group key ----
  //
  // create() returns the recovery string, which is the only moment it exists
  // in a form a person can keep. It is passed straight to the renderer to show
  // and is not stored anywhere else.
  ipcMain.handle('sync:key-state', () => ({
    has: syncKeys.has(),
    available: syncKeys.available(),
    fingerprint: syncKeys.has()
      ? (() => {
          try {
            return syncKeys.fingerprint();
          } catch (_) {
            return null;
          }
        })()
      : null,
  }));
  ipcMain.handle('sync:key-create', () => {
    try {
      return syncKeys.create();
    } catch (err) {
      return { ok: false, code: err.code || 'other' };
    }
  });
  ipcMain.handle('sync:key-recovery', () => {
    try {
      return { ok: true, recovery: syncKeys.recovery() };
    } catch (err) {
      return { ok: false, code: err.code || 'other' };
    }
  });
  ipcMain.handle('sync:key-adopt', (event, recoveryString) => {
    try {
      return syncKeys.adopt(syncKeys.fromRecovery(recoveryString));
    } catch (err) {
      return { ok: false, code: err.code || 'other' };
    }
  });

  // ---- Pairing ----
  //
  // The invite is a bearer secret with a short life. It is generated on
  // request and never stored: there is nothing to leak later because nothing
  // is kept.
  ipcMain.handle('sync:invite-create', (event, options) => {
    try {
      return syncInvite.create(options || {});
    } catch (err) {
      return { ok: false, code: err.code || 'other', missing: err.missing };
    }
  });
  ipcMain.handle('sync:invite-preview', (event, str) => {
    try {
      return syncInvite.preview(str);
    } catch (err) {
      return { ok: false, code: err.code || 'other', expiredAt: err.expiredAt };
    }
  });
  ipcMain.handle('sync:invite-accept', (event, str) => {
    try {
      return syncInvite.accept(str, app.getPath('userData'));
    } catch (err) {
      return { ok: false, code: err.code || 'other' };
    }
  });

  // ---- Remote format ----
  ipcMain.handle('sync:remote-state', async () => {
    try {
      return await syncFiles.remoteState();
    } catch (err) {
      return syncFail(err);
    }
  });
  ipcMain.handle('sync:migrate', async () => {
    // The caller does not name paths: main knows where projects live, and the
    // set to re-upload is exactly the set this machine is configured to push.
    const roots = (syncConfig.all().pushProjects || []).map((root) => ({
      root,
      slug: path.basename(root),
    }));
    try {
      return await syncFiles.migrate(roots);
    } catch (err) {
      return syncFail(err);
    }
  });
  ipcMain.handle('sync:drop-legacy', async () => {
    try {
      return await syncFiles.dropLegacy();
    } catch (err) {
      return syncFail(err);
    }
  });

  // ---- Trust ----
  ipcMain.handle('sync:trust-state', (event, projectPath) => syncTrust.stateOf(projectPath));
  ipcMain.handle('sync:trust-grant', (event, projectPath) => syncTrust.grant(projectPath));
  ipcMain.handle('sync:trust-revoke', (event, projectPath) => syncTrust.revoke(projectPath));

  // Whether the sync tab should offer itself at all.
  ipcMain.handle('sync:ready', () => {
    const missing = syncConfig.missingFields();
    const cfg = syncConfig.all();
    return {
      ok: missing.length === 0 && Boolean(cfg.hostKey),
      missing,
      pinned: Boolean(cfg.hostKey),
    };
  });

  // Re-diff the bundle that's already open — the plan goes stale the moment an
  // import writes anything.
  ipcMain.handle('portable:replan', (event) => {
    const bundle = pendingBundles.get(event.sender.id);
    if (!bundle) return { ok: false, error: 'no bundle open' };
    try {
      return { ok: true, plan: runtimes.portable.plan(bundle) };
    } catch (err) {
      return { ok: false, error: String(err.message || err) };
    }
  });

  ipcMain.handle('portable:apply', (event, options) => {
    const bundle = pendingBundles.get(event.sender.id);
    if (!bundle) return { ok: false, error: 'no bundle open' };
    let result;
    try {
      result = runtimes.portable.apply(bundle, options || {});
    } catch (err) {
      return { ok: false, error: String(err.message || err) };
    }
    if (!result.ok) return result;

    // An import can change theme, language, default runtime, and launch choices
    // out from under the main window — re-push rather than leave stale state.
    if (result.prefsChanged.includes('theme')) applyTheme(win);
    if (result.prefsChanged.includes('language')) applyLanguage(win);
    notifyPortableImported(win, result);
    return result;
  });

  // ---- Settings ----
  ipcMain.handle('settings:open', () => {
    openSettingsWindow(win);
    return true;
  });
  ipcMain.on('settings:close', (event) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    if (owner && !owner.isDestroyed()) owner.close();
  });

  // ---- Sync: the remote, and proving we can reach it ----
  //
  // Nothing here moves a file yet. It configures where the sync will point and
  // establishes that the server on the other end is the one we think it is.
  ipcMain.handle('sync:config', () => syncConfig.forRenderer());
  ipcMain.handle('sync:save', (event, patch) => {
    try {
      return { ok: true, config: syncConfig.save(patch || {}) };
    } catch (err) {
      // The only failure that reaches here is a missing desktop keyring, which
      // is worth naming: safeStorage would otherwise "work" while encrypting
      // with a key anyone can derive.
      return { ok: false, code: String(err.message || err) };
    }
  });

  // Read the host key without sending a credential. The renderer shows the
  // fingerprint; only an explicit sync:pin makes it trusted.
  ipcMain.handle('sync:probe', async (event, patch) => {
    const cfg = { ...syncConfig.forConnect(), ...(patch || {}) };
    if (!cfg.host) return { ok: false, code: 'host' };
    try {
      const key = await syncTransport.probe(cfg);
      const known = syncConfig.all().hostKey;
      return {
        ok: true,
        hostKey: key,
        // Distinguishing these three in main keeps the renderer from having to
        // reason about trust at all: it renders what it is told.
        state: !known ? 'new' : known.sha256 === key.sha256 ? 'known' : 'changed',
        known: known || null,
      };
    } catch (err) {
      return { ok: false, code: err.code || 'other', detail: String(err.message || err) };
    }
  });

  ipcMain.handle('sync:pin', (event, hostKey) => syncConfig.pinHostKey(hostKey));

  ipcMain.handle('sync:test', async () => {
    const missing = syncConfig.missingFields();
    if (missing.length) return { ok: false, code: 'incomplete', missing };
    try {
      return await syncTransport.test(syncConfig.forConnect());
    } catch (err) {
      return {
        ok: false,
        code: err.code || 'other',
        detail: String(err.message || err),
        expected: err.expected,
        got: err.got,
      };
    }
  });

  // The key file is chosen through main's dialog rather than typed: the
  // renderer never gets to name a path the main process will later read.
  ipcMain.handle('sync:pick-key', async (event) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    const res = await dialog.showOpenDialog(owner, {
      title: 'Private key',
      defaultPath: path.join(os.homedir(), '.ssh'),
      properties: ['openFile'],
    });
    if (res.canceled || !res.filePaths.length) return null;
    return res.filePaths[0];
  });
}

app.whenReady().then(async () => {
  // Resolve before the first window so it opens in the right colours.
  activeTheme = await theme.resolve(settings.get('theme'), settings.get('glow') !== false);
  activeI18n = i18n.resolve(settings.get('language'));
  termEmbed.setTheme(activeTheme.terminal);

  const win = createWindow();
  watchDesktopTheme(win);
  tray.init(win, activeI18n.strings, { onRestart: restartApp });

  // Sync boot payload: the renderer needs theme + strings before first paint,
  // otherwise the UI flashes untranslated in the wrong colours.
  ipcMain.on('app:boot', (event) => {
    event.returnValue = {
      theme: activeTheme,
      i18n: activeI18n,
      settings: settings.all(),
      // The resolved projects folder, not the raw setting: env override and
      // legacy adoption both land here. `configured` false is what sends the
      // renderer to the first-run screen instead of an empty rail.
      projectsRoot: { path: rootDir(), configured: projectsRoot.configured() },
      runtimes: runtimeBridge.bootSnapshot(),
      demoStartCmd: DEMO_START_CMD,
    };
  });

  registerRuntimeBridgeIpc();

  // ---- The projects folder itself ----
  //
  // The native dialog is the only source of a new root. Rebuilding is a full
  // page reload: every piece of rail state derives from projects:list +
  // tabs:restore, the running tmux sessions survive their ptys (see
  // did-start-navigation), and restore re-adopts them on the way back up.
  let rootChoicePending = false;

  ipcMain.handle('projects:choose-root', async (event) => {
    if (rootChoicePending) return { ok: false, error: 'root-change-in-progress' };
    rootChoicePending = true;
    try {
      const owner = BrowserWindow.fromWebContents(event.sender);
      const base = rootDir();
      const res = await dialog.showOpenDialog(owner, {
        properties: ['openDirectory', 'createDirectory'],
        defaultPath: base && fs.existsSync(base) ? base : os.homedir(),
      });
      if (res.canceled || !res.filePaths.length) {
        return { ok: false, canceled: true, error: 'canceled' };
      }
      let transaction;
      try {
        transaction = projectsRoot.prepareRoot(res.filePaths[0]);
      } catch (_) {
        return { ok: false, error: 'invalid-root' };
      }
      const finalize = createRootTransitionFinalizer({
        mainWindow: win,
        replaceAdmissions: () => projectFiles.replaceAdmissions('configured', []),
        getWindows: () => BrowserWindow.getAllWindows(),
      });
      return await rendererLeaveGate.run(win.webContents, {
        ownerWindow: win,
        commit: () => commitRootTransition(transaction),
        rollback: () => rollbackRootTransition(transaction),
        finalize,
      });
    } finally {
      rootChoicePending = false;
    }
  });

  // Copying a pairing string to the clipboard. Goes through main rather than
  // navigator.clipboard: these windows are file:// pages, where the async
  // clipboard API is not something to rely on.
  ipcMain.handle('clipboard:write', async (event, text) => {
    const str = String(text || '');
    if (!str) return false;
    try {
      await clipboard.writeText(str);
      return true;
    } catch (err) {
      console.error('clipboard write failed:', err);
      return false;
    }
  });

  // A terminal selection copies itself: to CLIPBOARD so Ctrl+Shift+V and any
  // other program see it, and on X11 to PRIMARY as well, because middle-click
  // paste is how a selection is expected to travel there.
  ipcMain.on('clipboard:copy-selection', (event, text) => {
    if (typeof text !== 'string' || !text) return;
    const writes = [clipboard.writeText(text)];
    if (process.platform === 'linux') writes.push(clipboard.selection.writeText(text));
    Promise.all(writes).catch((err) => console.error('selection copy failed:', err));
  });

  // Pasting into a terminal reads through main for the same file:// reason
  // clipboard:write writes through it.
  ipcMain.handle('clipboard:read', () => clipboard.readText());

  ipcMain.handle('theme:list', () => theme.list());
  ipcMain.handle('theme:set', async (event, id) => {
    settings.set('theme', id);
    return applyTheme(win);
  });
  ipcMain.handle('theme:glow', async (event, on) => {
    settings.set('glow', !!on);
    return applyTheme(win);
  });

  ipcMain.handle('i18n:list', () => i18n.list());
  ipcMain.handle('language:set', (event, code) => {
    settings.set('language', code);
    const next = applyLanguage(win);
    tray.setStrings(next.strings);
    return next;
  });

  // ---- Tray ----
  // The renderer owns the tab list; this is the mirror it pushes on every
  // add / close / rename / switch. The tray menu is rebuilt from it.
  ipcMain.on('tray:tabs', (event, payload) => tray.setTabs(payload));

  // Embedded native terminal windows (xterm) reparent into this window (X11).
  win.once('ready-to-show', () => termEmbed.init(win));
  termEmbed.init(win);
  termEmbed.setReadyNotifier((id) => {
    if (!win.isDestroyed()) win.webContents.send('embed:ready', { id });
  });
  // Drives the rail's busy/done dots for embedded terminals, the way pty data
  // does for the xterm.js backend.
  termEmbed.setActivityNotifier((id) => {
    if (!win.isDestroyed()) win.webContents.send('embed:activity', { id });
  });

  // ---- Embedded native terminal lifecycle ----
  // Opening a tab is not a passive act here: it starts the configured agent —
  // by default `claude --dangerously-skip-permissions` — with the project as its
  // working directory. For a directory that arrived over sync, that points an
  // auto-approving agent at somebody else's files. CLAUDE.md and .claude/ are
  // kept out of file sync for exactly this reason (sync/manifest.js), but the
  // rest of the tree is still material the agent will read and act on, so the
  // same question is asked here as before Run and Preview.
  ipcMain.on('embed:create', async (event, intent = {}) => {
    const { id, cwd, session, name } = intent;
    const incomingSession = validTabSession(session);
    const launch = resolveTerminalLaunch(intent);
    if (!launch || !launch.ok) {
      sendTerminalDeclined(event.sender, id, incomingSession);
      return;
    }
    const wrapped = wrapLaunch(launch, cwd);
    const storedRuntime = launch.runtimeId === null ? 'shell' : launch.runtimeId;
    const pending = beginPendingStart(
      'embed',
      event.sender,
      id,
      incomingSession || wrapped.session,
      wrapped.session,
    );
    if (pending.predecessorStart) {
      try {
        await pending.predecessorStart;
      } catch (_) {
        /* replacement owns cleanup */
      }
      if (!pendingStartCurrent(pending)) return;
    }
    if (cwd) {
      const allowed = await allowRun(BrowserWindow.fromWebContents(event.sender), cwd, 'terminal');
      if (!pendingStartCurrent(pending)) return;
      if (!allowed) {
        finishPendingStart(pending);
        sendTerminalDeclined(event.sender, id, failPendingStart(pending));
        return;
      }
    }
    if (pending.ownership?.session) {
      const owned = await sessionOwnership.rememberCurrent(
        {
          session: pending.ownership.session,
          cwd,
          agent: storedRuntime,
          runtimeId: launch.runtimeId,
          name,
        },
        () => pendingStartCurrent(pending),
      );
      if (!pendingStartCurrent(pending)) return;
      if (!owned) {
        finishPendingStart(pending);
        sendTerminalDeclined(event.sender, id, failPendingStart(pending));
        return;
      }
      markPendingSessionDurable(pending);
    }
    try {
      pending.resourceStart = Promise.resolve(
        termEmbed.create(id, {
          cwd,
          startCmd: wrapped.cmd,
          env: wrapped.env,
        }),
      );
      await pending.resourceStart;
    } catch (_) {
      if (!finishPendingStart(pending)) return;
      try {
        termEmbed.kill(id);
      } catch (_) {
        /* partial resource is best effort */
      }
      sendTerminalDeclined(event.sender, id, failPendingStart(pending));
      return;
    }
    if (!pendingStartCurrent(pending)) return;
    if (!finishPendingStart(pending)) return;
    if (wrapped.session) tmuxSessions.set(id, wrapped.session);
  });
  ipcMain.on('embed:place', (event, { id, rect }) => termEmbed.place(id, rect));
  ipcMain.on('embed:hide', (event, { id }) => termEmbed.hide(id));
  ipcMain.on('embed:focus', (event, { id }) => termEmbed.focus(id));
  // Dropped file paths, already quoted by the renderer. invoke rather than send:
  // the drop is silent when the terminal can't take it (focus went elsewhere,
  // window still starting), and the renderer says so rather than looking broken.
  ipcMain.handle('embed:insert', (event, { id, text }) => termEmbed.insert(id, String(text || '')));
  ipcMain.on('embed:kill', (event, { id }) => {
    cancelPendingStart('embed', event.sender, id);
    termEmbed.kill(id);
    closeTerminalOwnership('embed', event.sender, id);
    notifyRuntimeSessionsChanged();
  });

  // ---- Tab sessions ----
  // Reserve a session name for a second (third, …) tab on a project. Writing
  // the record here, not at terminal creation, is what stops two fast clicks
  // from both picking "-2": the reservation is the registry entry.
  //
  // Numbering is per agent, and the plain name is handed out when it is really
  // free: a first Codex tab next to a Claude one is not anybody's second tab.
  // `basePromised` is the renderer saying an unstarted tab will compute that
  // plain name for itself when it starts — only it knows its tabs, only we
  // know the name they resolve to.
  async function allocateSession({ cwd, runtimeId, agent, name, basePromised }) {
    if (typeof cwd !== 'string' || !cwd) return null;
    const rawRuntime = runtimeId !== undefined ? runtimeId : agent;
    if (rawRuntime === undefined) return null;
    const normalized = normalizeRuntimeInput(rawRuntime);
    if (normalized === undefined) return null;
    const prefix = normalized === null ? 'shell' : normalized;
    if (!SAFE_RUNTIME_PREFIX.test(prefix)) return null;
    const operation = { deadline: Date.now() + RESTORE_TIMEOUT_MS };
    const taken = await liveSessions(operation);
    if (!taken || Date.now() >= operation.deadline) return null;
    const base = `td-${prefix}-${slugFor(cwd)}`;
    const label = name || path.basename(cwd);
    if (!basePromised && !taken.has(base)) {
      const owned = await sessionOwnership.rememberCurrent(
        {
          session: base,
          cwd,
          agent: prefix,
          runtimeId: normalized,
          name: label,
        },
        undefined,
        operation,
      );
      if (!owned) return null;
      return { session: base, suffix: 0 };
    }
    let suffix = 2;
    while (taken.has(`${base}-${suffix}`)) suffix++;
    const session = `${base}-${suffix}`;
    const owned = await sessionOwnership.rememberCurrent(
      {
        session,
        cwd,
        agent: prefix,
        runtimeId: normalized,
        name: `${label} ·${suffix}`,
      },
      undefined,
      operation,
    );
    if (!owned) return null;
    return { session, suffix };
  }

  // …and one at a time. Reading the taken names means asking tmux, and two
  // clicks landing inside that round trip would both be told the same name was
  // free — two tabs typing into one agent, and the × on either taking the
  // session out from under the other. Queueing is what makes the reservation
  // a reservation.
  let allocations = Promise.resolve();
  ipcMain.handle('tabs:allocate', (event, args) => {
    const next = allocations.then(() => allocateSession(args || {}));
    allocations = next.then(
      () => {},
      () => {},
    );
    return next;
  });

  ipcMain.handle('tabs:reorder', (event, sessions) => {
    const next = tabOrder.reorderRecords(openTabs(), sessions);
    if (!next) return false;
    return sessionRegistry.replace(next);
  });

  // What the rail should carry beyond the plain project list: the tabs that
  // were open last time, plus any td- session tmux is still holding that no
  // record claims — a session started before the registry existed, or one
  // whose record was lost. Sorted so the unsuffixed session is offered first
  // and adopts the project's own rail tab, leaving -2 to become an extra.
  // tmux reports each session's path physically, but the rail knows a
  // symlinked project by its spelling under the projects folder — adopting the
  // physical spelling would grow a second rail row for the same project.
  const PROJECT_DIRECTORY_LIMIT = 4096;
  const boundedProjectNames = (base, limit = PROJECT_DIRECTORY_LIMIT) => {
    let directory;
    const names = [];
    let seen = 0;
    try {
      directory = fs.opendirSync(base);
      for (;;) {
        const entry = directory.readSync();
        if (!entry) return names;
        seen += 1;
        if (seen > limit) return null;
        if (!entry.name.startsWith('.')) names.push(entry.name);
      }
    } catch (_) {
      return null;
    } finally {
      try {
        directory?.closeSync();
      } catch (_) {
        /* already closed */
      }
    }
  };
  const projectSpellings = () => {
    const out = [];
    const base = rootDir();
    if (!base) return out;
    const names = boundedProjectNames(base);
    if (!names) return null;
    try {
      for (const name of names) {
        const full = path.join(base, name);
        try {
          out.push({ path: full, real: fs.realpathSync(full) });
        } catch (_) {
          /* dead link */
        }
      }
    } catch (_) {
      /* no projects dir — nothing to map against */
    }
    return out;
  };

  ipcMain.handle('tabs:restore', async () => {
    const stored = sessionRegistry.snapshot();
    if (!stored.known) {
      projectFiles.replaceAdmissions('restored', []);
      return [];
    }
    const operation = { deadline: Date.now() + RESTORE_TIMEOUT_MS };
    const prepared = sessionOwnership.prepareRestore(stored.records, fs.existsSync);
    if (!prepared.known) {
      projectFiles.replaceAdmissions('restored', []);
      return [];
    }
    const records = prepared.records;
    const claimed = prepared.claimed;
    const createdBySession = new Map();
    // A session is the project's own only if its name is the one that project
    // computes for itself; anything numbered belongs to an extra tab and must
    // not take the project's place in the rail (it would lose its number and
    // leave the base name unused).
    const knownPrefixes = [...runtimeBridge.bootSnapshot().catalog.map((d) => d.id), 'shell'];
    const primary = (rec) =>
      knownPrefixes.some((prefix) => rec.session === `td-${prefix}-${slugFor(rec.cwd)}`);
    const done = async (keep, orphans) => {
      try {
        const surviving = [...keep, ...orphans.sort((a, b) => a.session.localeCompare(b.session))];
        const restored = await sessionOwnership.restore(surviving, {
          persistedSessions: claimed,
          operation,
        });
        const titles = await lookupRestoredTitles(restored);
        return restored.map((record) => {
          const rt =
            record.runtimeId !== undefined
              ? record.runtimeId
              : runtimeIdForSessionName(record.session);
          const title =
            rt && record.agentSession ? titles.get(`${rt}|${record.agentSession}`) : null;
          const named = title && title !== record.name ? { ...record, name: title } : record;
          if (named !== record) rememberTab(named);
          return {
            ...named,
            runtimeId: rt,
            primary: primary(named),
            createdAt: createdBySession.get(named.session),
          };
        });
      } catch (_) {
        projectFiles.replaceAdmissions('restored', []);
        return [];
      }
    };
    try {
      // Only a complete parseable listing or tmux's stable C-locale
      // "no server running" response can prove what is absent. Every other
      // failure leaves persisted claims quarantined for a later retry.
      const listing = await listTmuxSessions(operation);
      if (!listing.known) {
        projectFiles.replaceAdmissions('restored', []);
        return [];
      }
      const orphans = [];
      const live = new Set();
      const liveCwds = new Map();
      const spellings = projectSpellings();
      if (!spellings) {
        projectFiles.replaceAdmissions('restored', []);
        return [];
      }
      for (const { session, cwd: raw, createdAt } of listing.rows) {
        if (!session.startsWith('td-')) continue;
        live.add(session);
        createdBySession.set(session, createdAt);
        if (!raw || !fs.existsSync(raw)) continue;
        const cwd = projectsRoot.logicalizeCwd(raw, spellings);
        liveCwds.set(session, cwd);
        if (claimed.has(session)) continue;
        orphans.push({ session, cwd, agent: null, name: path.basename(cwd) });
      }
      // A record whose session tmux no longer holds is not something to come
      // back to: the agent inside it exited while TabDesk was closed, so
      // nothing was running to strike the record. Left in, it becomes a tab
      // that looks live and starts a brand new agent when clicked. Drop it —
      // the conversation itself is still offered under the overview's
      // "earlier", which is where starting it again belongs.
      const keep = sessionOwnership.reconcileLive(prepared, live, liveCwds, fs.existsSync);
      return done(keep, orphans);
    } catch (_) {
      projectFiles.replaceAdmissions('restored', []);
      return [];
    }
  });

  ipcMain.handle('term:scrollback', (event, args) => readSessionScrollback(args));

  // Quiet, but finished or waiting for an answer? Delegate to AgentRuntimes.classifyScreen
  // using the session's resolved Agent Runtime. The pane text stays in main.
  ipcMain.handle(
    'session:asking',
    (_event, { session, runtimeId } = {}) =>
      new Promise((resolve) => {
        if (typeof session !== 'string' || !/^td-[A-Za-z0-9_-]+$/.test(session))
          return resolve(false);
        const resolvedRuntime =
          runtimeId !== undefined
            ? normalizeRuntimeInput(runtimeId)
            : runtimeIdForSessionName(session);
        execFile(
          'tmux',
          ['capture-pane', '-p', '-t', '=' + session + ':'],
          { maxBuffer: 1024 * 1024 },
          (err, stdout) => {
            if (err) return resolve(false);
            const verdict = runtimes.classifyScreen({
              runtimeId: resolvedRuntime ?? null,
              screen: String(stdout || ''),
            });
            resolve(Boolean(verdict && verdict.asking));
          },
        );
      }),
  );

  ipcMain.on('tabs:release', (event, { session }) => {
    const validSession = validTabSession(session);
    if (!validSession) return;
    const ownership = takeSessionOwnershipByName(event.sender, validSession);
    if (!ownership) {
      killTmuxSessionByName(validSession);
      notifyRuntimeSessionsChanged();
      return;
    }
    if (tmuxSessions.get(ownership.id) === ownership.tmuxSession) {
      tmuxSessions.delete(ownership.id);
    }
    releaseSessionOwnership(ownership, { killTmux: true });
    notifyRuntimeSessionsChanged();
  });

  // A tab adopting its session's own generated name (and remembering which
  // agent conversation it is) writes both through to the record, so a restart
  // restores the tab under the name it had — and can keep following the same
  // conversation's renames instead of matching it up from scratch.
  ipcMain.on('tabs:rename', (event, { session, name, agentSession }) => {
    if (typeof session !== 'string' || !/^td-[A-Za-z0-9_-]+$/.test(session)) return;
    if (typeof name !== 'string' || !name || name.length > 200) return;
    const rec = openTabs().find((r) => r.session === session);
    if (!rec) return;
    const next = { ...rec, name };
    if (typeof agentSession === 'string' && agentSession) next.agentSession = agentSession;
    rememberTab(next);
  });

  // ---- Terminal lifecycle over IPC ----

  // Current branch of a checkout, from .git/HEAD (or a linked worktree's
  // gitdir). Walks up from cwd so a pane sitting in src/ still resolves. No
  // git binary — small reads — so the status bar can ask on every tab switch
  // without spawning anything. Detached HEAD shortens to 7 hex; anything
  // unreadable is null and the bar shows project only.
  const branchAt = (dir) => {
    try {
      const gitPath = path.join(dir, '.git');
      const st = fs.lstatSync(gitPath);
      let headFile;
      if (st.isFile()) {
        const text = fs.readFileSync(gitPath, 'utf8').trim();
        const m = /^gitdir:\s*(.+)$/i.exec(text);
        if (!m) return null;
        const gitdir = path.isAbsolute(m[1]) ? m[1] : path.resolve(dir, m[1]);
        headFile = path.join(gitdir, 'HEAD');
      } else if (st.isDirectory()) {
        headFile = path.join(gitPath, 'HEAD');
      } else {
        return null;
      }
      const head = fs.readFileSync(headFile, 'utf8').trim();
      const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
      if (ref) return ref[1];
      if (/^[0-9a-f]{7,40}$/i.test(head)) return head.slice(0, 7);
    } catch (_) {
      /* not a checkout at this exact directory */
    }
    return null;
  };
  const branchOf = (cwd) => {
    if (typeof cwd !== 'string' || !cwd) return null;
    let dir = cwd;
    for (let n = 0; n < 48; n++) {
      const branch = branchAt(dir);
      if (branch) return branch;
      const parent = path.dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
    return null;
  };
  ipcMain.handle('git:branch', (_event, cwd) => branchOf(cwd));

  // List project directories under the projects folder, last used or last
  // updated first. `closed` carries the user's × on that tab: the rail leaves
  // those out, the picker still offers them (see closedProjects below). Always
  // an array — with no root chosen yet the first-run signal travels in
  // app:boot, and the picker/settings consumers of this handler iterate
  // whatever comes.
  //
  // The projects folder itself leads the list: work that spans projects — an
  // agent asked about the whole tree — runs in the root, and those sessions
  // and conversations need a row to live under just like any project's do.
  function projectsRootIdentity() {
    const base = rootDir();
    if (!base) return null;
    try {
      const real = fs.realpathSync(base);
      const stats = fs.statSync(real);
      if (!stats.isDirectory()) return { base, key: `${base}\0unavailable` };
      return {
        base,
        key: `${base}\0${real}\0${stats.dev}\0${stats.ino}\0${stats.birthtimeMs}`,
      };
    } catch (_) {
      return { base, key: `${base}\0unavailable` };
    }
  }

  // ponytail: one level and 256 entries cover current Overview discovery;
  // recurse only if deeper repositories become a demonstrated need.
  const WORKSPACE_DIRECTORY_LIMIT = 256;
  function nestedRepositories(projectPath) {
    const names = boundedProjectNames(projectPath, WORKSPACE_DIRECTORY_LIMIT);
    if (!names) return [];
    const repositories = [];
    for (const name of names) {
      const repositoryPath = path.join(projectPath, name);
      try {
        if (!fs.lstatSync(repositoryPath).isDirectory()) continue;
      } catch (_) {
        continue;
      }
      const branch = branchAt(repositoryPath);
      if (!branch) continue;
      repositories.push({
        kind: 'repository',
        name,
        path: repositoryPath,
        branch,
      });
    }
    return repositories.sort((left, right) => left.name.localeCompare(right.name));
  }

  async function describeProjectRows(rows, snap) {
    let next = 0;
    async function worker() {
      for (;;) {
        const index = next++;
        if (index >= rows.length) return;
        const row = rows[index];
        const worktrees = await projectFiles.describeWorktrees(row.path);
        row.branch = branchOf(row.path);
        row.worktrees = worktrees.map((worktree) => ({
          ...worktree,
          branch: branchOf(worktree.path),
          model: projectBadgeModel(worktree.path, snap),
        }));
        row.repositories = row.root ? [] : nestedRepositories(row.path);
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, rows.length) }, worker));
  }

  async function listProjects(identity) {
    try {
      const closed = new Set(closedProjects());
      const snap = runtimeBridge.bootSnapshot();
      const root = {
        name: path.basename(identity.base),
        path: identity.base,
        root: true,
        model: projectBadgeModel(identity.base, snap),
        closed: false,
        worktrees: [],
        repositories: [],
      };
      // stat rather than the Dirent: a symlinked project is still a project
      // (isDirectory() is false for the link itself), and dot-dirs (.git,
      // .trash, editor state) are bookkeeping, not projects.
      const names = boundedProjectNames(identity.base);
      if (!names) throw new Error('project directory is unavailable or too large');
      const dirs = names
        .map((name) => {
          const full = path.join(identity.base, name);
          let st;
          try {
            st = fs.statSync(full);
          } catch (_) {
            return null;
          } // dead link
          if (!st.isDirectory()) return null;
          return {
            name,
            path: full,
            mtime: st.mtimeMs,
            model: projectBadgeModel(full, snap),
            closed: closed.has(full),
            worktrees: [],
            repositories: [],
          };
        })
        .filter(Boolean);
      const rows = recentProjects.order([root, ...dirs], settings.get('recentProjects'));
      if (projectsRootIdentity()?.key !== identity.key) return [];
      await describeProjectRows(rows, snap);
      if (projectsRootIdentity()?.key !== identity.key) return [];
      projectFiles.replaceAdmissions(
        'configured',
        rows.flatMap((row) => [row.path, ...row.repositories.map((repository) => repository.path)]),
      );
      return rows;
    } catch (_) {
      if (projectsRootIdentity()?.key === identity.key) {
        projectFiles.replaceAdmissions('configured', []);
      }
      return [];
    }
  }

  let projectsListFlight = null;
  ipcMain.handle('projects:list', (event) => {
    const identity = projectsRootIdentity();
    if (!identity) {
      projectFiles.replaceAdmissions('configured', []);
      return [];
    }
    if (projectsListFlight) {
      if (projectsListFlight.sender === event.sender && projectsListFlight.key === identity.key) {
        return projectsListFlight.promise;
      }
      return [];
    }
    const flight = { sender: event.sender, key: identity.key, promise: null };
    flight.promise = listProjects(identity).finally(() => {
      if (projectsListFlight === flight) projectsListFlight = null;
    });
    projectsListFlight = flight;
    return flight.promise;
  });

  // Closing a tab is a decision about the rail, so it has to outlive the
  // session; opening the project again takes it back.
  ipcMain.on('projects:closed', (event, { path: dir, closed }) => setProjectClosed(dir, closed));
  ipcMain.on('projects:used', (event, { path: dir }) => markProjectUsed(dir));

  // ---- New tab: pick an existing project, or create one ----
  ipcMain.handle('projects:pick', () => openProjectPicker(win));

  ipcMain.on('picker:done', (event, choice) => {
    const done = pickerPending.get(event.sender.id);
    if (done) done(choice || null);
  });

  ipcMain.handle('projects:create', (event, name) => {
    const result = createProject(name);
    if (result.ok) projectFiles.admitProject(result.path, 'picker');
    return result;
  });

  // Escape hatch for a project that doesn't live under the projects folder.
  ipcMain.handle('projects:browse', async (event) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    const base = rootDir();
    const res = await dialog.showOpenDialog(owner, {
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: base && fs.existsSync(base) ? base : os.homedir(),
    });
    if (res.canceled || !res.filePaths.length) return null;
    const dir = res.filePaths[0];
    const admitted = await projectFiles.admitSelection(dir, 'picker');
    if (!admitted.ok) return null;
    const snap = runtimeBridge.bootSnapshot();
    return {
      name: path.basename(dir),
      path: admitted.selectedPath,
      projectPath: admitted.projectPath,
      model: projectBadgeModel(admitted.selectedPath, snap),
    };
  });

  const projectFileRequests = new Map();
  function runProjectFileRequest(event, operation) {
    const sender = event.sender;
    let state = projectFileRequests.get(sender.id);
    if (!state || state.sender !== sender) {
      state = { sender, active: 0, destroyed: false };
      projectFileRequests.set(sender.id, state);
      sender.once('destroyed', () => {
        state.destroyed = true;
        if (projectFileRequests.get(sender.id) === state) projectFileRequests.delete(sender.id);
      });
    }
    if (state.destroyed || sender.isDestroyed()) return { ok: false, error: 'project-unavailable' };
    if (state.active >= 4) return { ok: false, error: 'busy' };
    state.active += 1;
    return Promise.resolve()
      .then(operation)
      .finally(() => {
        state.active = Math.max(0, state.active - 1);
      });
  }

  ipcMain.handle('project-files:open', (event, projectPath) =>
    runProjectFileRequest(event, () => projectFiles.openProject(projectPath)),
  );
  ipcMain.handle('project-files:list', (event, args) =>
    runProjectFileRequest(event, () => projectFiles.list(args)),
  );
  ipcMain.handle('project-files:read', (event, args) =>
    runProjectFileRequest(event, () => projectFiles.read(args)),
  );
  ipcMain.handle('project-files:write', (event, args) =>
    runProjectFileRequest(event, () => projectFiles.write(args)),
  );
  ipcMain.handle('project-files:watch', (event, args) =>
    runProjectFileRequest(event, () =>
      projectFiles.watch(event.sender.id, args, (change) => {
        if (!event.sender.isDestroyed()) event.sender.send('project-files:changed', change);
      }),
    ),
  );
  ipcMain.handle('project-files:unwatch', (event) => {
    projectFiles.unwatch(event.sender.id);
    return { ok: true };
  });

  registerPortableAndSyncIpc(win);

  // ---- Updates ----
  ipcMain.handle('update:open', () => {
    openUpdateWindow(win);
    return true;
  });
  ipcMain.on('update:close', (event) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    if (owner && !owner.isDestroyed()) owner.close();
  });

  ipcMain.handle('update:state', () => (updateState ? { ok: true, state: updateState } : null));
  ipcMain.handle('update:check', (event, options) => checkForUpdate(win, options));

  ipcMain.handle('update:run', async (event) => {
    if (!updateState || !updateState.available) return { ok: false, error: 'nothing to install' };
    if (updateBusy) return { ok: false, error: 'an update is already running' };
    updateBusy = true;
    const sender = event.sender;
    const send = (payload) => {
      if (!sender.isDestroyed()) sender.send('update:progress', payload);
    };
    try {
      // git fetches and fast-forwards as one step, so there is no download
      // phase of our own to report progress for.
      send({ step: 'install' });
      const res = await updater.install();
      if (res.ok) {
        // HEAD moved; re-read so the chip settles (the tag is now reached).
        await checkForUpdate(win);
        return { ok: true, version: res.version };
      }
      return { ok: false, ...res };
    } catch (err) {
      return { ok: false, error: String(err.message || err) };
    } finally {
      updateBusy = false;
    }
  });

  // Fallback when the fast-forward is blocked by local work: request a real
  // TabDesk terminal for the main-owned update-install task.
  ipcMain.handle('update:terminal', () => {
    if (!win.isDestroyed()) {
      win.webContents.send('update:open-terminal', { task: 'update-install' });
      win.focus();
    }
    return { ok: true };
  });

  // Fallback for failed or unrecognized-installer Agent Runtime updates:
  // accepts only runtimeId, validates against installed runtime definitions,
  // and never accepts shell command strings from the renderer.
  ipcMain.handle('update:runtime-terminal', (_event, payload) => {
    const runtimeId =
      typeof payload === 'string'
        ? payload
        : payload && typeof payload.runtimeId === 'string'
          ? payload.runtimeId
          : '';
    const task = resolveMainInternalTask({
      internalTask: 'runtime-update',
      internalRuntimeId: runtimeId,
    });
    if (!task || !task.ok) {
      return { ok: false, error: (task && task.error) || 'runtime-update-unavailable' };
    }
    if (win.isDestroyed()) {
      return { ok: false, error: 'window-unavailable' };
    }
    win.webContents.send('update:open-terminal', { task: 'runtime-update', runtimeId });
    win.focus();
    return { ok: true };
  });

  ipcMain.handle('update:restart', () => restartApp());

  // First check once the window has settled, then on a slow timer.
  const runScheduledUpdateChecks = () => {
    checkForUpdate(win);
    checkRuntimeUpdates();
  };
  const firstCheck = setTimeout(runScheduledUpdateChecks, 8000);
  const recheck = setInterval(runScheduledUpdateChecks, updater.CHECK_INTERVAL_MS);
  app.on('will-quit', () => {
    clearTimeout(firstCheck);
    clearInterval(recheck);
  });

  // Sessions the renderer has not opened have no pty to speak for them, so
  // tmux is asked on their behalf — see activity.js. Redraw suppression and
  // asking classification delegate to AgentRuntimes.classifyScreen.
  const readTmuxActivity = activity.createReader(execFile, {
    classifyScreen: (input) => runtimes.classifyScreen(input),
    runtimeForSession: runtimeIdForSessionName,
    pruneScreenState: (keys) => runtimes.pruneScreenState(keys),
  });
  const readActivity = async () => {
    const sessions = await readTmuxActivity();
    if (!sessions) return null;
    // pane_current_path is logicalized so a symlinked project keeps the rail's
    // spelling (and so worktrees under it stay under that spelling too).
    const spellings = projectSpellings();
    const out = {};
    for (const [name, rec] of Object.entries(sessions)) {
      const cwd = rec.cwd ? projectsRoot.logicalizeCwd(rec.cwd, spellings) : null;
      out[name] = { at: rec.at, asking: Boolean(rec.asking), cwd };
    }
    return out;
  };
  readLiveTmuxSessions = readActivity;

  let lastLiveSessionNames = new Set();
  const pollActivity = () =>
    readActivity().then((map) => {
      if (!map) {
        clearInterval(activityTimer);
        return;
      }
      const disappeared = findDisappearedSessions(lastLiveSessionNames, map);
      lastLiveSessionNames = new Set(Object.keys(map));
      if (disappeared.length > 0) {
        notifyRuntimeSessionsChanged();
      }
      const json = JSON.stringify(map);
      if (json === lastActivity) return;
      lastActivity = json;
      if (!win.isDestroyed()) win.webContents.send('sessions:activity', map);
    });

  // The renderer asking for it directly, which it does once its restored tabs
  // exist. Pushes only carry changes, and a tab built after the last change
  // would otherwise wait for an unrelated session to do something before it
  // learned anything about its own.
  ipcMain.handle('sessions:activity-now', () => readActivity().then((m) => m || {}));
  const activityTimer = setInterval(pollActivity, activity.POLL_MS);
  app.on('will-quit', () => clearInterval(activityTimer));
  // A page that has just loaded holds no baseline, and only differences are
  // sent — so without this the first change after a load is spent becoming the
  // baseline instead of being reported. Every load, not just the first: a root
  // change reloads the window.
  win.webContents.on('did-finish-load', () => {
    lastActivity = '';
    pollActivity();
  });
  pollActivity();

  ipcMain.handle('system:stats', () => {
    let disk = { diskUsed: 0, diskTotal: 0 };
    try {
      disk = diskUsage.read('/');
    } catch (_) {
      /* keep zeros */
    }
    return {
      cpu: cpuPercent(),
      memUsed: os.totalmem() - os.freemem(),
      memTotal: os.totalmem(),
      uptime: os.uptime(),
      ...disk,
    };
  });

  // Capture a region of the window (the focused terminal) to a PNG file.
  // An in-app xterm.js pane is DOM, so the window's own surface has it; a
  // native embedded pane needs the compositor (see captureEmbedRegion).
  ipcMain.handle('screenshot:capture', async (event, { rect, name, embed }) => {
    try {
      const image = embed
        ? await captureEmbedRegion(win, rect)
        : await win.webContents.capturePage({
            x: Math.max(0, Math.round(rect.x)),
            y: Math.max(0, Math.round(rect.y)),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          });
      if (!image || image.isEmpty()) return { ok: false, error: 'empty capture' };
      const pics = path.join(os.homedir(), 'Pictures');
      const dir = fs.existsSync(pics) ? pics : os.homedir();
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const safe = String(name || 'terminal').replace(/[^a-z0-9._-]/gi, '_');
      const file = path.join(dir, `tabdesk-${safe}-${stamp}.png`);
      fs.writeFileSync(file, image.toPNG());
      return { ok: true, path: file };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  });

  ipcMain.handle(
    'preview:preload-url',
    () => 'file://' + path.join(__dirname, 'preview-preload.js'),
  );

  // Launch a live preview for a project (static HTML or a running app) and
  // stream its lifecycle events back to the renderer.
  // The gate for both runners, in main rather than the renderer: a renderer
  // that forgets to ask is a renderer that bypasses it, and the check and the
  // question belong in the same process as the spawn they guard.
  //
  // Returns true to proceed. Approving is recorded, so the question is asked
  // once per delivery rather than once per press.
  async function allowRun(owner, projectPath, kind) {
    if (syncTrust.mayRun(projectPath)) return true;
    const strings = (activeI18n && activeI18n.strings) || {};
    const t = (k, fallback) => strings[k] || fallback;
    const isTerminal = kind === 'terminal';
    const { response } = await dialog.showMessageBox(owner, {
      type: 'warning',
      buttons: [
        isTerminal ? t('trust.open', 'Open it') : t('trust.run', 'Run it'),
        t('trust.cancel', 'Cancel'),
      ],
      defaultId: 1,
      cancelId: 1,
      title: 'TabDesk',
      message: t('trust.title', 'This project received files over sync'),
      detail: (isTerminal
        ? t(
            'trust.detail.terminal',
            'Opening it starts your agent with this folder as its working directory, and the agent reads and acts on what it finds there. These files arrived from the sync server, not from you.\n\n{path}',
          )
        : t(
            'trust.detail',
            'Running it executes commands this folder defines — npm scripts, run.sh, or a Python interpreter inside it. Those arrived from the sync server, not from you.\n\n{path}',
          )
      ).replace('{path}', projectPath),
      noLink: true,
    });
    if (response !== 0) return false;
    syncTrust.grant(projectPath);
    return true;
  }

  ipcMain.handle('preview:start', async (event, projectPath) => {
    // Both runners execute what the directory defines — npm scripts, run.sh,
    // and pythonBin()'s <project>/.venv/bin/python. That is fine for a folder
    // you wrote. For one that arrived over sync it is the server's code.
    if (!(await allowRun(BrowserWindow.fromWebContents(event.sender), projectPath))) {
      return { ok: false, code: 'declined' };
    }
    previewRunner.start(projectPath, (type, payload) => {
      if (!win.isDestroyed()) win.webContents.send('preview:event', { type, ...payload });
    });
    return true;
  });

  // Classify a project without running it. Deliberately not behind allowRun():
  // this executes nothing, and the renderer asks on every tab switch — a trust
  // prompt here would fire for merely looking at a tab.
  ipcMain.handle('preview:kind', (event, projectPath) => previewRunner.kindOf(projectPath));

  // Tear down the currently running preview process (if any).
  ipcMain.handle('preview:stop', () => {
    previewRunner.stop();
    return true;
  });

  // ---- Run the project natively (its own window / dev server) ----
  ipcMain.handle('app:run', async (event, projectPath) => {
    if (!(await allowRun(BrowserWindow.fromWebContents(event.sender), projectPath))) {
      return { ok: false, code: 'declined' };
    }
    const plan = appRunner.start(projectPath, (type, payload) => {
      if (!win.isDestroyed()) win.webContents.send('app:event', { type, ...payload });
    });
    return plan ? { ok: true, label: plan.label } : { ok: false };
  });
  ipcMain.handle('app:stop', (event, projectPath) => appRunner.stop(projectPath));
  ipcMain.handle('app:running', (event, projectPath) => appRunner.isRunning(projectPath));

  // Hand a URL to the desktop's default browser. Only http(s)/file, so a
  // crafted preview URL can't reach a `mailto:`-style handler.
  ipcMain.handle('site:open-external', (event, url) => {
    const raw = String(url || '');
    if (/^https?:\/\//i.test(raw)) {
      shell.openExternal(raw);
      return true;
    }

    // file:// is here for one reason: a static preview has no server, so
    // handing it to the browser means handing it a path. Left as a bare scheme
    // check it is an execution primitive instead — xdg-open on a .desktop file
    // runs it, and the URL reaches this handler from the renderer. So the only
    // file:// that goes anywhere is an HTML file that actually exists.
    if (/^file:\/\//i.test(raw)) {
      let p;
      try {
        p = decodeURIComponent(new URL(raw).pathname);
      } catch (_) {
        return false;
      }
      if (!/\.html?$/i.test(p)) return false;
      try {
        if (!fs.statSync(p).isFile()) return false;
      } catch (_) {
        return false;
      }
      shell.openExternal(raw);
      return true;
    }
    return false;
  });

  ipcMain.handle('term-links:resolve', (_event, args) => terminalLinks.resolvePaths(args || {}));
  ipcMain.handle('term-links:open', (_event, args) => terminalLinks.openTarget(args || {}));

  ipcMain.handle('app:version', () => app.getVersion());

  // ---- Instruction files (CLAUDE.md, AGENTS.md, …) --------------------------
  //
  // The settings window edits them, but never names a path: it sends
  // (agent, scope, project) and instructions.js resolves and validates.
  registerExtensions(win);

  ipcMain.on('term:create', async (event, intent = {}) => {
    const { id, cols, rows, cwd, session, name } = intent;
    if (terminals.has(id)) return;
    const incomingSession = validTabSession(session);
    const launch = resolveTerminalLaunch(intent);
    if (!launch || !launch.ok) {
      sendTerminalDeclined(event.sender, id, incomingSession);
      return;
    }
    const wrapped = wrapLaunch(launch, cwd);
    const storedRuntime = launch.runtimeId === null ? 'shell' : launch.runtimeId;
    const pending = beginPendingStart(
      'term',
      event.sender,
      id,
      incomingSession || wrapped.session,
      wrapped.session,
    );
    // Same gate as the embedded backend — this path is only taken when native
    // embedding is off, and it starts the same agent in the same directory.
    if (cwd) {
      const allowed = await allowRun(BrowserWindow.fromWebContents(event.sender), cwd, 'terminal');
      if (!pendingStartCurrent(pending)) return;
      if (!allowed) {
        finishPendingStart(pending);
        sendTerminalDeclined(event.sender, id, failPendingStart(pending));
        return;
      }
    }
    const shell = os.platform() === 'win32' ? 'powershell.exe' : process.env.SHELL || '/bin/bash';

    const startDir = cwd && fs.existsSync(cwd) ? cwd : os.homedir();
    if (pending.ownership?.session) {
      const owned = await sessionOwnership.rememberCurrent(
        {
          session: pending.ownership.session,
          cwd,
          agent: storedRuntime,
          runtimeId: launch.runtimeId,
          name,
        },
        () => pendingStartCurrent(pending),
      );
      if (!pendingStartCurrent(pending)) return;
      if (!owned) {
        finishPendingStart(pending);
        sendTerminalDeclined(event.sender, id, failPendingStart(pending));
        return;
      }
      markPendingSessionDurable(pending);
    }
    let term = null;
    try {
      term = pty.spawn(shell, [], {
        name: 'xterm-256color',
        cols: cols || 80,
        rows: rows || 24,
        cwd: startDir,
        env: { ...process.env, ...(wrapped.env || {}) },
      });
      term.onData((data) => {
        if (!win.isDestroyed()) win.webContents.send(`term:data:${id}`, data);
      });
      term.onExit(() => {
        terminals.delete(id);
        // The session ended with the agent (or the tab was closed) — unless the
        // main window has committed its close, in which case it is still waiting.
        const ownership = takeSessionOwnership('term', event.sender, id);
        if (shutdownLifecycle.shouldForgetSession()) releaseSessionOwnership(ownership);
        tmuxSessions.delete(id);
        notifyRuntimeSessionsChanged();
        if (!win.isDestroyed()) win.webContents.send(`term:exit:${id}`);
      });
    } catch (_) {
      const owned = finishPendingStart(pending);
      if (term) {
        try {
          term.kill();
        } catch (_) {
          /* partial resource is best effort */
        }
      }
      if (!owned) return;
      sendTerminalDeclined(event.sender, id, failPendingStart(pending));
      return;
    }
    if (!pendingStartCurrent(pending) || !finishPendingStart(pending)) {
      try {
        term.kill();
      } catch (_) {
        /* canceled before registration */
      }
      return;
    }
    // Auto-run the tab's command — the tmux attach for session tabs, a plain
    // command for the update installer, nothing at all for ad-hoc shells.
    if (wrapped.session) tmuxSessions.set(id, wrapped.session);
    terminals.set(id, term);
    if (wrapped.cmd) {
      setTimeout(() => {
        try {
          term.write(wrapped.cmd + '\r');
        } catch (_) {}
      }, 350);
    }
  });

  ipcMain.on('term:input', (event, { id, data }) => {
    const term = terminals.get(id);
    if (term) term.write(data);
  });

  ipcMain.on('term:resize', (event, { id, cols, rows }) => {
    const term = terminals.get(id);
    if (term && cols > 0 && rows > 0) {
      try {
        term.resize(cols, rows);
      } catch (_) {
        /* ignore transient resize errors */
      }
    }
  });

  ipcMain.on('term:kill', (event, { id }) => {
    cancelPendingStart('term', event.sender, id);
    const term = terminals.get(id);
    if (term) {
      terminals.delete(id);
      try {
        term.kill();
      } catch (_) {
        /* already exited */
      }
    }
    closeTerminalOwnership('term', event.sender, id);
    notifyRuntimeSessionsChanged();
  });

  ipcMain.on('window:toggle-fullscreen', () => {
    win.setFullScreen(!win.isFullScreen());
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('will-quit', () => {
  windowLeaveGuard.close();
  rendererLeaveGate.close();
  projectFiles.close();
});

app.on('window-all-closed', () => {
  for (const term of terminals.values()) term.kill();
  terminals.clear();
  termEmbed.killAll();
  previewRunner.stop();
  appRunner.stopAll();
  if (process.platform !== 'darwin') app.quit();
});
